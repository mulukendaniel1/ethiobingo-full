// Mounts the winning pattern routes (src/routes/patterns.ts, P5-C) as an Elysia plugin: createApp(cfg, deps).use(patternRoutes(...)).
// parse: 'none' leaves the body unread, so src/http/request.ts is the only body parser and its size and field limits always apply.
// Every non-GET route runs its handler inside withSession, so its writes are fenced on the caller's token (src/http/logoutRoutes.ts).
import { Elysia } from 'elysia';
import { createPatternHandlers, type PatternRouteDeps } from '../routes/patterns.ts';
import { withSession } from './logoutRoutes.ts';

export function patternRoutes(deps: PatternRouteDeps) {
  const h = createPatternHandlers(deps);
  const none = { parse: 'none' } as const;
  return new Elysia({ name: 'physical-patterns' })
    .get('/patterns', ({ request }) => h.list(request))
    .get('/rounds/:roundId/patterns', ({ request, params }) => h.get(request, params))
    .post('/rounds/:roundId/patterns', ({ request, params }) => withSession(request, () => h.set(request, params)), none);
}
