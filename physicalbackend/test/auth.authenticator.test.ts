import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { createAdminAuthenticator } from '../src/auth/authenticator.ts';
import { tokenFingerprint } from '../src/auth/bearer.ts';
import { PhysicalRedis } from '../src/lib/redis.ts';
import { MemoryRedis } from './helpers/memoryRedis.ts';
import { FaultyRedis } from './helpers/faultyRedis.ts';
import { assertNoneOf, captureLogger, hangingFetch, jsonResp, makeToken, makeUser, makeUserId, recordingFetch, type MeUser, type RecordedCall } from './helpers/authFixtures.ts';

const T0 = 1_000_000;

function setup(handler: (call: RecordedCall, i: number) => Response | Promise<Response>, over: Record<string, unknown> = {}) {
  const clock = { t: T0 };
  const mem = new MemoryRedis(() => clock.t);
  const faulty = new FaultyRedis(mem);
  const redis = new PhysicalRedis(faulty);
  const { fetchImpl, calls } = recordingFetch(handler);
  const cap = captureLogger();
  const auth = createAdminAuthenticator({ adminApiUrl: 'http://admin.test/api/admin', redis, fetchImpl, logger: cap.logger, now: () => clock.t, timeoutMs: 100, ...over });
  return { auth, calls, mem, faulty, clock, cap };
}

const req = (token?: string, url = 'http://physical.test/auth/me') => new Request(url, token ? { headers: { Authorization: `Bearer ${token}` } } : {});
const okHandler = (u: MeUser) => () => jsonResp(200, { user: u });

describe('valid authentication', () => {
  test('first call goes upstream, second is served from cache, both return only id and flag', async () => {
    const u = makeUser({ isMainAdmin: true });
    const { auth, calls } = setup(okHandler(u));
    const token = makeToken();
    const first = await auth.authenticate(req(token));
    const second = await auth.authenticate(req(token));
    assert.deepEqual(first, { ok: true, identity: { userId: u.id, isMainAdmin: true }, source: 'upstream' });
    assert.deepEqual(second, { ok: true, identity: { userId: u.id, isMainAdmin: true }, source: 'cache' });
    assert.equal(calls.length, 1);
    if (first.ok) assert.deepEqual(Object.keys(first.identity).sort(), ['isMainAdmin', 'userId']);
  });
  test('different tokens get different cache entries and never mix identities', async () => {
    const byToken = new Map<string, MeUser>();
    const { auth } = setup((c) => jsonResp(200, { user: byToken.get(c.headers['authorization']!.slice(7))! }));
    const [t1, t2] = [makeToken(), makeToken()];
    byToken.set(t1, makeUser({ isMainAdmin: true }));
    byToken.set(t2, makeUser({ isMainAdmin: false }));
    const [r1, r2] = [await auth.authenticate(req(t1)), await auth.authenticate(req(t2))];
    assert.ok(r1.ok && r2.ok);
    if (r1.ok && r2.ok) {
      assert.equal(r1.identity.userId, byToken.get(t1)!.id);
      assert.equal(r2.identity.userId, byToken.get(t2)!.id);
      assert.equal(r1.identity.isMainAdmin, true);
      assert.equal(r2.identity.isMainAdmin, false);
    }
    const again = await auth.authenticate(req(t2));
    assert.ok(again.ok && again.source === 'cache' && again.identity.isMainAdmin === false);
  });
  test('50 concurrent logins by 50 different operators all succeed', async () => {
    const users = new Map<string, MeUser>();
    const { auth } = setup((c) => jsonResp(200, { user: users.get(c.headers['authorization']!.slice(7))! }), { maxConcurrentUpstream: 100 });
    const tokens = Array.from({ length: 50 }, () => {
      const t = makeToken();
      users.set(t, makeUser());
      return t;
    });
    const results = await Promise.all(tokens.map((t) => auth.authenticate(req(t))));
    results.forEach((r, i) => assert.ok(r.ok && r.identity.userId === users.get(tokens[i]!)!.id));
  });
});

