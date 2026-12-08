// B3b: Physical session tokens and the authenticators, without a database: the token format, the bearer parser for both token kinds,
// every decision on a looked-up session row, the local authenticator (one lookup per request, by SHA-256 only, 503 on doubt), the
// combined authenticator (a pbs_ token never reaches Online Bingo; an Online identity never passes as a Physical account) and the
// guard's answers (password_change_required, disabled, suspended). The same rules against PostgreSQL: test/pg.accountAuth.test.ts.
import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import type { AdminAuthenticator } from '../src/auth/authenticator.ts';
import { parseAnyBearerHeader, parseBearerHeader } from '../src/auth/bearer.ts';
import { guardRequest } from '../src/auth/guard.ts';
import { SESSION_TOKEN_RE, combineAuthenticators, createLocalAuthenticator, decideLocalSession, newSessionToken } from '../src/auth/localSession.ts';
import { LOCAL_SESSION_SQL, localSessionUsable, SessionStoreError } from '../src/db/accountSessionReader.ts';
import type { AuthResult } from '../src/auth/types.ts';
import type { SqlQueryable } from '../src/db/pgTypes.ts';
import { newAccountId, newSessionId } from '../src/domain/account.ts';
import { makeToken } from './helpers/authFixtures.ts';

const req = (token?: string) => new Request('http://localhost/x', token === undefined ? {} : { headers: { authorization: `Bearer ${token}` } });
const sha = (t: string) => createHash('sha256').update(t, 'utf8').digest('hex');

function row(over: Record<string, unknown> = {}): Record<string, unknown> {
  return { session_id: newSessionId(), user_id: newAccountId(), ended: false, end_reason: null, expired: false, must_change_password: false, on_allowlist: true, suspended: false, ...over };
}

function fakeDb(answer: () => unknown[] | Promise<unknown[]>) {
  const calls: Array<{ sql: string; values: unknown[] }> = [];
  const db: SqlQueryable = {
    async query(sql: string, values: unknown[] = []) {
      calls.push({ sql, values });
      return { rows: await answer() } as Awaited<ReturnType<SqlQueryable['query']>>;
    },
  };
  return { db, calls };
}

const quiet = { warn() {} };

describe('B3b session tokens', () => {
  test('a token is pbs_ and 43 base64url characters (32 random bytes), different every time', () => {
    const seen = new Set<string>();
    for (let i = 0; i < 200; i++) {
      const t = newSessionToken();
      assert.match(t, SESSION_TOKEN_RE);
      assert.equal(Buffer.from(t.slice(4), 'base64url').length, 32);
      seen.add(t);
    }
    assert.equal(seen.size, 200);
  });

  test('parseAnyBearerHeader tells the two kinds apart; the JWT-only parser still refuses a Physical token', () => {
    const t = newSessionToken();
    assert.deepEqual(parseAnyBearerHeader(`Bearer ${t}`), { ok: true, token: t, kind: 'physical' });
    const jwt = makeToken();
    assert.deepEqual(parseAnyBearerHeader(`Bearer ${jwt}`), { ok: true, token: jwt, kind: 'jwt' });
    assert.equal(parseBearerHeader(`Bearer ${t}`).ok, false);
    for (const bad of [`Bearer ${t}x`, `Bearer ${t.slice(0, -1)}`, `Bearer pbs_${'a'.repeat(42)}!`, `Bearer  ${t}`, t, `Basic ${t}`]) {
      assert.deepEqual(parseAnyBearerHeader(bad), { ok: false, reason: 'malformed_header' }, bad);
    }
    assert.deepEqual(parseAnyBearerHeader(null), { ok: false, reason: 'missing_header' });
  });
});

