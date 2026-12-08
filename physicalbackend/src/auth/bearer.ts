// Token extraction. The token is read from the Authorization header ONLY.
// Nothing in src/auth reads the URL, the query string or cookies (a test enforces this).
import { createHash } from 'node:crypto';

const MAX_HEADER_LENGTH = 4200;
// The admin API issues JWTs, so anything else is rejected here without a network call.
// Exactly one space after the scheme, and a comma-joined pair of headers cannot match.
const HEADER_RE = /^Bearer ([A-Za-z0-9_-]{1,2048}\.[A-Za-z0-9_-]{1,2048}\.[A-Za-z0-9_-]{1,2048})$/i;

export type BearerParse =
  | { readonly ok: true; readonly token: string }
  | { readonly ok: false; readonly reason: 'missing_header' | 'malformed_header' };

export function parseBearerHeader(value: string | null | undefined): BearerParse {
  if (value === null || value === undefined || value.trim() === '') return { ok: false, reason: 'missing_header' };
  if (value.length > MAX_HEADER_LENGTH) return { ok: false, reason: 'malformed_header' };
  const m = HEADER_RE.exec(value);
  if (!m || m[1] === undefined) return { ok: false, reason: 'malformed_header' };
  return { ok: true, token: m[1] };
}

// 64 hex characters. Used for the cache key, so the raw token is never stored anywhere.
export function tokenFingerprint(token: string): string {
  return createHash('sha256').update(token, 'utf8').digest('hex');
}

// B3b: a Physical session token (src/auth/localSession.ts): "pbs_" and 43 base64url characters (32 random bytes). Its fingerprint is
// the token_sha256 stored in physical_account_sessions. It can never match HEADER_RE (no dots), so the JWT path never sees one.
export const SESSION_TOKEN_PREFIX = 'pbs_';
const SESSION_HEADER_RE = /^Bearer (pbs_[A-Za-z0-9_-]{43})$/i;

export type AnyBearerParse =
  | { readonly ok: true; readonly token: string; readonly kind: 'jwt' | 'physical' }
  | { readonly ok: false; readonly reason: 'missing_header' | 'malformed_header' };

// Either kind of token, told apart by its shape. Used where both are accepted: the combined authenticator and withSession.
export function parseAnyBearerHeader(value: string | null | undefined): AnyBearerParse {
  if (typeof value === 'string' && value.length <= MAX_HEADER_LENGTH) {
    const m = SESSION_HEADER_RE.exec(value);
    if (m && m[1] !== undefined) return { ok: true, token: m[1], kind: 'physical' };
  }
  const jwt = parseBearerHeader(value);
  return jwt.ok ? { ok: true, token: jwt.token, kind: 'jwt' } : jwt;
}
