// The operator live event stream (Stage 4K-a). A plain Request -> Response handler with no framework dependency;
// src/http/eventRoutes.ts mounts it in Elysia.
// Stream access first (below: 'dashboard.view', operators and main admins, no PIN), then the request must carry nothing but the
// resume point, then one stream from the shared EventHub (src/realtime/hub.ts). This module never reads the URL or a header itself
// (test/auth.static.test.ts): src/http/eventRoutes.ts gives it the Last-Event-ID, read after authentication, so a caller without a
// session always gets 401 first.
// Stream access never trusts the identity cache: a stream outlives any cache entry, so at connect and at every recheck (at least
// every 20 s, the hub's reauthMs, each answered within 5 s or the stream ends) the session is confirmed by the admin API. A session
// that expired, was replaced or revoked, or an operator taken off the allowlist, ends the stream within 25 s, and the reconnect gets
// the normal 401 / 403. Ordinary requests keep the cached authentication of src/auth/authenticator.ts unchanged.
// The stream carries counts and public game state only (src/realtime/auditEvents.ts): no ball order, salt, commitment, player,
// price, cancel reason or operator identity.
import { guardRequest, jsonResponse } from '../auth/guard.ts';
import { requireAccess, type AccessDeps } from '../http/access.ts';
import { errorResponse } from '../http/errors.ts';
import { SSE_HEADERS } from '../realtime/events.ts';
import type { EventHub } from '../realtime/hub.ts';

export interface EventRouteDeps extends AccessDeps {
  readonly hub: EventHub;
}

// Reads the resume point (null: none or malformed). Throws a RequestInputError (400) when the request carries a query or a body.
export type ResumePointReader = (request: Request) => number | null;

// null = the caller may read the stream; a Response = refused. First a live admin API answer (fresh: the cache is skipped, and a
// confirmed rejection also clears the cached success for every later request), then the unchanged role and permission check.
export async function streamAccess(deps: AccessDeps, request: Request): Promise<Response | null> {
  const live = await guardRequest(deps.auth, request, { fresh: true });
  if (!live.ok) return live.response;
  const access = await requireAccess(deps, request, 'dashboard.view');
  return access.ok ? null : access.response;
}

export function createEventHandlers(deps: EventRouteDeps, readResumePoint: ResumePointReader) {
  return {
    // GET /events
    stream: async (request: Request): Promise<Response> => {
      try {
        const refused = await streamAccess(deps, request);
        if (refused !== null) return refused;
        const lastEventId = readResumePoint(request);
        const authorize = async () => (await streamAccess(deps, request)) === null;
        const opened = await deps.hub.connect({ lastEventId, authorize });
        if (!opened.ok) {
          return opened.reason === 'stream_limit'
            ? jsonResponse(503, { error: 'Too many live streams: try again', code: 'stream_limit' }, { 'Retry-After': '5' })
            : jsonResponse(503, { error: 'The server is stopping', code: 'stopping' }, { 'Retry-After': '5' });
        }
        return new Response(opened.stream, { status: 200, headers: SSE_HEADERS });
      } catch (err) {
        return errorResponse(err, deps.logger);
      }
    },
  };
}
