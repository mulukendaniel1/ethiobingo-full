// Admin authentication by introspection: the token is validated by the existing admin API,
// which also checks the operator's current session against the production user record.
// Validating the JWT locally would miss revoked sessions, so it is deliberately not done.
// The token's own claims are read locally for two restrictive purposes only (see jwtClaims.ts).
//
// Policy summary (fail closed: only "ok" grants access)
//   no/malformed header, not a JWT we accept, token already expired   -> 401, no admin API call
//   token revoked by POST /logout (B3, physical_session_revocations)   -> 401 revoked, no cache read, no admin API call
//   revocation lookup without a certain answer (B3)                    -> 503 revocation_store, never "not revoked"
//   admin API 401 "Duplicate session detected"                         -> 401 duplicate_session (confirmed)
//   admin API 403 "Forbidden"                                          -> 401 forbidden (confirmed)
//   admin API 401 "Invalid token" on an UNEXPIRED token                -> 503 (it also means a database failure)
//   any other 401/403, timeout, network error, 3xx, 5xx, bad body      -> 503
//   success                                                            -> cached up to 30 s, never past token expiry
//
// B3 step 3, the revocation lookup: after the local checks (header, decode, exp) and BEFORE the cache read, the in-flight merge and
// the fresh path, on every request. So a cached or merged "yes" is never served for a revoked token, and a revocation committed while
// the database was down is honoured on the first request after it recovers. Its result is never cached anywhere.
import { log } from '../lib/log.ts';
import type { RedisBackend } from '../lib/redis.ts';
import { validateWithAdminApi } from './adminClient.ts';
import { parseBearerHeader, tokenFingerprint } from './bearer.ts';
import { AuthCache, DEFAULT_REDIS_TIMEOUT_MS, MAX_CACHE_TTL_MS } from './cache.ts';
import { inspectToken } from './jwtClaims.ts';
import type { AdminIdentity, AuthResult, UnavailableReason } from './types.ts';

export interface AuthLogger {
  warn(message: string, fields?: Record<string, unknown>): void;
}

// B3: the revocation lookup (src/db/revocationRepository.ts RevocationRepository). Only `false` means not revoked; a rejection, or
// any answer that is not a boolean, is "unavailable".
export interface RevocationReader {
  isRevoked(fingerprint: string): Promise<boolean>;
}

export interface AdminAuthenticatorOptions {
  readonly adminApiUrl: string; // base, for example https://host/api/admin
  readonly redis: RedisBackend; // must be the prefixed PhysicalRedis wrapper in production
  readonly timeoutMs?: number; // admin API call timeout, default 3000
  readonly cacheTtlMs?: number; // default 30000, 0 disables, maximum 30000
  readonly negativeCacheTtlMs?: number; // default 5000, 0 disables, maximum 10000
  readonly redisTimeoutMs?: number; // per Redis command, default 250
  readonly maxConcurrentUpstream?: number; // default 20, protects the admin API from floods
  readonly fetchImpl?: typeof fetch;
  readonly logger?: AuthLogger;
  readonly now?: () => number;
  // B3: given in production by server.ts (composeApp). Without it the lookup is not made (the Phase 3 behaviour).
  readonly revocations?: RevocationReader;
}

export interface AuthenticateOptions {
  // true skips every cache read, so sensitive actions always get a live answer.
  readonly fresh?: boolean;
}

export interface AdminAuthenticator {
  authenticate(request: Request, opts?: AuthenticateOptions): Promise<AuthResult>;
  // B3, after a committed logout: end the token's cache window through the existing rejection mechanism (the in-process race
  // guard, the cached success removed, the tombstone). Best effort: the revocation lookup already refuses the token everywhere.
  forget?(fingerprint: string): Promise<void>;
}

const LOG_INTERVAL_MS = 10_000;
const MIN_POSITIVE_TTL_MS = 1000; // entries with less life left are not worth caching
const MAX_TRACKED_REJECTIONS = 1000;

function unavailable(reason: UnavailableReason): AuthResult {
  return { ok: false, kind: 'unavailable', reason };
}

