// The money routes of the operator dashboard (P5-H). Plain Request -> Response handlers; src/http/paymentRoutes.ts mounts them.
//   POST /payouts/:payoutId/paid  { clientRequestId, pin }   payment.record (main admin, fresh check, PIN)
//   POST /refunds/:refundId/paid  { clientRequestId, pin }   payment.record (main admin, fresh check, PIN)
//   POST /rounds/:roundId/close   { pin }                    round.close (main admin, fresh check, PIN)
//   GET  /rounds/:roundId/payments                           payment.record (main admin, fresh check, no PIN)
//   GET  /money                                              payment.record (main admin, fresh check, no PIN): the Money tab
// Order (OPERATOR_DASHBOARD.md "Planned routes"): requireAccess, then the body (only the named fields), then validation, then the PIN,
// then PaymentService. So a malformed request never costs a PIN attempt. A first recording answers 201, a repeat 200 with the
// original record. Responses are copied field by field: ids, round and cartela numbers, santim amounts, statuses and times, never a
// player, a seller, the payer's account id or the clientRequestId (D9).
import { jsonResponse } from '../auth/guard.ts';
import { confirmPin, requireAccess, type AccessDeps } from '../http/access.ts';
import { errorResponse } from '../http/errors.ts';
import { idParam, readJsonObject } from '../http/request.ts';
import type { Settlement } from '../domain/settlement.ts';
import type { MoneyKind, PaymentRecord, SettledRoundTotals } from '../db/paymentRepository.ts';
import { validatePaymentId, validateRequestId, type CloseResult, type MoneyOverview, type PaymentService, type RoundPayments } from '../services/paymentService.ts';
import { roundResponseDto } from './rounds.ts';

export interface PaymentRouteDeps extends AccessDeps {
  readonly payments: PaymentService;
}

type Handler = (request: Request, params?: Record<string, string | undefined>) => Promise<Response>;

export const paymentDto = (r: PaymentRecord) => ({
  kind: r.kind,
  id: r.id,
  roundId: r.roundId,
  roundNumber: r.roundNumber,
  cartelaNumber: r.cartelaNumber,
  amountSantim: r.amountSantim,
  status: r.status,
  cause: r.cause,
  createdAt: r.createdAt,
  paidAt: r.paidAt,
});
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
const roundTotalsDto = (t: SettledRoundTotals) => ({
  roundId: t.roundId,
  roundNumber: t.roundNumber,
  state: t.state,
  poolSantim: t.poolSantim,
  operatorFinalSantim: t.operatorFinalSantim,
  winnersPoolSantim: t.winnersPoolSantim,
  winnerCount: t.winnerCount,
  perWinnerSantim: t.perWinnerSantim,
});
const totalsDto = (t: MoneyOverview['payouts']) => ({ pendingCount: t.pendingCount, pendingSantim: t.pendingSantim, paidCount: t.paidCount, paidSantim: t.paidSantim });

export const closeDto = (c: CloseResult) => ({ replay: c.replay, round: roundResponseDto(c.round), settlement: settlementDto(c.settlement), payouts: c.payouts.map(paymentDto) });
export const roundPaymentsDto = (p: RoundPayments) => ({
  round: roundResponseDto(p.round),
  settlement: p.settlement === null ? null : settlementDto(p.settlement),
  payouts: p.payouts.map(paymentDto),
  refunds: p.refunds.map(paymentDto),
  outstandingSantim: p.outstandingSantim,
});
export const moneyDto = (m: MoneyOverview) => ({
  settlements: { rounds: m.settlements.rounds, poolSantim: m.settlements.poolSantim, operatorFinalSantim: m.settlements.operatorFinalSantim, winnersPoolSantim: m.settlements.winnersPoolSantim },
  payouts: totalsDto(m.payouts),
  refunds: totalsDto(m.refunds),
  outstandingSantim: m.outstandingSantim,
  payoutRecords: m.payoutRecords.map(paymentDto),
  refundRecords: m.refundRecords.map(paymentDto),
  rounds: m.rounds.map(roundTotalsDto),
});

export function createPaymentHandlers(deps: PaymentRouteDeps) {
  const pay = (kind: MoneyKind): Handler => async (request, params = {}) => {
    try {
      const access = await requireAccess(deps, request, 'payment.record');
      if (!access.ok) return access.response;
      const id = idParam(params[`${kind}Id`], `${kind}Id`);
      const body = await readJsonObject(request, ['clientRequestId', 'pin']);
      validatePaymentId(kind, id);
      validateRequestId(body['clientRequestId']);
      const refused = await confirmPin(deps, access, body['pin']);
      if (refused !== null) return refused;
      const actorId = access.identity.userId;
      const r = kind === 'payout'
        ? await deps.payments.payPayout({ actorId, payoutId: id, clientRequestId: body['clientRequestId'] })
        : await deps.payments.payRefund({ actorId, refundId: id, clientRequestId: body['clientRequestId'] });
      return jsonResponse(r.replay ? 200 : 201, { replay: r.replay, record: paymentDto(r.record) });
    } catch (err) {
      return errorResponse(err, deps.logger);
    }
  };
  return {
    payPayout: pay('payout'),
    payRefund: pay('refund'),
    close: (async (request, params = {}) => {
      try {
        const access = await requireAccess(deps, request, 'round.close');
        if (!access.ok) return access.response;
        const roundId = idParam(params['roundId'], 'roundId');
        const body = await readJsonObject(request, ['pin']);
        const refused = await confirmPin(deps, access, body['pin']);
        if (refused !== null) return refused;
        const c = await deps.payments.close({ actorId: access.identity.userId, roundId });
        return jsonResponse(c.replay ? 200 : 201, closeDto(c));
      } catch (err) {
        return errorResponse(err, deps.logger);
      }
    }) satisfies Handler,
    roundPayments: (async (request, params = {}) => {
      try {
        const access = await requireAccess(deps, request, 'payment.record', { read: true });
        if (!access.ok) return access.response;
        return jsonResponse(200, roundPaymentsDto(await deps.payments.roundPayments(idParam(params['roundId'], 'roundId'))));
      } catch (err) {
        return errorResponse(err, deps.logger);
      }
    }) satisfies Handler,
    money: (async (request) => {
      try {
        const access = await requireAccess(deps, request, 'payment.record', { read: true });
        if (!access.ok) return access.response;
        return jsonResponse(200, moneyDto(await deps.payments.overview()));
      } catch (err) {
        return errorResponse(err, deps.logger);
      }
    }) satisfies Handler,
  };
}
