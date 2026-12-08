// PostgreSQL access for the W2 decision tables of migrations 0016 to 0018: wins, the settlement, payouts and refunds. SQL and row
// mapping only: the settlement formula is src/domain/settlement.ts and src/services/winDecisionService.ts decides. Depends only on
// SqlQueryable.
//
// Writes run on a Tx from UnitOfWork.run, after the round row lock and after the round's declare_win / reject_win / cancel
// transition: the insert guards of 0016 to 0018 refuse a row without that transition from the same transaction and actor, and the
// commit checks refuse a decision without all its rows and their exact audit records. Never a player label or a seller (D9).
import { isCanonicalSelection, type PatternId } from '../domain/patterns.ts';
import type { Settlement } from '../domain/settlement.ts';
import type { SqlQueryable } from './pgTypes.ts';

export class MoneyRowError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'MoneyRowError';
  }
}

export const REFUND_CAUSES = ['round_cancelled', 'win_rejected'] as const;
export type RefundCause = (typeof REFUND_CAUSES)[number];
export const MONEY_STATUSES = ['pending', 'paid'] as const;
export type MoneyStatus = (typeof MONEY_STATUSES)[number];

// A candidate with what the confirmation needs: its sale and the fingerprint of its card in the round's deck.
export interface DecisionCandidate {
  readonly cartelaNumber: number;
  readonly drawSeq: number;
  readonly patterns: readonly PatternId[];
  readonly saleId: string;
  readonly fingerprint: string;
}

export interface SaleForRefund {
  readonly saleId: string;
  readonly cartelaNumber: number;
  readonly priceSantim: number;
}

export interface WinView {
  readonly cartelaNumber: number;
  readonly drawSeq: number;
  readonly patterns: readonly PatternId[];
  readonly fingerprint: string;
  readonly declaredAt: string;
}

export interface PayoutView {
  readonly id: string;
  readonly cartelaNumber: number;
  readonly amountSantim: number;
  readonly status: MoneyStatus;
}

export interface RefundView {
  readonly id: string;
  readonly cartelaNumber: number;
  readonly amountSantim: number;
  readonly cause: RefundCause;
  readonly status: MoneyStatus;
}

const toInt = (value: unknown, what: string): number => {
  const n = typeof value === 'string' ? Number(value) : value;
  if (typeof n !== 'number' || !Number.isSafeInteger(n)) throw new MoneyRowError(`stored ${what} is not a safe integer`);
  return n;
};
const toText = (value: unknown, what: string): string => {
  if (typeof value !== 'string') throw new MoneyRowError(`stored ${what} is not text`);
  return value;
};
const patternsOf = (value: unknown): PatternId[] => {
  if (!Array.isArray(value) || !isCanonicalSelection(value)) throw new MoneyRowError('stored patterns are not a pattern selection');
  return [...value] as PatternId[];
};
const iso = (value: unknown, what: string): string => {
  const d = value instanceof Date ? value : typeof value === 'string' ? new Date(value) : null;
  if (d === null || Number.isNaN(d.getTime())) throw new MoneyRowError(`stored ${what} is not a timestamp`);
  return d.toISOString();
};
const oneOf = <T extends string>(value: unknown, allowed: readonly T[], what: string): T => {
  if (typeof value !== 'string' || !(allowed as readonly string[]).includes(value)) throw new MoneyRowError(`stored ${what} is not known`);
  return value as T;
};

export class PostgresMoneyRepository {
  readonly #db: SqlQueryable;

  constructor(db: SqlQueryable) {
    this.#db = db;
  }

