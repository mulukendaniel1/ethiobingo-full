// Short-lived cache, stored through the prefixed Redis wrapper. Three kinds of key per token fingerprint:
//   physical:auth:<sha256>      positive: {"v":1,"id":"<user id>","m":<isMainAdmin>}   (at most 30 s)
//   physical:authneg:<sha256>   negative: {"v":1,"c":"duplicate_session"|"forbidden"} (a few seconds)
//   physical:authtomb:<sha256>  tombstone: "1". Never served. It only lets a late success notice a rejection.
// The raw token is never stored. Failures other than confirmed rejections are never cached.
// Every Redis call is bounded by a timeout and every Redis error is swallowed: Redis trouble makes
// requests slower, never more permissive and never hung.
import { key, type RedisBackend } from '../lib/redis.ts';
import type { RejectionCause } from './adminClient.ts';
import type { AdminIdentity } from './types.ts';

export const MAX_CACHE_TTL_MS = 30_000;
export const MAX_NEGATIVE_TTL_MS = 10_000;
export const DEFAULT_REDIS_TIMEOUT_MS = 250;

const FINGERPRINT_RE = /^[0-9a-f]{64}$/;
const ID_RE = /^[A-Za-z0-9_-]{1,64}$/;
const CAUSES: ReadonlySet<string> = new Set(['duplicate_session', 'forbidden']);

function checkedFingerprint(fingerprint: string): string {
  if (!FINGERPRINT_RE.test(fingerprint)) throw new TypeError('fingerprint must be 64 lowercase hex characters');
  return fingerprint;
}

export function cacheKeyFor(fingerprint: string): string {
  return key('auth', checkedFingerprint(fingerprint));
}
export function negativeKeyFor(fingerprint: string): string {
  return key('authneg', checkedFingerprint(fingerprint));
}
export function tombstoneKeyFor(fingerprint: string): string {
  return key('authtomb', checkedFingerprint(fingerprint));
}

export function encodeIdentity(identity: AdminIdentity): string {
  return JSON.stringify({ v: 1, id: identity.userId, m: identity.isMainAdmin });
}

// Strict: unknown versions, extra keys or wrong types are treated as a cache miss.
export function decodeIdentity(text: string): AdminIdentity | null {
  let data: unknown;
  try {
    data = JSON.parse(text);
  } catch {
    return null;
  }
  if (typeof data !== 'object' || data === null || Array.isArray(data)) return null;
  const o = data as Record<string, unknown>;
  const keys = Object.keys(o).sort().join(',');
  if (keys !== 'id,m,v' || o['v'] !== 1) return null;
  const id = o['id'];
  const m = o['m'];
  if (typeof id !== 'string' || !ID_RE.test(id) || typeof m !== 'boolean') return null;
  return Object.freeze({ userId: id, isMainAdmin: m });
}

export function encodeRejection(cause: RejectionCause): string {
  return JSON.stringify({ v: 1, c: cause });
}

export function decodeRejection(text: string): RejectionCause | null {
  let data: unknown;
  try {
    data = JSON.parse(text);
  } catch {
    return null;
  }
  if (typeof data !== 'object' || data === null || Array.isArray(data)) return null;
  const o = data as Record<string, unknown>;
  if (Object.keys(o).sort().join(',') !== 'c,v' || o['v'] !== 1) return null;
  const c = o['c'];
  return typeof c === 'string' && CAUSES.has(c) ? (c as RejectionCause) : null;
}

class RedisTimeoutError extends Error {
  constructor() {
    super('redis operation timed out');
    this.name = 'RedisTimeoutError';
  }
}

// Handlers are attached to the original promise, so a late rejection after the timeout is never unhandled.
function bounded<T>(operation: Promise<T>, ms: number): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new RedisTimeoutError()), ms);
    operation.then(
      (v) => {
        clearTimeout(timer);
        resolve(v);
      },
      (e: unknown) => {
        clearTimeout(timer);
        reject(e);
      },
    );
  });
}

export type PositiveRead = { readonly status: 'hit'; readonly identity: AdminIdentity } | { readonly status: 'miss' } | { readonly status: 'error' };
export type NegativeRead = { readonly status: 'hit'; readonly cause: RejectionCause } | { readonly status: 'miss' } | { readonly status: 'error' };

export interface AuthCacheOptions {
  readonly positiveTtlMs: number; // 0 disables the positive cache, at most 30000
  readonly negativeTtlMs: number; // 0 disables the negative cache, at most 10000
  readonly tombstoneTtlMs: number; // must outlast the slowest in-flight admin API check
  readonly redisTimeoutMs: number; // per Redis command
}

function assertRange(name: string, value: number, min: number, max: number): void {
  if (!Number.isInteger(value) || value < min || value > max) throw new RangeError(`${name} must be an integer between ${min} and ${max}`);
}

