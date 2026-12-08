// Operator subscription routes (the Subscriptions tab of the main admin). Plain Request -> Response handlers;
// src/http/subscriptionRoutes.ts mounts them in Elysia. Every route is subscription.manage: main admin only, the fresh online check
// every time; reading needs no PIN, every change needs it.
//   GET   /subscriptions                                   the plans, the gate (read only), every operator's subscription, the
//                                                          latest payments, and the database time they were measured at
//   GET   /subscriptions/history?limit=                    the audit records of the subscription tables, newest first
//   PATCH /subscriptions/plans/:planCode                   { priceSantim, active, expectedVersion, pin }
//   PATCH /subscriptions/gate                              { enabled, expectedVersion, pin }: B2, subscription.gate.change, an action
//                                                          of its own (main admin only, fresh, the PIN); never subscription.manage
//   POST  /subscriptions/payments/:paymentId/approve       { reason, expectedVersion, pin }: approval and extension, one transaction
//   POST  /subscriptions/payments/:paymentId/reject        { reason, expectedVersion, pin }
//   POST  /subscriptions/operators/:userId/suspend         { reason, expectedVersion, pin }
//   POST  /subscriptions/operators/:userId/reinstate       { reason, expectedVersion, pin }
// The operator's side is subscription.pay: operators only (a main admin is refused), the fresh online check, no PIN. The operator
// is always the authenticated caller: no route takes an operator id, and a body field this request does not accept (a userId) is
// refused with 400 unknown_field.
//   GET   /subscriptions/mine                              the caller's subscription, the plans offered and the caller's last 20
//                                                          payments, and the database time they were measured at
//   POST  /subscriptions/payments                          { plan, provider, transactionId?, priceSantim }: a payment request for
//                                                          the caller's own account (201); it expires the caller's own overdue one
// Order in every handler: access (authentication, role, permissions.ts, freshness) -> body -> ids and values -> PIN -> work.
// Input is checked before the PIN, so a malformed request never spends a PIN attempt. No response holds a PIN or a hash of one.
// There is no route that records a receipt: that is the Telebirr receipts (P3).
import { jsonResponse } from '../auth/guard.ts';
import type { Action } from '../domain/permissions.ts';
import type { MySubscription, OperatorSubscriptionView, SubscriptionOverview } from '../services/subscriptionService.ts';
import { gateInputOf, idOf, paymentRequestOf, planInputOf, reasonOf, versionOf, type SubscriptionService } from '../services/subscriptionService.ts';
import type { StoredAuditRecord, StoredGate, StoredPayment, StoredPlan, StoredSubscription } from '../db/subscriptionRepository.ts';
import { confirmPin, requireAccess, type AccessDeps, type AccessOptions, type AccessResult } from '../http/access.ts';
import { errorResponse } from '../http/errors.ts';
import { idParam, limitParam, readJsonObject } from '../http/request.ts';

export interface SubscriptionRouteDeps extends AccessDeps {
  readonly subscriptions: SubscriptionService;
}

type Caller = Extract<AccessResult, { ok: true }>;
type Handler = (request: Request, params?: Record<string, string | undefined>) => Promise<Response>;

export const planDto = (p: StoredPlan) => ({ code: p.code, days: p.days, priceSantim: p.priceSantim, active: p.active, version: p.version, updatedBy: p.updatedBy, updatedAt: p.updatedAt });
export const gateDto = (g: StoredGate) => ({ enabled: g.enabled, version: g.version, updatedBy: g.updatedBy, updatedAt: g.updatedAt });
export const subscriptionDto = (s: StoredSubscription) => ({
  userId: s.userId, endsAt: s.endsAt, suspendedAt: s.suspendedAt, suspendedBy: s.suspendedBy, suspendReason: s.suspendReason, version: s.version, updatedBy: s.updatedBy, updatedAt: s.updatedAt,
});
export const operatorDto = (o: OperatorSubscriptionView) => ({
  userId: o.userId, onAllowlist: o.onAllowlist, status: o.status, subscription: o.subscription === null ? null : subscriptionDto(o.subscription), lastPlanCode: o.lastPlanCode, lastPaidAt: o.lastPaidAt,
});
export const paymentDto = (p: StoredPayment) => ({
  id: p.id, userId: p.userId, planCode: p.planCode, days: p.days, priceSantim: p.priceSantim, provider: p.provider, transactionId: p.transactionId,
  receiptId: p.receiptId, status: p.status, flagCodes: [...p.flagCodes], review: p.review, decisionReason: p.decisionReason, createdBy: p.createdBy,
  createdAt: p.createdAt, expiresAt: p.expiresAt, decidedBy: p.decidedBy, decidedAt: p.decidedAt, version: p.version, overdue: p.overdue,
});
export const historyDto = (r: StoredAuditRecord) => ({ seq: r.seq, at: r.at, actorId: r.actorId, action: r.action, payload: r.payload });
export const overviewDto = (o: SubscriptionOverview) => ({
  now: o.now, gate: gateDto(o.gate), plans: o.plans.map(planDto), operators: o.operators.map(operatorDto), payments: o.payments.map(paymentDto),
});

