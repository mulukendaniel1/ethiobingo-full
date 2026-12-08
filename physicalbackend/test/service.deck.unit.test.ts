// P5-B1 unit tests: DeckService against an in-memory stand-in for the deck tables. No PostgreSQL needed.
// The fake answers the statements of src/db/deckRepository.ts by their text, records them in order, and keeps the open
// transaction's changes apart so a refusal can be shown to roll back. Real SQL, triggers and concurrency: test/pg.deck.test.ts.
import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import {
  DECK_ACTIVATED_ACTION,
  DECK_CREATED_ACTION,
  DeckInputError,
  DeckNotFoundError,
  DeckRangeError,
  DeckService,
  DeckServiceError,
  parseDeckId,
  type DeckTxRunner,
} from '../src/services/deckService.ts';
import { DECK_SIZE, deckHash, seededRng } from '../src/domain/cardDeck.ts';
import type { AuditEntryInput, AuditRecord } from '../src/lib/audit.ts';
import type { SqlQueryable, SqlResult } from '../src/db/pgTypes.ts';
import type { Tx } from '../src/db/unitOfWork.ts';

type Row = Record<string, unknown>;
const res = (rows: Row[] = [], rowCount = rows.length): SqlResult => ({ rows, rowCount });
const clone = (m: Map<number, Row>) => new Map([...m].map(([k, v]) => [k, { ...v }]));

class FakeDecks implements DeckTxRunner {
  decks = new Map<number, Row>();
  cards = new Map<number, Array<{ number: number; cells: number[]; fp: string }>>();
  active: number | null = null;
  liveRound: string | null = null;
  audits: AuditEntryInput[] = [];
  steps: string[] = [];
  rollbacks = 0;
  failOn: { step: string; err: unknown } | null = null;

