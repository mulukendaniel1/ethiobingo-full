// Mounts the operator live event stream (src/routes/events.ts) as an Elysia plugin, and the wake-up that tells the hub a write has
// committed. The request parsing lives here, in src/http/ like the rest (src/http/request.ts), because route modules never read
// the URL or headers (test/auth.static.test.ts).
import { Elysia } from 'elysia';
import { RequestInputError } from './request.ts';
import { parseLastEventId } from '../realtime/events.ts';
import type { EventHub } from '../realtime/hub.ts';
import { createEventHandlers, type EventRouteDeps } from '../routes/events.ts';

// The stream takes no query and no body. The resume point is the standard Last-Event-ID header; a malformed one counts as none.
export function readEventResumePoint(request: Request): number | null {
  if (new URL(request.url).search !== '') throw new RequestInputError(400, 'invalid_parameter', 'the event stream takes no parameters');
  const length = request.headers.get('content-length');
  if (request.body !== null || request.headers.has('transfer-encoding') || (length !== null && length !== '0')) {
    throw new RequestInputError(400, 'invalid_body', 'the event stream takes no body');
  }
  return parseLastEventId(request.headers.get('last-event-id'));
}

export function eventRoutes(deps: EventRouteDeps) {
  const h = createEventHandlers(deps, readEventResumePoint);
  return new Elysia({ name: 'physical-events' }).get('/events', ({ request }) => h.stream(request), { parse: 'none' });
}

const WRITE_METHODS = new Set(['POST', 'PATCH', 'PUT', 'DELETE']);

// After a successful write response (the transaction has committed by then) the hub tails at once, instead of at its next poll.
// Mounted BEFORE the route plugins: an Elysia hook applies to the routes registered after it. A missed wake costs at most one poll.
export function wakeOnWrites(hub: EventHub) {
  return new Elysia({ name: 'physical-events-wake' }).onAfterHandle({ as: 'global' }, ({ request, response }) => {
    if (!WRITE_METHODS.has(request.method)) return;
    if (response instanceof Response && response.status >= 200 && response.status < 300) hub.wake();
  });
}
