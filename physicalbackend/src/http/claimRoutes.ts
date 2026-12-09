// Mounts the claim routes (src/routes/claims.ts: the W1d check, the W1e board) as an Elysia plugin: src/server.ts composes it next
// to the other plugins. parse: 'none' leaves the body unread, so src/http/request.ts is the only body parser and its size and field
// limits always apply. The check is non-GET, so its handler runs inside withSession and its write is fenced on the caller's token
// (src/http/logoutRoutes.ts); the board is a read.
import { Elysia } from 'elysia';
import { createClaimHandlers, type ClaimRouteDeps } from '../routes/claims.ts';
import { withSession } from './logoutRoutes.ts';

export function claimRoutes(deps: ClaimRouteDeps) {
  const h = createClaimHandlers(deps);
  return new Elysia({ name: 'physical-claims' })
    .get('/rounds/:roundId/claims', ({ request, params }) => h.board(request, params))
    .get('/rounds/:roundId/win-check', ({ request, params }) => h.winCheck(request, params)) // WIN CHECK: a read
    .post('/rounds/:roundId/claims', ({ request, params }) => withSession(request, () => h.check(request, params)), { parse: 'none' });
}
