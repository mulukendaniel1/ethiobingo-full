// Operator subscriptions, the main admin's side (the Subscriptions tab). The routes check authorize(role, 'subscription.manage'):
// main admin only, fresh check, and the PIN for every change. This service validates the input (src/domain/subscription.ts) and
// writes each change and its audit record in one UnitOfWork transaction; migration 0011 refuses the COMMIT otherwise.
//   plans       a price (santim) and whether it is offered. Only the three seeded plans exist (0011 refuses any other), so a plan is
//               never created or deleted here. expectedVersion: the version the main admin saw.
//   approve     ONE transaction: the payment approved (review 'manual', the reason, decided now()) and the operator's subscription
//               extended by exactly its days, from the later of now and the old end (or started from now). 0011 refuses an
//               approval without that extension, and a suspension, reinstatement or correction in the same transaction (D-1).
//               Only an open payment (pending or flagged) that is not overdue; a Telebirr payment only with its transaction id.
//               No receipt is matched or invented here: automatic verification is P3, once real SMS samples are supplied.
//   reject      the payment rejected with the reason. Nothing else changes.
//   suspend     an operator's subscription row suspended with the reason; reinstate ends it (the reason goes to the audit record).
//               Neither moves the end date (D6). An operator who never paid has no row, so there is nothing to suspend.
//               B3b corrections (migration 0013): a suspension also ends the operator's open Physical session in the same
//               transaction (reason suspended, account.session.ended by the admin), so reinstating never revives it: the operator
//               signs in again. A reinstatement ends any session still open the same way. LOCK ORDER (accountSessionService.ts): the
//               session's fence and the account row before the subscription row; a sign-in committing in between makes it run again.
//   reading     one read snapshot: the plans, the gate, every operator with their subscription, and the latest payments; the
//               history is the audit records of these tables.
//   gate        (B2, authorize(role, 'subscription.gate.change'): main admin only, fresh check, the PIN) turns enforcement on or off.
//               ONE transaction: the gate row locked FOR UPDATE, expectedVersion compared, a request for the value it already has
//               refused as unchanged (no record), then the row (version + 1) and its subscription.gate.changed record { enabled,
//               previous, version }. 0011 refuses the COMMIT of a gate change without that record. Nothing turns the gate on by itself.
// The operator's side (authorize(role, 'subscription.pay'): operators only, fresh check, no PIN):
//   mine        one read snapshot of the caller's own subscription, the plans offered (active, with a price) and the caller's last
//               MY_PAYMENT_LIMIT payments. Nothing about another operator.
//   submit      a payment request for the caller's own account: the operator id is the authenticated caller, never a value from the
//               request. ONE transaction: the plan read and locked (offered, priced, and the price the operator saw, else
//               price_changed), the caller's open payment locked (a pending one past its window, the database's now() >= expires_at,
//               is marked expired by the caller with its payment.expired record; any other open one refuses: payment_open), the
//               Telebirr transaction id checked unused, then the payment inserted (pending, the plan's days and price, expires_at =
//               now() + PAYMENT_WINDOW_MS) with its payment.created record. A unique conflict from a concurrent request (0011's indexes)
//               is answered the same way. No subscription is written: only the main admin's approval extends one.
// Every "now" is the database's now(), the clock the 0011 checks use. No response holds a PIN or a hash.
import { randomBytes } from 'node:crypto';
import type { SqlPool } from '../db/pgTypes.ts';
import { readSnapshot } from '../db/readSnapshot.ts';
import {
  PostgresSubscriptionRepository,
  type OperatorSubscriptionRow,
  type StoredAuditRecord,
  type StoredGate,
  type StoredPayment,
  type StoredPlan,
  type StoredSubscription,
} from '../db/subscriptionRepository.ts';
import {
  canTransition, isSubscriptionActive, normalizeTransactionId, parsePlanCode, parsePriceSantim, parseReason, PAYMENT_PROVIDERS, PAYMENT_WINDOW_MS, PLAN_CODES,
  PLAN_PRICE_MAX_SANTIM, PLAN_PRICE_MIN_SANTIM, type PaymentProvider, type PlanCode,
} from '../domain/subscription.ts';
import type { TxRunner } from './cartelaService.ts';
import { endFencedAccountSession, fenceAccountSession, retryOnFenceChange } from './accountSessionService.ts';