describe('rejected tokens and missing input', () => {
  test('only CONFIRMED rejections are unauthenticated: 401 Duplicate session and 403 Forbidden', async () => {
    const cases: Array<[number, string, string]> = [
      [401, 'Duplicate session detected', 'duplicate_session'],
      [403, 'Forbidden', 'forbidden'],
    ];
    for (const [status, text, reason] of cases) {
      const { auth, calls, mem } = setup(() => jsonResp(status, { error: text }));
      assert.deepEqual(await auth.authenticate(req(makeToken())), { ok: false, kind: 'unauthenticated', reason });
      assert.equal(calls.length, 1);
      assert.ok(!Object.keys(mem.dump()).some((k) => k.startsWith('physical:auth:')), 'a rejection must never create a positive entry');
    }
  });
  test('missing or malformed Authorization header never reaches the admin API', async () => {
    const { auth, calls } = setup(okHandler(makeUser()));
    assert.deepEqual(await auth.authenticate(req()), { ok: false, kind: 'unauthenticated', reason: 'missing_header' });
    assert.deepEqual(await auth.authenticate(new Request('http://physical.test/auth/me', { headers: { Authorization: 'Basic abc' } })), { ok: false, kind: 'unauthenticated', reason: 'malformed_header' });
    assert.deepEqual(await auth.authenticate(new Request('http://physical.test/auth/me', { headers: { Authorization: 'Bearer not-a-jwt' } })), { ok: false, kind: 'unauthenticated', reason: 'malformed_header' });
    assert.equal(calls.length, 0);
  });
  test('a token in the URL or a cookie is ignored: no header means unauthenticated', async () => {
    const { auth, calls } = setup(okHandler(makeUser()));
    const t = makeToken();
    for (const r of [
      new Request(`http://physical.test/auth/me?token=${t}`),
      new Request(`http://physical.test/auth/me?access_token=${t}&authorization=Bearer%20${t}`),
      new Request(`http://physical.test/${t}`),
      new Request('http://physical.test/auth/me', { headers: { Cookie: `admin_token=${t}`, 'X-Authorization': `Bearer ${t}` } }),
    ]) {
      assert.deepEqual(await auth.authenticate(r), { ok: false, kind: 'unauthenticated', reason: 'missing_header' });
    }
    assert.equal(calls.length, 0);
  });
  test('when both a header and a query token are present only the header token is used', async () => {
    const { auth, calls } = setup(okHandler(makeUser()));
    const [h, q] = [makeToken(), makeToken()];
    await auth.authenticate(new Request(`http://physical.test/auth/me?token=${q}`, { headers: { Authorization: `Bearer ${h}` } }));
    assert.equal(calls[0]!.headers['authorization'], `Bearer ${h}`);
    assert.ok(!JSON.stringify(calls).includes(q));
  });
});

describe('failures fail closed and are never cached', () => {
  const cases: Array<[string, (c: RecordedCall) => Response | Promise<Response>, string]> = [
    ['500', () => jsonResp(500, {}), 'upstream_5xx'],
    ['503', () => jsonResp(503, {}), 'upstream_5xx'],
    ['404', () => jsonResp(404, {}), 'unexpected_status'],
    ['429', () => jsonResp(429, {}), 'unexpected_status'],
    ['redirect', () => new Response(null, { status: 302, headers: { Location: 'http://elsewhere.test' } }), 'redirect'],
    ['malformed', () => new Response('<html>oops</html>', { status: 200 }), 'malformed_response'],
    ['network error', () => { throw new TypeError('fetch failed'); }, 'network'],
    ['401 Invalid token on an unexpired token (also what a database failure looks like)', () => jsonResp(401, { error: 'Invalid token' }), 'ambiguous_rejection'],
    ['401 Not authenticated', () => jsonResp(401, { error: 'Not authenticated' }), 'ambiguous_rejection'],
    ['401 with a reworded message', () => jsonResp(401, { error: 'duplicate session detected' }), 'ambiguous_rejection'],
    ['403 from a proxy or WAF page', () => new Response('<html>Access denied</html>', { status: 403 }), 'ambiguous_rejection'],
    ['403 with the wrong message', () => jsonResp(403, { error: 'Invalid token' }), 'ambiguous_rejection'],
    ['401 with an empty body', () => new Response(null, { status: 401 }), 'ambiguous_rejection'],
  ];
  for (const [name, handler, reason] of cases) {
    test(`${name} -> unavailable (${reason}), nothing cached`, async () => {
      const { auth, mem } = setup(handler);
      assert.deepEqual(await auth.authenticate(req(makeToken())), { ok: false, kind: 'unavailable', reason });
      assert.deepEqual(mem.dump(), {});
    });
  }
  test('a timeout -> unavailable (timeout)', async () => {
    const { auth, mem } = setup(() => new Response(), { fetchImpl: hangingFetch(true), timeoutMs: 60 });
    assert.deepEqual(await auth.authenticate(req(makeToken())), { ok: false, kind: 'unavailable', reason: 'timeout' });
    assert.deepEqual(mem.dump(), {});
  });
});

