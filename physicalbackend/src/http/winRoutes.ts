// Mounts the win decision routes (src/routes/wins.ts, W2) as an Elysia plugin: src/server.ts composes it next to the other plugins.
// parse: 'none' leaves the body unread, so src/http/request.ts is the only body parser and its size and field limits always apply.
// The decisions are non-GET, so their handlers run inside withSession and their writes are fenced on the caller's token
// (src/http/logoutRoutes.ts); the view is a read.
import { Elysia } from 'elysia';
import { createWinHandlers, type WinRouteDeps } from '../routes/wins.ts';
import { withSession } from './logoutRoutes.ts';

export function winRoutes(deps: WinRouteDeps) {
  const h = createWinHandlers(deps);
  return new Elysia({ name: 'physical-wins' })
    .get('/rounds/:roundId/win', ({ request, params }) => h.view(request, params))
    .post('/rounds/:roundId/win/confirm', ({ request, params }) => withSession(request, () => h.confirm(request, params)), { parse: 'none' })
    .post('/rounds/:roundId/win/reject', ({ request, params }) => withSession(request, () => h.reject(request, params)), { parse: 'none' });
}
