// The ended-round record and integrity routes of the operator dashboard (P5-J, owner decision D4). Plain Request -> Response handlers;
// src/http/historyRoutes.ts mounts them. Both are reads.
//   GET /rounds/:roundId/reveal   draw.history.view (as GET /rounds/:id/draws): the ball order and salt of an ended server-drawn round,
//                                 with the commitment check and the drawn balls compared with the order. 409 round_not_ended while
//                                 the round is live; 409 no_ball_order for a manual-keyed round or one cancelled before its start.
//   GET /integrity                audit.view (main admin, fresh check, no PIN): the audit chain and every round's history checked
//                                 now, and what boot found and recovered at this start.
// Responses are copied field by field: round fields, ball numbers, the salt and the commitment (public once the round ended), counts,
// check results and round ids. Never a player, a seller, an actor or an audit hash.
import { jsonResponse } from '../auth/guard.ts';
import { requireAccess, type AccessDeps } from '../http/access.ts';
import { errorResponse } from '../http/errors.ts';
import { idParam } from '../http/request.ts';
import type { HistoryService, Integrity, Reveal } from '../services/historyService.ts';
import { roundResponseDto } from './rounds.ts';

export interface HistoryRouteDeps extends AccessDeps {
  readonly history: HistoryService;
}

type Handler = (request: Request, params?: Record<string, string | undefined>) => Promise<Response>;

export const revealDto = (r: Reveal) => ({
  round: roundResponseDto(r.round),
  commitment: r.commitment,
  order: [...r.order],
  salt: r.salt,
  commitmentValid: r.commitmentValid,
  drawn: [...r.drawn],
  drawnMatchOrder: r.drawnMatchOrder,
});

export const integrityDto = (i: Integrity) => ({
  checkedAt: i.checkedAt,
  audit: i.audit.ok ? { ok: true, records: i.audit.records, lastSeq: i.audit.lastSeq } : { ok: false, seq: i.audit.seq, reason: i.audit.reason },
  rounds: { checked: i.rounds.checked, damaged: i.rounds.damaged === null ? null : { roundId: i.rounds.damaged.roundId, code: i.rounds.damaged.code, at: i.rounds.damaged.at } },
  boot: i.boot === null ? null : { auditRecords: i.boot.auditRecords, lastSeq: i.boot.lastSeq, roundsValidated: i.boot.roundsValidated, recovered: [...i.boot.recovered] },
});

export function createHistoryHandlers(deps: HistoryRouteDeps) {
  return {
    reveal: (async (request, params = {}) => {
      try {
        const access = await requireAccess(deps, request, 'draw.history.view');
        if (!access.ok) return access.response;
        return jsonResponse(200, revealDto(await deps.history.reveal(idParam(params['roundId'], 'roundId'))));
      } catch (err) {
        return errorResponse(err, deps.logger);
      }
    }) satisfies Handler,
    integrity: (async (request) => {
      try {
        const access = await requireAccess(deps, request, 'audit.view', { read: true });
        if (!access.ok) return access.response;
        return jsonResponse(200, integrityDto(await deps.history.integrity()));
      } catch (err) {
        return errorResponse(err, deps.logger);
      }
    }) satisfies Handler,
  };
}
