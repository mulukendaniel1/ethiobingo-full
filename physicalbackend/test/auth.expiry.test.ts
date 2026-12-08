import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { tokenFingerprint } from '../src/auth/bearer.ts';
import { encodeIdentity } from '../src/auth/cache.ts';
import { jsonResp, makeRawToken, makeToken, makeUser, makeUserId } from './helpers/authFixtures.ts';
import { kinds, req, setup } from './helpers/authSetup.ts';

const okHandler = () => jsonResp(200, { user: makeUser() });

describe('expired tokens are refused before any cache or network use', () => {
  test('an expired token gets 401 expired with no admin API call and no Redis call (normal and fresh)', async () => {
    const { auth, calls, faulty, clock } = setup(okHandler);
    const t = makeToken({ expMs: clock.t - 1 });
    for (const fresh of [false, true]) {
      assert.deepEqual(await auth.authenticate(req(t), { fresh }), { ok: false, kind: 'unauthenticated', reason: 'expired' });
    }
    assert.equal(calls.length, 0);
    assert.equal(faulty.getCalls + faulty.setCalls + faulty.delCalls, 0);
  });
  test('a token expiring exactly now is expired', async () => {
    const { auth, clock } = setup(okHandler);
    assert.deepEqual(await auth.authenticate(req(makeToken({ expMs: clock.t }))), { ok: false, kind: 'unauthenticated', reason: 'expired' });
  });
  test('a planted cache entry is NEVER served once the token has expired', async () => {
    const { auth, mem, faulty, clock, calls } = setup(okHandler);
    const t = makeToken({ expMs: clock.t + 10_000 });
    await auth.authenticate(req(t)); // caches
    clock.t += 9_999;
    assert.equal(((await auth.authenticate(req(t))) as { source?: string }).source, 'cache');
    // plant a long-lived entry directly, as if Redis kept it past the token's life
    await mem.set(`physical:auth:${tokenFingerprint(t)}`, encodeIdentity({ userId: makeUserId(), isMainAdmin: true }), { pxMs: 60_000 });
    clock.t += 1; // now == exp
    const before = faulty.getCalls;
    assert.deepEqual(await auth.authenticate(req(t)), { ok: false, kind: 'unauthenticated', reason: 'expired' });
    assert.equal(faulty.getCalls, before, 'expiry is decided before Redis is even asked');
    assert.equal(calls.length, 1);
  });
});

describe('cache lifetime is capped at the token life', () => {
  test('TTL is the smaller of 30 s and the remaining life', async () => {
    const cases: Array<[number, number]> = [[60_000, 30_000], [30_000, 30_000], [12_000, 12_000], [1_500, 1_500], [1_000, 1_000]];
    for (const [remaining, expectedTtl] of cases) {
      const { auth, mem, clock } = setup(okHandler);
      await auth.authenticate(req(makeToken({ expMs: clock.t + remaining })));
      const entries = Object.entries(mem.dump());
      assert.equal(entries.length, 1, `remaining ${remaining}`);
      assert.equal(entries[0]![1].ttlMs, expectedTtl, `remaining ${remaining}`);
    }
  });
  test('a token with less than 1 s left is not cached at all', async () => {
    const { auth, mem, clock, calls } = setup(okHandler);
    const t = makeToken({ expMs: clock.t + 999 });
    await auth.authenticate(req(t));
    await auth.authenticate(req(t));
    assert.deepEqual(mem.dump(), {});
    assert.equal(calls.length, 2);
  });
  test('a token with NO exp claim is never cached: its life is unknown, so it cannot be capped', async () => {
    const { auth, mem, calls } = setup(okHandler);
    const t = makeToken({ expMs: null });
    assert.ok((await auth.authenticate(req(t))).ok);
    assert.ok((await auth.authenticate(req(t))).ok);
    assert.deepEqual(mem.dump(), {});
    assert.equal(calls.length, 2);
  });
  test('after the token life ends the answer is "expired", not a stale yes', async () => {
    const { auth, clock } = setup(okHandler);
    const t = makeToken({ expMs: clock.t + 5_000 });
    assert.ok((await auth.authenticate(req(t))).ok);
    clock.t += 20_000; // the experiment from the review: 15 s past expiry
    assert.deepEqual(await auth.authenticate(req(t)), { ok: false, kind: 'unauthenticated', reason: 'expired' });
  });
});

describe('"Invalid token" is only a confirmed expiry when the token itself says so', () => {
  test('unexpired token + 401 Invalid token -> 503, nothing cached', async () => {
    const { auth, mem, clock } = setup(() => jsonResp(401, { error: 'Invalid token' }));
    assert.deepEqual(await auth.authenticate(req(makeToken({ expMs: clock.t + 600_000 }))), { ok: false, kind: 'unavailable', reason: 'ambiguous_rejection' });
    assert.deepEqual(mem.dump(), {});
  });
  test('a token with no exp + 401 Invalid token -> 503 (it cannot be proven expired)', async () => {
    const { auth } = setup(() => jsonResp(401, { error: 'Invalid token' }));
    assert.deepEqual(await auth.authenticate(req(makeToken({ expMs: null }))), { ok: false, kind: 'unavailable', reason: 'ambiguous_rejection' });
  });
  test('a token that expires DURING the admin API call is a confirmed expiry', async () => {
    const { auth, clock } = setup(() => {
      clock.t += 5_000;
      return jsonResp(401, { error: 'Invalid token' });
    });
    assert.deepEqual(await auth.authenticate(req(makeToken({ expMs: clock.t + 1_000 }))), { ok: false, kind: 'unauthenticated', reason: 'expired' });
  });
  test('malformed tokens never reach the admin API: not a JWT we accept -> 401 malformed_token', async () => {
    const { auth, calls, faulty } = setup(okHandler);
    const bad = [
      makeToken({ alg: 'none' }),
      makeToken({ alg: 'RS256' }),
      makeRawToken({ alg: 'HS256' }, { exp: 1.7e12 }),
      makeRawToken({ alg: 'HS256' }, 'text'),
      `${Buffer.from('nope').toString('base64url')}.${Buffer.from('nope').toString('base64url')}.${Buffer.from('nope').toString('base64url')}`,
    ];
    for (const t of bad) assert.deepEqual(await auth.authenticate(req(t)), { ok: false, kind: 'unauthenticated', reason: 'malformed_token' });
    assert.equal(calls.length, 0);
    assert.equal(faulty.getCalls + faulty.setCalls, 0);
  });
  test('only a positive entry exists after a success', async () => {
    const { auth, mem } = setup(okHandler);
    await auth.authenticate(req(makeToken()));
    assert.deepEqual(kinds(mem.dump()), ['auth']);
  });
});