// The operator's view of their own payments: what the operator needs, not who else touched them. The decision reason is shown (a
// rejection says why); the deciding admin's id, the review kind, flags and receipt are not.
export const myPaymentDto = (p: StoredPayment) => ({
  id: p.id, planCode: p.planCode, days: p.days, priceSantim: p.priceSantim, provider: p.provider, transactionId: p.transactionId, status: p.status,
  decisionReason: p.decisionReason, createdAt: p.createdAt, expiresAt: p.expiresAt, decidedAt: p.decidedAt, overdue: p.overdue,
});
export const myPlanDto = (p: StoredPlan) => ({ code: p.code, days: p.days, priceSantim: p.priceSantim });
export const mySubscriptionDto = (s: StoredSubscription) => ({ endsAt: s.endsAt, suspendedAt: s.suspendedAt, suspendReason: s.suspendReason });
export const mineDto = (m: MySubscription) => ({
  now: m.now, userId: m.userId, status: m.status, subscription: m.subscription === null ? null : mySubscriptionDto(m.subscription),
  plans: m.plans.map(myPlanDto), payments: m.payments.map(myPaymentDto),
});

const READ: AccessOptions = { read: true };
const PAY: Action = 'subscription.pay';

export function createSubscriptionHandlers(deps: SubscriptionRouteDeps) {
  const route = (
    work: (caller: Caller, body: Record<string, unknown>, ids: Readonly<Record<string, string>>, request: Request) => Promise<Response>,
    opts: {
      readonly action?: Action;
      readonly fields?: readonly string[];
      readonly access?: AccessOptions;
      readonly ids?: readonly string[];
      readonly check?: (body: Record<string, unknown>) => void;
    } = {},
  ): Handler => async (request, params = {}) => {
    try {
      const access = await requireAccess(deps, request, opts.action ?? 'subscription.manage', opts.access);
      if (!access.ok) return access.response;
      const body = opts.fields === undefined ? {} : await readJsonObject(request, opts.fields);
      const ids: Record<string, string> = {};
      for (const name of opts.ids ?? []) ids[name] = idParam(params[name], name);
      opts.check?.(body);
      const refused = await confirmPin(deps, access, body['pin']);
      if (refused !== null) return refused;
      return await work(access, body, ids, request);
    } catch (err) {
      return errorResponse(err, deps.logger);
    }
  };
  const decision = (body: Record<string, unknown>) => {
    reasonOf(body['reason']);
    versionOf(body['expectedVersion']);
  };

  return {
    // GET /subscriptions
    overview: route(async () => jsonResponse(200, overviewDto(await deps.subscriptions.overview())), { access: READ }),

    // GET /subscriptions/history?limit=
    history: route(async (_c, _b, _i, request) => {
      const records = await deps.subscriptions.history(limitParam(request));
      return jsonResponse(200, { records: records.map(historyDto) });
    }, { access: READ }),

    // PATCH /subscriptions/plans/:planCode { priceSantim, active, expectedVersion, pin }
    changePlan: route(async ({ identity }, body, ids) => {
      const plan = await deps.subscriptions.changePlan({ actorId: identity.userId, code: ids['planCode'], priceSantim: body['priceSantim'], active: body['active'], expectedVersion: body['expectedVersion'] });
      return jsonResponse(200, { plan: planDto(plan) });
    }, { fields: ['priceSantim', 'active', 'expectedVersion', 'pin'], ids: ['planCode'], check: (b) => {
      planInputOf(b['priceSantim'], b['active']);
      versionOf(b['expectedVersion']);
    } }),

    // PATCH /subscriptions/gate { enabled, expectedVersion, pin } (B2)
    setGate: route(async ({ identity }, body) => {
      const gate = await deps.subscriptions.setGate({ actorId: identity.userId, enabled: body['enabled'], expectedVersion: body['expectedVersion'] });
      return jsonResponse(200, { gate: gateDto(gate) });
    }, { action: 'subscription.gate.change', fields: ['enabled', 'expectedVersion', 'pin'], check: (b) => {
      gateInputOf(b['enabled']);
      versionOf(b['expectedVersion']);
    } }),

    // POST /subscriptions/payments/:paymentId/approve { reason, expectedVersion, pin }
    approvePayment: route(async ({ identity }, body, ids) => {
      const r = await deps.subscriptions.approvePayment({ actorId: identity.userId, paymentId: ids['paymentId'], reason: body['reason'], expectedVersion: body['expectedVersion'] });
      return jsonResponse(200, { payment: paymentDto(r.payment), subscription: subscriptionDto(r.subscription) });
    }, { fields: ['reason', 'expectedVersion', 'pin'], ids: ['paymentId'], check: decision }),

    // POST /subscriptions/payments/:paymentId/reject { reason, expectedVersion, pin }
    rejectPayment: route(async ({ identity }, body, ids) => {
      const payment = await deps.subscriptions.rejectPayment({ actorId: identity.userId, paymentId: ids['paymentId'], reason: body['reason'], expectedVersion: body['expectedVersion'] });
      return jsonResponse(200, { payment: paymentDto(payment) });
    }, { fields: ['reason', 'expectedVersion', 'pin'], ids: ['paymentId'], check: decision }),

    // POST /subscriptions/operators/:userId/suspend { reason, expectedVersion, pin }
    suspend: route(async ({ identity }, body, ids) => {
      const s = await deps.subscriptions.suspend({ actorId: identity.userId, userId: idOf(ids['userId'], 'userId'), reason: body['reason'], expectedVersion: body['expectedVersion'] });
      return jsonResponse(200, { subscription: subscriptionDto(s) });
    }, { fields: ['reason', 'expectedVersion', 'pin'], ids: ['userId'], check: decision }),

    // POST /subscriptions/operators/:userId/reinstate { reason, expectedVersion, pin }
    reinstate: route(async ({ identity }, body, ids) => {
      const s = await deps.subscriptions.reinstate({ actorId: identity.userId, userId: idOf(ids['userId'], 'userId'), reason: body['reason'], expectedVersion: body['expectedVersion'] });
      return jsonResponse(200, { subscription: subscriptionDto(s) });
    }, { fields: ['reason', 'expectedVersion', 'pin'], ids: ['userId'], check: decision }),

    // GET /subscriptions/mine: the caller's own (operators only)
    mine: route(async ({ identity }) => jsonResponse(200, mineDto(await deps.subscriptions.mine(identity.userId))), { action: PAY, access: READ }),

    // POST /subscriptions/payments { plan, provider, transactionId?, priceSantim }: for the caller's own account (operators only)
    submitPayment: route(async ({ identity }, body) => {
      const r = await deps.subscriptions.submitPayment({
        actorId: identity.userId, plan: body['plan'], provider: body['provider'], transactionId: body['transactionId'], priceSantim: body['priceSantim'],
      });
      return jsonResponse(201, { payment: myPaymentDto(r.payment), expired: r.expired === null ? null : myPaymentDto(r.expired) });
    }, { action: PAY, fields: ['plan', 'provider', 'transactionId', 'priceSantim'], check: (b) => {
      paymentRequestOf(b['plan'], b['provider'], b['transactionId'], b['priceSantim']);
    } }),
  } satisfies Record<string, Handler>;
}
