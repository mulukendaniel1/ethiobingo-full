// Mounts the ended-round record and integrity routes (src/routes/history.ts, P5-J) as an Elysia plugin: src/server.ts composes it
// next to the other plugins. Both routes are reads.
import { Elysia } from 'elysia';
import { createHistoryHandlers, type HistoryRouteDeps } from '../routes/history.ts';

export function historyRoutes(deps: HistoryRouteDeps) {
  const h = createHistoryHandlers(deps);
  return new Elysia({ name: 'physical-history' })
    .get('/rounds/:roundId/reveal', ({ request, params }) => h.reveal(request, params))
    .get('/integrity', ({ request }) => h.integrity(request));
}
