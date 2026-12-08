// The PIN attempt limiter against a REAL Redis: the Lua scripts in src/lib/redisAdapter.ts, through ioredis and the physical: wrapper.
// Runs only when PHYSICAL_TEST_REDIS_URL names a dedicated test Redis on 127.0.0.1 (never port 6379, which other projects use here);
// otherwise every test is skipped. Only keys this file creates are touched (no FLUSHDB, no KEYS scan of other data).
import { describe, test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { Redis } from 'ioredis';
import { createPhysicalRedisFrom } from '../src/lib/bootRedis.ts';
import { PinAttemptsUnavailableError, RedisPinAttemptLimiter } from '../src/lib/pinAttempts.ts';

const RAW = process.env['PHYSICAL_TEST_REDIS_URL'] ?? '';
function testRedisUrl(): string | null {
  if (RAW === '') return null;
  const u = new URL(RAW);
  if (u.protocol !== 'redis:' || u.hostname !== '127.0.0.1' || u.port === '' || u.port === '6379') {
    throw new Error('PHYSICAL_TEST_REDIS_URL must be redis://127.0.0.1:<port other than 6379>');
  }
  return RAW;
}
const URL_OK = testRedisUrl();
const rtest = (name: string, fn: () => Promise<void>) => test(name, { skip: URL_OK === null ? 'PHYSICAL_TEST_REDIS_URL is not set' : false }, fn);
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

describe('PIN attempt limiter on a real Redis', () => {
  const clients: Redis[] = [];
  const users: string[] = [];
  const client = () => {
    const c = new Redis(URL_OK!, { lazyConnect: false, maxRetriesPerRequest: 1, enableOfflineQueue: true });
    clients.push(c);
    return c;
  };
  const user = () => {
    const u = `t${randomBytes(8).toString('hex')}`;
    users.push(u);
    return u;
  };
  const limiter = (c: Redis, opts: { lockMs?: number; windowMs?: number } = {}) => new RedisPinAttemptLimiter(createPhysicalRedisFrom(c), { timeoutMs: 2000, ...opts });
  const wrong = async (l: RedisPinAttemptLimiter, u: string) => {
    const b = await l.begin(u);
    return b.allowed ? l.failed(u) : b;
  };

  before(async () => {
    if (URL_OK !== null) assert.equal(await client().ping(), 'PONG');
  });
  after(async () => {
    if (URL_OK !== null && clients[0]) {
      for (const u of users) await clients[0].del(RedisPinAttemptLimiter.keyFor(u));
    }
    for (const c of clients) c.disconnect();
  });

  rtest('the scripts: 5 wrong PINs lock; the stored value is only a count with a TTL; the lock TTL is set at the fifth failure', async () => {
    const c = client();
    const l = limiter(c);
    const u = user();
    const k = RedisPinAttemptLimiter.keyFor(u);
    for (let i = 1; i < 5; i += 1) assert.deepEqual(await wrong(l, u), { allowed: true });
    assert.equal(await c.get(k), '4');
    const life = await c.pttl(k);
    assert.ok(life > 899_000 && life <= 900_000, `count window ${life}`);
    assert.deepEqual(await l.begin(u), { allowed: true });
    const lock = await l.failed(u);
    assert.equal(lock.allowed, false);
    const ttl = await c.pttl(k);
    assert.ok(ttl > 899_000 && ttl <= 900_000, `lock ttl ${ttl}`);
    const refused = await l.begin(u);
    assert.ok(!refused.allowed && refused.retryAfterMs > 899_000 && refused.retryAfterMs <= 900_000);
    assert.equal(await c.get(k), '5', 'refused attempts do not change the count');
    assert.ok(!k.includes(u));
  });

  rtest('60 attempts at once from three connections (three processes): exactly 5 are allowed', async () => {
    const ls = [limiter(client()), limiter(client()), limiter(client())];
    const u = user();
    const out = await Promise.all(Array.from({ length: 60 }, (_, i) => ls[i % 3]!.begin(u)));
    assert.equal(out.filter((o) => o.allowed).length, 5);
    assert.equal(await clients[0]!.get(RedisPinAttemptLimiter.keyFor(u)), '5');
  });

  rtest('attempts expire after the window of inactivity; an attempt within it restarts the window (real Redis TTL)', async () => {
    const c = client();
    const l = limiter(c, { windowMs: 400 });
    const u = user();
    for (let i = 0; i < 4; i += 1) await wrong(l, u);
    await sleep(550);
    assert.equal(await c.exists(RedisPinAttemptLimiter.keyFor(u)), 0, 'four failures expired');
    for (let i = 0; i < 4; i += 1) {
      await wrong(l, u);
      await sleep(150); // less than the window apart
    }
    assert.equal(await c.get(RedisPinAttemptLimiter.keyFor(u)), '4', 'kept alive by each attempt');
    assert.equal((await wrong(l, u)).allowed, false, 'the fifth locks');
  });

  rtest('expiry: a short lock runs out to a fresh count (real Redis TTL)', async () => {
    const c = client();
    const l = limiter(c, { lockMs: 300 });
    const u = user();
    for (let i = 0; i < 5; i += 1) await wrong(l, u);
    assert.equal((await l.begin(u)).allowed, false);
    await sleep(450);
    assert.equal(await c.exists(RedisPinAttemptLimiter.keyFor(u)), 0, 'the key expired');
    assert.deepEqual(await wrong(l, u), { allowed: true });
  });

  rtest('a correct PIN and a reset delete the key; a value that is not a count is treated as locked', async () => {
    const c = client();
    const l = limiter(c);
    const u = user();
    const k = RedisPinAttemptLimiter.keyFor(u);
    await wrong(l, u);
    await l.begin(u);
    await l.succeeded(u);
    assert.equal(await c.exists(k), 0);
    for (let i = 0; i < 5; i += 1) await wrong(l, u);
    await l.clear(u);
    assert.equal(await c.exists(k), 0);
    await c.set(k, 'garbage', 'PX', 60_000);
    const r = await l.begin(u);
    assert.ok(!r.allowed && r.retryAfterMs <= 60_000);
    await c.set(k, 'garbage');
    await l.begin(u);
    assert.ok((await c.pttl(k)) > 0, 'a key without TTL gets the lock TTL, never forever');
  });

  rtest('Redis unreachable: PinAttemptsUnavailableError within the timeout, with no address in the error', async () => {
    const dead = new Redis('redis://127.0.0.1:1', { lazyConnect: true, maxRetriesPerRequest: 0, enableOfflineQueue: false, retryStrategy: () => null, connectTimeout: 200 });
    dead.on('error', () => {});
    clients.push(dead);
    const l = new RedisPinAttemptLimiter(createPhysicalRedisFrom(dead), { timeoutMs: 500 });
    const t0 = Date.now();
    const e = await l.begin(user()).then(() => null, (x: unknown) => x);
    assert.ok(e instanceof PinAttemptsUnavailableError);
    assert.ok(Date.now() - t0 < 1500);
    assert.ok(!String((e as Error).message).includes('127.0.0.1'));
  });
});
