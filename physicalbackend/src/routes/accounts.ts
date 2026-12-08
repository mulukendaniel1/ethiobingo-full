// Physical account routes (B3b). Plain Request -> Response handlers; src/http/accountRoutes.ts mounts them.
//   POST /auth/login     { username, password }                              no authentication. 200 { token, session, account }
//                        401 invalid_credentials (wrong password and unknown username alike), 429 login_locked, 403 account_disabled
//                        or subscription_suspended (right password), 503 when the attempt limiter or the database cannot answer
//   GET  /auth/session                                                      the caller's own Physical account and session; allowed
//                        while the password must still be changed. An Online Bingo session gets 403 not_physical_account.
//   POST /auth/password  { currentPassword, newPassword, confirmPassword }   the caller's own password; allowed while it must be changed.
//                        200 { token, session, account }: the new token replaces the old one, which is refused from then on.
// POST /logout (src/routes/logout.ts) ends a Physical session as well as an Online one.
// The client address for the per-address sign-in limit (src/lib/clientAddress.ts): the socket address and the X-Forwarded-For value
// that src/http/accountRoutes.ts passes in; the header counts only when the socket address is one of deps.trustedProxies
// (PHYSICAL_TRUSTED_PROXIES). Unknown: 503.
// Bodies are read by src/http/request.ts: only the fields named here, so nothing the client sends (role, isMainAdmin, userId...) can
// say who it is. The token is in the login and password-change answers only; no answer holds a password or a hash.
import type { AdminAuthenticator } from '../auth/authenticator.ts';
import { guardRequest, jsonResponse } from '../auth/guard.ts';
import type { StoredAccount, StoredSession } from '../db/accountRepository.ts';
import { errorResponse, type ErrorLogger } from '../http/errors.ts';
import { readJsonObject } from '../http/request.ts';
import { clientAddress } from '../lib/clientAddress.ts';
import type { AccountSessionService, IssuedSession } from '../services/accountSessionService.ts';

export interface AccountRouteDeps {
  readonly auth: AdminAuthenticator; // the combined authenticator (src/auth/localSession.ts)
  readonly accounts: AccountSessionService;
  readonly logger?: ErrorLogger;
  readonly trustedProxies?: readonly string[]; // exact addresses (src/config.ts); absent: the socket address only
  // Tests only (app.handle has no socket): the socket address to use. Production reads server.requestIP (src/http/accountRoutes.ts).
  readonly socketAddressForTests?: (request: Request) => string | null;
}

export const accountDto = (a: StoredAccount) => ({
  userId: a.userId, username: a.username, fullName: a.fullName, location: a.location, mustChangePassword: a.mustChangePassword, version: a.version,
});
export const sessionDto = (s: StoredSession) => ({ sessionId: s.sessionId, createdAt: s.createdAt, expiresAt: s.expiresAt });
const issuedDto = (i: IssuedSession) => ({ token: i.token, session: sessionDto(i.session), account: accountDto(i.account) });

export function createAccountHandlers(deps: AccountRouteDeps) {
  const allowWhileChangeRequired = { allowPasswordChangeRequired: true } as const;
  return {
    async login(request: Request, peer: { readonly socket: string | null; readonly forwardedFor: string | null }): Promise<Response> {
      try {
        const body = await readJsonObject(request, ['username', 'password']);
        const ip = clientAddress(peer.socket, peer.forwardedFor, deps.trustedProxies ?? []);
        return jsonResponse(200, issuedDto(await deps.accounts.login({ username: body['username'], password: body['password'] }, { ip })));
      } catch (err) {
        return errorResponse(err, deps.logger);
      }
    },
    async session(request: Request): Promise<Response> {
      const guarded = await guardRequest(deps.auth, request, allowWhileChangeRequired);
      if (!guarded.ok) return guarded.response;
      try {
        const { account, session } = await deps.accounts.me(guarded.identity);
        return jsonResponse(200, { account: accountDto(account), session: sessionDto(session) });
      } catch (err) {
        return errorResponse(err, deps.logger);
      }
    },
    async changePassword(request: Request): Promise<Response> {
      const guarded = await guardRequest(deps.auth, request, allowWhileChangeRequired);
      if (!guarded.ok) return guarded.response;
      try {
        const body = await readJsonObject(request, ['currentPassword', 'newPassword', 'confirmPassword']);
        const issued = await deps.accounts.changePassword(guarded.identity, {
          currentPassword: body['currentPassword'], newPassword: body['newPassword'], confirmPassword: body['confirmPassword'],
        });
        return jsonResponse(200, issuedDto(issued));
      } catch (err) {
        return errorResponse(err, deps.logger);
      }
    },
  };
}
