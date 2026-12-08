// The TV display stream (Stage 4K-b). A plain Request -> Response handler with no framework dependency;
// src/http/tvRoutes.ts mounts it in Elysia.
// The TV is an extended screen of the operator's laptop: a second window of the same browser, under the same operator session.
// So there is no TV credential. Access is the operator stream's (streamAccess, src/routes/events.ts): a fresh admin API check and
// 'dashboard.view', at connect and again at least every 20 s; a session lost ends the TV stream within 25 s.
// The stream is read only and carries public game state only: every event, the snapshot and every replayed event included, goes
// through projectForTv (src/realtime/events.ts), so the TV never receives sale counts or the draw source, and nothing that is
// not on the TV list (ball order, salt, commitment, players, prices, cancel reasons, operator identity) exists in any event.
// This module never reads the URL or a header itself (test/auth.static.test.ts): src/http/tvRoutes.ts gives it the resume point.
import { jsonResponse } from '../auth/guard.ts';
import { errorResponse } from '../http/errors.ts';
import { projectForTv, SSE_HEADERS } from '../realtime/events.ts';
import { streamAccess, type EventRouteDeps, type ResumePointReader } from './events.ts';

export function createTvHandlers(deps: EventRouteDeps, readResumePoint: ResumePointReader) {
  return {
    // GET /tv/events
    stream: async (request: Request): Promise<Response> => {
      try {
        const refused = await streamAccess(deps, request);
        if (refused !== null) return refused;
        const lastEventId = readResumePoint(request);
        const authorize = async () => (await streamAccess(deps, request)) === null;
        const opened = await deps.hub.connect({ lastEventId, authorize, audience: 'tv', project: projectForTv });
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
