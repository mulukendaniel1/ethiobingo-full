// PostgreSQL access to physical_draws (migrations/0004_physical_draws.sql). SQL and row mapping only: the draw rules are in
// src/domain/draw.ts and the draw service decides. Depends only on SqlQueryable, never on the driver.
//
// Writes must run on a Tx from UnitOfWork.run: migration 0004 refuses the COMMIT of a draw without its own draw.number audit record
// from the same transaction. The insert trigger locks the round row FOR UPDATE; the service takes that lock first itself
// (PostgresRoundRepository.lockById) so the lock order stays round, then draws, then audit. Reads may use the pool.
//
// Hidden data. PostgresDrawRepository never reads ball_order or order_salt: DrawView has no field for them and no statement here
// names them. The one reader that does is PostgresCommittedOrderReader, a separate class for the draw service only, used inside the
// draw transaction after the round lock. It returns a CommittedOrder, whose order and salt are private fields: they cannot be
// serialized, inspected or logged, and the object only answers "does it match the commitment" and "which ball comes next".
// A refused write is replaced by a DrawWriteError, which drops detail ("Failing row contains (...)", "Key (...)=(...)"), where,
// internalQuery and the original error.
import { inspect } from 'node:util';
import { isBall, nextBallFromOrder, verifyReveal, BALL_COUNT, type DrawSource } from '../domain/draw.ts';
import type { SqlQueryable } from './pgTypes.ts';

export interface DrawView {
  readonly id: string;
  readonly roundId: string;
  readonly sequence: number; // 1 for the first ball
  readonly ball: number;
  readonly source: DrawSource;
  readonly drawnBy: string;
  readonly drawnAt: string; // ISO-8601 UTC
}

export interface NewDraw {
  readonly id: string;
  readonly roundId: string;
  readonly sequence: number;
  readonly ball: number;
  readonly source: DrawSource;
  readonly drawnBy: string;
}

// The data a draw service needs from storage. PostgresDrawRepository is the real one; unit tests pass a fake.
export interface DrawStore {
  insertDraw(draw: NewDraw): Promise<DrawView>;
  listDraws(roundId: string): Promise<DrawView[]>; // in sequence order
  countDraws(roundId: string): Promise<number>;
}

// The hidden order of a server drawn round, for the draw service only. null for a manual-keyed round, a round that has not started,
// or no such round.
export interface CommittedOrderReader {
  readCommittedOrder(roundId: string): Promise<CommittedOrder | null>;
}

export class DrawRowError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'DrawRowError';
  }
}

// A refused draw write. Keeps only the SQLSTATE, the constraint and table names and the server message.
export class DrawWriteError extends Error {
  readonly code: string | null;
  readonly constraint: string | null;
  readonly table: string | null;
  constructor(code: string | null, constraint: string | null, table: string | null, message: string) {
    super(message);
    this.name = 'DrawWriteError';
    this.code = code;
    this.constraint = constraint;
    this.table = table;
  }
}

const ERROR_NAME_RE = /^[A-Za-z0-9_]{1,63}$/;
const errorField = (err: unknown, key: string, re: RegExp): string | null => {
  const v = typeof err === 'object' && err !== null ? (err as Record<string, unknown>)[key] : undefined;
  return typeof v === 'string' && re.test(v) ? v : null;
};

