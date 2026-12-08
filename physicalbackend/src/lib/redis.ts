// Single choke point for Redis access. Every key must start with "physical:".
// The wrapper hides the raw client, so code cannot bypass the prefix rule.

export const PREFIX = 'physical:';

export class ForbiddenKeyError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ForbiddenKeyError';
  }
}

const KEY_RE = /^physical:[A-Za-z0-9_.:-]{1,180}$/;
const PART_RE = /^[A-Za-z0-9_.-]{1,64}$/;

// Messages never echo the key, because a key part may carry a ticket or token.
export function assertPhysicalKey(k: string): string {
  if (typeof k !== 'string' || !KEY_RE.test(k)) {
    throw new ForbiddenKeyError('Redis key must be physical: followed by 1-180 safe characters');
  }
  return k;
}

export function key(...parts: string[]): string {
  if (parts.length === 0) throw new ForbiddenKeyError('Redis key needs at least one part');
  for (const p of parts) {
    if (typeof p !== 'string' || !PART_RE.test(p)) throw new ForbiddenKeyError('Redis key part contains forbidden characters');
  }
  return assertPhysicalKey(PREFIX + parts.join(':'));
}

export interface SetMode {
  readonly pxMs: number; // a TTL is mandatory so no physical key can live forever by accident
  readonly nx?: boolean;
}

// Reply of the two attempt-counter operations: whether the attempt may go on, the count, and the key's remaining lifetime.
export interface AttemptReply {
  readonly allowed: boolean;
  readonly count: number;
  readonly ttlMs: number;
}

export interface RedisBackend {
  get(k: string): Promise<string | null>;
  set(k: string, value: string, mode: SetMode): Promise<boolean>;
  del(k: string): Promise<number>;
  incr(k: string): Promise<number>;
  pexpire(k: string, ms: number): Promise<boolean>;
  compareAndDelete(k: string, expected: string): Promise<boolean>;
  // Atomic attempt counter (src/lib/pinAttempts.ts). Each is ONE server-side script in Redis, so no other client runs in between.
  // attemptBegin   count >= max: refused (the key keeps its TTL; a key without one gets lockMs). Otherwise INCR and a TTL of lifeMs
  //                (the attempt window). A value that is not a number counts as locked.
  // attemptFailed  count >= max: the key's TTL becomes lockMs (the lock), refused. Otherwise allowed, count unchanged.
  attemptBegin(k: string, max: number, lockMs: number, lifeMs: number): Promise<AttemptReply>;
  attemptFailed(k: string, max: number, lockMs: number): Promise<AttemptReply>;
  // B3b, attemptRefund: gives back one attempt reserved by attemptBegin that did not end in a failure (a correct password, or a
  // refusal before any password was compared). 0 < count < max: DECR, the TTL kept. Otherwise (none, or locked) unchanged.
  attemptRefund(k: string, max: number): Promise<AttemptReply>;
}

const MAX_TTL_MS = 86_400_000;
const MAX_VALUE_LEN = 4096;

export class PhysicalRedis implements RedisBackend {
  readonly #backend: RedisBackend;

  constructor(backend: RedisBackend) {
    this.#backend = backend;
  }

  get(k: string): Promise<string | null> {
    return this.#backend.get(assertPhysicalKey(k));
  }

  set(k: string, value: string, mode: SetMode): Promise<boolean> {
    assertPhysicalKey(k);
    if (typeof value !== 'string' || value.length > MAX_VALUE_LEN) throw new ForbiddenKeyError('Redis value must be a string up to 4096 characters');
    if (!Number.isInteger(mode.pxMs) || mode.pxMs < 1 || mode.pxMs > MAX_TTL_MS) {
      throw new ForbiddenKeyError('Redis TTL must be an integer between 1 ms and 24 hours');
    }
    return this.#backend.set(k, value, mode);
  }

  del(k: string): Promise<number> {
    return this.#backend.del(assertPhysicalKey(k));
  }

  incr(k: string): Promise<number> {
    return this.#backend.incr(assertPhysicalKey(k));
  }

  pexpire(k: string, ms: number): Promise<boolean> {
    assertPhysicalKey(k);
    if (!Number.isInteger(ms) || ms < 1 || ms > MAX_TTL_MS) throw new ForbiddenKeyError('Redis TTL must be an integer between 1 ms and 24 hours');
    return this.#backend.pexpire(k, ms);
  }

  compareAndDelete(k: string, expected: string): Promise<boolean> {
    return this.#backend.compareAndDelete(assertPhysicalKey(k), expected);
  }

  attemptBegin(k: string, max: number, lockMs: number, lifeMs: number): Promise<AttemptReply> {
    assertPhysicalKey(k);
    checkAttemptArgs(max, [lockMs, lifeMs]);
    return this.#backend.attemptBegin(k, max, lockMs, lifeMs);
  }

  attemptFailed(k: string, max: number, lockMs: number): Promise<AttemptReply> {
    assertPhysicalKey(k);
    checkAttemptArgs(max, [lockMs]);
    return this.#backend.attemptFailed(k, max, lockMs);
  }

  attemptRefund(k: string, max: number): Promise<AttemptReply> {
    assertPhysicalKey(k);
    checkAttemptArgs(max, []);
    return this.#backend.attemptRefund(k, max);
  }
}

function checkAttemptArgs(max: number, ttls: number[]): void {
  if (!Number.isInteger(max) || max < 1 || max > 100) throw new ForbiddenKeyError('attempt limit must be an integer between 1 and 100');
  for (const t of ttls) if (!Number.isInteger(t) || t < 1 || t > MAX_TTL_MS) throw new ForbiddenKeyError('Redis TTL must be an integer between 1 ms and 24 hours');
}
