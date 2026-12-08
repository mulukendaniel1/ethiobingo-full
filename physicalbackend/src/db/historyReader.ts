// Reads the complete stored history of rounds for the history validator (src/domain/roundHistory.ts), in batches of rounds, so the
// whole database is never held in memory at once. Meant to run inside a read snapshot (src/db/readSnapshot.ts) so every batch sees
// the same database; it also works inside a UnitOfWork transaction for one locked round (Stage 4G recovery).
//
// Ordering: rounds by round_number; transitions by their explicit version (migration 0005), never by id; draws by seq; audit records
// by audit seq.
// Privacy: the round query does not name ball_order or order_salt. The order is read by a separate query straight into a sealed
// CommittedOrder (the same class the draw service uses); the raw text is not kept. Every failure is a HistoryReadError that names the
// round and the field, never a value read here.
import { CommittedOrder } from './drawRepository.ts';
import type { SqlQueryable } from './pgTypes.ts';
import { parseDrawMode } from '../domain/draw.ts';
import {
  DRAW_AUDIT_ACTION,
  ROUND_AUDIT_ACTIONS,
  validateRoundHistory,
  type HistoryAudit,
  type HistoryCheck,
  type HistoryDraw,
  type HistoryRound,
  type HistoryTransition,
  type RoundHistory,
} from '../domain/roundHistory.ts';

export const HISTORY_BATCH_SIZE = 100;
const BATCH_MAX = 500;

export class HistoryReadError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'HistoryReadError';
  }
}

// Exact time as text (microseconds, UTC), so two equal timestamptz values compare equal as strings.
const ts = (col: string) => `to_char(${col} AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')`;
const ROUND_COLUMNS = `id, round_number, state, draw_mode, version, price_santim, winners_bp, operator_bp, player_limit, order_commitment,
  ${ts('created_at')} AS created_at, ${ts('started_at')} AS started_at, ${ts('ended_at')} AS ended_at, cancel_reason`;
const AUDIT_ACTIONS = [...ROUND_AUDIT_ACTIONS, DRAW_AUDIT_ACTION];
const ID_RE = /^[A-Za-z0-9_.:-]{1,64}$/;
const ORDER_TEXT_RE = /^[0-9]{1,2}(,[0-9]{1,2}){74}$/;
const HEX64_RE = /^[0-9a-f]{64}$/;

function int(v: unknown, roundId: string, what: string): number {
  const n = typeof v === 'string' ? Number(v) : v;
  if (typeof n !== 'number' || !Number.isSafeInteger(n)) throw new HistoryReadError(`the history of round ${roundId} could not be read: ${what} is not an integer`);
  return n;
}
const text = (v: unknown): string | null => (v === null || v === undefined ? null : String(v));
function must(v: unknown, roundId: string, what: string): string {
  if (v === null || v === undefined) throw new HistoryReadError(`the history of round ${roundId} could not be read: ${what} is missing`);
  return String(v);
}

function toRound(r: Record<string, unknown>): HistoryRound {
  const id = String(r['id']);
  if (!ID_RE.test(id)) throw new HistoryReadError('a round id could not be read');
  const drawMode = parseDrawMode(r['draw_mode']);
  if (drawMode === null) throw new HistoryReadError(`the history of round ${id} could not be read: draw mode`);
  return {
    id,
    state: must(r['state'], id, 'state'),
    drawMode,
    version: int(r['version'], id, 'version'),
    priceSantim: int(r['price_santim'], id, 'price'),
    winnersBp: int(r['winners_bp'], id, 'winners share'),
    operatorBp: int(r['operator_bp'], id, 'operator share'),
    playerLimit: int(r['player_limit'], id, 'player limit'),
    orderCommitment: text(r['order_commitment']),
    createdAt: must(r['created_at'], id, 'creation time'),
    startedAt: text(r['started_at']),
    endedAt: text(r['ended_at']),
    cancelReason: text(r['cancel_reason']),
  };
}

function parsePayload(raw: unknown): unknown {
  try {
    return JSON.parse(String(raw));
  } catch {
    return String(raw); // the validator reports a payload that is not an object
  }
}

// One query for a whole batch; rows are grouped by round id and keep the query's order.
function groupBy<T>(rows: Array<Record<string, unknown>>, map: (r: Record<string, unknown>, roundId: string) => T): Map<string, T[]> {
  const out = new Map<string, T[]>();
  for (const r of rows) {
    const id = String(r['round_id']);
    const list = out.get(id) ?? [];
    list.push(map(r, id));
    out.set(id, list);
  }
  return out;
}

export class PostgresHistoryReader {
  readonly #db: SqlQueryable;

  constructor(db: SqlQueryable) {
    this.#db = db;
  }

  // Every round, oldest first, `size` rounds at a time (keyset on round_number, never OFFSET).
  async *batches(size: number = HISTORY_BATCH_SIZE): AsyncGenerator<RoundHistory[]> {
    if (!Number.isSafeInteger(size) || size < 1 || size > BATCH_MAX) throw new HistoryReadError(`batch size must be 1 to ${BATCH_MAX}`);
    let after = 0;
    for (;;) {
      const res = await this.#db.query(`SELECT ${ROUND_COLUMNS} FROM physical_rounds WHERE round_number > $1 ORDER BY round_number LIMIT $2`, [after, size]);
      if (res.rows.length === 0) return;
      const rounds = res.rows.map(toRound);
      after = int(res.rows.at(-1)!['round_number'], rounds.at(-1)!.id, 'round number');
      yield await this.#complete(rounds);
      if (res.rows.length < size) return;
    }
  }

