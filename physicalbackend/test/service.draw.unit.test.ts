// Stage 4F unit tests: DrawService against in-memory stores and a scripted transaction runner. No PostgreSQL needed.
// The fake keeps committed state and restores it when a draw fails, so the tests show what commits and what rolls back. It runs one
// transaction at a time, like the round row lock, so concurrent requests queue the way they do on PostgreSQL.
// Real SQL, the 0004 checks and real concurrency: test/pg.drawSchema.test.ts now, the service integration tests in Checkpoint C.
import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { inspect } from 'node:util';
import {
  DRAW_NUMBER_ACTION,
  WIN_DETECTED_ACTION,
  DrawActorError,
  DrawAlreadyDrawnError,
  DrawCommitmentError,
  DrawExhaustedError,
  DrawInputError,
  DrawModeError,
  DrawRefusedError,
  DrawRoundNotDrawingError,
  DrawRoundNotFoundError,
  DrawService,
  DrawServiceError,
  DrawStaleError,
  type DrawResult,
} from '../src/services/drawService.ts';
import type { TxRunner } from '../src/services/roundService.ts';
import { CommittedOrder, DrawWriteError, type CommittedOrderReader, type DrawStore, type DrawView, type NewDraw } from '../src/db/drawRepository.ts';
import type { RoundStore, RoundView } from '../src/db/roundRepository.ts';
import type { WinStore } from '../src/db/winRepository.ts';
import { generateDeck, seededRng } from '../src/domain/cardDeck.ts';
import type { PatternId } from '../src/domain/patterns.ts';
import type { SoldCard, WinCandidate } from '../src/domain/winDetection.ts';
import { commitBallOrder, createBallOrder, newCommitmentSalt, type DrawMode } from '../src/domain/draw.ts';
import { ROUND_STATES, type RoundState } from '../src/domain/roundStateMachine.ts';
import type { AuditEntryInput, AuditRecord } from '../src/lib/audit.ts';
import type { SqlQueryable } from '../src/db/pgTypes.ts';
import { TxDatabaseError, type Tx } from '../src/db/unitOfWork.ts';
import { formatLogLine } from '../src/lib/log.ts';

const ORDER = createBallOrder();
const SALT = newCommitmentSalt();
const COMMITMENT = commitBallOrder(ORDER, SALT);

interface State {
  rounds: Map<string, RoundView>;
  draws: DrawView[];
  audits: AuditEntryInput[];
  candidates: Array<{ roundId: string; seq: number } & WinCandidate>; // W1c
  transitions: string[]; // W1c: `${command} ${from}->${to} ${actor}`
}
const clone = (s: State): State => ({ rounds: new Map(s.rounds), draws: [...s.draws], audits: [...s.audits], candidates: [...s.candidates], transitions: [...s.transitions] });

const roundView = (o: Partial<RoundView> = {}): RoundView => ({
  id: 'r1', roundNumber: 1, state: 'drawing', drawMode: 'auto', priceSantim: 1000, winnersBp: 8500, operatorBp: 1500, playerLimit: 20,
  orderCommitment: COMMITMENT, createdAt: '2026-11-16T10:00:00.000Z', createdBy: 'op-1', startedAt: '2026-11-16T10:05:00.000Z', endedAt: null,
  cancelReason: null, version: 2, deckId: 1, ...o,
});

class Fake implements TxRunner {
  state: State;
  // What the order reader returns for r1. Default: the real committed order. null: no stored order.
  stored: CommittedOrder | null = new CommittedOrder(ORDER, SALT, COMMITMENT);
  calls: string[] = [];
  runs = 0;
  rollbacks = 0;
  failOn: string | null = null; // a step name that throws
  failWith: unknown = null; // what it throws (default: a plain Error)
  inTx = false;
  ids = 0;
  #queue: Promise<unknown> = Promise.resolve();

  constructor(mode: DrawMode = 'auto', state: RoundState = 'drawing') {
    this.state = { rounds: new Map([['r1', this.round(mode, state)]]), draws: [], audits: [], candidates: [], transitions: [] };
  }

  round(mode: DrawMode, state: RoundState): RoundView {
    return roundView({ drawMode: mode, state, orderCommitment: mode === 'manual-keyed' ? null : COMMITMENT });
  }

