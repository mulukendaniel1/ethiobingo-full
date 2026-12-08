// P5-C unit tests: PatternService against an in-memory store and a scripted transaction runner. No PostgreSQL needed.
// The fake keeps committed state and restores it when the transaction throws, as UnitOfWork does. Real SQL, the 0009 guards and
// commit checks and concurrency are in test/pg.pattern.test.ts; the routes in test/pg.http.pattern.test.ts.
import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { PATTERN_IDS } from '../src/domain/patterns.ts';
import type { NewPatternRevision, PatternRevisionView, PatternStore, PreviousSelection } from '../src/db/patternRepository.ts';
import type { SqlQueryable } from '../src/db/pgTypes.ts';
import type { RoundStore, RoundView } from '../src/db/roundRepository.ts';
import type { Tx } from '../src/db/unitOfWork.ts';
import type { AuditEntryInput, AuditRecord } from '../src/lib/audit.ts';
import { PATTERNS_SET_ACTION, PatternInputError, PatternService, PatternServiceError, type PatternTxRunner } from '../src/services/patternService.ts';
import type { RoundState } from '../src/domain/roundStateMachine.ts';

const ADMIN = 'admin-1';
const REQ = 'pat-req-0001';

const roundOf = (state: RoundState = 'selling', id = 'r-1', roundNumber = 4): RoundView => ({
  id, roundNumber, state, drawMode: 'auto', priceSantim: 1000, winnersBp: 8500, operatorBp: 1500, playerLimit: 20, orderCommitment: null,
  createdAt: '2026-11-25T08:00:00.000Z', createdBy: 'op-1', startedAt: null, endedAt: null, cancelReason: null, version: 1, deckId: 1, drawIntervalMs: null,
});

interface State {
  revisions: PatternRevisionView[];
  audits: AuditEntryInput[];
}

class Fake implements PatternTxRunner {
  state: State = { revisions: [], audits: [] };
  rounds = new Map<string, RoundView>([['r-1', roundOf()]]);
  previous: PreviousSelection | null = { roundNumber: 3, patterns: ['row1', 'corners'] };
  calls: string[] = [];
  runs = 0;
  rollbacks = 0;
  insertError: unknown = null; // thrown by insert (once)
  otherCommits: PatternRevisionView[] = []; // another transaction's rows: visible only once this transaction has ended
  readonly tx = { query: async () => ({ rows: [], rowCount: 0 }) } as unknown as Tx;
  readonly pool: SqlQueryable = { query: async () => { throw new Error('the fakes answer every read'); } };

  store = (db: SqlQueryable): PatternStore => {
    const where = db === this.tx ? 'tx' : 'pool';
    return {
      current: async (roundId) => {
        this.calls.push(`current:${where}`);
        return this.state.revisions.filter((r) => r.roundId === roundId).sort((a, b) => b.revision - a.revision)[0] ?? null;
      },
      findByRequest: async (id) => {
        this.calls.push(`findByRequest:${where}`);
        return this.state.revisions.find((r) => r.clientRequestId === id) ?? null;
      },
      previousSelection: async () => {
        this.calls.push(`previousSelection:${where}`);
        return this.previous;
      },
      insert: async (r: NewPatternRevision) => {
        this.calls.push(`insert:${where}`);
        if (this.insertError !== null) {
          const err = this.insertError;
          this.insertError = null;
          throw err;
        }
        this.state.revisions.push({ ...r, setAt: '2026-11-25T08:10:00.000Z' });
      },
    };
  };

  roundStore = (db: SqlQueryable): RoundStore => {
    const where = db === this.tx ? 'tx' : 'pool';
    return {
      lockById: async (id: string) => (this.calls.push(`lockById:${where}`), this.rounds.get(id) ?? null),
      findById: async (id: string) => (this.calls.push(`findById:${where}`), this.rounds.get(id) ?? null),
    } as unknown as RoundStore;
  };

  async run<T>(fn: (tx: Tx) => Promise<T>): Promise<T> {
    this.runs++;
    const before: State = { revisions: [...this.state.revisions], audits: [...this.state.audits] };
    (this.tx as { audit: unknown }).audit = {
      append: async (input: AuditEntryInput): Promise<AuditRecord> => {
        this.calls.push('audit');
        this.state.audits.push(input);
        return { seq: this.state.audits.length } as AuditRecord;
      },
    };
    try {
      const out = await fn(this.tx);
      assert.ok(this.state.audits.length > before.audits.length, 'UnitOfWork refuses a transaction without an audit record');
      return out;
    } catch (err) {
      this.rollbacks++;
      this.state = before;
      this.state.revisions.push(...this.otherCommits.splice(0));
      throw err;
    }
  }
}