  #answer(text: string, v: unknown[], s: { decks: Map<number, Row>; active: number | null; cards: Map<number, unknown[]> }): SqlResult {
    const t = text.replace(/\s+/g, ' ').trim();
    const step = (name: string) => {
      this.steps.push(name);
      if (this.failOn?.step === name) throw this.failOn.err;
    };
    if (/^SELECT deck_id FROM physical_active_deck WHERE singleton FOR UPDATE$/.test(t)) return step('lock update'), res([{ deck_id: s.active }]);
    if (/^SELECT deck_id FROM physical_active_deck WHERE singleton FOR SHARE$/.test(t)) return step('lock share'), res([{ deck_id: s.active }]);
    if (/^SELECT id FROM physical_rounds WHERE state IN/.test(t)) return step('live round'), res(this.liveRound ? [{ id: this.liveRound }] : []);
    if (/FROM physical_card_decks WHERE create_request_id = \$1$/.test(t)) return step('find create request'), res([...s.decks.values()].filter((d) => d['create_request_id'] === v[0]));
    if (/FROM physical_card_decks WHERE activate_request_id = \$1$/.test(t)) return step('find activate request'), res([...s.decks.values()].filter((d) => d['activate_request_id'] === v[0]));
    if (/FROM physical_card_decks WHERE id = \$1$/.test(t)) return step('find'), res(s.decks.has(v[0] as number) ? [s.decks.get(v[0] as number)!] : []);
    if (/FROM physical_card_decks ORDER BY id DESC$/.test(t)) return step('list'), res([...s.decks.values()].sort((a, b) => (b['id'] as number) - (a['id'] as number)));
    if (/^SELECT COALESCE\(max\(id\), 0\) \+ 1 AS n/.test(t)) return step('next id'), res([{ n: Math.max(0, ...s.decks.keys()) + 1 }]);
    if (/^INSERT INTO physical_card_decks/.test(t)) {
      step('insert deck');
      const [id, label, cardCount, hash, createdBy, requestId] = v as [number, string, number, string, string, string];
      s.decks.set(id, {
        id, label, card_count: cardCount, deck_hash: hash, created_by: createdBy, created_at: '2026-11-25T08:00:00Z', create_request_id: requestId,
        activated_at: null, activate_request_id: null, retired_at: null,
      });
      return res([], 1);
    }
    if (/^INSERT INTO physical_cards/.test(t)) {
      step('insert cards');
      const [id, numbers, cells, fps] = v as [number, number[], string[], string[]];
      s.cards.set(id, numbers.map((n, i) => ({ number: n, cells: cells[i]!.split(',').map(Number), fp: fps[i]! })));
      return res([], numbers.length);
    }
    if (/^UPDATE physical_card_decks SET retired_at/.test(t)) {
      step('retire');
      const d = s.decks.get(v[0] as number);
      if (!d || d['retired_at'] !== null || d['activated_at'] === null) return res([], 0);
      d['retired_at'] = '2026-11-25T09:00:00Z';
      return res([], 1);
    }
    if (/^UPDATE physical_card_decks SET activated_at/.test(t)) {
      step('activate');
      const d = s.decks.get(v[0] as number);
      if (!d || d['activated_at'] !== null) return res([], 0);
      d['activated_at'] = '2026-11-25T09:00:00Z';
      d['activate_request_id'] = v[1];
      return res([], 1);
    }
    if (/^UPDATE physical_active_deck SET deck_id = \$1/.test(t)) return step('set active'), (s.active = v[0] as number), res([], 1);
    if (/^SELECT actor_id, payload FROM physical_audit WHERE action = 'card\.deck\.activated'/.test(t)) {
      step('activation record'); // the committed audit records, as PostgreSQL would return them
      return res(this.audits.filter((a) => a.action === 'card.deck.activated' && String((a.payload as Record<string, unknown>)['deckId']) === v[0])
        .map((a) => ({ actor_id: a.actorId, payload: JSON.stringify(a.payload) })));
    }
    if (/FROM physical_cards WHERE deck_id = \$1 AND number BETWEEN/.test(t)) {
      step('cards');
      const [id, from, to] = v as [number, number, number];
      return res(((s.cards.get(id) ?? []) as Array<{ number: number; cells: number[]; fp: string }>).filter((c) => c.number >= from && c.number <= to)
        .map((c) => ({ deck_id: id, number: c.number, cells: c.cells, fingerprint: c.fp })));
    }
    throw new Error(`unexpected statement: ${t}`);
  }

  // Reads outside a transaction see the committed state.
  readonly db: SqlQueryable = { query: async (text: string, values: unknown[] = []) => this.#answer(text, values, this as never) };

  async run<T>(fn: (tx: Tx) => Promise<T>): Promise<T> {
    const s = { decks: clone(this.decks), active: this.active, cards: new Map(this.cards) as Map<number, unknown[]> };
    const audits: AuditEntryInput[] = [];
    const tx: Tx = {
      query: async (text: string, values: unknown[] = []) => this.#answer(text, values, s),
      audit: {
        append: async (input: AuditEntryInput): Promise<AuditRecord> => (this.steps.push('audit'), audits.push(input), { seq: this.audits.length + audits.length } as AuditRecord),
        verify: async () => ({ ok: true, count: 0, head: null }),
      },
    };
    try {
      const out = await fn(tx);
      if (audits.length === 0) throw new Error('the transaction wrote no audit record, so it was rolled back'); // what UnitOfWork does
      this.decks = s.decks;
      this.active = s.active;
      this.cards = s.cards as never;
      this.audits.push(...audits);
      return out;
    } catch (err) {
      this.rollbacks += 1;
      throw err;
    }
  }

  service(): DeckService {
    return new DeckService({ uow: this, db: this.db, rng: seededRng(11) });
  }
}

const refused = async (p: Promise<unknown>, code: string) => {
  await assert.rejects(p, (e: unknown) => {
    assert.ok(e instanceof DeckServiceError, String(e));
    assert.equal(e.code, code);
    return true;
  });
};
const created = async (f: FakeDecks, requestId = 'create-0001') => (await f.service().create({ actorId: 'admin-1', clientRequestId: requestId })).deck;
const activated = async (f: FakeDecks, deckId: number, requestId = 'activate-0001') => f.service().activate({ actorId: 'admin-1', deckId, clientRequestId: requestId });

