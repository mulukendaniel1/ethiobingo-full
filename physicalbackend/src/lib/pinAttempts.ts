// PIN attempt limit (AUTH_AND_SECURITY.md, D12; policy approved 2026-11-17):
//   - 5 wrong PINs within the 15-minute window lock the PIN for 15 minutes;
//   - the count expires after 15 minutes without an attempt (each attempt restarts the window);
//   - a correct PIN, or a main-admin reset, clears the count; a missing PIN is never an attempt (src/http/access.ts confirmPin).
// PinService takes the limiter as a required dependency, so a PIN is never checked without one.
//
// Reservation, so concurrent requests cannot bypass the limit: begin() counts the attempt atomically BEFORE the PIN is compared and
// refuses once PIN_MAX_ATTEMPTS attempts are counted. Twenty requests at once on a fresh count: exactly five are compared, fifteen are
// refused without being checked. failed() then turns a full count into the 15-minute lock; succeeded() deletes the count.
//   RedisPinAttemptLimiter   production. One key per user, physical:pinatt:<sha256 of the user id>, holding only the count. Shared by
//                            every server process. Each begin/failed is one Lua script (src/lib/redisAdapter.ts): read, decide, write
//                            with nothing in between. Redis down or slow: PinAttemptsUnavailableError, and the PIN is NOT checked.
//   MemoryPinAttemptLimiter  tests and a single development process. Refused in production by pinAttemptLimiterFor().
import { createHash } from 'node:crypto';
import { key, type AttemptReply, type PhysicalRedis } from './redis.ts';

export const PIN_MAX_ATTEMPTS = 5;
export const PIN_LOCK_MS = 15 * 60 * 1000;
// How long an unlocked count lives after its last attempt. Wrong PINs add up only while attempts are less than this far apart.
export const PIN_WINDOW_MS = 15 * 60 * 1000;
export const PIN_REDIS_TIMEOUT_MS = 1000;

export type AttemptCheck = { readonly allowed: true } | { readonly allowed: false; readonly retryAfterMs: number };

export interface PinAttemptLimiter {
  begin(userId: string): Promise<AttemptCheck>; // reserves one attempt before the PIN is compared
  failed(userId: string): Promise<AttemptCheck>; // after a wrong PIN: the state for the next attempt (the attempt is already counted)
  succeeded(userId: string): Promise<void>; // after a correct PIN: the count is deleted
  clear(userId: string): Promise<void>; // after a reset by a main admin
}

// The limiter could not be asked: the PIN is not checked and the request is refused (503).
export class PinAttemptsUnavailableError extends Error {
  readonly code = 'pin_check_unavailable';
  constructor() {
    super('PIN checks are unavailable right now: try again shortly');
    this.name = 'PinAttemptsUnavailableError';
  }
}

interface Limits {
  readonly maxAttempts?: number;
  readonly lockMs?: number;
  readonly windowMs?: number;
}

const locked = (ms: number, lockMs: number): AttemptCheck => ({ allowed: false, retryAfterMs: Math.max(1, Math.min(ms, lockMs)) });

export class RedisPinAttemptLimiter implements PinAttemptLimiter {
  readonly #redis: PhysicalRedis;
  readonly #max: number;
  readonly #lockMs: number;
  readonly #windowMs: number;
  readonly #timeoutMs: number;

  constructor(redis: PhysicalRedis, opts: Limits & { readonly timeoutMs?: number } = {}) {
    this.#redis = redis;
    this.#max = opts.maxAttempts ?? PIN_MAX_ATTEMPTS;
    this.#lockMs = opts.lockMs ?? PIN_LOCK_MS;
    this.#windowMs = opts.windowMs ?? PIN_WINDOW_MS;
    this.#timeoutMs = opts.timeoutMs ?? PIN_REDIS_TIMEOUT_MS;
  }

  // The key names no user id: a hash of it, so the Redis key space holds no account ids.
  static keyFor(userId: string): string {
    return key('pinatt', createHash('sha256').update(`pinatt:${userId}`).digest('hex').slice(0, 40));
  }

