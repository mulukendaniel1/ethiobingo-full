// Reads for the live event hub (Stage 4K-a). SELECT and WITH only, written to run inside a read snapshot (src/db/readSnapshot.ts).
//   highWater()     the newest audit seq
//   after()         the audit records after a seq, up to the first gap, with the event actions mapped to AuditEventRow
//   liveSnapshot()  the live round and its drawn balls, for game.snapshot (reusing the round and draw repositories)
// What is never selected: actor, hash, previous hash, session, and any hidden round column (ball order, salt). The payload is read
// as text and only src/realtime/auditEvents.ts looks inside it, field by named field.
import type { AuditEventRow } from '../realtime/auditEvents.ts';
import { EVENT_AUDIT_ACTIONS } from '../realtime/auditEvents.ts';
import type { DrawMode } from '../domain/draw.ts';
import type { RoundState } from '../domain/roundStateMachine.ts';
import { PostgresDrawRepository } from './drawRepository.ts';
import type { SqlPool, SqlQueryable } from './pgTypes.ts';
import { AUDIT_CHAIN_ID as CHAIN } from './postgresAuditStore.ts';
import { readSnapshot } from './readSnapshot.ts';
import { PostgresRoundRepository } from './roundRepository.ts';

export class EventRowError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'EventRowError';
  }
}

// A text[] column as pg returns it; anything else is an empty list (the event then carries no patterns, see auditEvents.ts).
function patternList(value: unknown): string[] {
  return Array.isArray(value) && value.every((p) => typeof p === 'string') ? [...(value as string[])] : [];
}

function seqOf(value: unknown): number {
  const n = typeof value === 'string' ? Number(value) : value;
  if (typeof n !== 'number' || !Number.isSafeInteger(n) || n < 0) throw new EventRowError('stored audit seq is not a safe whole number');
  return n;
}

export interface AfterResult {
  readonly upTo: number; // every record up to here was read; the cursor may move here
  readonly gapAfter: number | null; // the records stop at a hole after this seq (never expected, see auditEvents.ts)
  readonly scanned: number; // records looked at (of any action)
  readonly rows: readonly AuditEventRow[]; // event actions only, ascending
}

export interface LiveSnapshotData {
  readonly round: { readonly roundId: string; readonly state: RoundState; readonly drawMode: DrawMode } | null;
  readonly drawnNumbers: readonly number[]; // in draw order, drawn balls only
  readonly winners?: readonly number[]; // P5-I: a won round only: its confirmed winning cartela numbers, ascending
  readonly winnerPatterns?: readonly (readonly string[])[]; // D1: each winner's winning patterns, in the order of winners
}

export class PostgresEventReader {
  readonly #db: SqlQueryable;
  constructor(db: SqlQueryable) {
    this.#db = db;
  }

  async highWater(): Promise<number> {
    const res = await this.#db.query('SELECT coalesce(max(seq), 0)::bigint AS n FROM physical_audit WHERE chain_id = $1', [CHAIN]);
    return seqOf(res.rows[0]?.['n']);
  }

  // At most `limit` records after `cursor`. Stops before the first missing seq.
  async after(cursor: number, limit: number): Promise<AfterResult> {
    const seqs = (await this.#db.query(
      'SELECT seq FROM physical_audit WHERE chain_id = $1 AND seq > $2 ORDER BY seq LIMIT $3',
      [CHAIN, String(cursor), limit],
    )).rows.map((r) => seqOf(r['seq']));
    let upTo = cursor;
    for (const s of seqs) {
      if (s !== upTo + 1) break;
      upTo = s;
    }
    const gapAfter = seqs.length > 0 && upTo < seqs[seqs.length - 1]! ? upTo : null;
    if (upTo === cursor) return { upTo, gapAfter, scanned: 0, rows: [] };

