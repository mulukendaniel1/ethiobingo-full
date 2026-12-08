// POST /logout (B3): ends the caller's own session on the server. Plain Request -> Response handler; src/http/logoutRoutes.ts mounts
// it inside withSession, so its transaction runs on the HTTP unit of work with the session context of this request's token.
//
//   authenticate (normal mode, exactly as every route: header, local decode and exp, revocation lookup, cache or admin API)
//     unauthenticated / revoked   -> 204: already signed out on the server. The ONLY place that maps revoked to anything but 401.
//     any other failure           -> the guard's own response (failureResponse): 401 or 503, unchanged
//     ok                          -> one transaction, exclusive session fence (UnitOfWork.runExclusive, correction C1):
//                                      revoke(): re-check, INSERT, bounded prune, session.revoked audit record (audit lock last)
//                                      already revoked (the fence or the re-check) -> rolled back, nothing written -> 204
//                                      any other failure -> rolled back, nothing written -> errorResponse (503 or 500)
//                                    then the cached identity is dropped (auth.forget), best effort -> 204
// No requireAccess: no allowlist role, no permission, no PIN (correction C3). A removed operator can still end their own session.
// The handler can only remove access: it writes nothing but the revocation of the token it was sent and its audit record, and it
// returns no body. The user id stored is the authenticated identity's, never a claim read from the token.
// B3b: a Physical session token (pbs_...) is ended in physical_account_sessions instead (AccountSessionService.logoutToken: reason
// logout, account.logout by the session's own account), on the same exclusive fence. Holding the token is the proof: no
// authentication runs, so a suspended, disabled, expired or not-yet-changed-password session can always be ended. Every answer is 204
// (ended now, already ended, expired, unknown), except 503 when the database cannot answer. Nothing is ever granted.
import type { AdminAuthenticator } from '../auth/authenticator.ts';
import { parseBearerHeader, tokenFingerprint } from '../auth/bearer.ts';
import { failureResponse } from '../auth/guard.ts';
import { inspectToken } from '../auth/jwtClaims.ts';
import { parseAnyBearerHeader } from '../auth/bearer.ts';
import type { AuthResult } from '../auth/types.ts';
import { AlreadyRevokedError, revoke } from '../db/revocationRepository.ts';
import { SessionRevokedError, type UnitOfWork } from '../db/unitOfWork.ts';
import { errorResponse, type ErrorLogger } from '../http/errors.ts';
import { current as currentSession } from '../lib/sessionContext.ts';
import type { AccountSessionService } from '../services/accountSessionService.ts';

export interface LogoutDeps {
  readonly auth: AdminAuthenticator;
  readonly uow: UnitOfWork; // the HTTP unit of work (requireSession: true)
  readonly logger?: ErrorLogger;
  readonly accounts?: AccountSessionService; // B3b: Physical sessions; without it a Physical token is refused like a malformed one
}

// A request that reaches the handler without a context for its own token is a wiring error: refused before any write.
class LogoutContextError extends Error {
  constructor() {
    super('logout must run inside the session context of its own token');
    this.name = 'LogoutContextError';
  }
}

const signedOut = () => new Response(null, { status: 204 });

export function createLogoutHandler(deps: LogoutDeps): (request: Request) => Promise<Response> {
  return async (request) => {
    const any = parseAnyBearerHeader(request.headers.get('authorization'));
    if (any.ok && any.kind === 'physical') {
      try {
        const session = currentSession();
        if (deps.accounts === undefined || session?.logoutOnly !== true || session.fp !== tokenFingerprint(any.token)) throw new LogoutContextError();
        await deps.accounts.logoutToken(session.fp); // false: nothing open for this token; still signed out
        return signedOut();
      } catch (err) {
        return errorResponse(err, deps.logger);
      }
    }
    let result: AuthResult;
    try {
      result = await deps.auth.authenticate(request);
    } catch {
      result = { ok: false, kind: 'unavailable', reason: 'network' }; // as guardRequest does
    }
    if (!result.ok) {
      if (result.kind === 'unauthenticated' && result.reason === 'revoked') return signedOut();
      return failureResponse(result);
    }
    const userId = result.identity.userId;
    try {
      // Authentication passed, so the header holds a token that decoded locally and has not expired.
      const parsed = parseBearerHeader(request.headers.get('authorization'));
      const inspected = parsed.ok ? inspectToken(parsed.token) : null;
      const session = currentSession();
      if (!parsed.ok || inspected === null || !inspected.ok || session === undefined || session.fp !== tokenFingerprint(parsed.token)) {
        throw new LogoutContextError();
      }
      const expiresAt = inspected.expiresAtMs === null ? null : new Date(inspected.expiresAtMs);
      try {
        await deps.uow.runExclusive((tx) => revoke(tx, { fp: session.fp, userId, expiresAt }));
      } catch (err) {
        if (!(err instanceof AlreadyRevokedError) && !(err instanceof SessionRevokedError)) throw err;
      }
      await deps.auth.forget?.(session.fp).catch(() => undefined);
      return signedOut();
    } catch (err) {
      return errorResponse(err, deps.logger);
    }
  };
}
