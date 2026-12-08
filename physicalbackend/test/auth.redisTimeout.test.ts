// A Redis that accepts commands and never answers used to leave authentication pending forever.
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { createAdminAuthenticator } from '../src/auth/authenticator.ts';
import { PhysicalRedis } from '../src/lib/redis.ts';
import { MemoryRedis } from './helpers/memoryRedis.ts';
import { assertNoneOf, captureLogger, jsonResp, makeToken, makeUser } from './helpers/authFixtures.ts';
import { req, setup } from './helpers/authSetup.ts';

const okHandler = () => jsonResp(200, { user: makeUser() });
const dupHandler = () => jsonResp(401, { error: 'Duplicate session detected' });
const OPTS = { redisTimeoutMs: 100, timeoutMs: 200 };

async function timed<T>(p: Promise<T>): Promise<[T, number]> {
  const t0 = Date.now();
  const v = await p;
  return [v, Date.now() - t0];
}

describe('Redis stalls never hang authentication', () => {
  test('GET hangs: the admin API still decides, within about one timeout, and no further Redis waiting is added', async () => {
    const { auth, faulty, cap } = setup(okHandler, OPTS);
    faulty.hangGet = true;
    const [r, ms] = await timed(auth.authenticate(req(makeToken())));
    assert.ok(r.ok && r.source === 'upstream');
    assert.ok(ms < 500, `took ${ms} ms`);
    assert.equal(faulty.setCalls, 0, 'with reads failing, no writes are attempted');
    assert.ok(cap.lines.length >= 1);
  });
  test('SET hangs: the success is returned promptly and a delete is queued behind the stalled write', async () => {
    const { auth, faulty } = setup(okHandler, OPTS);
    faulty.hangSet = true;
    const [r, ms] = await timed(auth.authenticate(req(makeToken())));
    assert.ok(r.ok);
    assert.ok(ms < 500, `took ${ms} ms`);
    assert.ok(faulty.delCalls >= 1, 'a best-effort delete must follow a timed-out write');
  });
  test('DEL hangs while recording a rejection: the rejection is still returned promptly', async () => {
    const { auth, faulty } = setup(dupHandler, OPTS);
    faulty.hangDel = true;
    const [r, ms] = await timed(auth.authenticate(req(makeToken())));
    assert.deepEqual(r, { ok: false, kind: 'unauthenticated', reason: 'duplicate_session' });
    assert.ok(ms < 500, `took ${ms} ms`);
  });
  test('every Redis command hangs: still answers, within a small multiple of the Redis timeout', async () => {
    const { auth, faulty } = setup(okHandler, OPTS);
    faulty.hangGet = faulty.hangSet = faulty.hangDel = true;
    const [r, ms] = await timed(auth.authenticate(req(makeToken())));
    assert.ok(r.ok);
    assert.ok(ms < 600, `took ${ms} ms`);
  });
  test('every Redis command hangs AND the admin API is down: 503, never a hang and never access', async () => {
    const { auth, faulty } = setup(() => jsonResp(503, {}), OPTS);
    faulty.hangGet = faulty.hangSet = faulty.hangDel = true;
    const [r, ms] = await timed(auth.authenticate(req(makeToken())));
    assert.deepEqual(r, { ok: false, kind: 'unavailable', reason: 'upstream_5xx' });
    assert.ok(ms < 600, `took ${ms} ms`);
  });
  test('fresh checks do not wait on Redis reads at all', async () => {
    const { auth, faulty } = setup(okHandler, OPTS);
    faulty.hangGet = true;
    const before = faulty.getCalls;
    const [r, ms] = await timed(auth.authenticate(req(makeToken()), { fresh: true }));
    assert.ok(r.ok);
    assert.ok(ms < 450, `took ${ms} ms`);
    assert.equal(faulty.getCalls, before + 1, 'only the post-write tombstone check reads Redis');
  });
  test('a corrupt cached value plus a hanging delete does not hang the read', async () => {
    const { auth, faulty } = setup(okHandler, OPTS);
    faulty.getOverride = 'not json';
    faulty.hangDel = true;
    const [r, ms] = await timed(auth.authenticate(req(makeToken())));
    assert.ok(r.ok);
    assert.ok(ms < 700, `took ${ms} ms`);
  });
});

describe('no unhandled rejections and no sensitive text from slow or failing Redis', () => {
  test('timed-out and failing commands leave no unhandled rejection behind', async () => {
    const seen: unknown[] = [];
    const onRejection = (e: unknown) => seen.push(e);
    process.on('unhandledRejection', onRejection);
    try {
      for (const mode of ['hangGet', 'hangSet', 'hangDel', 'failGet', 'failSet', 'failDel'] as const) {
        const { auth, faulty } = setup(okHandler, OPTS);
        faulty[mode] = true;
        await auth.authenticate(req(makeToken()));
        const dup = setup(dupHandler, OPTS);
        dup.faulty[mode] = true;
        await dup.auth.authenticate(req(makeToken()), { fresh: true });
      }
      await new Promise((r) => setTimeout(r, 300));
    } finally {
      process.off('unhandledRejection', onRejection);
    }
    assert.equal(seen.length, 0);
  });
  test('log lines carry reason codes only, never Redis error text, hosts or ports', async () => {
    const { auth, faulty, cap } = setup(okHandler, OPTS);
    faulty.failGet = faulty.failSet = true;
    await auth.authenticate(req(makeToken()));
    assert.ok(cap.lines.length >= 1);
    assertNoneOf(cap.lines.join('\n'), ['ECONNREFUSED', 'READONLY', '10.9.8.7', '6379', 'read only replica'], 'log output');
  });
});

describe('Redis timeout settings are validated', () => {
  test('out-of-range values are refused', () => {
    const base = { adminApiUrl: 'http://admin.test/api/admin', redis: new PhysicalRedis(new MemoryRedis()) };
    for (const redisTimeoutMs of [0, 10, 49, 2001, 5000, 1.5, Number.NaN]) assert.throws(() => createAdminAuthenticator({ ...base, redisTimeoutMs }), RangeError, String(redisTimeoutMs));
    for (const negativeCacheTtlMs of [-1, 10_001, 1.5, Number.NaN]) assert.throws(() => createAdminAuthenticator({ ...base, negativeCacheTtlMs }), RangeError, String(negativeCacheTtlMs));
    assert.doesNotThrow(() => createAdminAuthenticator({ ...base, redisTimeoutMs: 50, negativeCacheTtlMs: 0 }));
    assert.doesNotThrow(() => createAdminAuthenticator({ ...base, redisTimeoutMs: 2000, negativeCacheTtlMs: 10_000 }));
  });
});
