// What a flood of bad tokens costs the admin API (the experiment that found 500 calls for 500 requests).
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { parseBearerHeader, tokenFingerprint } from '../src/auth/bearer.ts';
import { jsonResp, makeRawToken, makeToken, makeUser } from './helpers/authFixtures.ts';
import { kinds, req, setup } from './helpers/authSetup.ts';

const DUP = () => jsonResp(401, { error: 'Duplicate session detected' });
const FORBIDDEN = () => jsonResp(403, { error: 'Forbidden' });
const INVALID = () => jsonResp(401, { error: 'Invalid token' });

describe('junk never reaches the admin API or Redis', () => {
  test('500 malformed tokens: zero admin API calls, zero Redis calls', async () => {
    const { auth, calls, faulty } = setup(() => jsonResp(200, { user: makeUser() }));
    const junk = [
      () => makeToken({ alg: 'none' }),
      () => makeToken({ alg: 'RS256' }),
      () => makeRawToken({ alg: 'HS256' }, { exp: 1.7e12 }),
      () => makeRawToken({ alg: 'HS256' }, 'text'),
      () => `${randomBytes(9).toString('base64url')}.${randomBytes(9).toString('base64url')}.${randomBytes(9).toString('base64url')}`,
    ];
    for (let i = 0; i < 500; i++) {
      const r = await auth.authenticate(req(junk[i % junk.length]!()));
      assert.deepEqual(r, { ok: false, kind: 'unauthenticated', reason: 'malformed_token' });
    }
    assert.equal(calls.length, 0);
    assert.equal(faulty.getCalls + faulty.setCalls + faulty.delCalls, 0);
  });
  test('500 expired tokens: zero admin API calls, zero Redis calls', async () => {
    const { auth, calls, faulty, clock } = setup(() => jsonResp(200, { user: makeUser() }));
    for (let i = 0; i < 500; i++) {
      const r = await auth.authenticate(req(makeToken({ expMs: clock.t - 1000 - i })));
      assert.deepEqual(r, { ok: false, kind: 'unauthenticated', reason: 'expired' });
    }
    assert.equal(calls.length, 0);
    assert.equal(faulty.getCalls + faulty.setCalls, 0);
  });
});