  // The round's candidates with their sale and card fingerprint, ascending by cartela number.
  async decisionCandidates(roundId: string): Promise<DecisionCandidate[]> {
    const res = await this.#db.query(
      `SELECT w.cartela_number, w.draw_seq, w.patterns, s.id AS sale_id, c.fingerprint
         FROM physical_win_candidates w
         JOIN physical_sales s ON s.round_id = w.round_id AND s.cartela_number = w.cartela_number
         JOIN physical_rounds r ON r.id = w.round_id
         JOIN physical_cards c ON c.deck_id = r.deck_id AND c.number = w.cartela_number
        WHERE w.round_id = $1 ORDER BY w.cartela_number`,
      [roundId],
    );
    return res.rows.map((r) => ({
      cartelaNumber: toInt(r['cartela_number'], 'cartela number'),
      drawSeq: toInt(r['draw_seq'], 'draw sequence'),
      patterns: patternsOf(r['patterns']),
      saleId: toText(r['sale_id'], 'sale id'),
      fingerprint: toText(r['fingerprint'], 'fingerprint'),
    }));
  }

  // Every sale of the round, ascending by cartela number: what a cancellation refunds.
  async salesForRefund(roundId: string): Promise<SaleForRefund[]> {
    const res = await this.#db.query(`SELECT id, cartela_number, price_santim FROM physical_sales WHERE round_id = $1 ORDER BY cartela_number`, [roundId]);
    return res.rows.map((r) => ({ saleId: toText(r['id'], 'sale id'), cartelaNumber: toInt(r['cartela_number'], 'cartela number'), priceSantim: toInt(r['price_santim'], 'price') }));
  }

  async insertWin(w: { readonly roundId: string; readonly candidate: DecisionCandidate; readonly declaredBy: string }): Promise<void> {
    await this.#db.query(
      `INSERT INTO physical_wins (round_id, cartela_number, sale_id, draw_seq, patterns, fingerprint, declared_by) VALUES ($1, $2, $3, $4, $5::text[], $6, $7)`,
      [w.roundId, w.candidate.cartelaNumber, w.candidate.saleId, w.candidate.drawSeq, [...w.candidate.patterns], w.candidate.fingerprint, w.declaredBy],
    );
  }

  async insertSettlement(roundId: string, s: Settlement, computedBy: string): Promise<void> {
    await this.#db.query(
      `INSERT INTO physical_settlements (round_id, pool_santim, operator_bp, operator_base_santim, winners_pool_santim, winner_count, per_winner_santim,
         leftover_santim, operator_final_santim, computed_by) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)`,
      [roundId, s.poolSantim, s.operatorBp, s.operatorBaseSantim, s.winnersPoolSantim, s.winnerCount, s.perWinnerSantim, s.leftoverSantim, s.operatorFinalSantim, computedBy],
    );
  }

  async insertPayout(p: { readonly id: string; readonly roundId: string; readonly cartelaNumber: number; readonly amountSantim: number; readonly createdBy: string }): Promise<void> {
    await this.#db.query(
      `INSERT INTO physical_payouts (id, round_id, cartela_number, amount_santim, created_by) VALUES ($1, $2, $3, $4, $5)`,
      [p.id, p.roundId, p.cartelaNumber, p.amountSantim, p.createdBy],
    );
  }

  async insertRefund(r: { readonly id: string; readonly roundId: string; readonly sale: SaleForRefund; readonly cause: RefundCause; readonly createdBy: string }): Promise<void> {
    await this.#db.query(
      `INSERT INTO physical_refunds (id, round_id, sale_id, cartela_number, amount_santim, cause, created_by) VALUES ($1, $2, $3, $4, $5, $6, $7)`,
      [r.id, r.roundId, r.sale.saleId, r.sale.cartelaNumber, r.sale.priceSantim, r.cause, r.createdBy],
    );
  }

  async wins(roundId: string): Promise<WinView[]> {
    const res = await this.#db.query(`SELECT cartela_number, draw_seq, patterns, fingerprint, declared_at FROM physical_wins WHERE round_id = $1 ORDER BY cartela_number`, [roundId]);
    return res.rows.map((r) => ({
      cartelaNumber: toInt(r['cartela_number'], 'cartela number'),
      drawSeq: toInt(r['draw_seq'], 'draw sequence'),
      patterns: patternsOf(r['patterns']),
      fingerprint: toText(r['fingerprint'], 'fingerprint'),
      declaredAt: iso(r['declared_at'], 'declaration time'),
    }));
  }

  async settlement(roundId: string): Promise<Settlement | null> {
    const res = await this.#db.query(
      `SELECT pool_santim, operator_bp, operator_base_santim, winners_pool_santim, winner_count, per_winner_santim, leftover_santim, operator_final_santim
         FROM physical_settlements WHERE round_id = $1`, [roundId]);
    const r = res.rows[0];
    if (r === undefined) return null;
    return {
      poolSantim: toInt(r['pool_santim'], 'pool'),
      operatorBp: toInt(r['operator_bp'], 'operator share'),
      operatorBaseSantim: toInt(r['operator_base_santim'], 'operator base'),
      winnersPoolSantim: toInt(r['winners_pool_santim'], 'winners pool'),
      winnerCount: toInt(r['winner_count'], 'winner count'),
      perWinnerSantim: toInt(r['per_winner_santim'], 'per-winner share'),
      leftoverSantim: toInt(r['leftover_santim'], 'leftover'),
      operatorFinalSantim: toInt(r['operator_final_santim'], 'operator final'),
    };
  }

  async payouts(roundId: string): Promise<PayoutView[]> {
    const res = await this.#db.query(`SELECT id, cartela_number, amount_santim, status FROM physical_payouts WHERE round_id = $1 ORDER BY cartela_number`, [roundId]);
    return res.rows.map((r) => ({ id: toText(r['id'], 'payout id'), cartelaNumber: toInt(r['cartela_number'], 'cartela number'), amountSantim: toInt(r['amount_santim'], 'amount'), status: oneOf(r['status'], MONEY_STATUSES, 'payout status') }));
  }

  async refunds(roundId: string): Promise<RefundView[]> {
    const res = await this.#db.query(`SELECT id, cartela_number, amount_santim, cause, status FROM physical_refunds WHERE round_id = $1 ORDER BY cartela_number`, [roundId]);
    return res.rows.map((r) => ({
      id: toText(r['id'], 'refund id'),
      cartelaNumber: toInt(r['cartela_number'], 'cartela number'),
      amountSantim: toInt(r['amount_santim'], 'amount'),
      cause: oneOf(r['cause'], REFUND_CAUSES, 'refund cause'),
      status: oneOf(r['status'], MONEY_STATUSES, 'refund status'),
    }));
  }
}
