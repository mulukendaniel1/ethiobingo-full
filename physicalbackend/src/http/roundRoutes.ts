// Mounts the round and draw routes (src/routes/rounds.ts) as an Elysia plugin: src/server.ts composes it next to the access routes.
// parse: 'none' leaves the body unread, so src/http/request.ts is the only body parser and its size and field limits always apply.
// B3: every non-GET route runs its handler inside withSession, so its writes are fenced on the caller's token (src/http/logoutRoutes.ts).
// P5-E: POST /rounds/:roundId/auto/heartbeat (no write; inside withSession like every non-GET route).
import { Elysia } from 'elysia';
import { createRoundHandlers, type RoundRouteDeps } from '../routes/rounds.ts';
import { withSession } from './logoutRoutes.ts';

export function roundRoutes(deps: RoundRouteDeps) {
  const h = createRoundHandlers(deps);
  const none = { parse: 'none' } as const;
  return new Elysia({ name: 'physical-rounds' })
    .get('/rounds', ({ request }) => h.list(request))
    .get('/rounds/live', ({ request }) => h.live(request))
    .get('/rounds/:roundId', ({ request, params }) => h.get(request, params))
    .post('/rounds', ({ request }) => withSession(request, () => h.create(request)), none)
    .post('/rounds/:roundId/start', ({ request, params }) => withSession(request, () => h.start(request, params)), none)
    .post('/rounds/:roundId/pause', ({ request, params }) => withSession(request, () => h.pause(request, params)), none)
    .post('/rounds/:roundId/resume', ({ request, params }) => withSession(request, () => h.resume(request, params)), none)
    .post('/rounds/:roundId/cancel', ({ request, params }) => withSession(request, () => h.cancel(request, params)), none)
    .get('/rounds/:roundId/draws', ({ request, params }) => h.draws(request, params))
    .post('/rounds/:roundId/draws', ({ request, params }) => withSession(request, () => h.drawNext(request, params)), none)
    .post('/rounds/:roundId/draws/keyed', ({ request, params }) => withSession(request, () => h.drawKeyed(request, params)), none)
    .post('/rounds/:roundId/auto/heartbeat', ({ request, params }) => withSession(request, () => h.heartbeat(request, params)), none); // P5-E
}