describe('cache behaviour', () => {
  test('stores only a fingerprint key and a minimal value, with a TTL of at most 30 s', async () => {
    const u = makeUser({ isMainAdmin: true });
    const { auth, mem } = setup(okHandler(u));
    const token = makeToken();
    await auth.authenticate(req(token));
    const dump = mem.dump();
    const keys = Object.keys(dump);
    assert.deepEqual(keys, [`physical:auth:${tokenFingerprint(token)}`]);
    const entry = dump[keys[0]!]!;
    assert.deepEqual(JSON.parse(entry.value), { v: 1, id: u.id, m: true });
    assert.ok(entry.ttlMs !== null && entry.ttlMs > 0 && entry.ttlMs <= 30_000);
    assertNoneOf(JSON.stringify(dump), [token, ...token.split('.'), u.email, u.telegramId, u.firstName, u.username], 'Redis contents');
  });
  test('an entry is served for 29.999 s and gone at 30 s', async () => {
    const { auth, calls, clock } = setup(okHandler(makeUser()));
    const token = makeToken();
    await auth.authenticate(req(token));
    clock.t += 29_999;
    assert.equal((await auth.authenticate(req(token)) as { source: string }).source, 'cache');
    assert.equal(calls.length, 1);
    clock.t = T0 + 30_000;
    assert.equal((await auth.authenticate(req(token)) as { source: string }).source, 'upstream');
    assert.equal(calls.length, 2);
  });
  test('a shorter configured TTL is honoured', async () => {
    const { auth, calls, clock } = setup(okHandler(makeUser()), { cacheTtlMs: 5_000 });
    const token = makeToken();
    await auth.authenticate(req(token));
    clock.t += 5_000;
    await auth.authenticate(req(token));
    assert.equal(calls.length, 2);
  });
  test('a TTL above 30 s, or an invalid one, is refused', () => {
    for (const cacheTtlMs of [30_001, 60_000, -1, 1.5, Number.NaN]) {
      assert.throws(() => setup(okHandler(makeUser()), { cacheTtlMs }), RangeError, String(cacheTtlMs));
    }
  });
  test('TTL 0 disables the cache entirely', async () => {
    const { auth, calls, mem, faulty } = setup(okHandler(makeUser()), { cacheTtlMs: 0, negativeCacheTtlMs: 0 });
    const token = makeToken();
    await auth.authenticate(req(token));
    await auth.authenticate(req(token));
    assert.equal(calls.length, 2);
    assert.deepEqual(mem.dump(), {});
    assert.equal(faulty.getCalls + faulty.setCalls, 0);
  });
});

describe('cache bypass for sensitive actions', () => {
  test('fresh skips a cached entry and asks the admin API again', async () => {
    const { auth, calls } = setup(okHandler(makeUser()));
    const token = makeToken();
    await auth.authenticate(req(token));
    const r = await auth.authenticate(req(token), { fresh: true });
    assert.ok(r.ok && r.source === 'upstream');
    assert.equal(calls.length, 2);
  });
  test('fresh refreshes the cache with the live answer', async () => {
    const { auth, calls } = setup(okHandler(makeUser()));
    const token = makeToken();
    await auth.authenticate(req(token), { fresh: true });
    const r = await auth.authenticate(req(token));
    assert.ok(r.ok && r.source === 'cache');
    assert.equal(calls.length, 1);
  });
  test('a revoked session is caught by fresh: the cached yes is removed and the rejection is remembered', async () => {
    let revoked = false;
    const { auth, mem } = setup(() => (revoked ? jsonResp(401, { error: 'Duplicate session detected' }) : jsonResp(200, { user: makeUser() })));
    const token = makeToken();
    await auth.authenticate(req(token));
    revoked = true;
    assert.ok((await auth.authenticate(req(token))).ok, 'KNOWN LIMIT: a cached yes lasts up to 30 s after revocation');
    assert.deepEqual(await auth.authenticate(req(token), { fresh: true }), { ok: false, kind: 'unauthenticated', reason: 'duplicate_session' });
    assert.deepEqual(Object.keys(mem.dump()).map((k) => k.split(':')[1]).sort(), ['authneg', 'authtomb']);
    assert.deepEqual(await auth.authenticate(req(token)), { ok: false, kind: 'unauthenticated', reason: 'duplicate_session' });
  });
  test('fresh fails closed when the admin API is down, even with a valid cached entry', async () => {
    let down = false;
    const { auth } = setup(() => (down ? jsonResp(503, {}) : jsonResp(200, { user: makeUser() })));
    const token = makeToken();
    await auth.authenticate(req(token));
    down = true;
    assert.deepEqual(await auth.authenticate(req(token), { fresh: true }), { ok: false, kind: 'unavailable', reason: 'upstream_5xx' });
  });
  test('concurrent fresh checks are never merged: each asks the admin API', async () => {
    const { auth, calls } = setup(async () => {
      await new Promise((r) => setTimeout(r, 15));
      return jsonResp(200, { user: makeUser() });
    });
    const token = makeToken();
    await Promise.all([1, 2, 3].map(() => auth.authenticate(req(token), { fresh: true })));
    assert.equal(calls.length, 3);
  });
});

