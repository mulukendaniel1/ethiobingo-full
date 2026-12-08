// PostgreSQL access to physical_rounds and physical_round_transitions (migrations/0002_physical_game_core.sql). SQL and row mapping only:
// the moves are decided by src/domain/roundStateMachine.ts and src/services/roundService.ts. Depends only on SqlQueryable.
//
// Writes must run on a Tx from UnitOfWork.run: migration 0002 refuses the COMMIT of a round change without its transition row and a
// matching audit record from the same transaction.
//
// Hidden data. ball_order and order_salt are written at start and NEVER read here. Every read selects PUBLIC_COLUMNS, so the secret
// values do not even leave the database through this file. The commitment is public: it is published when the round starts.
// A refused write of a round row is replaced by a RoundWriteError, so the failing row PostgreSQL puts into an error cannot leak them.
//
// Decks (P5-B1, migration 0008). deck_id is the deck the round is played with: set at creation from the active deck, never changed,
// NULL only for rounds created before 0008. The physical_rounds_deck_check trigger refuses a new round that does not carry the
// active deck (constraint physical_rounds_deck_active).
//
// Draw interval (P5-C, migration 0009). draw_interval_ms is copied by the database when an auto round starts (the approved
// auto_draw_interval_ms setting, 2000 ms without one since migration 0010) and never changes. No write in this file sets it; it is only read back.
import { parseDrawMode, type DrawMode } from '../domain/draw.ts';
import { parseRoundState, type RoundCommand, type RoundState } from '../domain/roundStateMachine.ts';
import type { SqlQueryable } from './pgTypes.ts';

export interface RoundView {
  readonly id: string;
  readonly roundNumber: number;
  readonly state: RoundState;
  readonly drawMode: DrawMode;
  readonly priceSantim: number;
  readonly winnersBp: number;
  readonly operatorBp: number;
  readonly playerLimit: number;
  readonly orderCommitment: string | null; // null until a server drawn round starts, always null for manual-keyed
  readonly createdAt: string; // ISO-8601 UTC
  readonly createdBy: string;
  readonly startedAt: string | null;
  readonly endedAt: string | null;
  readonly cancelReason: string | null;
  readonly version: number;
  readonly deckId: number | null; // null only for rounds created before migration 0008
  // P5-C: ms between two automatic draws, fixed at the start of an auto round; null for the other modes, before the start and for
  // rounds started before migration 0009. Always set by rowToRound; optional only so views built by hand elsewhere still type.
  readonly drawIntervalMs?: number | null;
}

export interface RoundTransitionView {
  readonly id: number;
  readonly roundId: string;
  readonly fromState: RoundState | null; // null for create
  readonly toState: RoundState;
  readonly command: RoundCommand | 'create';
  readonly actorId: string;
  readonly at: string;
  readonly reason: string | null;
}

export interface NewRound {
  readonly id: string;
  readonly drawMode: DrawMode;
  readonly priceSantim: number;
  readonly winnersBp: number;
  readonly operatorBp: number;
  readonly playerLimit: number;
  readonly createdBy: string;
  readonly deckId: number | null; // the active deck read under its share lock; null is refused by the database
}

// One state change of one round. The service fills it from the domain decision.
export interface RoundChange {
  readonly id: string;
  readonly fromState: RoundState;
  readonly fromVersion: number;
  readonly toState: RoundState;
  readonly setStarted: boolean; // started_at = now()
  readonly setEnded: boolean; // ended_at = now()
  readonly ballOrder: { readonly order: readonly number[]; readonly salt: string; readonly commitment: string } | null;
  readonly cancelReason: string | null;
}

export interface NewTransition {
  readonly roundId: string;
  readonly fromState: RoundState | null;
  readonly toState: RoundState;
  readonly command: RoundCommand | 'create';
  readonly actorId: string;
  readonly reason: string | null;
}

// The data a round service needs from storage. PostgresRoundRepository is the real one; unit tests pass a fake.
export interface RoundStore {
  insertRound(round: NewRound): Promise<boolean>;
  findLive(): Promise<RoundView | null>;
  findById(id: string): Promise<RoundView | null>;
  lockById(id: string): Promise<RoundView | null>;
  list(opts?: { readonly limit?: number }): Promise<RoundView[]>;
  applyChange(change: RoundChange): Promise<void>;
  insertTransition(t: NewTransition): Promise<void>;
  listTransitions(roundId: string): Promise<RoundTransitionView[]>;
}

export class RoundRowError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'RoundRowError';
  }
}

