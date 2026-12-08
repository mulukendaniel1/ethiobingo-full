// Mounts the TV display stream (src/routes/tv.ts) as an Elysia plugin. GET only: the TV display reads, it never writes.
// The request parsing is the operator stream's (no query, no body, the Last-Event-ID header), in src/http/ because route modules
// never read the URL or headers (test/auth.static.test.ts).
import { Elysia } from 'elysia';
import { readEventResumePoint } from './eventRoutes.ts';
import type { EventRouteDeps } from '../routes/events.ts';
import { createTvHandlers } from '../routes/tv.ts';

export function tvRoutes(deps: EventRouteDeps) {
  const h = createTvHandlers(deps, readEventResumePoint);
  return new Elysia({ name: 'physical-tv' }).get('/tv/events', ({ request }) => h.stream(request), { parse: 'none' });
}
