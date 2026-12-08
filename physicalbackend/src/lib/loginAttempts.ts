// Login attempt limit for Physical accounts (B3b, owner-approved B3 plan): 5 failed sign-ins for one username within 15 minutes lock
// that username for 15 minutes. A wrong current password on a password change counts the same way. Modelled on src/lib/pinAttempts.ts
// and run by the same atomic Redis scripts (src/lib/redisAdapter.ts attemptBegin / attemptFailed), so concurrent requests can never
// get more than 5 passwords compared: begin() reserves the attempt BEFORE the password is checked.
//   RedisLoginAttemptLimiter   production, on the backend's configured Redis (PHYSICAL_REDIS_URL) through the prefixed PhysicalRedis
//                              wrapper. One key per username, physical:loginatt:<sha256 of the username>, holding only the count: the
//                              key space names no username. Redis down, slow or answering oddly: LoginAttemptsUnavailableError and
//                              NO password is compared (fail closed, HTTP 503).
// Tests run the same class on the in-memory Redis double (test/helpers/memoryRedis.ts). No real Redis is ever used by a test.
// The username is the one typed, lowercased and trimmed, whether or not an account has it, so the lock cannot tell which names exist.
// B3b corrections, per client address (beside the username count, never instead of it): 20 failed sign-ins from one address within
// 15 minutes lock that address for 15 minutes, whatever usernames were tried, so spraying one password over many usernames is slowed
// too. The address comes from src/lib/clientAddress.ts (the socket address; X-Forwarded-For only from configured proxies) and is
// counted under rateKey: IPv4 as is, IPv6 as its /64. Key physical:loginip:<sha256 of that>: the key space names no address. Every
// sign-in reserves an attempt (beginIp); only a wrong password keeps it (failedIp), anything else gives it back (refundIp), so the
// operators sharing one venue address are never locked out by their own correct sign-ins.
import { createHash } from 'node:crypto';
import type { AttemptCheck } from './pinAttempts.ts';
import { rateKey } from './clientAddress.ts';
import { key, type AttemptReply, type PhysicalRedis } from './redis.ts';

export const LOGIN_MAX_ATTEMPTS = 5;
export const LOGIN_LOCK_MS = 15 * 60 * 1000;
export const LOGIN_WINDOW_MS = 15 * 60 * 1000;
export const LOGIN_REDIS_TIMEOUT_MS = 1000;
export const LOGIN_IP_MAX_ATTEMPTS = 20;
export const LOGIN_IP_LOCK_MS = 15 * 60 * 1000;
export const LOGIN_IP_WINDOW_MS = 15 * 60 * 1000;
const MAX_NAME_LENGTH = 256;

export type { AttemptCheck };

export interface LoginAttemptLimiter {
  begin(username: string): Promise<AttemptCheck>; // reserves one attempt before the password is compared
  failed(username: string): Promise<AttemptCheck>; // after a wrong password: the state for the next attempt (allowed: false = now locked)
  succeeded(username: string): Promise<void>; // after a correct password: the count is deleted
  beginIp(ip: string): Promise<AttemptCheck>; // per client address: reserves one attempt before anything else
  failedIp(ip: string): Promise<AttemptCheck>; // a wrong password: the address keeps the attempt (allowed: false = now locked)
  refundIp(ip: string): Promise<void>; // anything but a wrong password: the attempt is given back
}

// The limiter could not be asked: no password is compared and the request is refused (503).
export class LoginAttemptsUnavailableError extends Error {
  readonly code = 'login_unavailable';
  constructor() {
    super('Sign-in is unavailable right now: try again shortly');
    this.name = 'LoginAttemptsUnavailableError';
  }
}

// The form a username is counted under: what was typed, trimmed and lowercased, at most 256 characters. Non-strings count as ''.
export function loginKeyName(username: unknown): string {
  return typeof username === 'string' ? username.trim().toLowerCase().slice(0, MAX_NAME_LENGTH) : '';
}

export class RedisLoginAttemptLimiter implements LoginAttemptLimiter {
  readonly #redis: PhysicalRedis;
  readonly #timeoutMs: number;

  constructor(redis: PhysicalRedis, opts: { readonly timeoutMs?: number } = {}) {
    this.#redis = redis;
    this.#timeoutMs = opts.timeoutMs ?? LOGIN_REDIS_TIMEOUT_MS;
  }

  static keyFor(username: string): string {
    return key('loginatt', createHash('sha256').update(`loginatt:${loginKeyName(username)}`).digest('hex').slice(0, 40));
  }

  static ipKeyFor(ip: string): string {
    return key('loginip', createHash('sha256').update(`loginip:${rateKey(ip)}`).digest('hex').slice(0, 40));
  }

  // Every call is bounded; any failure (refused, reset, timed out, odd reply) becomes LoginAttemptsUnavailableError with no detail.
  async #call<T>(run: () => Promise<T>): Promise<T> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      return await Promise.race([
        run(),
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => reject(new LoginAttemptsUnavailableError()), this.#timeoutMs);
        }),
      ]);
    } catch {
      throw new LoginAttemptsUnavailableError();
    } finally {
      clearTimeout(timer);
    }
  }

  #decide(r: AttemptReply, lockMs: number = LOGIN_LOCK_MS): AttemptCheck {
    if (r === null || typeof r !== 'object' || typeof r.allowed !== 'boolean' || !Number.isFinite(r.ttlMs)) throw new LoginAttemptsUnavailableError();
    return r.allowed ? { allowed: true } : { allowed: false, retryAfterMs: Math.max(1, Math.min(r.ttlMs, lockMs)) };
  }

  async begin(username: string): Promise<AttemptCheck> {
    const k = RedisLoginAttemptLimiter.keyFor(username);
    return this.#decide(await this.#call(() => this.#redis.attemptBegin(k, LOGIN_MAX_ATTEMPTS, LOGIN_LOCK_MS, LOGIN_WINDOW_MS)));
  }

  async failed(username: string): Promise<AttemptCheck> {
    const k = RedisLoginAttemptLimiter.keyFor(username);
    return this.#decide(await this.#call(() => this.#redis.attemptFailed(k, LOGIN_MAX_ATTEMPTS, LOGIN_LOCK_MS)));
  }

  async succeeded(username: string): Promise<void> {
    const k = RedisLoginAttemptLimiter.keyFor(username);
    await this.#call(() => this.#redis.del(k));
  }

  async beginIp(ip: string): Promise<AttemptCheck> {
    const k = RedisLoginAttemptLimiter.ipKeyFor(ip);
    return this.#decide(await this.#call(() => this.#redis.attemptBegin(k, LOGIN_IP_MAX_ATTEMPTS, LOGIN_IP_LOCK_MS, LOGIN_IP_WINDOW_MS)), LOGIN_IP_LOCK_MS);
  }

  async failedIp(ip: string): Promise<AttemptCheck> {
    const k = RedisLoginAttemptLimiter.ipKeyFor(ip);
    return this.#decide(await this.#call(() => this.#redis.attemptFailed(k, LOGIN_IP_MAX_ATTEMPTS, LOGIN_IP_LOCK_MS)), LOGIN_IP_LOCK_MS);
  }

  async refundIp(ip: string): Promise<void> {
    const k = RedisLoginAttemptLimiter.ipKeyFor(ip);
    this.#decide(await this.#call(() => this.#redis.attemptRefund(k, LOGIN_IP_MAX_ATTEMPTS)), LOGIN_IP_LOCK_MS);
  }
}