describe('Redis failures never grant access', () => {
  test('cache read failure falls back to the admin API and still answers correctly', async () => {
    const u = makeUser();
    const { auth, faulty, calls } = setup(okHandler(u));
    faulty.failGet = true;
    const r = await auth.authenticate(req(makeToken()));
    assert.ok(r.ok && r.source === 'upstream' && r.identity.userId === u.id);
    assert.equal(calls.length, 1);
  });
  test('cache write failure does not change the answer', async () => {
    const { auth, faulty } = setup(okHandler(makeUser()));
    faulty.failSet = true;
    assert.ok((await auth.authenticate(req(makeToken()))).ok);
  });
  test('cache delete failure does not turn a rejection into success', async () => {
    const { auth, faulty } = setup(() => jsonResp(401, { error: 'Duplicate session detected' }));
    faulty.failDel = true;
    assert.deepEqual(await auth.authenticate(req(makeToken()), { fresh: true }), { ok: false, kind: 'unauthenticated', reason: 'duplicate_session' });
  });
  test('Redis completely down: every request still works, just without caching', async () => {
    const { auth, faulty, calls } = setup(okHandler(makeUser()));
    faulty.failGet = faulty.failSet = faulty.failDel = true;
    const token = makeToken();
    assert.ok((await auth.authenticate(req(token))).ok);
    assert.ok((await auth.authenticate(req(token))).ok);
    assert.equal(calls.length, 2);
  });
  test('Redis down AND admin API down: unavailable, never access', async () => {
    const { auth, faulty } = setup(() => jsonResp(503, {}));
    faulty.failGet = faulty.failSet = true;
    assert.deepEqual(await auth.authenticate(req(makeToken())), { ok: false, kind: 'unavailable', reason: 'upstream_5xx' });
  });
  test('corrupt, foreign or tampered cache values are ignored and the admin API decides', async () => {
    const planted = [
      'not json', '[]', 'null', '{}', '{"v":2,"id":"abc","m":true}', '{"v":1,"id":"abc","m":"true"}', '{"v":1,"id":"abc"}',
      '{"v":1,"id":"abc","m":true,"email":"x@example.invalid"}', '{"v":1,"id":"has space","m":true}', `{"v":1,"id":"${'x'.repeat(100)}","m":true}`,
    ];
    for (const value of planted) {
      const u = makeUser({ isMainAdmin: false });
      const { auth, faulty, calls } = setup(okHandler(u));
      faulty.getOverride = value;
      const r = await auth.authenticate(req(makeToken()));
      assert.ok(r.ok && r.source === 'upstream' && r.identity.isMainAdmin === false, value.slice(0, 30));
      assert.equal(calls.length, 1);
    }
  });
});

