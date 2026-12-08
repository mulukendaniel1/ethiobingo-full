// P5-D unit tests: the manual-keyed double entry in DrawService (KU1-KU14 of the P5-D test plan). No PostgreSQL needed.
// The fake runs one transaction at a time (the round row lock), keeps what commits and restores the state when a transaction fails,
// so the tests show that a mismatch COMMITS exactly one draw.keyed_rejected record and no draw, and that every other refusal writes
// nothing. The entered numbers used here (61, 62) appear nowhere else: no round id, actor, count or seeded ball contains them.
// Real SQL, the 0004 checks and real concurrency: test/pg.keyed.test.ts and test/pg.http.keyed.test.ts.
import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import {
  DRAW_KEYED_REJECTED_ACTION,
  DRAW_NUMBER_ACTION,
  DrawAlreadyDrawnError,
  DrawExhaustedError,
  DrawInputError,
  DrawKeyedMismatchError,
  DrawModeError,
  DrawRefusedError,
  DrawRoundNotDrawingError,
  DrawRoundNotFoundError,
  DrawService,
  DrawServiceError,
  DrawStaleError,
} from '../src/services/drawService.ts';
import type { TxRunner } from '../src/services/roundService.ts';
import type { CommittedOrderReader, DrawStore, DrawView, NewDraw } from '../src/db/drawRepository.ts';
import type { RoundStore, RoundView } from '../src/db/roundRepository.ts';
import type { WinStore } from '../src/db/winRepository.ts';
import type { DrawMode } from '../src/domain/draw.ts';
import type { RoundState } from '../src/domain/roundStateMachine.ts';
import type { AuditEntryInput, AuditRecord } from '../src/lib/audit.ts';
import type { SqlQueryable } from '../src/db/pgTypes.ts';
import { TxDatabaseError, type Tx } from '../src/db/unitOfWork.ts';
import { errorResponse } from '../src/http/errors.ts';

const ROUND = 'rk';
const ACTOR = 'op-a';

interface State {
  round: RoundView | null;
  draws: DrawView[];
  audits: AuditEntryInput[];
}

const roundView = (mode: DrawMode, state: RoundState): RoundView => ({
  id: ROUND, roundNumber: 1, state, drawMode: mode, priceSantim: 1000, winnersBp: 8500, operatorBp: 1500, playerLimit: 20,
  orderCommitment: null, createdAt: '2026-11-26T10:00:00.000Z', createdBy: ACTOR, startedAt: '2026-11-26T10:05:00.000Z', endedAt: null,
  cancelReason: null, version: 2, deckId: 1,
});

class Fake implements TxRunner {
  state: State;
  calls: string[] = [];
  runs = 0;
  commits = 0;
  rollbacks = 0;
  commitFails: unknown = null; // thrown at COMMIT, after the callback succeeded (the database refused the commit)
  inTx = false;
  ids = 0;
  #queue: Promise<unknown> = Promise.resolve();

  constructor(mode: DrawMode = 'manual-keyed', state: RoundState = 'drawing') {
    this.state = { round: roundView(mode, state), draws: [], audits: [] };
  }

