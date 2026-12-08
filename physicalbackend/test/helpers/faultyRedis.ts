import type { AttemptReply, RedisBackend, SetMode } from '../../src/lib/redis.ts';
import type { MemoryRedis } from './memoryRedis.ts';

// Wraps a MemoryRedis and can fail on demand or return planted values, to simulate Redis outages and corruption.
export class FaultyRedis implements RedisBackend {
  failGet = false;
  failSet = false;
  failDel = false;
  failAttempt = false; // the attempt-counter operations
  hangAttempt = false;
  attemptCalls = 0;
  hangGet = false; // accepts the command and never answers
  hangSet = false;
  hangDel = false;
  delCalls = 0;
  getOverride: string | null | undefined = undefined; // undefined means "no override"
  setCalls = 0;
  getCalls = 0;
  readonly inner: MemoryRedis;

  constructor(inner: MemoryRedis) {
    this.inner = inner;
  }

  async get(k: string): Promise<string | null> {
    this.getCalls++;
    if (this.hangGet) return new Promise<string | null>(() => {});
    if (this.failGet) throw new Error('connect ECONNREFUSED 10.9.8.7:6379');
    if (this.getOverride !== undefined) return this.getOverride;
    return this.inner.get(k);
  }

  async set(k: string, value: string, mode: SetMode): Promise<boolean> {
    this.setCalls++;
    if (this.hangSet) return new Promise<boolean>(() => {});
    if (this.failSet) throw new Error('READONLY You can not write against a read only replica');
    return this.inner.set(k, value, mode);
  }

  async del(k: string): Promise<number> {
    this.delCalls++;
    if (this.hangDel) return new Promise<number>(() => {});
    if (this.failDel) throw new Error('connection reset by peer');
    return this.inner.del(k);
  }

  incr(k: string): Promise<number> {
    return this.inner.incr(k);
  }

  pexpire(k: string, ms: number): Promise<boolean> {
    return this.inner.pexpire(k, ms);
  }

  compareAndDelete(k: string, expected: string): Promise<boolean> {
    return this.inner.compareAndDelete(k, expected);
  }

  async attemptBegin(k: string, max: number, lockMs: number, lifeMs: number): Promise<AttemptReply> {
    this.attemptCalls++;
    if (this.hangAttempt) return new Promise<AttemptReply>(() => {});
    if (this.failAttempt) throw new Error('connect ECONNREFUSED 10.9.8.7:6379');
    return this.inner.attemptBegin(k, max, lockMs, lifeMs);
  }

  async attemptFailed(k: string, max: number, lockMs: number): Promise<AttemptReply> {
    this.attemptCalls++;
    if (this.hangAttempt) return new Promise<AttemptReply>(() => {});
    if (this.failAttempt) throw new Error('connect ECONNREFUSED 10.9.8.7:6379');
    return this.inner.attemptFailed(k, max, lockMs);
  }

  async attemptRefund(k: string, max: number): Promise<AttemptReply> {
    this.attemptCalls++;
    if (this.hangAttempt) return new Promise<AttemptReply>(() => {});
    if (this.failAttempt) throw new Error('connect ECONNREFUSED 10.9.8.7:6379');
    return this.inner.attemptRefund(k, max);
  }
}