export class AuthCache {
  readonly #redis: RedisBackend;
  readonly #o: AuthCacheOptions;

  constructor(redis: RedisBackend, options: AuthCacheOptions) {
    assertRange('auth cache ttl', options.positiveTtlMs, 0, MAX_CACHE_TTL_MS);
    assertRange('auth negative cache ttl', options.negativeTtlMs, 0, MAX_NEGATIVE_TTL_MS);
    assertRange('auth tombstone ttl', options.tombstoneTtlMs, 1000, 300_000);
    assertRange('redis timeout', options.redisTimeoutMs, 50, 2000);
    this.#redis = redis;
    this.#o = options;
  }

  get positiveEnabled(): boolean {
    return this.#o.positiveTtlMs > 0;
  }
  get negativeEnabled(): boolean {
    return this.#o.negativeTtlMs > 0;
  }
  get positiveTtlMs(): number {
    return this.#o.positiveTtlMs;
  }
  get tombstoneTtlMs(): number {
    return this.#o.tombstoneTtlMs;
  }

  // Reads both entries at the same time, so a stalled Redis costs one timeout, not two.
  async read(fingerprint: string): Promise<{ positive: PositiveRead; negative: NegativeRead }> {
    const [positive, negative] = await Promise.all([this.#readPositive(fingerprint), this.#readNegative(fingerprint)]);
    return { positive, negative };
  }

  async #readPositive(fingerprint: string): Promise<PositiveRead> {
    if (!this.positiveEnabled) return { status: 'miss' };
    const k = cacheKeyFor(fingerprint);
    let raw: string | null;
    try {
      raw = await bounded(this.#redis.get(k), this.#o.redisTimeoutMs);
    } catch {
      return { status: 'error' };
    }
    if (raw === null) return { status: 'miss' };
    const identity = decodeIdentity(raw);
    if (identity) return { status: 'hit', identity };
    await this.removePositive(fingerprint); // corrupt or foreign entry: drop it, treat as a miss
    return { status: 'miss' };
  }

  async #readNegative(fingerprint: string): Promise<NegativeRead> {
    if (!this.negativeEnabled) return { status: 'miss' };
    const k = negativeKeyFor(fingerprint);
    let raw: string | null;
    try {
      raw = await bounded(this.#redis.get(k), this.#o.redisTimeoutMs);
    } catch {
      return { status: 'error' };
    }
    if (raw === null) return { status: 'miss' };
    const cause = decodeRejection(raw);
    if (cause) return { status: 'hit', cause };
    try {
      await bounded(this.#redis.del(k), this.#o.redisTimeoutMs);
    } catch {
      // ignored
    }
    return { status: 'miss' };
  }

  // ttlMs is already the smaller of the configured TTL and the token's remaining life.
  async writePositive(fingerprint: string, identity: AdminIdentity, ttlMs: number): Promise<boolean> {
    if (!this.positiveEnabled) return false;
    const ttl = Math.min(ttlMs, this.#o.positiveTtlMs);
    if (!Number.isInteger(ttl) || ttl < 1) return false;
    try {
      return await bounded(this.#redis.set(cacheKeyFor(fingerprint), encodeIdentity(identity), { pxMs: ttl }), this.#o.redisTimeoutMs);
    } catch {
      // The write may still land later (a stalled Redis). Redis runs commands on one connection in order, so a
      // delete queued now runs AFTER that write and removes it. Losing a cache entry is harmless.
      void this.removePositive(fingerprint);
      return false;
    }
  }

  // After a confirmed rejection: drop the positive entry, write the tombstone, and (if enabled) the negative entry.
  async recordRejection(fingerprint: string, cause: RejectionCause): Promise<boolean> {
    const t = this.#o.redisTimeoutMs;
    const steps: Array<Promise<unknown>> = [
      bounded(this.#redis.del(cacheKeyFor(fingerprint)), t),
      bounded(this.#redis.set(tombstoneKeyFor(fingerprint), '1', { pxMs: this.#o.tombstoneTtlMs }), t),
    ];
    if (this.negativeEnabled) {
      steps.push(bounded(this.#redis.set(negativeKeyFor(fingerprint), encodeRejection(cause), { pxMs: this.#o.negativeTtlMs }), t));
    }
    const results = await Promise.allSettled(steps);
    return results.every((r) => r.status === 'fulfilled');
  }

  async hasTombstone(fingerprint: string): Promise<'yes' | 'no' | 'error'> {
    try {
      const v = await bounded(this.#redis.get(tombstoneKeyFor(fingerprint)), this.#o.redisTimeoutMs);
      return v === null ? 'no' : 'yes';
    } catch {
      return 'error';
    }
  }

  async removePositive(fingerprint: string): Promise<boolean> {
    try {
      await bounded(this.#redis.del(cacheKeyFor(fingerprint)), this.#o.redisTimeoutMs);
      return true;
    } catch {
      return false;
    }
  }
}