  // One round (for the recovery transaction, after the round row is locked). null when the round does not exist.
  async readRound(roundId: string): Promise<RoundHistory | null> {
    const res = await this.#db.query(`SELECT ${ROUND_COLUMNS} FROM physical_rounds WHERE id = $1`, [roundId]);
    const row = res.rows[0];
    if (row === undefined) return null;
    return (await this.#complete([toRound(row)]))[0]!;
  }

  async #complete(rounds: readonly HistoryRound[]): Promise<RoundHistory[]> {
    const ids = rounds.map((r) => r.id);
    const [tr, dr, ar, orders] = await Promise.all([
      this.#db.query(
        `SELECT round_id, version, from_state, to_state, command, actor_id, ${ts('at')} AS at, reason
           FROM physical_round_transitions WHERE round_id = ANY ($1::text[]) ORDER BY round_id, version`,
        [ids],
      ),
      this.#db.query(`SELECT round_id, id, seq, ball, source, drawn_by FROM physical_draws WHERE round_id = ANY ($1::text[]) ORDER BY round_id, seq`, [ids]),
      this.#db.query(
        `SELECT round_id, seq, action, actor_id, payload FROM physical_audit
          WHERE round_id = ANY ($1::text[]) AND action = ANY ($2::text[]) ORDER BY seq`,
        [ids, AUDIT_ACTIONS],
      ),
      this.#orders(ids),
    ]);
    const transitions = groupBy<HistoryTransition>(tr.rows, (r, id) => ({
      version: int(r['version'], id, 'transition version'),
      fromState: text(r['from_state']),
      toState: must(r['to_state'], id, 'transition state'),
      command: must(r['command'], id, 'transition command'),
      actorId: must(r['actor_id'], id, 'transition actor'),
      at: must(r['at'], id, 'transition time'),
      reason: text(r['reason']),
    }));
    const draws = groupBy<HistoryDraw>(dr.rows, (r, id) => ({
      id: must(r['id'], id, 'draw id'),
      seq: int(r['seq'], id, 'draw seq'),
      ball: int(r['ball'], id, 'ball'),
      source: must(r['source'], id, 'draw source'),
      drawnBy: must(r['drawn_by'], id, 'draw actor'),
    }));
    const audits = groupBy<HistoryAudit>(ar.rows, (r, id) => ({
      seq: int(r['seq'], id, 'audit seq'),
      action: must(r['action'], id, 'audit action'),
      actorId: must(r['actor_id'], id, 'audit actor'),
      payload: parsePayload(r['payload']),
    }));
    return rounds.map((round) => ({
      round,
      transitions: transitions.get(round.id) ?? [],
      draws: draws.get(round.id) ?? [],
      audits: audits.get(round.id) ?? [],
      order: orders.get(round.id) ?? null,
    }));
  }

  // The sealed orders of the batch. The raw values exist only inside this function.
  async #orders(ids: readonly string[]): Promise<Map<string, CommittedOrder | 'malformed'>> {
    const res = await this.#db.query(
      `SELECT id, array_to_string(ball_order, ',') AS order_text, order_salt, order_commitment FROM physical_rounds
        WHERE id = ANY ($1::text[]) AND (ball_order IS NOT NULL OR order_salt IS NOT NULL OR order_commitment IS NOT NULL)`,
      [ids],
    ).catch(() => {
      throw new HistoryReadError('the committed orders of a batch of rounds could not be read');
    });
    const out = new Map<string, CommittedOrder | 'malformed'>();
    for (const r of res.rows) {
      const orderText = r['order_text'];
      const salt = r['order_salt'];
      const commitment = r['order_commitment'];
      if (typeof orderText === 'string' && ORDER_TEXT_RE.test(orderText) && typeof salt === 'string' && HEX64_RE.test(salt)
          && typeof commitment === 'string' && HEX64_RE.test(commitment)) {
        out.set(String(r['id']), new CommittedOrder(orderText.split(',').map(Number), salt, commitment));
      } else {
        out.set(String(r['id']), 'malformed');
      }
    }
    return out;
  }
}

export interface HistoryValidation {
  readonly roundsChecked: number;
  readonly damaged: { readonly roundId: string; readonly check: Exclude<HistoryCheck, { ok: true }> } | null;
}

// Validates every round, batch by batch, and stops at the first damaged one.
export async function validateAllRounds(db: SqlQueryable, opts: { readonly batchSize?: number } = {}): Promise<HistoryValidation> {
  let roundsChecked = 0;
  for await (const batch of new PostgresHistoryReader(db).batches(opts.batchSize ?? HISTORY_BATCH_SIZE)) {
    for (const h of batch) {
      const check = validateRoundHistory(h);
      roundsChecked += 1;
      if (!check.ok) return { roundsChecked, damaged: { roundId: h.round.id, check } };
    }
  }
  return { roundsChecked, damaged: null };
}
