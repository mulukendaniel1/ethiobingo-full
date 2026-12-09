// W1d: ClaimService over in-memory fakes. What each check reads and writes, in which order, inside one transaction; replays and
// duplicates; refusals before any connection; and that nothing a caller sends can change the answer. The database rules of 0015 are
// tested in test/pg.claim.test.ts.
import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import type { ClaimCheckView, ClaimDuplicateView, ClaimStore, NewClaimCheck } from '../src/db/claimRepository.ts';
import type { RoundView } from '../src/db/roundRepository.ts';
import type { SqlQueryable } from '../src/db/pgTypes.ts';
import { TxDatabaseError, type Tx } from '../src/db/unitOfWork.ts';
import { formatCartelaCode } from '../src/domain/cartela.ts';
import { DetectionStateError, type ClaimFacts } from '../src/domain/claim.ts';
import type { RoundState } from '../src/domain/roundStateMachine.ts';
import type { AuditEntryInput, AuditRecord } from '../src/lib/audit.ts';
import {
  CLAIM_BOARD_LIMIT,
  CLAIM_CHECKED_ACTION,
  CLAIM_DUPLICATE_ACTION,
  ClaimActorError,
  ClaimIdempotencyError,
  ClaimInputError,
  ClaimRefusedError,
  ClaimRoundNotClaimableError,
  ClaimRoundNotFoundError,
  ClaimService,
  type ClaimBoardReads,
  type WinCheckReads,
} from '../src/services/claimService.ts';
import { generateCells, positionOfCell, seededRng } from '../src/domain/cardDeck.ts';

interface State {
  checks: ClaimCheckView[];
  audits: AuditEntryInput[];
}

class Fake {
  state: State = { checks: [], audits: [] };
  roundState: RoundState = 'drawing';
  roundExists = true;
  draws = 4;
  facts: ClaimFacts = { registeredInDeck: true, sold: true, candidatePatterns: null };
  calls: string[] = [];
  failOn: string | null = null;
  runs = 0;
  rollbacks = 0;
  ids = 0;
  #inTx = false;

  #step(name: string): void {
    this.calls.push(this.#inTx ? name : `pool.${name}`);
    if (this.failOn === name) throw new Error(`injected ${name} failure`);
  }

  async run<T>(fn: (tx: Tx) => Promise<T>): Promise<T> {
    this.runs++;
    const before: State = { checks: [...this.state.checks], audits: [...this.state.audits] };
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
    this.#inTx = true;
    try {
      const out = await fn(tx);
      assert.ok(this.state.audits.length > before.audits.length, 'UnitOfWork refuses a transaction without an audit record');
      return out;
    } catch (err) {
      this.rollbacks++;
      this.state = before;
      throw err;
    } finally {
      this.#inTx = false;
    }
  }

