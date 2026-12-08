// Physical account sessions (B3b): the authenticator for tokens Physical Bingo issues itself at POST /auth/login, and the combined
// authenticator every route uses.
//
// Token: "pbs_" + 43 base64url characters (32 random bytes from the CSPRNG). Only its SHA-256 (src/auth/bearer.ts tokenFingerprint) is
// stored, as physical_account_sessions.token_sha256; the token itself is returned once, to the caller of login or of a password
// change, and is never stored, logged or audited.
//
// Every request with such a token is checked against PostgreSQL, with no cache (LOCAL_SESSION_SQL, one statement):
//   no session with that hash                          -> 401 unknown_session
//   the session has ended                              -> 401: replaced -> duplicate_session (the dashboard's popup), else revoked
//   12 hours have passed (the database's clock)        -> 401 expired
//   the account has no active allowlist entry that began
//   at or before the session (removed, or added again) -> 401 account_disabled: re-enabling never revives a session
//   the subscription is suspended                      -> 401 account_suspended
//   no certain answer (database error, odd result)     -> 503 session_store: never accepted on doubt
//   otherwise                                          -> the identity: the account id, isMainAdmin false (always), the session id and
//                                                         must_change_password
// The identity never comes from the request: a Physical token can only ever be an operator. The main admin keeps signing in through
// Online Bingo; an Online identity whose id looks like a Physical account id (pa_...) is refused, so the two can never be mixed.
// The same rules guard every write: UnitOfWork runs LOCAL_FENCE_SQL inside each transaction of a Physical session
// (src/db/unitOfWork.ts), so a session ended while a request was on its way writes nothing. Both statements live in
// src/db/accountSessionReader.ts: this file holds no SQL.
import { randomBytes } from 'node:crypto';
import type { SqlQueryable } from '../db/pgTypes.ts';
import { lookupLocalSession } from '../db/accountSessionReader.ts';
import { ACCOUNT_ID_PREFIX, isSessionEndReason } from '../domain/account.ts';
import { log } from '../lib/log.ts';
import type { AdminAuthenticator, AuthLogger } from './authenticator.ts';
import { SESSION_TOKEN_PREFIX, parseAnyBearerHeader, tokenFingerprint } from './bearer.ts';
import type { AuthResult } from './types.ts';

export const SESSION_TOKEN_BYTES = 32;
export const SESSION_TOKEN_RE = /^pbs_[A-Za-z0-9_-]{43}$/;

export function newSessionToken(): string {
  return `${SESSION_TOKEN_PREFIX}${randomBytes(SESSION_TOKEN_BYTES).toString('base64url')}`;
}

// The decision for one looked-up row (undefined: no session with that hash). Pure, so every branch is unit tested.
export function decideLocalSession(row: Record<string, unknown> | undefined): AuthResult {
  if (row === undefined) return { ok: false, kind: 'unauthenticated', reason: 'unknown_session' };
  const bools = ['ended', 'expired', 'must_change_password', 'on_allowlist', 'suspended'].map((k) => row[k]);
  if (bools.some((b) => typeof b !== 'boolean')) return { ok: false, kind: 'unavailable', reason: 'session_store' };
  const [ended, expired, mustChange, onAllowlist, suspended] = bools as boolean[];
  const userId = row['user_id'];
  const sessionId = row['session_id'];
  if (typeof userId !== 'string' || !userId.startsWith(ACCOUNT_ID_PREFIX) || typeof sessionId !== 'string') {
    return { ok: false, kind: 'unavailable', reason: 'session_store' };
  }
  if (ended) {
    const reason = row['end_reason'];
    if (!isSessionEndReason(reason)) return { ok: false, kind: 'unavailable', reason: 'session_store' };
    return { ok: false, kind: 'unauthenticated', reason: reason === 'replaced' ? 'duplicate_session' : reason === 'expired' ? 'expired' : 'revoked' };
  }
  if (expired) return { ok: false, kind: 'unauthenticated', reason: 'expired' };
  if (!onAllowlist) return { ok: false, kind: 'unauthenticated', reason: 'account_disabled' };
  if (suspended) return { ok: false, kind: 'unauthenticated', reason: 'account_suspended' };
  return { ok: true, identity: { userId, isMainAdmin: false, physical: { sessionId, mustChangePassword: mustChange === true } }, source: 'upstream' };
}

export interface LocalAuthenticatorOptions {
  readonly db: SqlQueryable; // the main pool: read on every request, never cached
  readonly logger?: AuthLogger;
}

// Authenticates Physical session tokens only. Any other header is "malformed" here; the combined authenticator never sends one.
export function createLocalAuthenticator(options: LocalAuthenticatorOptions): AdminAuthenticator {
  const logger = options.logger ?? log;
  return {
    async authenticate(request) {
      const parsed = parseAnyBearerHeader(request.headers.get('authorization'));
      if (!parsed.ok) return { ok: false, kind: 'unauthenticated', reason: parsed.reason };
      if (parsed.kind !== 'physical') return { ok: false, kind: 'unauthenticated', reason: 'malformed_token' };
      let rows: unknown;
      try {
        rows = await lookupLocalSession(options.db, tokenFingerprint(parsed.token));
      } catch {
        logger.warn('auth: session lookup failed', { reason: 'session_store' }); // nothing from the driver: it may echo values
        return { ok: false, kind: 'unavailable', reason: 'session_store' };
      }
      if (!Array.isArray(rows) || rows.length > 1) return { ok: false, kind: 'unavailable', reason: 'session_store' };
      return decideLocalSession(rows[0] as Record<string, unknown> | undefined);
    },
  };
}

// The authenticator every route gets: a Physical session token goes to `local`, anything else to `online` (Online Bingo's admin API,
// unchanged). An Online identity with a Physical account id is refused. forget() concerns Online tokens only.
export function combineAuthenticators(online: AdminAuthenticator, local: AdminAuthenticator): AdminAuthenticator {
  return {
    async authenticate(request, opts) {
      const parsed = parseAnyBearerHeader(request.headers.get('authorization'));
      if (parsed.ok && parsed.kind === 'physical') return local.authenticate(request, opts);
      const result = await online.authenticate(request, opts);
      if (result.ok && (result.identity.userId.startsWith(ACCOUNT_ID_PREFIX) || result.identity.physical !== undefined)) {
        return { ok: false, kind: 'unauthenticated', reason: 'forbidden' };
      }
      return result;
    },
    ...(online.forget ? { forget: (fp: string) => online.forget!(fp) } : {}),
  };
}
