import type { AttemptReply, RedisBackend, SetMode } from '../../src/lib/redis.ts';

const tick = () => new Promise<void>((resolve) => setImmediate(resolve));

// In-memory stand-in for Redis. Each command awaits a tick first (so concurrent
// callers interleave like real network calls), then runs its check-and-write
// synchronously, which matches the atomicity of a single Redis command.
export class MemoryRedis implements RedisBackend {
  readonly clock: () => number;
  readonly #data = new Map<string, { value: string; expiresAt: number | null }>();

  constructor(clock: () => number = Date.now) {
    this.clock = clock;
  }

  #live(k: string) {
    const e = this.#data.get(k);
    if (!e) return undefined;
    if (e.expiresAt !== null && e.expiresAt <= this.clock()) {
      this.#data.delete(k);
      return undefined;
    }
    return e;
  }

  async get(k: string) {
    await tick();
    return this.#live(k)?.value ?? null;
  }

  async set(k: string, value: string, mode: SetMode) {
    await tick();
    if (mode.nx && this.#live(k)) return false;
    this.#data.set(k, { value, expiresAt: this.clock() + mode.pxMs });
    return true;
  }

  async del(k: string) {
    await tick();
    return this.#data.delete(k) ? 1 : 0;
  }

  async incr(k: string) {
    await tick();
    const cur = Number(this.#live(k)?.value ?? '0') + 1;
    const prev = this.#data.get(k);
    this.#data.set(k, { value: String(cur), expiresAt: prev?.expiresAt ?? null });
    return cur;
  }

  async pexpire(k: string, ms: number) {
    await tick();
    const e = this.#live(k);
    if (!e) return false;
    e.expiresAt = this.clock() + ms;
    return true;
  }

  async compareAndDelete(k: string, expected: string) {
    await tick();
    const e = this.#live(k);
    if (!e || e.value !== expected) return false;
    this.#data.delete(k);
    return true;
  }

  // The same steps as the Lua scripts in src/lib/redisAdapter.ts, run synchronously after one tick (atomic, like one script).
  #count(value: string, max: number): number {
    return /^[0-9]+$/.test(value) ? Number(value) : max;
  }

  async attemptBegin(k: string, max: number, lockMs: number, lifeMs: number): Promise<AttemptReply> {
    await tick();
    const e = this.#live(k);
    const n = e === undefined ? 0 : this.#count(e.value, max);
    if (e !== undefined && n >= max) {
      if (e.expiresAt === null) e.expiresAt = this.clock() + lockMs;
      return { allowed: false, count: n, ttlMs: e.expiresAt - this.clock() };
    }
    this.#data.set(k, { value: String(n + 1), expiresAt: this.clock() + lifeMs });
    return { allowed: true, count: n + 1, ttlMs: lifeMs };
  }

  async attemptFailed(k: string, max: number, lockMs: number): Promise<AttemptReply> {
    await tick();
    const e = this.#live(k);
    if (e === undefined) return { allowed: true, count: 0, ttlMs: -2 };
    const n = this.#count(e.value, max);
    if (n >= max) {
      e.expiresAt = this.clock() + lockMs;
      return { allowed: false, count: n, ttlMs: lockMs };
    }
    return { allowed: true, count: n, ttlMs: e.expiresAt === null ? -1 : e.expiresAt - this.clock() };
  }

  // B3b: the same steps as ATTEMPT_REFUND in src/lib/redisAdapter.ts.
  async attemptRefund(k: string, max: number): Promise<AttemptReply> {
    await tick();
    const e = this.#live(k);
    if (e === undefined) return { allowed: true, count: 0, ttlMs: -2 };
    const n = this.#count(e.value, max);
    const ttl = e.expiresAt === null ? -1 : e.expiresAt - this.clock();
    if (n >= max) return { allowed: false, count: n, ttlMs: ttl };
    if (n <= 0) return { allowed: true, count: 0, ttlMs: ttl };
    e.value = String(n - 1);
    return { allowed: true, count: n - 1, ttlMs: ttl };
  }

  // Read-only view of everything stored, with remaining TTL. Tests use it to prove nothing sensitive is kept.
  dump(): Record<string, { value: string; ttlMs: number | null }> {
    const out: Record<string, { value: string; ttlMs: number | null }> = {};
    for (const [k, e] of this.#data) {
      if (this.#live(k) === undefined) continue;
      out[k] = { value: e.value, ttlMs: e.expiresAt === null ? null : e.expiresAt - this.clock() };
    }
    return out;
  }

  keys(): string[] {
    return [...this.#data.keys()].filter((k) => this.#live(k) !== undefined);
  }
}
