// P5-B1 test fixture: one active card deck in a fresh test schema, so rounds can be created and cartelas registered.
//
//   const f = await db.fresh();
//   const { deckId } = await useGameFixture(f, { auditSecret: SECRET, register: '1-50' });
//
// It works only through f.pool, whose search_path is the test's own pt_<random> schema: every table it writes, physical_active_deck
// included, exists separately per schema, and no advisory key is involved. It creates and activates exactly one deck through
// DeckService (actor admin-fixture), with a seeded generator, so its audit records are real and pass every 0008 commit check.
// A schema that already has a deck is refused: the fixture is called once per schema, right after db.fresh().
// `register` registers cartelas into the deck through CartelaService (one more pair of audit records).
// Child processes (crashChild.ts) get the same schema through PT_SCHEMA and only read the active deck.
import { UnitOfWork } from '../../src/db/unitOfWork.ts';
import { seededRng } from '../../src/domain/cardDeck.ts';
import { CartelaService } from '../../src/services/cartelaService.ts';
import { DeckService } from '../../src/services/deckService.ts';
import type { FreshSchema } from './pgTestDb.ts';

export const FIXTURE_ACTOR = 'admin-fixture';

export interface GameFixtureOptions {
  readonly auditSecret: string; // the test's own secret: the fixture's records join the same audit chain
  readonly seed?: number; // default 1
  readonly register?: string; // a number list such as '1-50'
  readonly actorId?: string; // default admin-fixture
}

// Audit records the fixture writes before `register`: card.deck.created and card.deck.activated.
export const FIXTURE_AUDIT_RECORDS = 2;

export async function useGameFixture(f: Pick<FreshSchema, 'pool'>, opts: GameFixtureOptions): Promise<{ readonly deckId: number }> {
  const existing = await f.pool.query('SELECT count(*)::int AS n FROM physical_card_decks');
  if (Number(existing.rows[0]?.['n']) !== 0) throw new Error('useGameFixture: this schema already has a deck (call it once, right after db.fresh())');
  const uow = new UnitOfWork({ pool: f.pool, auditSecret: opts.auditSecret });
  const actorId = opts.actorId ?? FIXTURE_ACTOR;
  const decks = new DeckService({ uow, db: f.pool, rng: seededRng(opts.seed ?? 1) });
  const created = await decks.create({ actorId, clientRequestId: 'fixture-create-1' });
  await decks.activate({ actorId, deckId: created.deck.id, clientRequestId: 'fixture-activate-1' });
  if (opts.register !== undefined) await new CartelaService({ uow, db: f.pool }).registerList({ actorId, list: opts.register });
  return { deckId: created.deck.id };
}
