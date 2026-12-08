// The operator dashboard overview (Stage 4J, plan stage 6). Read only.
//
// One overview = one read snapshot (src/db/readSnapshot.ts): one connection, one REPEATABLE READ READ ONLY transaction. Every number
// below is read inside it, so a sale or a draw that commits while the overview is being built is either in every number or in none,
// and PostgreSQL itself refuses any write. No audit record: nothing changes. The write gate does not apply, so the overview still
// answers while the server is stopping.
//
// Reads reused as they are: the live round (PostgresRoundRepository.findLive, public columns only), the draw history
// (PostgresDrawRepository.listDraws), sale and player counts (PostgresSalesRepository), the cartela count (PostgresCartelaRepository).
// P5-B1: the cartela count is the number registered in the ACTIVE deck (0 when no deck is active), read without a lock: the snapshot
// is READ ONLY and cannot lock.
// New aggregates (today's counts, the pool) are in src/db/dashboardReader.ts. None of them selects a player label, a player key, the
// ball order or the salt.
import { PostgresCartelaRepository } from '../db/cartelaRepository.ts';
import { PostgresDashboardReader, type TodayCounts } from '../db/dashboardReader.ts';
import { PostgresDeckRepository } from '../db/deckRepository.ts';
import { PostgresDrawRepository, type DrawView } from '../db/drawRepository.ts';
import type { SqlPool, SqlQueryable } from '../db/pgTypes.ts';
import { readSnapshot } from '../db/readSnapshot.ts';
import { PostgresRoundRepository, type RoundView } from '../db/roundRepository.ts';
import { PostgresSalesRepository } from '../db/salesRepository.ts';
import { businessDayOf, type BusinessDay } from '../domain/businessDay.ts';
import { CARTELA_MAX } from '../domain/cartela.ts';
import { BALL_COUNT } from '../domain/draw.ts';

export interface LiveRoundOverview {
  readonly round: RoundView;
  readonly drawCount: number;
  readonly remaining: number;
  readonly lastDraw: DrawView | null;
  readonly saleCount: number;
  readonly playerCount: number;
  readonly poolSantim: number;
}

export interface DashboardOverview {
  readonly generatedAt: string; // ISO-8601 UTC
  readonly day: BusinessDay;
  readonly cartelas: { readonly registered: number; readonly max: number };
  readonly liveRound: LiveRoundOverview | null;
  readonly today: TodayCounts;
}

export interface DashboardServiceOptions {
  readonly pool: SqlPool;
  readonly now?: () => number; // default Date.now
  readonly snapshot?: <T>(pool: SqlPool, fn: (q: SqlQueryable) => Promise<T>) => Promise<T>; // default readSnapshot
}

export class DashboardService {
  readonly #pool: SqlPool;
  readonly #now: () => number;
  readonly #snapshot: <T>(pool: SqlPool, fn: (q: SqlQueryable) => Promise<T>) => Promise<T>;

  constructor(opts: DashboardServiceOptions) {
    this.#pool = opts.pool;
    this.#now = opts.now ?? Date.now;
    this.#snapshot = opts.snapshot ?? readSnapshot;
  }

  async overview(): Promise<DashboardOverview> {
    const at = this.#now();
    const day = businessDayOf(at);
    return this.#snapshot(this.#pool, async (q) => {
      const deckId = await new PostgresDeckRepository(q).activeDeckId();
      const registered = deckId === null ? 0 : await new PostgresCartelaRepository(q).countInDeck(deckId);
      const today = await new PostgresDashboardReader(q).today(day);
      const round = await new PostgresRoundRepository(q).findLive();
      let liveRound: LiveRoundOverview | null = null;
      if (round !== null) {
        const draws = await new PostgresDrawRepository(q).listDraws(round.id);
        const sales = new PostgresSalesRepository(q);
        liveRound = {
          round,
          drawCount: draws.length,
          remaining: BALL_COUNT - draws.length,
          lastDraw: draws.at(-1) ?? null,
          saleCount: await sales.count(round.id),
          playerCount: await sales.distinctPlayers(round.id),
          poolSantim: await new PostgresDashboardReader(q).poolSantim(round.id),
        };
      }
      return { generatedAt: new Date(at).toISOString(), day, cartelas: { registered, max: CARTELA_MAX }, liveRound, today };
    });
  }
}