describe('B3b decideLocalSession: every branch', () => {
  test('an open, unexpired, allowlisted, unsuspended session is the account, never a main admin', () => {
    const r = row({ must_change_password: true });
    const res = decideLocalSession(r);
    assert.ok(res.ok);
    assert.deepEqual(res.identity, { userId: r['user_id'], isMainAdmin: false, physical: { sessionId: r['session_id'], mustChangePassword: true } });
  });

  test('unknown, ended (each reason), expired, disabled and suspended sessions are refused; ended wins over the rest', () => {
    const no = (r: AuthResult) => (r.ok ? 'ok' : `${r.kind}:${r.reason}`);
    assert.equal(no(decideLocalSession(undefined)), 'unauthenticated:unknown_session');
    assert.equal(no(decideLocalSession(row({ ended: true, end_reason: 'replaced' }))), 'unauthenticated:duplicate_session');
    assert.equal(no(decideLocalSession(row({ ended: true, end_reason: 'expired' }))), 'unauthenticated:expired');
    for (const reason of ['logout', 'password_changed', 'reset', 'disabled']) {
      assert.equal(no(decideLocalSession(row({ ended: true, end_reason: reason, expired: true, on_allowlist: false }))), 'unauthenticated:revoked', reason);
    }
    assert.equal(no(decideLocalSession(row({ expired: true, on_allowlist: false }))), 'unauthenticated:expired');
    assert.equal(no(decideLocalSession(row({ on_allowlist: false, suspended: true }))), 'unauthenticated:account_disabled');
    assert.equal(no(decideLocalSession(row({ suspended: true }))), 'unauthenticated:account_suspended');
  });

  test('a row that is not exactly as expected is no certain answer: 503, never accepted', () => {
    const bad = [
      row({ ended: 'f' }), row({ expired: null }), row({ on_allowlist: 1 }), row({ suspended: undefined }), row({ must_change_password: 'false' }),
      row({ user_id: 'op-1' }), row({ user_id: 42 }), row({ session_id: null }), row({ ended: true, end_reason: 'timeout' }),
    ];
    for (const r of bad) {
      const res = decideLocalSession(r);
      assert.ok(!res.ok && res.kind === 'unavailable' && res.reason === 'session_store', JSON.stringify(r));
    }
  });
});

describe('B3b local authenticator', () => {
  test('every request is looked up again (no cache), by the token hash only: the token itself never leaves', async () => {
    const r = row();
    const { db, calls } = fakeDb(() => [r]);
    const local = createLocalAuthenticator({ db, logger: quiet });
    const t = newSessionToken();
    for (let i = 0; i < 3; i++) assert.ok((await local.authenticate(req(t))).ok);
    assert.equal(calls.length, 3);
    for (const c of calls) {
      assert.equal(c.sql, LOCAL_SESSION_SQL);
      assert.deepEqual(c.values, [sha(t)]);
      assert.ok(!JSON.stringify(c).includes(t));
    }
  });

  test('a database error or an odd result answers 503 session_store; the log holds nothing from the driver or the token', async () => {
    const logged: string[] = [];
    const t = newSessionToken();
    const thrower = fakeDb(() => { throw new Error(`connection lost; token ${t}`); });
    const res = await createLocalAuthenticator({ db: thrower.db, logger: { warn: (m, f) => void logged.push(JSON.stringify({ m, f })) } }).authenticate(req(t));
    assert.deepEqual(res, { ok: false, kind: 'unavailable', reason: 'session_store' });
    assert.ok(logged.length === 1 && !logged[0]!.includes(t) && !logged[0]!.includes('connection lost'));
    for (const rows of [[row(), row()], 'x' as unknown as unknown[]]) {
      const { db } = fakeDb(() => rows);
      assert.deepEqual(await createLocalAuthenticator({ db, logger: quiet }).authenticate(req(t)), { ok: false, kind: 'unavailable', reason: 'session_store' });
    }
  });

  test('a missing or malformed header, or a JWT, is refused without a lookup', async () => {
    const { db, calls } = fakeDb(() => [row()]);
    const local = createLocalAuthenticator({ db, logger: quiet });
    assert.deepEqual(await local.authenticate(req()), { ok: false, kind: 'unauthenticated', reason: 'missing_header' });
    assert.deepEqual(await local.authenticate(req('pbs_short')), { ok: false, kind: 'unauthenticated', reason: 'malformed_header' });
    assert.deepEqual(await local.authenticate(req(makeToken())), { ok: false, kind: 'unauthenticated', reason: 'malformed_token' });
    assert.equal(calls.length, 0);
  });

  test('the write fence: usable only on exactly one row; anything odd throws SessionStoreError', async () => {
    const fp = sha(newSessionToken());
    assert.equal(await localSessionUsable(fakeDb(() => [{ usable: 1 }]).db, fp), true);
    assert.equal(await localSessionUsable(fakeDb(() => []).db, fp), false);
    await assert.rejects(localSessionUsable(fakeDb(() => [{ usable: 1 }, { usable: 1 }]).db, fp), SessionStoreError);
    await assert.rejects(localSessionUsable(fakeDb(() => []).db, 'not-a-fingerprint'), SessionStoreError);
  });
});

