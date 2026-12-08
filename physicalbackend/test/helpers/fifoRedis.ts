import type { RedisBackend, SetMode } from '../../src/lib/redis.ts';
import type { MemoryRedis } from './memoryRedis.ts';

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

// Like a real Redis connection: commands run strictly in the order they were sent, so one stalled command
// delays every command behind it. Used to prove that a delete queued after a timed-out write runs AFTER that write.
export class FifoRedis implements RedisBackend {
  stallNextSetMs = 0;
  readonly inner: MemoryRedis;
  #tail: Promise<unknown> = Promise.resolve();

  constructor(inner: MemoryRedis) {
    this.inner = inner;
  }

  #enqueue<T>(run: () => Promise<T>, delayMs = 0): Promise<T> {
    const result = this.#tail.then(async () => {
      if (delayMs > 0) await sleep(delayMs);
      return run();
    });
    this.#tail = result.catch(() => undefined);
    return result;
  }

  get(k: string) {
    return this.#enqueue(() => this.inner.get(k));
  }
  set(k: string, value: string, mode: SetMode) {
    const delay = this.stallNextSetMs;
    this.stallNextSetMs = 0;
    return this.#enqueue(() => this.inner.set(k, value, mode), delay);
  }
  del(k: string) {
    return this.#enqueue(() => this.inner.del(k));
  }
  incr(k: string) {
    return this.#enqueue(() => this.inner.incr(k));
  }
  pexpire(k: string, ms: number) {
    return this.#enqueue(() => this.inner.pexpire(k, ms));
  }
  compareAndDelete(k: string, expected: string) {
    return this.#enqueue(() => this.inner.compareAndDelete(k, expected));
  }
  attemptBegin(k: string, max: number, lockMs: number, lifeMs: number) {
    return this.#enqueue(() => this.inner.attemptBegin(k, max, lockMs, lifeMs));
  }
  attemptFailed(k: string, max: number, lockMs: number) {
    return this.#enqueue(() => this.inner.attemptFailed(k, max, lockMs));
  }
  attemptRefund(k: string, max: number) {
    return this.#enqueue(() => this.inner.attemptRefund(k, max));
  }
}
