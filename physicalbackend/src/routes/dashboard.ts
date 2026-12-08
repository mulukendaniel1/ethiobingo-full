// The dashboard overview route (Stage 4J). A plain Request -> Response handler with no framework dependency;
// src/http/dashboardRoutes.ts mounts it in Elysia.
// requireAccess first ('dashboard.view': operators and main admins, no fresh check, no PIN), then the request must carry nothing
// (no query, no body: today only, D3), then one read-only overview, then an explicit response object. Any throw becomes a response in
// src/http/errors.ts. This module never reads the URL or a header itself (test/auth.static.test.ts): the today-only check is given
// to it by src/http/dashboardRoutes.ts and runs after authentication, so a caller without a session always gets 401 first.
// The round and the last draw reuse the Stage 4H DTOs, so the order commitment is the only order data returned. Players appear only
// as counts.
import { jsonResponse } from '../auth/guard.ts';
import { requireAccess, type AccessDeps } from '../http/access.ts';
import { errorResponse } from '../http/errors.ts';
import type { DashboardOverview, DashboardService } from '../services/dashboardService.ts';
import { drawDto, roundDto } from './rounds.ts';

export interface DashboardRouteDeps extends AccessDeps {
  readonly dashboard: DashboardService;
}

// Throws a RequestInputError (400) when the request carries a query parameter or a body. Required, so the D3 rule cannot be skipped.
export type EmptyRequestCheck = (request: Request) => void;

export function overviewDto(o: DashboardOverview) {
  const live = o.liveRound;
  return {
    generatedAt: o.generatedAt,
    day: { date: o.day.date, timeZone: o.day.timeZone, from: o.day.from, to: o.day.to },
    cartelas: { registered: o.cartelas.registered, max: o.cartelas.max },
    liveRound: live === null ? null : {
      round: roundDto(live.round),
      drawCount: live.drawCount,
      remaining: live.remaining,
      lastDraw: live.lastDraw === null ? null : drawDto(live.lastDraw),
      saleCount: live.saleCount,
      playerCount: live.playerCount,
      poolSantim: live.poolSantim,
    },
    today: {
      roundsCreated: o.today.roundsCreated,
      roundsStarted: o.today.roundsStarted,
      roundsCancelled: o.today.roundsCancelled,
      saleCount: o.today.saleCount,
      salesSantim: o.today.salesSantim,
      cancelledSaleCount: o.today.cancelledSaleCount,
      cancelledSalesSantim: o.today.cancelledSalesSantim,
    },
  };
}

export function createDashboardHandlers(deps: DashboardRouteDeps, assertEmptyRequest: EmptyRequestCheck) {
  return {
    // GET /dashboard
    overview: async (request: Request): Promise<Response> => {
      try {
        const access = await requireAccess(deps, request, 'dashboard.view');
        if (!access.ok) return access.response;
        assertEmptyRequest(request);
        return jsonResponse(200, overviewDto(await deps.dashboard.overview()));
      } catch (err) {
        return errorResponse(err, deps.logger);
      }
    },
  };
}
