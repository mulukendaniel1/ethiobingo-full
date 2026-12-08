// PIN attempt limiter unit tests (src/lib/pinAttempts.ts). The same rules run against the in-memory limiter and the Redis limiter over
// MemoryRedis (which runs the same steps as the Lua scripts, one command per tick, so concurrent callers interleave). Real Redis:
// test/redis.pinAttempts.test.ts.
import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import {
  MemoryPinAttemptLimiter, PIN_WINDOW_MS, PIN_LOCK_MS, PIN_MAX_ATTEMPTS, PinAttemptsUnavailableError, pinAttemptLimiterFor, RedisPinAttemptLimiter,
  type PinAttemptLimiter,
} from '../src/lib/pinAttempts.ts';
import { ForbiddenKeyError, PhysicalRedis } from '../src/lib/redis.ts';
import { errorResponse } from '../src/http/errors.ts';
import { MemoryRedis } from './helpers/memoryRedis.ts';
import { FaultyRedis } from './helpers/faultyRedis.ts';

type Make = (clock: { t: number }) => { limiter: PinAttemptLimiter; second?: PinAttemptLimiter };
const kinds: Array<[string, Make]> = [
  ['memory', (c) => ({ limiter: new MemoryPinAttemptLimiter({ now: () => c.t }) })],
  ['redis (MemoryRedis)', (c) => {
    const shared = new MemoryRedis(() => c.t);
    // Two limiters on one Redis: two server processes.
    return { limiter: new RedisPinAttemptLimiter(new PhysicalRedis(shared)), second: new RedisPinAttemptLimiter(new PhysicalRedis(shared)) };
  }],
];
const OK = { allowed: true };
const wrong = async (l: PinAttemptLimiter, u: string) => {
  const b = await l.begin(u);
  if (!b.allowed) return b;
  return l.failed(u);
};

test('the policy constants: 5 attempts within a 15-minute window, a 15-minute lock', () => {
  assert.equal(PIN_MAX_ATTEMPTS, 5);
  assert.equal(PIN_LOCK_MS, 900_000);
  assert.equal(PIN_WINDOW_MS, 900_000);
});

