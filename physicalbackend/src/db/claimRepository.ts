// PostgreSQL access for the informational claim check (W1d, migration 0015 physical_claim_checks). SQL and row mapping only: the
// answer is decideClaim (src/domain/claim.ts) and ClaimService decides what to write.
//
// Every read runs on the check's own transaction, after its round row lock, so it sees every sale, draw and candidate committed
// before it. The insert must run on a Tx from UnitOfWork.run: 0015 recomputes the state, the draw count, the result and the patterns
// on insert and refuses the commit without the matching claim.checked record.
//
// A duplicate (D3: the same cartela at the same draw count) has no row of its own: it is one claim.duplicate audit record naming the
// original check. findDuplicateByRequestId reads it back, so a retried duplicate request is answered without a second record.
import { CLAIM_RESULTS, type ClaimFacts, type ClaimResult } from '../domain/claim.ts';
import { isCanonicalSelection, type PatternId } from '../domain/patterns.ts';
import type { RoundState } from '../domain/roundStateMachine.ts';
import type { SqlQueryable } from './pgTypes.ts';
import { AUDIT_CHAIN_ID } from './postgresAuditStore.ts';

export const CLAIM_DUPLICATE_ACTION = 'claim.duplicate';

export class ClaimRowError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ClaimRowError';
  }
}

export interface ClaimCheckView {
  readonly id: string;
  readonly roundId: string;
  readonly cartelaNumber: number;
  readonly drawCount: number;
  readonly roundState: RoundState;
  readonly result: ClaimResult;
  readonly patterns: readonly PatternId[];
  readonly clientRequestId: string;
  readonly checkedBy: string;
  readonly checkedAt: string; // ISO-8601 UTC
}

export interface NewClaimCheck {
  readonly id: string;
  readonly roundId: string;
  readonly cartelaNumber: number;
  readonly drawCount: number;
  readonly roundState: RoundState;
  readonly result: ClaimResult;
  readonly patterns: readonly PatternId[];
  readonly clientRequestId: string;
  readonly checkedBy: string;
}

// A claim.duplicate record as the replay needs it: who sent it, for which cartela, and the check it was answered with.
export interface ClaimDuplicateView {
  readonly actorId: string;
  readonly cartelaNumber: number;
  readonly claimId: string;
}

// W1e: one check of the round's list, with the number of duplicate attempts recorded against it.
export interface ClaimListRow {
  readonly check: ClaimCheckView;
  readonly duplicates: number;
}

export interface ClaimStore {
  findByRequestId(roundId: string, clientRequestId: string): Promise<ClaimCheckView | null>;
  findAt(roundId: string, cartelaNumber: number, drawCount: number): Promise<ClaimCheckView | null>;
  findById(id: string): Promise<ClaimCheckView | null>;
  findDuplicateByRequestId(roundId: string, clientRequestId: string): Promise<ClaimDuplicateView | null>;
  drawCount(roundId: string): Promise<number>;
  // Registered in the round's deck, sold in the round, and the patterns of its candidate row (null when it is not a candidate).
  facts(roundId: string, deckId: number | null, cartelaNumber: number): Promise<ClaimFacts>;
  insert(c: NewClaimCheck): Promise<ClaimCheckView>;
}

const COLUMNS = 'id, round_id, cartela_number, draw_count, round_state, result, patterns, client_request_id, checked_by, checked_at';
const STATES: readonly string[] = ['drawing', 'paused', 'win_pending', 'won']; // physical_claim_checks_state_ck (W2, 0016: won)

function toInt(value: unknown, what: string): number {
  const n = typeof value === 'string' ? Number(value) : value;
  if (typeof n !== 'number' || !Number.isSafeInteger(n)) throw new ClaimRowError(`stored ${what} is not a safe integer`);
  return n;
}

function toText(value: unknown, what: string): string {
  if (typeof value !== 'string') throw new ClaimRowError(`stored ${what} is not text`);
  return value;
}

function toIso(value: unknown): string {
  const d = value instanceof Date ? value : typeof value === 'string' ? new Date(value) : null;
  if (d === null || Number.isNaN(d.getTime())) throw new ClaimRowError('stored check time is not a timestamp');
  return d.toISOString();
}

function patternsOf(value: unknown, allowEmpty: boolean): PatternId[] {
  if (!Array.isArray(value)) throw new ClaimRowError('stored patterns are not an array');
  if (value.length === 0 && allowEmpty) return [];
  if (!isCanonicalSelection(value)) throw new ClaimRowError('stored patterns are not a pattern selection');
  return [...value] as PatternId[];
}

function toView(row: Record<string, unknown>): ClaimCheckView {
  const state = toText(row['round_state'], 'round state');
  const result = toText(row['result'], 'result');
  if (!STATES.includes(state)) throw new ClaimRowError('stored round state is not a claimable state');
  if (!(CLAIM_RESULTS as readonly string[]).includes(result)) throw new ClaimRowError('stored result is not a claim result');
  return {
    id: toText(row['id'], 'check id'),
    roundId: toText(row['round_id'], 'round id'),
    cartelaNumber: toInt(row['cartela_number'], 'cartela number'),
    drawCount: toInt(row['draw_count'], 'draw count'),
    roundState: state as RoundState,
    result: result as ClaimResult,
    patterns: patternsOf(row['patterns'], true),
    clientRequestId: toText(row['client_request_id'], 'client request id'),
    checkedBy: toText(row['checked_by'], 'checker'),
    checkedAt: toIso(row['checked_at']),
  };
}

export class PostgresClaimRepository implements ClaimStore {
  readonly #db: SqlQueryable;