describe('DeckService.create', () => {
  test('steps in order; one deck of 400 cards labelled D1; one card.deck.created record with exactly the approved payload', async () => {
    const f = new FakeDecks();
    const r = await f.service().create({ actorId: 'admin-1', clientRequestId: 'create-0001' });
    assert.deepEqual(f.steps, ['find create request', 'next id', 'insert deck', 'insert cards', 'audit', 'find']);
    assert.equal(r.replayed, false);
    assert.deepEqual([r.deck.id, r.deck.label, r.deck.status, r.deck.cardCount], [1, 'D1', 'pending', DECK_SIZE]);
    const cards = f.cards.get(1)!;
    assert.equal(cards.length, 400);
    assert.equal(r.deck.deckHash, deckHash(cards.map((c) => c.cells)));
    assert.deepEqual(f.audits, [{ actorId: 'admin-1', action: DECK_CREATED_ACTION, payload: { deckId: 1, label: 'D1', cardCount: 400, deckHash: r.deck.deckHash } }]);
    assert.equal(f.steps.filter((s) => s.startsWith('lock')).length, 0, 'creation takes no lock on the active deck');
  });

  test('the same clientRequestId answers with the same deck and writes nothing', async () => {
    const f = new FakeDecks();
    const first = await created(f);
    f.steps = [];
    const again = await f.service().create({ actorId: 'admin-1', clientRequestId: 'create-0001' });
    assert.equal(again.replayed, true);
    assert.equal(again.deck.id, first.id);
    assert.deepEqual(f.steps, ['find create request']);
    assert.equal(f.audits.length, 1);
  });

  test('23505 on the one-pending index, the primary key or the label is deck_pending_activation; nothing is kept', async () => {
    for (const constraint of ['physical_card_decks_one_pending', 'physical_card_decks_pk', 'physical_card_decks_label_uq']) {
      const f = new FakeDecks();
      f.failOn = { step: 'insert deck', err: Object.assign(new Error('duplicate key'), { code: '23505', constraint }) };
      await refused(f.service().create({ actorId: 'admin-1', clientRequestId: 'create-0001' }), 'deck_pending_activation');
      assert.equal(f.decks.size, 0, constraint);
      assert.equal(f.audits.length, 0);
      assert.equal(f.rollbacks, 1);
    }
  });

  test('23505 on the create request id (the same request committed concurrently) answers as a replay', async () => {
    const f = new FakeDecks();
    await created(f);
    const g = new FakeDecks();
    g.decks = f.decks;
    // The first lookup finds nothing (as if the other transaction had not committed yet), the insert then collides.
    let first = true;
    const inner = g.db.query.bind(g.db);
    const svc = new DeckService({
      uow: {
        run: (fn) => g.run(async (tx) => fn({
          ...tx,
          query: async (text: string, values?: unknown[]) => {
            if (first && /create_request_id = \$1/.test(text)) return (first = false), res([]);
            if (/^INSERT INTO physical_card_decks/.test(text.trim())) throw Object.assign(new Error('duplicate key'), { code: '23505', constraint: 'physical_card_decks_create_request_uq' });
            return tx.query(text, values);
          },
        })),
      },
      db: { query: inner },
      rng: seededRng(3),
    });
    const r = await svc.create({ actorId: 'admin-1', clientRequestId: 'create-0001' });
    assert.deepEqual([r.replayed, r.deck.id], [true, 1]);
  });

  // A retry sent while the original creation is still running: its lookup sees nothing, its insert waits and then fails on the
  // primary key (both computed the same id). The lookup after the failure finds the original deck.
  function concurrentRetry(f: FakeDecks, constraint: string) {
    const g = new FakeDecks();
    g.decks = f.decks;
    g.audits = f.audits;
    let first = true;
    return new DeckService({
      uow: {
        run: (fn) => g.run(async (tx) => fn({
          ...tx,
          query: async (text: string, values?: unknown[]) => {
            if (first && /create_request_id = \$1/.test(text)) return (first = false), res([]);
            if (/^INSERT INTO physical_card_decks/.test(text.trim())) throw Object.assign(new Error('duplicate key'), { code: '23505', constraint });
            return tx.query(text, values);
          },
        })),
      },
      db: g.db,
      rng: seededRng(3),
    });
  }

  test('a concurrent retry of the same request that fails on the primary key or the one-pending index is a replay, not a 409', async () => {
    for (const constraint of ['physical_card_decks_pk', 'physical_card_decks_one_pending', 'physical_card_decks_label_uq']) {
      const f = new FakeDecks();
      const original = await created(f);
      const r = await concurrentRetry(f, constraint).create({ actorId: 'admin-1', clientRequestId: 'create-0001' });
      assert.deepEqual([r.replayed, r.deck.id, r.deck.deckHash], [true, 1, original.deckHash], constraint);
      assert.equal(f.decks.size, 1);
      assert.equal(f.audits.length, 1);
    }
  });

  test('request ownership: another main admin reusing a creation request id gets idempotency_conflict, also when concurrent', async () => {
    const f = new FakeDecks();
    await created(f);
    await refused(f.service().create({ actorId: 'admin-2', clientRequestId: 'create-0001' }), 'idempotency_conflict');
    await refused(concurrentRetry(f, 'physical_card_decks_pk').create({ actorId: 'admin-2', clientRequestId: 'create-0001' }), 'idempotency_conflict');
    assert.deepEqual([f.decks.size, f.audits.length], [1, 1]);
  });

  test('any other write error is passed on unchanged', async () => {
    const f = new FakeDecks();
    const boom = Object.assign(new Error('check violated'), { code: '23514', constraint: 'physical_cards_cells_valid' });
    f.failOn = { step: 'insert cards', err: boom };
    await assert.rejects(f.service().create({ actorId: 'admin-1', clientRequestId: 'create-0001' }), (e) => e === boom);
  });

  test('a bad actor or clientRequestId is refused before any statement', async () => {
    const f = new FakeDecks();
    await refused(f.service().create({ actorId: '', clientRequestId: 'create-0001' }), 'invalid_actor');
    for (const id of [undefined, 'short', 'x'.repeat(65), 'has space1', 12345678]) {
      await assert.rejects(f.service().create({ actorId: 'admin-1', clientRequestId: id }), (e: unknown) => e instanceof DeckInputError && e.field === 'clientRequestId', String(id));
    }
    assert.deepEqual(f.steps, []);
  });
});

