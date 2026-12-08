// B3 step 5: the revocation lookup in the authenticator (step 3 of authenticate) and the HTTP mapping of the B3 errors.
//   - order: after the local checks (header, decode, exp), before the cache read, the in-flight merge, the fresh path and the admin
//     API; the reader gets the fingerprint, never the token; expired, malformed and missing tokens never reach it;
//   - revoked -> 401 revoked on the normal and the fresh path; C8: a warm cached "yes" is not served;
//   - not revoked -> the Phase 3 behaviour, unchanged; the lookup is made on every request, never cached;
//   - E1: every lookup failure -> 503 revocation_store, never "not revoked", also with a warm cached "yes" and an in-flight merge;
//   - C9: requests merged onto one in-flight admin API call: those arriving after the revocation get 401;
//   - E4: a revocation committed during an outage is honoured on the first request after recovery;
//   - H1: an unknown unexpired token keeps its 503 ambiguous_rejection;
//   - errors.ts: the fence's SessionRevokedError gives exactly the guard's 401; the session context errors give the constant 500 (L1);
//     an uncertain revocation answer gives 503. Nothing logged or returned holds a token or a fingerprint.
// Against a real PostgreSQL test database (skipped without one): the same lookup through RevocationRepository, including an outage.
import { describe, test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { tokenFingerprint } from '../src/auth/bearer.ts';
import { failureResponse } from '../src/auth/guard.ts';
import type { RevocationReader } from '../src/auth/authenticator.ts';
import { RevocationRepository, RevocationStoreError } from '../src/db/revocationRepository.ts';
import { SessionContextMissingError, SessionContextUnexpectedError, SessionRevokedError, TxDatabaseError, UnitOfWork } from '../src/db/unitOfWork.ts';
import type { SqlPool, SqlResult } from '../src/db/pgTypes.ts';
import { errorResponse } from '../src/http/errors.ts';
import { SessionContextConflictError } from '../src/lib/sessionContext.ts';
import { jsonResp, makeRawToken, makeToken, makeUser } from './helpers/authFixtures.ts';
import { req, setup } from './helpers/authSetup.ts';
import { TestDb, pgConfigured, pgTest } from './helpers/pgTestDb.ts';
import { logout } from './helpers/revocationBarriers.ts';

const okHandler = () => jsonResp(200, { user: makeUser() });
const REVOKED = { ok: false, kind: 'unauthenticated', reason: 'revoked' } as const;
const STORE_DOWN = { ok: false, kind: 'unavailable', reason: 'revocation_store' } as const;

// A controllable reader: a set of revoked fingerprints, and a failure to inject.
function reader() {
  const r = {
    revoked: new Set<string>(),
    seen: [] as string[],
    fail: null as null | (() => Promise<unknown>),
    async isRevoked(fp: string): Promise<boolean> {
      r.seen.push(fp);
      if (r.fail) return (await r.fail()) as boolean;
      return r.revoked.has(fp);
    },
  };
  return r;
}

// Repository-backed readers over a fake database, one per failure mode of the real lookup.
const repoOver = (answer: () => Promise<unknown>): RevocationReader => new RevocationRepository({ query: async () => (await answer()) as SqlResult });
const FAILURES: Array<[string, () => RevocationReader | (() => Promise<unknown>)]> = [
  ['reader throws RevocationStoreError', () => async () => { throw new RevocationStoreError('revocation lookup failed', '57P01'); }],
  ['reader rejects with a plain error', () => async () => { throw new Error('boom'); }],
  ['reader answers undefined', () => async () => undefined],
  ['reader answers null', () => async () => null],
  ['reader answers "false"', () => async () => 'false'],
  ['reader answers 0', () => async () => 0],
  ['database: connection lost (57P01)', () => repoOver(async () => { throw Object.assign(new Error('terminating connection'), { code: '57P01', severity: 'FATAL' }); })],
  ['database: statement timeout (57014)', () => repoOver(async () => { throw Object.assign(new Error('canceling statement due to statement timeout'), { code: '57014' }); })],
  ['database: connect timeout', () => repoOver(async () => { throw new Error('timeout exceeded when trying to connect'); })],
  ['database: malformed result', () => repoOver(async () => ({ rows: [{ revoked: 1 }, { revoked: 1 }], rowCount: 2 }))],
];
function failing(make: () => RevocationReader | (() => Promise<unknown>)): RevocationReader {
  const m = make();
  return typeof m === 'function' ? { isRevoked: m as () => Promise<boolean> } : m;
}

describe('revocation lookup in the authenticator (B3 step 3)', () => {
  test('order: the reader gets the fingerprint before any cache read or admin API call, on the normal and the fresh path', async () => {
    const r = reader();
    const { auth, calls, faulty } = setup(okHandler, { revocations: r });
    const t = makeToken();
    r.revoked.add(tokenFingerprint(t));
    for (const fresh of [false, true]) assert.deepEqual(await auth.authenticate(req(t), { fresh }), REVOKED);
    assert.deepEqual(r.seen, [tokenFingerprint(t), tokenFingerprint(t)]);
    assert.ok(!r.seen.some((s) => s.includes(t) || t.includes(s)), 'the token itself never reaches the reader');
    assert.equal(calls.length, 0, 'no admin API call');
    assert.equal(faulty.getCalls + faulty.setCalls + faulty.delCalls, 0, 'no Redis call at all');
  });

  test('expired, malformed and missing tokens are refused locally and never reach the reader (the note-3 invariant)', async () => {
    const r = reader();
    const { auth, clock } = setup(okHandler, { revocations: r });
    assert.deepEqual(await auth.authenticate(req(makeToken({ expMs: clock.t - 1 }))), { ok: false, kind: 'unauthenticated', reason: 'expired' });
    assert.deepEqual(await auth.authenticate(req(makeToken({ expMs: clock.t }))), { ok: false, kind: 'unauthenticated', reason: 'expired' });
    assert.deepEqual(await auth.authenticate(req(makeRawToken({ alg: 'none' }, 'x'))), { ok: false, kind: 'unauthenticated', reason: 'malformed_token' });
    assert.equal((await auth.authenticate(new Request('http://physical.test/auth/me'))).ok, false);
    assert.deepEqual(r.seen, []);
  });

  test('not revoked: the Phase 3 behaviour is unchanged, and the lookup runs on every request (never cached)', async () => {
    const r = reader();
    const { auth, calls } = setup(okHandler, { revocations: r });
    const t = makeToken();
    const first = await auth.authenticate(req(t));
    const second = await auth.authenticate(req(t));
    const fresh = await auth.authenticate(req(t), { fresh: true });
    assert.equal(first.ok && first.source, 'upstream');
    assert.equal(second.ok && second.source, 'cache');
    assert.equal(fresh.ok && fresh.source, 'upstream');
    assert.equal(calls.length, 2, 'the cache still saves the second admin API call');
    assert.equal(r.seen.length, 3, 'but never the revocation lookup');
  });

  test('without a reader the authenticator behaves exactly as in Phase 3', async () => {
    const { auth, calls } = setup(okHandler);
    const t = makeToken();
    assert.equal((await auth.authenticate(req(t))).ok, true);
    assert.equal((await auth.authenticate(req(t))).ok, true);
    assert.equal(calls.length, 1);
  });

  test('C8: a warm cached "yes" is not served once the token is revoked: 401 on the very next request, normal and fresh', async () => {
    const r = reader();
    const { auth, calls, faulty } = setup(okHandler, { revocations: r });
    const t = makeToken();
    await auth.authenticate(req(t));
    const warm = await auth.authenticate(req(t));
    assert.equal(warm.ok && warm.source, 'cache');
    r.revoked.add(tokenFingerprint(t)); // logout committed
    const reads = faulty.getCalls;
    assert.deepEqual(await auth.authenticate(req(t)), REVOKED);
    assert.deepEqual(await auth.authenticate(req(t), { fresh: true }), REVOKED);
    assert.equal(faulty.getCalls, reads, 'the cache is not even read');
    assert.equal(calls.length, 1);
  });

  test('E1: every lookup failure gives 503 revocation_store, never "not revoked"; nothing after it runs; the log holds no secret', async () => {
    for (const [name, make] of FAILURES) {
      const r = reader();
      const { auth, calls, faulty, cap } = setup(okHandler, { revocations: r });
      const t = makeToken();
      // a warm cached "yes" first
      await auth.authenticate(req(t));
      assert.equal(((await auth.authenticate(req(t))) as { source?: string }).source, 'cache', name);
      const bad = failing(make);
      r.fail = () => bad.isRevoked(tokenFingerprint(t));
      const reads = faulty.getCalls;
      for (const fresh of [false, true]) assert.deepEqual(await auth.authenticate(req(t), { fresh }), STORE_DOWN, `${name} fresh=${fresh}`);
      assert.equal(faulty.getCalls, reads, `${name}: no cache read after the failure`);
      assert.equal(calls.length, 1, `${name}: no admin API call after the failure`);
      const logged = JSON.stringify(cap);
      assert.ok(!logged.includes(t) && !logged.includes(tokenFingerprint(t)), `${name}: the log holds no token or fingerprint`);
    }
  });

  test('E1 with an in-flight merged lookup: a request that cannot check revocation gets 503 and never joins the merge', async () => {
    const r = reader();
    let release!: () => void;
    const gate = new Promise<void>((res) => (release = res));
    let arrived!: () => void;
    const reached = new Promise<void>((res) => (arrived = res));
    const { auth, calls } = setup(async () => { arrived(); await gate; return okHandler(); }, { revocations: r, timeoutMs: 5000 });
    const t = makeToken();
    const merged = Array.from({ length: 3 }, () => auth.authenticate(req(t)));
    await reached; // the first call is at the admin API: no guessed delay (a fixed 5 ms flaked under parallel load)
    await new Promise((res) => setImmediate(res)); // the other two finish joining the merge
    assert.equal(calls.length, 1, 'one admin API call in flight');
    r.fail = async () => { throw new RevocationStoreError('revocation lookup failed'); };
    const late = await auth.authenticate(req(t));
    assert.deepEqual(late, STORE_DOWN);
    release();
    for (const m of await Promise.all(merged)) assert.equal(m.ok, true);
    assert.equal(calls.length, 1);
  });

  test('C9: 10 identical requests merged on a slow admin API answer; those arriving after the revocation get 401', async () => {
    const r = reader();
    let release!: () => void;
    const gate = new Promise<void>((res) => (release = res));
    let arrived!: () => void;
    const reached = new Promise<void>((res) => (arrived = res));
    const { auth, calls } = setup(async () => { arrived(); await gate; return okHandler(); }, { revocations: r, timeoutMs: 5000 });
    const t = makeToken();
    const before = Array.from({ length: 5 }, () => auth.authenticate(req(t)));
    await reached; // the first call is at the admin API (as in E1: no guessed delay)
    await new Promise((res) => setImmediate(res)); // the other four finish joining the merge
    r.revoked.add(tokenFingerprint(t)); // logout commits mid-flight
    const afterwards = Array.from({ length: 5 }, () => auth.authenticate(req(t)));
    for (const a of await Promise.all(afterwards)) assert.deepEqual(a, REVOKED, 'the merge is never entered after the revocation');
    release();
    // Authorized before the revocation (reads behave as documented); a write among them is refused by the fence (step 4, step 7 C9).
    for (const b of await Promise.all(before)) assert.equal(b.ok, true);
    assert.equal(calls.length, 1);
    assert.deepEqual(await auth.authenticate(req(t)), REVOKED, 'and the success that was just cached is never served');
  });

  test('E4: a revocation committed during an outage is honoured on the first request after recovery', async () => {
    const r = reader();
    const { auth } = setup(okHandler, { revocations: r });
    const t = makeToken();
    assert.equal((await auth.authenticate(req(t))).ok, true);
    r.fail = async () => { throw new RevocationStoreError('revocation lookup failed', '08006'); };
    assert.deepEqual(await auth.authenticate(req(t)), STORE_DOWN);
    r.revoked.add(tokenFingerprint(t)); // committed while this process could not read it
    assert.deepEqual(await auth.authenticate(req(t)), STORE_DOWN);
    r.fail = null; // the database is back
    assert.deepEqual(await auth.authenticate(req(t)), REVOKED);
  });

  test('H1: an unknown unexpired token that is not revoked keeps the existing 503 ambiguous_rejection', async () => {
    const r = reader();
    const { auth } = setup(() => jsonResp(401, { error: 'Invalid token' }), { revocations: r });
    assert.deepEqual(await auth.authenticate(req(makeToken())), { ok: false, kind: 'unavailable', reason: 'ambiguous_rejection' });
    assert.equal(r.seen.length, 1);
  });

  test('the guard answers revoked with its generic 401 and revocation_store with its 503: no new message for the adminportal', async () => {
    const revoked = failureResponse(REVOKED);
    assert.equal(revoked.status, 401);
    assert.deepEqual(await revoked.json(), { error: 'Not authenticated' });
    assert.equal(revoked.headers.get('www-authenticate'), 'Bearer');
    const down = failureResponse(STORE_DOWN);
    assert.equal(down.status, 503);
    assert.deepEqual(await down.json(), { error: 'Authentication service unavailable' });
    assert.equal(down.headers.get('retry-after'), '5');
  });
});

describe('HTTP mapping of the B3 errors (errors.ts)', () => {
  const quiet = () => {
    const lines: Array<[string, Record<string, unknown>]> = [];
    return { lines, logger: { error: (m: string, f: Record<string, unknown>) => void lines.push([m, f]) } };
  };

  test('the fence\'s SessionRevokedError gives exactly the guard\'s 401 for a revoked token', async () => {
    const got = errorResponse(new SessionRevokedError(), quiet().logger);
    const want = failureResponse(REVOKED);
    assert.equal(got.status, 401);
    assert.deepEqual(await got.json(), await want.json());
    assert.deepEqual([...got.headers.entries()].sort(), [...want.headers.entries()].sort());
  });

  test('L1: the session context errors give the constant 500 body; only the error name is logged', async () => {
    for (const err of [new SessionContextMissingError(), new SessionContextUnexpectedError(), new SessionContextConflictError()]) {
      const q = quiet();
      const res = errorResponse(err, q.logger);
      assert.equal(res.status, 500, err.name);
      assert.deepEqual(await res.json(), { error: 'Internal server error', code: 'internal_error' }, err.name);
      assert.deepEqual(q.lines, [['session context error', { kind: 'session_context', errorType: err.name }]]);
    }
  });

  test('L1 end to end: the HTTP unit of work without a context answers the constant 500 and never takes a connection', async () => {
    let connects = 0;
    const pool: SqlPool = { query: async () => ({ rows: [], rowCount: 0 }), connect: async () => { connects++; throw new Error('never'); }, end: async () => {} };
    const uow = new UnitOfWork({ pool, auditSecret: 'test-audit-secret-0123456789abcdef-b3lookup', requireSession: true });
    const err = await uow.run(async () => 'x').catch((e: unknown) => e);
    const res = errorResponse(err, quiet().logger);
    assert.equal(res.status, 500);
    assert.deepEqual(await res.json(), { error: 'Internal server error', code: 'internal_error' });
    assert.equal(connects, 0);
  });

  test('an uncertain revocation answer at the fence gives 503; a fence lock timeout gives the existing 503 busy', async () => {
    const q = quiet();
    const fp = tokenFingerprint(makeToken());
    const down = errorResponse(new RevocationStoreError('malformed revocation result'), q.logger);
    assert.equal(down.status, 503);
    assert.deepEqual(await down.json(), { error: 'Database unavailable', code: 'database_unavailable' });
    assert.equal(down.headers.get('retry-after'), '5');
    const busy = errorResponse(new TxDatabaseError({ code: '55P03', severity: 'ERROR', schema: null, table: null, column: null, dataType: null, constraint: null }, 'canceling statement due to lock timeout'), q.logger);
    assert.equal(busy.status, 503);
    assert.deepEqual(await busy.json(), { error: 'Database busy: try again', code: 'database_busy' });
    assert.ok(!JSON.stringify(q.lines).includes(fp));
  });
});

let db: TestDb;
describe('revocation lookup through RevocationRepository against a real PostgreSQL test database', () => {
  before(async () => {
    if (pgConfigured) db = await TestDb.open();
  });
  after(async () => {
    await db?.close();
  });

  pgTest('E1 and E4 for real: revoked -> 401; the pool down -> 503; back up -> the revocation is honoured', async () => {
    const f = await db.fresh();
    const t = makeToken();
    let pool: SqlPool = f.pool;
    const live: RevocationReader = { isRevoked: (fp) => new RevocationRepository(pool).isRevoked(fp) };
    const { auth } = setup(okHandler, { revocations: live });
    assert.equal((await auth.authenticate(req(t))).ok, true);
    const outage = f.makePool(1);
    await outage.end(); // an ended pool refuses every query, like an unreachable database
    pool = outage;
    assert.deepEqual(await auth.authenticate(req(t)), STORE_DOWN);
    await logout(f.pool, { fp: tokenFingerprint(t) }); // committed during the outage
    assert.deepEqual(await auth.authenticate(req(t)), STORE_DOWN);
    pool = f.pool; // recovered
    assert.deepEqual(await auth.authenticate(req(t)), REVOKED);
    assert.deepEqual(await auth.authenticate(req(t), { fresh: true }), REVOKED);
  });
});
