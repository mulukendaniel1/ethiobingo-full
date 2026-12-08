// PostgreSQL access for P5-H (migration 0019): recording payouts and refunds as paid, and the Money tab's reads. SQL and row mapping
// only: src/services/paymentService.ts decides. Depends only on SqlQueryable.
//
// Writes run on a Tx from UnitOfWork.run, after the round row lock: the 0019 paid guard allows only pending -> paid while the round
// is in the record's state (won for a payout, cancelled for a refund), and its commit check refuses the recording without its exact
// payout.paid / refund.paid audit record. Never a player label or a seller (D9).
import { MONEY_STATUSES, REFUND_CAUSES, type MoneyStatus, type RefundCause } from './moneyRepository.ts';
import type { SqlQueryable } from './pgTypes.ts';

export class PaymentRowError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'PaymentRowError';
  }
}

export const MONEY_KINDS = ['payout', 'refund'] as const;
export type MoneyKind = (typeof MONEY_KINDS)[number];

// One payout or refund with its round and, once paid, when and by which request. paidBy is the main admin's account id.
export interface PaymentRecord {
  readonly kind: MoneyKind;
  readonly id: string;
  readonly roundId: string;
  readonly roundNumber: number;
  readonly cartelaNumber: number;
  readonly amountSantim: number;
  readonly status: MoneyStatus;
  readonly cause: RefundCause | null; // refunds only
  readonly createdAt: string;
  readonly paidAt: string | null;
  readonly paidBy: string | null;
  readonly paidRequestId: string | null;
}

// A won round with its settlement figures (the Money tab's settlement totals).
export interface SettledRoundTotals {
  readonly roundId: string;
  readonly roundNumber: number;
  readonly state: string;
  readonly poolSantim: number;
  readonly operatorFinalSantim: number;
  readonly winnersPoolSantim: number;
  readonly winnerCount: number;
  readonly perWinnerSantim: number;
}

const toInt = (value: unknown, what: string): number => {
  const n = typeof value === 'string' ? Number(value) : value;
  if (typeof n !== 'number' || !Number.isSafeInteger(n)) throw new PaymentRowError(`stored ${what} is not a safe integer`);
  return n;
};
const toText = (value: unknown, what: string): string => {
  if (typeof value !== 'string') throw new PaymentRowError(`stored ${what} is not text`);
  return value;
};
const textOrNull = (value: unknown, what: string): string | null => (value === null || value === undefined ? null : toText(value, what));
const iso = (value: unknown, what: string): string => {
  const d = value instanceof Date ? value : typeof value === 'string' ? new Date(value) : null;
  if (d === null || Number.isNaN(d.getTime())) throw new PaymentRowError(`stored ${what} is not a timestamp`);
  return d.toISOString();
};
const oneOf = <T extends string>(value: unknown, allowed: readonly T[], what: string): T => {
  if (typeof value !== 'string' || !(allowed as readonly string[]).includes(value)) throw new PaymentRowError(`stored ${what} is not known`);
  return value as T;
};

const TABLE: Readonly<Record<MoneyKind, string>> = { payout: 'physical_payouts', refund: 'physical_refunds' };

// The columns every read selects, with the round number. `p` is the payout or refund table.
const COLUMNS = (kind: MoneyKind) =>
  `p.id, p.round_id, r.round_number, p.cartela_number, p.amount_santim, p.status, ${kind === 'refund' ? 'p.cause' : 'NULL::text AS cause'},
   p.created_at, p.paid_at, p.paid_by, p.paid_request_id`;

function mapRecord(kind: MoneyKind, r: Record<string, unknown>): PaymentRecord {
  return {
    kind,
    id: toText(r['id'], `${kind} id`),
    roundId: toText(r['round_id'], 'round id'),
    roundNumber: toInt(r['round_number'], 'round number'),
    cartelaNumber: toInt(r['cartela_number'], 'cartela number'),
    amountSantim: toInt(r['amount_santim'], 'amount'),
    status: oneOf(r['status'], MONEY_STATUSES, `${kind} status`),
    cause: kind === 'refund' ? oneOf(r['cause'], REFUND_CAUSES, 'refund cause') : null,
    createdAt: iso(r['created_at'], 'creation time'),
    paidAt: r['paid_at'] === null || r['paid_at'] === undefined ? null : iso(r['paid_at'], 'payment time'),
    paidBy: textOrNull(r['paid_by'], 'payer'),
    paidRequestId: textOrNull(r['paid_request_id'], 'payment request id'),
  };
}

export class PostgresPaymentRepository {
  readonly #db: SqlQueryable;

  constructor(db: SqlQueryable) {
    this.#db = db;
  }

  // The round a record belongs to (no lock): the service locks that round row first, then the record.
  async roundOf(kind: MoneyKind, id: string): Promise<string | null> {
    const res = await this.#db.query(`SELECT round_id FROM ${TABLE[kind]} WHERE id = $1`, [id]);
    const v = res.rows[0]?.['round_id'];
    return v === undefined ? null : toText(v, 'round id');
  }