function setup() {
  const f = new Fake();
  const svc = new PatternService({ uow: f, db: f.pool, store: f.store, rounds: f.roundStore });
  return { f, svc };
}

const cmd = (over: Record<string, unknown> = {}) => ({ actorId: ADMIN, roundId: 'r-1', patterns: ['corners', 'row1'], expectedRevision: 0, clientRequestId: REQ, ...over }) as Parameters<PatternService['set']>[0];
const codeIs = (code: string) => (e: unknown) => e instanceof PatternServiceError && e.code === code;

describe('PatternService.list', () => {
  test('the 13 patterns in canonical order, with labels, positions and the numbers each needs', () => {
    const { svc } = setup();
    const l = svc.list();
    assert.deepEqual(l.map((p) => p.id), [...PATTERN_IDS]);
    assert.deepEqual(Object.keys(l[0]!), ['id', 'label', 'positions', 'numbersNeeded']);
    assert.deepEqual(l.find((p) => p.id === 'corners'), { id: 'corners', label: 'Four corners', positions: [0, 4, 20, 24], numbersNeeded: 4 });
    (l[0]!.positions as number[]).length = 0; // a copy: the definitions stay intact
    assert.equal(svc.list()[0]!.positions.length, 5);
  });
});

describe('PatternService.get', () => {
  test('no selection yet: revision 0, no patterns, not locked', async () => {
    const { svc } = setup();
    const r = await svc.get('r-1', { withPrevious: false });
    assert.deepEqual(r, { selection: { roundId: 'r-1', roundNumber: 4, revision: 0, patterns: [], setBy: null, setAt: null, locked: false } });
  });

  test('without withPrevious the previous round is never read and there is no previous key (C-2)', async () => {
    const { f, svc } = setup();
    const r = await svc.get('r-1', { withPrevious: false });
    assert.equal('previous' in r, false);
    assert.equal(f.calls.filter((c) => c.startsWith('previousSelection')).length, 0);
  });

  test('with withPrevious the previous selection comes back (null when there is none)', async () => {
    const { f, svc } = setup();
    assert.deepEqual((await svc.get('r-1', { withPrevious: true })).previous, { roundNumber: 3, patterns: ['row1', 'corners'] });
    f.previous = null;
    assert.equal((await svc.get('r-1', { withPrevious: true })).previous, null);
  });

  test('the current selection, and locked once the round is no longer selling; reads use the pool, never a transaction', async () => {
    const { f, svc } = setup();
    await svc.set(cmd());
    f.rounds.set('r-1', roundOf('drawing'));
    f.calls = [];
    const r = await svc.get('r-1', { withPrevious: false });
    assert.deepEqual(r.selection, { roundId: 'r-1', roundNumber: 4, revision: 1, patterns: ['row1', 'corners'], setBy: ADMIN, setAt: '2026-11-25T08:10:00.000Z', locked: true });
    assert.ok(f.calls.every((c) => c.endsWith(':pool')), f.calls.join());
  });

  test('a malformed round id is refused before any read; an unknown one is round_not_found', async () => {
    const { f, svc } = setup();
    await assert.rejects(svc.get('r 1', { withPrevious: true }), (e: unknown) => e instanceof PatternInputError && e.field === 'roundId');
    assert.deepEqual(f.calls, []);
    await assert.rejects(svc.get('r-9', { withPrevious: true }), codeIs('round_not_found'));
  });
});

