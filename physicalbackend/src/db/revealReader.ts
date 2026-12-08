// P5-J: the ball-order reveal of an ENDED round (owner decision D4, 2026-12-08). Read only.
//
// Hidden data. Besides PostgresCommittedOrderReader (src/db/drawRepository.ts, the draw service's sealed reader), this is the one
// reader of ball_order and order_salt, and only for a round that has ended (won, settled or cancelled) and was drawn by the server
// (auto or manual-server). The WHERE clause decides that in the same statement, so the order of a live round never leaves the
// database through this file, whatever the caller checked before. A manual-keyed round has no order; a round cancelled before its
// start has none either. Both give null.
import { DRAW_MODES, type DrawMode } from '../domain/draw.ts';
import type { SqlQueryable } from './pgTypes.ts';

export const ENDED_STATES = ['won', 'settled', 'cancelled'] as const;
export const SERVER_DRAWN_MODES: readonly DrawMode[] = DRAW_MODES.filter((m) => m !== 'manual-keyed');

export interface EndedOrder {
  readonly roundId: string;
  readonly order: readonly number[]; // the 75 balls in the order committed at the start
  readonly salt: string;
  readonly commitment: string;
}

export class RevealRowError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'RevealRowError';
  }
}

export class PostgresRevealReader {
  readonly #db: SqlQueryable;

  constructor(db: SqlQueryable) {
    this.#db = db;
  }

  async readEndedOrder(roundId: string): Promise<EndedOrder | null> {
    const res = await this.#db.query(
      `SELECT array_to_string(ball_order, ',') AS order_text, order_salt, order_commitment FROM physical_rounds
        WHERE id = $1 AND state = ANY ($2::text[]) AND draw_mode = ANY ($3::text[]) AND ball_order IS NOT NULL`,
      [roundId, [...ENDED_STATES], [...SERVER_DRAWN_MODES]],
    );
    const row = res.rows[0];
    if (!row) return null;
    const text = row['order_text'];
    const salt = row['order_salt'];
    const commitment = row['order_commitment'];
    // The message never holds the values themselves.
    if (typeof text !== 'string' || typeof salt !== 'string' || typeof commitment !== 'string') throw new RevealRowError(`round ${roundId}: unreadable ball order`);
    return { roundId, order: text.split(',').map(Number), salt, commitment };
  }
}