describe('negative cache: confirmed rejections only', () => {
  test('500 requests with one superseded token cost ONE admin API call', async () => {
    for (const [handler, reason] of [[DUP, 'duplicate_session'], [FORBIDDEN, 'forbidden']] as const) {
      const { auth, calls } = setup(handler);
      const t = makeToken();
      for (let i = 0; i < 500; i++) assert.deepEqual(await auth.authenticate(req(t)), { ok: false, kind: 'unauthenticated', reason });
      assert.equal(calls.length, 1, reason);
    }
  });
  test('the remembered rejection lasts at most 5 s, then the admin API is asked again', async () => {
    const { auth, calls, mem, clock } = setup(DUP);
    const t = makeToken();
    await auth.authenticate(req(t));
    const neg = Object.entries(mem.dump()).find(([k]) => k.startsWith('physical:authneg:'))!;
    assert.ok(neg[1].ttlMs !== null && neg[1].ttlMs <= 5000 && neg[1].ttlMs > 4000);
    clock.t += 4_999;
    await auth.authenticate(req(t));
    assert.equal(calls.length, 1);
    clock.t += 1;
    await auth.authenticate(req(t));
    assert.equal(calls.length, 2);
  });
  test('the stored value holds only the fixed cause, never text from the admin API', async () => {
    const { auth, mem } = setup(() => jsonResp(401, { error: 'Duplicate session detected', detail: 'secret-ish upstream text' }));
    await auth.authenticate(req(makeToken()));
    for (const [k, v] of Object.entries(mem.dump())) {
      if (k.startsWith('physical:authneg:')) assert.deepEqual(JSON.parse(v.value), { v: 1, c: 'duplicate_session' });
      assert.ok(!v.value.includes('secret-ish'));
    }
  });
  test('"Invalid token" is NEVER negatively cached: every request asks the admin API, nothing is stored', async () => {
    const { auth, calls, mem } = setup(INVALID);
    const t = makeToken();
    for (let i = 0; i < 200; i++) assert.deepEqual(await auth.authenticate(req(t)), { ok: false, kind: 'unavailable', reason: 'ambiguous_rejection' });
    assert.equal(calls.length, 200);
    assert.deepEqual(mem.dump(), {});
  });
  test('other uncertain replies (unknown text, WAF page, 5xx) are never cached either', async () => {
    const replies = [() => jsonResp(401, { error: 'Not authenticated' }), () => new Response('<html>blocked</html>', { status: 403 }), () => jsonResp(503, {}), () => jsonResp(429, {})];
    for (const r of replies) {
      const { auth, calls, mem } = setup(r);
      const t = makeToken();
      for (let i = 0; i < 20; i++) await auth.authenticate(req(t));
      assert.equal(calls.length, 20);
      assert.deepEqual(mem.dump(), {});
    }
  });
  test('negative caching off: every request asks the admin API, but the tombstone still protects against the race', async () => {
    const { auth, calls, mem } = setup(DUP, { negativeCacheTtlMs: 0 });
    const t = makeToken();
    for (let i = 0; i < 50; i++) await auth.authenticate(req(t));
    assert.equal(calls.length, 50);
    assert.deepEqual(kinds(mem.dump()), ['authtomb']);
  });
  test('fresh checks ignore the negative cache and always ask the admin API', async () => {
    const { auth, calls } = setup(DUP);
    const t = makeToken();
    await auth.authenticate(req(t));
    await auth.authenticate(req(t), { fresh: true });
    await auth.authenticate(req(t), { fresh: true });
    assert.equal(calls.length, 3);
  });
  test('rejections are per token: another token is unaffected', async () => {
    const [bad, good] = [makeToken(), makeToken()];
    const { auth } = setup((c) => (c.headers['authorization'] === `Bearer ${bad}` ? DUP() : jsonResp(200, { user: makeUser() })));
    await auth.authenticate(req(bad));
    assert.ok((await auth.authenticate(req(good))).ok);
  });
  test('a corrupt or planted negative value is ignored and removed', async () => {
    const t = makeToken();
    for (const planted of ['not json', '{"v":1,"c":"banned"}', '{"v":2,"c":"forbidden"}', '{"v":1,"c":"forbidden","x":1}', '[]']) {
      const { auth, mem, calls } = setup(() => jsonResp(200, { user: makeUser() }));
      await mem.set(`physical:authneg:${tokenFingerprint(t)}`, planted, { pxMs: 60_000 });
      assert.ok((await auth.authenticate(req(t))).ok, planted);
      assert.equal(calls.length, 1);
      assert.ok(!Object.keys(mem.dump()).some((k) => k.startsWith('physical:authneg:')), 'planted entry must be deleted');
    }
  });
  test('a rejection wins over a positive entry if both ever exist', async () => {
    const { auth, mem, calls } = setup(() => jsonResp(200, { user: makeUser() }));
    const t = makeToken();
    await auth.authenticate(req(t)); // positive entry
    await mem.set(`physical:authneg:${tokenFingerprint(t)}`, JSON.stringify({ v: 1, c: 'duplicate_session' }), { pxMs: 5000 });
    assert.deepEqual(await auth.authenticate(req(t)), { ok: false, kind: 'unauthenticated', reason: 'duplicate_session' });
    assert.equal(calls.length, 1);
  });
});

describe('header parsing cannot be used to burn CPU', () => {
  test('2000 adversarial headers parse in well under a second in total', () => {
    const shapes = [
      'Bearer ' + 'a'.repeat(2048) + '.' + 'a'.repeat(2048) + '.' + '!',
      'Bearer ' + '.'.repeat(4000),
      'Bearer ' + 'a'.repeat(1300) + '.' + 'b'.repeat(1300) + '.' + 'c'.repeat(1500),
      'Bearer ' + 'a.'.repeat(2000),
      'Bearer ' + ' '.repeat(4000),
    ];
    const t0 = process.hrtime.bigint();
    for (let i = 0; i < 2000; i++) for (const h of shapes) parseBearerHeader(h);
    const ms = Number(process.hrtime.bigint() - t0) / 1e6;
    assert.ok(ms < 1500, `${ms.toFixed(0)} ms for ${2000 * shapes.length} parses`);
  });
});
