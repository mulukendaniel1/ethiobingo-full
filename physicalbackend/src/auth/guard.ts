// HTTP glue with no framework dependency (plain Request and Response), so it is fully testable.
// Every response body is a constant written here. Text from the admin API is NEVER returned.
import type { AdminAuthenticator } from './authenticator.ts';
import type { AdminIdentity, AuthResult } from './types.ts';

export function jsonResponse(status: number, body: unknown, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'no-store',
      'X-Content-Type-Options': 'nosniff',
      ...headers,
    },
  });
}

// The adminportal reads these 401 messages (client.ts): a message containing "duplicate" opens its
// duplicate-session popup and one containing "expired" opens its expired-session popup. Any other 401
// logs the operator out of the whole portal, so 401 is reserved for real session failures. Authorization
// failures added in later phases (not on the allowlist, PIN locked) must be 403, never 401.
export function failureResponse(result: Extract<AuthResult, { ok: false }>): Response {
  if (result.kind === 'unauthenticated') {
    if (result.reason === 'duplicate_session') return jsonResponse(401, { error: 'Duplicate session detected' }, { 'WWW-Authenticate': 'Bearer' });
    if (result.reason === 'expired') return jsonResponse(401, { error: 'Session expired' }, { 'WWW-Authenticate': 'Bearer' });
    // B3b: a Physical account that lost access while its session is open. 403 by the rule above: nothing is allowed, and the
    // dashboard keeps its own expired/duplicate popups for 401. (Disabling ends the session too, which then answers 401.)
    if (result.reason === 'account_disabled') return jsonResponse(403, { error: 'This account is disabled', code: 'account_disabled' });
    if (result.reason === 'account_suspended') return jsonResponse(403, { error: 'This account is suspended', code: 'account_suspended' });
    return jsonResponse(401, { error: 'Not authenticated' }, { 'WWW-Authenticate': 'Bearer' });
  }
  return jsonResponse(503, { error: 'Authentication service unavailable' }, { 'Retry-After': '5' });
}

export interface GuardOptions {
  readonly fresh?: boolean; // sensitive actions: skip the cache
  readonly mainAdminOnly?: boolean; // implies fresh: main-admin actions never use a cached identity
  // B3b: only the account routes that a Physical session with a temporary password still needs (its own session info, the password
  // change) set this. Every other route refuses such a session with 403 password_change_required.
  readonly allowPasswordChangeRequired?: boolean;
}

export const CHANGE_REQUIRED_CODE = 'password_change_required';

export type GuardResult =
  | { readonly ok: true; readonly identity: AdminIdentity; readonly source: 'cache' | 'upstream' }
  | { readonly ok: false; readonly response: Response };

export async function guardRequest(auth: AdminAuthenticator, request: Request, opts: GuardOptions = {}): Promise<GuardResult> {
  const fresh = opts.fresh === true || opts.mainAdminOnly === true;
  let result: AuthResult;
  try {
    result = await auth.authenticate(request, { fresh });
  } catch {
    return { ok: false, response: failureResponse({ ok: false, kind: 'unavailable', reason: 'network' }) };
  }
  if (!result.ok) return { ok: false, response: failureResponse(result) };
  if (result.identity.physical?.mustChangePassword === true && opts.allowPasswordChangeRequired !== true) {
    return { ok: false, response: jsonResponse(403, { error: 'Change your password before doing anything else', code: CHANGE_REQUIRED_CODE }) };
  }
  if (opts.mainAdminOnly === true && !result.identity.isMainAdmin) {
    return { ok: false, response: jsonResponse(403, { error: 'Forbidden' }) };
  }
  return { ok: true, identity: result.identity, source: result.source };
}
