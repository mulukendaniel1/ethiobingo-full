// Stage 4E unit tests: SaleService against in-memory stores and a scripted transaction runner. No PostgreSQL needed.
// The fake keeps committed state and restores it when a sale fails, so the tests show what commits and what rolls back.
// The fake's player key is a stand-in: in production the key comes from PostgreSQL. Real SQL and concurrency: test/pg.sale.test.ts.
import { ENTITLED } from './helpers/entitlement.ts';
import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { inspect } from 'node:util';
import {
  PLAYER_LABEL_RAW_MAX,
  SALE_CREATED_ACTION,
  SaleActorError,
  SaleAlreadySoldError,
  SaleIdempotencyError,
  SaleInputError,
  SaleNotRegisteredError,
  SalePlayerLimitError,
  SaleRoundNotFoundError,
  SaleRoundNotSellingError,
  SaleService,
  SaleServiceError,
  validateClientRequestId,
  validatePlayerLabel,
  type CartelaLookup,
} from '../src/services/saleService.ts';
import { ROUND_PLAYER_LIMIT, RoundService, RoundTransitionError, type TxRunner } from '../src/services/roundService.ts';
import { SaleWriteError, type NewSale, type SaleStore, type SaleView } from '../src/db/salesRepository.ts';
import type { RoundStore, RoundView } from '../src/db/roundRepository.ts';
import { ROUND_STATES, type RoundState } from '../src/domain/roundStateMachine.ts';
import { formatCartelaCode } from '../src/domain/cartela.ts';
import type { AuditEntryInput, AuditRecord } from '../src/lib/audit.ts';
import type { SqlQueryable } from '../src/db/pgTypes.ts';
import type { Tx } from '../src/db/unitOfWork.ts';
import { formatLogLine } from '../src/lib/log.ts';

const fakeKey = (raw: string) => raw.normalize('NFC').replace(/\s+/gu, ' ').trim().toLowerCase(); // stand-in for physical_player_key
const fakeLabel = (raw: string) => raw.normalize('NFC').replace(/\s+/gu, ' ').trim();

interface State {
  rounds: Map<string, RoundView>;
  sales: SaleView[];
  audits: AuditEntryInput[];
}
const clone = (s: State): State => ({ rounds: new Map(s.rounds), sales: [...s.sales], audits: [...s.audits] });

const roundView = (o: Partial<RoundView> = {}): RoundView => ({
  id: 'r1', roundNumber: 1, state: 'selling', drawMode: 'auto', priceSantim: 1000, winnersBp: 8500, operatorBp: 1500, playerLimit: ROUND_PLAYER_LIMIT,
  orderCommitment: null, createdAt: '2026-11-16T10:00:00.000Z', createdBy: 'op-1', startedAt: null, endedAt: null, cancelReason: null, version: 1, deckId: 3, ...o,
});

class Fake implements TxRunner {
  state: State = { rounds: new Map([['r1', roundView()]]), sales: [], audits: [] };
  registered = new Set<number>(Array.from({ length: 60 }, (_, i) => i + 1));
  calls: string[] = [];
  runs = 0;
  rollbacks = 0;
  failOn: string | null = null; // a step name that throws
  failWith: unknown = null; // what it throws (default: a plain Error)
  inTx = false;
  ids = 0;