// The messages of migration 0004 and of the unique and check constraints hold no hidden value. A message of any other shape (a data
// error such as 22P02 can quote input) is replaced by a generic one.
const SAFE_MESSAGE_RE = /^(physical_draws: |duplicate key value violates unique constraint "|new row for relation "physical_draws" violates check constraint "|insert or update on table "physical_draws" violates foreign key constraint ")/;

export function cleanDrawError(err: unknown): DrawWriteError {
  const code = errorField(err, 'code', /^[0-9A-Z]{5}$/);
  const constraint = errorField(err, 'constraint', ERROR_NAME_RE);
  const table = errorField(err, 'table', ERROR_NAME_RE);
  const raw = err instanceof Error ? err.message : '';
  const message = SAFE_MESSAGE_RE.test(raw) ? raw : `draw refused by the database${code ? ` (SQLSTATE ${code})` : ''}${constraint ? `, constraint ${constraint}` : ''}`;
  return new DrawWriteError(code, constraint, table, message);
}

export const DRAW_COLUMNS = 'id, round_id, seq, ball, source, drawn_by, drawn_at';
const ID_RE = /^[A-Za-z0-9_.:-]{1,64}$/; // physical_draws_id_ck, physical_draws_actor_ck, physical_rounds_id_ck
const HEX64_RE = /^[0-9a-f]{64}$/;

function toInt(value: unknown, what: string): number {
  const n = typeof value === 'string' ? Number(value) : value;
  if (typeof n !== 'number' || !Number.isSafeInteger(n)) throw new DrawRowError(`stored ${what} is not a safe integer`);
  return n;
}

function text(value: unknown, what: string): string {
  if (typeof value !== 'string' || value === '') throw new DrawRowError(`stored ${what} is not text`);
  return value;
}

function sourceOf(value: unknown, what: string): DrawSource {
  if (value !== 'server' && value !== 'keyed') throw new DrawRowError(`stored ${what} is not a draw source`);
  return value;
}

// A stored row is checked, never trusted as is.
export function rowToDraw(row: Record<string, unknown>): DrawView {
  const id = text(row['id'], 'draw id');
  const sequence = toInt(row['seq'], `sequence number of draw ${id}`);
  if (sequence < 1 || sequence > BALL_COUNT) throw new DrawRowError(`stored sequence number of draw ${id} is outside 1 to ${BALL_COUNT}`);
  const ball = toInt(row['ball'], `ball of draw ${id}`);
  if (!isBall(ball)) throw new DrawRowError(`stored ball of draw ${id} is outside 1 to 75`);
  const at = row['drawn_at'];
  const when = at instanceof Date ? at : new Date(String(at));
  if (Number.isNaN(when.getTime())) throw new DrawRowError(`stored draw time of draw ${id} is not a time`);
  return {
    id,
    roundId: text(row['round_id'], `round id of draw ${id}`),
    sequence,
    ball,
    source: sourceOf(row['source'], `source of draw ${id}`),
    drawnBy: text(row['drawn_by'], `actor of draw ${id}`),
    drawnAt: when.toISOString(),
  };
}

// Backstops: callers validate first.
function assertNewDraw(d: NewDraw): void {
  if (typeof d.id !== 'string' || !ID_RE.test(d.id)) throw new RangeError('draw id must be 1 to 64 characters: letters, digits, _ . : -');
  if (typeof d.roundId !== 'string' || !ID_RE.test(d.roundId)) throw new RangeError('round id must be 1 to 64 characters: letters, digits, _ . : -');
  if (!Number.isInteger(d.sequence) || d.sequence < 1 || d.sequence > BALL_COUNT) throw new RangeError(`sequence number must be an integer from 1 to ${BALL_COUNT}`);
  if (!isBall(d.ball)) throw new RangeError('ball must be an integer from 1 to 75');
  if (d.source !== 'server' && d.source !== 'keyed') throw new RangeError('source must be server or keyed');
  if (typeof d.drawnBy !== 'string' || !ID_RE.test(d.drawnBy)) throw new RangeError('actor id must be 1 to 64 characters: letters, digits, _ . : -');
}

export class PostgresDrawRepository implements DrawStore {
  readonly #db: SqlQueryable;

  constructor(db: SqlQueryable) {
    this.#db = db;
  }

  // One ball, one row. The database checks the round (locked FOR UPDATE by the trigger), the state, the source, the sequence number
  // and, for a server drawn round, the committed order, and forces drawn_at and tx_id. Any refusal comes back as a DrawWriteError.
  async insertDraw(d: NewDraw): Promise<DrawView> {
    assertNewDraw(d);
    const res = await this.#db.query(
      `INSERT INTO physical_draws (id, round_id, seq, ball, source, drawn_by)
       VALUES ($1, $2, $3, $4, $5, $6)
       RETURNING ${DRAW_COLUMNS}`,
      [d.id, d.roundId, d.sequence, d.ball, d.source, d.drawnBy],
    ).catch((err: unknown) => {
      throw cleanDrawError(err);
    });
    const row = res.rows[0];
    if (res.rows.length !== 1 || row === undefined) throw new DrawRowError(`the database returned ${res.rows.length} rows for draw ${d.id}`);
    const draw = rowToDraw(row);
    if (draw.id !== d.id || draw.roundId !== d.roundId || draw.sequence !== d.sequence || draw.ball !== d.ball || draw.source !== d.source) {
      throw new DrawRowError(`the database returned a different draw than ${d.id}`);
    }
    return draw;
  }

  // Oldest first: the balls in the order they were drawn. A round holds at most 75 draws, so no limit is needed.
  async listDraws(roundId: string): Promise<DrawView[]> {
    const res = await this.#db.query(`SELECT ${DRAW_COLUMNS} FROM physical_draws WHERE round_id = $1 ORDER BY seq`, [roundId]);
    const draws = res.rows.map(rowToDraw);
    draws.forEach((d, i) => {
      if (d.sequence !== i + 1) throw new DrawRowError(`stored draw history of round ${roundId} has a gap at sequence number ${i + 1}`);
    });
    return draws;
  }

  async countDraws(roundId: string): Promise<number> {
    const res = await this.#db.query('SELECT count(*)::int AS n FROM physical_draws WHERE round_id = $1', [roundId]);
    const n = toInt(res.rows[0]?.['n'], 'draw count');
    if (n < 0 || n > BALL_COUNT) throw new DrawRowError(`draw count is outside 0 to ${BALL_COUNT}`);
    return n;
  }
}

