// Mounts the dashboard overview route (src/routes/dashboard.ts) as an Elysia plugin: src/server.ts composes it next to the other plugins.
// parse: 'none' leaves any body unread. The today-only check (D3) lives here, in src/http/ like the other request parsing
// (src/http/request.ts), because route modules never read the URL or headers (test/auth.static.test.ts). The handler runs it after
// authentication.
import { Elysia } from 'elysia';
import { RequestInputError } from './request.ts';
import { createDashboardHandlers, type DashboardRouteDeps } from '../routes/dashboard.ts';

// Today only (D3): any query parameter or body is refused, so a client cannot believe it asked for another day.
export function assertEmptyDashboardRequest(request: Request): void {
  if (new URL(request.url).search !== '') throw new RequestInputError(400, 'invalid_parameter', 'the overview takes no parameters: it is always today');
  const length = request.headers.get('content-length');
  if (request.body !== null || request.headers.has('transfer-encoding') || (length !== null && length !== '0')) {
    throw new RequestInputError(400, 'invalid_body', 'the overview takes no body');
  }
}

export function dashboardRoutes(deps: DashboardRouteDeps) {
  const h = createDashboardHandlers(deps, assertEmptyDashboardRequest);
  return new Elysia({ name: 'physical-dashboard' }).get('/dashboard', ({ request }) => h.overview(request), { parse: 'none' });
}