  // The record, locked FOR UPDATE. Call after the round row lock.
  async lock(kind: MoneyKind, id: string): Promise<PaymentRecord | null> {
    const res = await this.#db.query(
      `SELECT ${COLUMNS(kind)} FROM ${TABLE[kind]} p JOIN physical_rounds r ON r.id = p.round_id WHERE p.id = $1 FOR UPDATE OF p`, [id]);
    const row = res.rows[0];
    return row === undefined ? null : mapRecord(kind, row);
  }

  async find(kind: MoneyKind, id: string): Promise<PaymentRecord | null> {
    const res = await this.#db.query(`SELECT ${COLUMNS(kind)} FROM ${TABLE[kind]} p JOIN physical_rounds r ON r.id = p.round_id WHERE p.id = $1`, [id]);
    const row = res.rows[0];
    return row === undefined ? null : mapRecord(kind, row);
  }

  // Whether a clientRequestId already recorded another record of this kind (the 0019 unique index is the final guard).
  async requestUsed(kind: MoneyKind, requestId: string): Promise<boolean> {
    const res = await this.#db.query(`SELECT 1 FROM ${TABLE[kind]} WHERE paid_request_id = $1`, [requestId]);
    return res.rows.length > 0;
  }

  // pending -> paid. The 0019 guard sets paid_at and paid_tx_id and refuses anything else.
  async markPaid(kind: MoneyKind, p: { readonly id: string; readonly paidBy: string; readonly requestId: string }): Promise<void> {
    await this.#db.query(`UPDATE ${TABLE[kind]} SET status = 'paid', paid_by = $2, paid_request_id = $3 WHERE id = $1 AND status = 'pending'`, [p.id, p.paidBy, p.requestId]);
  }

  // A round's payouts and refunds, ascending by cartela number.
  async ofRound(kind: MoneyKind, roundId: string): Promise<PaymentRecord[]> {
    const res = await this.#db.query(
      `SELECT ${COLUMNS(kind)} FROM ${TABLE[kind]} p JOIN physical_rounds r ON r.id = p.round_id WHERE p.round_id = $1 ORDER BY p.cartela_number`, [roundId]);
    return res.rows.map((row) => mapRecord(kind, row));
  }

  // The Money tab: every pending record, and the newest `paidLimit` paid ones, newest round first.
  async list(kind: MoneyKind, paidLimit: number): Promise<PaymentRecord[]> {
    const res = await this.#db.query(
      `(SELECT ${COLUMNS(kind)} FROM ${TABLE[kind]} p JOIN physical_rounds r ON r.id = p.round_id WHERE p.status = 'pending')
       UNION ALL
       (SELECT ${COLUMNS(kind)} FROM ${TABLE[kind]} p JOIN physical_rounds r ON r.id = p.round_id WHERE p.status = 'paid'
         ORDER BY p.paid_at DESC, p.id LIMIT $1)
       ORDER BY round_number DESC, cartela_number`,
      [paidLimit],
    );
    return res.rows.map((row) => mapRecord(kind, row));
  }

  // Totals over every record of the kind: [count, santim] for pending and for paid.
  async totals(kind: MoneyKind): Promise<{ readonly pendingCount: number; readonly pendingSantim: number; readonly paidCount: number; readonly paidSantim: number }> {
    const res = await this.#db.query(
      `SELECT count(*) FILTER (WHERE status = 'pending') AS pc, coalesce(sum(amount_santim) FILTER (WHERE status = 'pending'), 0) AS ps,
              count(*) FILTER (WHERE status = 'paid') AS dc, coalesce(sum(amount_santim) FILTER (WHERE status = 'paid'), 0) AS ds
         FROM ${TABLE[kind]}`);
    const r = res.rows[0] ?? {};
    return { pendingCount: toInt(r['pc'], 'count'), pendingSantim: toInt(r['ps'], 'sum'), paidCount: toInt(r['dc'], 'count'), paidSantim: toInt(r['ds'], 'sum') };
  }

  // The settlements of won and settled rounds, newest first, at most `limit`.
  async settlements(limit: number): Promise<SettledRoundTotals[]> {
    const res = await this.#db.query(
      `SELECT r.id, r.round_number, r.state, s.pool_santim, s.operator_final_santim, s.winners_pool_santim, s.winner_count, s.per_winner_santim
         FROM physical_settlements s JOIN physical_rounds r ON r.id = s.round_id ORDER BY r.round_number DESC LIMIT $1`, [limit]);
    return res.rows.map((r) => ({
      roundId: toText(r['id'], 'round id'),
      roundNumber: toInt(r['round_number'], 'round number'),
      state: toText(r['state'], 'round state'),
      poolSantim: toInt(r['pool_santim'], 'pool'),
      operatorFinalSantim: toInt(r['operator_final_santim'], 'operator final'),
      winnersPoolSantim: toInt(r['winners_pool_santim'], 'winners pool'),
      winnerCount: toInt(r['winner_count'], 'winner count'),
      perWinnerSantim: toInt(r['per_winner_santim'], 'per-winner share'),
    }));
  }

  // Sum of every settlement: pool and operator final share.
  async settlementTotals(): Promise<{ readonly rounds: number; readonly poolSantim: number; readonly operatorFinalSantim: number; readonly winnersPoolSantim: number }> {
    const res = await this.#db.query(
      `SELECT count(*) AS n, coalesce(sum(pool_santim), 0) AS pool, coalesce(sum(operator_final_santim), 0) AS op, coalesce(sum(winners_pool_santim), 0) AS wp
         FROM physical_settlements`);
    const r = res.rows[0] ?? {};
    return { rounds: toInt(r['n'], 'count'), poolSantim: toInt(r['pool'], 'pool'), operatorFinalSantim: toInt(r['op'], 'operator final'), winnersPoolSantim: toInt(r['wp'], 'winners pool') };
  }
}
