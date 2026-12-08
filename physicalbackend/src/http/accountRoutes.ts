// Mounts the Physical account routes (src/routes/accounts.ts) as an Elysia plugin (B3b). parse: 'none' leaves the body to
// src/http/request.ts. POST /auth/password runs inside withSession: its transaction is fenced on the caller's own token. POST
// /auth/login has no token yet, so it runs without a session context, on the login unit of work. Its client address: the socket
// address (Bun: server.requestIP) and X-Forwarded-For, which src/routes/accounts.ts believes only from a trusted proxy.
import { Elysia } from 'elysia';
import { createAccountHandlers, type AccountRouteDeps } from '../routes/accounts.ts';
import { withSession } from './logoutRoutes.ts';

export function accountRoutes(deps: AccountRouteDeps) {
  const h = createAccountHandlers(deps);
  const none = { parse: 'none' } as const;
  return new Elysia({ name: 'physical-accounts' })
    .post('/auth/login', ({ request, server }) => h.login(request, {
      socket: deps.socketAddressForTests ? deps.socketAddressForTests(request) : server?.requestIP(request)?.address ?? null,
      forwardedFor: request.headers.get('x-forwarded-for'),
    }), none)
    .get('/auth/session', ({ request }) => h.session(request))
    .post('/auth/password', ({ request }) => withSession(request, () => h.changePassword(request)), none);
}