  store = (_db: SqlQueryable): ClaimStore => ({
    findByRequestId: async (roundId, req) => (this.#step('findByRequestId'), this.state.checks.find((c) => c.roundId === roundId && c.clientRequestId === req) ?? null),
    findAt: async (roundId, n, count) => (this.#step('findAt'), this.state.checks.find((c) => c.roundId === roundId && c.cartelaNumber === n && c.drawCount === count) ?? null),
    findById: async (id) => (this.#step('findById'), this.state.checks.find((c) => c.id === id) ?? null),
    findDuplicateByRequestId: async (roundId, req): Promise<ClaimDuplicateView | null> => {
      this.#step('findDuplicateByRequestId');
      const a = this.state.audits.find((x) => x.action === CLAIM_DUPLICATE_ACTION && x.roundId === roundId && (x.payload as Record<string, unknown>)['clientRequestId'] === req);
      if (a === undefined) return null;
      const p = a.payload as Record<string, unknown>;
      return { actorId: a.actorId, cartelaNumber: p['cartelaNumber'] as number, claimId: p['claimId'] as string };
    },
    drawCount: async () => (this.#step('drawCount'), this.draws),
    facts: async () => (this.#step('facts'), this.facts),
    insert: async (c: NewClaimCheck) => {
      this.#step('insert');
      const v: ClaimCheckView = { ...c, patterns: [...c.patterns], checkedAt: '2026-12-07T10:00:00.000Z' };
      this.state.checks.push(v);
      return v;
    },
  });

  rounds = (_db: SqlQueryable) => ({
    lockById: async (id: string) => {
      this.#step('lockById');
      return this.roundExists ? ({ id, state: this.roundState, deckId: 1 } as unknown as RoundView) : null;
    },
  });

  service(): ClaimService {
    return new ClaimService({ uow: this, db: {} as SqlQueryable, claims: this.store, rounds: this.rounds, newId: () => `claim-${++this.ids}` });
  }

  check(over: Partial<{ actorId: string; roundId: unknown; cartela: unknown; clientRequestId: unknown }> = {}) {
    return this.service().check({ actorId: 'op-1', roundId: 'r1', cartela: 7, clientRequestId: 'claim-req-0001', ...over });
  }
}

const refusal = async (p: Promise<unknown>): Promise<unknown> => {
  try {
    await p;
  } catch (err) {
    return err;
  }
  assert.fail('expected a refusal');
};

describe('ClaimService: a new check', () => {
  test('one transaction: lock, replay lookups, draw count, duplicate lookup, facts, insert, one claim.checked record with exactly the row', async () => {
    const f = new Fake();
    const r = await f.check();
    assert.deepEqual(f.calls, ['lockById', 'findByRequestId', 'findDuplicateByRequestId', 'drawCount', 'findAt', 'facts', 'insert', 'audit']);
    assert.equal(f.runs, 1);
    assert.deepEqual(r, {
      replayed: false, duplicate: false, auditSeq: 1,
      claim: {
        id: 'claim-1', roundId: 'r1', cartelaNumber: 7, cartelaCode: r.claim.cartelaCode, drawCount: 4, state: 'drawing', result: 'not_won', patterns: [],
        pendingConfirmation: false, checkedBy: 'op-1', checkedAt: '2026-12-07T10:00:00.000Z',
      },
    });
    assert.match(r.claim.cartelaCode, /^PB-007-\d$/);
    assert.deepEqual(f.state.audits, [{
      actorId: 'op-1', action: CLAIM_CHECKED_ACTION, roundId: 'r1',
      payload: { claimId: 'claim-1', cartelaNumber: 7, drawCount: 4, state: 'drawing', result: 'not_won', patterns: [] },
    }]);
    assert.equal(CLAIM_CHECKED_ACTION, 'claim.checked');
  });

  test('every result comes from the facts read under the lock: not_registered, not_sold, not_won, candidate (pending while win_pending)', async () => {
    const cases: Array<[ClaimFacts, RoundState, string, string[], boolean]> = [
      [{ registeredInDeck: false, sold: false, candidatePatterns: null }, 'drawing', 'not_registered', [], false],
      [{ registeredInDeck: true, sold: false, candidatePatterns: null }, 'paused', 'not_sold', [], false],
      [{ registeredInDeck: true, sold: true, candidatePatterns: null }, 'drawing', 'not_won', [], false],
      [{ registeredInDeck: true, sold: true, candidatePatterns: ['row1', 'colB'] }, 'win_pending', 'candidate', ['row1', 'colB'], true],
    ];
    for (const [facts, state, result, patterns, pending] of cases) {
      const f = new Fake();
      f.facts = facts;
      f.roundState = state;
      const r = await f.check();
      assert.deepEqual([r.claim.result, r.claim.patterns, r.claim.state, r.claim.pendingConfirmation], [result, patterns, state, pending], result);
      assert.deepEqual((f.state.audits[0]?.payload as Record<string, unknown>)['result'], result);
    }
  });

  test('the cartela may be its printed code; the answer names the number', async () => {
    const f = new Fake();
    const code = (await f.check()).claim.cartelaCode;
    const g = new Fake();
    assert.equal((await g.check({ cartela: code })).claim.cartelaNumber, 7);
  });

  test('impossible facts (a candidate that was never sold) are refused, nothing written', async () => {
    const f = new Fake();
    f.facts = { registeredInDeck: true, sold: false, candidatePatterns: ['row1'] };
    await refusal(f.check());
    assert.deepEqual([f.state.checks, f.state.audits, f.rollbacks], [[], [], 1]);
  });
});

describe('ClaimService: duplicates (D3) and replays', () => {
  test('the same cartela at the same draw count: answered with the original, one claim.duplicate record naming it, no new row', async () => {
    const f = new Fake();
    const first = await f.check();
    f.calls = [];
    const dup = await f.check({ actorId: 'admin-1', clientRequestId: 'claim-req-0002' });
    assert.deepEqual(f.calls, ['lockById', 'findByRequestId', 'findDuplicateByRequestId', 'drawCount', 'findAt', 'audit']);
    assert.deepEqual([dup.replayed, dup.duplicate, dup.claim], [false, true, first.claim]);
    assert.ok(!dup.replayed && dup.auditSeq === 2);
    assert.equal(f.state.checks.length, 1);
    assert.deepEqual(f.state.audits[1], {
      actorId: 'admin-1', action: CLAIM_DUPLICATE_ACTION, roundId: 'r1',
      payload: { claimId: 'claim-1', cartelaNumber: 7, drawCount: 4, clientRequestId: 'claim-req-0002' },
    });
    assert.equal(CLAIM_DUPLICATE_ACTION, 'claim.duplicate');
  });

  test('after another draw the same cartela is a new check', async () => {
    const f = new Fake();
    await f.check();
    f.draws = 5;
    const r = await f.check({ clientRequestId: 'claim-req-0002' });
    assert.deepEqual([r.duplicate, r.claim.drawCount, f.state.checks.length], [false, 5, 2]);
  });

  test('a duplicate that fails to write its record leaves nothing behind', async () => {
    const f = new Fake();
    await f.check();
    f.failOn = 'audit';
    await refusal(f.check({ clientRequestId: 'claim-req-0002' }));
    assert.deepEqual([f.state.checks.length, f.state.audits.length], [1, 1]);
  });

  test('the same request again: the original answer, replayed, nothing written, in any state', async () => {
    const f = new Fake();
    const first = await f.check();
    f.roundState = 'cancelled';
    f.draws = 9;
    const again = await f.check();
    assert.deepEqual(again, { replayed: true, duplicate: false, claim: first.claim });
    assert.deepEqual([f.state.checks.length, f.state.audits.length], [1, 1]);
  });

  test('a duplicate request again: the original check, replayed as a duplicate, no second record', async () => {
    const f = new Fake();
    const first = await f.check();
    await f.check({ actorId: 'op-2', clientRequestId: 'claim-req-0002' });
    const again = await f.check({ actorId: 'op-2', clientRequestId: 'claim-req-0002' });
    assert.deepEqual(again, { replayed: true, duplicate: true, claim: first.claim });
    assert.equal(f.state.audits.length, 2);
  });

  test('a request id reused for another cartela or by another checker is a conflict (409), nothing written', async () => {
    for (const reuse of ['claim-req-0001', 'claim-req-0002']) {
      for (const over of [{ cartela: 8 }, { actorId: 'op-9' }]) {
        const f = new Fake();
        await f.check();
        await f.check({ actorId: 'op-2', clientRequestId: 'claim-req-0002' }); // a duplicate owns claim-req-0002
        const e = await refusal(f.check({ clientRequestId: reuse, ...(reuse === 'claim-req-0002' && over.actorId === undefined ? { actorId: 'op-2' } : {}), ...over }));
        assert.ok(e instanceof ClaimIdempotencyError && e.code === 'idempotency_conflict', `${reuse} ${JSON.stringify(over)}`);
        assert.deepEqual([f.state.checks.length, f.state.audits.length], [1, 2]);
      }
    }
  });
});

describe('ClaimService: refusals', () => {
  test('invalid input is refused before any transaction', async () => {
    const bad: Array<[Record<string, unknown>, (e: unknown) => boolean]> = [
      [{ actorId: '' }, (e) => e instanceof ClaimActorError],
      [{ actorId: 'op 1' }, (e) => e instanceof ClaimActorError],
      [{ roundId: '' }, (e) => e instanceof ClaimInputError && e.field === 'roundId'],
      [{ roundId: 7 }, (e) => e instanceof ClaimInputError && e.field === 'roundId'],
      [{ cartela: 0 }, (e) => e instanceof ClaimInputError && e.field === 'cartela'],
      [{ cartela: 401 }, (e) => e instanceof ClaimInputError && e.field === 'cartela'],
      [{ cartela: 'PB-007-0x' }, (e) => e instanceof ClaimInputError && e.field === 'cartela'],
      [{ cartela: undefined }, (e) => e instanceof ClaimInputError && e.field === 'cartela'],
      [{ clientRequestId: 'short' }, (e) => e instanceof ClaimInputError && e.field === 'clientRequestId'],
      [{ clientRequestId: 'x'.repeat(65) }, (e) => e instanceof ClaimInputError && e.field === 'clientRequestId'],
      [{ clientRequestId: 12345678 }, (e) => e instanceof ClaimInputError && e.field === 'clientRequestId'],
    ];
    for (const [over, is] of bad) {
      const f = new Fake();
      assert.ok(is(await refusal(f.check(over as never))), JSON.stringify(over));
      assert.equal(f.runs, 0, JSON.stringify(over));
    }
  });

  test('an unknown round: 404, nothing written', async () => {
    const f = new Fake();
    f.roundExists = false;
    assert.ok((await refusal(f.check())) instanceof ClaimRoundNotFoundError);
    assert.deepEqual(f.state.audits, []);
  });

  test('a round that is selling, cancelled or settled cannot be checked (D6; W2 opens won): 409, nothing written', async () => {
    for (const state of ['selling', 'cancelled', 'settled'] as const) {
      const f = new Fake();
      f.roundState = state;
      const e = await refusal(f.check());
      assert.ok(e instanceof ClaimRoundNotClaimableError && e.state === state && e.code === 'round_not_claimable', state);
      assert.deepEqual([f.state.checks, f.state.audits], [[], []], state);
    }
  });

  test('a failure at any step rolls the whole check back', async () => {
    for (const step of ['drawCount', 'findAt', 'facts', 'insert', 'audit']) {
      const f = new Fake();
      f.failOn = step;
      await refusal(f.check());
      assert.deepEqual([f.state.checks, f.state.audits, f.rollbacks], [[], [], 1], step);
    }
  });

  test('a database refusal becomes ClaimRefusedError with the SQLSTATE and constraint only', async () => {
    const f = new Fake();
    const store = f.store;
    f.store = (db) => ({
      ...store(db),
      insert: async () => {
        throw new TxDatabaseError({ code: '23514', severity: 'ERROR', schema: null, table: 'physical_claim_checks', column: null, dataType: null, constraint: null }, 'refused');
      },
    });
    const e = await refusal(f.check());
    assert.ok(e instanceof ClaimRefusedError && e.code === 'claim_refused' && e.sqlState === '23514');
  });

  test('a forged answer cannot be sent: the service takes no result, patterns, state, draw count or checker field', async () => {
    const f = new Fake();
    f.facts = { registeredInDeck: true, sold: true, candidatePatterns: null };
    const r = await f.service().check({ actorId: 'op-1', roundId: 'r1', cartela: 7, clientRequestId: 'claim-req-0001', result: 'candidate', patterns: ['row1'], state: 'win_pending', drawCount: 75, checkedBy: 'admin-1' } as never);
    assert.deepEqual([r.claim.result, r.claim.patterns, r.claim.state, r.claim.drawCount, r.claim.checkedBy], ['not_won', [], 'drawing', 4, 'op-1']);
  });
});

// ---------------------------------------------------------------- W1e
// The claim board: one read (no transaction, no audit, no lock), the round, its detected win and its newest checks with statuses.
describe('ClaimService.board (W1e)', () => {
  const check = (over: Partial<ClaimCheckView>): ClaimCheckView => ({
    id: 'c-1', roundId: 'r1', cartelaNumber: 7, drawCount: 5, roundState: 'win_pending', result: 'candidate', patterns: ['row1'],
    clientRequestId: 'claim-req-secret', checkedBy: 'op-1', checkedAt: '2026-12-07T10:00:00.000Z', ...over,
  });

  function boardFake(state: RoundState, opts: { detected?: boolean; exists?: boolean; listed?: { check: ClaimCheckView; duplicates: number }[] } = {}) {
    const calls: string[] = [];
    let reads = 0;
    const boardReads = (_q: SqlQueryable): ClaimBoardReads => ({
      round: async (id) => (calls.push('round'), opts.exists === false ? null : ({ id, roundNumber: 12, state, drawMode: 'manual-keyed' } as unknown as RoundView)),
      drawCount: async () => (calls.push('drawCount'), 5),
      detection: async () => (calls.push('detection'), opts.detected === false ? null : {
        drawSeq: 5, ball: 12, detectedAt: '2026-12-07T09:59:00.000Z',
        candidates: [{ cartelaNumber: 7, drawSeq: 5, patterns: ['row1'] }, { cartelaNumber: 212, drawSeq: 5, patterns: ['colB', 'corners'] }],
      }),
      checks: async (_id, limit) => (calls.push(`checks:${limit}`), { checks: opts.listed ?? [], total: (opts.listed ?? []).length }),
    });
    const f = new Fake();
    const svc = new ClaimService({ uow: f, db: {} as SqlQueryable, read: async (fn) => (reads++, fn({} as SqlQueryable)), boardReads });
    return { svc, calls, f, reads: () => reads };
  }

  test('one read snapshot, no transaction: the round, the draw count, the detection, the newest 100 checks', async () => {
    const b = boardFake('win_pending', { listed: [{ check: check({}), duplicates: 2 }] });
    const r = await b.svc.board('r1');
    assert.equal(b.reads(), 1);
    assert.deepEqual(b.calls, ['round', 'drawCount', 'detection', `checks:${CLAIM_BOARD_LIMIT}`]);
    assert.equal(CLAIM_BOARD_LIMIT, 100);
    assert.equal(b.f.runs, 0, 'never a transaction');
    assert.deepEqual(r.round, { id: 'r1', roundNumber: 12, state: 'win_pending', drawMode: 'manual-keyed', drawCount: 5 });
    assert.deepEqual(r.detection, {
      status: 'pending', drawSeq: 5, ball: 12, detectedAt: '2026-12-07T09:59:00.000Z',
      cartelas: [{ cartelaNumber: 7, cartelaCode: formatCartelaCode(7), patterns: ['row1'] }, { cartelaNumber: 212, cartelaCode: formatCartelaCode(212), patterns: ['colB', 'corners'] }],
    });
    assert.match(r.detection?.cartelas[1]?.cartelaCode ?? '', /^PB-212-[0-9]$/);
    assert.equal(r.claims.length, 1);
    assert.deepEqual([r.claims[0]?.status, r.claims[0]?.duplicates, r.claims[0]?.pendingConfirmation, r.total], ['pending', 2, true, 1]);
    assert.ok(!JSON.stringify(r).includes('claim-req-secret'), 'the clientRequestId is never on the board');
  });

  test('statuses follow the round: pending, verified (won, settled), rejected (cancelled); other results keep their own', async () => {
    const listed = [{ check: check({ id: 'c-2', result: 'not_won', patterns: [] }), duplicates: 0 }, { check: check({}), duplicates: 1 }];
    for (const [state, want] of [['win_pending', 'pending'], ['won', 'verified'], ['settled', 'verified'], ['cancelled', 'rejected']] as const) {
      const r = await boardFake(state, { listed }).svc.board('r1');
      assert.equal(r.detection?.status, want, state);
      assert.deepEqual(r.claims.map((c) => c.status), ['not_won', want], state);
    }
  });

  test('no detection yet: detection is null, checks are listed with their result as status', async () => {
    const r = await boardFake('drawing', { detected: false, listed: [{ check: check({ roundState: 'drawing', result: 'not_sold', patterns: [] }), duplicates: 3 }] }).svc.board('r1');
    assert.equal(r.detection, null);
    assert.deepEqual(r.claims.map((c) => [c.status, c.duplicates]), [['not_sold', 3]]);
  });

  test('a bad round id is refused before any read; an unknown round is 404', async () => {
    for (const bad of ['', 'a b', 7, null, 'x'.repeat(65)]) {
      const b = boardFake('drawing');
      const e = await refusal(b.svc.board(bad));
      assert.ok(e instanceof ClaimInputError && e.field === 'roundId', String(bad));
      assert.equal(b.reads(), 0);
    }
    const e = await refusal(boardFake('drawing', { exists: false }).svc.board('r1'));
    assert.ok(e instanceof ClaimRoundNotFoundError);
  });

  test('candidates on a round that cannot hold them (stored data damaged) are refused, never shown', async () => {
    const e = await refusal(boardFake('drawing').svc.board('r1'));
    assert.ok(e instanceof DetectionStateError, String(e));
  });
});

// WIN CHECK (owner approval 2026-12-09): a read on one snapshot, never a transaction; compared with the detection the draws stored.
describe('ClaimService.winCheck (WIN CHECK)', () => {
  const cells = generateCells(seededRng(1));
  const row1 = [0, 1, 2, 3, 4].map((pos) => cells[cells.findIndex((_, k) => positionOfCell(k) === pos)]!);
  const other = Array.from({ length: 75 }, (_, i) => i + 1).filter((x) => !cells.includes(x)).slice(0, 3);

  function fake(opts: { exists?: boolean; drawn?: number[]; stored?: { cartelaNumber: number; patterns: string[] }[] | null; deck?: number | null; sold?: number[] } = {}) {
    const calls: string[] = [];
    let reads = 0;
    const winCheckReads = (_q: SqlQueryable): WinCheckReads => ({
      round: async (id) => (calls.push('round'), opts.exists === false ? null : ({ id, roundNumber: 12, state: 'win_pending', deckId: opts.deck === undefined ? 1 : opts.deck } as unknown as RoundView)),
      balls: async () => (calls.push('balls'), opts.drawn ?? [...other, ...row1]),
      soldCards: async () => (calls.push('soldCards'), (opts.sold ?? [7, 212]).map((n) => ({ cartelaNumber: n, cells }))),
      selection: async () => (calls.push('selection'), ['row1']),
      detection: async () => (calls.push('detection'), opts.stored === null ? null : {
        drawSeq: 8, ball: row1[4]!, detectedAt: '2026-12-09T10:00:00.000Z',
        candidates: (opts.stored ?? [{ cartelaNumber: 7, patterns: ['row1'] }, { cartelaNumber: 212, patterns: ['row1'] }]).map((c) => ({ ...c, drawSeq: 8 })),
      } as never),
    });
    const f = new Fake();
    const svc = new ClaimService({ uow: f, db: {} as SqlQueryable, read: async (fn) => (reads++, fn({} as SqlQueryable)), winCheckReads });
    return { svc, calls, f, reads: () => reads };
  }

  test('every sold card on the drawn balls: the winners with codes and patterns; one snapshot, no transaction; matches the stored detection', async () => {
    const w = fake();
    const r = await w.svc.winCheck('r1');
    assert.equal(w.reads(), 1);
    assert.equal(w.f.runs, 0, 'never a transaction: nothing is written');
    assert.deepEqual(w.calls, ['round', 'balls', 'soldCards', 'selection', 'detection']);
    assert.deepEqual(r, {
      round: { id: 'r1', roundNumber: 12, state: 'win_pending', drawCount: 8 }, soldCount: 2, patterns: ['row1'],
      winners: [{ cartelaNumber: 7, cartelaCode: formatCartelaCode(7), patterns: ['row1'] }, { cartelaNumber: 212, cartelaCode: formatCartelaCode(212), patterns: ['row1'] }],
      fault: null, matchesDetection: true,
    });
  });

  test('no winner on the drawn balls and none stored: matches; one short of the pattern: no winner', async () => {
    const r = await fake({ drawn: [...other, ...row1.slice(0, 4)], stored: null }).svc.winCheck('r1');
    assert.deepEqual([r.winners, r.fault, r.matchesDetection, r.round.drawCount], [[], null, true, 7]);
  });

  test('a stored detection that differs from the recomputed winners is reported as a mismatch, never repaired', async () => {
    const r = await fake({ stored: [{ cartelaNumber: 7, patterns: ['row1'] }] }).svc.winCheck('r1');
    assert.equal(r.winners.length, 2);
    assert.equal(r.matchesDetection, false);
  });

  test('a card complete before the last ball is a fault with its cartela; no winners are claimed', async () => {
    const r = await fake({ drawn: [...row1, ...other], sold: [7] }).svc.winCheck('r1');
    assert.deepEqual([r.winners, r.fault, r.matchesDetection], [[], { code: 'already_complete', cartelaNumber: 7 }, false]);
  });

  test('a round without a deck has no sold card to check; an unknown round is 404; a bad id is refused before any read', async () => {
    assert.deepEqual((await fake({ deck: null, stored: null }).svc.winCheck('r1')).soldCount, 0);
    await assert.rejects(fake({ exists: false }).svc.winCheck('r1'), ClaimRoundNotFoundError);
    const w = fake();
    for (const bad of ['', 'a b', 7, null, 'x'.repeat(65)]) await assert.rejects(w.svc.winCheck(bad), ClaimInputError);
    assert.equal(w.reads(), 0);
  });
});
