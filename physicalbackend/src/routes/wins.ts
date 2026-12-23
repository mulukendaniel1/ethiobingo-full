
// The win decision routes of the operator dashboard (W2, P5-G). Plain Request -> Response handlers; src/http/winRoutes.ts mounts them.
//   POST /rounds/:roundId/win/confirm { cartelas: number[], pin }   win.declare (main admin, fresh check, PIN)
//   POST /rounds/:roundId/win/reject  { reason, pin }               win.declare (main admin, fresh check, PIN)
//   GET  /rounds/:roundId/win                                       dashboard.view
// Order: requireAccess, body validation, PIN verification, then WinDecisionService.
// The confirmation request contains cartela numbers only. Trusted fingerprints are read from PostgreSQL by the service.
// Responses are copied field by field and never expose a player, a seller or a fingerprint (D9).

import { jsonResponse } from '../auth/guard.ts';
import { confirmPin, requireAccess, type AccessDeps } from '../http/access.ts';
import { errorResponse } from '../http/errors.ts';
import { idParam, readJsonObject } from '../http/request.ts';
import type { Settlement } from '../domain/settlement.ts';
import type { PayoutView, RefundView } from '../db/moneyRepository.ts';
import {
  parseCartelas,
  validateRejectReason,
  type WinDecision,
  type WinDecisionService,
  type WinDecisionView,
} from '../services/winDecisionService.ts';
import { roundResponseDto } from './rounds.ts';

export interface WinRouteDeps extends AccessDeps {
  readonly wins: WinDecisionService;
  // The automatic drawing scheduler's disarm (P5-E), when the server has one: a decided round is never drawn again.
  readonly disarm?: (roundId: string) => void;
}

type Handler = (request: Request, params?: Record<string, string | undefined>) => Promise<Response>;

const settlementDto = (s: Settlement) => ({
  poolSantim: s.poolSantim,
  operatorBp: s.operatorBp,
  operatorBaseSantim: s.operatorBaseSantim,
  winnersPoolSantim: s.winnersPoolSantim,
  winnerCount: s.winnerCount,
  perWinnerSantim: s.perWinnerSantim,
  leftoverSantim: s.leftoverSantim,
  operatorFinalSantim: s.operatorFinalSantim,
});

const payoutDto = (p: PayoutView) => ({
  id: p.id,
  cartelaNumber: p.cartelaNumber,
  amountSantim: p.amountSantim,
  status: p.status,
});

const refundDto = (r: RefundView) => ({
  id: r.id,
  cartelaNumber: r.cartelaNumber,
  amountSantim: r.amountSantim,
  cause: r.cause,
  status: r.status,
});

export function winDecisionDto(d: WinDecision) {
  if (d.decision === 'confirmed') {
    return {
      decision: d.decision,
      replay: d.replay,
      round: roundResponseDto(d.round),
      wins: d.wins.map((w) => ({
        cartelaNumber: w.cartelaNumber,
        patterns: [...w.patterns],
      })),
      settlement: settlementDto(d.settlement),
      payouts: d.payouts.map(payoutDto),
    };
  }

  return {
    decision: d.decision,
    replay: d.replay,
    round: roundResponseDto(d.round),
    reason: d.reason,
    refunds: d.refunds.map(refundDto),
  };
}

export function winViewDto(v: WinDecisionView) {
  return {
    round: {
      id: v.round.id,
      roundNumber: v.round.roundNumber,
      state: v.round.state,
    },
    decision: v.decision,
    wins: v.wins.map((w) => ({
      cartelaNumber: w.cartelaNumber,
      patterns: [...w.patterns],
    })),
    settlement: v.settlement === null ? null : settlementDto(v.settlement),
    payouts: v.payouts.map(payoutDto),
    refunds: v.refunds.map(refundDto),
    reason: v.reason,
  };
}

export function createWinHandlers(deps: WinRouteDeps) {
  const decide = (
    fields: readonly ['cartelas', 'pin'] | readonly ['reason', 'pin'],
    run: (
      actorId: string,
      roundId: string,
      body: Record<string, unknown>,
    ) => Promise<WinDecision>,
  ): Handler =>
    async (request, params = {}) => {
      try {
        const access = await requireAccess(deps, request, 'win.declare');
        if (!access.ok) return access.response;

        const roundId = idParam(params['roundId'], 'roundId');
        const body = await readJsonObject(request, [...fields]);

        if (fields[0] === 'cartelas') {
          parseCartelas(body['cartelas']);
        } else {
          validateRejectReason(body['reason']);
        }

        const refused = await confirmPin(deps, access, body['pin']);
        if (refused !== null) return refused;

        const d = await run(access.identity.userId, roundId, body);

        if (!d.replay) deps.disarm?.(roundId);

        return jsonResponse(d.replay ? 200 : 201, winDecisionDto(d));
      } catch (err) {
        return errorResponse(err, deps.logger);
      }
    };

  return {
    confirm: decide(
      ['cartelas', 'pin'],
      (actorId, roundId, body) =>
        deps.wins.confirm({
          actorId,
          roundId,
          cartelas: body['cartelas'],
        }),
    ),

    reject: decide(
      ['reason', 'pin'],
      (actorId, roundId, body) =>
        deps.wins.reject({
          actorId,
          roundId,
          reason: body['reason'],
        }),
    ),

    view: (async (request, params = {}) => {
      try {
        const access = await requireAccess(deps, request, 'dashboard.view');
        if (!access.ok) return access.response;

        return jsonResponse(
          200,
          winViewDto(
            await deps.wins.view(idParam(params['roundId'], 'roundId')),
          ),
        );
      } catch (err) {
        return errorResponse(err, deps.logger);
      }
    }) satisfies Handler,
  };
}
