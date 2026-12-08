// The ONLY identity data physicalbackend keeps about an operator: the user id and one flag.
// Email addresses, Telegram ids and anything else the admin API returns are dropped on receipt.
export interface AdminIdentity {
  readonly userId: string;
  readonly isMainAdmin: boolean;
  // B3b: present only for a Physical account session (src/auth/localSession.ts), whose isMainAdmin is always false. Read from
  // PostgreSQL on every request, never from the request.
  readonly physical?: PhysicalSessionInfo;
}

export interface PhysicalSessionInfo {
  readonly sessionId: string;
  readonly mustChangePassword: boolean;
}

// Every unauthenticated reason is a CONFIRMED rejection. Anything uncertain is "unavailable".
export type UnauthenticatedReason =
  | 'missing_header'
  | 'malformed_header'
  | 'malformed_token' // decoded locally: not a JWT we could ever accept
  | 'expired' // the token's own exp has passed
  | 'duplicate_session' // admin API 401 "Duplicate session detected"
  | 'forbidden' // admin API 403 "Forbidden"
  | 'revoked' // B3: the session was ended by POST /logout (physical_session_revocations); B3b: a Physical session that has ended
  | 'unknown_session' // B3b: a Physical session token that matches no session
  | 'account_disabled' // B3b: the Physical account is not on the operator allowlist (or was added back after the session began)
  | 'account_suspended'; // B3b: the Physical account's subscription is suspended

export type UnavailableReason =
  | 'timeout'
  | 'network'
  | 'upstream_5xx'
  | 'unexpected_status'
  | 'redirect'
  | 'malformed_response'
  | 'ambiguous_rejection' // a 401 or 403 we cannot classify with certainty, or 401 "Invalid token" on an unexpired token
  | 'overloaded'
  | 'revocation_store' // B3: the revocation lookup gave no certain answer (database error, timeout, malformed result)
  | 'session_store'; // B3b: the Physical session lookup gave no certain answer

// Fail closed: only { ok: true } grants access.
export type AuthResult =
  | { readonly ok: true; readonly identity: AdminIdentity; readonly source: 'cache' | 'upstream' }
  | { readonly ok: false; readonly kind: 'unauthenticated'; readonly reason: UnauthenticatedReason }
  | { readonly ok: false; readonly kind: 'unavailable'; readonly reason: UnavailableReason };
