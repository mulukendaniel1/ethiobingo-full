// PostgreSQL access for the winner detection of migration 0015 (physical_win_candidates). SQL and row mapping only: the detection is
// src/domain/winDetection.ts and the draw service decides. Depends only on SqlQueryable.
//
// Reads run on the draw's own transaction, after its round row lock, so they see every sale and draw committed before it. Writes must
// run on a Tx from UnitOfWork.run: 0015 recomputes at COMMIT which sold cards the draw completed and refuses any other candidate rows,
// a missing or extra detection, and a win.detected record that does not name exactly this draw and these cartelas.
import { isCanonicalSelection, type PatternId } from '../domain/patterns.ts';
import type { SoldCard, WinCandidate } from '../domain/winDetection.ts';
import type { SqlQueryable } from './pgTypes.ts';

export class WinRowError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'WinRowError';
  }
}

// What the draw service needs for the detection. PostgresWinRepository is the real one; unit tests pass a fake.
export interface WinStore {
  // The sold cards of a round with their cells from the round's deck, ascending by cartela number.
  soldCards(roundId: string, deckId: number): Promise<SoldCard[]>;
  // The round's pattern selection (its latest revision), or null when it has none.
  selection(roundId: string): Promise<readonly PatternId[] | null>;
  insertCandidates(roundId: string, drawSeq: number, candidates: readonly WinCandidate[]): Promise<void>;
}

// A candidate as stored, for the readers (claim check, dashboard).
export interface WinCandidateView {
  readonly cartelaNumber: number;
  readonly drawSeq: number;
  readonly patterns: readonly PatternId[];
}

function toInt(value: unknown, what: string): number {
  const n = typeof value === 'string' ? Number(value) : value;
  if (typeof n !== 'number' || !Number.isSafeInteger(n)) throw new WinRowError(`stored ${what} is not a safe integer`);
  return n;
}

function patternsOf(value: unknown, what: string): PatternId[] {
  if (!Array.isArray(value) || !isCanonicalSelection(value)) throw new WinRowError(`stored ${what} is not a pattern selection`);
  return [...value] as PatternId[];
}

function cellsOf(value: unknown): number[] {
  if (!Array.isArray(value) || value.length !== 24) throw new WinRowError('stored card cells are not 24 numbers');
  return value.map((v) => toInt(v, 'card cell'));
}

export class PostgresWinRepository implements WinStore {
  readonly #db: SqlQueryable;

  constructor(db: SqlQueryable) {
    this.#db = db;
  }

  async soldCards(roundId: string, deckId: number): Promise<SoldCard[]> {
    const res = await this.#db.query(
      `SELECT s.cartela_number, c.cells FROM physical_sales s JOIN physical_cards c ON c.deck_id = $2 AND c.number = s.cartela_number
        WHERE s.round_id = $1 ORDER BY s.cartela_number`,
      [roundId, deckId],
    );
    const sold = await this.#db.query(`SELECT count(*)::int AS n FROM physical_sales WHERE round_id = $1`, [roundId]);
    if (toInt(sold.rows[0]?.['n'], 'sale count') !== res.rows.length) throw new WinRowError(`a sold cartela of round ${roundId} has no card in deck ${deckId}`);
    return res.rows.map((r) => ({ cartelaNumber: toInt(r['cartela_number'], 'cartela number'), cells: cellsOf(r['cells']) }));
  }

  async selection(roundId: string): Promise<readonly PatternId[] | null> {
    const res = await this.#db.query(`SELECT patterns FROM physical_round_patterns WHERE round_id = $1 ORDER BY revision DESC LIMIT 1`, [roundId]);
    const row = res.rows[0];
    return row === undefined ? null : patternsOf(row['patterns'], 'pattern selection');
  }

  async insertCandidates(roundId: string, drawSeq: number, candidates: readonly WinCandidate[]): Promise<void> {
    for (const c of candidates) {
      await this.#db.query(
        `INSERT INTO physical_win_candidates (round_id, cartela_number, draw_seq, patterns) VALUES ($1, $2, $3, $4::text[])`,
        [roundId, c.cartelaNumber, drawSeq, [...c.patterns]],
      );
    }
  }

  // Every candidate of a round, ascending by cartela number (W1d, W1e readers).
  async candidates(roundId: string): Promise<WinCandidateView[]> {
    const res = await this.#db.query(
      `SELECT cartela_number, draw_seq, patterns FROM physical_win_candidates WHERE round_id = $1 ORDER BY cartela_number`, [roundId]);
    return res.rows.map((r) => ({ cartelaNumber: toInt(r['cartela_number'], 'cartela number'), drawSeq: toInt(r['draw_seq'], 'draw sequence'), patterns: patternsOf(r['patterns'], 'candidate patterns') }));
  }

  // W1e: the round's detected win for the dashboard, or null when no draw completed a sold card: the completing draw (0015 makes
  // every candidate of a round share one draw_seq), its ball, when it was detected, and the candidates ascending by cartela number.
  async detection(roundId: string): Promise<WinDetectionView | null> {
    const res = await this.#db.query(
      `SELECT w.cartela_number, w.draw_seq, w.patterns, w.detected_at, d.ball FROM physical_win_candidates w
         JOIN physical_draws d ON d.round_id = w.round_id AND d.seq = w.draw_seq
        WHERE w.round_id = $1 ORDER BY w.cartela_number`,
      [roundId],
    );
    const first = res.rows[0];
    if (first === undefined) return null;
    const drawSeq = toInt(first['draw_seq'], 'draw sequence');
    const ball = toInt(first['ball'], 'ball');
    const candidates = res.rows.map((r) => {
      if (toInt(r['draw_seq'], 'draw sequence') !== drawSeq || toInt(r['ball'], 'ball') !== ball) throw new WinRowError(`the candidates of round ${roundId} name more than one draw`);
      return { cartelaNumber: toInt(r['cartela_number'], 'cartela number'), drawSeq, patterns: patternsOf(r['patterns'], 'candidate patterns') };
    });
    const at = first['detected_at'];
    const detectedAt = at instanceof Date ? at : typeof at === 'string' ? new Date(at) : null;
    if (detectedAt === null || Number.isNaN(detectedAt.getTime())) throw new WinRowError('stored detection time is not a timestamp');
    return { drawSeq, ball, detectedAt: detectedAt.toISOString(), candidates };
  }
}

// W1e: a round's detected win as the dashboard reads it. Numbers and patterns only, never a player or a seller (D9).
export interface WinDetectionView {
  readonly drawSeq: number; // the completing draw
  readonly ball: number;
  readonly detectedAt: string; // ISO-8601 UTC
  readonly candidates: readonly WinCandidateView[];
}
