import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { LockBusyError, acquireLock, withLock } from '../src/lib/lock.ts';
import { PhysicalRedis, key } from '../src/lib/redis.ts';
import { MemoryRedis } from './helpers/memoryRedis.ts';

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

describe('locks and concurrent requests', () => {
  test('50 concurrent critical sections never overlap and lose no update', async () => {
    const redis = new PhysicalRedis(new MemoryRedis());
    let inside = 0;
    let maxInside = 0;
    let counter = 0;
    await Promise.all(
      Array.from({ length: 50 }, () =>
        withLock(
          redis,
          'sale-r1',
          async () => {
            inside++;
            maxInside = Math.max(maxInside, inside);
            const read = counter;
            await sleep(1);
            counter = read + 1; // lost updates would show up here
            inside--;
          },
          { waitMs: 15_000, retryMs: 2, ttlMs: 10_000 },
        ),
      ),
    );
    assert.equal(maxInside, 1);
    assert.equal(counter, 50);
  });

  test('20 simultaneous draw requests: exactly one runs, the rest get LockBusyError', async () => {
    const redis = new PhysicalRedis(new MemoryRedis());
    let executed = 0;
    const results = await Promise.allSettled(
      Array.from({ length: 20 }, () =>
        withLock(redis, 'draw-r1', async () => {
          executed++;
          await sleep(30);
          return 'drawn';
        }),
      ),
    );
    assert.equal(executed, 1);
    assert.equal(results.filter((r) => r.status === 'fulfilled').length, 1);
    const rejected = results.filter((r): r is PromiseRejectedResult => r.status === 'rejected');
    assert.equal(rejected.length, 19);
    assert.ok(rejected.every((r) => r.reason instanceof LockBusyError));
  });

  test('different resources do not block each other', async () => {
    const redis = new PhysicalRedis(new MemoryRedis());
    const a = await acquireLock(redis, 'draw-r1');
    const b = await acquireLock(redis, 'draw-r2');
    assert.ok(a && b);
  });

  test('the lock is released when the guarded function throws', async () => {
    const redis = new PhysicalRedis(new MemoryRedis());
    await assert.rejects(withLock(redis, 'draw-r1', async () => { throw new Error('boom'); }), /boom/);
    assert.ok(await acquireLock(redis, 'draw-r1'));
  });

  test('an expired lock can be re-acquired and the old owner cannot free the new lock', async () => {
    let now = 1_000_000;
    const mem = new MemoryRedis(() => now);
    const redis = new PhysicalRedis(mem);
    const first = await acquireLock(redis, 'draw-r1', { ttlMs: 1000 });
    assert.ok(first);
    assert.equal(await acquireLock(redis, 'draw-r1'), null);
    now += 1001;
    const second = await acquireLock(redis, 'draw-r1', { ttlMs: 1000 });
    assert.ok(second);
    assert.equal(await first.release(), false);
    assert.equal(await redis.get(key('lock', 'draw-r1')), second.token);
    assert.equal(await second.release(), true);
  });

  test('release is idempotent and lock ttl is validated', async () => {
    const redis = new PhysicalRedis(new MemoryRedis());
    const l = await acquireLock(redis, 'x1');
    assert.ok(l);
    assert.equal(await l.release(), true);
    assert.equal(await l.release(), false);
    await assert.rejects(acquireLock(redis, 'x2', { ttlMs: 5 }), RangeError);
  });
});
