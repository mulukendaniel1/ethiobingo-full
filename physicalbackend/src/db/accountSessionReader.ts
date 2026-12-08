// Physical account session lookups (B3b), the only SQL of src/auth/localSession.ts: what the authenticator reads on every request
// (LOCAL_SESSION_SQL, by token hash, never cached) and the write fence UnitOfWork runs inside each transaction of a Physical session
// (LOCAL_FENCE_SQL). The decisions on what they return are in src/auth/localSession.ts.
import type { SqlQueryable } from './pgTypes.ts';

// The conditions under which a Physical session may act, shared by authentication and the write fence.
const ON_ALLOWLIST = `EXISTS (SELECT 1 FROM physical_operators o
   WHERE o.user_id = s.user_id AND o.removed_at IS NULL AND o.added_at <= s.created_at)`;
const SUSPENDED = `EXISTS (SELECT 1 FROM physical_operator_subscriptions u WHERE u.user_id = s.user_id AND u.suspended_at IS NOT NULL)`;

export const LOCAL_SESSION_SQL = `SELECT s.session_id, s.user_id, s.ended_at IS NOT NULL AS ended, s.end_reason, (now() >= s.expires_at) AS expired,
  a.must_change_password, ${ON_ALLOWLIST} AS on_allowlist, ${SUSPENDED} AS suspended
  FROM physical_account_sessions s JOIN physical_operator_accounts a ON a.user_id = s.user_id
 WHERE s.token_sha256 = $1::text`;

// Inside a write transaction of a Physical session: exactly one row while the session may still act, none otherwise.
export const LOCAL_FENCE_SQL = `SELECT 1 AS usable FROM physical_account_sessions s
 WHERE s.token_sha256 = $1::text AND s.ended_at IS NULL AND now() < s.expires_at AND ${ON_ALLOWLIST} AND NOT ${SUSPENDED}`;

const FINGERPRINT_RE = /^[0-9a-f]{64}$/;

// The session lookup gave no certain answer. Carries nothing from the row or the driver.
export class SessionStoreError extends Error {
  constructor() {
    super('session lookup failed');
    this.name = 'SessionStoreError';
  }
}

// Whether the Physical session with this token hash may write now. Throws SessionStoreError on anything but a clean answer.
export async function localSessionUsable(tx: SqlQueryable, tokenSha256: string): Promise<boolean> {
  if (!FINGERPRINT_RE.test(tokenSha256)) throw new SessionStoreError();
  const res = await tx.query(LOCAL_FENCE_SQL, [tokenSha256]);
  if (!Array.isArray(res.rows) || res.rows.length > 1) throw new SessionStoreError();
  return res.rows.length === 1 && Number((res.rows[0] as Record<string, unknown>)['usable']) === 1;
}

// B3b logout only (src/routes/logout.ts): the session of this token is still open, whatever its expiry or account state. A
// suspended, disabled or expired operator can always end their own session; nothing else uses this check.
export const LOGOUT_FENCE_SQL = `SELECT 1 AS usable FROM physical_account_sessions s WHERE s.token_sha256 = $1::text AND s.ended_at IS NULL`;

export async function localSessionOpen(tx: SqlQueryable, tokenSha256: string): Promise<boolean> {
  if (!FINGERPRINT_RE.test(tokenSha256)) throw new SessionStoreError();
  const res = await tx.query(LOGOUT_FENCE_SQL, [tokenSha256]);
  if (!Array.isArray(res.rows) || res.rows.length > 1) throw new SessionStoreError();
  return res.rows.length === 1 && Number((res.rows[0] as Record<string, unknown>)['usable']) === 1;
}

// The rows for one token hash (0 or 1 expected; the caller decides). Errors propagate: the caller answers 503.
export async function lookupLocalSession(db: SqlQueryable, tokenSha256: string): Promise<unknown> {
  return (await db.query(LOCAL_SESSION_SQL, [tokenSha256])).rows;
}