  #step(name: string): void {
    this.calls.push(name);
    if (this.failOn === name) throw this.failWith ?? new Error(`injected ${name} failure`);
  }

  saleStore = (_db: SqlQueryable): SaleStore => {
    const s = () => this.state;
    const pool = !this.inTx;
    const step = (name: string) => this.#step(pool ? `pool.${name}` : name);
    return {
      insertSale: async (n: NewSale) => {
        step('insertSale');
        const v: SaleView = {
          id: n.id, roundId: n.roundId, cartelaNumber: n.cartelaNumber, playerLabel: fakeLabel(n.rawPlayerLabel), playerKey: fakeKey(n.rawPlayerLabel),
          priceSantim: n.priceSantim, clientRequestId: n.clientRequestId, soldBy: n.soldBy, soldAt: '2026-11-16T10:01:00.000Z',
        };
        s().sales.push(v);
        return v;
      },
      findByRequestId: async (roundId, id) => (step('findByRequestId'), s().sales.find((x) => x.roundId === roundId && x.clientRequestId === id) ?? null),
      findActiveByCartela: async (roundId, n) => (step('findActiveByCartela'), s().sales.find((x) => x.roundId === roundId && x.cartelaNumber === n) ?? null),
      playerKeyOf: async (raw) => (step('playerKeyOf'), fakeKey(raw) || null),
      hasPlayer: async (roundId, raw) => (step('hasPlayer'), s().sales.some((x) => x.roundId === roundId && x.playerKey === fakeKey(raw))),
      distinctPlayers: async (roundId) => (step('distinctPlayers'), new Set(s().sales.filter((x) => x.roundId === roundId).map((x) => x.playerKey)).size),
      list: async (roundId) => s().sales.filter((x) => x.roundId === roundId),
      count: async (roundId) => s().sales.filter((x) => x.roundId === roundId).length,
    };
  };

  roundStore = (_db: SqlQueryable): Pick<RoundStore, 'lockById' | 'findById'> => ({
    lockById: async (id) => (this.#step('lockById'), this.state.rounds.get(id) ?? null),
    findById: async (id) => this.state.rounds.get(id) ?? null,
  });

  lookedUp: Array<number | null> = []; // the deck id each registration lookup was asked about (P5-B1: the round's own deck)
  cartelaLookup = (_db: SqlQueryable): CartelaLookup => ({
    isRegistered: async (n, deckId) => (this.#step('isRegistered'), this.lookedUp.push(deckId), deckId === 3 && this.registered.has(n)),
  });

  async run<T>(fn: (tx: Tx) => Promise<T>): Promise<T> {
    this.runs++;
    const before = clone(this.state);
    const tx: Tx = {
      query: async () => {
        throw new Error('the store fakes answer every statement');
      },
      audit: {
        append: async (input: AuditEntryInput): Promise<AuditRecord> => {
          this.#step('audit');
          this.state.audits.push(input);
          return { seq: this.state.audits.length } as AuditRecord;
        },
        verify: async () => ({ ok: true, count: 0, head: null }),
      },
    };
    this.inTx = true;
    try {
      const out = await fn(tx);
      assert.ok(this.state.audits.length > before.audits.length, 'UnitOfWork refuses a transaction without an audit record');
      return out;
    } catch (err) {
      this.rollbacks++;
      this.state = before;
      throw err;
    } finally {
      this.inTx = false;
    }
  }

  service(): SaleService {
    return new SaleService({ entitlement: ENTITLED, uow: this, db: noReads, sales: this.saleStore, rounds: this.roundStore, cartelas: this.cartelaLookup, newId: () => `sale-${++this.ids}` });
  }

  setState(state: RoundState): void {
    this.state.rounds.set('r1', roundView({ state }));
  }
}

const noReads: SqlQueryable = { query: async () => { throw new Error('the store fakes answer every read'); } };

const LABEL = 'Abebe Kebede';
let seq = 0;
const req = () => `req-${String(++seq).padStart(6, '0')}`;
const cmd = (o: Record<string, unknown> = {}) => ({ actorId: 'op-1', roundId: 'r1', cartela: 12, playerLabel: LABEL, clientRequestId: req(), ...o }) as Parameters<SaleService['sell']>[0];

async function refusal(p: Promise<unknown>): Promise<unknown> {
  try {
    await p;
  } catch (err) {
    return err;
  }
  assert.fail('expected a refusal');
}

// No form of a label may appear in what an error shows, serializes or logs.
function assertNoLabel(err: unknown, words: readonly string[] = ['Abebe', 'abebe', 'Kebede', 'kebede']): void {
  const seen = [String(err), JSON.stringify(err), inspect(err, { depth: 5, showHidden: true }), formatLogLine('error', 'sale failed', { err }), (err as Error).stack ?? ''];
  for (const s of seen) for (const w of words) assert.ok(!s.includes(w), `label leaked (${w}): ${s}`);
}

describe('SaleService: input is validated before any transaction', () => {
  test('actor, round id, cartela, label and clientRequestId: refused with the field and reason, no transaction taken', async () => {
    const f = new Fake();
    const s = f.service();
    const cases: Array<[Record<string, unknown>, new (...a: never[]) => SaleServiceError, string | null, string | null]> = [
      [{ actorId: '' }, SaleActorError, null, null],
      [{ actorId: 'has space' }, SaleActorError, null, null],
      [{ roundId: '' }, SaleInputError, 'roundId', 'invalid'],
      [{ roundId: 'r;1' }, SaleInputError, 'roundId', 'invalid'],
      [{ cartela: 0 }, SaleInputError, 'cartela', 'range'],
      [{ cartela: 401 }, SaleInputError, 'cartela', 'range'],
      [{ cartela: 1.5 }, SaleInputError, 'cartela', 'format'],
      [{ cartela: '' }, SaleInputError, 'cartela', 'empty'],
      [{ cartela: null }, SaleInputError, 'cartela', 'empty'],
      [{ cartela: 'PB-012-0' }, SaleInputError, 'cartela', null], // wrong check digit (or format): refused either way
      [{ playerLabel: undefined }, SaleInputError, 'playerLabel', 'empty'],
      [{ playerLabel: 42 }, SaleInputError, 'playerLabel', 'empty'],
      [{ playerLabel: '   \t ' }, SaleInputError, 'playerLabel', 'empty'],
      [{ playerLabel: 'a'.repeat(41) }, SaleInputError, 'playerLabel', 'too_long'],
      [{ playerLabel: ' '.repeat(PLAYER_LABEL_RAW_MAX) + 'a' }, SaleInputError, 'playerLabel', 'too_long'],
      [{ playerLabel: 'Abebe <b>' }, SaleInputError, 'playerLabel', 'invalid_characters'],
      [{ playerLabel: '...' }, SaleInputError, 'playerLabel', 'invalid_characters'],
      [{ playerLabel: 'Abebe\u0000' }, SaleInputError, 'playerLabel', 'invalid_characters'],
      [{ playerLabel: '+251911223344' }, SaleInputError, 'playerLabel', 'invalid_characters'],
      [{ clientRequestId: 'short' }, SaleInputError, 'clientRequestId', 'invalid'],
      [{ clientRequestId: 'x'.repeat(65) }, SaleInputError, 'clientRequestId', 'invalid'],
      [{ clientRequestId: 'bad id!!' }, SaleInputError, 'clientRequestId', 'invalid'],
      [{ clientRequestId: 12345678 }, SaleInputError, 'clientRequestId', 'invalid'],
    ];
    for (const [over, cls, field, reason] of cases) {
      const err = await refusal(s.sell(cmd(over)));
      assert.ok(err instanceof cls, `${inspect(over)} -> ${String(err)}`);
      if (field) assert.equal((err as SaleInputError).field, field, inspect(over));
      if (reason) assert.equal((err as SaleInputError).reason, reason, inspect(over));
    }
    assert.equal(f.runs, 0, 'no transaction was taken');
  });

  test('a refused label is never echoed in the error', async () => {
    for (const label of ['Abebe Kebede <script>', 'Abebe Kebede'.repeat(4), 'Abebe\u0000Kebede']) {
      const err = await refusal(new Fake().service().sell(cmd({ playerLabel: label })));
      assert.ok(err instanceof SaleInputError);
      assertNoLabel(err);
    }
  });

  test('validatePlayerLabel follows the database rule: NFC, whitespace squeezed, 1 to 40, Latin and Ethiopic', () => {
    assert.deepEqual(validatePlayerLabel(`  Abebe ${String.fromCodePoint(0xa0)}  Kebede `), { ok: true, label: 'Abebe Kebede' });
    assert.deepEqual(validatePlayerLabel(`Jose${String.fromCodePoint(0x301)}`), { ok: true, label: String.fromCodePoint(0x4a, 0x6f, 0x73, 0xe9) });
    assert.deepEqual(validatePlayerLabel('አበበ ከበደ'), { ok: true, label: 'አበበ ከበደ' });
    assert.deepEqual(validatePlayerLabel("O'Neil-Smith Jr."), { ok: true, label: "O'Neil-Smith Jr." });
    assert.equal(validatePlayerLabel('አ'.repeat(40)).ok, true, '40 Ethiopic characters');
    assert.deepEqual(validatePlayerLabel('አ'.repeat(41)), { ok: false, reason: 'too_long' });
    assert.deepEqual(validatePlayerLabel('Δημήτρης'), { ok: false, reason: 'invalid_characters' }, 'Greek is not in the set');
    assert.deepEqual(validatePlayerLabel('፡'), { ok: false, reason: 'invalid_characters' }, 'Ethiopic punctuation is not a letter');
    assert.deepEqual(validatePlayerLabel(String.fromCodePoint(0xfeff)), { ok: false, reason: 'empty' });
    assert.equal(validateClientRequestId('A1_-b2C3'), true);
    assert.equal(validateClientRequestId('A1_-b2C'), false);
  });
});

describe('SaleService: a sale', () => {
  test('runs the approved steps in order and writes one sale and one audit record with exactly the approved payload', async () => {
    const f = new Fake();
    const r = await f.service().sell(cmd({ playerLabel: '  Abebe   Kebede ' }));
    assert.deepEqual(f.calls, ['lockById', 'findByRequestId', 'isRegistered', 'findActiveByCartela', 'hasPlayer', 'distinctPlayers', 'insertSale', 'audit']);
    assert.equal(r.replayed, false);
    if (r.replayed) return;
    assert.equal(r.newPlayer, true);
    assert.equal(r.playerCount, 1);
    assert.equal(r.auditSeq, 1);
    assert.equal(r.sale.cartelaNumber, 12);
    assert.equal(r.sale.cartelaCode, formatCartelaCode(12));
    assert.equal(r.sale.priceSantim, 1000, 'the round price snapshot');
    assert.equal(r.sale.playerLabel, 'Abebe Kebede', 'the stored form');
    assert.ok(!('playerKey' in r.sale), 'the player key is never returned');
    assert.equal(f.state.sales.length, 1);
    assert.equal(f.state.audits.length, 1);
    const a = f.state.audits[0]!;
    assert.equal(a.action, SALE_CREATED_ACTION);
    assert.equal(a.actorId, 'op-1');
    assert.equal(a.roundId, 'r1');
    assert.deepEqual(a.payload, { saleId: 'sale-1', cartelaNumber: 12, priceSantim: 1000, newPlayer: true, playerCount: 1 });
    assertNoLabel(JSON.stringify(a));
  });

  test('a printed code is accepted as the cartela', async () => {
    const f = new Fake();
    const r = await f.service().sell(cmd({ cartela: formatCartelaCode(7) }));
    assert.equal(r.sale.cartelaNumber, 7);
  });

  test('a known player buying another cartela: newPlayer false, the count does not grow', async () => {
    const f = new Fake();
    await f.service().sell(cmd({ cartela: 1, playerLabel: 'Abebe' }));
    const r = await f.service().sell(cmd({ cartela: 2, playerLabel: '  ABEBE ' }));
    assert.ok(!r.replayed);
    if (r.replayed) return;
    assert.equal(r.newPlayer, false);
    assert.equal(r.playerCount, 1);
    assert.deepEqual(f.state.audits.map((x) => x.payload?.['newPlayer']), [true, false]);
  });
});

describe('SaleService: refusals roll everything back and write nothing', () => {
  async function refused(f: Fake, c: Parameters<SaleService['sell']>[0], cls: new (...a: never[]) => SaleServiceError): Promise<unknown> {
    f.calls = [];
    const before = { sales: f.state.sales.length, audits: f.state.audits.length, rollbacks: f.rollbacks };
    const err = await refusal(f.service().sell(c));
    assert.ok(err instanceof cls, String(err));
    assert.equal(f.state.sales.length, before.sales, 'no sale');
    assert.equal(f.state.audits.length, before.audits, 'no audit record');
    assert.equal(f.rollbacks, before.rollbacks + 1, 'rolled back');
    assert.ok(!f.calls.includes('insertSale') || f.failOn === 'audit', 'refused before the insert');
    assertNoLabel(err);
    return err;
  }

  test('an unknown round', async () => {
    const f = new Fake();
    await refused(f, cmd({ roundId: 'nope' }), SaleRoundNotFoundError);
    assert.deepEqual(f.calls, ['lockById']);
  });

  test('every state other than selling, decided on the locked row', async () => {
    for (const state of ROUND_STATES.filter((s) => s !== 'selling')) {
      const f = new Fake();
      f.setState(state);
      const err = await refused(f, cmd(), SaleRoundNotSellingError);
      assert.equal((err as SaleRoundNotSellingError).state, state);
    }
  });

  test('a cartela that is not registered, and one already sold in this round', async () => {
    const f = new Fake();
    f.registered.delete(12);
    await refused(f, cmd(), SaleNotRegisteredError);
    const g = new Fake();
    await g.service().sell(cmd({ playerLabel: 'Almaz' }));
    g.calls = [];
    const err = await refused(g, cmd(), SaleAlreadySoldError);
    assert.equal((err as SaleAlreadySoldError).cartelaNumber, 12);
  });

  test('P5-B1: registration is looked up in the round\'s own deck; a cartela of another deck, or a round without a deck, is not_registered', async () => {
    const f = new Fake();
    await f.service().sell(cmd());
    assert.deepEqual(f.lookedUp, [3]);
    const other = new Fake();
    other.state.rounds.set('r1', roundView({ deckId: 4 }));
    await refused(other, cmd(), SaleNotRegisteredError);
    assert.deepEqual(other.lookedUp, [4]);
    const legacy = new Fake();
    legacy.state.rounds.set('r1', roundView({ deckId: null }));
    await refused(legacy, cmd(), SaleNotRegisteredError);
    assert.deepEqual(legacy.lookedUp, [null]);
  });

  test('player limit: the 20th new player is accepted, the 21st refused, known players (any case or spacing) may buy more', async () => {
    const f = new Fake();
    for (let i = 1; i <= ROUND_PLAYER_LIMIT; i++) await f.service().sell(cmd({ cartela: i, playerLabel: `Player ${String.fromCharCode(64 + i)}` }));
    assert.equal(new Set(f.state.sales.map((x) => x.playerKey)).size, 20);
    assert.equal(f.state.audits.at(-1)?.payload?.['playerCount'], 20);
    const err = await refused(f, cmd({ cartela: 21, playerLabel: 'Newcomer' }), SalePlayerLimitError);
    assert.equal((err as SalePlayerLimitError).playerLimit, 20);
    for (const [n, label] of [[21, 'player a'], [22, '  PLAYER   B '], [23, 'Player T']] as const) {
      const r = await f.service().sell(cmd({ cartela: n, playerLabel: label }));
      assert.ok(!r.replayed && !r.newPlayer && r.playerCount === 20, `${label} is a known player`);
    }
  });

  test('a failure at the insert or at the audit rolls the sale back', async () => {
    for (const step of ['insertSale', 'audit', 'hasPlayer', 'lockById']) {
      const f = new Fake();
      f.failOn = step;
      const err = await refusal(f.service().sell(cmd()));
      assert.match(String(err), new RegExp(`injected ${step} failure`));
      assert.equal(f.state.sales.length, 0, step);
      assert.equal(f.state.audits.length, 0, step);
      assert.equal(f.rollbacks, 1, step);
    }
  });
});

describe('SaleService: clientRequestId idempotency', () => {
  test('the same request again returns the original sale, replayed, and writes nothing', async () => {
    const f = new Fake();
    const c = cmd();
    const first = await f.service().sell(c);
    f.calls = [];
    const again = await f.service().sell({ ...c, playerLabel: '  abebe   KEBEDE ' }); // same player as PostgreSQL identifies players
    assert.equal(again.replayed, true);
    assert.deepEqual(again.sale, first.sale);
    assert.deepEqual(f.calls, ['lockById', 'findByRequestId', 'playerKeyOf'], 'no state check, no insert, no audit');
    assert.equal(f.state.sales.length, 1);
    assert.equal(f.state.audits.length, 1, 'a replay never writes a second audit record');
    const byCode = await f.service().sell({ ...c, cartela: formatCartelaCode(12) });
    assert.equal(byCode.replayed, true, 'the cartela may be given as its printed code the second time');
  });

  test('a replay is honoured after selling closed, in every later state', async () => {
    for (const state of ROUND_STATES.filter((s) => s !== 'selling')) {
      const f = new Fake();
      const c = cmd();
      await f.service().sell(c);
      f.setState(state);
      const r = await f.service().sell(c);
      assert.equal(r.replayed, true, state);
      assert.equal(f.state.audits.length, 1, state);
    }
  });

  test('the same clientRequestId for a different cartela, player or seller is a conflict, and writes nothing', async () => {
    for (const over of [{ cartela: 13 }, { playerLabel: 'Almaz' }, { actorId: 'op-2' }]) {
      const f = new Fake();
      const c = cmd();
      const first = await f.service().sell(c);
      const err = await refusal(f.service().sell({ ...c, ...over }));
      assert.ok(err instanceof SaleIdempotencyError, inspect(over));
      assert.equal(err.code, 'idempotency_conflict');
      assert.equal(err.saleId, first.sale.id);
      assert.equal(f.state.sales.length, 1);
      assert.equal(f.state.audits.length, 1);
      assertNoLabel(err);
    }
  });

  test('a conflict is reported even after selling closed', async () => {
    const f = new Fake();
    const c = cmd();
    await f.service().sell(c);
    f.setState('cancelled');
    assert.ok((await refusal(f.service().sell({ ...c, cartela: 13 }))) instanceof SaleIdempotencyError);
  });

  test('the same clientRequestId in another round is a new request', async () => {
    const f = new Fake();
    const c = cmd();
    await f.service().sell(c);
    f.state.rounds.set('r2', roundView({ id: 'r2', roundNumber: 2 }));
    const r = await f.service().sell({ ...c, roundId: 'r2' });
    assert.equal(r.replayed, false);
    assert.equal(f.state.sales.length, 2);
  });
});

describe('SaleService: database refusals are explained in service terms, without the label', () => {
  const writeError = (code: string, constraint: string) => new SaleWriteError(code, constraint, 'physical_sales', `refused (${constraint})`);

  test('cartela unique, cartela foreign key and label checks map to the service errors', async () => {
    const map: Array<[SaleWriteError, new (...a: never[]) => SaleServiceError]> = [
      [writeError('23505', 'physical_sales_cartela_uq'), SaleAlreadySoldError],
      [writeError('23503', 'physical_sales_cartela_fk'), SaleNotRegisteredError],
      [writeError('23514', 'physical_sales_deck_registered'), SaleNotRegisteredError], // P5-B1: not in the round's deck
      [writeError('23514', 'physical_sales_label_3_chars_ck'), SaleInputError],
      [writeError('23514', 'physical_sales_label_2_length_ck'), SaleInputError],
    ];
    for (const [e, cls] of map) {
      const f = new Fake();
      f.failOn = 'insertSale';
      f.failWith = e;
      const err = await refusal(f.service().sell(cmd()));
      assert.ok(err instanceof cls, `${e.constraint} -> ${String(err)}`);
      assert.equal(f.state.audits.length, 0);
      assertNoLabel(err);
    }
  });

  test('any other refusal stays the cleaned SaleWriteError', async () => {
    const f = new Fake();
    f.failOn = 'insertSale';
    f.failWith = new SaleWriteError('23514', null, 'physical_sales', 'physical_sales: round r1 is drawing, sales are allowed only while selling');
    assert.ok((await refusal(f.service().sell(cmd()))) instanceof SaleWriteError);
  });

  test('a request id taken by a transaction that committed first is resolved from the committed row, outside the transaction', async () => {
    const f = new Fake();
    const c = cmd();
    const committed: SaleView = {
      id: 'sale-other', roundId: 'r1', cartelaNumber: 12, playerLabel: LABEL, playerKey: fakeKey(LABEL), priceSantim: 1000,
      clientRequestId: c.clientRequestId as string, soldBy: 'op-1', soldAt: '2026-11-16T10:00:30.000Z',
    };
    f.failOn = 'insertSale';
    f.failWith = writeError('23505', 'physical_sales_request_uq');
    // The committed row appears only after our transaction rolled back (the fake restores state, then we add it).
    const origRun = f.run.bind(f);
    f.run = async <T>(fn: (tx: Tx) => Promise<T>): Promise<T> => {
      try {
        return await origRun(fn);
      } finally {
        f.state.sales.push(committed);
      }
    };
    const r = await f.service().sell(c);
    assert.equal(r.replayed, true);
    assert.equal(r.sale.id, 'sale-other');
    assert.ok(f.calls.includes('pool.findByRequestId'), 'read from the pool, outside the transaction');
    f.state.sales = [];
    const err = await refusal(f.service().sell({ ...c, cartela: 13 }));
    assert.ok(err instanceof SaleIdempotencyError, String(err));
  });
});

describe('RoundService.start uses the real PostgreSQL sales counter by default', () => {
  // A minimal round store and a transaction whose only statement is the counter's SELECT.
  function setup(count: number) {
    const statements: string[] = [];
    let round = roundView();
    const store: RoundStore = {
      insertRound: async () => true,
      findLive: async () => round,
      findById: async () => round,
      lockById: async () => round,
      list: async () => [round],
      applyChange: async (c) => {
        round = { ...round, state: c.toState, version: round.version + 1 };
      },
      insertTransition: async () => undefined,
      listTransitions: async () => [],
    };
    const uow: TxRunner = {
      run: (fn) =>
        fn({
          query: async (text: string) => {
            statements.push(text);
            return { rows: [{ n: count }], rowCount: 1 };
          },
          audit: { append: async () => ({ seq: 1 }) as AuditRecord, verify: async () => ({ ok: true, count: 0, head: null }) },
        }),
    };
    // P5-C: the pattern selection is given (a fake), so only the sales counter is the real default here.
    const svc = new RoundService({ entitlement: ENTITLED, uow, db: noReads, commission: { approvedOperatorBp: async () => 1500 }, patterns: { hasSelection: async () => true }, store: () => store, rng: () => 0 });
    return { svc, statements };
  }

  test('no sale: start is refused; the count came from one SELECT on physical_sales', async () => {
    const { svc, statements } = setup(0);
    const err = await refusal(svc.start({ roundId: 'r1', actorId: 'op-1' }));
    assert.ok(err instanceof RoundTransitionError, String(err));
    assert.deepEqual(statements, ['SELECT count(*)::int AS n FROM physical_sales WHERE round_id = $1']);
  });

  test('one sale: start goes ahead', async () => {
    const { svc } = setup(1);
    assert.equal((await svc.start({ roundId: 'r1', actorId: 'op-1' })).state, 'drawing');
  });
});
