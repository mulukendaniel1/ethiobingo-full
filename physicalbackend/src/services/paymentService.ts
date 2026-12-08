// P5-H (RULES.md "Payouts" and "Refunds"): recording payouts and refunds as paid, closing a won round, and the Money tab's reads.
// Routes call authorize(role, 'payment.record' / 'round.close') first: main admin only, a fresh online check and the PIN.
//
// pay (payout or refund):
//   0. validate BEFORE the transaction: actor, record id, clientRequestId (as a sale's: 8 to 64 of A-Z a-z 0-9 _ -).
//   1. find the record's round, lock the round row FOR UPDATE, then the record FOR UPDATE.
//   2. already paid: the same clientRequestId is a replay (the original record, nothing written); another is already_paid (409).
//   3. a clientRequestId that already recorded another record: request_id_reused (409).
//   4. the round must be in the record's state: won for a payout (round_not_won, 409); a refund's round is cancelled, which is final.
//   5. pending -> paid, then payout.paid { payoutId, cartelaNumber, amountSantim, clientRequestId } (or refund.paid { refundId, ... }).
//   The amount is the stored one: a request never sets it.
// close: the main admin closes a won round once every payout is paid.
//   1. lock the round row. 2. settled already: a replay. Not won: round_not_won (409). 3. any payout pending: payouts_pending (409).
//   4. won -> settled (the settle move), audited settlement.computed { command, from, to, version } as 0002 and 0014 require.
// Migration 0019 checks every recording and the close against the stored rows and refuses the commit without the exact audit record.
// Never a player label or a seller in a result, an audit payload or an event (D9).
import { CLIENT_REQUEST_ID_RE } from '../db/salesRepository.ts';
import { PostgresMoneyRepository, type PayoutView } from '../db/moneyRepository.ts';
import { PostgresPaymentRepository, type MoneyKind, type PaymentRecord, type SettledRoundTotals } from '../db/paymentRepository.ts';
import type { SqlQueryable } from '../db/pgTypes.ts';
import { PostgresRoundRepository, type RoundStore, type RoundView } from '../db/roundRepository.ts';
import type { Settlement } from '../domain/settlement.ts';
import { ROUND_AUDIT_ACTION, ROUND_CLOSED_ACTION, roundClosedPayload, type TxRunner } from './roundService.ts';

export const PAID_ACTION: Readonly<Record<MoneyKind, string>> = { payout: 'payout.paid', refund: 'refund.paid' };
export const MONEY_PAID_LIMIT = 100; // paid records listed on the Money tab (every pending one is listed)
export const MONEY_SETTLEMENT_LIMIT = 50;

const ACTOR_RE = /^[A-Za-z0-9_.:-]{1,64}$/;
const ID_RE = /^[A-Za-z0-9_.:-]{1,64}$/;

export type PaymentErrorCode = 'invalid_actor' | 'invalid_input' | 'round_not_found' | 'payout_not_found' | 'refund_not_found' | 'already_paid' | 'request_id_reused' | 'round_not_won' | 'payouts_pending';

export class PaymentServiceError extends Error {
  readonly code: PaymentErrorCode;
  readonly field?: string;
  constructor(code: PaymentErrorCode, message: string, field?: string) {
    super(message);
    this.name = 'PaymentServiceError';
    this.code = code;
    if (field !== undefined) this.field = field;
  }
}

export interface PaymentStore {
  roundOf(kind: MoneyKind, id: string): Promise<string | null>;
  lock(kind: MoneyKind, id: string): Promise<PaymentRecord | null>;
  find(kind: MoneyKind, id: string): Promise<PaymentRecord | null>;
  requestUsed(kind: MoneyKind, requestId: string): Promise<boolean>;
  markPaid(kind: MoneyKind, p: { readonly id: string; readonly paidBy: string; readonly requestId: string }): Promise<void>;
  ofRound(kind: MoneyKind, roundId: string): Promise<PaymentRecord[]>;
  list(kind: MoneyKind, paidLimit: number): Promise<PaymentRecord[]>;
  totals: PostgresPaymentRepository['totals'];
  settlements(limit: number): Promise<SettledRoundTotals[]>;
  settlementTotals: PostgresPaymentRepository['settlementTotals'];
}

export interface CloseMoneyStore {
  settlement(roundId: string): Promise<Settlement | null>;
  payouts(roundId: string): Promise<PayoutView[]>;
}

export interface PaymentServiceOptions {
  readonly uow: TxRunner;
  readonly db: SqlQueryable;
  readonly rounds?: (db: SqlQueryable) => RoundStore;
  readonly payments?: (db: SqlQueryable) => PaymentStore;
  readonly money?: (db: SqlQueryable) => CloseMoneyStore;
}

export interface PaymentResult {
  readonly replay: boolean;
  readonly record: PaymentRecord;
}

export interface CloseResult {
  readonly replay: boolean;
  readonly round: RoundView;
  readonly settlement: Settlement;
  readonly payouts: readonly PaymentRecord[];
}