  constructor(db: SqlQueryable) {
    this.#db = db;
  }

  async #one(where: string, params: readonly unknown[]): Promise<ClaimCheckView | null> {
    const res = await this.#db.query(`SELECT ${COLUMNS} FROM physical_claim_checks WHERE ${where}`, [...params]);
    if (res.rows.length > 1) throw new ClaimRowError(`the database returned ${res.rows.length} checks for one key`);
    return res.rows[0] === undefined ? null : toView(res.rows[0]);
  }

  findByRequestId(roundId: string, clientRequestId: string): Promise<ClaimCheckView | null> {
    return this.#one('round_id = $1 AND client_request_id = $2', [roundId, clientRequestId]);
  }

  findAt(roundId: string, cartelaNumber: number, drawCount: number): Promise<ClaimCheckView | null> {
    return this.#one('round_id = $1 AND cartela_number = $2 AND draw_count = $3', [roundId, cartelaNumber, drawCount]);
  }

  findById(id: string): Promise<ClaimCheckView | null> {
    return this.#one('id = $1', [id]);
  }

  async findDuplicateByRequestId(roundId: string, clientRequestId: string): Promise<ClaimDuplicateView | null> {
    const res = await this.#db.query(
      `SELECT actor_id, payload::jsonb ->> 'cartelaNumber' AS cartela, payload::jsonb ->> 'claimId' AS claim_id FROM physical_audit
        WHERE chain_id = $1 AND action = $2 AND round_id = $3 AND payload::jsonb ->> 'clientRequestId' = $4 ORDER BY seq LIMIT 1`,
      [AUDIT_CHAIN_ID, CLAIM_DUPLICATE_ACTION, roundId, clientRequestId],
    );
    const row = res.rows[0];
    if (row === undefined) return null;
    return { actorId: toText(row['actor_id'], 'audit actor'), cartelaNumber: toInt(row['cartela'], 'duplicate cartela'), claimId: toText(row['claim_id'], 'duplicate claim id') };
  }

  async drawCount(roundId: string): Promise<number> {
    const res = await this.#db.query('SELECT count(*)::int AS n FROM physical_draws WHERE round_id = $1', [roundId]);
    return toInt(res.rows[0]?.['n'], 'draw count');
  }

  async facts(roundId: string, deckId: number | null, cartelaNumber: number): Promise<ClaimFacts> {
    const res = await this.#db.query(
      `SELECT EXISTS (SELECT 1 FROM physical_deck_cartelas WHERE deck_id = $2 AND number = $3) AS registered,
              EXISTS (SELECT 1 FROM physical_sales WHERE round_id = $1 AND cartela_number = $3) AS sold,
              (SELECT patterns FROM physical_win_candidates WHERE round_id = $1 AND cartela_number = $3) AS patterns,
              EXISTS (SELECT 1 FROM physical_wins WHERE round_id = $1 AND cartela_number = $3) AS winner`,
      [roundId, deckId, cartelaNumber],
    );
    const row = res.rows[0];
    if (row === undefined) throw new ClaimRowError('the facts query returned no row');
    return {
      registeredInDeck: row['registered'] === true,
      sold: row['sold'] === true,
      candidatePatterns: row['patterns'] === null || row['patterns'] === undefined ? null : patternsOf(row['patterns'], false),
      winner: row['winner'] === true, // W2 (0016)
    };
  }

  // W1e: the round's newest checks (checked_at descending, then id), each with the number of claim.duplicate records naming it, and
  // how many checks the round has in all. One scan of the round's duplicate records, grouped by the check they name.
  async listForRound(roundId: string, limit: number): Promise<{ readonly checks: readonly ClaimListRow[]; readonly total: number }> {
    if (!Number.isSafeInteger(limit) || limit < 1) throw new RangeError('limit must be a whole number from 1');
    const res = await this.#db.query(
      `WITH d AS (SELECT payload::jsonb ->> 'claimId' AS claim_id, count(*)::int AS n FROM physical_audit
                   WHERE chain_id = $2 AND action = $3 AND round_id = $1 GROUP BY 1)
       SELECT ${COLUMNS.split(', ').map((c) => `c.${c}`).join(', ')}, COALESCE(d.n, 0) AS duplicates
         FROM physical_claim_checks c LEFT JOIN d ON d.claim_id = c.id
        WHERE c.round_id = $1 ORDER BY c.checked_at DESC, c.id DESC LIMIT $4`,
      [roundId, AUDIT_CHAIN_ID, CLAIM_DUPLICATE_ACTION, limit],
    );
    const count = await this.#db.query('SELECT count(*)::int AS n FROM physical_claim_checks WHERE round_id = $1', [roundId]);
    return {
      checks: res.rows.map((r) => ({ check: toView(r), duplicates: toInt(r['duplicates'], 'duplicate count') })),
      total: toInt(count.rows[0]?.['n'], 'check count'),
    };
  }

  async insert(c: NewClaimCheck): Promise<ClaimCheckView> {
    const res = await this.#db.query(
      `INSERT INTO physical_claim_checks (id, round_id, cartela_number, draw_count, round_state, result, patterns, client_request_id, checked_by)
       VALUES ($1, $2, $3, $4, $5, $6, $7::text[], $8, $9) RETURNING ${COLUMNS}`,
      [c.id, c.roundId, c.cartelaNumber, c.drawCount, c.roundState, c.result, [...c.patterns], c.clientRequestId, c.checkedBy],
    );
    if (res.rows.length !== 1 || res.rows[0] === undefined) throw new ClaimRowError(`the database returned ${res.rows.length} rows for check ${c.id}`);
    return toView(res.rows[0]);
  }
}