export const PLAN_CHANGED_ACTION = 'subscription.plan.changed';
export const PAYMENT_CREATED_ACTION = 'payment.created';
export const PAYMENT_EXPIRED_ACTION = 'payment.expired';
export const PAYMENT_APPROVED_ACTION = 'payment.approved';
export const PAYMENT_REJECTED_ACTION = 'payment.rejected';
export const SUBSCRIPTION_EXTENDED_ACTION = 'subscription.extended';
export const SUBSCRIPTION_SUSPENDED_ACTION = 'subscription.suspended';
export const SUBSCRIPTION_REINSTATED_ACTION = 'subscription.reinstated';
export const GATE_CHANGED_ACTION = 'subscription.gate.changed';
// Every audit action of the 0011 tables: what the history shows.
export const SUBSCRIPTION_HISTORY_ACTIONS = Object.freeze([
  PLAN_CHANGED_ACTION, GATE_CHANGED_ACTION, 'payment.receipt.recorded', 'payment.created', 'payment.updated', 'payment.flagged',
  PAYMENT_APPROVED_ACTION, PAYMENT_REJECTED_ACTION, 'payment.expired', SUBSCRIPTION_EXTENDED_ACTION, 'subscription.corrected',
  SUBSCRIPTION_SUSPENDED_ACTION, SUBSCRIPTION_REINSTATED_ACTION,
]);
export const PAYMENT_LIST_LIMIT = 200;
export const HISTORY_DEFAULT_LIMIT = 100;
export const HISTORY_MAX_LIMIT = 500;
export const MY_PAYMENT_LIMIT = 20;

const ID_RE = /^[A-Za-z0-9_.:-]{1,64}$/;

export type SubscriptionServiceErrorCode =
  | 'invalid_actor'
  | 'invalid_input'
  | 'version_conflict'
  | 'plan_not_found'
  | 'payment_not_found'
  | 'payment_final'
  | 'payment_overdue'
  | 'transaction_required'
  | 'subscription_not_found'
  | 'already_suspended'
  | 'not_suspended'
  | 'plan_not_offered'
  | 'price_changed'
  | 'payment_open'
  | 'transaction_in_use';

export class SubscriptionServiceError extends Error {
  readonly code: SubscriptionServiceErrorCode;
  readonly field?: string;
  readonly reason?: string;
  constructor(code: SubscriptionServiceErrorCode, message: string, extra: { readonly field?: string; readonly reason?: string } = {}) {
    super(message);
    this.name = 'SubscriptionServiceError';
    this.code = code;
    if (extra.field !== undefined) this.field = extra.field;
    if (extra.reason !== undefined) this.reason = extra.reason;
  }
}

const invalid = (field: string, message: string, reason = 'invalid') => new SubscriptionServiceError('invalid_input', message, { field, reason });

export type SubscriptionStatus = 'none' | 'active' | 'expired' | 'suspended';

// What the dashboard shows of one operator.
export interface OperatorSubscriptionView {
  readonly userId: string;
  readonly onAllowlist: boolean;
  readonly status: SubscriptionStatus;
  readonly subscription: StoredSubscription | null;
  readonly lastPlanCode: OperatorSubscriptionRow['lastPlanCode'];
  readonly lastPaidAt: string | null;
}

export interface SubscriptionOverview {
  readonly now: string;
  readonly gate: StoredGate;
  readonly plans: readonly StoredPlan[];
  readonly operators: readonly OperatorSubscriptionView[];
  readonly payments: readonly StoredPayment[];
}