// GET /rounds/:roundId/payments: the round with its settlement, payouts and refunds, and what is still owed.
export interface RoundPayments {
  readonly round: RoundView;
  readonly settlement: Settlement | null;
  readonly payouts: readonly PaymentRecord[];
  readonly refunds: readonly PaymentRecord[];
  readonly outstandingSantim: number;
}

// GET /money: totals over every record, every pending record, the newest paid ones and the newest settlements.
export interface MoneyOverview {
  readonly settlements: { readonly rounds: number; readonly poolSantim: number; readonly operatorFinalSantim: number; readonly winnersPoolSantim: number };
  readonly payouts: { readonly pendingCount: number; readonly pendingSantim: number; readonly paidCount: number; readonly paidSantim: number };
  readonly refunds: { readonly pendingCount: number; readonly pendingSantim: number; readonly paidCount: number; readonly paidSantim: number };
  readonly outstandingSantim: number;
  readonly payoutRecords: readonly PaymentRecord[];
  readonly refundRecords: readonly PaymentRecord[];
  readonly rounds: readonly SettledRoundTotals[];
}

class ReplaySignal extends Error {
  constructor() {
    super('replay');
    this.name = 'ReplaySignal';
  }
}

function assertActor(actorId: unknown): asserts actorId is string {
  if (typeof actorId !== 'string' || !ACTOR_RE.test(actorId)) throw new PaymentServiceError('invalid_actor', 'actor id must be 1 to 64 characters: letters, digits, _ . : -');
}

export function validatePaymentId(kind: MoneyKind, value: unknown): string {
  if (typeof value !== 'string' || !ID_RE.test(value)) throw new PaymentServiceError('invalid_input', `${kind} id must be 1 to 64 characters: letters, digits, _ . : -`, `${kind}Id`);
  return value;
}

export function validateRequestId(value: unknown): string {
  if (typeof value !== 'string' || !CLIENT_REQUEST_ID_RE.test(value)) throw new PaymentServiceError('invalid_input', 'clientRequestId must be 8 to 64 characters: letters, digits, _ -', 'clientRequestId');
  return value;
}

export function validateRoundId(value: unknown): string {
  if (typeof value !== 'string' || !ID_RE.test(value)) throw new PaymentServiceError('invalid_input', 'round id must be 1 to 64 characters: letters, digits, _ . : -', 'roundId');
  return value;
}

export class PaymentService {
  readonly #uow: TxRunner;
  readonly #db: SqlQueryable;
  readonly #rounds: (db: SqlQueryable) => RoundStore;
  readonly #payments: (db: SqlQueryable) => PaymentStore;
  readonly #money: (db: SqlQueryable) => CloseMoneyStore;

  constructor(opts: PaymentServiceOptions) {
    this.#uow = opts.uow;
    this.#db = opts.db;
    this.#rounds = opts.rounds ?? ((q) => new PostgresRoundRepository(q));
    this.#payments = opts.payments ?? ((q) => new PostgresPaymentRepository(q));
    this.#money = opts.money ?? ((q) => new PostgresMoneyRepository(q));
  }

  payPayout(cmd: { readonly actorId: string; readonly payoutId: unknown; readonly clientRequestId: unknown }): Promise<PaymentResult> {
    return this.#pay('payout', cmd.actorId, cmd.payoutId, cmd.clientRequestId);
  }

  payRefund(cmd: { readonly actorId: string; readonly refundId: unknown; readonly clientRequestId: unknown }): Promise<PaymentResult> {
    return this.#pay('refund', cmd.actorId, cmd.refundId, cmd.clientRequestId);
  }

