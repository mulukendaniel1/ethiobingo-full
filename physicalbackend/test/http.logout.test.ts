// B3 step 6: POST /logout, the withSession route wrappers and the server wiring, through the real app against a real PostgreSQL test
// database (skipped without one).
//   - logout revokes the caller's own token: 204 with no body, one row (user id from the identity, exp from the token), one
//     session.revoked record with an empty payload; afterwards that token gets 401 on every authenticated route, streams included;
//   - I1 10 concurrent logouts, I2 a repeat, I6 a first logout that failed: always exactly one row and one audit record;
//   - I3/O4 tokens refused locally, O2/O6 tokens the admin API rejects, O5 a forged token (503): no row, no 204;
//   - O1/O8 a removed operator: 403 on every other non-GET route, logout still 204;  O3 a cached success after an online revocation;
//   - I5/O7 the revocation lookup down: 503 without the admin API; E3 a fence that times out: nothing written, 503;
//   - E2 open streams end at their next re-check after logout, and connects are refused;
//   - L5 the hub's reads after a write run outside any session context; E5 the production wiring (composeApp, startServer and its
//     default authenticator) honours a revocation, and a failing lookup gives 503 before the admin API is asked;
//   - K5 two fingerprints with the same first 16 hex characters: a write waits on the shared advisory lock, then the full
//     fingerprint decides (no false revocation), with synthetic fingerprints and through HTTP;
//   - audit seq stays gap free (each harness has its own audit secret), and no response or stream byte holds a token or fingerprint.
import { describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { createAdminAuthenticator, type RevocationReader } from '../src/auth/authenticator.ts';
import type { PostgresRuntime } from '../src/db/bootPostgres.ts';
import { snapshotEventReads } from '../src/db/eventReader.ts';
import type { SqlPool } from '../src/db/pgTypes.ts';
import { PostgresAuditStore } from '../src/db/postgresAuditStore.ts';
import { RevocationRepository, RevocationStoreError, SQL, revoke } from '../src/db/revocationRepository.ts';
import { SessionRevokedError, UnitOfWork } from '../src/db/unitOfWork.ts';
import { createLifecycle } from '../src/lifecycle.ts';
import { AuditLog } from '../src/lib/audit.ts';
import { PhysicalRedis } from '../src/lib/redis.ts';
import { current, run as inSession } from '../src/lib/sessionContext.ts';
import { EventHub, type EventHubOptions } from '../src/realtime/hub.ts';
import { composeApp, startServer, type ServerApp } from '../src/server.ts';
import { jsonResp, makeToken, makeUser, recordingFetch } from './helpers/authFixtures.ts';
import { ACCESS_ROUTES, CARTELA_ROUTES, DASHBOARD_ROUTES, EVENT_ROUTES, ROUND_ROUTES, TV_ROUTES, buildAccessApp, testConfig, type Account } from './helpers/httpAccess.ts';
import { MemoryRedis } from './helpers/memoryRedis.ts';
import { TestDb, pgConfigured, pgTest, type FreshSchema } from './helpers/pgTestDb.ts';
import { useGameFixture } from './helpers/gameFixture.ts';
import { selectPatterns } from './helpers/patternFixture.ts';
import { SECRET, USER, gate, logout as revokeDirectly, untilWaiting } from './helpers/revocationBarriers.ts';
import { fpOf, locallyRefused } from './helpers/sessionTokens.ts';
import { SseReader } from './helpers/sseRead.ts';

let db: TestDb;
const PIN = '482916';
const range = (a: number, b: number) => Array.from({ length: b - a + 1 }, (_, i) => a + i);
const count = async (p: SqlPool, sql: string, values: unknown[] = []) => Number((await p.query(sql, values)).rows[0]?.['n']);
const rows = (p: SqlPool) => count(p, 'SELECT count(*)::int AS n FROM physical_session_revocations');
const revokedAudits = (p: SqlPool) => count(p, `SELECT count(*)::int AS n FROM physical_audit WHERE action = 'session.revoked'`);
const allAudits = (p: SqlPool) => count(p, 'SELECT count(*)::int AS n FROM physical_audit');
const NOT_AUTH = { error: 'Not authenticated' };
const AUTH_DOWN = { error: 'Authentication service unavailable' };
// Every authenticated route, with the body a valid request would carry (r-1 stands for any round).
const AUTHENTICATED = [...ACCESS_ROUTES, ...ROUND_ROUTES, ...CARTELA_ROUTES, ...DASHBOARD_ROUTES, ...EVENT_ROUTES, ...TV_ROUTES, ['GET', '/auth/me'] as const];
const NON_GET = [...ACCESS_ROUTES, ...ROUND_ROUTES, ...CARTELA_ROUTES].filter(([m]) => m !== 'GET');

describe('B3 POST /logout and the session fence through the real app', () => {
  before(async () => {
    if (pgConfigured) db = await TestDb.open();
  });
  after(async () => {
    await db?.close();
  });

  // A dashboard with a main admin (PIN set) and an operator who has a round with sold cartelas.
  async function world(f: FreshSchema, opts: { revocations?: RevocationReader; hub?: Omit<EventHubOptions, 'read'> } = {}) {
    const t = buildAccessApp(f.pool, { revocations: opts.revocations ?? new RevocationRepository(f.pool), ...(opts.hub ? { hub: opts.hub } : {}) });
    await useGameFixture(f, { auditSecret: t.cfg.auditSecret }); // P5-B1: an active deck, written into this app's audit chain
    const boss = t.account({ isMainAdmin: true });
    const op = t.account({ isMainAdmin: false });
    assert.equal((await t.send('POST', '/pin', boss, { newPin: PIN })).status, 201);
    assert.equal((await t.send('POST', '/operators', boss, { userId: op.user.id, pin: PIN })).status, 201);
    assert.equal((await t.send('PATCH', '/settings/operator_commission_bp', boss, { value: 1500, expectedVersion: 0, pin: PIN })).status, 200);
    assert.equal((await t.send('POST', '/cartelas', op, { cartelas: range(1, 10) })).status, 201);
    const created = await t.send('POST', '/rounds', op, { drawMode: 'manual-server' });
    assert.equal(created.status, 201, created.text);
    const roundId = (created.json['round'] as { id: string }).id;
    await selectPatterns(f, { auditSecret: t.cfg.auditSecret, roundId }); // P5-C: so it can start
    for (const c of [1, 2]) assert.equal((await t.send('POST', `/rounds/${roundId}/sales`, op, { cartela: c, playerLabel: 'Abebe', clientRequestId: `req-0000000${c}` })).status, 201);
    const logout = (who: Account | string | null) => t.send('POST', '/logout', who);
    return { t, boss, op, roundId, logout };
  }

  const seqsGapFree = async (p: SqlPool) => {
    const s = (await p.query('SELECT seq::int AS seq FROM physical_audit ORDER BY seq')).rows.map((r) => Number(r['seq']));
    return s.every((v, i) => v === i + 1);
  };

  pgTest('logout: 204 with no body, one row and one empty session.revoked record; then 401 on every authenticated route', async () => {
    const f = await db.fresh();
    const w = await world(f);
    const before = await allAudits(f.pool);
    const res = await w.logout(w.op);
    assert.equal(res.status, 204);
    assert.equal(res.text, '');
    const stored = (await f.pool.query('SELECT token_fp, user_id, expires_at FROM physical_session_revocations')).rows;
    assert.equal(stored.length, 1);
    assert.equal(stored[0]?.['token_fp'], fpOf(w.op.token));
    assert.equal(stored[0]?.['user_id'], w.op.user.id, 'the user id of the authenticated identity');
    const exp = JSON.parse(Buffer.from(w.op.token.split('.')[1]!, 'base64url').toString())['exp'] as number;
    assert.equal(new Date(stored[0]?.['expires_at'] as string).getTime(), exp * 1000, "the token's own exp");
    const audit = (await f.pool.query(`SELECT actor_id, payload::jsonb AS p FROM physical_audit WHERE action = 'session.revoked'`)).rows;
    assert.deepEqual(audit, [{ actor_id: w.op.user.id, p: {} }]);
    assert.equal(await allAudits(f.pool), before + 1);
    const calls = w.t.calls.length;
    for (const [m, p, body] of AUTHENTICATED) {
      const r = await w.t.send(m, p.replace('/r-1', `/${w.roundId}`), w.op, body);
      assert.equal(r.status, 401, `${m} ${p}`);
      assert.deepEqual(r.json, NOT_AUTH, `${m} ${p}`);
    }
    assert.equal(w.t.calls.length, calls, 'refused by the revocation lookup: the admin API is never asked again');
    assert.equal((await w.t.send('GET', '/session', w.boss)).status, 200, 'another session is untouched');
    assert.ok(await seqsGapFree(f.pool));
    for (const text of w.t.responses) assert.ok(!text.includes(fpOf(w.op.token)) && !text.includes(w.op.token));
  });

  pgTest('a revoked token cannot write: every non-GET route gets 401 and nothing is written', async () => {
    const f = await db.fresh();
    const w = await world(f);
    assert.equal((await w.logout(w.op)).status, 204);
    const audits = await allAudits(f.pool);
    for (const [m, p, body] of NON_GET) assert.equal((await w.t.send(m, p.replace('/r-1', `/${w.roundId}`), w.op, body)).status, 401, `${m} ${p}`);
    assert.equal(await allAudits(f.pool), audits);
  });

  pgTest('I1 and I2: 10 concurrent logouts of one token all get 204; one row, one audit record; a repeat changes nothing', async () => {
    const f = await db.fresh({ poolMax: 12 });
    const w = await world(f);
    const all = await Promise.all(Array.from({ length: 10 }, () => w.logout(w.op)));
    assert.deepEqual(all.map((r) => r.status), Array(10).fill(204));
    assert.equal(await rows(f.pool), 1);
    assert.equal(await revokedAudits(f.pool), 1);
    const audits = await allAudits(f.pool);
    assert.equal((await w.logout(w.op)).status, 204, 'I2: after the commit');
    assert.equal(await rows(f.pool), 1);
    assert.equal(await allAudits(f.pool), audits, 'no transaction, no audit record');
    assert.ok(await seqsGapFree(f.pool));
  });

  pgTest('I3 and O4: tokens refused locally get 401 with no row, no audit record and no admin API call', async () => {
    const f = await db.fresh();
    const w = await world(f);
    assert.equal((await w.logout(w.op)).status, 204);
    const calls = w.t.calls.length;
    const audits = await allAudits(f.pool);
    const expiredCopyOfRevoked = makeToken({ expMs: Date.now() - 1 });
    for (const [label, header] of [...locallyRefused(), ['an expired copy', `Bearer ${expiredCopyOfRevoked}`] as [string, string]]) {
      const r = await w.t.app.handle(new Request('http://localhost/logout', { method: 'POST', headers: header === null ? {} : { Authorization: header } }));
      assert.equal(r.status, 401, label);
    }
    assert.equal(w.t.calls.length, calls);
    assert.equal(await rows(f.pool), 1);
    assert.equal(await allAudits(f.pool), audits);
  });

  pgTest('O2, O6, I4: a token the admin API rejects (revoked online, duplicate session) gets 401 and no row', async () => {
    const f = await db.fresh();
    const w = await world(f);
    const other = w.t.account({ isMainAdmin: false });
    w.t.replaceSession(other);
    const r1 = await w.logout(other);
    assert.equal(r1.status, 401);
    assert.deepEqual(r1.json, { error: 'Duplicate session detected' });
    assert.equal((await w.t.send('GET', '/session', other)).status, 401, 'the rejection is recorded: refused at once afterwards');
    const fresh = w.t.account({ isMainAdmin: false });
    w.t.revokeSession(fresh);
    assert.equal((await w.logout(fresh)).status, 401, 'online revocation, no cached success');
    assert.equal((await w.t.send('GET', '/session', fresh)).status, 401);
    assert.equal(await rows(f.pool), 0);
    assert.equal(await revokedAudits(f.pool), 0);
  });

  pgTest('O3: online revocation within the 30 s cache window: logout is served from the cache, revokes, then 401 everywhere', async () => {
    const f = await db.fresh();
    const w = await world(f);
    assert.equal((await w.t.send('GET', '/session', w.op)).status, 200); // a cached success
    w.t.revokeSession(w.op);
    assert.equal((await w.logout(w.op)).status, 204);
    assert.equal(await rows(f.pool), 1);
    assert.equal((await w.t.send('GET', '/session', w.op)).status, 401);
    assert.equal((await w.t.send('POST', `/rounds/${w.roundId}/sales`, w.op, { cartela: 3, playerLabel: 'x', clientRequestId: 'req-00000003' })).status, 401);
  });

  pgTest('O5: a forged JWT-shaped token with a future exp gets 503, never 204; no row, no audit record', async () => {
    const f = await db.fresh();
    const w = await world(f);
    const forged = makeToken();
    w.t.forge(forged);
    const r = await w.logout(forged);
    assert.equal(r.status, 503);
    assert.deepEqual(r.json, AUTH_DOWN);
    assert.equal(await rows(f.pool), 0);
    assert.equal(await revokedAudits(f.pool), 0);
  });

  pgTest('O1 and O8: a removed operator gets 403 on every other non-GET route, and can still log out (204); then 401 everywhere', async () => {
    const f = await db.fresh();
    const w = await world(f);
    assert.equal((await w.t.send('POST', `/operators/${w.op.user.id}/remove`, w.boss, { pin: PIN })).status, 200);
    for (const [m, p, body] of NON_GET) {
      const r = await w.t.send(m, p.replace('/r-1', `/${w.roundId}`), w.op, body);
      assert.equal(r.status, 403, `${m} ${p}: every non-GET route except logout goes through requireAccess`);
    }
    assert.equal((await w.t.send('GET', '/events', w.op)).status, 403);
    assert.equal((await w.logout(w.op)).status, 204);
    const stored = (await f.pool.query('SELECT user_id FROM physical_session_revocations')).rows;
    assert.deepEqual(stored, [{ user_id: w.op.user.id }]);
    assert.equal(await revokedAudits(f.pool), 1);
    assert.equal((await w.t.send('GET', '/session', w.op)).status, 401);
    assert.equal((await w.t.send('GET', '/auth/me', w.op)).status, 401);
  });

  pgTest('I5 and O7: the revocation lookup down gives 503 on logout and on every route, without asking the admin API', async () => {
    const f = await db.fresh();
    const repo = new RevocationRepository(f.pool);
    const state = { down: false };
    const reader: RevocationReader = { isRevoked: (fp) => (state.down ? Promise.reject(new RevocationStoreError('revocation lookup failed', '08006')) : repo.isRevoked(fp)) };
    const w = await world(f, { revocations: reader });
    state.down = true;
    const calls = w.t.calls.length;
    const r = await w.logout(w.op);
    assert.equal(r.status, 503);
    assert.deepEqual(r.json, AUTH_DOWN);
    for (const [m, p, body] of AUTHENTICATED) assert.equal((await w.t.send(m, p.replace('/r-1', `/${w.roundId}`), w.op, body)).status, 503, `${m} ${p}`);
    assert.equal(w.t.calls.length, calls, 'the admin API is not asked');
    assert.equal(await rows(f.pool), 0);
    state.down = false;
    assert.equal((await w.logout(w.op)).status, 204, 'after recovery');
    assert.equal(await rows(f.pool), 1);
  });

  pgTest('E3, O7 and I6: a fence that times out writes nothing (503) for a write and for logout; the next logout then revokes', async () => {
    const f = await db.fresh({ poolMax: 8 });
    const w = await world(f);
    const holder = await f.pool.connect();
    const audits = await allAudits(f.pool);
    const draws = await count(f.pool, 'SELECT count(*)::int AS n FROM physical_draws');
    try {
      await holder.query('BEGIN');
      await holder.query(SQL.lockExclusive, [fpOf(w.op.token)]); // as if a logout of this token held the fence (5 s lock_timeout)
      const [draw, out] = await Promise.all([
        w.t.send('POST', `/rounds/${w.roundId}/start`, w.op),
        w.logout(w.op),
      ]);
      assert.equal(draw.status, 503, draw.text);
      assert.equal(draw.json['code'], 'database_busy');
      assert.equal(out.status, 503, out.text);
      assert.equal(out.json['code'], 'database_busy');
    } finally {
      await holder.query('ROLLBACK').catch(() => undefined);
      holder.release();
    }
    assert.equal(await allAudits(f.pool), audits, 'nothing written, no audit record');
    assert.equal(await count(f.pool, 'SELECT count(*)::int AS n FROM physical_draws'), draws);
    assert.equal(await rows(f.pool), 0);
    assert.ok(await seqsGapFree(f.pool));
    assert.equal((await w.logout(w.op)).status, 204, 'I6: the earlier logout rolled back; this one revokes');
    assert.equal(await rows(f.pool), 1);
    assert.equal(await revokedAudits(f.pool), 1);
  });

  pgTest('E2: after logout, open /events and /tv/events streams end at their next re-check, and a new connect gets 401', async () => {
    const f = await db.fresh({ poolMax: 8 });
    const w = await world(f, { hub: { reauthMs: 50, reauthTimeoutMs: 2000 } });
    const open = (path: string) => w.t.app.handle(new Request(`http://localhost${path}`, { headers: { Authorization: `Bearer ${w.op.token}` } }));
    const streams = await Promise.all(['/events', '/tv/events'].map(async (p) => {
      const res = await open(p);
      assert.equal(res.status, 200, p);
      return new SseReader(res.body!);
    }));
    for (const s of streams) await s.read((r) => r.events.length > 0, 2000);
    assert.equal((await w.logout(w.op)).status, 204);
    const t0 = Date.now();
    for (const s of streams) {
      await s.read(() => false, 3000);
      assert.equal(s.done, true, 'the stream ended');
    }
    assert.ok(Date.now() - t0 < 3000);
    for (const p of ['/events', '/tv/events']) assert.equal((await open(p)).status, 401, p);
    for (const s of streams) assert.ok(!s.raw.includes('session.revoked') && !s.raw.includes(fpOf(w.op.token)) && !s.raw.includes(w.op.user.id));
  });

  pgTest('L5 and E5 (composeApp): the hub reads after a write outside any session context; the composed app honours logout', async () => {
    const f = await db.fresh({ poolMax: 6 });
    const cfg = testConfig();
    const pg = {
      pool: f.pool,
      audit: new AuditLog(new PostgresAuditStore(f.pool), cfg.auditSecret),
      uow: new UnitOfWork({ pool: f.pool, auditSecret: cfg.auditSecret }),
      writesAllowed: () => true,
    } as unknown as PostgresRuntime;
    const boss = { user: makeUser({ isMainAdmin: true }), token: makeToken() };
    const { fetchImpl } = recordingFetch((call) => ((call.headers['authorization'] ?? '') === `Bearer ${boss.token}` ? jsonResp(200, { user: boss.user }) : jsonResp(401, { error: 'Duplicate session detected' })));
    const redis = new PhysicalRedis(new MemoryRedis());
    const auth = createAdminAuthenticator({ adminApiUrl: cfg.adminApiUrl, redis, fetchImpl, timeoutMs: 100, logger: { warn() {} }, revocations: new RevocationRepository(f.pool) });
    const contexts: unknown[] = [];
    const reads = snapshotEventReads(f.pool);
    const hub = new EventHub({ read: (fn) => (contexts.push(current()), reads(fn)), reauthMs: 50, reauthTimeoutMs: 2000 });
    const app: ServerApp = composeApp(cfg, pg, auth, redis, hub);
    const send = (method: string, path: string, body?: unknown) =>
      app.handle(new Request(`http://localhost${path}`, { method, headers: { Authorization: `Bearer ${boss.token}`, 'content-type': 'application/json' }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) }));
    const stream = await send('GET', '/events');
    assert.equal(stream.status, 200);
    const reader = new SseReader(stream.body!);
    await reader.read((r) => r.events.length > 0, 2000);
    const before = contexts.length;
    assert.equal((await send('POST', '/pin', { newPin: PIN })).status, 201, 'a write on the HTTP unit of work inside withSession');
    await reader.read((r) => r.events.length > 1 || contexts.length > before, 1000);
    await new Promise((r) => setTimeout(r, 50));
    assert.ok(contexts.length > before, 'the write woke the hub');
    assert.deepEqual(contexts.filter((c) => c !== undefined), [], 'no hub read ever ran inside a session context');
    assert.equal((await send('POST', '/logout')).status, 204);
    assert.equal((await send('GET', '/session')).status, 401);
    await reader.read(() => false, 2000);
    assert.equal(reader.done, true);
    await hub.close();
  });

  pgTest('E5 (startServer): the default authenticator is wired to the revocation repository on the main pool, ahead of the admin API', async () => {
    const f = await db.fresh();
    const token = makeToken();
    const live = { user: makeUser({ isMainAdmin: false }), token: makeToken() };
    await revokeDirectly(f.pool, { fp: fpOf(token), userId: 'u-e5' });
    // The main pool, with the revocation lookup failing on demand (as a lost connection would); every other statement goes through.
    const lookup = { down: false };
    const pool = new Proxy(f.pool, {
      get(target, key) {
        if (key === 'query') {
          return (sql: string, values?: unknown[]) =>
            lookup.down && sql === SQL.lookup ? Promise.reject(Object.assign(new Error('connection terminated'), { code: '08006' })) : target.query(sql, values);
        }
        const value = Reflect.get(target, key, target) as unknown;
        return typeof value === 'function' ? (value as (...a: unknown[]) => unknown).bind(target) : value;
      },
    });
    // The production default authenticator captures the global fetch when it is built: every admin API call is counted here.
    const adminCalls: string[] = [];
    const realFetch = globalThis.fetch;
    globalThis.fetch = (async (_url: unknown, init?: RequestInit) => {
      const auth = new Headers(init?.headers).get('authorization') ?? '';
      adminCalls.push(auth === `Bearer ${live.token}` ? 'live' : 'other');
      return auth === `Bearer ${live.token}` ? jsonResp(200, { user: live.user }) : jsonResp(401, { error: 'Invalid token' });
    }) as typeof fetch;
    const cfg = testConfig();
    const exits: number[] = [];
    const lifecycle = createLifecycle({ exit: (c) => void exits.push(c), logger: { info() {}, error() {} } });
    let app: ServerApp | null = null;
    try {
    await startServer(cfg, lifecycle, {
      bootPostgres: async () => ({
        pool,
        audit: new AuditLog(new PostgresAuditStore(f.pool), cfg.auditSecret),
        uow: new UnitOfWork({ pool: f.pool, auditSecret: cfg.auditSecret }),
        connection: { database: 'physical_test', user: 'u', serverVersionNum: 170000, serverEncoding: 'UTF8', serverPort: 5434 },
        migrations: { applied: [], alreadyApplied: [] },
        chain: { count: 0, head: null },
        recovery: { roundsValidated: 0, recovered: [] },
        writesAllowed: () => true,
        stop: async () => undefined,
      }),
      openRedis: () => ({ redis: new PhysicalRedis(new MemoryRedis()), close: async () => undefined }),
      // no createAuthenticator: the production default, which would have to ask the (unreachable) admin API without the reader
      listen: (a) => ((app = a), { stop: async () => undefined }),
    });
    assert.ok(app !== null);
    const served = app as ServerApp;
    const get = (t: string) => served.handle(new Request('http://localhost/session', { headers: { Authorization: `Bearer ${t}` } }));
    // 1. revoked: 401 from the lookup, the admin API never asked
    const r = await get(token);
    assert.equal(r.status, 401, 'refused by the revocation lookup, before any admin API call');
    assert.deepEqual(await r.json(), NOT_AUTH);
    const out = await served.handle(new Request('http://localhost/logout', { method: 'POST', headers: { Authorization: `Bearer ${token}` } }));
    assert.equal(out.status, 204, 'already revoked: signed out');
    assert.deepEqual(adminCalls, []);
    // 2. the lookup fails: 503 for a live token and for the revoked one, logout included, the admin API never asked
    lookup.down = true;
    for (const [t, label] of [[live.token, 'a live token'], [token, 'the revoked token']] as const) {
      const down = await get(t);
      assert.equal(down.status, 503, label);
      assert.deepEqual(await down.json(), AUTH_DOWN, label);
      const lo = await served.handle(new Request('http://localhost/logout', { method: 'POST', headers: { Authorization: `Bearer ${t}` } }));
      assert.equal(lo.status, 503, `logout, ${label}`);
    }
    assert.deepEqual(adminCalls, [], 'fail closed before the admin API');
    assert.equal(await rows(f.pool), 1);
    // 3. control: the lookup back, a live unrevoked token reaches the admin API (one call) and is authenticated (GET /auth/me needs no
    //    allowlist role; GET /session would answer 403 for this non-operator)
    lookup.down = false;
    const me = await served.handle(new Request('http://localhost/auth/me', { headers: { Authorization: `Bearer ${live.token}` } }));
    assert.equal(me.status, 200, await me.clone().text());
    assert.deepEqual(adminCalls, ['live']);
    await lifecycle.shutdown('test done');
    assert.deepEqual(exits, [0]);
    } finally {
      globalThis.fetch = realFetch;
    }
  });

  pgTest('K5 (two synthetic fingerprints, one 64-bit key): the production HTTP unit of work waits on the shared lock, then decides by the full fingerprint', async () => {
    const f = await db.fresh({ poolMax: 6 });
    const prefix = randomBytes(8).toString('hex');
    const fpA = `${prefix}${'a'.repeat(48)}`;
    const fpB = `${prefix}${'b'.repeat(48)}`;
    assert.equal(fpA.length, 64);
    assert.equal(fpA.slice(0, 16), fpB.slice(0, 16));
    assert.notEqual(fpA, fpB);
    const httpUow = new UnitOfWork({ pool: f.pool, auditSecret: SECRET, requireSession: true });
    const repo = new RevocationRepository(f.pool);
    const writeAs = (fp: string) => inSession(fp, () => httpUow.run(async (tx) => (await tx.audit.append({ actorId: USER, action: 'b3.test.write', payload: {} })).seq));
    const reached = gate();
    const release = gate();
    const logoutA = inSession(fpA, () =>
      httpUow.runExclusive(async (tx) => {
        await revoke(tx, { fp: fpA, userId: USER, expiresAt: new Date(Date.now() + 3_600_000) });
        reached.open();
        await release.wait();
      }),
    );
    await reached.wait(); // A's logout holds the exclusive lock on the shared key, its row not yet committed
    let settled = false;
    const writeB = writeAs(fpB).finally(() => (settled = true));
    await untilWaiting(f.pool, 1);
    assert.equal(settled, false, "B's write waits: the two fingerprints share one advisory lock");
    release.open();
    await logoutA;
    const seq = await writeB;
    assert.ok(seq > 0, "after A's commit, B's write commits: its lookup is on the full fingerprint, not the key");
    assert.equal(await repo.isRevoked(fpA), true);
    assert.equal(await repo.isRevoked(fpB), false, 'no false revocation');
    assert.deepEqual((await f.pool.query('SELECT token_fp FROM physical_session_revocations')).rows, [{ token_fp: fpA }]);
    assert.ok((await writeAs(fpB)) > seq, 'B keeps writing');
    await assert.rejects(writeAs(fpA), SessionRevokedError, 'A is refused');
    assert.equal(await revokedAudits(f.pool), 1);
    assert.ok(await seqsGapFree(f.pool));
  });

  pgTest('K5 (through HTTP): a synthetic fingerprint sharing the first 16 hex characters of a real token\'s fingerprint', async () => {
    const f = await db.fresh({ poolMax: 8 });
    const w = await world(f);
    const fpA = fpOf(w.op.token); // SHA-256 of the token: cannot be chosen, so its partner is built from its prefix
    const fpB = `${fpA.slice(0, 16)}${[...fpA.slice(16)].map((c) => (c === '0' ? '1' : '0')).join('')}`;
    assert.equal(fpB.length, 64);
    assert.notEqual(fpA, fpB);
    const reached = gate();
    const release = gate();
    const logoutB = revokeDirectly(f.pool, { fp: fpB }, { held: async () => (reached.open(), release.wait()) });
    await reached.wait(); // the other token's logout holds the exclusive lock on the shared key
    let settled = false;
    const sale = w.t.send('POST', `/rounds/${w.roundId}/sales`, w.op, { cartela: 3, playerLabel: 'Abebe', clientRequestId: 'req-00000003' }).finally(() => (settled = true));
    await untilWaiting(f.pool, 1);
    assert.equal(settled, false, "the operator's sale waits on the shared advisory lock");
    release.open();
    await logoutB;
    const r = await sale;
    assert.equal(r.status, 201, r.text);
    assert.equal((await w.t.send('GET', '/session', w.op)).status, 200, 'the operator is not revoked: the lookup is on the full fingerprint');
    assert.deepEqual((await f.pool.query('SELECT token_fp FROM physical_session_revocations')).rows, [{ token_fp: fpB }]);
    assert.equal((await w.logout(w.op)).status, 204, 'and can still log out');
    assert.equal(await rows(f.pool), 2);
    assert.equal((await w.t.send('GET', '/session', w.op)).status, 401);
  });
});