export function subscriptionStatus(sub: StoredSubscription | null, nowIso: string): SubscriptionStatus {
  if (sub === null) return 'none';
  if (sub.suspendedAt !== null) return 'suspended';
  return isSubscriptionActive({ endsAt: new Date(sub.endsAt), suspended: false }, new Date(nowIso)) ? 'active' : 'expired';
}

export interface SubscriptionServiceOptions {
  readonly uow: TxRunner; // every write
  readonly pool: SqlPool; // reads, through one read snapshot
}

function actorOf(v: unknown): string {
  if (typeof v !== 'string' || !ID_RE.test(v)) throw new SubscriptionServiceError('invalid_actor', 'actor id must be 1 to 64 characters: letters, digits, _ . : -');
  return v;
}
export function idOf(v: unknown, field: string): string {
  if (typeof v !== 'string' || !ID_RE.test(v)) throw invalid(field, `${field} must be 1 to 64 characters: letters, digits, _ . : -`);
  return v;
}
export function versionOf(v: unknown): number {
  if (typeof v !== 'number' || !Number.isSafeInteger(v) || v < 1) throw invalid('expectedVersion', 'expectedVersion must be the version shown (a whole number from 1)');
  return v;
}
export function reasonOf(v: unknown): string {
  const r = parseReason(v);
  if (r === null) throw invalid('reason', 'reason must be 1 to 500 characters', typeof v === 'string' && v.trim() === '' ? 'missing' : 'invalid');
  return r;
}
// A plan change's price and offer, checked before the PIN (the routes) and again in changePlan.
export function planInputOf(priceSantim: unknown, active: unknown): { priceSantim: number; active: boolean } {
  const price = parsePriceSantim(priceSantim);
  if (price === null) throw invalid('priceSantim', `priceSantim must be a whole number of santim from ${PLAN_PRICE_MIN_SANTIM} to ${PLAN_PRICE_MAX_SANTIM}`);
  if (typeof active !== 'boolean') throw invalid('active', 'active must be true or false');
  return { priceSantim: price, active };
}
// The gate's new value, checked before the PIN (the routes) and again in setGate: exactly true or false.
export function gateInputOf(enabled: unknown): boolean {
  if (typeof enabled !== 'boolean') throw invalid('enabled', 'enabled must be true or false');
  return enabled;
}
const conflict = (what: string) => new SubscriptionServiceError('version_conflict', `${what} was changed meanwhile: reload and try again`);

export interface PaymentRequestInput {
  readonly plan: PlanCode;
  readonly provider: PaymentProvider;
  readonly transactionId: string | null;
  readonly priceSantim: number;
}

// An operator's payment request as sent: the plan, the method, the Telebirr transaction id (required for Telebirr, refused for
// cash) and the price the operator was shown. No amount is typed: the price is the plan's, and only confirms what was shown.
export function paymentRequestOf(plan: unknown, provider: unknown, transactionId: unknown, priceSantim: unknown): PaymentRequestInput {
  const code = parsePlanCode(plan);
  if (code === null) throw invalid('plan', `plan must be one of: ${PLAN_CODES.join(', ')}`);
  if (typeof provider !== 'string' || !(PAYMENT_PROVIDERS as readonly string[]).includes(provider)) throw invalid('provider', `provider must be one of: ${PAYMENT_PROVIDERS.join(', ')}`);
  const price = parsePriceSantim(priceSantim);
  if (price === null) throw invalid('priceSantim', 'priceSantim must be the plan price shown, in santim');
  if (provider === 'cash') {
    if (transactionId !== undefined && transactionId !== null) throw invalid('transactionId', 'a cash payment has no transaction id', 'not_allowed');
    return { plan: code, provider, transactionId: null, priceSantim: price };
  }
  const tx = normalizeTransactionId(transactionId);
  if (tx === null) {
    const missing = transactionId === undefined || transactionId === null || (typeof transactionId === 'string' && transactionId.trim() === '');
    throw invalid('transactionId', 'a Telebirr payment needs its transaction id: 6 to 32 letters and digits', missing ? 'missing' : 'invalid');
  }
  return { plan: code, provider: 'telebirr', transactionId: tx, priceSantim: price };
}