    // The batch, then the running draw and sale counts of each round in it, over that round's records up to the end of the batch.
    const res = await this.#db.query(
      `WITH batch AS (
         SELECT seq, at, action, round_id, payload FROM physical_audit
         WHERE chain_id = $1 AND seq > $2 AND seq <= $3 AND action = ANY ($4::text[])
       ),
       counted AS (
         SELECT a.seq,
                count(*) FILTER (WHERE a.action = 'draw.number') OVER w AS drawn,
                count(*) FILTER (WHERE a.action = 'sale.created') OVER w AS sold
         FROM physical_audit a
         WHERE a.chain_id = $1 AND a.seq <= $3 AND a.round_id IN (SELECT DISTINCT round_id FROM batch WHERE round_id IS NOT NULL)
         WINDOW w AS (PARTITION BY a.round_id ORDER BY a.seq ROWS UNBOUNDED PRECEDING)
       )
       SELECT b.seq, b.at, b.action, b.round_id, b.payload, r.draw_mode, coalesce(c.drawn, 0)::int AS drawn, coalesce(c.sold, 0)::int AS sold
       FROM batch b
       LEFT JOIN counted c ON c.seq = b.seq
       LEFT JOIN physical_rounds r ON r.id = b.round_id
       ORDER BY b.seq`,
      [CHAIN, String(cursor), String(upTo), [...EVENT_AUDIT_ACTIONS]],
    );
    const rows = res.rows.map((r): AuditEventRow => ({
      seq: seqOf(r['seq']),
      at: String(r['at']),
      action: String(r['action']),
      roundId: r['round_id'] === null || r['round_id'] === undefined ? null : String(r['round_id']),
      payload: String(r['payload']),
      drawMode: r['draw_mode'] === null || r['draw_mode'] === undefined ? null : String(r['draw_mode']),
      drawnCount: Number(r['drawn']),
      soldCount: Number(r['sold']),
    }));
    // Owner decision D1: the winning patterns of a confirmation. physical_wins is written in the confirmation's own transaction
    // (0016), so a win.determined record means the table exists and its rows are in this snapshot. Cartela numbers and patterns,
    // and (plan v4, owner decision 2026-12-09) each win's sale label for the operator stream: projectForTv never passes it to the TV.
    const won = [...new Set(rows.filter((r) => r.action === 'win.determined' && r.roundId !== null).map((r) => r.roundId as string))];
    if (won.length === 0) return { upTo, gapAfter, scanned: upTo - cursor, rows };
    const wins = (await this.#db.query(
      `SELECT w.round_id, w.cartela_number, w.patterns, s.player_label AS label FROM physical_wins w JOIN physical_sales s ON s.id = w.sale_id
        WHERE w.round_id = ANY ($1::text[]) ORDER BY w.round_id, w.cartela_number`,
      [won],
    )).rows;
    const winsOf = (roundId: string) => wins.filter((w) => String(w['round_id']) === roundId)
      .map((w) => ({ cartela: Number(w['cartela_number']), patterns: patternList(w['patterns']), ...(typeof w['label'] === 'string' ? { playerLabel: w['label'] } : {}) }));
    return { upTo, gapAfter, scanned: upTo - cursor, rows: rows.map((r) => (r.action === 'win.determined' && r.roundId !== null ? { ...r, wins: winsOf(r.roundId) } : r)) };
  }

  async liveSnapshot(): Promise<LiveSnapshotData> {
    const round = await new PostgresRoundRepository(this.#db).findLive();
    if (round === null) return { round: null, drawnNumbers: [] };
    const draws = await new PostgresDrawRepository(this.#db).listDraws(round.id);
    const base = { round: { roundId: round.id, state: round.state, drawMode: round.drawMode }, drawnNumbers: draws.map((d) => d.ball) };
    if (round.state !== 'won') return base;
    // P5-I: the confirmed wins (written only by the main admin's confirmation, 0016). A schema before 0016 has no wins table: no
    // winners. Only the cartela numbers and (owner decision D1) their winning patterns are selected, never the sale, fingerprint or
    // who declared them.
    const has = await this.#db.query(`SELECT to_regclass('physical_wins') IS NOT NULL AS ok`);
    if (has.rows[0]?.['ok'] !== true) return base;
    const wins = await this.#db.query(`SELECT cartela_number, patterns FROM physical_wins WHERE round_id = $1 ORDER BY cartela_number`, [round.id]);
    return wins.rows.length === 0 ? base : { ...base, winners: wins.rows.map((r) => Number(r['cartela_number'])), winnerPatterns: wins.rows.map((r) => patternList(r['patterns'])) };
  }
}

// The hub's read function: each call is one REPEATABLE READ READ ONLY snapshot.
export function snapshotEventReads(pool: SqlPool) {
  return <T>(fn: (r: PostgresEventReader) => Promise<T>): Promise<T> => readSnapshot(pool, (q) => fn(new PostgresEventReader(q)));
}
