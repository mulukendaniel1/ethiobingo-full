// The HTTP side of the session lifecycle (B3): withSession, which every non-GET route of src/http/ wraps its handler call in, and
// the POST /logout route (src/routes/logout.ts), mounted as an Elysia plugin by src/server.ts.
//
// withSession(request, fn) runs fn inside the session context (src/lib/sessionContext.ts) of the token in this request's
// Authorization header: the same header, parser and fingerprint the authenticator uses, so the transaction fences exactly the token
// that was authenticated. Only the Authorization header is read; the token itself is not kept, only its fingerprint.
// No or a malformed header: fn runs without a context. Its handler's authentication answers 401 before any write, and the HTTP
// unit of work would refuse a write without a context anyway (SessionContextMissingError): it fails closed, never unfenced.
// GET routes are never wrapped, nor are hooks such as wakeOnWrites: they run after the handler returned, outside the context.
// B3b: a Physical session token (pbs_...) gets a context marked local, so the HTTP unit of work also checks the account session.
import { Elysia } from 'elysia';
import { parseAnyBearerHeader, tokenFingerprint } from '../auth/bearer.ts';
import * as sessionContext from '../lib/sessionContext.ts';
import { createLogoutHandler, type LogoutDeps } from '../routes/logout.ts';

export function withSession<T>(request: Request, fn: () => T, opts: { readonly logout?: boolean } = {}): T {
  const parsed = parseAnyBearerHeader(request.headers.get('authorization'));
  if (!parsed.ok) return fn();
  return sessionContext.run(tokenFingerprint(parsed.token), fn, { local: parsed.kind === 'physical', logoutOnly: opts.logout === true });
}

export function logoutRoutes(deps: LogoutDeps) {
  const logout = createLogoutHandler(deps);
  return new Elysia({ name: 'physical-logout' }).post('/logout', ({ request }) => withSession(request, () => logout(request), { logout: true }), { parse: 'none' });
}
