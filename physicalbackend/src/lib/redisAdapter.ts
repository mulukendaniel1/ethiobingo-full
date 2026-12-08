// UNVERIFIED in Phase 2: needs ioredis installed and a Redis server to test.
// Adapts ioredis to RedisBackend. Never export the raw client from here.
import type { Redis } from 'ioredis';
import type { RedisBackend } from './redis.ts';

const COMPARE_AND_DELETE = `if redis.call('get', KEYS[1]) == ARGV[1] then return redis.call('del', KEYS[1]) else return 0 end`;

// ARGV: max, lockMs, windowMs. Returns {allowed 0|1, count, ttlMs}. A value that is not a number is treated as locked.
// An allowed attempt restarts the window (PEXPIRE windowMs), so the count expires after windowMs without an attempt. A refused
// attempt leaves the TTL alone, so retrying during a lock never extends it.
const ATTEMPT_BEGIN = `
local max = tonumber(ARGV[1])
local raw = redis.call('get', KEYS[1])
local n = 0
if raw then n = tonumber(raw) or max end
if n >= max then
  local t = redis.call('pttl', KEYS[1])
  if t < 0 then redis.call('pexpire', KEYS[1], ARGV[2]); t = tonumber(ARGV[2]) end
  return {0, n, t}
end
n = redis.call('incr', KEYS[1])
redis.call('pexpire', KEYS[1], ARGV[3])
return {1, n, tonumber(ARGV[3])}`;

// ARGV: max, lockMs. Returns {allowed 0|1, count, ttlMs}. The failure that brings the count to max sets the lock (PEXPIRE lockMs).
const ATTEMPT_FAILED = `
local max = tonumber(ARGV[1])
local raw = redis.call('get', KEYS[1])
local n = 0
if raw then n = tonumber(raw) or max end
if n >= max then
  redis.call('pexpire', KEYS[1], ARGV[2])
  return {0, n, tonumber(ARGV[2])}
end
return {1, n, redis.call('pttl', KEYS[1])}`;

// ARGV: max. Returns {allowed 0|1, count, ttlMs}. B3b: gives back one reserved attempt; a locked or missing counter is left alone.
const ATTEMPT_REFUND = `
local max = tonumber(ARGV[1])
local raw = redis.call('get', KEYS[1])
if not raw then return {1, 0, -2} end
local n = tonumber(raw) or max
if n >= max then return {0, n, redis.call('pttl', KEYS[1])} end
if n <= 0 then return {1, 0, redis.call('pttl', KEYS[1])} end
n = redis.call('decr', KEYS[1])
return {1, n, redis.call('pttl', KEYS[1])}`;

function attemptReply(raw: unknown) {
  if (!Array.isArray(raw) || raw.length !== 3 || !raw.every((v) => typeof v === 'number' && Number.isInteger(v))) throw new Error('unexpected attempt counter reply');
  const [allowed, count, ttlMs] = raw as [number, number, number];
  return { allowed: allowed === 1, count, ttlMs };
}

export function ioredisBackend(client: Redis): RedisBackend {
  return {
    get: (k) => client.get(k),
    async set(k, value, mode) {
      const reply = mode.nx
        ? await client.set(k, value, 'PX', mode.pxMs, 'NX')
        : await client.set(k, value, 'PX', mode.pxMs);
      return reply === 'OK';
    },
    del: (k) => client.del(k),
    incr: (k) => client.incr(k),
    pexpire: async (k, ms) => (await client.pexpire(k, ms)) === 1,
    compareAndDelete: async (k, expected) => (await client.eval(COMPARE_AND_DELETE, 1, k, expected)) === 1,
    attemptBegin: async (k, max, lockMs, lifeMs) => attemptReply(await client.eval(ATTEMPT_BEGIN, 1, k, String(max), String(lockMs), String(lifeMs))),
    attemptFailed: async (k, max, lockMs) => attemptReply(await client.eval(ATTEMPT_FAILED, 1, k, String(max), String(lockMs))),
    attemptRefund: async (k, max) => attemptReply(await client.eval(ATTEMPT_REFUND, 1, k, String(max))),
  };
}
