// Mounts the cartela and sale routes (src/routes/cartelas.ts) as an Elysia plugin: src/server.ts composes it next to the other plugins.
// parse: 'none' leaves the body unread, so src/http/request.ts is the only body parser and its size and field limits always apply.
// B3: every non-GET route runs its handler inside withSession, so its writes are fenced on the caller's token (src/http/logoutRoutes.ts).
import { Elysia } from 'elysia';
import { createCartelaHandlers, type CartelaRouteDeps } from '../routes/cartelas.ts';
import { withSession } from './logoutRoutes.ts';

export function cartelaRoutes(deps: CartelaRouteDeps) {
  const h = createCartelaHandlers(deps);
  const none = { parse: 'none' } as const;
  return new Elysia({ name: 'physical-cartelas' })
    .get('/cartelas', ({ request }) => h.list(request))
    .get('/cartelas/:cartela', ({ request, params }) => h.get(request, params))
    .post('/cartelas', ({ request }) => withSession(request, () => h.register(request)), none)
    .get('/rounds/:roundId/sales', ({ request, params }) => h.sales(request, params))
    .post('/rounds/:roundId/sales', ({ request, params }) => withSession(request, () => h.sell(request, params)), none);
}
