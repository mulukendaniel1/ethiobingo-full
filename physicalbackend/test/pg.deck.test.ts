// P5-B1: card decks against a real PostgreSQL test database (migration 0008, src/db/deckRepository.ts, the services).
//   - 0008 objects: tables, the singleton lock row, triggers;
//   - C1-C18 concurrency (P5-B final preflight rev 5, section 6.1). The first operation is held at a barrier inside a REAL service call:
//     its UnitOfWork is wrapped so that, right after a named statement, the transaction waits until the test lets it commit or roll
//     back. The second operation runs on its own pool. "Waits" = a backend of this database is in a Lock wait on the expected
//     statement and the promise is still pending after 300 ms; "no wait" = the second call finishes while the first is still held;
//   - C19-C21 (P5-B1 review corrections): an identical creation retry sent while the original still runs, and request ownership;
//   - E1-E6 error ordering (section 6.2);
//   - L1-L12 legacy data and migration 0008 (section 6.3): legacy data written with raw SQL and tx.audit.append on a schema migrated to
//     0007 only, never with the P5-B1 services (they read deck tables that do not exist before 0008).
// D1 is the fixture's active deck (test/helpers/gameFixture.ts) and D2 a second, pending deck, unless a case says otherwise.
import { ENTITLED } from './helpers/entitlement.ts';
import { describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { AuditLog } from '../src/lib/audit.ts';
import { PostgresAuditStore } from '../src/db/postgresAuditStore.ts';
import { UnitOfWork, type Tx } from '../src/db/unitOfWork.ts';
import { withTransaction, type SqlPool, type SqlQueryable } from '../src/db/pgTypes.ts';
import { loadMigrations, runMigrations } from '../src/db/migrate.ts';
import { validateAllRounds } from '../src/db/historyReader.ts';
import { formatCartelaCode } from '../src/domain/cartela.ts';
import { seededRng } from '../src/domain/cardDeck.ts';
import { commitBallOrder, createBallOrder, newCommitmentSalt } from '../src/domain/draw.ts';
import { CartelaAlreadyRegisteredError, CartelaService } from '../src/services/cartelaService.ts';
import { DeckService, DeckServiceError } from '../src/services/deckService.ts';
import { RecoveryService } from '../src/services/recoveryService.ts';
import { RoundAlreadyLiveError, RoundCommissionError, RoundNoActiveDeckError, RoundService, RoundTransitionError, type ApprovedCommissionSource } from '../src/services/roundService.ts';
import { SaleNotRegisteredError, SaleRoundNotSellingError, SaleService } from '../src/services/saleService.ts';
import { SettingsService } from '../src/services/settingsService.ts';
import { withTriggersDisabled } from './helpers/damage.ts';
import { FIXTURE_AUDIT_RECORDS, useGameFixture } from './helpers/gameFixture.ts';
import { selectingBeforeStart } from './helpers/patternFixture.ts';
import { buildAccessApp } from './helpers/httpAccess.ts';
import { TestDb, pgConfigured, pgTest, type FreshSchema } from './helpers/pgTestDb.ts';

let SECRET = ''; // set per test: the fixture, the services and verifyChain share one chain secret
let db: TestDb;
const ADMIN = 'admin-1';
const APPROVED: ApprovedCommissionSource = { approvedOperatorBp: async () => 1500 };
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const uowOf = (pool: SqlPool) => new UnitOfWork({ pool, auditSecret: SECRET });
type Runner = { run<T>(fn: (tx: Tx) => Promise<T>): Promise<T> };

// P5-C: a round starts only with a pattern selection: the round services below save the fixture selection first
// (selectingBeforeStart, test/helpers/patternFixture.ts: one round.patterns.set record per started round).
const roundSvc = (pool: SqlPool, uow: Runner = uowOf(pool), commission: ApprovedCommissionSource = APPROVED) =>
  selectingBeforeStart(new RoundService({ entitlement: ENTITLED, uow, db: pool, commission, sales: { countActiveSales: async () => 1 } }), pool, SECRET);
const cartelaSvc = (pool: SqlPool, uow: Runner = uowOf(pool)) => new CartelaService({ uow, db: pool });
const deckSvc = (pool: SqlPool, uow: Runner = uowOf(pool), seed = 2) => new DeckService({ uow, db: pool, rng: seededRng(seed) });
const createRound = (pool: SqlPool, uow?: Runner) => roundSvc(pool, uow).create({ actorId: 'op-1', drawMode: 'auto' });
const register = (pool: SqlPool, list: string, uow?: Runner) => cartelaSvc(pool, uow).registerList({ actorId: 'op-1', list });
const activate = (pool: SqlPool, deckId: number, req: string, uow?: Runner) => deckSvc(pool, uow).activate({ actorId: ADMIN, deckId, clientRequestId: req });
const createDeck = (pool: SqlPool, req: string, uow?: Runner, seed?: number, actorId = ADMIN) => deckSvc(pool, uow, seed).create({ actorId, clientRequestId: req });

const one = async (p: SqlQueryable, sql: string, values: unknown[] = []) => (await p.query(sql, values)).rows[0]?.['v'];
const num = async (p: SqlQueryable, sql: string, values: unknown[] = []) => Number(await one(p, sql, values));
const audits = (p: SqlQueryable, action: string) => num(p, `SELECT count(*)::int AS v FROM physical_audit WHERE action = $1`, [action]);
const activeDeck = (p: SqlQueryable) => one(p, `SELECT deck_id AS v FROM physical_active_deck`);
const deckStates = async (p: SqlQueryable) =>
  (await p.query(`SELECT id, activated_at IS NOT NULL AS a, retired_at IS NOT NULL AS r FROM physical_card_decks ORDER BY id`)).rows
    .map((r) => `D${r['id']}:${r['r'] ? 'retired' : r['a'] ? 'active' : 'pending'}`);
const deckNumbers = async (p: SqlQueryable, deckId: number) =>
  (await p.query(`SELECT number FROM physical_deck_cartelas WHERE deck_id = $1 ORDER BY number`, [deckId])).rows.map((r) => Number(r['number']));
const verifyChain = (p: SqlPool) => new AuditLog(new PostgresAuditStore(p), SECRET).verify();
const range = (a: number, b: number) => Array.from({ length: b - a + 1 }, (_, i) => a + i);

// ------------------------------------------------------------------ the barrier

class HeldRollback extends Error {
  constructor() {
    super('held operation rolled back by the test');
    this.name = 'HeldRollback';
  }
}

interface Hold {
  readonly runner: Runner;
  readonly reached: Promise<void>;
  release(outcome: 'commit' | 'rollback'): void;
}

// A UnitOfWork whose transaction stops right after the first statement matching `after` (whitespace squeezed) until released.
function hold(pool: SqlPool, after: RegExp): Hold {
  let reach!: () => void;
  let decide!: (o: 'commit' | 'rollback') => void;
  const reached = new Promise<void>((r) => (reach = r));
  const decision = new Promise<'commit' | 'rollback'>((r) => (decide = r));
  const uow = uowOf(pool);
  return {
    reached,
    release: (o) => decide(o),
    runner: {
      run: (fn) => uow.run(async (tx) => {
        let fired = false;
        const held: Tx = {
          audit: tx.audit,
          query: async (text: string, values?: unknown[]) => {
            const res = await tx.query(text, values);
            if (!fired && after.test(text.replace(/\s+/g, ' ').trim())) {
              fired = true;
              reach();
              if ((await decision) === 'rollback') throw new HeldRollback();
            }
            return res;
          },
        };
        return fn(held);
      }),
    },
  };
}

type Settled<T> = { ok: true; value: T } | { ok: false; error: unknown };
const settle = <T>(p: Promise<T>): Promise<Settled<T>> => p.then((value) => ({ ok: true as const, value }), (error: unknown) => ({ ok: false as const, error }));
const PENDING = Symbol('pending');
const within = <T>(p: Promise<T>, ms: number): Promise<T | typeof PENDING> => Promise.race<T | typeof PENDING>([p, sleep(ms).then(() => PENDING as typeof PENDING)]);

// Backends of this database in a Lock wait whose current statement matches `re`.
const lockWaiters = (f: FreshSchema, re: string) =>
  num(f.pool, `SELECT count(*)::int AS v FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock' AND query ~ $1`, [re]);

async function assertWaits<T>(f: FreshSchema, s: Promise<Settled<T>>, re: string): Promise<void> {
  let seen = 0;
  for (let i = 0; i < 50 && seen === 0; i += 1) {
    seen = await lockWaiters(f, re);
    if (seen === 0) await sleep(100);
  }
  assert.ok(seen > 0, `a backend waits on a lock at /${re}/`);
  assert.equal(await within(s, 300), PENDING, 'still pending after 300 ms');
}

const codeOf = (e: unknown) => (e as { code?: unknown } | null)?.code;
const constraintOf = (e: unknown) => (e as { constraint?: unknown } | null)?.constraint;
const failed = <T>(s: Settled<T>): unknown => {
  assert.equal(s.ok, false, 'expected a refusal');
  return (s as { error: unknown }).error;
};
const value = <T>(s: Settled<T>): T => {
  if (!s.ok) throw s.error;
  return s.value;
};

const LOCK_UPDATE = /^SELECT deck_id FROM physical_active_deck WHERE singleton FOR UPDATE$/;
const POINTER_UPDATE = /^UPDATE physical_active_deck SET/;
const ROUND_INSERT = /^INSERT INTO physical_rounds /;
const DECK_REG_INSERT = /^INSERT INTO physical_deck_cartelas/;
const DECK_INSERT = /^INSERT INTO physical_card_decks/;
const CARDS_INSERT = /^INSERT INTO physical_cards/;

describe('card decks against a real PostgreSQL test database', () => {
  before(async () => {
    if (pgConfigured) db = await TestDb.open();
  });
  after(async () => {
    await db?.close();
  });

  // D1 active (the fixture); D2 created and pending unless d2 is false. p2 is the second "process".
  async function world(opts: { d2?: boolean } = {}) {
    SECRET = `deck-${randomUUID()}`;
    const f = await db.fresh({ poolMax: 4 });
    await useGameFixture(f, { auditSecret: SECRET });
    if (opts.d2 !== false) await createDeck(f.pool, 'create-d2-0001');
    return { f, p2: f.makePool(3) };
  }

  // ------------------------------------------------------------------ 0008 objects

  pgTest('0008: the four tables, the singleton lock row with no deck, and every trigger exist and are enabled', async () => {
    SECRET = `deck-${randomUUID()}`;
    const f = await db.fresh({ poolMax: 2 });
    for (const t of ['physical_card_decks', 'physical_cards', 'physical_active_deck', 'physical_deck_cartelas']) {
      assert.equal(await one(f.pool, `SELECT to_regclass($1)::text AS v`, [t]), t);
    }
    assert.deepEqual((await f.pool.query(`SELECT singleton, deck_id, version, changed_by FROM physical_active_deck`)).rows, [{ singleton: true, deck_id: null, version: 1, changed_by: null }]);
    assert.equal(await one(f.pool, `SELECT data_type AS v FROM information_schema.columns WHERE table_schema = $1 AND table_name = 'physical_rounds' AND column_name = 'deck_id'`, [f.schema]), 'integer');
    const triggers = (await f.pool.query(
      `SELECT c.relname || '.' || t.tgname AS name, t.tgenabled AS e FROM pg_trigger t JOIN pg_class c ON c.oid = t.tgrelid JOIN pg_namespace n ON n.oid = c.relnamespace
        WHERE n.nspname = $1 AND NOT t.tgisinternal AND (t.tgname LIKE '%deck%' OR c.relname IN ('physical_cards', 'physical_card_decks', 'physical_active_deck', 'physical_deck_cartelas')) ORDER BY 1`,
      [f.schema],
    )).rows;
    assert.ok(triggers.length >= 20, triggers.map((r) => r['name']).join(', '));
    assert.ok(triggers.every((r) => r['e'] === 'O'));
    for (const name of ['physical_rounds.physical_rounds_deck_check', 'physical_rounds.physical_rounds_update_guard_deck', 'physical_sales.physical_sales_deck_check',
      'physical_active_deck.physical_active_deck_guard', 'physical_deck_cartelas.physical_deck_cartelas_active_check']) {
      assert.ok(triggers.some((r) => r['name'] === name), name);
    }
    // the lock row can be neither added nor removed
    await assert.rejects(f.pool.query(`INSERT INTO physical_active_deck (singleton, deck_id, version, changed_at) VALUES (true, NULL, 1, now())`));
    await assert.rejects(f.pool.query(`DELETE FROM physical_active_deck`));
    await f.pool.end();
  });

  pgTest('the fixture: one active deck D1 of 400 valid cards, two audit records, and the chain verifies', async () => {
    const { f, p2 } = await world({ d2: false });
    assert.deepEqual(await deckStates(f.pool), ['D1:active']);
    assert.equal(await activeDeck(f.pool), 1);
    assert.equal(await num(f.pool, `SELECT count(*)::int AS v FROM physical_cards WHERE deck_id = 1`), 400);
    assert.equal(await num(f.pool, `SELECT count(*)::int AS v FROM physical_audit`), FIXTURE_AUDIT_RECORDS);
    assert.equal(await one(f.pool, `SELECT physical_deck_hash(1) = deck_hash AS v FROM physical_card_decks WHERE id = 1`), true);
    assert.equal((await verifyChain(f.pool)).ok, true);
    await p2.end();
  });

  // ------------------------------------------------------------------ C1-C18

  pgTest('C1: a round creation holding FOR SHARE makes an activation wait; it commits; the activation is deck_round_live', async () => {
    const { f, p2 } = await world();
    const h = hold(f.pool, ROUND_INSERT);
    const first = settle(createRound(f.pool, h.runner));
    await h.reached;
    const second = settle(activate(p2, 2, 'activate-c1-01'));
    await assertWaits(f, second, 'physical_active_deck');
    h.release('commit');
    const round = value(await first);
    const e = failed(await second);
    assert.ok(e instanceof DeckServiceError && e.code === 'deck_round_live', String(e));
    assert.deepEqual(await deckStates(f.pool), ['D1:active', 'D2:pending']);
    assert.equal(await one(f.pool, `SELECT deck_id AS v FROM physical_rounds WHERE id = $1`, [round.id]), 1);
    assert.equal(await audits(f.pool, 'card.deck.activated'), 1, 'only the fixture activation');
    assert.equal((await verifyChain(f.pool)).ok, true);
    await p2.end();
  });

  pgTest('C2: the round creation rolls back; the waiting activation then succeeds (D2 active, D1 retired, no round)', async () => {
    const { f, p2 } = await world();
    const h = hold(f.pool, ROUND_INSERT);
    const first = settle(createRound(f.pool, h.runner));
    await h.reached;
    const second = settle(activate(p2, 2, 'activate-c2-01'));
    await assertWaits(f, second, 'physical_active_deck');
    h.release('rollback');
    failed(await first); // the round store wraps a failure of its insert (RoundWriteError), so only the refusal itself is checked
    assert.equal(value(await second).previousDeckId, 1);
    assert.deepEqual(await deckStates(f.pool), ['D1:retired', 'D2:active']);
    assert.equal(await num(f.pool, `SELECT count(*)::int AS v FROM physical_rounds`), 0);
    assert.equal((await verifyChain(f.pool)).ok, true);
    await p2.end();
  });

  pgTest('C3: an activation holding FOR UPDATE makes a round creation wait; it commits; the round is created on D2', async () => {
    const { f, p2 } = await world();
    const h = hold(f.pool, POINTER_UPDATE);
    const first = settle(activate(f.pool, 2, 'activate-c3-01', h.runner));
    await h.reached;
    const second = settle(createRound(p2));
    await assertWaits(f, second, 'physical_active_deck');
    h.release('commit');
    value(await first);
    const round = value(await second);
    assert.equal(round.deckId, 2, 'the waiting FOR SHARE re-read the new pointer');
    assert.equal(await one(f.pool, `SELECT deck_id AS v FROM physical_rounds WHERE id = $1`, [round.id]), 2);
    assert.equal((await verifyChain(f.pool)).ok, true);
    await p2.end();
  });

  pgTest('C4: the activation rolls back; the waiting round creation is created on D1', async () => {
    const { f, p2 } = await world();
    const h = hold(f.pool, POINTER_UPDATE);
    const first = settle(activate(f.pool, 2, 'activate-c4-01', h.runner));
    await h.reached;
    const second = settle(createRound(p2));
    await assertWaits(f, second, 'physical_active_deck');
    h.release('rollback');
    assert.ok(failed(await first) instanceof HeldRollback);
    assert.equal(value(await second).deckId, 1);
    assert.deepEqual(await deckStates(f.pool), ['D1:active', 'D2:pending']);
    await p2.end();
  });

  pgTest('C5: a registration holding FOR SHARE makes an activation wait; it commits; the activation succeeds; 1-5 are in D1 only', async () => {
    const { f, p2 } = await world();
    const h = hold(f.pool, DECK_REG_INSERT);
    const first = settle(register(f.pool, '1-5', h.runner));
    await h.reached;
    const second = settle(activate(p2, 2, 'activate-c5-01'));
    await assertWaits(f, second, 'physical_active_deck');
    h.release('commit');
    assert.equal(value(await first).deckId, 1);
    assert.equal(value(await second).deck.status, 'active');
    assert.deepEqual(await deckNumbers(f.pool, 1), range(1, 5));
    assert.deepEqual(await deckNumbers(f.pool, 2), []);
    assert.equal((await verifyChain(f.pool)).ok, true);
    await p2.end();
  });

  pgTest('C6: an activation holding FOR UPDATE makes a registration wait; it commits; 1-5 are registered into D2', async () => {
    const { f, p2 } = await world();
    const h = hold(f.pool, POINTER_UPDATE);
    const first = settle(activate(f.pool, 2, 'activate-c6-01', h.runner));
    await h.reached;
    const second = settle(register(p2, '1-5'));
    await assertWaits(f, second, 'physical_active_deck');
    h.release('commit');
    value(await first);
    assert.equal(value(await second).deckId, 2);
    assert.deepEqual(await deckNumbers(f.pool, 2), range(1, 5));
    assert.deepEqual(await deckNumbers(f.pool, 1), []);
    const rec = (await f.pool.query(`SELECT payload FROM physical_audit WHERE action = 'deck.cartelas.registered'`)).rows.map((r) => JSON.parse(String(r['payload'])));
    assert.deepEqual(rec, [{ deckId: 2, count: 5, numbers: range(1, 5) }]);
    await p2.end();
  });

  pgTest('C7: two registrations of 7 do not wait at the deck lock; one commits, the other is already_registered; one row, one record', async () => {
    const { f, p2 } = await world();
    const h = hold(f.pool, DECK_REG_INSERT);
    const first = settle(register(f.pool, '7', h.runner));
    await h.reached;
    const second = settle(register(p2, '7'));
    await assertWaits(f, second, 'INSERT INTO physical_(deck_)?cartelas');
    assert.equal(await lockWaiters(f, 'physical_active_deck'), 0, 'no wait at the deck lock: both hold FOR SHARE');
    h.release('commit');
    value(await first);
    assert.ok(failed(await second) instanceof CartelaAlreadyRegisteredError);
    assert.deepEqual(await deckNumbers(f.pool, 1), [7]);
    assert.equal(await audits(f.pool, 'deck.cartelas.registered'), 1);
    await p2.end();
  });

  pgTest('C8: two round creations do not wait at the deck lock; one is created, the other round_already_live', async () => {
    const { f, p2 } = await world();
    const h = hold(f.pool, ROUND_INSERT);
    const first = settle(createRound(f.pool, h.runner));
    await h.reached;
    const second = settle(createRound(p2));
    await assertWaits(f, second, 'INSERT INTO physical_rounds');
    assert.equal(await lockWaiters(f, 'physical_active_deck'), 0, 'no wait at the deck lock');
    h.release('commit');
    value(await first);
    assert.ok(failed(await second) instanceof RoundAlreadyLiveError);
    assert.equal(await num(f.pool, `SELECT count(*)::int AS v FROM physical_rounds`), 1);
    await p2.end();
  });

  pgTest('C9: a deck creation in progress does not block a round creation: created at once on D1', async () => {
    const { f, p2 } = await world({ d2: false });
    const h = hold(f.pool, CARDS_INSERT);
    const first = settle(createDeck(f.pool, 'create-c9-001', h.runner));
    await h.reached;
    const round = await within(createRound(p2), 4000);
    assert.notEqual(round, PENDING, 'no wait');
    assert.equal((round as { deckId: number | null }).deckId, 1);
    h.release('commit');
    value(await first);
    assert.deepEqual(await deckStates(f.pool), ['D1:active', 'D2:pending']);
    await p2.end();
  });

  pgTest('C10: a deck creation in progress does not block a registration: 1-5 registered at once into D1', async () => {
    const { f, p2 } = await world({ d2: false });
    const h = hold(f.pool, CARDS_INSERT);
    const first = settle(createDeck(f.pool, 'create-c10-01', h.runner));
    await h.reached;
    const reg = await within(register(p2, '1-5'), 4000);
    assert.notEqual(reg, PENDING, 'no wait');
    assert.equal((reg as { deckId: number }).deckId, 1);
    h.release('commit');
    value(await first);
    assert.deepEqual(await deckNumbers(f.pool, 1), range(1, 5));
    await p2.end();
  });

  for (const outcome of ['commit', 'rollback'] as const) {
    pgTest(`C11 (${outcome}): a second deck creation waits on physical_card_decks_one_pending; ${outcome === 'commit' ? 'deck_pending_activation' : 'then it is created'}`, async () => {
      const { f, p2 } = await world({ d2: false });
      const h = hold(f.pool, DECK_INSERT);
      const first = settle(createDeck(f.pool, 'create-c11-01', h.runner));
      await h.reached;
      const second = settle(createDeck(p2, 'create-c11-02', undefined, 3));
      await assertWaits(f, second, 'INSERT INTO physical_card_decks');
      h.release(outcome);
      if (outcome === 'commit') {
        value(await first);
        const e = failed(await second);
        assert.ok(e instanceof DeckServiceError && e.code === 'deck_pending_activation', String(e));
        assert.equal(await one(f.pool, `SELECT create_request_id AS v FROM physical_card_decks WHERE id = 2`), 'create-c11-01');
      } else {
        assert.ok(failed(await first) instanceof HeldRollback);
        assert.equal(value(await second).deck.id, 2);
        assert.equal(await one(f.pool, `SELECT create_request_id AS v FROM physical_card_decks WHERE id = 2`), 'create-c11-02');
      }
      assert.deepEqual(await deckStates(f.pool), ['D1:active', 'D2:pending']);
      assert.equal(await audits(f.pool, 'card.deck.created'), 2);
      assert.equal((await verifyChain(f.pool)).ok, true);
      await p2.end();
    });
  }

  for (const outcome of ['commit', 'rollback'] as const) {
    pgTest(`C12 (${outcome}): a deck creation waits on the pending entry of D2 being activated; ${outcome === 'commit' ? 'D3 is created' : 'deck_pending_activation'}`, async () => {
      const { f, p2 } = await world();
      const h = hold(f.pool, POINTER_UPDATE);
      const first = settle(activate(f.pool, 2, 'activate-c12-01', h.runner));
      await h.reached;
      const second = settle(createDeck(p2, 'create-c12-01', undefined, 3));
      await assertWaits(f, second, 'INSERT INTO physical_card_decks');
      h.release(outcome);
      if (outcome === 'commit') {
        value(await first);
        assert.equal(value(await second).deck.id, 3);
        assert.deepEqual(await deckStates(f.pool), ['D1:retired', 'D2:active', 'D3:pending']);
      } else {
        assert.ok(failed(await first) instanceof HeldRollback);
        const e = failed(await second);
        assert.ok(e instanceof DeckServiceError && e.code === 'deck_pending_activation', String(e));
        assert.deepEqual(await deckStates(f.pool), ['D1:active', 'D2:pending']);
      }
      assert.equal((await verifyChain(f.pool)).ok, true);
      await p2.end();
    });
  }

  pgTest('C13: two activations of D2 with different request ids: the second waits, then deck_already_active; one record', async () => {
    const { f, p2 } = await world();
    const h = hold(f.pool, LOCK_UPDATE);
    const first = settle(activate(f.pool, 2, 'activate-c13-01', h.runner));
    await h.reached;
    const second = settle(activate(p2, 2, 'activate-c13-02'));
    await assertWaits(f, second, 'physical_active_deck');
    h.release('commit');
    value(await first);
    const e = failed(await second);
    assert.ok(e instanceof DeckServiceError && e.code === 'deck_already_active', String(e));
    assert.equal(await audits(f.pool, 'card.deck.activated'), 2, 'the fixture and the first activation');
    await p2.end();
  });

  pgTest('C14: two activations of D2 with the same request id: the second waits, then replays the first; one record', async () => {
    const { f, p2 } = await world();
    const h = hold(f.pool, LOCK_UPDATE);
    const first = settle(activate(f.pool, 2, 'activate-c14-01', h.runner));
    await h.reached;
    const second = settle(activate(p2, 2, 'activate-c14-01'));
    await assertWaits(f, second, 'physical_active_deck');
    h.release('commit');
    const original = value(await first);
    assert.deepEqual([original.replayed, original.previousDeckId], [false, 1]);
    const again = value(await second);
    assert.deepEqual([again.replayed, again.deck.id, again.deck.status, again.previousDeckId], [true, 2, 'active', 1], 'the original result');
    assert.equal(await audits(f.pool, 'card.deck.activated'), 2);
    await p2.end();
  });

  for (const outcome of ['commit', 'rollback'] as const) {
    pgTest(`C19 (${outcome}): an identical creation retry sent while the original still runs waits for it; ${outcome === 'commit' ? 'it then replays the original deck, never a 409, never a second deck' : 'it then creates the deck itself'}`, async () => {
      const { f, p2 } = await world({ d2: false });
      const h = hold(f.pool, CARDS_INSERT);
      const first = settle(createDeck(f.pool, 'create-c19-01', h.runner));
      await h.reached;
      const second = settle(createDeck(p2, 'create-c19-01', undefined, 3));
      await assertWaits(f, second, 'INSERT INTO physical_card_decks');
      h.release(outcome);
      if (outcome === 'commit') {
        const original = value(await first);
        const retry = value(await second);
        assert.deepEqual([original.replayed, retry.replayed], [false, true]);
        assert.deepEqual(retry.deck, original.deck, 'the original result');
      } else {
        assert.ok(failed(await first) instanceof HeldRollback);
        const retry = value(await second);
        assert.deepEqual([retry.replayed, retry.deck.id], [false, 2]);
      }
      assert.deepEqual(await deckStates(f.pool), ['D1:active', 'D2:pending'], 'exactly one new deck');
      assert.equal(await num(f.pool, `SELECT count(*)::int AS v FROM physical_cards WHERE deck_id = 2`), 400);
      assert.equal(await audits(f.pool, 'card.deck.created'), 2, 'the fixture deck and one new deck');
      assert.equal((await verifyChain(f.pool)).ok, true);
      await p2.end();
    });
  }

  pgTest('C20: another main admin reusing the creation request id, while it runs and after it: idempotency_conflict, no result, nothing written', async () => {
    const { f, p2 } = await world({ d2: false });
    const h = hold(f.pool, CARDS_INSERT);
    const first = settle(createDeck(f.pool, 'create-c20-01', h.runner));
    await h.reached;
    const other = settle(createDeck(p2, 'create-c20-01', undefined, 3, 'admin-2'));
    await assertWaits(f, other, 'INSERT INTO physical_card_decks');
    h.release('commit');
    value(await first);
    const e = failed(await other);
    assert.ok(e instanceof DeckServiceError && e.code === 'idempotency_conflict', String(e));
    assert.doesNotMatch(String((e as Error).message), /D2|deck 2/, 'nothing about the original request');
    const later = failed(await settle(createDeck(p2, 'create-c20-01', undefined, 3, 'admin-2')));
    assert.ok(later instanceof DeckServiceError && later.code === 'idempotency_conflict', String(later));
    const same = value(await settle(createDeck(p2, 'create-c20-01', undefined, 3)));
    assert.deepEqual([same.replayed, same.deck.id], [true, 2], 'the owner still gets the replay');
    assert.deepEqual(await deckStates(f.pool), ['D1:active', 'D2:pending']);
    assert.equal(await audits(f.pool, 'card.deck.created'), 2);
    await p2.end();
  });

  pgTest('C21: activation repeat and ownership: the original previousDeckId on every repeat; another admin gets idempotency_conflict', async () => {
    const { f, p2 } = await world();
    const original = await activate(f.pool, 2, 'activate-c21-01');
    assert.deepEqual([original.replayed, original.previousDeckId], [false, 1]);
    for (const pool of [f.pool, p2]) {
      const again = await activate(pool, 2, 'activate-c21-01');
      assert.deepEqual([again.replayed, again.previousDeckId, again.deck.id, again.deck.status], [true, 1, 2, 'active']);
    }
    const before = await num(f.pool, `SELECT count(*)::int AS v FROM physical_audit`);
    const e = failed(await settle(deckSvc(p2).activate({ actorId: 'admin-2', deckId: 2, clientRequestId: 'activate-c21-01' })));
    assert.ok(e instanceof DeckServiceError && e.code === 'idempotency_conflict', String(e));
    assert.equal(await num(f.pool, `SELECT count(*)::int AS v FROM physical_audit`), before, 'nothing written');
    assert.deepEqual(await deckStates(f.pool), ['D1:retired', 'D2:active']);
    await p2.end();
  });

  pgTest('C15: FOR UPDATE held past the 5 s lock_timeout: the round creation fails with 55P03 and writes nothing', async () => {
    const { f, p2 } = await world();
    const holder = await p2.connect();
    try {
      await holder.query('BEGIN');
      await holder.query('SELECT deck_id FROM physical_active_deck WHERE singleton FOR UPDATE');
      const before = await num(f.pool, `SELECT count(*)::int AS v FROM physical_audit`);
      const t0 = Date.now();
      const e = failed(await settle(createRound(f.pool)));
      assert.equal(codeOf(e), '55P03', String(e));
      assert.ok(Date.now() - t0 >= 4_000, 'waited for the lock timeout');
      assert.equal(await num(f.pool, `SELECT count(*)::int AS v FROM physical_rounds`), 0);
      assert.equal(await num(f.pool, `SELECT count(*)::int AS v FROM physical_audit`), before);
    } finally {
      await holder.query('ROLLBACK');
      holder.release();
    }
    await p2.end();
  });

  pgTest('C16: backstop: a raw round insert with a stale deck_id (D1 while D2 is active) is refused (physical_rounds_deck_active)', async () => {
    const { f, p2 } = await world();
    await activate(f.pool, 2, 'activate-c16-01');
    const e = await f.pool.query(
      `INSERT INTO physical_rounds (id, state, draw_mode, price_santim, winners_bp, operator_bp, player_limit, created_by, deck_id) VALUES ('c16', 'selling', 'auto', 1000, 8000, 2000, 20, 'op-1', 1)`,
    ).then(() => null, (err: unknown) => err);
    assert.deepEqual([codeOf(e), constraintOf(e)], ['23514', 'physical_rounds_deck_active']);
    assert.equal(await num(f.pool, `SELECT count(*)::int AS v FROM physical_rounds`), 0);
    await p2.end();
  });

  pgTest('C17: backstop: a raw change of the active deck while a round is selling is refused (physical_active_deck_guard)', async () => {
    const { f, p2 } = await world();
    await createRound(f.pool);
    const e = await f.pool.query(`UPDATE physical_active_deck SET deck_id = 2, version = version + 1, changed_by = 'admin-1' WHERE singleton`).then(() => null, (err: unknown) => err);
    assert.deepEqual([codeOf(e), constraintOf(e)], ['23514', 'physical_active_deck_no_live_round']);
    assert.equal(await activeDeck(f.pool), 1);
    await p2.end();
  });

  pgTest('C18: backstops: a raw registration into a deck that is not active, and a raw deck change with a valid state move, are refused', async () => {
    const { f, p2 } = await world();
    await register(f.pool, '1');
    const reg = await f.pool.query(`INSERT INTO physical_deck_cartelas (deck_id, number, registered_by) VALUES (2, 1, 'op-1')`).then(() => null, (err: unknown) => err);
    assert.deepEqual([codeOf(reg), constraintOf(reg)], ['23514', 'physical_deck_cartelas_active']);
    const r = await createRound(f.pool);
    const move = `UPDATE physical_rounds SET state = 'cancelled', version = version + 1, ended_at = now(), cancel_reason = 'c18'`;
    // control: the same state move without a deck change passes the 0002 guard at statement level
    await withTransaction(f.pool, async (c) => {
      await c.query(`${move} WHERE id = $1`, [r.id]);
      throw new Error('rollback the control');
    }).catch((err: unknown) => assert.match(String(err), /rollback the control/));
    const e = await f.pool.query(`${move}, deck_id = 2 WHERE id = $1`, [r.id]).then(() => null, (err: unknown) => err);
    assert.equal(codeOf(e), '23514');
    assert.match(String((e as Error).message), /the deck of a round never changes/);
    assert.deepEqual((await f.pool.query(`SELECT state, deck_id FROM physical_rounds WHERE id = $1`, [r.id])).rows[0], { state: 'selling', deck_id: 1 });
    await p2.end();
  });

  // ------------------------------------------------------------------ E1-E6

  // D1 holds 1-10; D2 is then active and holds 20; the round R is selling on D2. Cartela 1 is registered, but only in D1.
  async function errorWorld() {
    const { f, p2 } = await world();
    await register(f.pool, '1-10');
    await activate(f.pool, 2, 'activate-e-0001');
    await register(f.pool, '20');
    const r = await createRound(f.pool);
    assert.equal(r.deckId, 2);
    return { f, p2, roundId: r.id };
  }
  const rawSale = (pool: SqlPool, roundId: string, cartela: number, label = 'Abebe') =>
    uowOf(pool).run(async (tx) => {
      const id = randomUUID();
      await tx.query(
        `INSERT INTO physical_sales (id, round_id, cartela_number, player_label, price_santim, client_request_id, sold_by) VALUES ($1, $2, $3, $4, 1000, $5, 'op-1')`,
        [id, roundId, cartela, label, randomUUID().replace(/-/g, '')],
      );
      await tx.audit.append({ actorId: 'op-1', action: 'sale.created', roundId, payload: { saleId: id, cartelaNumber: cartela, priceSantim: 1000, newPlayer: true, playerCount: 1 } });
    }).then(() => null, (err: unknown) => err);

  pgTest('E1: a sale of a cartela that is not registered at all keeps its 23503 from physical_sales_cartela_fk', async () => {
    const { f, p2, roundId } = await errorWorld();
    const e = await rawSale(f.pool, roundId, 300);
    assert.deepEqual([codeOf(e), constraintOf(e)], ['23503', 'physical_sales_cartela_fk']);
    await p2.end();
  });

  pgTest('E2: a sale on a round that is not selling, cartela not in the deck: the 0003 "only while selling" error', async () => {
    const { f, p2, roundId } = await errorWorld();
    await roundSvc(f.pool).start({ roundId, actorId: 'op-1' });
    const e = await rawSale(f.pool, roundId, 1);
    assert.match(String((e as Error).message), /sales are allowed only while selling/);
    assert.notEqual(constraintOf(e), 'physical_sales_deck_registered');
    await p2.end();
  });

  pgTest('E3: a sale with an invalid label, cartela not in the deck: the label CHECK error', async () => {
    const { f, p2, roundId } = await errorWorld();
    const e = await rawSale(f.pool, roundId, 1, 'Δημήτρης');
    assert.equal(codeOf(e), '23514');
    assert.equal(constraintOf(e), 'physical_sales_label_3_chars_ck');
    await p2.end();
  });

  pgTest('E4: a cartela registered only in another deck: the deck error raw; through SaleService 404 not_registered', async () => {
    const { f, p2, roundId } = await errorWorld();
    const e = await rawSale(f.pool, roundId, 1);
    assert.deepEqual([codeOf(e), constraintOf(e)], ['23514', 'physical_sales_deck_registered']);
    const s = await settle(new SaleService({ entitlement: ENTITLED, uow: uowOf(f.pool), db: f.pool }).sell({ actorId: 'op-1', roundId, cartela: 1, playerLabel: 'Abebe', clientRequestId: 'e4-request-01' }));
    assert.ok(failed(s) instanceof SaleNotRegisteredError);
    const ok = await new SaleService({ entitlement: ENTITLED, uow: uowOf(f.pool), db: f.pool }).sell({ actorId: 'op-1', roundId, cartela: 20, playerLabel: 'Abebe', clientRequestId: 'e4-request-02' });
    assert.equal(ok.replayed, false, 'a cartela of the round deck sells');
    await p2.end();
  });

  pgTest('E5: round creation refusals in order: commission_not_approved, then round_already_live, then no_active_deck', async () => {
    SECRET = `deck-${randomUUID()}`;
    const f = await db.fresh({ poolMax: 3 }); // migrated, no deck
    const none: ApprovedCommissionSource = { approvedOperatorBp: async () => null };
    const a = failed(await settle(roundSvc(f.pool, undefined, none).create({ actorId: 'op-1', drawMode: 'auto' })));
    assert.ok(a instanceof RoundCommissionError, `no commission and no deck: ${String(a)}`);
    const c = failed(await settle(createRound(f.pool)));
    assert.ok(c instanceof RoundNoActiveDeckError, `commission, no deck, no live round: ${String(c)}`);
    // a live round without a deck (only possible by switching the deck check off): the one-live index refuses first
    await withTriggersDisabled(f, [['physical_rounds', 'physical_rounds_deck_check']], async (cl) => {
      await cl.query('BEGIN');
      await cl.query(`INSERT INTO physical_rounds (id, state, draw_mode, price_santim, winners_bp, operator_bp, player_limit, created_by) VALUES ('e5-live', 'selling', 'auto', 1000, 8000, 2000, 20, 'op-1')`);
      await cl.query(`INSERT INTO physical_round_transitions (round_id, from_state, to_state, command, actor_id) VALUES ('e5-live', NULL, 'selling', 'create', 'op-1')`);
      await new AuditLog(new PostgresAuditStore(cl), SECRET).append({ actorId: 'op-1', action: 'round.created', roundId: 'e5-live', payload: { note: 'E5' } });
      await cl.query('COMMIT');
    });
    const b = failed(await settle(createRound(f.pool)));
    assert.ok(b instanceof RoundAlreadyLiveError, `a live round and no deck: ${String(b)}`);
    await f.pool.end();
  });

  pgTest('E6: migration 0008 on a schema with a live round is refused (see L12)', async () => {
    SECRET = `deck-${randomUUID()}`;
    const f = await db.fresh({ poolMax: 2, migrate: false });
    await to0007(f);
    await legacyRound(f.pool, { id: 'e6-live', mode: 'auto' });
    await assert.rejects(runMigrations(f.pool, { lockKey: f.lockKey }), /finish or cancel every round before migration 0008/);
    assert.equal(await one(f.pool, `SELECT to_regclass('physical_card_decks')::text AS v`), null);
    await f.pool.end();
  });

  // ------------------------------------------------------------------ L1-L12: legacy data and migration 0008

  const to0007 = (f: FreshSchema) => runMigrations(f.pool, { lockKey: f.lockKey, migrations: loadMigrations().filter((m) => m.id <= '0007') });

  const ROUND_AUDIT: Record<string, string> = {
    create: 'round.created', start: 'round.started', pause: 'round.paused', resume: 'round.resumed', cancel: 'round.cancelled',
    declare_win: 'win.determined', settle: 'settlement.computed',
  };

  // Raw SQL with its transition row and audit record (the payloads the history validator expects), as 0002 requires. Never through
// the services.
  function legacyRound(pool: SqlPool, o: { id: string; mode: 'auto' | 'manual-keyed' }) {
    return uowOf(pool).run(async (tx) => {
      await tx.query(
        `INSERT INTO physical_rounds (id, state, draw_mode, price_santim, winners_bp, operator_bp, player_limit, created_by) VALUES ($1, 'selling', $2, 1000, 8500, 1500, 20, 'op-1')`,
        [o.id, o.mode],
      );
      await tx.query(`INSERT INTO physical_round_transitions (round_id, from_state, to_state, command, actor_id) VALUES ($1, NULL, 'selling', 'create', 'op-1')`, [o.id]);
      await tx.audit.append({ actorId: 'op-1', action: ROUND_AUDIT['create']!, roundId: o.id,
        payload: { drawMode: o.mode, priceSantim: 1000, winnersBp: 8500, operatorBp: 1500, playerLimit: 20 } });
    });
  }

  function legacyMove(pool: SqlPool, id: string, from: string, to: string, command: string, set: string, values: unknown[] = [], actor = 'op-1', reason: string | null = null) {
    return uowOf(pool).run(async (tx) => {
      await tx.query(`SELECT id FROM physical_rounds WHERE id = $1 FOR UPDATE`, [id]);
      const row = (await tx.query(`UPDATE physical_rounds SET state = '${to}', version = version + 1${set} WHERE id = $1 RETURNING version, order_commitment`, [id, ...values])).rows[0]!;
      await tx.query(`INSERT INTO physical_round_transitions (round_id, from_state, to_state, command, actor_id, reason) VALUES ($1, $2, $3, $4, $5, $6)`, [id, from, to, command, actor, reason]);
      const payload: Record<string, unknown> = { command, from, to, version: Number(row['version']) };
      if (command === 'cancel') payload['reason'] = reason;
      if (command === 'start' && row['order_commitment'] !== null) payload['orderCommitment'] = row['order_commitment'];
      await tx.audit.append({ actorId: actor, action: ROUND_AUDIT[command]!, roundId: id, payload });
    });
  }

  function legacySale(pool: SqlPool, roundId: string, cartela: number, label: string, playerCount: number) {
    return uowOf(pool).run(async (tx) => {
      const id = randomUUID();
      await tx.query(
        `INSERT INTO physical_sales (id, round_id, cartela_number, player_label, price_santim, client_request_id, sold_by) VALUES ($1, $2, $3, $4, 1000, $5, 'op-1')`,
        [id, roundId, cartela, label, `legacy-${cartela}-${roundId}`.slice(0, 64)],
      );
      await tx.audit.append({ actorId: 'op-1', action: 'sale.created', roundId, payload: { saleId: id, cartelaNumber: cartela, priceSantim: 1000, newPlayer: true, playerCount } });
    });
  }

  function legacyDraw(pool: SqlPool, roundId: string, seq: number, ball: number, source: 'server' | 'keyed') {
    return uowOf(pool).run(async (tx) => {
      const id = randomUUID();
      await tx.query(`INSERT INTO physical_draws (id, round_id, seq, ball, source, drawn_by) VALUES ($1, $2, $3, $4, $5, 'op-1')`, [id, roundId, seq, ball, source]);
      await tx.audit.append({ actorId: 'op-1', action: 'draw.number', roundId, payload: { drawId: id, seq, ball, source } });
    });
  }

  // The 0007 legacy data of section 6.3.
  async function writeLegacy(f: FreshSchema) {
    await new SettingsService({ uow: uowOf(f.pool), db: f.pool }).update({ actorId: ADMIN, key: 'operator_commission_bp', value: 1500, expectedVersion: 0 });
    await uowOf(f.pool).run(async (tx) => {
      const nums = range(1, 20);
      await tx.query(
        `INSERT INTO physical_cartelas (number, printed_code, registered_by) SELECT t.n, t.code, 'op-1' FROM unnest($1::smallint[], $2::text[]) AS t(n, code) ORDER BY t.n`,
        [nums, nums.map(formatCartelaCode)],
      );
      await tx.audit.append({ actorId: 'op-1', action: 'cartela.registered', payload: { count: 20, numbers: nums } });
    });
    // LR1: selling, two sales, cancelled while selling
    await legacyRound(f.pool, { id: 'LR1', mode: 'auto' });
    await legacySale(f.pool, 'LR1', 1, 'Abebe', 1);
    await legacySale(f.pool, 'LR1', 2, 'Kebede', 2);
    await legacyMove(f.pool, 'LR1', 'selling', 'cancelled', 'cancel', ', ended_at = now(), cancel_reason = $2', ['legacy LR1'], 'op-1', 'legacy LR1');
    // LR2: auto, one sale, started with its order, 5 draws, paused, cancelled by a main admin
    await legacyRound(f.pool, { id: 'LR2', mode: 'auto' });
    await legacySale(f.pool, 'LR2', 3, 'Almaz', 1);
    const order = createBallOrder();
    const salt = newCommitmentSalt();
    await legacyMove(f.pool, 'LR2', 'selling', 'drawing', 'start', ', started_at = now(), ball_order = $2::smallint[], order_salt = $3, order_commitment = $4',
      [`{${order.join(',')}}`, salt, commitBallOrder(order, salt)]);
    for (let i = 0; i < 5; i += 1) await legacyDraw(f.pool, 'LR2', i + 1, order[i]!, 'server');
    await legacyMove(f.pool, 'LR2', 'drawing', 'paused', 'pause', '');
    await legacyMove(f.pool, 'LR2', 'paused', 'cancelled', 'cancel', ', ended_at = now(), cancel_reason = $2', ['legacy LR2'], ADMIN, 'legacy LR2');
    // LR3: manual-keyed, one sale, started, 3 keyed draws, cancelled by a main admin. (W1b: a legacy drawing -> won round is refused by
    // 0014 and by the W1a history check; test/pg.winPending.test.ts covers that refusal.)
    await legacyRound(f.pool, { id: 'LR3', mode: 'manual-keyed' });
    await legacySale(f.pool, 'LR3', 4, 'Tigist', 1);
    await legacyMove(f.pool, 'LR3', 'selling', 'drawing', 'start', ', started_at = now()');
    for (const [i, b] of [10, 20, 30].entries()) await legacyDraw(f.pool, 'LR3', i + 1, b, 'keyed');
    await legacyMove(f.pool, 'LR3', 'drawing', 'cancelled', 'cancel', ', ended_at = now(), cancel_reason = $2', ['legacy LR3'], ADMIN, 'legacy LR3');
    return { lr2Order: order.slice(0, 5) };
  }

  const ROUNDS_0007 = ['id', 'round_number', 'state', 'draw_mode', 'price_santim', 'winners_bp', 'operator_bp', 'player_limit', 'ball_order', 'order_salt',
    'order_commitment', 'created_at', 'created_by', 'started_at', 'ended_at', 'cancel_reason', 'version'];

  async function tableSnapshot(f: FreshSchema): Promise<Record<string, string>> {
    const md5 = async (sql: string) => String(await one(f.pool, sql));
    const cols = ROUNDS_0007.map((c) => `r.${c}::text`).join(", '|', ");
    return {
      physical_rounds: await md5(`SELECT count(*) || ':' || coalesce(md5(string_agg(concat(${cols}), '#' ORDER BY r.id)), '-') AS v FROM physical_rounds r`),
      physical_round_transitions: await md5(`SELECT count(*) || ':' || coalesce(md5(string_agg(t::text, '#' ORDER BY t.id)), '-') AS v FROM physical_round_transitions t`),
      physical_sales: await md5(`SELECT count(*) || ':' || coalesce(md5(string_agg(s::text, '#' ORDER BY s.id)), '-') AS v FROM physical_sales s`),
      physical_draws: await md5(`SELECT count(*) || ':' || coalesce(md5(string_agg(d::text, '#' ORDER BY d.id)), '-') AS v FROM physical_draws d`),
      physical_cartelas: await md5(`SELECT count(*) || ':' || coalesce(md5(string_agg(c::text, '#' ORDER BY c.number)), '-') AS v FROM physical_cartelas c`),
      physical_settings: await md5(`SELECT count(*) || ':' || coalesce(md5(string_agg(s::text, '#' ORDER BY s.key)), '-') AS v FROM physical_settings s`),
      physical_audit: await md5(`SELECT count(*) || ':' || coalesce(md5(string_agg(a::text, '#' ORDER BY a.seq)), '-') AS v FROM physical_audit a`),
      physical_schema_migrations: await md5(`SELECT count(*) || ':' || coalesce(md5(string_agg(m::text, '#' ORDER BY m.id)), '-') AS v FROM physical_schema_migrations m WHERE m.id <= '0007'`),
    };
  }

  pgTest('legacy data and migration 0008: L1-L11 on a 0007 schema with three final rounds', async () => {
    SECRET = `deck-${randomUUID()}`;
    const f = await db.fresh({ poolMax: 4, migrate: false });
    const t = buildAccessApp(f.pool);
    SECRET = t.cfg.auditSecret; // the app's writes (PIN, operator, decks) join the same chain as the legacy data
    assert.deepEqual((await to0007(f)).applied, ['0001', '0002', '0003', '0004', '0005', '0006', '0007']);
    const columns = (await f.pool.query(`SELECT column_name AS c FROM information_schema.columns WHERE table_schema = $1 AND table_name = 'physical_rounds' ORDER BY ordinal_position`, [f.schema])).rows.map((r) => r['c']);
    assert.deepEqual(columns, ROUNDS_0007, 'the 0007 column list written out above');
    const { lr2Order } = await writeLegacy(f);
    const before = await tableSnapshot(f);
    const chainBefore = await verifyChain(f.pool);
    assert.equal(chainBefore.ok, true);

    // L1
    const res = await runMigrations(f.pool, { lockKey: f.lockKey });
    assert.deepEqual(res.applied, ['0008', '0009', '0010', '0011', '0012', '0013', '0014', '0015', '0016', '0017', '0018', '0019', '0020'], '0009 (P5-C), 0010, 0011 and 0012 (B3a) follow: every legacy round is final; pg.pattern P16 checks it changes no legacy row');
    const m8 = loadMigrations().find((m) => m.id === '0008')!;
    assert.equal(await one(f.pool, `SELECT checksum AS v FROM physical_schema_migrations WHERE id = '0008'`), (await import('../src/db/migrate.ts')).checksumOf(m8.sql));
    for (const tbl of ['physical_card_decks', 'physical_cards', 'physical_active_deck', 'physical_deck_cartelas']) assert.equal(await one(f.pool, `SELECT to_regclass($1)::text AS v`, [tbl]), tbl);
    assert.deepEqual((await f.pool.query(`SELECT deck_id FROM physical_active_deck`)).rows, [{ deck_id: null }]);
    // L2
    assert.deepEqual(await tableSnapshot(f), before, 'every legacy table identical (physical_rounds over its 0007 columns)');
    // L3
    assert.deepEqual(await verifyChain(f.pool), chainBefore, '0008 wrote no audit record');
    // L4
    assert.deepEqual((await f.pool.query(`SELECT id, deck_id FROM physical_rounds ORDER BY id`)).rows, [{ id: 'LR1', deck_id: null }, { id: 'LR2', deck_id: null }, { id: 'LR3', deck_id: null }]);

    // L5: readable through the code
    const rs = roundSvc(f.pool);
    for (const id of ['LR1', 'LR2', 'LR3']) {
      const v = await rs.get(id);
      assert.equal(v?.deckId, null, id);
      assert.ok((await rs.history(id)).length >= 2, id);
    }
    assert.deepEqual((await rs.list()).map((r) => [r.id, r.state, r.deckId]).sort(), [['LR1', 'cancelled', null], ['LR2', 'cancelled', null], ['LR3', 'cancelled', null]]);
    const valid = await validateAllRounds(f.pool);
    assert.deepEqual([valid.roundsChecked, valid.damaged], [3, null], 'the history reader rebuilds every legacy round');
    const boss = t.account({ isMainAdmin: true });
    const op = t.account({ isMainAdmin: false });
    assert.equal((await t.send('POST', '/pin', boss, { newPin: '482916' })).status, 201);
    assert.equal((await t.send('POST', '/operators', boss, { userId: op.user.id, pin: '482916' })).status, 201);
    const lr2 = await t.send('GET', '/rounds/LR2', op);
    assert.deepEqual([lr2.status, (lr2.json['round'] as Record<string, unknown>)['deckId']], [200, null]);
    const draws = await t.send('GET', '/rounds/LR2/draws', op);
    assert.deepEqual((draws.json['draws'] as Array<{ sequence: number; ball: number }>).map((d) => [d.sequence, d.ball]), lr2Order.map((b, i) => [i + 1, b]));
    const dash = await t.send('GET', '/dashboard', op);
    assert.equal(dash.status, 200, dash.text);
    assert.equal(dash.json['liveRound'], null);
    const today = dash.json['today'] as Record<string, number>;
    assert.deepEqual([today['roundsCreated'], today['roundsStarted'], today['roundsCancelled']], [3, 2, 3]); // W1b: LR3 is cancelled (formerly won)
    assert.equal((dash.json['cartelas'] as Record<string, number>)['registered'], 0, 'no deck is active: nothing counts as registered');

    // L6: no active deck
    const auditBefore = await num(f.pool, `SELECT count(*)::int AS v FROM physical_audit`);
    const refused = await t.send('POST', '/rounds', op, { drawMode: 'auto' });
    assert.deepEqual([refused.status, refused.json['code']], [409, 'no_active_deck']);
    assert.equal(await num(f.pool, `SELECT count(*)::int AS v FROM physical_rounds`), 3);
    assert.equal(await num(f.pool, `SELECT count(*)::int AS v FROM physical_audit`), auditBefore);

    // L8: legacy rounds cannot sell
    const ss = new SaleService({ entitlement: ENTITLED, uow: uowOf(f.pool), db: f.pool });
    for (const id of ['LR1', 'LR2', 'LR3']) {
      const e = failed(await settle(ss.sell({ actorId: 'op-1', roundId: id, cartela: 9, playerLabel: 'Abebe', clientRequestId: `l8-${id}-request` })));
      assert.ok(e instanceof SaleRoundNotSellingError, `${id}: ${String(e)}`);
    }
    const raw = await uowOf(f.pool).run(async (tx) => {
      await tx.query(`INSERT INTO physical_sales (id, round_id, cartela_number, player_label, price_santim, client_request_id, sold_by) VALUES ('l8-raw', 'LR3', 9, 'Abebe', 1000, 'l8-raw-request', 'op-1')`);
      await tx.audit.append({ actorId: 'op-1', action: 'sale.created', roundId: 'LR3', payload: { saleId: 'l8-raw', cartelaNumber: 9, priceSantim: 1000, newPlayer: true, playerCount: 1 } });
    }).then(() => null, (err: unknown) => err);
    assert.match(String((raw as Error).message), /sales are allowed only while selling/);
    assert.notEqual(constraintOf(raw), 'physical_sales_deck_registered', 'the 0003 error, not the deck error');
    assert.equal(await num(f.pool, `SELECT count(*)::int AS v FROM physical_sales`), 4);

    // L9: legacy rounds cannot resume, start or draw; recovery changes nothing
    for (const id of ['LR1', 'LR2', 'LR3']) {
      for (const cmd of ['resume', 'start'] as const) {
        const e = failed(await settle(rs[cmd]({ roundId: id, actorId: 'op-1' })));
        assert.ok(e instanceof RoundTransitionError && e.reason === 'final_state', `${cmd} ${id}: ${String(e)}`);
      }
      for (const to of ['selling', 'drawing']) {
        await assert.rejects(f.pool.query(`UPDATE physical_rounds SET state = '${to}', version = version + 1 WHERE id = $1`, [id]), `${to} ${id}`);
      }
    }
    const lateDraw = await uowOf(f.pool).run(async (tx) => {
      await tx.query(`INSERT INTO physical_draws (id, round_id, seq, ball, source, drawn_by) VALUES ('l9-draw', 'LR2', 6, $1, 'server', 'op-1')`, [75]);
      await tx.audit.append({ actorId: 'op-1', action: 'draw.number', roundId: 'LR2', payload: { drawId: 'l9-draw', seq: 6, ball: 75, source: 'server' } });
    }).then(() => null, (err: unknown) => err);
    assert.ok(lateDraw !== null, 'a draw on a cancelled round is refused by 0004');
    const recovery = await new RecoveryService({ pool: f.pool, rounds: roundSvc(f.pool) }).run();
    assert.deepEqual(recovery.recovered, []);

    // L10: the deck of a legacy round cannot be set
    const lr1Before = await one(f.pool, `SELECT r::text AS v FROM physical_rounds r WHERE id = 'LR1'`);
    const setDeck = await f.pool.query(`UPDATE physical_rounds SET deck_id = 1 WHERE id = 'LR1'`).then(() => null, (err: unknown) => err);
    assert.ok(setDeck !== null);
    assert.doesNotMatch(String((setDeck as Error).message), /the deck of a round never changes/, 'the 0002 guard refuses first');
    assert.equal(await one(f.pool, `SELECT r::text AS v FROM physical_rounds r WHERE id = 'LR1'`), lr1Before);
    assert.deepEqual(await tableSnapshot(f).then((s) => s.physical_rounds), before.physical_rounds);

    // L7: a new round with an active deck
    const created = await t.send('POST', '/decks', boss, { clientRequestId: 'legacy-create-1', pin: '482916' });
    assert.equal(created.status, 201, created.text);
    const activated = await t.send('POST', '/decks/1/activate', boss, { clientRequestId: 'legacy-activate-1', pin: '482916' });
    assert.equal(activated.status, 200, activated.text);
    const fresh = await t.send('POST', '/rounds', op, { drawMode: 'auto' });
    assert.deepEqual([fresh.status, (fresh.json['round'] as Record<string, unknown>)['deckId']], [201, 1]);
    assert.equal(await num(f.pool, `SELECT count(*)::int AS v FROM physical_rounds WHERE id IN ('LR1', 'LR2', 'LR3') AND deck_id IS NULL`), 3);

    // L11: legacy cartelas
    const shown = await t.send('GET', '/cartelas', op);
    assert.deepEqual([shown.json['deckId'], shown.json['count']], [1, 0]);
    const cartelaRegs = await audits(f.pool, 'cartela.registered');
    const reg = await t.send('POST', '/cartelas', op, { list: '1-20' });
    assert.equal(reg.status, 201, reg.text);
    assert.equal(await audits(f.pool, 'cartela.registered'), cartelaRegs, 'no second cartela.registered');
    assert.equal(await audits(f.pool, 'deck.cartelas.registered'), 1);
    assert.equal((await tableSnapshot(f)).physical_cartelas, before.physical_cartelas, 'physical_cartelas unchanged');
    assert.deepEqual(await deckNumbers(f.pool, 1), range(1, 20));
    assert.equal((await verifyChain(f.pool)).ok, true);
    await f.pool.end();
  });

  pgTest('L12: 0008 on a schema with a live round is refused and changes nothing; after the round is cancelled, 0008 applies', async () => {
    SECRET = `deck-${randomUUID()}`;
    const f = await db.fresh({ poolMax: 2, migrate: false });
    await to0007(f);
    await legacyRound(f.pool, { id: 'LR0', mode: 'auto' });
    const lr0 = await one(f.pool, `SELECT r::text AS v FROM physical_rounds r WHERE id = 'LR0'`);
    await assert.rejects(runMigrations(f.pool, { lockKey: f.lockKey }), /finish or cancel every round before migration 0008/);
    for (const tbl of ['physical_card_decks', 'physical_cards', 'physical_active_deck', 'physical_deck_cartelas']) assert.equal(await one(f.pool, `SELECT to_regclass($1)::text AS v`, [tbl]), null, tbl);
    assert.equal(await num(f.pool, `SELECT count(*)::int AS v FROM physical_schema_migrations WHERE id = '0008'`), 0);
    assert.equal(await one(f.pool, `SELECT r::text AS v FROM physical_rounds r WHERE id = 'LR0'`), lr0);
    await legacyMove(f.pool, 'LR0', 'selling', 'cancelled', 'cancel', ', ended_at = now(), cancel_reason = $2', ['before 0008'], ADMIN, 'before 0008');
    assert.deepEqual((await runMigrations(f.pool, { lockKey: f.lockKey })).applied, ['0008', '0009', '0010', '0011', '0012', '0013', '0014', '0015', '0016', '0017', '0018', '0019', '0020']); // 0009 (P5-C), 0010, 0011 and 0012 (B3a) follow
    assert.equal(await one(f.pool, `SELECT deck_id AS v FROM physical_rounds WHERE id = 'LR0'`), null);
    assert.equal((await verifyChain(f.pool)).ok, true);
    await f.pool.end();
  });
});
