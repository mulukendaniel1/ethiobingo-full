// Per-resource locks (for example one draw at a time per round) on top of the
// prefixed Redis wrapper. A lock is a safety net, not the only guard: database
// unique indexes still protect against a lock that expires mid-operation.
import { randomUUID } from 'node:crypto';
import { key, type RedisBackend } from './redis.ts';

export class LockBusyError extends Error {
  readonly lockName: string;
  constructor(lockName: string) {
    super('Another request holds this lock');
    this.name = 'LockBusyError';
    this.lockName = lockName;
  }
}

export interface Lock {
  readonly name: string;
  readonly token: string;
  release(): Promise<boolean>;
}

const DEFAULT_TTL_MS = 10_000;

function checkTtl(ttlMs: number): void {
  if (!Number.isInteger(ttlMs) || ttlMs < 100 || ttlMs > 300_000) throw new RangeError('lock ttl must be an integer between 100 and 300000 ms');
}

export async function acquireLock(
  redis: RedisBackend,
  name: string,
  opts: { ttlMs?: number } = {},
): Promise<Lock | null> {
  const ttlMs = opts.ttlMs ?? DEFAULT_TTL_MS;
  checkTtl(ttlMs);
  const k = key('lock', name);
  const token = randomUUID();
  const acquired = await redis.set(k, token, { nx: true, pxMs: ttlMs });
  if (!acquired) return null;
  let released = false;
  return {
    name,
    token,
    async release() {
      if (released) return false;
      released = true;
      // Deletes only if we still own it, so an expired lock cannot free a newer owner's lock.
      return redis.compareAndDelete(k, token);
    },
  };
}

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

// waitMs 0 means fail fast. Use it for draws: a second concurrent draw gets a 409, not a queue.
export async function withLock<T>(
  redis: RedisBackend,
  name: string,
  fn: () => Promise<T>,
  opts: { ttlMs?: number; waitMs?: number; retryMs?: number } = {},
): Promise<T> {
  const waitMs = opts.waitMs ?? 0;
  const retryMs = opts.retryMs ?? 25;
  const deadline = Date.now() + waitMs;
  for (;;) {
    const lockOpts = opts.ttlMs === undefined ? {} : { ttlMs: opts.ttlMs };
    const lock = await acquireLock(redis, name, lockOpts);
    if (lock) {
      try {
        return await fn();
      } finally {
        await lock.release();
      }
    }
    if (Date.now() >= deadline) throw new LockBusyError(name);
    await sleep(retryMs + Math.floor(Math.random() * retryMs));
  }
}
