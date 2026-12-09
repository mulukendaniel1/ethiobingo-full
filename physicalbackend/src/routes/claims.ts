// The claim routes of the operator dashboard (W1d check, W1e board). Plain Request -> Response handlers with no framework dependency;
// src/http/claimRoutes.ts mounts them in Elysia.
// requireAccess first (identity, role from the allowlist, permissions.ts 'claim.check': operators and main admins, no fresh check, no
// PIN), then the body (only cartela and clientRequestId: anything else, such as a result, patterns, a state or an actor, is refused as
// an unknown field), then ClaimService.check, then an explicit response object (claimDto). Any throw becomes a response in
// src/http/errors.ts.
// The board (W1e) is a read under the same permission: the round, its detected win (cartela numbers, codes, patterns and the
// completing ball, never a player or a seller: D9) and its newest checks with their status and duplicate count, copied field by field.
import { jsonResponse } from '../auth/guard.ts';
import { requireAccess, type AccessDeps } from '../http/access.ts';
import { errorResponse } from '../http/errors.ts';
import { idParam, readJsonObject } from '../http/request.ts';
import type { ClaimBoard, ClaimListItem, ClaimRecord, ClaimService, WinCheckResult } from '../services/claimService.ts';

export interface ClaimRouteDeps extends AccessDeps {
  readonly claims: ClaimService;
}

type Handler = (request: Request, params?: Record<string, string | undefined>) => Promise<Response>;

// A check as the dashboard sees it. Named fields only.
export function claimDto(c: ClaimRecord) {
  return {
    id: c.id,
    cartelaNumber: c.cartelaNumber,
    cartelaCode: c.cartelaCode,
    drawCount: c.drawCount,
    state: c.state,
    result: c.result,
    patterns: [...c.patterns],
    pendingConfirmation: c.pendingConfirmation,
    checkedBy: c.checkedBy,
    checkedAt: c.checkedAt,
  };
}

// W1e: one round's claim board as the dashboard sees it. Named fields only.
export function claimBoardDto(b: ClaimBoard) {
  return {
    round: { id: b.round.id, roundNumber: b.round.roundNumber, state: b.round.state, drawMode: b.round.drawMode, drawCount: b.round.drawCount },
    detection: b.detection === null ? null : {
      status: b.detection.status,
      drawSeq: b.detection.drawSeq,
      ball: b.detection.ball,
      detectedAt: b.detection.detectedAt,
      cartelas: b.detection.cartelas.map((c) => ({ cartelaNumber: c.cartelaNumber, cartelaCode: c.cartelaCode, patterns: [...c.patterns] })),
    },
    claims: b.claims.map((c: ClaimListItem) => ({ ...claimDto(c), status: c.status, duplicates: c.duplicates })),
    total: b.total,
  };
}

// WIN CHECK: the on-demand check as the dashboard sees it. Named fields only: never a player, a seller or a ball order.
export function winCheckDto(w: WinCheckResult) {
  return {
    round: { id: w.round.id, roundNumber: w.round.roundNumber, state: w.round.state, drawCount: w.round.drawCount },
    soldCount: w.soldCount,
    patterns: [...w.patterns],
    winners: w.winners.map((c) => ({ cartelaNumber: c.cartelaNumber, cartelaCode: c.cartelaCode, patterns: [...c.patterns] })),
    fault: w.fault === null ? null : { code: w.fault.code, cartelaNumber: w.fault.cartelaNumber },
    matchesDetection: w.matchesDetection,
  };
}

export function createClaimHandlers(deps: ClaimRouteDeps) {
  return {
    // GET /rounds/:roundId/win-check (WIN CHECK, owner approval 2026-12-09): a read under 'claim.check'. Writes nothing.
    winCheck: (async (request, params = {}) => {
      try {
        const access = await requireAccess(deps, request, 'claim.check');
        if (!access.ok) return access.response;
        const roundId = idParam(params['roundId'], 'roundId');
        return jsonResponse(200, winCheckDto(await deps.claims.winCheck(roundId)));
      } catch (err) {
        return errorResponse(err, deps.logger);
      }
    }) satisfies Handler,

    // GET /rounds/:roundId/claims (W1e): the claim board. 404 for a round that does not exist.
    board: (async (request, params = {}) => {
      try {
        const access = await requireAccess(deps, request, 'claim.check');
        if (!access.ok) return access.response;
        const roundId = idParam(params['roundId'], 'roundId');
        return jsonResponse(200, claimBoardDto(await deps.claims.board(roundId)));
      } catch (err) {
        return errorResponse(err, deps.logger);
      }
    }) satisfies Handler,

    // POST /rounds/:roundId/claims { cartela, clientRequestId }: 201 for a new check, 200 for a duplicate (the same cartela at the same
    // draw count: the original check) or a replay of the same request. The checker is the caller and cannot be sent.
    check: (async (request, params = {}) => {
      try {
        const access = await requireAccess(deps, request, 'claim.check');
        if (!access.ok) return access.response;
        const body = await readJsonObject(request, ['cartela', 'clientRequestId']);
        const roundId = idParam(params['roundId'], 'roundId');
        const r = await deps.claims.check({ actorId: access.identity.userId, roundId, cartela: body['cartela'], clientRequestId: body['clientRequestId'] });
        const status = r.replayed || r.duplicate ? 200 : 201;
        return jsonResponse(status, { replayed: r.replayed, duplicate: r.duplicate, claim: claimDto(r.claim) });
      } catch (err) {
        return errorResponse(err, deps.logger);
      }
    }) satisfies Handler,
  };
}
