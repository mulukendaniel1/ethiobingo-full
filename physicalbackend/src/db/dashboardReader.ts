// The dashboard aggregates that no repository has yet (Stage 4J): today's rounds and sales, and the pool of one round. SELECT only,
// written to run inside a read snapshot (src/db/readSnapshot.ts) next to the existing repositories' reads, so every number of one
// overview comes from the same snapshot. Counts and sums only: no player label, player key, ball order or salt is ever selected.
import type { SqlQueryable } from './pgTypes.ts';

export class DashboardRowError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'DashboardRowError';
  }
}

export interface DayWindow {
  readonly from: string; // ISO-8601 UTC, inclusive
  readonly to: string; // ISO-8601 UTC, exclusive
}

export interface TodayCounts {
  readonly roundsCreated: number;
  readonly roundsStarted: number;
  readonly roundsCancelled: number; // cancelled within the window (ended_at)
  readonly saleCount: number; // sales sold within the window, of rounds that are not cancelled
  readonly salesSantim: number;
  readonly cancelledSaleCount: number; // sales sold within the window, of rounds that are cancelled (refunded in the money phase)
  readonly cancelledSalesSantim: number;
}

function whole(value: unknown, what: string): number {
  const n = typeof value === 'string' ? Number(value) : value;
  if (typeof n !== 'number' || !Number.isSafeInteger(n) || n < 0) throw new DashboardRowError(`${what} is not a whole number`);
  return n;
}

export class PostgresDashboardReader {
  readonly #db: SqlQueryable;
  constructor(db: SqlQueryable) {
    this.#db = db;
  }

  async today(w: DayWindow): Promise<TodayCounts> {
    const r = (await this.#db.query(
      `SELECT
         count(*) FILTER (WHERE created_at >= $1 AND created_at < $2)::int AS created,
         count(*) FILTER (WHERE started_at >= $1 AND started_at < $2)::int AS started,
         count(*) FILTER (WHERE state = 'cancelled' AND ended_at >= $1 AND ended_at < $2)::int AS cancelled
       FROM physical_rounds`,
      [w.from, w.to],
    )).rows[0];
    const s = (await this.#db.query(
      `SELECT
         count(*) FILTER (WHERE r.state <> 'cancelled')::int AS sales,
         coalesce(sum(s.price_santim) FILTER (WHERE r.state <> 'cancelled'), 0)::bigint AS santim,
         count(*) FILTER (WHERE r.state = 'cancelled')::int AS cancelled_sales,
         coalesce(sum(s.price_santim) FILTER (WHERE r.state = 'cancelled'), 0)::bigint AS cancelled_santim
       FROM physical_sales s JOIN physical_rounds r ON r.id = s.round_id
       WHERE s.sold_at >= $1 AND s.sold_at < $2`,
      [w.from, w.to],
    )).rows[0];
    return {
      roundsCreated: whole(r?.['created'], 'rounds created'),
      roundsStarted: whole(r?.['started'], 'rounds started'),
      roundsCancelled: whole(r?.['cancelled'], 'rounds cancelled'),
      saleCount: whole(s?.['sales'], 'sale count'),
      salesSantim: whole(s?.['santim'], 'sales total'),
      cancelledSaleCount: whole(s?.['cancelled_sales'], 'cancelled sale count'),
      cancelledSalesSantim: whole(s?.['cancelled_santim'], 'cancelled sales total'),
    };
  }

  // RULES.md: pool = the sum of the price snapshots of the round's sales (voids come with the money phase).
  async poolSantim(roundId: string): Promise<number> {
    const res = await this.#db.query('SELECT coalesce(sum(price_santim), 0)::bigint AS n FROM physical_sales WHERE round_id = $1', [roundId]);
    return whole(res.rows[0]?.['n'], 'pool');
  }
}