describe('PatternService.set: a new revision', () => {
  test('revision 1 in canonical order; the order of the work is lock, repeat lookup, current, insert, audit', async () => {
    const { f, svc } = setup();
    const r = await svc.set(cmd());
    assert.equal(r.replayed, false);
    assert.deepEqual(r.selection, { roundId: 'r-1', roundNumber: 4, revision: 1, patterns: ['row1', 'corners'], setBy: ADMIN, setAt: '2026-11-25T08:10:00.000Z', locked: false });
    assert.deepEqual(f.calls, ['lockById:tx', 'findByRequest:tx', 'current:tx', 'insert:tx', 'audit', 'current:tx']);
    assert.deepEqual(f.state.revisions.map((x) => [x.revision, x.patterns, x.setBy, x.clientRequestId]), [[1, ['row1', 'corners'], ADMIN, REQ]]);
  });

  test('one audit record: round.patterns.set { roundId, revision, patterns } on the round, by the admin, nothing else in it', async () => {
    const { f, svc } = setup();
    await svc.set(cmd());
    assert.equal(PATTERNS_SET_ACTION, 'round.patterns.set');
    assert.deepEqual(f.state.audits, [{ actorId: ADMIN, action: 'round.patterns.set', roundId: 'r-1', payload: { roundId: 'r-1', revision: 1, patterns: ['row1', 'corners'] } }]);
  });

  test('the next save names the current revision and gets the next one', async () => {
    const { f, svc } = setup();
    await svc.set(cmd());
    const r = await svc.set(cmd({ patterns: ['diag1'], expectedRevision: 1, clientRequestId: 'pat-req-0002' }));
    assert.equal(r.selection.revision, 2);
    assert.deepEqual(r.selection.patterns, ['diag1']);
    assert.equal(f.state.audits.length, 2);
  });
});

describe('PatternService.set: refusals', () => {
  test('every input is checked before a transaction starts, with its field and reason', async () => {
    const cases: Array<[Record<string, unknown>, string, string]> = [
      [{ roundId: 'r 1' }, 'roundId', 'invalid'],
      [{ patterns: [] }, 'patterns', 'empty'],
      [{ patterns: 'row1' }, 'patterns', 'not_a_list'],
      [{ patterns: ['row1', 'row1'] }, 'patterns', 'duplicate'],
      [{ patterns: ['row9'] }, 'patterns', 'unknown'],
      [{ patterns: [1] }, 'patterns', 'not_a_string'],
      [{ patterns: [...PATTERN_IDS, 'row1'] }, 'patterns', 'too_many'],
      [{ expectedRevision: -1 }, 'expectedRevision', 'invalid'],
      [{ expectedRevision: 1.5 }, 'expectedRevision', 'invalid'],
      [{ expectedRevision: '0' }, 'expectedRevision', 'invalid'],
      [{ expectedRevision: 1_000_001 }, 'expectedRevision', 'invalid'],
      [{ clientRequestId: 'short' }, 'clientRequestId', 'invalid'],
      [{ clientRequestId: 'has space 123' }, 'clientRequestId', 'invalid'],
      [{ clientRequestId: undefined }, 'clientRequestId', 'invalid'],
    ];
    for (const [over, field, reason] of cases) {
      const { f, svc } = setup();
      await assert.rejects(svc.set(cmd(over)), (e: unknown) => e instanceof PatternInputError && e.code === 'invalid_input' && e.field === field && e.reason === reason, JSON.stringify(over));
      assert.equal(f.runs, 0, JSON.stringify(over));
    }
    const { f, svc } = setup();
    await assert.rejects(svc.set(cmd({ actorId: '' })), codeIs('invalid_actor'));
    assert.equal(f.runs, 0);
  });

  test('an unknown round: round_not_found, nothing written', async () => {
    const { f, svc } = setup();
    await assert.rejects(svc.set(cmd({ roundId: 'r-9' })), codeIs('round_not_found'));
    assert.deepEqual(f.state, { revisions: [], audits: [] });
  });

  test('a round that is not selling: patterns_locked, nothing written', async () => {
    for (const state of ['drawing', 'paused', 'won', 'cancelled'] as const) {
      const { f, svc } = setup();
      f.rounds.set('r-1', roundOf(state));
      await assert.rejects(svc.set(cmd()), codeIs('patterns_locked'), state);
      assert.deepEqual(f.state, { revisions: [], audits: [] }, state);
      assert.ok(!f.calls.includes('insert:tx'), state);
    }
  });

  test('a stale or future expected revision: version_conflict, nothing written', async () => {
    const { f, svc } = setup();
    await svc.set(cmd());
    for (const expectedRevision of [0, 2]) {
      await assert.rejects(svc.set(cmd({ expectedRevision, clientRequestId: `pat-req-x${expectedRevision}xx` })), codeIs('version_conflict'), String(expectedRevision));
    }
    assert.equal(f.state.revisions.length, 1);
    assert.equal(f.state.audits.length, 1);
  });
});