describe('B3b combined authenticator', () => {
  function online(result: AuthResult) {
    const calls: string[] = [];
    const forgotten: string[] = [];
    const a: AdminAuthenticator = {
      async authenticate(r) {
        calls.push(r.headers.get('authorization') ?? '');
        return result;
      },
      async forget(fp) {
        forgotten.push(fp);
      },
    };
    return { a, calls, forgotten };
  }
  const localOk: AdminAuthenticator = { authenticate: async () => decideLocalSession(row()) };

  test('a Physical token goes to the local authenticator only: Online Bingo never sees it', async () => {
    const o = online({ ok: true, identity: { userId: 'admin-1', isMainAdmin: true }, source: 'upstream' });
    const res = await combineAuthenticators(o.a, localOk).authenticate(req(newSessionToken()));
    assert.ok(res.ok && res.identity.isMainAdmin === false && res.identity.physical !== undefined);
    assert.equal(o.calls.length, 0);
  });

  test('anything else goes to Online Bingo unchanged; forget() is Online only', async () => {
    const o = online({ ok: true, identity: { userId: 'admin-1', isMainAdmin: true }, source: 'cache' });
    const both = combineAuthenticators(o.a, { authenticate: async () => assert.fail('local must not be asked') });
    assert.deepEqual(await both.authenticate(req(makeToken())), { ok: true, identity: { userId: 'admin-1', isMainAdmin: true }, source: 'cache' });
    assert.equal((await both.authenticate(req())).ok, true, 'missing header: Online decides, as before');
    await both.forget?.('f'.repeat(64));
    assert.deepEqual(o.forgotten, ['f'.repeat(64)]);
  });

  test('an Online identity that looks like a Physical account is refused', async () => {
    for (const identity of [{ userId: newAccountId(), isMainAdmin: false }, { userId: newAccountId(), isMainAdmin: true },
      { userId: 'op-1', isMainAdmin: false, physical: { sessionId: newSessionId(), mustChangePassword: false } }]) {
      const o = online({ ok: true, identity, source: 'upstream' });
      assert.deepEqual(await combineAuthenticators(o.a, localOk).authenticate(req(makeToken())), { ok: false, kind: 'unauthenticated', reason: 'forbidden' });
    }
  });
});

describe('B3b guard answers', () => {
  const as = (result: AuthResult): AdminAuthenticator => ({ authenticate: async () => result });
  const physical = (mustChangePassword: boolean): AuthResult => ({ ok: true, identity: { userId: newAccountId(), isMainAdmin: false, physical: { sessionId: newSessionId(), mustChangePassword } }, source: 'upstream' });

  test('while the password must be changed, every route answers 403 password_change_required except those that allow it', async () => {
    const g = await guardRequest(as(physical(true)), req('x'));
    assert.ok(!g.ok);
    assert.equal(g.response.status, 403);
    assert.equal(((await g.response.json()) as Record<string, unknown>)['code'], 'password_change_required');
    for (const opts of [{ fresh: true }, { mainAdminOnly: true }]) assert.equal((await guardRequest(as(physical(true)), req('x'), opts)).ok, false);
    assert.ok((await guardRequest(as(physical(true)), req('x'), { allowPasswordChangeRequired: true })).ok);
    assert.ok((await guardRequest(as(physical(false)), req('x'))).ok);
  });

  test('a Physical session is never a main admin', async () => {
    const g = await guardRequest(as(physical(false)), req('x'), { mainAdminOnly: true });
    assert.ok(!g.ok && g.response.status === 403);
  });

  test('disabled and suspended answer 403 with their code; ended sessions 401; no certain answer 503', async () => {
    const status = async (reason: string, kind = 'unauthenticated') => {
      const g = await guardRequest(as({ ok: false, kind, reason } as AuthResult), req('x'));
      assert.ok(!g.ok);
      return [g.response.status, (await g.response.json()) as Record<string, unknown>] as const;
    };
    assert.deepEqual(await status('account_disabled'), [403, { error: 'This account is disabled', code: 'account_disabled' }]);
    assert.deepEqual(await status('account_suspended'), [403, { error: 'This account is suspended', code: 'account_suspended' }]);
    assert.deepEqual(await status('duplicate_session'), [401, { error: 'Duplicate session detected' }]);
    assert.deepEqual(await status('revoked'), [401, { error: 'Not authenticated' }]);
    assert.deepEqual(await status('unknown_session'), [401, { error: 'Not authenticated' }]);
    assert.equal((await status('session_store', 'unavailable'))[0], 503);
  });
});
