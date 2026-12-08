import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { createAdminAuthenticator, type AdminAuthenticator } from '../src/auth/authenticator.ts';
import { guardRequest } from '../src/auth/guard.ts';
import { createIdentityHandler } from '../src/routes/identity.ts';
import { PhysicalRedis } from '../src/lib/redis.ts';
import { MemoryRedis } from './helpers/memoryRedis.ts';
import { assertNoneOf, jsonResp, makeToken, makeUser, recordingFetch, type MeUser } from './helpers/authFixtures.ts';

function setup(reply: MeUser | number | { status: number; error: string }) {
  const { fetchImpl, calls } = recordingFetch(() =>
    typeof reply === 'number' ? jsonResp(reply, {}) : 'status' in reply ? jsonResp(reply.status, { error: reply.error }) : jsonResp(200, { user: reply }),
  );
  const auth = createAdminAuthenticator({ adminApiUrl: 'http://admin.test/api/admin', redis: new PhysicalRedis(new MemoryRedis()), fetchImpl, timeoutMs: 100, logger: { warn() {} } });
  return { auth, calls };
}
const req = (token?: string, url = 'http://physical.test/auth/me') => new Request(url, token ? { headers: { Authorization: `Bearer ${token}` } } : {});

describe('identity route', () => {
  test('200 returns exactly userId and isMainAdmin, and is never cacheable by browsers or proxies', async () => {
    const u = makeUser({ isMainAdmin: true });
    const { auth } = setup(u);
    const res = await createIdentityHandler(auth)(req(makeToken()));
    assert.equal(res.status, 200);
    const body = await res.json();
    assert.deepEqual(body, { userId: u.id, isMainAdmin: true });
    assert.equal(res.headers.get('cache-control'), 'no-store');
    assert.equal(res.headers.get('x-content-type-options'), 'nosniff');
    assert.match(res.headers.get('content-type') ?? '', /application\/json/);
    assertNoneOf(JSON.stringify(body), [u.email, u.telegramId, u.firstName, u.username], 'response body');
  });
  test('missing header gives 401 with a generic body and WWW-Authenticate', async () => {
    const { auth, calls } = setup(makeUser());
    const res = await createIdentityHandler(auth)(req());
    assert.equal(res.status, 401);
    assert.deepEqual(await res.json(), { error: 'Not authenticated' });
    assert.equal(res.headers.get('www-authenticate'), 'Bearer');
    assert.equal(calls.length, 0);
  });
  test('a token only in the query string gives 401 and the admin API is not called', async () => {
    const { auth, calls } = setup(makeUser());
    const res = await createIdentityHandler(auth)(req(undefined, `http://physical.test/auth/me?token=${makeToken()}`));
    assert.equal(res.status, 401);
    assert.equal(calls.length, 0);
  });
  test('confirmed rejections answer 401 with a CONSTANT message; unknown 401/403 replies answer 503', async () => {
    const cases: Array<[{ status: number; error: string }, number, string]> = [
      [{ status: 401, error: 'Duplicate session detected' }, 401, 'Duplicate session detected'],
      [{ status: 403, error: 'Forbidden' }, 401, 'Not authenticated'],
      [{ status: 401, error: 'Invalid token' }, 503, 'Authentication service unavailable'],
      [{ status: 401, error: 'Not authenticated' }, 503, 'Authentication service unavailable'],
    ];
    for (const [reply, status, message] of cases) {
      const res = await createIdentityHandler(setup(reply).auth)(req(makeToken()));
      assert.equal(res.status, status, JSON.stringify(reply));
      assert.deepEqual(await res.json(), { error: message });
    }
  });
  test('a failing admin API gives 503 with Retry-After, and the body never says why', async () => {
    for (const status of [500, 404, 302]) {
      const { auth } = setup(status);
      const res = await createIdentityHandler(auth)(req(makeToken()));
      assert.equal(res.status, 503, String(status));
      assert.equal(res.headers.get('retry-after'), '5');
      assert.deepEqual(await res.json(), { error: 'Authentication service unavailable' });
    }
  });
});