describe('PatternService.set: the request id (P5-B1 ownership)', () => {
  test('the same request again is a replay: the stored revision, nothing written, the transaction rolled back', async () => {
    const { f, svc } = setup();
    const first = await svc.set(cmd());
    const again = await svc.set(cmd({ patterns: ['row1', 'corners'] })); // same set, other order: the same request
    assert.equal(again.replayed, true);
    assert.deepEqual(again.selection, first.selection);
    assert.equal(f.state.revisions.length, 1);
    assert.equal(f.state.audits.length, 1);
    assert.equal(f.rollbacks, 1);
  });

  test('a replay is answered after the round started too, then locked', async () => {
    const { f, svc } = setup();
    await svc.set(cmd());
    f.rounds.set('r-1', roundOf('drawing'));
    const again = await svc.set(cmd());
    assert.equal(again.replayed, true);
    assert.equal(again.selection.locked, true);
    assert.equal(again.selection.revision, 1);
  });

  test('the same request id from another admin, for other patterns, another round or another expected revision: idempotency_conflict', async () => {
    const { f, svc } = setup();
    f.rounds.set('r-2', roundOf('selling', 'r-2', 5));
    await svc.set(cmd());
    for (const over of [{ actorId: 'admin-2' }, { patterns: ['row1'] }, { roundId: 'r-2' }, { expectedRevision: 1 }]) {
      await assert.rejects(svc.set(cmd(over)), (e: unknown) => codeIs('idempotency_conflict')(e) && !String((e as Error).message).includes('admin-1'), JSON.stringify(over));
    }
    assert.equal(f.state.revisions.length, 1);
    assert.equal(f.state.audits.length, 1);
  });

  test('a 23505 on the request id: the request is looked up again on the pool; the same request is a replay', async () => {
    const { f, svc } = setup();
    f.insertError = Object.assign(new Error('duplicate'), { code: '23505', constraint: 'physical_round_patterns_request_uq' });
    f.otherCommits = [{ roundId: 'r-1', revision: 1, patterns: ['row1', 'corners'], setBy: ADMIN, setAt: '2026-11-25T08:09:00.000Z', clientRequestId: REQ }];
    const r = await svc.set(cmd());
    assert.equal(r.replayed, true);
    assert.equal(r.selection.revision, 1);
    assert.ok(f.calls.includes('findByRequest:pool'));
    assert.equal(f.state.audits.length, 0, 'nothing written by this request: the revision came from the other transaction');
  });

  test('a 23505 on the request id from another admin\'s request, or with nothing found: idempotency_conflict', async () => {
    const a = setup();
    a.f.insertError = Object.assign(new Error('duplicate'), { code: '23505', constraint: 'physical_round_patterns_request_uq' });
    a.f.otherCommits = [{ roundId: 'r-1', revision: 1, patterns: ['row1', 'corners'], setBy: 'admin-2', setAt: '2026-11-25T08:09:00.000Z', clientRequestId: REQ }];
    await assert.rejects(a.svc.set(cmd()), codeIs('idempotency_conflict'));
    const b = setup();
    b.f.insertError = Object.assign(new Error('duplicate'), { code: '23505', constraint: 'physical_round_patterns_request_uq' });
    await assert.rejects(b.svc.set(cmd()), codeIs('idempotency_conflict'));
  });

  test('database refusals: the 0009 lock becomes patterns_locked; anything else is passed on unchanged', async () => {
    const a = setup();
    a.f.insertError = Object.assign(new Error('locked'), { code: '23514', constraint: 'physical_round_patterns_locked' });
    await assert.rejects(a.svc.set(cmd()), codeIs('patterns_locked'));
    const b = setup();
    const other = Object.assign(new Error('next'), { code: '23514', constraint: 'physical_round_patterns_next_revision' });
    b.f.insertError = other;
    await assert.rejects(b.svc.set(cmd()), (e: unknown) => e === other);
    const c = setup();
    const unique = Object.assign(new Error('pk'), { code: '23505', constraint: 'physical_round_patterns_pkey' });
    c.f.insertError = unique;
    await assert.rejects(c.svc.set(cmd()), (e: unknown) => e === unique);
    for (const s of [a, b, c]) assert.deepEqual(s.f.state, { revisions: [], audits: [] });
  });
});