const field = (err: unknown, key: string): unknown => (typeof err === 'object' && err !== null ? (err as Record<string, unknown>)[key] : undefined);
// 23505 on 0011's one-open-payment index, or its transaction id index: a concurrent request got there first.
const uniqueOn = (err: unknown, constraint: string): boolean => field(err, 'code') === '23505' && field(err, 'constraint') === constraint;
const paymentOpen = () => new SubscriptionServiceError('payment_open', 'you already have a payment request waiting for the main admin: wait for the decision');
const transactionInUse = () => new SubscriptionServiceError('transaction_in_use', 'this transaction id is already used by another payment request');
const newPaymentId = (): string => `pay_${randomBytes(12).toString('hex')}`;

// The operator's own page: their subscription, the plans they can pay for, their latest payments.
export interface MySubscription {
  readonly now: string;
  readonly userId: string;
  readonly status: SubscriptionStatus;
  readonly subscription: StoredSubscription | null;
  readonly plans: readonly StoredPlan[];
  readonly payments: readonly StoredPayment[];
}

export interface PaymentSubmitted {
  readonly payment: StoredPayment;
  readonly expired: StoredPayment | null; // the caller's overdue pending payment this request expired, if any
}

export class SubscriptionService {
  readonly #uow: TxRunner;
  readonly #pool: SqlPool;

  constructor(opts: SubscriptionServiceOptions) {
    this.#uow = opts.uow;
    this.#pool = opts.pool;
  }

  // ---- reading