// The committed order of one server drawn round, sealed. The order and the salt are private fields: JSON.stringify, util.inspect,
// String() and the logger see the public commitment only. It answers two questions and nothing else.
export class CommittedOrder {
  readonly #order: readonly number[];
  readonly #salt: string;
  readonly commitment: string;

  constructor(order: readonly number[], salt: string, commitment: string) {
    this.#order = Object.freeze([...order]);
    this.#salt = salt;
    this.commitment = commitment;
  }

  // True when the stored order and salt produce the stored commitment AND that commitment is the one published when the round
  // started (`published`, from the round row the caller locked). Uses verifyReveal from src/domain/draw.ts.
  matches(published: string | null): boolean {
    return published !== null && published === this.commitment && verifyReveal(this.commitment, this.#order, this.#salt);
  }

  // The ball after `drawnCount` drawn balls (nextBallFromOrder from src/domain/draw.ts). null when all 75 are out.
  ballAfter(drawnCount: number): number | null {
    return nextBallFromOrder(this.#order, drawnCount);
  }

  toJSON(): { readonly commitment: string } {
    return { commitment: this.commitment };
  }

  toString(): string {
    return 'CommittedOrder [hidden]';
  }

  [inspect.custom](): string {
    return `CommittedOrder { commitment: '${this.commitment}', order: [hidden], salt: [hidden] }`;
  }
}

// The ball order is sent as text ("12,5,70,..."), so the array's own bounds can never shift an index on the way out.
const ORDER_TEXT_RE = /^[0-9]{1,2}(,[0-9]{1,2}){74}$/;

// For the draw service only, inside the draw transaction after the round lock. Every failure is replaced by a DrawRowError that names
// the round and nothing else: no value read here ever appears in an error.
export class PostgresCommittedOrderReader implements CommittedOrderReader {
  readonly #db: SqlQueryable;

  constructor(db: SqlQueryable) {
    this.#db = db;
  }

  async readCommittedOrder(roundId: string): Promise<CommittedOrder | null> {
    const res = await this.#db.query(
      `SELECT array_to_string(ball_order, ',') AS order_text, order_salt, order_commitment FROM physical_rounds WHERE id = $1`,
      [roundId],
    ).catch(() => {
      throw new DrawRowError(`the committed order of round ${roundId} could not be read`);
    });
    const row = res.rows[0];
    if (row === undefined) return null;
    const orderText = row['order_text'];
    const salt = row['order_salt'];
    const commitment = row['order_commitment'];
    if (orderText === null && salt === null && commitment === null) return null;
    if (typeof orderText !== 'string' || !ORDER_TEXT_RE.test(orderText) || typeof salt !== 'string' || !HEX64_RE.test(salt) || typeof commitment !== 'string' || !HEX64_RE.test(commitment)) {
      throw new DrawRowError(`the committed order of round ${roundId} is malformed`);
    }
    return new CommittedOrder(orderText.split(',').map(Number), salt, commitment);
  }
}