  #step(name: string): void {
    this.calls.push(this.inTx ? name : `pool.${name}`);
    if (this.failOn === name) throw this.failWith ?? new Error(`injected ${name} failure`);
  }

  drawStore = (_db: SqlQueryable): DrawStore => ({
    insertDraw: async (n: NewDraw) => {
      this.#step('insertDraw');
      const v: DrawView = { id: n.id, roundId: n.roundId, sequence: n.sequence, ball: n.ball, source: n.source, drawnBy: n.drawnBy, drawnAt: '2026-11-16T10:06:00.000Z' };
      this.state.draws.push(v);
      return v;
    },
    listDraws: async (roundId) => (this.#step('listDraws'), this.state.draws.filter((d) => d.roundId === roundId).sort((a, b) => a.sequence - b.sequence)),
    countDraws: async (roundId) => (this.#step('countDraws'), this.state.draws.filter((d) => d.roundId === roundId).length),
  });

  roundStore = (_db: SqlQueryable): Pick<RoundStore, 'lockById'> => ({
    lockById: async (id) => (this.#step('lockById'), this.state.rounds.get(id) ?? null),
  });

  // W1c: the sold cards of every round and the selection. With nothing sold the detection reads nothing more and records no step,
  // so the call lists of the tests without sales are those of Stage 4F.
  sold: SoldCard[] = [];
  patterns: PatternId[] = ['row1'];
  winStore = (_db: SqlQueryable): WinStore => ({
    soldCards: async () => {
      if (this.sold.length > 0) this.#step('soldCards');
      return this.sold;
    },
    selection: async () => (this.#step('selection'), this.patterns),
    insertCandidates: async (roundId, seq, candidates) => {
      this.#step('insertCandidates');
      this.state.candidates.push(...candidates.map((c) => ({ roundId, seq, ...c })));
    },
  });

  moveStore = (_db: SqlQueryable): Pick<RoundStore, 'applyChange' | 'insertTransition'> => ({
    applyChange: async (c) => {
      this.#step('applyChange');
      const r = this.state.rounds.get(c.id)!;
      assert.deepEqual([r.state, r.version], [c.fromState, c.fromVersion]);
      this.state.rounds.set(c.id, { ...r, state: c.toState, version: r.version + 1 });
    },
    insertTransition: async (t) => {
      this.#step('insertTransition');
      this.state.transitions.push(`${t.command} ${t.fromState}->${t.toState} ${t.actorId}`);
    },
  });

  orderReader = (_db: SqlQueryable): CommittedOrderReader => ({
    readCommittedOrder: async (id) => (this.#step('readCommittedOrder'), id === 'r1' ? this.stored : null),
  });

  // One transaction at a time (the round row lock), state restored on failure (ROLLBACK).
  run<T>(fn: (tx: Tx) => Promise<T>): Promise<T> {
    const next = this.#queue.then(() => this.#run(fn));
    this.#queue = next.catch(() => undefined);
    return next;
  }

  async #run<T>(fn: (tx: Tx) => Promise<T>): Promise<T> {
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

  service(): DrawService {
    return new DrawService({ uow: this, db: noReads, draws: this.drawStore, rounds: this.roundStore, orders: this.orderReader, wins: this.winStore, moves: this.moveStore, newId: () => `draw-${++this.ids}` });
  }

  // Draws already in the history, without the service (for tests that start mid-round).
  seed(balls: readonly number[]): void {
    const source = this.state.rounds.get('r1')?.drawMode === 'manual-keyed' ? 'keyed' : 'server';
    balls.forEach((ball, i) => this.state.draws.push({ id: `seed-${i + 1}`, roundId: 'r1', sequence: i + 1, ball, source, drawnBy: 'op-1', drawnAt: '2026-11-16T10:06:00.000Z' }));
  }
}

const noReads: SqlQueryable = { query: async () => { throw new Error('the store fakes answer every read'); } };

async function refusal(p: Promise<unknown>): Promise<unknown> {
  try {
    await p;
  } catch (err) {
    return err;
  }
  assert.fail('expected a refusal');
}

const next = (f: Fake, expectedDrawCount: unknown = f.state.draws.length, o: Record<string, unknown> = {}) =>
  f.service().drawNext({ roundId: 'r1', actorId: 'op-1', expectedDrawCount, ...o } as Parameters<DrawService['drawNext']>[0]);
const keyed = (f: Fake, ball: unknown, expectedDrawCount: unknown = f.state.draws.length, o: Record<string, unknown> = {}) =>
  f.service().drawKeyed({ roundId: 'r1', actorId: 'op-1', expectedDrawCount, ball, ballConfirm: ball, ...o } as Parameters<DrawService['drawKeyed']>[0]);

// Nothing was written and the transaction (if any) was rolled back.
function assertNothingWritten(f: Fake, draws: number, audits: number): void {
  assert.equal(f.state.draws.length, draws, 'no draw kept');
  assert.equal(f.state.audits.length, audits, 'no audit record kept');
  assert.ok(!f.calls.includes('insertDraw') || f.rollbacks > 0, 'an insert that happened was rolled back');
}

// Everything that could carry the hidden order or salt out of the service.
const surfaces = (x: unknown): string[] => [String(x), JSON.stringify(x) ?? '', inspect(x, { depth: 8, showHidden: true }), formatLogLine('error', 'draw', { err: x }), x instanceof Error ? (x.stack ?? '') : ''];
function assertNoSecret(x: unknown, drawn = 0): void {
  const undrawn = ORDER.slice(drawn);
  for (const s of surfaces(x)) {
    assert.ok(!s.includes(SALT), `salt leaked: ${s}`);
    assert.ok(!s.includes(ORDER.join(',')) && !s.includes(ORDER.join(', ')), `order leaked: ${s}`);
    if (undrawn.length >= 3) assert.ok(!s.includes(undrawn.slice(0, 3).join(',')) && !s.includes(undrawn.slice(0, 3).join(', ')), `undrawn balls leaked: ${s}`);
  }
}

describe('DrawService: server drawn rounds (auto and manual-server)', () => {
  test('the first draw is the first committed ball, sequence 1, with one exact draw.number audit record', async () => {
    const f = new Fake('auto');
    const r = await next(f, 0);
    assert.deepEqual(r, {
      draw: { id: 'draw-1', roundId: 'r1', sequence: 1, ball: ORDER[0], source: 'server', drawnBy: 'op-1', drawnAt: '2026-11-16T10:06:00.000Z' },
      drawCount: 1,
      remaining: 74,
      auditSeq: 1,
      win: null,
    });
    assert.deepEqual(f.state.audits, [{ actorId: 'op-1', action: DRAW_NUMBER_ACTION, roundId: 'r1', payload: { drawId: 'draw-1', seq: 1, ball: ORDER[0], source: 'server' } }]);
    assert.equal(DRAW_NUMBER_ACTION, 'draw.number');
    assert.deepEqual(Object.keys(f.state.audits[0]!.payload ?? {}).sort(), ['ball', 'drawId', 'seq', 'source']);
  });

  test('lock order: round lock, history, committed order, insert, audit last', async () => {
    const f = new Fake('auto');
    await next(f, 0);
    assert.deepEqual(f.calls, ['lockById', 'listDraws', 'readCommittedOrder', 'insertDraw', 'audit']);
  });

  for (const mode of ['auto', 'manual-server'] as const) {
    test(`${mode}: all 75 draws follow the committed order with sequence numbers 1..75; the 76th is refused and writes nothing`, async () => {
      const f = new Fake(mode);
      for (let i = 0; i < 75; i += 1) {
        const r = await next(f, i);
        assert.equal(r.draw.ball, ORDER[i], `draw ${i + 1}`);
        assert.equal(r.draw.sequence, i + 1);
        assert.equal(r.remaining, 74 - i);
        assertNoSecret(r, i + 1);
      }
      assert.deepEqual(f.state.draws.map((d) => d.ball), [...ORDER]);
      assert.deepEqual(f.state.audits.map((a) => a.payload?.['seq']), Array.from({ length: 75 }, (_, i) => i + 1));
      f.calls = [];
      const err = await refusal(next(f, 75));
      assert.ok(err instanceof DrawExhaustedError);
      assert.equal(err.code, 'all_balls_drawn');
      assertNothingWritten(f, 75, 75);
      assert.ok(!f.calls.includes('readCommittedOrder'), 'the order is not even read once all balls are out');
    });
  }

  test('drawNext on a manual-keyed round and drawKeyed on a server drawn round are refused', async () => {
    const k = new Fake('manual-keyed');
    const e1 = await refusal(next(k, 0));
    assert.ok(e1 instanceof DrawModeError);
    assert.equal(e1.drawMode, 'manual-keyed');
    assertNothingWritten(k, 0, 0);
    for (const mode of ['auto', 'manual-server'] as const) {
      const s = new Fake(mode);
      const e2 = await refusal(keyed(s, 5, 0));
      assert.ok(e2 instanceof DrawModeError);
      assert.equal(e2.code, 'wrong_draw_mode');
      assertNothingWritten(s, 0, 0);
      assert.ok(!s.calls.includes('readCommittedOrder'));
    }
  });
});

describe('DrawService: commitment verification', () => {
  const swapped = (): number[] => {
    const o = [...ORDER];
    [o[0], o[1]] = [o[1]!, o[0]!];
    return o;
  };
  const cases: Array<[string, (f: Fake) => void]> = [
    ['no stored order', (f) => (f.stored = null)],
    ['the stored order was changed', (f) => (f.stored = new CommittedOrder(swapped(), SALT, COMMITMENT))],
    ['the stored salt was changed', (f) => (f.stored = new CommittedOrder(ORDER, newCommitmentSalt(), COMMITMENT))],
    ['the stored commitment is not the published one', (f) => {
      const salt = newCommitmentSalt();
      f.stored = new CommittedOrder(ORDER, salt, commitBallOrder(ORDER, salt));
    }],
    ['the round has no published commitment', (f) => f.state.rounds.set('r1', roundView({ orderCommitment: null }))],
    ['an incomplete stored order', (f) => (f.stored = new CommittedOrder(ORDER.slice(0, 74), SALT, COMMITMENT))],
  ];
  for (const [why, tamper] of cases) {
    test(`${why}: DrawCommitmentError, nothing drawn, no replacement order, no secret in the error`, async () => {
      const f = new Fake('auto');
      tamper(f);
      const err = await refusal(next(f, 0));
      assert.ok(err instanceof DrawCommitmentError, String(err));
      assert.equal(err.code, 'commitment_mismatch');
      assert.equal(err.message, 'the stored ball order of round r1 does not match its published commitment: drawing is stopped');
      assertNothingWritten(f, 0, 0);
      assert.deepEqual(f.calls, ['lockById', 'listDraws', 'readCommittedOrder'], 'stops right after reading the order');
      assertNoSecret(err);
    });
  }

  test('a history that disagrees with the committed order stops drawing', async () => {
    const f = new Fake('auto');
    f.seed([ORDER[0]!, ORDER[2]!]); // the second drawn ball is not the second committed ball
    const err = await refusal(next(f, 2));
    assert.ok(err instanceof DrawCommitmentError);
    assertNothingWritten(f, 2, 0);
    assertNoSecret(err, 2);
  });

  test('a history that agrees continues from the right position', async () => {
    const f = new Fake('manual-server');
    f.seed(ORDER.slice(0, 10));
    const r = await next(f, 10);
    assert.equal(r.draw.ball, ORDER[10]);
    assert.equal(r.draw.sequence, 11);
  });
});

describe('DrawService: manual-keyed rounds', () => {
  test('accepts the operator number, in any order, with source keyed', async () => {
    const f = new Fake('manual-keyed');
    const r1 = await keyed(f, 75, 0);
    const r2 = await keyed(f, 1, 1);
    assert.deepEqual([r1.draw.ball, r1.draw.sequence, r1.draw.source], [75, 1, 'keyed']);
    assert.deepEqual([r2.draw.ball, r2.draw.sequence, r2.remaining], [1, 2, 73]);
    assert.deepEqual(f.state.audits.map((a) => a.payload), [
      { drawId: 'draw-1', seq: 1, ball: 75, source: 'keyed' },
      { drawId: 'draw-2', seq: 2, ball: 1, source: 'keyed' },
    ]);
    assert.ok(!f.calls.includes('readCommittedOrder'), 'a keyed round never reads or creates an order');
  });

  test('a duplicate number is refused with already_drawn and writes nothing', async () => {
    const f = new Fake('manual-keyed');
    await keyed(f, 42, 0);
    const err = await refusal(keyed(f, 42, 1));
    assert.ok(err instanceof DrawAlreadyDrawnError);
    assert.equal(err.code, 'already_drawn');
    assert.equal(err.ball, 42);
    assertNothingWritten(f, 1, 1);
  });

  test('a number that is not a whole number from 1 to 75 is refused before any transaction', async () => {
    const f = new Fake('manual-keyed');
    const bad: Array<[unknown, string]> = [[0, 'out_of_range'], [76, 'out_of_range'], [-1, 'out_of_range'], [7.5, 'not_a_whole_number'], ['7', 'not_a_whole_number'], [null, 'not_a_whole_number'], [undefined, 'not_a_whole_number'], [Number.NaN, 'not_a_whole_number'], [Infinity, 'not_a_whole_number']];
    for (const [ball, reason] of bad) {
      const err = await refusal(keyed(f, ball, 0));
      assert.ok(err instanceof DrawInputError, String(ball));
      assert.equal(err.field, 'ball');
      assert.equal(err.reason, reason, String(ball));
    }
    assert.equal(f.runs, 0, 'no transaction was started');
  });

  test('all 75 numbers, then a 76th is refused', async () => {
    const f = new Fake('manual-keyed');
    const balls = createBallOrder();
    for (let i = 0; i < 75; i += 1) assert.equal((await keyed(f, balls[i], i)).draw.sequence, i + 1);
    const err = await refusal(keyed(f, balls[0], 75));
    assert.ok(err instanceof DrawExhaustedError);
    assertNothingWritten(f, 75, 75);
  });
});

describe('DrawService: round state', () => {
  for (const state of ROUND_STATES.filter((s) => s !== 'drawing')) {
    test(`a ${state} round refuses both commands and writes nothing`, async () => {
      for (const mode of ['auto', 'manual-keyed'] as const) {
        const f = new Fake(mode, state);
        const err = await refusal(mode === 'auto' ? next(f, 0) : keyed(f, 5, 0));
        assert.ok(err instanceof DrawRoundNotDrawingError, `${mode} ${state}`);
        assert.equal(err.code, 'round_not_drawing');
        assert.equal(err.state, state);
        assertNothingWritten(f, 0, 0);
        assert.deepEqual(f.calls, ['lockById'], 'refused on the locked state, before reading anything else');
      }
    });
  }

  test('an unknown round is refused', async () => {
    const f = new Fake('auto');
    const err = await refusal(f.service().drawNext({ roundId: 'nope', actorId: 'op-1', expectedDrawCount: 0 }));
    assert.ok(err instanceof DrawRoundNotFoundError);
    assertNothingWritten(f, 0, 0);
  });
});

describe('DrawService: expectedDrawCount', () => {
  test('missing or malformed is refused before any transaction', async () => {
    const f = new Fake('auto');
    for (const [v, reason] of [[undefined, 'missing'], [null, 'missing'], ['0', 'invalid'], [-1, 'invalid'], [1.5, 'invalid'], [76, 'invalid'], [Number.NaN, 'invalid']] as const) {
      const err = await refusal(f.service().drawNext({ roundId: 'r1', actorId: 'op-1', expectedDrawCount: v })); // not the helper: its default would fill undefined
      assert.ok(err instanceof DrawInputError, String(v));
      assert.equal(err.field, 'expectedDrawCount');
      assert.equal(err.reason, reason, String(v));
    }
    assert.equal(f.runs, 0);
  });

  test('a stale count (lower or higher) is a 409 conflict and draws nothing', async () => {
    for (const mode of ['auto', 'manual-keyed'] as const) {
      const f = new Fake(mode);
      f.seed(mode === 'auto' ? ORDER.slice(0, 3) : [10, 20, 30]);
      for (const expected of [0, 2, 4, 75]) {
        const err = await refusal(mode === 'auto' ? next(f, expected) : keyed(f, 40, expected));
        assert.ok(err instanceof DrawStaleError, `${mode} ${expected}`);
        assert.equal(err.code, 'stale');
        assert.deepEqual([err.expectedDrawCount, err.drawCount], [expected, 3]);
        assertNothingWritten(f, 3, 0);
      }
      assert.ok(!f.calls.includes('readCommittedOrder'), 'a stale request never reads the order');
    }
  });

  test('two requests that saw the same count: the first draws, the second is stale (queued on the round lock)', async () => {
    const f = new Fake('auto');
    const results = await Promise.allSettled([next(f, 0), next(f, 0)]);
    assert.equal(results[0]?.status, 'fulfilled');
    assert.equal((results[0] as PromiseFulfilledResult<DrawResult>).value.draw.ball, ORDER[0]);
    assert.ok((results[1] as PromiseRejectedResult).reason instanceof DrawStaleError);
    assert.equal(f.state.draws.length, 1);
    assert.equal(f.state.audits.length, 1);
  });

  test('two operators keying the same ball at once: one draws it, the other is stale; no duplicate', async () => {
    const f = new Fake('manual-keyed');
    const results = await Promise.allSettled([keyed(f, 7, 0), keyed(f, 7, 0)]);
    assert.equal(results.filter((r) => r.status === 'fulfilled').length, 1);
    assert.ok((results.find((r) => r.status === 'rejected') as PromiseRejectedResult).reason instanceof DrawStaleError);
    assert.deepEqual(f.state.draws.map((d) => d.ball), [7]);
  });

  test('many concurrent requests with fresh counts: gapless sequence numbers, no ball twice', async () => {
    const f = new Fake('auto');
    for (let round = 0; round < 15; round += 1) {
      const seen = f.state.draws.length;
      const results = await Promise.allSettled(Array.from({ length: 5 }, () => next(f, seen)));
      assert.equal(results.filter((r) => r.status === 'fulfilled').length, 1);
    }
    assert.deepEqual(f.state.draws.map((d) => d.sequence), Array.from({ length: 15 }, (_, i) => i + 1));
    assert.deepEqual(f.state.draws.map((d) => d.ball), ORDER.slice(0, 15));
    assert.equal(new Set(f.state.draws.map((d) => d.ball)).size, 15);
  });
});

describe('DrawService: rollback and database refusals', () => {
  for (const step of ['listDraws', 'readCommittedOrder', 'insertDraw', 'audit']) {
    test(`a failure at ${step} rolls everything back`, async () => {
      const f = new Fake('auto');
      await next(f, 0);
      f.failOn = step;
      const err = await refusal(next(f, 1));
      assert.match(String((err as Error).message), new RegExp(`injected ${step} failure`));
      assertNothingWritten(f, 1, 1);
      assert.equal(f.rollbacks, 1);
      f.failOn = null;
      assert.equal((await next(f, 1)).draw.ball, ORDER[1], 'the next attempt draws the same ball');
    });
  }

  test('a database refusal of a keyed ball already stored becomes already_drawn; any other refusal keeps SQLSTATE and constraint only', async () => {
    const f = new Fake('manual-keyed');
    f.failOn = 'insertDraw';
    f.failWith = new DrawWriteError('23505', 'physical_draws_ball_uq', 'physical_draws', 'duplicate key value violates unique constraint "physical_draws_ball_uq"');
    const e1 = await refusal(keyed(f, 9, 0));
    assert.ok(e1 instanceof DrawAlreadyDrawnError);
    assert.equal(e1.ball, 9);

    f.failWith = new DrawWriteError('23514', null, 'physical_draws', 'physical_draws: round r1 is paused, draws are allowed only while drawing');
    const e2 = await refusal(keyed(f, 9, 0));
    assert.ok(e2 instanceof DrawRefusedError);
    assert.deepEqual([e2.code, e2.sqlState, e2.constraint], ['draw_refused', '23514', null]);
    assert.equal(e2.message, 'the draw was refused by the database (SQLSTATE 23514)');

    const s = new Fake('auto');
    s.failOn = 'insertDraw';
    s.failWith = new DrawWriteError('23505', 'physical_draws_seq_uq', 'physical_draws', 'duplicate key value violates unique constraint "physical_draws_seq_uq"');
    const e3 = await refusal(next(s, 0));
    assert.ok(e3 instanceof DrawRefusedError);
    assert.equal(e3.constraint, 'physical_draws_seq_uq');
    assertNoSecret(e3);
    assertNothingWritten(f, 0, 0);
    assertNothingWritten(s, 0, 0);
  });

  test('a refusal at COMMIT (TxDatabaseError) becomes DrawRefusedError with SQLSTATE and constraint only: no schema, table or server message', async () => {
    for (const [code, constraint] of [['23514', null], ['40P01', null], ['40001', null]] as const) {
      const f = new Fake('auto');
      f.failOn = 'audit'; // the fake has no COMMIT; the last step of the callback stands in for it
      f.failWith = new TxDatabaseError(
        { code, severity: 'ERROR', schema: 'pt_0123456789ab', table: 'physical_draws', column: null, dataType: null, constraint },
        'physical_draws: draw draw-1 needs exactly one matching draw.number audit record from the same transaction (found 0)',
      );
      const err = await refusal(next(f, 0));
      assert.ok(err instanceof DrawRefusedError, code);
      assert.deepEqual([err.code, err.sqlState, err.constraint], ['draw_refused', code, constraint]);
      assert.equal(err.message, `the draw was refused by the database (SQLSTATE ${code})`);
      for (const s of surfaces(err)) assert.ok(!/pt_0123456789ab|needs exactly one|schema|table/.test(s), s);
      assertNothingWritten(f, 0, 0);
    }
  });

  test('an invalid actor or round id is refused before any transaction', async () => {
    const f = new Fake('auto');
    assert.ok((await refusal(next(f, 0, { actorId: 'op 1' }))) instanceof DrawActorError);
    assert.ok((await refusal(next(f, 0, { actorId: '' }))) instanceof DrawActorError);
    const e = await refusal(next(f, 0, { roundId: 'x'.repeat(65) }));
    assert.ok(e instanceof DrawInputError);
    assert.equal(e.field, 'roundId');
    assert.equal(f.runs, 0);
  });
});

describe('DrawService: privacy', () => {
  test('no result, error or audit payload carries the order, the salt or an undrawn ball', async () => {
    const f = new Fake('auto');
    const outputs: unknown[] = [];
    for (let i = 0; i < 5; i += 1) outputs.push(await next(f, i));
    for (const [i, r] of outputs.entries()) {
      assertNoSecret(r, i + 1);
      assert.deepEqual(Object.keys(r as object).sort(), ['auditSeq', 'draw', 'drawCount', 'remaining', 'win']);
    }
    assertNoSecret(f.state.audits, 5);
    const errors = [
      await refusal(next(f, 0)), // stale
      await refusal(keyed(f, 3, 5)), // wrong mode
      await refusal((() => { const g = new Fake('auto'); g.stored = new CommittedOrder(ORDER, newCommitmentSalt(), COMMITMENT); return next(g, 0); })()),
      await refusal((() => { const g = new Fake('auto', 'paused'); return next(g, 0); })()),
    ];
    for (const e of errors) {
      assert.ok(e instanceof DrawServiceError);
      assertNoSecret(e, 5);
    }
    // The service never holds the order outside the transaction: nothing reachable from it shows the salt.
    assertNoSecret(f.service(), 5);
  });
});

describe('DrawService: reads', () => {
  test('history and count read the pool, outside any transaction, and return drawn balls only', async () => {
    const f = new Fake('auto');
    await next(f, 0);
    await next(f, 1);
    f.calls = [];
    const svc = f.service();
    const h = await svc.history('r1');
    assert.deepEqual(h.map((d) => [d.sequence, d.ball]), [[1, ORDER[0]], [2, ORDER[1]]]);
    assert.equal(await svc.count('r1'), 2);
    assert.deepEqual(f.calls, ['pool.listDraws', 'pool.countDraws']);
    assertNoSecret(h, 2);
    assert.ok((await refusal(svc.history('bad id'))) instanceof DrawInputError);
  });

  test('the default stores are the PostgreSQL ones: history sends one SELECT from physical_draws', async () => {
    const texts: string[] = [];
    const db: SqlQueryable = { query: async (text) => (texts.push(text), { rows: [], rowCount: 0 }) };
    const svc = new DrawService({ uow: new Fake('auto'), db });
    assert.deepEqual(await svc.history('r1'), []);
    assert.equal(texts.length, 1);
    assert.match(texts[0]!, /FROM physical_draws WHERE round_id = \$1 ORDER BY seq$/);
  });
});

// ---------------------------------------------------------------- W1c winner detection
// Two sold cards that complete row1 on the same ball: card 1 of a seeded deck and a copy with one other cell changed (row 2, column B).
const DECK = generateDeck(1, seededRng(7));
const CARD1: SoldCard = { cartelaNumber: 1, cells: DECK.cards[0]!.cells };
const CARD2: SoldCard = (() => {
  const cells = [...CARD1.cells];
  cells[5] = Array.from({ length: 15 }, (_, i) => i + 1).find((n) => !CARD1.cells.includes(n))!; // still a valid B column
  return { cartelaNumber: 2, cells };
})();
const ROW1 = CARD1.cells.slice(0, 5); // positions 0..4 are cells 0..4

describe('DrawService: W1c winner detection inside the draw', () => {
  const key = (f: Fake, n: number, ball: number, actorId = 'op-2') => f.service().drawKeyed({ roundId: 'r1', actorId, expectedDrawCount: n, ball, ballConfirm: ball });

  test('every sold card the ball completes is a candidate; the round moves to win_pending in the same transaction, both records written', async () => {
    const f = new Fake('manual-keyed');
    f.sold = [CARD2, CARD1];
    for (let i = 0; i < 4; i += 1) assert.equal((await key(f, i, ROW1[i]!)).win, null, `draw ${i + 1} completes nothing`);
    assert.deepEqual(f.state.candidates, []);
    f.calls = [];
    const r = await key(f, 4, ROW1[4]!);
    assert.deepEqual(r.win, { cartelas: [1, 2] });
    assert.deepEqual([r.drawCount, r.remaining], [5, 70]);
    assert.deepEqual(f.calls, ['lockById', 'listDraws', 'insertDraw', 'soldCards', 'selection', 'insertCandidates', 'applyChange', 'insertTransition', 'audit', 'audit']);
    assert.deepEqual(f.state.candidates, [{ roundId: 'r1', seq: 5, cartelaNumber: 1, patterns: ['row1'] }, { roundId: 'r1', seq: 5, cartelaNumber: 2, patterns: ['row1'] }]);
    assert.deepEqual(f.state.transitions, ['detect_win drawing->win_pending op-2']);
    assert.deepEqual([f.state.rounds.get('r1')?.state, f.state.rounds.get('r1')?.version], ['win_pending', 3]);
    const [drawRec, winRec] = f.state.audits.slice(-2);
    assert.deepEqual(drawRec, { actorId: 'op-2', action: DRAW_NUMBER_ACTION, roundId: 'r1', payload: { drawId: 'draw-5', seq: 5, ball: ROW1[4], source: 'keyed' } });
    assert.deepEqual(winRec, {
      actorId: 'op-2', action: WIN_DETECTED_ACTION, roundId: 'r1',
      payload: { command: 'detect_win', from: 'drawing', to: 'win_pending', version: 3, drawId: 'draw-5', seq: 5, ball: ROW1[4], cartelas: [1, 2] },
    });
    assert.equal(WIN_DETECTED_ACTION, 'win.detected');
    const after = await refusal(key(f, 5, ROW1.includes(75) ? 74 : 75));
    assert.ok(after instanceof DrawRoundNotDrawingError && after.state === 'win_pending', 'the drawing stopped');
  });

  test('a sold card that the ball does not complete: no candidate, no move, only the draw record', async () => {
    const f = new Fake('manual-keyed');
    f.sold = [CARD1];
    const other = Array.from({ length: 75 }, (_, i) => i + 1).find((n) => !CARD1.cells.includes(n))!;
    const r = await key(f, 0, other);
    assert.equal(r.win, null);
    assert.deepEqual(f.calls, ['lockById', 'listDraws', 'insertDraw', 'soldCards', 'selection', 'audit']);
    assert.deepEqual([f.state.candidates, f.state.transitions, f.state.rounds.get('r1')?.state], [[], [], 'drawing']);
  });

  for (const step of ['insertCandidates', 'applyChange', 'insertTransition']) {
    test(`a failure at ${step} rolls the whole draw back: no draw, no candidate, no move, no record`, async () => {
      const f = new Fake('manual-keyed');
      f.sold = [CARD1];
      for (let i = 0; i < 4; i += 1) await key(f, i, ROW1[i]!);
      f.failOn = step;
      assert.ok((await refusal(key(f, 4, ROW1[4]!))) instanceof Error);
      assert.deepEqual([f.state.draws.length, f.state.audits.length, f.state.candidates, f.state.transitions, f.state.rounds.get('r1')?.state], [4, 4, [], [], 'drawing']);
    });
  }

  test('a card already complete before the ball means a draw went unchecked: the draw is refused, nothing written', async () => {
    const f = new Fake('manual-keyed');
    for (let i = 0; i < 5; i += 1) await key(f, i, ROW1[i]!); // nothing sold yet: no detection
    f.sold = [CARD1];
    const other = Array.from({ length: 75 }, (_, i) => i + 1).find((n) => !CARD1.cells.includes(n))!;
    assert.ok((await refusal(key(f, 5, other))) instanceof Error);
    assert.deepEqual([f.state.draws.length, f.state.audits.length, f.state.rounds.get('r1')?.state], [5, 5, 'drawing']);
  });
});