  #step(name: string): void {
    this.calls.push(this.inTx ? name : `pool.${name}`);
  }

  drawStore = (_db: SqlQueryable): DrawStore => ({
    insertDraw: async (n: NewDraw) => {
      this.#step('insertDraw');
      const v: DrawView = { id: n.id, roundId: n.roundId, sequence: n.sequence, ball: n.ball, source: n.source, drawnBy: n.drawnBy, drawnAt: '2026-11-26T10:06:00.000Z' };
      this.state.draws.push(v);
      return v;
    },
    listDraws: async () => (this.#step('listDraws'), [...this.state.draws]),
    countDraws: async () => (this.#step('countDraws'), this.state.draws.length),
  });

  roundStore = (_db: SqlQueryable): Pick<RoundStore, 'lockById'> => ({
    lockById: async (id) => (this.#step('lockById'), id === ROUND ? this.state.round : null),
  });

  orderReader = (_db: SqlQueryable): CommittedOrderReader => ({
    readCommittedOrder: async () => {
      throw new Error('a keyed round never reads an order');
    },
  });

  run<T>(fn: (tx: Tx) => Promise<T>): Promise<T> {
    const next = this.#queue.then(() => this.#run(fn));
    this.#queue = next.catch(() => undefined);
    return next;
  }

  async #run<T>(fn: (tx: Tx) => Promise<T>): Promise<T> {
    this.runs++;
    const before: State = { round: this.state.round, draws: [...this.state.draws], audits: [...this.state.audits] };
    const tx: Tx = {
      query: async () => {
        throw new Error('the store fakes answer every statement');
      },
      audit: {
        append: async (input: AuditEntryInput): Promise<AuditRecord> => {
          this.#step(`audit:${input.action}`);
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
      if (this.commitFails !== null) throw this.commitFails;
      this.commits++;
      return out;
    } catch (err) {
      this.rollbacks++;
      this.state = before;
      throw err;
    } finally {
      this.inTx = false;
    }
  }

  service(): DrawService {
    return new DrawService({ uow: this, db: noReads, draws: this.drawStore, rounds: this.roundStore, orders: this.orderReader, wins: noSales, newId: () => `draw-${++this.ids}` });
  }

  seed(balls: readonly number[]): void {
    balls.forEach((ball, i) => this.state.draws.push({ id: `seed-${i + 1}`, roundId: ROUND, sequence: i + 1, ball, source: 'keyed', drawnBy: ACTOR, drawnAt: '2026-11-26T10:06:00.000Z' }));
  }
}

const noReads: SqlQueryable = { query: async () => { throw new Error('the store fakes answer every read'); } };
// W1c: no sold card, so the detection reads nothing more (its own tests: test/service.draw.unit.test.ts).
const noSales = (): WinStore => ({ soldCards: async () => [], selection: async () => null, insertCandidates: async () => { throw new Error('nothing is sold'); } });

const keyed = (f: Fake, ball: unknown, ballConfirm: unknown, expectedDrawCount: unknown = f.state.draws.length, roundId = ROUND) =>
  f.service().drawKeyed({ roundId, actorId: ACTOR, expectedDrawCount, ball, ballConfirm });

async function refusal(p: Promise<unknown>): Promise<unknown> {
  try {
    await p;
  } catch (err) {
    return err;
  }
  assert.fail('expected a refusal');
}

// Three balls already drawn (none of them 61 or 62): the expected count is then 3.
const SEED = [4, 9, 33];

// Every text the caller or a log line could see of an error, without the stack (its line numbers are not data).
const texts = (e: unknown): string => {
  const err = e as Error & Record<string, unknown>;
  return [err.message, String(err), JSON.stringify({ ...err }), JSON.stringify(Object.entries(err))].join(' | ');
};
const assertNoEntries = (e: unknown, label: string) => assert.doesNotMatch(texts(e), /\b6[12]\b/, `${label}: an entered number leaked`);

describe('P5-D keyed double entry, DrawService (no database)', () => {
  test('KU1: matching entries draw the ball through the existing transaction: one keyed draw, one draw.number record, the usual result', async () => {
    const f = new Fake();
    f.seed(SEED);
    const r = await keyed(f, 7, 7);
    assert.equal(r.draw.ball, 7);
    assert.equal(r.draw.sequence, 4);
    assert.equal(r.draw.source, 'keyed');
    assert.equal(r.drawCount, 4);
    assert.equal(r.remaining, 71);
    assert.equal(f.state.draws.length, 4);
    assert.deepEqual(f.state.audits.map((a) => a.action), [DRAW_NUMBER_ACTION]);
    assert.deepEqual(f.state.audits[0]!.payload, { drawId: 'draw-1', seq: 4, ball: 7, source: 'keyed' });
    assert.deepEqual(f.calls, ['lockById', 'listDraws', 'insertDraw', `audit:${DRAW_NUMBER_ACTION}`]);
  });

  test('KU2: different entries: no draw, exactly one draw.keyed_rejected {roundId, expectedDrawCount} that COMMITS, then keyed_mismatch', async () => {
    const f = new Fake();
    f.seed(SEED);
    const e = await refusal(keyed(f, 61, 62));
    assert.ok(e instanceof DrawKeyedMismatchError);
    assert.ok(e instanceof DrawServiceError);
    assert.equal(e.code, 'keyed_mismatch');
    assert.equal(f.state.draws.length, 3, 'no draw inserted');
    assert.ok(!f.calls.includes('insertDraw'));
    assert.equal(f.state.audits.length, 1);
    const a = f.state.audits[0]!;
    assert.equal(a.action, DRAW_KEYED_REJECTED_ACTION);
    assert.equal(a.action, 'draw.keyed_rejected');
    assert.equal(a.actorId, ACTOR);
    assert.equal(a.roundId, ROUND);
    assert.deepEqual(Object.keys(a.payload as object).sort(), ['expectedDrawCount', 'roundId'], 'exactly these two keys');
    assert.deepEqual(a.payload, { roundId: ROUND, expectedDrawCount: 3 });
    assert.equal(f.commits, 1, 'the rejection record committed');
    assert.equal(f.rollbacks, 0);
    assert.doesNotMatch(JSON.stringify(a), /\b6[12]\b/, 'the audit record holds neither entered number');
  });

  test('KU3: ballConfirm missing, undefined or null: invalid_input on ballConfirm (missing); no transaction', async () => {
    for (const confirm of [undefined, null]) {
      const f = new Fake();
      const e = await refusal(keyed(f, 7, confirm));
      assert.ok(e instanceof DrawInputError);
      assert.equal(e.code, 'invalid_input');
      assert.equal(e.field, 'ballConfirm');
      assert.equal(e.reason, 'missing');
      assert.equal(f.runs, 0, 'no transaction opened');
    }
    const f = new Fake();
    const e = await refusal(f.service().drawKeyed({ roundId: ROUND, actorId: ACTOR, expectedDrawCount: 0, ball: 7 } as Parameters<DrawService['drawKeyed']>[0]));
    assert.ok(e instanceof DrawInputError && e.field === 'ballConfirm' && e.reason === 'missing');
    assert.equal(f.runs, 0);
  });

  test('KU4: a malformed entry in either field ("7", 7.5, 0, 76, -1, null, true, []) is refused naming that field; no transaction', async () => {
    const bad: readonly unknown[] = ['7', 7.5, 0, 76, -1, true, [], {}, Number.NaN];
    for (const v of [...bad, null]) {
      const f = new Fake();
      const e = await refusal(keyed(f, v, 7));
      assert.ok(e instanceof DrawInputError, `ball ${String(v)}`);
      assert.equal(e.field, 'ball');
      assert.equal(f.runs, 0);
    }
    for (const v of bad) {
      const f = new Fake();
      const e = await refusal(keyed(f, 7, v));
      assert.ok(e instanceof DrawInputError, `ballConfirm ${String(v)}`);
      assert.equal(e.field, 'ballConfirm');
      assert.equal(e.reason, v === 0 || v === 76 || v === -1 ? 'out_of_range' : 'not_a_whole_number');
      assert.equal(f.runs, 0);
    }
  });

  test('KU5: a mismatch while paused, selling, won, settled or cancelled: round_not_drawing and no rejection record', async () => {
    for (const state of ['paused', 'selling', 'won', 'settled', 'cancelled'] as const) {
      const f = new Fake('manual-keyed', state);
      const e = await refusal(keyed(f, 61, 62, 0));
      assert.ok(e instanceof DrawRoundNotDrawingError, state);
      assert.equal(f.state.audits.length, 0, `${state}: nothing audited`);
      assert.equal(f.state.draws.length, 0);
    }
  });

  test('KU6: a mismatch with a stale count (lower or higher): stale and no rejection record', async () => {
    for (const expected of [2, 4]) {
      const f = new Fake();
      f.seed(SEED);
      const e = await refusal(keyed(f, 61, 62, expected));
      assert.ok(e instanceof DrawStaleError, String(expected));
      assert.equal(f.state.audits.length, 0);
    }
  });

  test('KU7: a mismatch on an auto or manual-server round: wrong_draw_mode and no rejection record', async () => {
    for (const mode of ['auto', 'manual-server'] as const) {
      const f = new Fake(mode);
      const e = await refusal(keyed(f, 61, 62, 0));
      assert.ok(e instanceof DrawModeError, mode);
      assert.equal(f.state.audits.length, 0);
    }
  });

  test('KU8: a mismatch after all 75 balls: all_balls_drawn and no rejection record', async () => {
    const f = new Fake();
    f.seed(Array.from({ length: 75 }, (_, i) => i + 1));
    const e = await refusal(keyed(f, 61, 62, 75));
    assert.ok(e instanceof DrawExhaustedError);
    assert.equal(f.state.audits.length, 0);
  });

  test('KU9: matching entries of a ball already drawn: already_drawn, nothing written', async () => {
    const f = new Fake();
    f.seed(SEED);
    const e = await refusal(keyed(f, 9, 9));
    assert.ok(e instanceof DrawAlreadyDrawnError);
    assert.equal(f.state.audits.length, 0);
    assert.equal(f.state.draws.length, 3);
  });

  test('KU10: a mismatch whose COMMIT is refused: DrawRefusedError (not keyed_mismatch) and the rejection record rolled back', async () => {
    const f = new Fake();
    f.commitFails = new TxDatabaseError({ code: '40001', severity: 'ERROR', schema: 'pt_x', table: 'physical_audit', column: null, dataType: null, constraint: null }, 'could not serialize');
    const e = await refusal(keyed(f, 61, 62, 0));
    assert.ok(e instanceof DrawRefusedError);
    assert.ok(!(e instanceof DrawKeyedMismatchError));
    assert.equal(f.state.audits.length, 0, 'rolled back');
    assert.equal(f.rollbacks, 1);
  });

  test('KU11: a mismatch for a round that does not exist: round_not_found and nothing written', async () => {
    const f = new Fake();
    const e = await refusal(keyed(f, 61, 62, 0, 'nope'));
    assert.ok(e instanceof DrawRoundNotFoundError);
    assert.equal(f.state.audits.length, 0);
  });

  test('KU12: no refusal of KU2-KU11 carries either entered number (message, own fields, JSON); the HTTP status of keyed_mismatch is 422', async () => {
    const errs: unknown[] = [];
    const f1 = new Fake(); errs.push(await refusal(keyed(f1, 61, 62)));
    const f2 = new Fake('manual-keyed', 'paused'); errs.push(await refusal(keyed(f2, 61, 62)));
    const f3 = new Fake(); errs.push(await refusal(keyed(f3, 61, 62, 1)));
    const f4 = new Fake('auto'); errs.push(await refusal(keyed(f4, 61, 62)));
    const f5 = new Fake(); errs.push(await refusal(keyed(f5, 61, 62, 0, 'nope')));
    const f6 = new Fake(); f6.commitFails = new TxDatabaseError({ code: '40001', severity: null, schema: null, table: null, column: null, dataType: null, constraint: null }, 'x');
    errs.push(await refusal(keyed(f6, 61, 62)));
    for (const [i, e] of errs.entries()) assertNoEntries(e, `refusal ${i + 1}`);
    const logged: unknown[] = [];
    const res = errorResponse(errs[0], { error: (m, fields) => void logged.push([m, fields]) });
    assert.equal(res.status, 422);
    const body = await res.json() as Record<string, unknown>;
    assert.equal(body['code'], 'keyed_mismatch');
    assert.doesNotMatch(JSON.stringify(body) + JSON.stringify(logged), /6[12]/, 'neither the answer nor a log line holds an entered number');
  });

  test('KU13: order of checks: the round lock and the history come first; the entries are compared after the stale and exhausted checks', async () => {
    const f = new Fake();
    f.seed(SEED);
    await refusal(keyed(f, 61, 62));
    assert.deepEqual(f.calls, ['lockById', 'listDraws', `audit:${DRAW_KEYED_REJECTED_ACTION}`]);
    const g = new Fake();
    g.seed(SEED);
    const stale = await refusal(keyed(g, 61, 62, 0));
    assert.ok(stale instanceof DrawStaleError, 'stale wins over a mismatch');
    assert.deepEqual(g.calls, ['lockById', 'listDraws']);
  });

  test('KU13b: a replayed mismatch (same count) is audited again: two refusals, two rejection records, no draw', async () => {
    const f = new Fake();
    f.seed(SEED);
    for (let i = 0; i < 2; i += 1) assert.ok((await refusal(keyed(f, 61, 62, 3))) instanceof DrawKeyedMismatchError);
    assert.equal(f.state.draws.length, 3);
    assert.deepEqual(f.state.audits.map((a) => [a.action, a.payload]), [
      ['draw.keyed_rejected', { roundId: ROUND, expectedDrawCount: 3 }],
      ['draw.keyed_rejected', { roundId: ROUND, expectedDrawCount: 3 }],
    ]);
  });

  test('KU14: drawNext is unchanged: it takes no ballConfirm and draws from the committed order on a server round', async () => {
    const f = new Fake('manual-keyed');
    const e = await refusal(f.service().drawNext({ roundId: ROUND, actorId: ACTOR, expectedDrawCount: 0 }));
    assert.ok(e instanceof DrawModeError, 'drawNext on a keyed round is still refused by mode');
    assert.equal(f.state.audits.length, 0);
  });
});