describe('DeckService.activate', () => {
  test('first activation: lock FOR UPDATE, live-round check, repeat lookup, target, activate, pointer, audit; previousDeckId null', async () => {
    const f = new FakeDecks();
    await created(f);
    f.steps = [];
    const r = await activated(f, 1);
    assert.deepEqual(f.steps, ['lock update', 'live round', 'find activate request', 'find', 'activate', 'set active', 'audit', 'find']);
    assert.deepEqual([r.replayed, r.previousDeckId, r.deck.status], [false, null, 'active']);
    assert.equal(f.active, 1);
    assert.deepEqual(f.audits[1], { actorId: 'admin-1', action: DECK_ACTIVATED_ACTION, payload: { deckId: 1, previousDeckId: null } });
  });

  test('switching decks retires the previous one first, then activates; the record names both', async () => {
    const f = new FakeDecks();
    await created(f);
    await activated(f, 1);
    await created(f, 'create-0002');
    f.steps = [];
    const r = await activated(f, 2, 'activate-0002');
    assert.deepEqual(f.steps, ['lock update', 'live round', 'find activate request', 'find', 'retire', 'activate', 'set active', 'audit', 'find']);
    assert.equal(r.previousDeckId, 1);
    assert.equal(f.active, 2);
    assert.equal(f.decks.get(1)!['retired_at'] !== null, true);
    assert.deepEqual(f.audits.at(-1)?.payload, { deckId: 2, previousDeckId: 1 });
  });

  test('a live round refuses with deck_round_live and nothing changes', async () => {
    const f = new FakeDecks();
    await created(f);
    f.liveRound = 'r-9';
    await refused(activated(f, 1), 'deck_round_live');
    assert.equal(f.active, null);
    assert.equal(f.decks.get(1)!['activated_at'], null);
    assert.equal(f.audits.length, 1);
  });

  test('unknown, already active and retired targets are refused', async () => {
    const f = new FakeDecks();
    await assert.rejects(activated(f, 4), DeckNotFoundError);
    await created(f);
    await activated(f, 1);
    await refused(activated(f, 1, 'activate-0009'), 'deck_already_active');
    await created(f, 'create-0002');
    await activated(f, 2, 'activate-0002');
    await refused(activated(f, 1, 'activate-0010'), 'deck_retired');
    assert.equal(f.active, 2);
  });

  test('a repeat answers with the original result: the same previousDeckId as the first answer, nothing written', async () => {
    const f = new FakeDecks();
    await created(f);
    await activated(f, 1, 'activate-0001');
    await f.service().create({ actorId: 'admin-1', clientRequestId: 'create-0002' });
    const first = await activated(f, 2, 'activate-0002');
    assert.deepEqual([first.replayed, first.previousDeckId], [false, 1]);
    const again = await activated(f, 2, 'activate-0002');
    assert.deepEqual([again.replayed, again.previousDeckId, again.deck.id, again.deck.status], [true, 1, 2, 'active']);
    const firstOfAll = await activated(f, 1, 'activate-0001'); // D1 is retired now: its repeat still names no previous deck
    assert.deepEqual([firstOfAll.replayed, firstOfAll.previousDeckId, firstOfAll.deck.status], [true, null, 'retired']);
    assert.equal(f.audits.filter((a) => a.action === DECK_ACTIVATED_ACTION).length, 2);
  });

  test('request ownership: another main admin reusing an activation request id gets idempotency_conflict, never the result', async () => {
    const f = new FakeDecks();
    await created(f);
    await activated(f, 1, 'activate-0001');
    const before = f.audits.length;
    await refused(f.service().activate({ actorId: 'admin-2', deckId: 1, clientRequestId: 'activate-0001' }), 'idempotency_conflict');
    assert.equal(f.audits.length, before);
  });

  test('an activated deck without its activation record is an error, never a replay', async () => {
    const f = new FakeDecks();
    await created(f);
    await activated(f, 1, 'activate-0001');
    f.audits = f.audits.filter((a) => a.action !== DECK_ACTIVATED_ACTION);
    await assert.rejects(activated(f, 1, 'activate-0001'), /has no activation record/);
  });

  test('the same clientRequestId replays (even while a round is live); for another deck it is idempotency_conflict', async () => {
    const f = new FakeDecks();
    await created(f);
    await activated(f, 1);
    f.liveRound = 'r-1';
    const again = await activated(f, 1);
    assert.deepEqual([again.replayed, again.deck.id], [true, 1]);
    await refused(activated(f, 2), 'idempotency_conflict');
    assert.equal(f.audits.length, 2);
  });

  test('a bad deck id is refused before any statement', async () => {
    const f = new FakeDecks();
    for (const id of [0, -1, 1.5, '1', null]) {
      await assert.rejects(activated(f, id as never), (e: unknown) => e instanceof DeckInputError && e.field === 'deckId', String(id));
    }
    assert.deepEqual(f.steps, []);
  });
});