describe('guard: authorization and fresh authentication', () => {
  test('mainAdminOnly: a normal admin gets 403, a main admin passes, a stranger gets 401 (not 403)', async () => {
    const normal = await guardRequest(setup(makeUser({ isMainAdmin: false })).auth, req(makeToken()), { mainAdminOnly: true });
    assert.ok(!normal.ok && normal.response.status === 403);
    if (!normal.ok) assert.deepEqual(await normal.response.json(), { error: 'Forbidden' });
    const main = await guardRequest(setup(makeUser({ isMainAdmin: true })).auth, req(makeToken()), { mainAdminOnly: true });
    assert.ok(main.ok && main.identity.isMainAdmin);
    const stranger = await guardRequest(setup(makeUser({ isMainAdmin: true })).auth, req(), { mainAdminOnly: true });
    assert.ok(!stranger.ok && stranger.response.status === 401);
  });
  test('fresh: true makes every request ask the admin API; the default uses the cache', async () => {
    const cached = setup(makeUser());
    const t1 = makeToken();
    for (let i = 0; i < 3; i++) await guardRequest(cached.auth, req(t1));
    assert.equal(cached.calls.length, 1);
    const fresh = setup(makeUser());
    const t2 = makeToken();
    for (let i = 0; i < 3; i++) await guardRequest(fresh.auth, req(t2), { fresh: true });
    assert.equal(fresh.calls.length, 3);
  });
  test('an authenticator that throws still fails closed with 503', async () => {
    const broken: AdminAuthenticator = {
      authenticate: () => {
        throw new Error('boom with secret-ish text');
      },
    };
    const g = await guardRequest(broken, req(makeToken()));
    assert.ok(!g.ok && g.response.status === 503);
    if (!g.ok) assertNoneOf(await g.response.text(), ['boom', 'secret'], 'response body');
  });
  test('a result that is not ok can never produce access, whatever the reason', async () => {
    for (const result of [
      { ok: false, kind: 'unauthenticated', reason: 'forbidden' },
      { ok: false, kind: 'unauthenticated', reason: 'duplicate_session' },
      { ok: false, kind: 'unauthenticated', reason: 'expired' },
      { ok: false, kind: 'unauthenticated', reason: 'malformed_token' },
      { ok: false, kind: 'unavailable', reason: 'timeout' },
      { ok: false, kind: 'unavailable', reason: 'overloaded' },
      { ok: false, kind: 'unavailable', reason: 'ambiguous_rejection' },
    ] as const) {
      const g = await guardRequest({ authenticate: async () => result }, req(makeToken()));
      assert.equal(g.ok, false);
    }
  });
});

describe('guard: mainAdminOnly implies a fresh check', () => {
  test('every mainAdminOnly request asks the admin API, even for the same token', async () => {
    const { auth, calls } = setup(makeUser({ isMainAdmin: true }));
    const t = makeToken();
    for (let i = 0; i < 3; i++) assert.ok((await guardRequest(auth, req(t), { mainAdminOnly: true })).ok);
    assert.equal(calls.length, 3);
  });
  test('a main admin revoked after a cached normal check is refused at once by mainAdminOnly', async () => {
    let revoked = false;
    const { fetchImpl } = recordingFetch(() => (revoked ? jsonResp(401, { error: 'Duplicate session detected' }) : jsonResp(200, { user: makeUser({ isMainAdmin: true }) })));
    const auth = createAdminAuthenticator({ adminApiUrl: 'http://admin.test/api/admin', redis: new PhysicalRedis(new MemoryRedis()), fetchImpl, timeoutMs: 100, logger: { warn() {} } });
    const t = makeToken();
    assert.ok((await guardRequest(auth, req(t))).ok);
    revoked = true;
    assert.ok((await guardRequest(auth, req(t))).ok, 'a normal request may still use the cached yes');
    const g = await guardRequest(auth, req(t), { mainAdminOnly: true });
    assert.ok(!g.ok && g.response.status === 401);
    if (!g.ok) assert.deepEqual(await g.response.json(), { error: 'Duplicate session detected' });
  });
  test('an expired token on a main-admin route gets 401 "Session expired"', async () => {
    const { auth } = setup(makeUser({ isMainAdmin: true }));
    const g = await guardRequest(auth, req(makeToken({ expMs: Date.now() - 1000 })), { mainAdminOnly: true });
    assert.ok(!g.ok && g.response.status === 401);
    if (!g.ok) assert.deepEqual(await g.response.json(), { error: 'Session expired' });
  });
  test('a normal admin on a main-admin route is 403, and 403 is never used for session problems', async () => {
    const normal = await guardRequest(setup(makeUser({ isMainAdmin: false })).auth, req(makeToken()), { mainAdminOnly: true });
    assert.ok(!normal.ok && normal.response.status === 403);
    const dup = await guardRequest(setup({ status: 401, error: 'Duplicate session detected' }).auth, req(makeToken()), { mainAdminOnly: true });
    assert.ok(!dup.ok && dup.response.status === 401);
  });
});
