import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { ForbiddenKeyError, PhysicalRedis, assertPhysicalKey, key } from '../src/lib/redis.ts';
import { acquireLock } from '../src/lib/lock.ts';
import { MemoryRedis } from './helpers/memoryRedis.ts';

// Key shapes used by the ONLINE engine (from its source). None may ever be accepted.
const ONLINE_STYLE_KEYS = [
  'session:abc123',
  'round:r1:banned_users',
  'user:42:history',
  'bingo:countdown',
  'shamo:state',
  'rate:login:1.2.3.4',
  'Physical:upper',
  'physical',
  'physical:',
  ' physical:x',
  'physical:x y',
  'physical:x*',
  'physical:x?',
  'physical:a\nb',
  'physical:' + 'a'.repeat(181),
  '',
];

describe('redis key prefix', () => {
  test('assertPhysicalKey rejects every online-style or malformed key', () => {
    for (const k of ONLINE_STYLE_KEYS) {
      assert.throws(() => assertPhysicalKey(k), ForbiddenKeyError, JSON.stringify(k.slice(0, 20)));
    }
    assert.equal(assertPhysicalKey('physical:lock:round-1'), 'physical:lock:round-1');
  });

  test('key() builds prefixed keys and rejects injection in parts', () => {
    assert.equal(key('lock', 'draw-r1'), 'physical:lock:draw-r1');
    for (const bad of ['a:b', 'a*b', 'a b', '', '../x', 'a\nb', 'a'.repeat(65)]) {
      assert.throws(() => key('lock', bad), ForbiddenKeyError, JSON.stringify(bad));
    }
    assert.throws(() => key(), ForbiddenKeyError);
  });

  test('every PhysicalRedis method rejects non-physical keys before touching the backend', async () => {
    let touched = 0;
    const spy = new Proxy(new MemoryRedis(), {
      get(target, prop, recv) {
        const v = Reflect.get(target, prop, recv);
        return typeof v === 'function' ? (...a: unknown[]) => { touched++; return v.apply(target, a); } : v;
      },
    });
    const r = new PhysicalRedis(spy);
    const bad = 'session:abc';
    assert.throws(() => r.get(bad), ForbiddenKeyError);
    assert.throws(() => r.set(bad, 'v', { pxMs: 1000 }), ForbiddenKeyError);
    assert.throws(() => r.del(bad), ForbiddenKeyError);
    assert.throws(() => r.incr(bad), ForbiddenKeyError);
    assert.throws(() => r.pexpire(bad, 1000), ForbiddenKeyError);
    assert.throws(() => r.compareAndDelete(bad, 'x'), ForbiddenKeyError);
    assert.equal(touched, 0);
  });

  test('TTL is mandatory and bounded', () => {
    const r = new PhysicalRedis(new MemoryRedis());
    for (const pxMs of [0, -1, 1.5, 86_400_001, Number.NaN]) {
      assert.throws(() => r.set('physical:x', 'v', { pxMs }), ForbiddenKeyError, String(pxMs));
    }
    assert.throws(() => r.set('physical:x', 'v'.repeat(5000), { pxMs: 1000 }), ForbiddenKeyError);
  });

  test('the wrapper does not expose the raw backend', () => {
    const r = new PhysicalRedis(new MemoryRedis());
    assert.deepEqual(Object.keys(r), []);
    assert.ok(!('backend' in r));
  });

  test('keys written through the lock all start with physical:', async () => {
    const mem = new MemoryRedis();
    const r = new PhysicalRedis(mem);
    await acquireLock(r, 'draw-r1');
    await acquireLock(r, 'sale-r1');
    const keys = mem.keys();
    assert.equal(keys.length, 2);
    assert.ok(keys.every((k) => k.startsWith('physical:')));
  });
});
