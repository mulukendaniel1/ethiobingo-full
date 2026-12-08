// Mounts the main admin account routes (src/routes/accountAdmin.ts, B3c) as an Elysia plugin. parse: 'none' leaves the body to
// src/http/request.ts. Both POST routes write, so both run inside withSession: their transactions are fenced on the caller's token.
// The list (B3d) only reads, so it does not.
import { Elysia } from 'elysia';
import { createAccountAdminHandlers, type AccountAdminRouteDeps } from '../routes/accountAdmin.ts';
import { withSession } from './logoutRoutes.ts';

export function accountAdminRoutes(deps: AccountAdminRouteDeps) {
  const h = createAccountAdminHandlers(deps);
  const none = { parse: 'none' } as const;
  return new Elysia({ name: 'physical-account-admin' })
    .get('/operators/accounts', ({ request }) => h.list(request))
    .post('/operators/accounts', ({ request }) => withSession(request, () => h.create(request)), none)
    .post('/operators/:userId/password-reset', ({ request, params }) => withSession(request, () => h.resetPassword(request, params)), none);
}