for (const [name, make] of kinds) {
  describe(`attempt limiter: ${name}`, () => {
    test('case 1 and 4: 5 wrong PINs within 15 minutes lock for 15 minutes; refused before any check; the lock runs out to a fresh count', async () => {
      const c = { t: 1_000_000 };
      const { limiter: l } = make(c);
      for (let i = 1; i < 5; i += 1) {
        assert.deepEqual(await wrong(l, 'op-1'), OK, `failure ${i}`);
        c.t += 3 * 60_000; // spread over 12 minutes: still within the window
      }
      assert.deepEqual(await l.begin('op-1'), OK, 'the fifth attempt is checked');
      assert.deepEqual(await l.failed('op-1'), { allowed: false, retryAfterMs: 900_000 });
      assert.deepEqual(await l.begin('op-1'), { allowed: false, retryAfterMs: 900_000 });
      assert.deepEqual(await l.begin('op-2'), OK, 'per user');
      c.t += 899_999;
      assert.deepEqual(await l.begin('op-1'), { allowed: false, retryAfterMs: 1 });
      c.t += 1;
      for (let i = 1; i < 5; i += 1) assert.deepEqual(await wrong(l, 'op-1'), OK, `fresh count ${i}`);
    });

    test('case 5 and 6: a correct PIN clears the count; a reset clears the count and a lock', async () => {
      const c = { t: 5_000_000 };
      const { limiter: l } = make(c);
      for (let i = 0; i < 4; i += 1) await wrong(l, 'op-1');
      assert.deepEqual(await l.begin('op-1'), OK);
      await l.succeeded('op-1');
      for (let i = 0; i < 4; i += 1) assert.deepEqual(await wrong(l, 'op-1'), OK, 'the count started again');
      await l.clear('op-1');
      for (let i = 0; i < 4; i += 1) assert.deepEqual(await wrong(l, 'op-1'), OK, 'a reset cleared four failures');
      assert.deepEqual(await wrong(l, 'op-1'), { allowed: false, retryAfterMs: 900_000 });
      await l.clear('op-1');
      assert.deepEqual(await l.begin('op-1'), OK, 'a reset cleared the lock');
    });

    test('case 3: 20 attempts at once on a fresh count: exactly 5 are checked, the sixth and later are refused', async () => {
      const c = { t: 7_000_000 };
      const { limiter: l, second } = make(c);
      const ls = [l, second ?? l];
      const out = await Promise.all(Array.from({ length: 20 }, (_, i) => ls[i % 2]!.begin('op-1')));
      assert.equal(out.filter((o) => o.allowed).length, 5);
      for (const o of out.filter((x) => !x.allowed)) assert.equal(o.allowed ? 0 : o.retryAfterMs, 900_000);
      // All five were wrong (each from any process): locked for 15 minutes.
      const after = await Promise.all(Array.from({ length: 5 }, (_, i) => ls[i % 2]!.failed('op-1')));
      assert.ok(after.every((a) => !a.allowed));
      assert.deepEqual(await ls[1]!.begin('op-1'), { allowed: false, retryAfterMs: 900_000 });
    });

    test('interleaved wrong attempts from two processes add up to one limit', async () => {
      const c = { t: 9_000_000 };
      const { limiter: a, second } = make(c);
      const b = second ?? a;
      const results = [];
      for (let i = 0; i < 6; i += 1) results.push(await wrong(i % 2 === 0 ? a : b, 'op-1'));
      assert.deepEqual(results.map((r) => r.allowed), [true, true, true, true, false, false]);
    });

    test('case 2: attempts expire after 15 minutes without an attempt; each attempt restarts the window', async () => {
      const c = { t: 11_000_000 };
      const { limiter: l } = make(c);
      for (let i = 0; i < 4; i += 1) await wrong(l, 'op-1');
      c.t += PIN_WINDOW_MS; // 15 minutes of inactivity: the four failures are gone
      for (let i = 0; i < 4; i += 1) assert.deepEqual(await wrong(l, 'op-1'), OK, `fresh count ${i + 1}`);
      c.t += PIN_WINDOW_MS - 1; // one millisecond short of 15 minutes: still counted
      assert.deepEqual(await wrong(l, 'op-1'), { allowed: false, retryAfterMs: 900_000 }, 'the fifth within the window locks');
      await l.clear('op-1');
      // Attempts 14 minutes apart keep the window open (inactivity, not a fixed window).
      for (let i = 0; i < 4; i += 1) {
        await wrong(l, 'op-1');
        c.t += 14 * 60_000;
      }
      assert.deepEqual(await wrong(l, 'op-1'), { allowed: false, retryAfterMs: 900_000 });
    });

    test('retrying while locked never extends the lock', async () => {
      const c = { t: 13_000_000 };
      const { limiter: l } = make(c);
      for (let i = 0; i < 5; i += 1) await wrong(l, 'op-1');
      for (let i = 0; i < 10; i += 1) {
        c.t += 60_000;
        assert.equal((await l.begin('op-1')).allowed, false);
      }
      c.t += 5 * 60_000; // 15 minutes after the lock
      assert.deepEqual(await l.begin('op-1'), OK);
    });
  });
}