describe('concurrency protection', () => {
  test('identical concurrent requests share ONE admin API call', async () => {
    const { auth, calls } = setup(async () => {
      await new Promise((r) => setTimeout(r, 20));
      return jsonResp(200, { user: makeUser() });
    });
    const token = makeToken();
    const results = await Promise.all(Array.from({ length: 10 }, () => auth.authenticate(req(token))));
    assert.equal(calls.length, 1);
    assert.ok(results.every((r) => r.ok));
  });
  test('the shared lookup is released afterwards, so a later failure is not stuck', async () => {
    let fail = true;
    const { auth, calls } = setup(() => (fail ? jsonResp(503, {}) : jsonResp(200, { user: makeUser() })), { cacheTtlMs: 0 });
    const token = makeToken();
    assert.equal((await auth.authenticate(req(token))).ok, false);
    fail = false;
    assert.equal((await auth.authenticate(req(token))).ok, true);
    assert.equal(calls.length, 2);
  });
  test('too many concurrent admin API checks are refused quickly, then service recovers', async () => {
    const release: Array<() => void> = [];
    let hold = true;
    const { auth, calls } = setup(
      () => (hold ? new Promise<Response>((resolve) => release.push(() => resolve(jsonResp(200, { user: makeUser() })))) : jsonResp(200, { user: makeUser() })),
      { maxConcurrentUpstream: 2, timeoutMs: 5000 },
    );
    const pending = [auth.authenticate(req(makeToken())), auth.authenticate(req(makeToken()))];
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(calls.length, 2);
    const t0 = Date.now();
    assert.deepEqual(await auth.authenticate(req(makeToken())), { ok: false, kind: 'unavailable', reason: 'overloaded' });
    assert.ok(Date.now() - t0 < 200, 'refusal must be immediate');
    assert.equal(calls.length, 2, 'the third check must not reach the admin API');
    hold = false;
    release.forEach((r) => r());
    assert.ok((await Promise.all(pending)).every((r) => r.ok));
    assert.ok((await auth.authenticate(req(makeToken()))).ok, 'slots are free again after the held checks finish');
    assert.equal(calls.length, 3);
  });
  test('constructor rejects unsafe options', () => {
    const base = { adminApiUrl: 'http://admin.test/api/admin', redis: new PhysicalRedis(new MemoryRedis()) };
    for (const bad of [{ timeoutMs: 10 }, { timeoutMs: 31_000 }, { timeoutMs: 1.5 }, { maxConcurrentUpstream: 0 }, { maxConcurrentUpstream: 5000 }]) {
      assert.throws(() => createAdminAuthenticator({ ...base, ...bad }), RangeError, JSON.stringify(bad));
    }
    for (const adminApiUrl of ['ftp://x/api', 'http://user:pass@host/api', 'http://host/api?x=1', 'http://host/api#f', 'not a url', '']) {
      assert.throws(() => createAdminAuthenticator({ ...base, adminApiUrl }), TypeError, adminApiUrl);
    }
  });
});

describe('nothing sensitive is logged', () => {
  test('failure logs carry a reason code only, never a token, fingerprint, id, email or Telegram id', async () => {
    const u = makeUser();
    let mode: 'ok' | 'down' = 'down';
    const { auth, faulty, cap, clock } = setup(() => (mode === 'down' ? jsonResp(503, { user: u, token: 'x' }) : jsonResp(200, { user: u })));
    const token = makeToken();
    faulty.failGet = faulty.failSet = true;
    await auth.authenticate(req(token));
    clock.t += 20_000;
    mode = 'ok';
    await auth.authenticate(req(token));
    const all = cap.lines.join('\n');
    assert.ok(cap.lines.length >= 2, 'expected at least one failure log and one cache-error log');
    assertNoneOf(all, [token, ...token.split('.'), tokenFingerprint(token), u.id, u.email, u.telegramId, u.firstName, u.username, '10.9.8.7', 'ECONNREFUSED', 'READONLY'], 'log output');
  });
  test('repeated identical failures are rate limited to one log line per 10 s', async () => {
    const { auth, cap, clock } = setup(() => jsonResp(503, {}));
    for (let i = 0; i < 50; i++) await auth.authenticate(req(makeToken()));
    assert.equal(cap.lines.length, 1);
    clock.t += 10_001;
    await auth.authenticate(req(makeToken()));
    assert.equal(cap.lines.length, 2);
  });
  test('an unknown user id cannot appear in logs even when the admin API misbehaves', async () => {
    const id = makeUserId();
    const { auth, cap } = setup(() => new Response(JSON.stringify({ user: { id, isMainAdmin: 'yes' } }), { status: 200 }));
    await auth.authenticate(req(makeToken()));
    assertNoneOf(cap.lines.join('\n'), [id], 'log output');
  });
});