  // Every call is bounded; any failure (refused, reset, timed out, odd reply) becomes PinAttemptsUnavailableError with no detail.
  async #call<T>(run: () => Promise<T>): Promise<T> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      return await Promise.race([
        run(),
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => reject(new PinAttemptsUnavailableError()), this.#timeoutMs);
        }),
      ]);
    } catch {
      throw new PinAttemptsUnavailableError();
    } finally {
      clearTimeout(timer);
    }
  }

  #decide(r: AttemptReply): AttemptCheck {
    return r.allowed ? { allowed: true } : locked(r.ttlMs, this.#lockMs);
  }

  async begin(userId: string): Promise<AttemptCheck> {
    const k = RedisPinAttemptLimiter.keyFor(userId);
    return this.#decide(await this.#call(() => this.#redis.attemptBegin(k, this.#max, this.#lockMs, this.#windowMs)));
  }

  async failed(userId: string): Promise<AttemptCheck> {
    const k = RedisPinAttemptLimiter.keyFor(userId);
    return this.#decide(await this.#call(() => this.#redis.attemptFailed(k, this.#max, this.#lockMs)));
  }

  async succeeded(userId: string): Promise<void> {
    const k = RedisPinAttemptLimiter.keyFor(userId);
    await this.#call(() => this.#redis.del(k));
  }

  async clear(userId: string): Promise<void> {
    const k = RedisPinAttemptLimiter.keyFor(userId);
    await this.#call(() => this.#redis.del(k));
  }
}

// The same rules as the Redis scripts, for one process.
export class MemoryPinAttemptLimiter implements PinAttemptLimiter {
  readonly #now: () => number;
  readonly #max: number;
  readonly #lockMs: number;
  readonly #windowMs: number;
  readonly #state = new Map<string, { count: number; expiresAt: number }>();

  constructor(opts: Limits & { readonly now?: () => number } = {}) {
    this.#now = opts.now ?? Date.now;
    this.#max = opts.maxAttempts ?? PIN_MAX_ATTEMPTS;
    this.#lockMs = opts.lockMs ?? PIN_LOCK_MS;
    this.#windowMs = opts.windowMs ?? PIN_WINDOW_MS;
  }

  #live(userId: string) {
    const s = this.#state.get(userId);
    if (s !== undefined && s.expiresAt <= this.#now()) {
      this.#state.delete(userId); // the lock (or the count) has run out: a fresh count
      return undefined;
    }
    return s;
  }

  async begin(userId: string): Promise<AttemptCheck> {
    const s = this.#live(userId);
    if (s !== undefined && s.count >= this.#max) return locked(s.expiresAt - this.#now(), this.#lockMs);
    this.#state.set(userId, { count: (s?.count ?? 0) + 1, expiresAt: this.#now() + this.#windowMs });
    return { allowed: true };
  }

  async failed(userId: string): Promise<AttemptCheck> {
    const s = this.#live(userId);
    if (s === undefined || s.count < this.#max) return { allowed: true };
    s.expiresAt = this.#now() + this.#lockMs;
    return locked(this.#lockMs, this.#lockMs);
  }

  async succeeded(userId: string): Promise<void> {
    this.#state.delete(userId);
  }

  async clear(userId: string): Promise<void> {
    this.#state.delete(userId);
  }
}

// The limiter the server uses. Production always gets Redis; there is no silent fallback to memory.
export function pinAttemptLimiterFor(nodeEnv: 'development' | 'production' | 'test', redis: PhysicalRedis | null, opts: { readonly timeoutMs?: number } = {}): PinAttemptLimiter {
  // The policy limits (5, 15 minutes, 15 minutes) are not configurable here: only the Redis call timeout is.
  if (redis !== null) return new RedisPinAttemptLimiter(redis, opts);
  if (nodeEnv === 'production') throw new Error('PIN attempt limiter: Redis is required in production');
  return new MemoryPinAttemptLimiter();
}