describe('Redis limiter specifics', () => {
  test('one key per user holding only a count with a TTL; the key names no user id; nothing else is stored', async () => {
    const mem = new MemoryRedis(() => 1_000);
    const l = new RedisPinAttemptLimiter(new PhysicalRedis(mem));
    await wrong(l, '64b0c1e2f3a4b5c6d7e8f901');
    await l.begin('64b0c1e2f3a4b5c6d7e8f901');
    const dump = mem.dump();
    assert.deepEqual(Object.keys(dump), [RedisPinAttemptLimiter.keyFor('64b0c1e2f3a4b5c6d7e8f901')]);
    const [k, v] = Object.entries(dump)[0]!;
    assert.match(k, /^physical:pinatt:[0-9a-f]{40}$/);
    assert.ok(!k.includes('64b0c1e2'));
    assert.deepEqual(v, { value: '2', ttlMs: PIN_WINDOW_MS });
    assert.notEqual(RedisPinAttemptLimiter.keyFor('a'), RedisPinAttemptLimiter.keyFor('b'));
  });

  test('a value that is not a count is treated as locked (fails closed), and never locks forever', async () => {
    const mem = new MemoryRedis(() => 1_000);
    const r = new PhysicalRedis(mem);
    const l = new RedisPinAttemptLimiter(r);
    await mem.set(RedisPinAttemptLimiter.keyFor('op-1'), 'garbage', { pxMs: 60_000 });
    assert.deepEqual(await l.begin('op-1'), { allowed: false, retryAfterMs: 60_000 });
  });

  test('case 7: Redis refusing or hanging: PinAttemptsUnavailableError with no detail, within the timeout; the error maps to 503', async () => {
    const faulty = new FaultyRedis(new MemoryRedis());
    const l = new RedisPinAttemptLimiter(new PhysicalRedis(faulty), { timeoutMs: 50 });
    faulty.failAttempt = true;
    for (const call of [() => l.begin('op-1'), () => l.failed('op-1')]) {
      const e = await call().then(() => null, (x: unknown) => x);
      assert.ok(e instanceof PinAttemptsUnavailableError);
      assert.ok(!(e as Error).message.includes('10.9.8.7'));
      assert.equal((e as Error).cause, undefined);
    }
    faulty.failAttempt = false;
    faulty.hangAttempt = true;
    const t0 = Date.now();
    assert.ok((await l.begin('op-1').then(() => null, (x: unknown) => x)) instanceof PinAttemptsUnavailableError);
    assert.ok(Date.now() - t0 < 1000, 'bounded by the timeout');
    faulty.failDel = true;
    assert.ok((await l.succeeded('op-1').then(() => null, (x: unknown) => x)) instanceof PinAttemptsUnavailableError);
    const logs: string[] = [];
    const r = errorResponse(new PinAttemptsUnavailableError(), { error: (m, f) => void logs.push(JSON.stringify({ m, f })) });
    assert.equal(r.status, 503);
    assert.equal(r.headers.get('retry-after'), '5');
    assert.deepEqual(JSON.parse(await r.text()), { error: 'PIN checks are unavailable right now: try again shortly', code: 'pin_check_unavailable' });
    assert.equal(logs.length, 1);
  });

  test('the wrapper refuses keys outside physical:, and bad limits or TTLs', async () => {
    const r = new PhysicalRedis(new MemoryRedis());
    assert.throws(() => r.attemptBegin('pinatt:x', 5, 1000, 1000), ForbiddenKeyError);
    assert.throws(() => r.attemptBegin('physical:pinatt:x', 0, 1000, 1000), ForbiddenKeyError);
    assert.throws(() => r.attemptBegin('physical:pinatt:x', 5, 0, 1000), ForbiddenKeyError);
    assert.throws(() => r.attemptFailed('physical:pinatt:x', 5, 86_400_001), ForbiddenKeyError);
  });

  test('production never gets the in-memory limiter', () => {
    const redis = new PhysicalRedis(new MemoryRedis());
    assert.throws(() => pinAttemptLimiterFor('production', null), /Redis is required in production/);
    assert.ok(pinAttemptLimiterFor('production', redis) instanceof RedisPinAttemptLimiter);
    assert.ok(pinAttemptLimiterFor('development', redis) instanceof RedisPinAttemptLimiter);
    assert.ok(pinAttemptLimiterFor('test', null) instanceof MemoryPinAttemptLimiter);
  });
});