// A refused write of a round row. PostgreSQL puts the whole failing row into the error's `detail` ("Failing row contains (...)"), and
// for a started round that row holds ball_order and order_salt. So the driver error never leaves this file: it is replaced by this one,
// which keeps only the SQLSTATE, the constraint and table names and the server message. detail, where, internalQuery and the original
// error object (no `cause`) are dropped, so nothing that logs, serializes or returns this error can see the hidden values.
export class RoundWriteError extends Error {
  readonly code: string | null;
  readonly constraint: string | null;
  readonly table: string | null;
  constructor(code: string | null, constraint: string | null, table: string | null, message: string) {
    super(message);
    this.name = 'RoundWriteError';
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

// `secrets` are the values this write carries that must never appear (the salt, the order). The server message of a CHECK or of our
// own trigger never holds row values, but it is checked anyway and replaced if it does.
export function cleanWriteError(err: unknown, secrets: readonly string[] = []): RoundWriteError {
  const code = errorField(err, 'code', /^[0-9A-Z]{5}$/);
  const constraint = errorField(err, 'constraint', ERROR_NAME_RE);
  const table = errorField(err, 'table', ERROR_NAME_RE);
  const raw = err instanceof Error ? err.message : '';
  const leaks = secrets.some((s) => s !== '' && raw.includes(s));
  const message = raw !== '' && !leaks ? raw : `round write refused by the database${code ? ` (SQLSTATE ${code})` : ''}${constraint ? `, constraint ${constraint}` : ''}`;
  return new RoundWriteError(code, constraint, table, message);
}

export const LIVE_STATES: readonly RoundState[] = ['selling', 'drawing', 'paused', 'win_pending', 'won']; // same set as the physical_rounds_one_live index (W1: win_pending from 0014)
export const PUBLIC_COLUMNS =
  'id, round_number, state, draw_mode, price_santim, winners_bp, operator_bp, player_limit, order_commitment, created_at, created_by, started_at, ended_at, cancel_reason, version, deck_id, draw_interval_ms';
const TRANSITION_COLUMNS = 'id, round_id, from_state, to_state, command, actor_id, at, reason';
export const LIST_LIMIT_DEFAULT = 50;
export const LIST_LIMIT_MAX = 200;
const COMMANDS: ReadonlySet<string> = new Set(['create', 'start', 'pause', 'resume', 'cancel', 'detect_win', 'declare_win', 'reject_win', 'settle']);

// BIGINT and INTEGER may come back as strings. Anything that is not a safe integer is refused, never rounded.
function toInt(value: unknown, what: string): number {
  const n = typeof value === 'string' ? Number(value) : value;
  if (typeof n !== 'number' || !Number.isSafeInteger(n)) throw new RoundRowError(`stored ${what} is not a safe integer`);
  return n;
}

function toIso(value: unknown, what: string): string {
  const d = value instanceof Date ? value : new Date(String(value));
  if (Number.isNaN(d.getTime())) throw new RoundRowError(`stored ${what} is not a time`);
  return d.toISOString();
}

const isoOrNull = (value: unknown, what: string): string | null => (value === null || value === undefined ? null : toIso(value, what));
const textOrNull = (value: unknown): string | null => (value === null || value === undefined ? null : String(value));

function stateOf(value: unknown, what: string): RoundState {
  const s = parseRoundState(value);
  if (s === null) throw new RoundRowError(`stored ${what} is not a round state`);
  return s;
}

export function rowToRound(row: Record<string, unknown>): RoundView {
  const drawMode = parseDrawMode(row['draw_mode']);
  if (drawMode === null) throw new RoundRowError('stored draw mode is not a draw mode');
  return {
    id: String(row['id']),
    roundNumber: toInt(row['round_number'], 'round number'),
    state: stateOf(row['state'], 'state'),
    drawMode,
    priceSantim: toInt(row['price_santim'], 'price'),
    winnersBp: toInt(row['winners_bp'], 'winners share'),
    operatorBp: toInt(row['operator_bp'], 'operator share'),
    playerLimit: toInt(row['player_limit'], 'player limit'),
    orderCommitment: textOrNull(row['order_commitment']),
    createdAt: toIso(row['created_at'], 'creation time'),
    createdBy: String(row['created_by']),
    startedAt: isoOrNull(row['started_at'], 'start time'),
    endedAt: isoOrNull(row['ended_at'], 'end time'),
    cancelReason: textOrNull(row['cancel_reason']),
    version: toInt(row['version'], 'version'),
    deckId: row['deck_id'] === null || row['deck_id'] === undefined ? null : toInt(row['deck_id'], 'deck id'),
    drawIntervalMs: row['draw_interval_ms'] === null || row['draw_interval_ms'] === undefined ? null : toInt(row['draw_interval_ms'], 'draw interval'),
  };
}

export function rowToTransition(row: Record<string, unknown>): RoundTransitionView {
  const command = String(row['command']);
  if (!COMMANDS.has(command)) throw new RoundRowError('stored transition command is not a command');
  return {
    id: toInt(row['id'], 'transition id'),
    roundId: String(row['round_id']),
    fromState: row['from_state'] === null || row['from_state'] === undefined ? null : stateOf(row['from_state'], 'from state'),
    toState: stateOf(row['to_state'], 'to state'),
    command: command as RoundTransitionView['command'],
    actorId: String(row['actor_id']),
    at: toIso(row['at'], 'transition time'),
    reason: textOrNull(row['reason']),
  };
}

export class PostgresRoundRepository implements RoundStore {
  readonly #db: SqlQueryable;

  constructor(db: SqlQueryable) {
    this.#db = db;
  }

  // false when another live round exists (the physical_rounds_one_live index). ON CONFLICT DO NOTHING waits for a concurrent creator
  // to end and then skips, so the transaction is never aborted by the race and the caller can say clearly what happened.
  async insertRound(r: NewRound): Promise<boolean> {
    const res = await this.#db.query(
      `INSERT INTO physical_rounds (id, state, draw_mode, price_santim, winners_bp, operator_bp, player_limit, created_by, deck_id)
       VALUES ($1, 'selling', $2, $3, $4, $5, $6, $7, $8)
       ON CONFLICT DO NOTHING
       RETURNING id`,
      [r.id, r.drawMode, r.priceSantim, r.winnersBp, r.operatorBp, r.playerLimit, r.createdBy, r.deckId],
    ).catch((err: unknown) => {
      throw cleanWriteError(err); // a new round holds no hidden values, cleaned anyway so every round write fails the same way
    });
    return res.rows.length === 1;
  }

  async findLive(): Promise<RoundView | null> {
    const res = await this.#db.query(`SELECT ${PUBLIC_COLUMNS} FROM physical_rounds WHERE state = ANY ($1::text[]) ORDER BY round_number DESC LIMIT 1`, [LIVE_STATES]);
    const row = res.rows[0];
    return row ? rowToRound(row) : null;
  }

  async findById(id: string): Promise<RoundView | null> {
    const res = await this.#db.query(`SELECT ${PUBLIC_COLUMNS} FROM physical_rounds WHERE id = $1`, [id]);
    const row = res.rows[0];
    return row ? rowToRound(row) : null;
  }

  // The business row lock of a transition. Taken first, before any change and before the audit lock.
  async lockById(id: string): Promise<RoundView | null> {
    const res = await this.#db.query(`SELECT ${PUBLIC_COLUMNS} FROM physical_rounds WHERE id = $1 FOR UPDATE`, [id]);
    const row = res.rows[0];
    return row ? rowToRound(row) : null;
  }

  // Newest first.
  async list(opts: { readonly limit?: number } = {}): Promise<RoundView[]> {
    const limit = opts.limit ?? LIST_LIMIT_DEFAULT;
    if (!Number.isInteger(limit) || limit < 1 || limit > LIST_LIMIT_MAX) throw new RangeError(`limit must be between 1 and ${LIST_LIMIT_MAX}`);
    const res = await this.#db.query(`SELECT ${PUBLIC_COLUMNS} FROM physical_rounds ORDER BY round_number DESC LIMIT $1`, [limit]);
    return res.rows.map(rowToRound);
  }

  // Guarded by id, version AND state: a row that moved since it was locked is never overwritten. Exactly one row must change.
  // Any refusal comes back as a RoundWriteError (see above): the failing row of a started round holds the order and the salt,
  // including on later updates such as a pause, so every update is cleaned, not only the start.
  async applyChange(c: RoundChange): Promise<void> {
    const secrets = c.ballOrder ? [c.ballOrder.salt, c.ballOrder.order.join(',')] : [];
    const res = await this.#db.query(
      `UPDATE physical_rounds
          SET state = $4,
              version = version + 1,
              started_at = CASE WHEN $5::boolean THEN now() ELSE started_at END,
              ended_at = CASE WHEN $6::boolean THEN now() ELSE ended_at END,
              ball_order = COALESCE($7::smallint[], ball_order),
              order_salt = COALESCE($8::text, order_salt),
              order_commitment = COALESCE($9::text, order_commitment),
              cancel_reason = COALESCE($10::text, cancel_reason)
        WHERE id = $1 AND version = $2 AND state = $3`,
      [
        c.id,
        c.fromVersion,
        c.fromState,
        c.toState,
        c.setStarted,
        c.setEnded,
        c.ballOrder ? [...c.ballOrder.order] : null,
        c.ballOrder?.salt ?? null,
        c.ballOrder?.commitment ?? null,
        c.cancelReason,
      ],
    ).catch((err: unknown) => {
      throw cleanWriteError(err, secrets);
    });
    if (res.rowCount !== 1) throw new RoundRowError(`round ${c.id} changed since it was locked (expected ${c.fromState} version ${c.fromVersion})`);
  }

  async insertTransition(t: NewTransition): Promise<void> {
    await this.#db.query(
      `INSERT INTO physical_round_transitions (round_id, from_state, to_state, command, actor_id, reason) VALUES ($1, $2, $3, $4, $5, $6)`,
      [t.roundId, t.fromState, t.toState, t.command, t.actorId, t.reason],
    );
  }

  // Oldest first: the history in the order it happened.
  async listTransitions(roundId: string): Promise<RoundTransitionView[]> {
    const res = await this.#db.query(`SELECT ${TRANSITION_COLUMNS} FROM physical_round_transitions WHERE round_id = $1 ORDER BY id`, [roundId]);
    return res.rows.map(rowToTransition);
  }
}
