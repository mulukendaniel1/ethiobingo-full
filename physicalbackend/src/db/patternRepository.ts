// PostgreSQL access to the pattern selections of migration 0009 (physical_round_patterns). SQL and row mapping only: the patterns
// are defined in src/domain/patterns.ts and src/services/patternService.ts decides. Depends only on SqlQueryable.
//
// A selection is a list of revisions per round; the current one is the highest revision. Writes must run on a Tx from UnitOfWork.run:
// migration 0009 locks the round row, requires the round to be selling and the revision to be the next one, and refuses the COMMIT of
// a revision without its round.patterns.set audit record from the same transaction.
import { isCanonicalSelection, type PatternId } from '../domain/patterns.ts';
import type { SqlQueryable } from './pgTypes.ts';

export interface PatternRevisionView {
  readonly roundId: string;
  readonly revision: number; // 1 for the first save
  readonly patterns: readonly PatternId[]; // canonical order
  readonly setBy: string;
  readonly setAt: string; // ISO-8601 UTC
  readonly clientRequestId: string;
}

// The selection of the most recent earlier round that has one (the main admin's editor offers it as a starting point, never saved).
export interface PreviousSelection {
  readonly roundNumber: number;
  readonly patterns: readonly PatternId[];
}

export interface NewPatternRevision {
  readonly roundId: string;
  readonly revision: number;
  readonly patterns: readonly PatternId[];
  readonly setBy: string;
  readonly clientRequestId: string;
}

// The data the pattern service needs from storage. PostgresPatternRepository is the real one; unit tests pass a fake.
export interface PatternStore {
  current(roundId: string): Promise<PatternRevisionView | null>;
  findByRequest(clientRequestId: string): Promise<PatternRevisionView | null>;
  previousSelection(roundId: string): Promise<PreviousSelection | null>;
  insert(r: NewPatternRevision): Promise<void>;
}

export class PatternRowError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'PatternRowError';
  }
}

const COLUMNS = 'round_id, revision, patterns, set_by, set_at, client_request_id';

function toInt(value: unknown, what: string): number {
  const n = typeof value === 'string' ? Number(value) : value;
  if (typeof n !== 'number' || !Number.isSafeInteger(n)) throw new PatternRowError(`stored ${what} is not a safe integer`);
  return n;
}

function toPatterns(value: unknown): readonly PatternId[] {
  if (!isCanonicalSelection(value)) throw new PatternRowError('stored patterns are not a valid selection');
  return [...value];
}

function rowToRevision(row: Record<string, unknown>): PatternRevisionView {
  const at = row['set_at'] instanceof Date ? (row['set_at'] as Date) : new Date(String(row['set_at']));
  if (Number.isNaN(at.getTime())) throw new PatternRowError('stored set time is not a time');
  return {
    roundId: String(row['round_id']),
    revision: toInt(row['revision'], 'revision'),
    patterns: toPatterns(row['patterns']),
    setBy: String(row['set_by']),
    setAt: at.toISOString(),
    clientRequestId: String(row['client_request_id']),
  };
}

export class PostgresPatternRepository implements PatternStore {
  readonly #db: SqlQueryable;

  constructor(db: SqlQueryable) {
    this.#db = db;
  }

  async current(roundId: string): Promise<PatternRevisionView | null> {
    const res = await this.#db.query(`SELECT ${COLUMNS} FROM physical_round_patterns WHERE round_id = $1 ORDER BY revision DESC LIMIT 1`, [roundId]);
    const row = res.rows[0];
    return row ? rowToRevision(row) : null;
  }

  async findByRequest(clientRequestId: string): Promise<PatternRevisionView | null> {
    const res = await this.#db.query(`SELECT ${COLUMNS} FROM physical_round_patterns WHERE client_request_id = $1`, [clientRequestId]);
    const row = res.rows[0];
    return row ? rowToRevision(row) : null;
  }

  // The current selection of the latest round numbered below this one that has a selection. null when there is none, or when the
  // round does not exist.
  async previousSelection(roundId: string): Promise<PreviousSelection | null> {
    const res = await this.#db.query(
      `SELECT r.round_number, p.patterns
         FROM physical_rounds cur
         JOIN physical_rounds r ON r.round_number < cur.round_number
         JOIN LATERAL (SELECT patterns FROM physical_round_patterns WHERE round_id = r.id ORDER BY revision DESC LIMIT 1) p ON true
        WHERE cur.id = $1
        ORDER BY r.round_number DESC
        LIMIT 1`,
      [roundId],
    );
    const row = res.rows[0];
    return row ? { roundNumber: toInt(row['round_number'], 'round number'), patterns: toPatterns(row['patterns']) } : null;
  }

  // Refusals reach the caller: 23505 on physical_round_patterns_request_uq (the request id was used), 23514 from the 0009 guard
  // (physical_round_patterns_locked, physical_round_patterns_next_revision) or a CHECK.
  async insert(r: NewPatternRevision): Promise<void> {
    await this.#db.query(
      `INSERT INTO physical_round_patterns (round_id, revision, patterns, set_by, client_request_id) VALUES ($1, $2, $3::text[], $4, $5)`,
      [r.roundId, r.revision, [...r.patterns], r.setBy, r.clientRequestId],
    );
  }
}

// Whether a round has a pattern selection. RoundService.start asks this on the locked round row (patterns_not_set); migration 0009
// refuses a start without one anyway (physical_rounds_patterns_required).
export interface PatternSelectionCheck {
  hasSelection(db: SqlQueryable, roundId: string): Promise<boolean>;
}

export const postgresPatternSelection: PatternSelectionCheck = {
  async hasSelection(db, roundId) {
    const res = await db.query('SELECT EXISTS (SELECT 1 FROM physical_round_patterns WHERE round_id = $1) AS present', [roundId]);
    return res.rows[0]?.['present'] === true;
  },
};