  async #pay(kind: MoneyKind, actorId: string, idInput: unknown, requestInput: unknown): Promise<PaymentResult> {
    assertActor(actorId);
    const id = validatePaymentId(kind, idInput);
    const requestId = validateRequestId(requestInput);
    const notFound = () => new PaymentServiceError(kind === 'payout' ? 'payout_not_found' : 'refund_not_found', `${kind} ${id} does not exist`);
    try {
      return await this.#uow.run(async (tx) => {
        const payments = this.#payments(tx);
        const roundId = await payments.roundOf(kind, id);
        if (roundId === null) throw notFound();
        const round = await this.#rounds(tx).lockById(roundId);
        if (round === null) throw new PaymentServiceError('round_not_found', `round ${roundId} does not exist`);
        const cur = await payments.lock(kind, id);
        if (cur === null) throw notFound();
        if (cur.status === 'paid') {
          if (cur.paidRequestId === requestId) throw new ReplaySignal();
          throw new PaymentServiceError('already_paid', `${kind} ${id} is already recorded as paid`);
        }
        if (await payments.requestUsed(kind, requestId)) throw new PaymentServiceError('request_id_reused', `clientRequestId ${requestId} already recorded another ${kind}`, 'clientRequestId');
        if (kind === 'payout' && round.state !== 'won') throw new PaymentServiceError('round_not_won', `round ${roundId} is ${round.state}: a payout is recorded only while its round is won`);
        await payments.markPaid(kind, { id, paidBy: actorId, requestId });
        const payload = kind === 'payout'
          ? { payoutId: id, cartelaNumber: cur.cartelaNumber, amountSantim: cur.amountSantim, clientRequestId: requestId }
          : { refundId: id, cartelaNumber: cur.cartelaNumber, amountSantim: cur.amountSantim, clientRequestId: requestId };
        await tx.audit.append({ actorId, action: PAID_ACTION[kind], roundId, payload });
        const after = await payments.find(kind, id);
        if (after === null) throw notFound();
        return { replay: false, record: after };
      });
    } catch (err) {
      if (!(err instanceof ReplaySignal)) throw err;
      const record = await this.#payments(this.#db).find(kind, id);
      if (record === null) throw notFound();
      return { replay: true, record };
    }
  }

  async close(cmd: { readonly actorId: string; readonly roundId: unknown }): Promise<CloseResult> {
    assertActor(cmd.actorId);
    const actorId = cmd.actorId;
    const roundId = validateRoundId(cmd.roundId);
    try {
      return await this.#uow.run(async (tx) => {
        const rounds = this.#rounds(tx);
        const cur = await rounds.lockById(roundId);
        if (cur === null) throw new PaymentServiceError('round_not_found', `round ${roundId} does not exist`);
        if (cur.state === 'settled') throw new ReplaySignal();
        if (cur.state !== 'won') throw new PaymentServiceError('round_not_won', `round ${roundId} is ${cur.state}: only a won round is closed`);
        const pending = (await this.#money(tx).payouts(roundId)).filter((p) => p.status !== 'paid');
        if (pending.length > 0) {
          throw new PaymentServiceError('payouts_pending', `record every payout as paid before closing: cartela ${pending.map((p) => p.cartelaNumber).join(', ')} not paid yet`);
        }
        await rounds.applyChange({ id: roundId, fromState: cur.state, fromVersion: cur.version, toState: 'settled', setStarted: false, setEnded: false, ballOrder: null, cancelReason: null });
        await rounds.insertTransition({ roundId, fromState: cur.state, toState: 'settled', command: 'settle', actorId, reason: null });
        await tx.audit.append({ actorId, action: ROUND_AUDIT_ACTION.settle, roundId, payload: { command: 'settle', from: cur.state, to: 'settled', version: cur.version + 1 } });
        // Owner decision (2026-12-08): settlement.computed stays the settle move's record; the close has its own round.closed record.
        await tx.audit.append({ actorId, action: ROUND_CLOSED_ACTION, roundId, payload: roundClosedPayload(roundId, cur.state, cur.version + 1) });
        return this.#closed(tx, roundId, false);
      });
    } catch (err) {
      if (!(err instanceof ReplaySignal)) throw err;
      return this.#closed(this.#db, roundId, true);
    }
  }

  // GET /rounds/:roundId/payments, read on the pool. Any state.
  async roundPayments(roundIdInput: unknown): Promise<RoundPayments> {
    const roundId = validateRoundId(roundIdInput);
    const round = await this.#rounds(this.#db).findById(roundId);
    if (round === null) throw new PaymentServiceError('round_not_found', `round ${roundId} does not exist`);
    const payments = this.#payments(this.#db);
    const payouts = await payments.ofRound('payout', roundId);
    const refunds = await payments.ofRound('refund', roundId);
    const outstandingSantim = [...payouts, ...refunds].filter((r) => r.status === 'pending').reduce((s, r) => s + r.amountSantim, 0);
    return { round, settlement: await this.#money(this.#db).settlement(roundId), payouts, refunds, outstandingSantim };
  }

  // GET /money, read on the pool.
  async overview(): Promise<MoneyOverview> {
    const payments = this.#payments(this.#db);
    const payouts = await payments.totals('payout');
    const refunds = await payments.totals('refund');
    return {
      settlements: await payments.settlementTotals(),
      payouts,
      refunds,
      outstandingSantim: payouts.pendingSantim + refunds.pendingSantim,
      payoutRecords: await payments.list('payout', MONEY_PAID_LIMIT),
      refundRecords: await payments.list('refund', MONEY_PAID_LIMIT),
      rounds: await payments.settlements(MONEY_SETTLEMENT_LIMIT),
    };
  }

  async #closed(db: SqlQueryable, roundId: string, replay: boolean): Promise<CloseResult> {
    const round = await this.#rounds(db).findById(roundId);
    if (round === null) throw new PaymentServiceError('round_not_found', `round ${roundId} does not exist`);
    const settlement = await this.#money(db).settlement(roundId);
    if (settlement === null) throw new Error(`round ${roundId} is closed without a settlement`); // the 0019 commit check makes this unreachable
    return { replay, round, settlement, payouts: await this.#payments(db).ofRound('payout', roundId) };
  }
}