export function createAdminAuthenticator(options: AdminAuthenticatorOptions): AdminAuthenticator {
  const timeoutMs = options.timeoutMs ?? 3000;
  const cacheTtlMs = options.cacheTtlMs ?? MAX_CACHE_TTL_MS;
  const negativeTtlMs = options.negativeCacheTtlMs ?? 5000;
  const redisTimeoutMs = options.redisTimeoutMs ?? DEFAULT_REDIS_TIMEOUT_MS;
  const maxConcurrent = options.maxConcurrentUpstream ?? 20;
  if (!Number.isInteger(timeoutMs) || timeoutMs < 50 || timeoutMs > 30_000) throw new RangeError('timeoutMs must be an integer between 50 and 30000');
  if (!Number.isInteger(maxConcurrent) || maxConcurrent < 1 || maxConcurrent > 1000) throw new RangeError('maxConcurrentUpstream must be an integer between 1 and 1000');
  if (!/^https?:\/\/[^\s?#@]+$/.test(options.adminApiUrl)) throw new TypeError('adminApiUrl must be an http(s) URL without credentials, query or fragment');

  const meUrl = `${options.adminApiUrl.replace(/\/+$/, '')}/me`;
  const fetchImpl = options.fetchImpl ?? fetch;
  // The tombstone must outlast the slowest admin API check, so a late success can still see a rejection.
  const tombstoneTtlMs = Math.max(negativeTtlMs, timeoutMs + 2000);
  const cache = new AuthCache(options.redis, { positiveTtlMs: cacheTtlMs, negativeTtlMs, tombstoneTtlMs, redisTimeoutMs });
  const logger: AuthLogger = options.logger ?? log;
  const now = options.now ?? Date.now;

  const inflight = new Map<string, Promise<AuthResult>>();
  const lastLogged = new Map<string, number>();
  let upstreamActive = 0;

  // In-process race guard. Every request takes a sequence number when it starts. A confirmed rejection takes
  // a later one. A success may only be cached if no rejection for the same token was recorded after it started.
  let seq = 0;
  const rejections = new Map<string, number>();
  function noteRejection(fingerprint: string): void {
    rejections.delete(fingerprint);
    rejections.set(fingerprint, ++seq);
    while (rejections.size > MAX_TRACKED_REJECTIONS) {
      const oldest = rejections.keys().next();
      if (oldest.done) break;
      rejections.delete(oldest.value);
    }
  }
  const rejectedSince = (fingerprint: string, startSeq: number): boolean => (rejections.get(fingerprint) ?? 0) > startSeq;

  // Log lines carry only a fixed reason code. Never credentials, fingerprints, user ids or response data.
  function logLimited(code: string, message: string, fields: Record<string, unknown> = {}): void {
    const t = now();
    const last = lastLogged.get(code);
    if (last !== undefined && t - last < LOG_INTERVAL_MS) return;
    lastLogged.set(code, t);
    logger.warn(message, fields);
  }

  async function cacheSuccess(fingerprint: string, identity: AdminIdentity, expiresAtMs: number | null, startSeq: number, skipRedis: boolean): Promise<void> {
    if (!cache.positiveEnabled || skipRedis) return;
    if (expiresAtMs === null) return; // lifetime unknown, so it cannot be capped: never cached
    const ttl = Math.min(cache.positiveTtlMs, expiresAtMs - now());
    if (ttl < MIN_POSITIVE_TTL_MS) return;
    if (rejectedSince(fingerprint, startSeq)) return;
    const written = await cache.writePositive(fingerprint, identity, ttl);
    if (!written) {
      logLimited('cache_write', 'auth: cache write failed');
      return;
    }
    // A rejection stored by ANY process after our admin API call began wins: remove our entry again.
    const tombstone = await cache.hasTombstone(fingerprint);
    if (tombstone !== 'no' || rejectedSince(fingerprint, startSeq)) {
      await cache.removePositive(fingerprint);
      if (tombstone === 'error') logLimited('cache_read', 'auth: cache read failed');
    }
  }

  async function lookup(token: string, fingerprint: string, expiresAtMs: number | null, startSeq: number, skipRedis: boolean): Promise<AuthResult> {
    if (upstreamActive >= maxConcurrent) {
      logLimited('overloaded', 'auth: too many concurrent admin API checks');
      return unavailable('overloaded');
    }
    upstreamActive++;
    try {
      const outcome = await validateWithAdminApi(token, { meUrl, timeoutMs, fetchImpl });
      switch (outcome.kind) {
        case 'valid':
          await cacheSuccess(fingerprint, outcome.identity, expiresAtMs, startSeq, skipRedis);
          return { ok: true, identity: outcome.identity, source: 'upstream' };
        case 'rejected':
          noteRejection(fingerprint); // synchronous, before any Redis call
          if (!skipRedis) {
            const stored = await cache.recordRejection(fingerprint, outcome.cause);
            if (!stored) logLimited('cache_write', 'auth: cache write failed');
          }
          return { ok: false, kind: 'unauthenticated', reason: outcome.cause };
        case 'invalid_token':
          // Proven expired only if the token's own exp has passed. Otherwise "Invalid token" may be a database failure.
          if (expiresAtMs !== null && expiresAtMs <= now()) return { ok: false, kind: 'unauthenticated', reason: 'expired' };
          logLimited('unavailable_ambiguous_rejection', 'auth: admin API check failed', { reason: 'ambiguous_rejection', status: 401 });
          return unavailable('ambiguous_rejection');
        default:
          logLimited(`unavailable_${outcome.reason}`, 'auth: admin API check failed', {
            reason: outcome.reason,
            ...(outcome.status === undefined ? {} : { status: outcome.status }),
          });
          return unavailable(outcome.reason);
      }
    } catch {
      logLimited('unexpected', 'auth: unexpected error during admin API check');
      return unavailable('network');
    } finally {
      upstreamActive--;
    }
  }

  // B3 step 3. null: not revoked, carry on. Otherwise the result to return. Nothing is cached, whatever the answer.
  async function revocationCheck(reader: RevocationReader, fingerprint: string): Promise<AuthResult | null> {
    let revoked: unknown;
    try {
      revoked = await reader.isRevoked(fingerprint);
    } catch {
      revoked = undefined;
    }
    if (revoked === false) return null;
    if (revoked === true) return { ok: false, kind: 'unauthenticated', reason: 'revoked' };
    logLimited('unavailable_revocation_store', 'auth: revocation lookup failed', { reason: 'revocation_store' });
    return unavailable('revocation_store');
  }

  async function authenticateToken(token: string, fingerprint: string, expiresAtMs: number | null, fresh: boolean): Promise<AuthResult> {
    const startSeq = ++seq;

    if (fresh) return lookup(token, fingerprint, expiresAtMs, startSeq, false); // never merged, never served from cache

    const cached = await cache.read(fingerprint);
    if (cached.negative.status === 'hit') return { ok: false, kind: 'unauthenticated', reason: cached.negative.cause }; // a rejection wins
    if (cached.positive.status === 'hit') return { ok: true, identity: cached.positive.identity, source: 'cache' };
    const redisFailing = cached.positive.status === 'error' || cached.negative.status === 'error';
    if (redisFailing) logLimited('cache_read', 'auth: cache read failed');

    const existing = inflight.get(fingerprint);
    if (existing) return existing; // identical concurrent requests share one admin API call
    const pending = lookup(token, fingerprint, expiresAtMs, startSeq, redisFailing);
    inflight.set(fingerprint, pending);
    const cleanup = () => {
      inflight.delete(fingerprint);
    };
    pending.then(cleanup, cleanup);
    return pending;
  }

  return {
    async forget(fingerprint) {
      noteRejection(fingerprint); // synchronous: a lookup already in flight can no longer cache its success
      // The existing mechanism. Its negative entry says "forbidden": the token is refused either way, and with the revocation
      // lookup configured the revoked row answers first, so that entry is never what a request sees.
      const stored = await cache.recordRejection(fingerprint, 'forbidden');
      if (!stored) logLimited('cache_write', 'auth: cache write failed');
    },
    async authenticate(request, opts = {}) {
      const parsed = parseBearerHeader(request.headers.get('authorization'));
      if (!parsed.ok) return { ok: false, kind: 'unauthenticated', reason: parsed.reason };
      const inspected = inspectToken(parsed.token);
      if (!inspected.ok) return { ok: false, kind: 'unauthenticated', reason: 'malformed_token' };
      // An expired token is refused before ANY cache or network use, so it can never be served from cache.
      if (inspected.expiresAtMs !== null && inspected.expiresAtMs <= now()) return { ok: false, kind: 'unauthenticated', reason: 'expired' };
      const fingerprint = tokenFingerprint(parsed.token);
      // B3 step 3: before the cache, the merge and the fresh path, on every request.
      if (options.revocations !== undefined) {
        const refused = await revocationCheck(options.revocations, fingerprint);
        if (refused !== null) return refused;
      }
      return authenticateToken(parsed.token, fingerprint, inspected.expiresAtMs, opts.fresh === true);
    },
  };
}