  async overview(): Promise<SubscriptionOverview> {
    return readSnapshot(this.#pool, async (q) => {
      const repo = new PostgresSubscriptionRepository(q);
      const now = await repo.now();
      const gate = await repo.gate();
      const plans = await repo.plans();
      const rows = await repo.operatorRows();
      const payments = await repo.payments(PAYMENT_LIST_LIMIT);
      const operators = rows.map((r) => ({ ...r, status: subscriptionStatus(r.subscription, now) }));
      return { now, gate, plans, operators, payments };
    });
  }

  // The audit records of the subscription tables, newest first. limit: 1 to HISTORY_MAX_LIMIT (default HISTORY_DEFAULT_LIMIT).
  async history(limit: number | null): Promise<StoredAuditRecord[]> {
    const n = limit ?? HISTORY_DEFAULT_LIMIT;
    if (!Number.isSafeInteger(n) || n < 1 || n > HISTORY_MAX_LIMIT) throw invalid('limit', `limit must be a whole number from 1 to ${HISTORY_MAX_LIMIT}`);
    return readSnapshot(this.#pool, (q) => new PostgresSubscriptionRepository(q).auditRecords(SUBSCRIPTION_HISTORY_ACTIONS, n));
  }

  // ---- the operator's side

  // The caller's own subscription, the plans offered (active and priced), and the caller's last MY_PAYMENT_LIMIT payments.
  async mine(callerId: string): Promise<MySubscription> {
    const userId = actorOf(callerId);
    return readSnapshot(this.#pool, async (q) => {
      const repo = new PostgresSubscriptionRepository(q);
      const now = await repo.now();
      const subscription = await repo.subscription(userId);
      const plans = (await repo.plans()).filter((p) => p.active && p.priceSantim !== null);
      const payments = await repo.paymentsOf(userId, MY_PAYMENT_LIMIT);
      return { now, userId, status: subscriptionStatus(subscription, now), subscription, plans, payments };
    });
  }

  // A payment request for the caller's own account (see the header). The caller is the operator; nothing in the request names one.
  async submitPayment(cmd: { readonly actorId: string; readonly plan: unknown; readonly provider: unknown; readonly transactionId: unknown; readonly priceSantim: unknown }): Promise<PaymentSubmitted> {
    const userId = actorOf(cmd.actorId);
    const input = paymentRequestOf(cmd.plan, cmd.provider, cmd.transactionId, cmd.priceSantim);
    try {
      return await this.#uow.run(async (tx) => {
        const repo = new PostgresSubscriptionRepository(tx);
        const plan = await repo.plan(input.plan, { lock: true });
        if (plan === null || !plan.active || plan.priceSantim === null) {
          throw new SubscriptionServiceError('plan_not_offered', `the ${input.plan} plan is not offered at the moment`);
        }
        if (plan.priceSantim !== input.priceSantim) throw new SubscriptionServiceError('price_changed', `the price of the ${input.plan} plan changed: reload and check it`);

        let expired: StoredPayment | null = null;
        const open = await repo.openPaymentOf(userId);
        if (open !== null) {
          if (open.status !== 'pending' || !open.overdue) throw paymentOpen();
          expired = await repo.expire(open.id, userId, open.version);
          if (expired === null) throw paymentOpen(); // it changed meanwhile (a decision, or not overdue by the database's clock)
        }
        if (input.transactionId !== null && (await repo.transactionInUse(input.provider, input.transactionId))) throw transactionInUse();

        const id = newPaymentId();
        if (expired !== null) {
          await tx.audit.append({
            actorId: userId,
            action: PAYMENT_EXPIRED_ACTION,
            payload: {
              paymentId: expired.id, userId, plan: expired.planCode, days: expired.days, priceSantim: expired.priceSantim, provider: expired.provider,
              transactionId: expired.transactionId, expiresAt: expired.expiresAt, replacedBy: id,
            },
          });
        }
        const payment = await repo.createPayment({
          id, userId, planCode: plan.code, days: plan.days, priceSantim: plan.priceSantim, provider: input.provider, transactionId: input.transactionId, windowMs: PAYMENT_WINDOW_MS,
        });
        await tx.audit.append({
          actorId: userId,
          action: PAYMENT_CREATED_ACTION,
          payload: {
            paymentId: id, userId, plan: payment.planCode, days: payment.days, priceSantim: payment.priceSantim, provider: payment.provider,
            transactionId: payment.transactionId, expiresAt: payment.expiresAt, ...(expired === null ? {} : { replaces: expired.id }),
          },
        });
        return { payment, expired };
      });
    } catch (err) {
      if (uniqueOn(err, 'physical_subscription_payments_open_uq')) throw paymentOpen();
      if (uniqueOn(err, 'physical_subscription_payments_tx_uq')) throw transactionInUse();
      throw err;
    }
  }

  // ---- plans

  // A plan's price and offer. A price is always given (a plan without one can never be offered, and is never cleared again).
  async changePlan(cmd: { readonly actorId: string; readonly code: unknown; readonly priceSantim: unknown; readonly active: unknown; readonly expectedVersion: unknown }): Promise<StoredPlan> {
    const actorId = actorOf(cmd.actorId);
    const code = parsePlanCode(cmd.code);
    if (code === null) throw new SubscriptionServiceError('plan_not_found', `plan must be one of: ${PLAN_CODES.join(', ')}`);
    const { priceSantim: price, active } = planInputOf(cmd.priceSantim, cmd.active);
    const expected = versionOf(cmd.expectedVersion);
    return this.#uow.run(async (tx) => {
      const repo = new PostgresSubscriptionRepository(tx);
      const current = await repo.plan(code, { lock: true });
      if (current === null) throw new SubscriptionServiceError('plan_not_found', `plan ${code} does not exist`);
      if (current.version !== expected) throw conflict(`plan ${code}`);
      if (current.priceSantim === price && current.active === active) throw invalid('priceSantim', `plan ${code} already has this price and offer`, 'unchanged');
      const saved = await repo.replacePlan(code, price, active, actorId, expected);
      if (saved === null) throw conflict(`plan ${code}`);
      await tx.audit.append({
        actorId,
        action: PLAN_CHANGED_ACTION,
        payload: { plan: code, days: saved.days, from: { priceSantim: current.priceSantim, active: current.active }, to: { priceSantim: saved.priceSantim, active: saved.active }, version: saved.version },
      });
      return saved;
    });
  }

  // B2: turns the subscription gate on or off. See the header (gate).
  async setGate(cmd: { readonly actorId: string; readonly enabled: unknown; readonly expectedVersion: unknown }): Promise<StoredGate> {
    const actorId = actorOf(cmd.actorId);
    const enabled = gateInputOf(cmd.enabled);
    const expected = versionOf(cmd.expectedVersion);
    return this.#uow.run(async (tx) => {
      const repo = new PostgresSubscriptionRepository(tx);
      const current = await repo.gate({ lock: true });
      if (current.version !== expected) throw conflict('the subscription gate');
      if (current.enabled === enabled) throw invalid('enabled', `the subscription gate is already ${enabled ? 'on' : 'off'}`, 'unchanged');
      const saved = await repo.setGate(enabled, actorId, expected);
      if (saved === null) throw conflict('the subscription gate');
      await tx.audit.append({ actorId, action: GATE_CHANGED_ACTION, payload: { enabled: saved.enabled, previous: current.enabled, version: saved.version } });
      return saved;
    });
  }

  // ---- payments

  async approvePayment(cmd: { readonly actorId: string; readonly paymentId: unknown; readonly reason: unknown; readonly expectedVersion: unknown }): Promise<{ payment: StoredPayment; subscription: StoredSubscription }> {
    const actorId = actorOf(cmd.actorId);
    const paymentId = idOf(cmd.paymentId, 'paymentId');
    const reason = reasonOf(cmd.reason);
    const expected = versionOf(cmd.expectedVersion);
    return this.#uow.run(async (tx) => {
      const repo = new PostgresSubscriptionRepository(tx);
      const p = await this.#openPayment(repo, paymentId, expected, 'approved');
      if (p.overdue) throw new SubscriptionServiceError('payment_overdue', `payment ${paymentId} waited past its window and can no longer be approved: reject it`);
      if (p.provider === 'telebirr' && p.transactionId === null) {
        throw new SubscriptionServiceError('transaction_required', `payment ${paymentId} is a Telebirr payment without a transaction id: it cannot be approved`);
      }
      const before = await repo.subscription(p.userId, { lock: true });
      const payment = await repo.decide(paymentId, 'approved', reason, actorId, expected);
      if (payment === null) throw conflict(`payment ${paymentId}`);
      const subscription = before === null ? await repo.start(p.userId, p.days, actorId) : await repo.extend(p.userId, p.days, actorId, before.version);
      if (subscription === null) throw conflict(`the subscription of ${p.userId}`);
      await tx.audit.append({
        actorId,
        action: PAYMENT_APPROVED_ACTION,
        payload: { paymentId, userId: p.userId, plan: p.planCode, days: p.days, priceSantim: p.priceSantim, provider: p.provider, transactionId: p.transactionId, review: 'manual', reason },
      });
      await tx.audit.append({
        actorId,
        action: SUBSCRIPTION_EXTENDED_ACTION,
        payload: { userId: p.userId, paymentId, days: p.days, from: before?.endsAt ?? null, to: subscription.endsAt, version: subscription.version },
      });
      return { payment, subscription };
    });
  }

  async rejectPayment(cmd: { readonly actorId: string; readonly paymentId: unknown; readonly reason: unknown; readonly expectedVersion: unknown }): Promise<StoredPayment> {
    const actorId = actorOf(cmd.actorId);
    const paymentId = idOf(cmd.paymentId, 'paymentId');
    const reason = reasonOf(cmd.reason);
    const expected = versionOf(cmd.expectedVersion);
    return this.#uow.run(async (tx) => {
      const repo = new PostgresSubscriptionRepository(tx);
      const p = await this.#openPayment(repo, paymentId, expected, 'rejected');
      const payment = await repo.decide(paymentId, 'rejected', reason, actorId, expected);
      if (payment === null) throw conflict(`payment ${paymentId}`);
      await tx.audit.append({
        actorId,
        action: PAYMENT_REJECTED_ACTION,
        payload: { paymentId, userId: p.userId, plan: p.planCode, days: p.days, priceSantim: p.priceSantim, provider: p.provider, transactionId: p.transactionId, review: 'manual', reason },
      });
      return payment;
    });
  }

  // The payment, locked: it exists, is the version the main admin saw, and is still open.
  async #openPayment(repo: PostgresSubscriptionRepository, id: string, expected: number, to: 'approved' | 'rejected'): Promise<StoredPayment> {
    const p = await repo.payment(id, { lock: true });
    if (p === null) throw new SubscriptionServiceError('payment_not_found', `payment ${id} does not exist`);
    if (!canTransition(p.status, to)) throw new SubscriptionServiceError('payment_final', `payment ${id} is already ${p.status}`);
    if (p.version !== expected) throw conflict(`payment ${id}`);
    return p;
  }

  // ---- suspension

  async suspend(cmd: { readonly actorId: string; readonly userId: unknown; readonly reason: unknown; readonly expectedVersion: unknown }): Promise<StoredSubscription> {
    const actorId = actorOf(cmd.actorId);
    const userId = idOf(cmd.userId, 'userId');
    const reason = reasonOf(cmd.reason);
    const expected = versionOf(cmd.expectedVersion);
    return retryOnFenceChange(() => this.#uow.run(async (tx) => {
      const fenced = await fenceAccountSession(tx, userId);
      const repo = new PostgresSubscriptionRepository(tx);
      const current = await this.#subscriptionOf(repo, userId, expected);
      if (current.suspendedAt !== null) throw new SubscriptionServiceError('already_suspended', `the subscription of ${userId} is already suspended`);
      const saved = await repo.suspend(userId, reason, actorId, expected);
      if (saved === null) throw conflict(`the subscription of ${userId}`);
      await endFencedAccountSession(tx, fenced, actorId, 'suspended', { by: 'suspension' });
      await tx.audit.append({ actorId, action: SUBSCRIPTION_SUSPENDED_ACTION, payload: { userId, reason, endsAt: saved.endsAt, version: saved.version } });
      return saved;
    }));
  }

  async reinstate(cmd: { readonly actorId: string; readonly userId: unknown; readonly reason: unknown; readonly expectedVersion: unknown }): Promise<StoredSubscription> {
    const actorId = actorOf(cmd.actorId);
    const userId = idOf(cmd.userId, 'userId');
    const reason = reasonOf(cmd.reason);
    const expected = versionOf(cmd.expectedVersion);
    return retryOnFenceChange(() => this.#uow.run(async (tx) => {
      const fenced = await fenceAccountSession(tx, userId);
      const repo = new PostgresSubscriptionRepository(tx);
      const current = await this.#subscriptionOf(repo, userId, expected);
      if (current.suspendedAt === null) throw new SubscriptionServiceError('not_suspended', `the subscription of ${userId} is not suspended`);
      const saved = await repo.reinstate(userId, actorId, expected);
      if (saved === null) throw conflict(`the subscription of ${userId}`);
      await endFencedAccountSession(tx, fenced, actorId, 'suspended', { by: 'reinstatement' }); // normally none is open
      await tx.audit.append({ actorId, action: SUBSCRIPTION_REINSTATED_ACTION, payload: { userId, reason, endsAt: saved.endsAt, version: saved.version } });
      return saved;
    }));
  }

  async #subscriptionOf(repo: PostgresSubscriptionRepository, userId: string, expected: number): Promise<StoredSubscription> {
    const s = await repo.subscription(userId, { lock: true });
    if (s === null) throw new SubscriptionServiceError('subscription_not_found', `${userId} has no subscription (never paid)`);
    if (s.version !== expected) throw conflict(`the subscription of ${userId}`);
    return s;
  }
}