describe('DeckService reads', () => {
  test('list is newest first and names the active deck', async () => {
    const f = new FakeDecks();
    assert.deepEqual(await f.service().list(), { activeDeckId: null, decks: [] });
    await created(f);
    await activated(f, 1);
    await created(f, 'create-0002');
    const l = await f.service().list();
    assert.equal(l.activeDeckId, 1);
    assert.deepEqual(l.decks.map((d) => [d.id, d.status]), [[2, 'pending'], [1, 'active']]);
  });

  test('cards: a range of 1..400, from <= to; an unknown deck is deck_not_found', async () => {
    const f = new FakeDecks();
    await created(f);
    const cards = await f.service().cards(1, 7, 9);
    assert.deepEqual(cards.map((c) => c.number), [7, 8, 9]);
    assert.equal((await f.service().cards(1, 1, 400)).length, 400);
    for (const [from, to] of [[0, 5], [5, 401], [9, 7], [1.5, 3], ['1', 3], [undefined, 3]]) {
      await assert.rejects(f.service().cards(1, from, to), DeckRangeError, `${from}..${to}`);
    }
    await assert.rejects(f.service().cards(2, 1, 1), DeckNotFoundError);
    await assert.rejects(f.service().cards('1', 1, 1), DeckInputError);
  });

  test('parseDeckId: digits only, from 1, no sign or leading zero', () => {
    assert.equal(parseDeckId('1'), 1);
    assert.equal(parseDeckId('12'), 12);
    assert.equal(parseDeckId(3), 3);
    for (const v of ['0', '01', '-1', '+1', '1.0', ' 1', '', 'x', '1234567890', 0, 1.5, null, undefined]) assert.equal(parseDeckId(v), null, String(v));
  });
});
