// Stage 4D unit tests: RoundService against an in-memory store and a scripted transaction runner. No PostgreSQL needed.
// The fake keeps committed state and restores it when a command fails, so the tests can show what commits and what rolls back.
// Real SQL, the 0002 commit checks and concurrency are in test/pg.round.test.ts.
import { ENTITLED } from './helpers/entitlement.ts';
import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import {
  CANCEL_REASON_MAX,
  ROUND_AUDIT_ACTION,
  ROUND_PLAYER_LIMIT,
  ROUND_PRICE_SANTIM,
  RECOVERY_REASON,
  ReadOnlyStatementError,
  RoundActorError,
  RoundAlreadyLiveError,
  RoundCommissionError,
  RoundInputError,
  RoundNoActiveDeckError,
  RoundNotFoundError,
  RoundPatternsNotSetError,
  RoundPermissionError,
  RoundService,
  RoundTransitionError,
  validateCancelReason,
  validateOperatorBp,
  type ActiveSalesCounter,
  type ApprovedCommissionSource,
  type TxRunner,
} from '../src/services/roundService.ts';
import { LIVE_STATES, RoundWriteError, type NewRound, type NewTransition, type RoundChange, type RoundStore, type RoundTransitionView, type RoundView } from '../src/db/roundRepository.ts';
import type { ActiveDeckLock } from '../src/db/deckRepository.ts';
import type { PatternSelectionCheck } from '../src/db/patternRepository.ts';
import { ROUND_COMMANDS } from '../src/domain/roundStateMachine.ts';
import { createBallOrder, isCompleteBallOrder, verifyReveal } from '../src/domain/draw.ts';
import type { AuditEntryInput, AuditRecord } from '../src/lib/audit.ts';
import type { SqlQueryable } from '../src/db/pgTypes.ts';
import type { Tx } from '../src/db/unitOfWork.ts';

type Secret = { order: readonly number[]; salt: string; commitment: string };

interface State {
  rounds: Map<string, RoundView>;
  secrets: Map<string, Secret>;
  transitions: RoundTransitionView[];
  audits: AuditEntryInput[];
  nextNumber: number;
}

const clone = (s: State): State => ({
  rounds: new Map(s.rounds),
  secrets: new Map(s.secrets),
  transitions: [...s.transitions],
  audits: [...s.audits],
  nextNumber: s.nextNumber,
});

class FakeDb implements TxRunner {
  state: State = { rounds: new Map(), secrets: new Map(), transitions: [], audits: [], nextNumber: 1 };
  calls: string[] = [];
  runs = 0;
  rollbacks = 0;
  failOn: string | null = null; // name of a store method or 'audit' that throws
  lastTx: Tx | null = null;
  txQueries: string[] = []; // statements that reached the transaction connection through tx.query

  // W1: what a committed detecting draw leaves behind (DrawService, W1c; RoundService has no detection on purpose): the drawing round
  // is win_pending one version later, with its detect_win transition by the draw's actor and the matching win.detected audit record.
  // Committed state, written outside run() like any earlier transaction; the draw row itself is not part of this fake.
  detectWin(roundId = 'round-1', actorId = 'op-2'): void {
    const r = this.state.rounds.get(roundId);
    assert.ok(r && r.state === 'drawing', 'a win is detected only on a drawing round');
    const version = r.version + 1;
    this.state.rounds.set(roundId, { ...r, state: 'win_pending', version });
    this.state.transitions.push({ id: this.state.transitions.length + 1, roundId, fromState: 'drawing', toState: 'win_pending', command: 'detect_win', actorId, reason: null, at: '2026-11-15T10:20:00.000Z' });
    this.state.audits.push({
      actorId, action: ROUND_AUDIT_ACTION.detect_win, roundId,
      payload: { command: 'detect_win', from: 'drawing', to: 'win_pending', version, drawId: 'draw-12', seq: 12, ball: 44, cartelas: [7] },
    });
  }

  store = (): RoundStore => {
    const s = () => this.state;
    const step = (name: string) => {
      this.calls.push(name);
      if (this.failOn === name) throw new Error(`injected ${name} failure`);
    };
    return {
      insertRound: async (r: NewRound) => {
        step('insertRound');
        if ([...s().rounds.values()].some((x) => LIVE_STATES.includes(x.state))) return false;
        s().rounds.set(r.id, {
          id: r.id, roundNumber: s().nextNumber++, state: 'selling', drawMode: r.drawMode, priceSantim: r.priceSantim, winnersBp: r.winnersBp,
          operatorBp: r.operatorBp, playerLimit: r.playerLimit, orderCommitment: null, createdAt: '2026-11-15T10:00:00.000Z', createdBy: r.createdBy,
          startedAt: null, endedAt: null, cancelReason: null, version: 1, deckId: r.deckId,
        });
        return true;
      },
      findLive: async () => [...s().rounds.values()].find((x) => LIVE_STATES.includes(x.state)) ?? null,
      findById: async (id: string) => s().rounds.get(id) ?? null,
      lockById: async (id: string) => {
        step('lockById');
        return s().rounds.get(id) ?? null;
      },
      list: async () => [...s().rounds.values()].reverse(),
      applyChange: async (c: RoundChange) => {
        step('applyChange');
        const r = s().rounds.get(c.id);
        assert.ok(r && r.state === c.fromState && r.version === c.fromVersion, 'stale change');
        if (c.ballOrder) s().secrets.set(c.id, c.ballOrder);
        s().rounds.set(c.id, {
          ...r,
          state: c.toState,
          version: r.version + 1,
          startedAt: c.setStarted ? '2026-11-15T10:05:00.000Z' : r.startedAt,
          endedAt: c.setEnded ? '2026-11-15T10:30:00.000Z' : r.endedAt,
          orderCommitment: c.ballOrder?.commitment ?? r.orderCommitment,
          cancelReason: c.cancelReason ?? r.cancelReason,
        });
      },
      insertTransition: async (t: NewTransition) => {
        step('insertTransition');
        s().transitions.push({ id: s().transitions.length + 1, ...t, at: '2026-11-15T10:00:00.000Z' });
      },
      listTransitions: async (roundId: string) => s().transitions.filter((t) => t.roundId === roundId),
    };
  };

  async run<T>(fn: (tx: Tx) => Promise<T>): Promise<T> {
    this.runs++;
    const before = clone(this.state);
    const tx: Tx = {
      query: async (text: string) => {
        this.txQueries.push(text);
        return { rows: [], rowCount: 0 };
      },
      audit: {
        append: async (input: AuditEntryInput): Promise<AuditRecord> => {
          this.calls.push('audit');
          if (this.failOn === 'audit') throw new Error('injected audit failure');
          this.state.audits.push(input);
          return { seq: this.state.audits.length } as AuditRecord;
        },
        verify: async () => ({ ok: true, count: 0, head: null }),
      },
    };
    this.lastTx = tx;
    try {
      const out = await fn(tx);
      assert.ok(this.state.audits.length > before.audits.length, 'UnitOfWork refuses a transaction without an audit record');
      return out;
    } catch (err) {
      this.rollbacks++;
      this.state = before;
      throw err;
    }
  }
}

const noReads: SqlQueryable = { query: async () => { throw new Error('the store fake answers every read'); } };

// The approved commission the fake setting returns. Deliberately not 2000, so nothing can pass by matching an old default.
const OP = 1500;
const DECK = 7; // the active deck the fake deck lock returns (P5-B1)
const ADMIN = 'main_admin' as const;

interface SetupOptions {
  rng?: (n: number) => number;
  failSales?: boolean;
  salesSql?: string; // a statement the sales counter sends through the view it is given
  approved?: unknown; // what the approved-commission setting returns (default OP)
  deckId?: number | null; // the active deck the fake deck lock returns (default DECK); null = no active deck
  failCommission?: boolean;
  commissionSql?: string;
  patterns?: boolean; // P5-C: whether the round has a winning pattern selection (default true)
}

function setup(sold = 3, extra: SetupOptions = {}) {
  const db = new FakeDb();
  const salesCalls: Array<{ db: SqlQueryable; roundId: string }> = [];
  const commissionCalls: SqlQueryable[] = [];
  const sales: ActiveSalesCounter = {
    async countActiveSales(q, roundId) {
      salesCalls.push({ db: q, roundId });
      if (extra.failSales) throw new Error('sales count failed');
      if (extra.salesSql) await q.query(extra.salesSql);
      return sold;
    },
  };
  const commission: ApprovedCommissionSource = {
    async approvedOperatorBp(q) {
      commissionCalls.push(q);
      if (extra.failCommission) throw new Error('setting read failed');
      if (extra.commissionSql) await q.query(extra.commissionSql);
      return ('approved' in extra ? extra.approved : OP) as number | null;
    },
  };
  const deckCalls: Array<{ db: SqlQueryable; mode: string }> = [];
  const decks: ActiveDeckLock = {
    async lockActive(q, mode) {
      deckCalls.push({ db: q, mode });
      return 'deckId' in extra ? (extra.deckId ?? null) : DECK;
    },
    activeDeckId: async () => ('deckId' in extra ? (extra.deckId ?? null) : DECK),
  };
  const patternCalls: Array<{ db: SqlQueryable; roundId: string; after: string[] }> = [];
  const patterns: PatternSelectionCheck = {
    async hasSelection(q, roundId) {
      patternCalls.push({ db: q, roundId, after: [...db.calls] });
      return extra.patterns ?? true;
    },
  };
  let n = 0;
  const svc = new RoundService({ entitlement: ENTITLED, uow: db, db: noReads, sales, commission, decks, patterns, store: db.store, newId: () => `round-${++n}`, ...(extra.rng ? { rng: extra.rng } : {}) });
  return { db, svc, salesCalls, commissionCalls, deckCalls, patternCalls };
}

const ids = (actorId = 'op-1') => ({ roundId: 'round-1', actorId });

describe('RoundService.create: the active deck (P5-B1)', () => {
  test('the deck is read under its share lock, through the read-only view of the transaction, before the commission', async () => {
    const { db, svc, deckCalls, commissionCalls } = setup();
    const r = await svc.create({ actorId: 'op-1', drawMode: 'auto' });
    assert.equal(r.deckId, DECK);
    assert.equal(deckCalls.length, 1);
    assert.equal(deckCalls[0]!.mode, 'share');
    assert.notEqual(deckCalls[0]!.db, db.lastTx, 'the deck lock gets the read-only view, not the transaction itself');
    await assert.rejects(deckCalls[0]!.db.query('UPDATE physical_active_deck SET deck_id = 1'), ReadOnlyStatementError);
    assert.equal(commissionCalls.length, 1);
  });

  test('no active deck: no_active_deck, nothing written, rolled back', async () => {
    const { db, svc } = setup(3, { deckId: null });
    await assert.rejects(svc.create({ actorId: 'op-1', drawMode: 'auto' }), (e: unknown) => e instanceof RoundNoActiveDeckError && e.code === 'no_active_deck');
    assert.equal(db.state.rounds.size, 0);
    assert.equal(db.state.audits.length, 0);
    assert.equal(db.rollbacks, 1);
  });

  test('refusal order: commission first, then a live round, then no active deck', async () => {
    const a = setup(3, { deckId: null, approved: null });
    await assert.rejects(a.svc.create({ actorId: 'op-1', drawMode: 'auto' }), (e: unknown) => e instanceof RoundCommissionError);
    const b = setup();
    await b.svc.create({ actorId: 'op-1', drawMode: 'auto' });
    const live = new RoundService({ entitlement: ENTITLED, uow: b.db, db: noReads, sales: { countActiveSales: async () => 0 }, commission: { approvedOperatorBp: async () => OP }, decks: { lockActive: async () => null, activeDeckId: async () => null }, store: b.db.store, newId: () => 'round-x' });
    await assert.rejects(live.create({ actorId: 'op-1', drawMode: 'auto' }), (e: unknown) => e instanceof RoundAlreadyLiveError);
  });

  test('the database refusal physical_rounds_deck_active becomes no_active_deck', async () => {
    const { db } = setup();
    const refusing = () => ({ ...db.store(), insertRound: async () => { throw new RoundWriteError('23514', 'physical_rounds_deck_active', 'physical_rounds', 'refused'); } });
    const svc = new RoundService({ entitlement: ENTITLED, uow: db, db: noReads, sales: { countActiveSales: async () => 0 }, commission: { approvedOperatorBp: async () => OP }, decks: { lockActive: async () => DECK, activeDeckId: async () => DECK }, store: refusing, newId: () => 'round-y' });
    await assert.rejects(svc.create({ actorId: 'op-1', drawMode: 'auto' }), (e: unknown) => e instanceof RoundNoActiveDeckError);
    assert.equal(db.state.audits.length, 0);
  });
});

describe('RoundService.create', () => {
  test('snapshot: price 1000 santim, player limit 20, the approved commission and winners = 100 % minus it; one transition and one audit record', async () => {
    const { db, svc } = setup();
    const r = await svc.create({ actorId: 'op-1', drawMode: 'auto' });
    assert.deepEqual(
      [r.id, r.state, r.version, r.priceSantim, r.playerLimit, r.winnersBp, r.operatorBp, r.orderCommitment, r.createdBy, r.deckId],
      ['round-1', 'selling', 1, ROUND_PRICE_SANTIM, ROUND_PLAYER_LIMIT, 8500, 1500, null, 'op-1', DECK],
    );
    assert.equal(ROUND_PLAYER_LIMIT, 20);
    assert.deepEqual(db.calls, ['insertRound', 'insertTransition', 'audit']);
    assert.deepEqual(db.state.transitions.map((t) => [t.fromState, t.toState, t.command, t.actorId]), [[null, 'selling', 'create', 'op-1']]);
    assert.deepEqual(db.state.audits, [{
      actorId: 'op-1', action: 'round.created', roundId: 'round-1',
      payload: { drawMode: 'auto', priceSantim: 1000, winnersBp: 8500, operatorBp: 1500, playerLimit: 20 },
    }]);
  });

  test('invalid actor or draw mode is refused before any transaction', async () => {
    for (const cmd of [
      { actorId: 'bad actor', drawMode: 'auto' },
      { actorId: 'op-1', drawMode: 'random' },
    ]) {
      const { db, svc, commissionCalls } = setup();
      await assert.rejects(svc.create(cmd as never), (err: unknown) => err instanceof RoundActorError || err instanceof RoundInputError, JSON.stringify(cmd));
      assert.equal(db.runs, 0, JSON.stringify(cmd));
      assert.equal(commissionCalls.length, 0);
    }
  });

  test('a commission in the request is not an input: it is ignored, the approved value is used', async () => {
    const { svc } = setup(3, { approved: 2500 });
    const r = await svc.create({ actorId: 'op-1', drawMode: 'auto', operatorBp: 0, winnersBp: 10000 } as never);
    assert.deepEqual([r.operatorBp, r.winnersBp], [2500, 7500]);
  });

  test('a second live round is refused with the live id and nothing is written', async () => {
    const { db, svc } = setup();
    await svc.create({ actorId: 'op-1', drawMode: 'auto' });
    await assert.rejects(svc.create({ actorId: 'op-2', drawMode: 'auto' }), (err: unknown) => err instanceof RoundAlreadyLiveError && err.liveRoundId === 'round-1' && err.code === 'round_already_live');
    assert.equal(db.state.rounds.size, 1);
    assert.equal(db.state.transitions.length, 1);
    assert.equal(db.state.audits.length, 1);
  });
});

describe('RoundService.create: approved operator commission (server side, no default, no caller input)', () => {
  const refused = async (approved: unknown, reason: string) => {
    const { db, svc, commissionCalls } = setup(3, { approved });
    await assert.rejects(svc.create({ actorId: 'op-1', drawMode: 'auto' }), (err: unknown) => {
      assert.ok(err instanceof RoundCommissionError, String(err));
      assert.deepEqual([err.code, err.reason], ['commission_not_approved', reason], String(approved));
      return true;
    });
    assert.equal(commissionCalls.length, 1, 'the setting was read');
    assert.equal(db.rollbacks, 1, `rolled back for ${String(approved)}`);
    assert.deepEqual(db.calls, [], `nothing written for ${String(approved)}`);
    assert.deepEqual([db.state.rounds.size, db.state.transitions.length, db.state.audits.length], [0, 0, 0]);
  };

  test('no approved value: creation is refused, nothing is written; there is no default', async () => {
    await refused(null, 'missing');
    await refused(undefined, 'missing');
  });

  test('invalid approved values are refused: out of range, fractions, text, NaN, infinities, objects', async () => {
    for (const v of [-1, 5001, 10000]) await refused(v, 'out_of_range');
    for (const v of [1.5, -0.5, '2000', '', NaN, Infinity, -Infinity, true, {}, [2000]]) await refused(v, 'invalid');
  });

  test('zero: 0 bp is accepted, the winners get 100 %', async () => {
    const { svc } = setup(3, { approved: 0 });
    const r = await svc.create({ actorId: 'op-1', drawMode: 'auto' });
    assert.deepEqual([r.operatorBp, r.winnersBp], [0, 10000]);
  });

  test('maximum: 5000 bp (50 %) is accepted, the winners get 50 %; both shares are in the audit record', async () => {
    const { db, svc } = setup(3, { approved: 5000 });
    const r = await svc.create({ actorId: 'op-1', drawMode: 'auto' });
    assert.deepEqual([r.operatorBp, r.winnersBp], [5000, 5000]);
    assert.deepEqual(db.state.audits[0]?.payload, { drawMode: 'auto', priceSantim: 1000, winnersBp: 5000, operatorBp: 5000, playerLimit: 20 });
  });

  test('every whole approved value from 0 to 5000 is stored with winners = 10000 minus it', async () => {
    for (const approved of [0, 1, 1500, 2000, 3333, 4999, 5000]) {
      const { svc } = setup(3, { approved });
      const r = await svc.create({ actorId: 'op-1', drawMode: 'manual-keyed' });
      assert.deepEqual([r.operatorBp, r.winnersBp, r.operatorBp + r.winnersBp], [approved, 10000 - approved, 10000]);
    }
  });

  test('the setting is read inside the create transaction through a read-only view (SELECT only, no audit)', async () => {
    const ok = setup(3, { commissionSql: 'SELECT operator_bp FROM physical_settings FOR SHARE' });
    await ok.svc.create({ actorId: 'op-1', drawMode: 'auto' });
    assert.equal(ok.commissionCalls.length, 1);
    assert.notEqual(ok.commissionCalls[0], ok.db.lastTx);
    assert.equal('audit' in (ok.commissionCalls[0] ?? {}), false);
    assert.deepEqual(ok.db.txQueries, ['SELECT operator_bp FROM physical_settings FOR SHARE']);

    const bad = setup(3, { commissionSql: 'UPDATE physical_settings SET operator_bp = 0' });
    await assert.rejects(bad.svc.create({ actorId: 'op-1', drawMode: 'auto' }), ReadOnlyStatementError);
    assert.deepEqual([bad.db.txQueries.length, bad.db.state.rounds.size, bad.db.rollbacks], [0, 0, 1]);
  });

  test('a failing setting read rolls back and writes nothing', async () => {
    const { db, svc } = setup(3, { failCommission: true });
    await assert.rejects(svc.create({ actorId: 'op-1', drawMode: 'auto' }), /setting read failed/);
    assert.deepEqual([db.rollbacks, db.calls.length, db.state.rounds.size], [1, 0, 0]);
  });

  test('validateOperatorBp returns a result, never a default', () => {
    assert.deepEqual(validateOperatorBp(0), { ok: true, value: 0 });
    assert.ok(Object.is((validateOperatorBp(-0) as { value: number }).value, 0), '-0 becomes 0');
    assert.deepEqual(validateOperatorBp(5000), { ok: true, value: 5000 });
    assert.deepEqual(validateOperatorBp(undefined), { ok: false, reason: 'missing' });
    assert.deepEqual(validateOperatorBp(null), { ok: false, reason: 'missing' });
    assert.deepEqual(validateOperatorBp(5001), { ok: false, reason: 'out_of_range' });
    assert.deepEqual(validateOperatorBp('2000'), { ok: false, reason: 'invalid' });
  });
});

describe('RoundService.start: ball order, salt, commitment', () => {
  test('a server drawn round gets a complete secret order and a salt; the view and the audit carry only the commitment', async () => {
    for (const drawMode of ['auto', 'manual-server'] as const) {
      const { db, svc, salesCalls } = setup();
      await svc.create({ actorId: 'op-1', drawMode });
      const r = await svc.start(ids());
      const secret = db.state.secrets.get('round-1');
      assert.ok(secret);
      assert.ok(isCompleteBallOrder(secret.order), 'every ball 1 to 75 exactly once');
      assert.match(secret.salt, /^[0-9a-f]{64}$/);
      assert.ok(verifyReveal(secret.commitment, secret.order, secret.salt));
      assert.equal(r.orderCommitment, secret.commitment);
      assert.deepEqual([r.state, r.version, r.startedAt !== null, r.endedAt], ['drawing', 2, true, null]);
      const shown = JSON.stringify([r, db.state.audits, db.state.transitions]);
      assert.ok(!shown.includes(secret.salt), 'the salt is never shown');
      assert.ok(!shown.includes(secret.order.join(',')), 'the order is never shown');
      assert.deepEqual(db.state.audits.at(-1), {
        actorId: 'op-1', action: 'round.started', roundId: 'round-1',
        payload: { command: 'start', from: 'selling', to: 'drawing', version: 2, orderCommitment: secret.commitment },
      });
      assert.equal(salesCalls.length, 1);
      assert.equal(salesCalls[0]?.roundId, 'round-1');
      assert.notEqual(salesCalls[0]?.db, db.lastTx, 'the counter gets a read-only view, not the transaction itself');
      assert.equal('audit' in (salesCalls[0]?.db ?? {}), false, 'the view has no audit access');
    }
  });

  test('the sales counter reads through the start transaction, SELECT only; any other statement is refused and rolls back', async () => {
    const ok = setup(2, { salesSql: 'SELECT count(*) FROM physical_sales WHERE round_id = $1 FOR SHARE' });
    await ok.svc.create({ actorId: 'op-1', drawMode: 'auto' });
    await ok.svc.start(ids());
    assert.deepEqual(ok.db.txQueries, ['SELECT count(*) FROM physical_sales WHERE round_id = $1 FOR SHARE'], 'a SELECT reaches the transaction connection');

    for (const sql of ['UPDATE physical_rounds SET state = $1', 'INSERT INTO physical_audit VALUES (1)', 'DELETE FROM physical_sales', 'WITH x AS (DELETE FROM physical_sales RETURNING 1) SELECT 1', '  select_ish()']) {
      const { db, svc } = setup(2, { salesSql: sql });
      await svc.create({ actorId: 'op-1', drawMode: 'auto' });
      await assert.rejects(svc.start(ids()), ReadOnlyStatementError, sql);
      assert.deepEqual(db.txQueries, [], `${sql} never reached the transaction`);
      assert.equal(db.state.rounds.get('round-1')?.state, 'selling', sql);
      assert.equal(db.state.audits.length, 1, sql);
    }
  });

  test('the order comes from the domain shuffle: the same random source gives createBallOrder()', async () => {
    const rng = (max: number) => (max * 7 + 3) % max;
    const { db, svc } = setup(1, { rng });
    await svc.create({ actorId: 'op-1', drawMode: 'auto' });
    await svc.start(ids());
    assert.deepEqual(db.state.secrets.get('round-1')?.order, createBallOrder(rng));
  });

  test('two rounds get different orders and different salts', async () => {
    const { db, svc } = setup();
    await svc.create({ actorId: 'op-1', drawMode: 'auto' });
    await svc.start(ids());
    await svc.cancel({ role: ADMIN, ...ids(), reason: 'test' });
    await svc.create({ actorId: 'op-1', drawMode: 'auto' });
    await svc.start({ roundId: 'round-2', actorId: 'op-1' });
    const [a, b] = [db.state.secrets.get('round-1'), db.state.secrets.get('round-2')];
    assert.notEqual(a?.salt, b?.salt);
    assert.notDeepEqual(a?.order, b?.order);
  });

  test('a manual-keyed round has no server order and no commitment', async () => {
    const { db, svc } = setup();
    await svc.create({ actorId: 'op-1', drawMode: 'manual-keyed' });
    const r = await svc.start(ids());
    assert.equal(r.orderCommitment, null);
    assert.equal(db.state.secrets.size, 0);
    assert.equal('orderCommitment' in (db.state.audits.at(-1)?.payload ?? {}), false);
  });

  test('no sale: start is refused with no_sales and nothing changes', async () => {
    const { db, svc } = setup(0);
    await svc.create({ actorId: 'op-1', drawMode: 'auto' });
    await assert.rejects(svc.start(ids()), (err: unknown) => err instanceof RoundTransitionError && err.reason === 'no_sales' && err.from === 'selling');
    assert.equal(db.state.rounds.get('round-1')?.state, 'selling');
    assert.equal(db.state.secrets.size, 0);
    assert.equal(db.state.audits.length, 1);
  });
});

describe('RoundService.start: the winning patterns (P5-C)', () => {
  test('no selection: patterns_not_set, nothing written, rolled back', async () => {
    const { db, svc } = setup(3, { patterns: false });
    await svc.create({ actorId: 'op-1', drawMode: 'auto' });
    await assert.rejects(svc.start(ids()), (e: unknown) => e instanceof RoundPatternsNotSetError && e.code === 'patterns_not_set');
    assert.equal(db.state.rounds.get('round-1')?.state, 'selling');
    assert.equal(db.state.secrets.size, 0);
    assert.equal(db.state.transitions.length, 1, 'only the create');
    assert.equal(db.state.audits.length, 1, 'only the create');
    assert.ok(!db.calls.includes('applyChange'));
  });

  test('asked once, on the locked row, through the read-only view of the transaction, before any change', async () => {
    const { db, svc, patternCalls } = setup();
    await svc.create({ actorId: 'op-1', drawMode: 'auto' });
    db.calls = [];
    await svc.start(ids());
    assert.equal(patternCalls.length, 1);
    assert.equal(patternCalls[0]!.roundId, 'round-1');
    assert.deepEqual(patternCalls[0]!.after, ['lockById']);
    assert.notEqual(patternCalls[0]!.db, db.lastTx);
    await assert.rejects(patternCalls[0]!.db.query('INSERT INTO physical_round_patterns VALUES (1)'), ReadOnlyStatementError);
  });

  test('only the start asks: pause, resume and cancel do not', async () => {
    const { svc, patternCalls } = setup();
    await svc.create({ actorId: 'op-1', drawMode: 'auto' });
    await svc.start(ids());
    await svc.pause(ids());
    await svc.resume(ids());
    await svc.cancel({ ...ids('admin-1'), role: ADMIN, reason: 'power cut' });
    assert.equal(patternCalls.length, 1);
  });

  test('refusal order: a wrong state and no_sales come first, then patterns_not_set', async () => {
    const a = setup(0, { patterns: false });
    await a.svc.create({ actorId: 'op-1', drawMode: 'auto' });
    await assert.rejects(a.svc.start(ids()), (e: unknown) => e instanceof RoundTransitionError && e.reason === 'no_sales');
    assert.equal(a.patternCalls.length, 0);
    const b = setup(3, { patterns: false });
    await assert.rejects(b.svc.start(ids()), (e: unknown) => e instanceof RoundNotFoundError);
    assert.equal(b.patternCalls.length, 0);
  });

  test('the database refusal physical_rounds_patterns_required becomes patterns_not_set', async () => {
    const { db } = setup();
    const refusing = () => ({ ...db.store(), applyChange: async () => { throw new RoundWriteError('23514', 'physical_rounds_patterns_required', 'physical_rounds', 'refused'); } });
    let n = 0;
    const svc = new RoundService({ entitlement: ENTITLED, uow: db, db: noReads, sales: { countActiveSales: async () => 3 }, commission: { approvedOperatorBp: async () => OP }, decks: { lockActive: async () => DECK, activeDeckId: async () => DECK }, patterns: { hasSelection: async () => true }, store: refusing, newId: () => `round-${++n}` });
    await svc.create({ actorId: 'op-1', drawMode: 'auto' });
    await assert.rejects(svc.start(ids()), (e: unknown) => e instanceof RoundPatternsNotSetError);
    assert.equal(db.state.audits.length, 1, 'only the create');
  });

  test('the service never sends a draw interval: the database copies it at the start', async () => {
    const { db } = setup();
    const changes: RoundChange[] = [];
    const watching = () => { const s = db.store(); return { ...s, applyChange: async (c: RoundChange) => (changes.push(c), s.applyChange(c)) }; };
    let n = 0;
    const svc = new RoundService({ entitlement: ENTITLED, uow: db, db: noReads, sales: { countActiveSales: async () => 3 }, commission: { approvedOperatorBp: async () => OP }, decks: { lockActive: async () => DECK, activeDeckId: async () => DECK }, patterns: { hasSelection: async () => true }, store: watching, newId: () => `round-${++n}` });
    await svc.create({ actorId: 'op-1', drawMode: 'auto' });
    await svc.start(ids());
    assert.equal(changes.length, 1);
    assert.deepEqual(Object.keys(changes[0]!).filter((k) => /interval/i.test(k)), []);
  });
});

describe('RoundService transitions', () => {
  test('order of a move: lock the row, change it, write the transition, then the audit record', async () => {
    const { db, svc } = setup();
    await svc.create({ actorId: 'op-1', drawMode: 'auto' });
    db.calls = [];
    await svc.start(ids());
    assert.deepEqual(db.calls, ['lockById', 'applyChange', 'insertTransition', 'audit']);
  });

  test('pause and resume as often as needed; each move is one transition and one audit record with the right action', async () => {
    const { db, svc } = setup();
    await svc.create({ actorId: 'op-1', drawMode: 'manual-server' });
    await svc.start(ids());
    for (let i = 0; i < 2; i++) {
      assert.equal((await svc.pause(ids('op-2'))).state, 'paused');
      assert.equal((await svc.resume(ids())).state, 'drawing');
    }
    const r = await svc.get('round-1');
    assert.equal(r?.version, 6);
    assert.deepEqual(db.state.transitions.map((t) => t.command), ['create', 'start', 'pause', 'resume', 'pause', 'resume']);
    assert.deepEqual(db.state.audits.map((a) => a.action), ['round.created', 'round.started', 'round.paused', 'round.resumed', 'round.paused', 'round.resumed']);
    assert.equal(db.state.transitions[2]?.actorId, 'op-2', 'the responsible operator is recorded');
    assert.equal(db.state.audits[2]?.actorId, 'op-2');
  });

  test('completion: declareWin ends a win_pending round (won, ended), settle makes it final', async () => {
    const { db, svc } = setup();
    await svc.create({ actorId: 'op-1', drawMode: 'auto' });
    await svc.start(ids());
    db.detectWin();
    const won = await svc.declareWin(ids('system'));
    assert.deepEqual([won.state, won.endedAt !== null], ['won', true]);
    const settled = await svc.settle(ids('system'));
    assert.equal(settled.state, 'settled');
    assert.equal(settled.endedAt, won.endedAt, 'the end time does not move');
    assert.deepEqual(db.state.audits.slice(-3).map((a) => a.action), ['win.determined', 'settlement.computed', 'round.closed']);
  });

  test('W1: declareWin on a drawing round is refused (no detection yet): the round stays drawing, nothing is written', async () => {
    const { db, svc } = setup();
    await svc.create({ actorId: 'op-1', drawMode: 'auto' });
    const started = await svc.start(ids());
    const transitions = db.state.transitions.length;
    const audits = db.state.audits.length;
    const rollbacks = db.rollbacks;
    db.calls = [];
    await assert.rejects(svc.declareWin(ids('system')), (err: unknown) => err instanceof RoundTransitionError && err.reason === 'invalid_transition' && err.from === 'drawing' && err.command === 'declare_win');
    assert.deepEqual(db.calls, ['lockById'], 'refused on the locked row: no change, no transition, no audit');
    assert.equal(db.rollbacks, rollbacks + 1);
    assert.equal(db.state.rounds.get('round-1')?.state, 'drawing');
    assert.equal(db.state.rounds.get('round-1')?.version, started.version);
    assert.equal(db.state.transitions.length, transitions);
    assert.equal(db.state.audits.length, audits);
  });

  test('moves the state machine refuses: invalid_transition and final_state, nothing written', async () => {
    const { db, svc } = setup();
    await svc.create({ actorId: 'op-1', drawMode: 'auto' });
    const refused = async (p: Promise<unknown>, reason: string) =>
      assert.rejects(p, (err: unknown) => err instanceof RoundTransitionError && err.reason === reason && err.code === 'transition_refused');
    await refused(svc.pause(ids()), 'invalid_transition'); // selling
    await refused(svc.resume(ids()), 'invalid_transition');
    await refused(svc.declareWin(ids()), 'invalid_transition');
    await refused(svc.settle(ids()), 'invalid_transition');
    await svc.start(ids());
    await refused(svc.start(ids()), 'invalid_transition'); // drawing
    await refused(svc.resume(ids()), 'invalid_transition');
    await refused(svc.settle(ids()), 'invalid_transition');
    await svc.cancel({ role: ADMIN, ...ids(), reason: 'stop' });
    for (const p of [svc.start(ids()), svc.pause(ids()), svc.resume(ids()), svc.declareWin(ids()), svc.settle(ids())]) {
      await refused(p, 'final_state');
    }
    // A cancel of a final round is already refused by the permission check on the locked row.
    await assert.rejects(svc.cancel({ role: ADMIN, ...ids(), reason: 'again' }), (err: unknown) => err instanceof RoundPermissionError && err.reason === 'not_authorized' && err.state === 'cancelled');
    assert.equal(db.state.transitions.length, 3);
    assert.equal(db.state.audits.length, 3);
  });

  test('an unknown round is not found and rolls back; a malformed id or actor is refused before any transaction', async () => {
    const { db, svc } = setup();
    await assert.rejects(svc.pause({ roundId: 'nope', actorId: 'op-1' }), RoundNotFoundError);
    assert.equal(db.rollbacks, 1);
    const runs = db.runs;
    await assert.rejects(svc.pause({ roundId: 'bad id!', actorId: 'op-1' }), (err: unknown) => err instanceof RoundInputError && err.field === 'roundId');
    await assert.rejects(svc.pause({ roundId: 'x'.repeat(65), actorId: 'op-1' }), RoundInputError);
    await assert.rejects(svc.pause({ roundId: 'round-1', actorId: '' }), RoundActorError);
    assert.equal(db.runs, runs);
  });
});

describe('RoundService.cancel', () => {
  test('from selling, drawing and paused: trimmed reason in the round, its transition and the audit record; ended_at set', async () => {
    for (const before of ['selling', 'drawing', 'paused'] as const) {
      const { db, svc } = setup();
      await svc.create({ actorId: 'op-1', drawMode: 'auto' });
      if (before !== 'selling') await svc.start(ids());
      if (before === 'paused') await svc.pause(ids());
      const r = await svc.cancel({ role: ADMIN, ...ids('admin-1'), reason: '  power cut  ' });
      assert.deepEqual([r.state, r.cancelReason, r.endedAt !== null], ['cancelled', 'power cut', true], before);
      assert.deepEqual([db.state.transitions.at(-1)?.reason, db.state.transitions.at(-1)?.actorId], ['power cut', 'admin-1']);
      assert.equal(db.state.audits.at(-1)?.payload?.['reason'], 'power cut');
      assert.equal(db.state.audits.at(-1)?.action, 'round.cancelled');
    }
  });

  test('reason limits: 500 characters accepted (counted as characters, not UTF-16 units), 501 refused', async () => {
    assert.deepEqual(validateCancelReason('x'.repeat(CANCEL_REASON_MAX)), { ok: true, reason: 'x'.repeat(500) });
    assert.deepEqual(validateCancelReason('😀'.repeat(500)), { ok: true, reason: '😀'.repeat(500) }); // 1000 UTF-16 units
    assert.deepEqual(validateCancelReason('x'.repeat(501)), { ok: false, code: 'too_long' });
    assert.deepEqual(validateCancelReason('😀'.repeat(501)), { ok: false, code: 'too_long' });
    assert.deepEqual(validateCancelReason(`  ${'x'.repeat(500)}  `), { ok: true, reason: 'x'.repeat(500) }, 'spaces around do not count');
  });

  test('empty, blank, missing, oversized and NUL reasons are refused before any transaction', async () => {
    const { db, svc } = setup();
    await svc.create({ actorId: 'op-1', drawMode: 'auto' });
    const runs = db.runs;
    for (const [reason, code] of [['', 'empty'], ['   \n\t', 'empty'], [undefined, 'empty'], [42, 'empty'], ['x'.repeat(501), 'too_long'], ['a\u0000b', 'invalid']] as const) {
      await assert.rejects(svc.cancel({ role: ADMIN, ...ids(), reason: reason as never }), (err: unknown) => err instanceof RoundInputError && err.field === 'reason' && err.reason === code, String(reason));
    }
    assert.equal(db.runs, runs);
    assert.equal(db.state.rounds.get('round-1')?.state, 'selling');
  });
});

describe('RoundService.cancel: permission decided again on the locked row', () => {
  const at = async (state: 'selling' | 'drawing' | 'paused' | 'win_pending' | 'won' | 'settled' | 'cancelled') => {
    const s = setup();
    await s.svc.create({ actorId: 'op-1', drawMode: 'auto' });
    if (state === 'cancelled') await s.svc.cancel({ role: ADMIN, ...ids('admin-1'), reason: 'first' });
    if (state !== 'selling' && state !== 'cancelled') await s.svc.start(ids());
    if (state === 'paused') await s.svc.pause(ids());
    if (state === 'win_pending' || state === 'won' || state === 'settled') s.db.detectWin();
    if (state === 'won' || state === 'settled') await s.svc.declareWin(ids('system'));
    if (state === 'settled') await s.svc.settle(ids('system'));
    s.db.calls = [];
    return s;
  };
  const denied = (reason: string, state: string | null) => (err: unknown) =>
    err instanceof RoundPermissionError && err.code === 'permission_denied' && err.reason === reason && err.state === state;

  test('operator: allowed while selling', async () => {
    const { svc } = await at('selling');
    assert.equal((await svc.cancel({ role: 'operator', ...ids(), reason: 'no players' })).state, 'cancelled');
  });

  for (const state of ['drawing', 'paused'] as const) {
    test(`operator: refused while ${state} (main_admin_required), checked after the lock and before any write`, async () => {
      const { db, svc } = await at(state);
      const audits = db.state.audits.length;
      await assert.rejects(svc.cancel({ role: 'operator', ...ids(), reason: 'stop' }), denied('main_admin_required', state));
      assert.deepEqual(db.calls, ['lockById'], 'refused on the locked row: no change, no transition, no audit');
      assert.equal(db.rollbacks, 1);
      assert.equal(db.state.rounds.get('round-1')?.state, state);
      assert.equal(db.state.audits.length, audits);
    });

    test(`main admin: allowed while ${state}`, async () => {
      const { svc } = await at(state);
      assert.equal((await svc.cancel({ role: ADMIN, ...ids('admin-1'), reason: 'stop' })).state, 'cancelled');
    });
  }

  for (const state of ['win_pending', 'won', 'settled', 'cancelled'] as const) {
    test(`nobody cancels a ${state} round (not_authorized)`, async () => {
      for (const role of ['operator', ADMIN] as const) {
        const { db, svc } = await at(state);
        await assert.rejects(svc.cancel({ role, ...ids(), reason: 'late' }), denied('not_authorized', state), role);
        assert.deepEqual(db.calls, ['lockById']);
      }
    });
  }

  test('the decision uses the state at lock time, not the state the caller saw', async () => {
    // The caller saw 'selling' (an operator may cancel), then the round started before the transaction locked it.
    const { db, svc } = await at('selling');
    await svc.start(ids());
    db.calls = [];
    await assert.rejects(svc.cancel({ role: 'operator', ...ids(), reason: 'saw selling' }), denied('main_admin_required', 'drawing'));
    assert.deepEqual(db.calls, ['lockById']);
    assert.equal(db.state.transitions.some((t) => t.command === 'cancel'), false);
  });

  test('a null role is refused on the locked row; an unknown role string before any transaction', async () => {
    const { db, svc } = await at('selling');
    await assert.rejects(svc.cancel({ role: null, ...ids(), reason: 'x' }), denied('not_authorized', 'selling'));
    const runs = db.runs;
    for (const role of ['admin', 'MAIN_ADMIN', '', 'superuser']) {
      await assert.rejects(svc.cancel({ role: role as never, ...ids(), reason: 'x' }), denied('not_authorized', null), role);
    }
    assert.equal(db.runs, runs, 'no transaction for an unknown role');
    assert.equal(db.state.rounds.get('round-1')?.state, 'selling');
  });
});

describe('RoundService rollback', () => {
  for (const failOn of ['applyChange', 'insertTransition', 'audit'] as const) {
    test(`a failing ${failOn} rolls the start back: still selling, version 1, no order, no new history`, async () => {
      const { db, svc } = setup();
      await svc.create({ actorId: 'op-1', drawMode: 'auto' });
      db.failOn = failOn;
      await assert.rejects(svc.start(ids()), new RegExp(`injected ${failOn} failure`));
      const r = db.state.rounds.get('round-1');
      assert.deepEqual([r?.state, r?.version, r?.orderCommitment], ['selling', 1, null]);
      assert.equal(db.state.secrets.size, 0);
      assert.equal(db.state.transitions.length, 1);
      assert.equal(db.state.audits.length, 1);
    });
  }

  test('a failing sales count rolls back and changes nothing', async () => {
    const { db, svc } = setup(1, { failSales: true });
    await svc.create({ actorId: 'op-1', drawMode: 'auto' });
    await assert.rejects(svc.start(ids()), /sales count failed/);
    assert.equal(db.state.rounds.get('round-1')?.state, 'selling');
  });

  test('a failing create writes nothing', async () => {
    const { db, svc } = setup();
    db.failOn = 'audit';
    await assert.rejects(svc.create({ actorId: 'op-1', drawMode: 'auto' }), /injected audit failure/);
    assert.equal(db.state.rounds.size, 0);
    assert.equal(db.state.transitions.length, 0);
  });
});

describe('RoundService reads and constants', () => {
  test('get, live, list and history return views; list refuses a bad limit before the store', async () => {
    const { svc } = setup();
    assert.equal(await svc.live(), null);
    await svc.create({ actorId: 'op-1', drawMode: 'auto' });
    assert.equal((await svc.live())?.id, 'round-1');
    assert.equal((await svc.get('round-1'))?.id, 'round-1');
    assert.equal(await svc.get('round-9'), null);
    assert.equal((await svc.list()).length, 1);
    assert.equal((await svc.history('round-1')).length, 1);
    for (const limit of [0, 201, 2.5]) await assert.rejects(svc.list({ limit }), RoundInputError);
    await assert.rejects(svc.get('bad id!'), RoundInputError);
  });

  test('every command has an audit action', () => {
    for (const c of ROUND_COMMANDS) assert.match(ROUND_AUDIT_ACTION[c], /^[a-z]+\.[a-z]+$/, c);
    assert.equal(ROUND_AUDIT_ACTION.create, 'round.created');
  });
});

describe('RoundService.recoverPause (Stage 4G recovery)', () => {
  const drawingRound = async (sold = 3) => {
    const t = setup(sold);
    await t.svc.create({ actorId: 'op-1', drawMode: 'auto' });
    await t.svc.start({ roundId: 'round-1', actorId: 'op-1' });
    return t;
  };

  test('a drawing round: paused by system with the recovery reason; round.recovered with exactly {command, from, to, version, cause, drawCount}', async () => {
    const { db, svc } = await drawingRound();
    const seen: Array<{ db: SqlQueryable; roundId: string }> = [];
    const before = db.state.rounds.get('round-1')!;
    const secretBefore = db.state.secrets.get('round-1');
    assert.ok(secretBefore, 'a server drawn round has a hidden order');
    const r = await svc.recoverPause({ roundId: 'round-1', checkHistory: async (q, roundId) => { seen.push({ db: q, roundId }); return { drawCount: 7 }; } });
    assert.equal(r.outcome, 'recovered');
    assert.equal(r.outcome === 'recovered' && r.drawCount, 7);
    assert.equal(r.outcome === 'recovered' && r.round.state, 'paused');
    const after = db.state.rounds.get('round-1')!;
    assert.deepEqual([after.state, after.version], ['paused', before.version + 1]);
    assert.equal(after.orderCommitment, before.orderCommitment, 'the commitment is untouched');
    assert.equal(after.endedAt, null);
    assert.equal(db.state.secrets.get('round-1'), secretBefore, 'the hidden order and salt are untouched');
    const t = db.state.transitions.at(-1)!;
    assert.deepEqual({ command: t.command, from: t.fromState, to: t.toState, actor: t.actorId, reason: t.reason }, { command: 'pause', from: 'drawing', to: 'paused', actor: 'system', reason: RECOVERY_REASON });
    assert.equal(RECOVERY_REASON, 'recovered after a server restart');
    const a = db.state.audits.at(-1)!;
    assert.deepEqual(a, {
      actorId: 'system', action: 'round.recovered', roundId: 'round-1',
      payload: { command: 'pause', from: 'drawing', to: 'paused', version: before.version + 1, cause: 'restart', drawCount: 7 },
    });
    assert.deepEqual(db.calls.slice(-4), ['lockById', 'applyChange', 'insertTransition', 'audit'], 'lock first, audit last');
    assert.equal(seen.length, 1);
    assert.equal(seen[0]!.roundId, 'round-1');
    await assert.rejects(seen[0]!.db.query('UPDATE physical_rounds SET state = $1', ['x']), ReadOnlyStatementError, 'the history check gets a read-only view');
    assert.equal(db.state.audits.filter((x) => x.action === 'round.recovered').length, 1);
  });

  for (const state of ['selling', 'paused', 'win_pending', 'won'] as const) {
    test(`a round that is ${state} when locked: 'not_drawing', the history is not read, nothing is written (rolled back)`, async () => {
      const t = setup(3);
      await t.svc.create({ actorId: 'op-1', drawMode: 'auto' });
      if (state !== 'selling') await t.svc.start({ roundId: 'round-1', actorId: 'op-1' });
      if (state === 'paused') await t.svc.pause({ roundId: 'round-1', actorId: 'op-1' });
      if (state === 'win_pending' || state === 'won') t.db.detectWin(); // RULES.md: a restart leaves win_pending unchanged
      if (state === 'won') await t.svc.declareWin({ roundId: 'round-1', actorId: 'system' });
      const audits = t.db.state.audits.length;
      const rollbacks = t.db.rollbacks;
      let reads = 0;
      const r = await t.svc.recoverPause({ roundId: 'round-1', checkHistory: async () => { reads += 1; return { drawCount: 0 }; } });
      assert.deepEqual(r, { outcome: 'not_drawing', state });
      assert.equal(reads, 0);
      assert.equal(t.db.state.audits.length, audits);
      assert.equal(t.db.state.rounds.get('round-1')!.state, state);
      assert.equal(t.db.rollbacks, rollbacks + 1);
    });
  }

  test('a damaged history (the check throws): everything rolls back, the round stays drawing, the error passes through', async () => {
    const { db, svc } = await drawingRound();
    const audits = db.state.audits.length;
    await assert.rejects(svc.recoverPause({ roundId: 'round-1', checkHistory: async () => { throw new Error('damaged: order_mismatch at draw 2'); } }), /order_mismatch/);
    assert.equal(db.state.rounds.get('round-1')!.state, 'drawing');
    assert.equal(db.state.audits.length, audits);
    assert.equal(db.state.transitions.filter((t) => t.command === 'pause').length, 0);
  });

  test('an invalid draw count from the check is refused before any write', async () => {
    for (const drawCount of [-1, 76, 1.5, Number.NaN]) {
      const { db, svc } = await drawingRound();
      await assert.rejects(svc.recoverPause({ roundId: 'round-1', checkHistory: async () => ({ drawCount }) }), /invalid draw count/);
      assert.equal(db.state.rounds.get('round-1')!.state, 'drawing');
    }
  });

  test('a failing audit append rolls the pause back; a missing round and a bad id are refused', async () => {
    const { db, svc } = await drawingRound();
    db.failOn = 'audit';
    await assert.rejects(svc.recoverPause({ roundId: 'round-1', checkHistory: async () => ({ drawCount: 0 }) }), /injected audit failure/);
    assert.equal(db.state.rounds.get('round-1')!.state, 'drawing');
    db.failOn = null;
    await assert.rejects(svc.recoverPause({ roundId: 'round-9', checkHistory: async () => ({ drawCount: 0 }) }), RoundNotFoundError);
    const runs = db.runs;
    await assert.rejects(svc.recoverPause({ roundId: 'bad id!', checkHistory: async () => ({ drawCount: 0 }) }), RoundInputError);
    assert.equal(db.runs, runs, 'refused before a transaction');
  });

  test('the ordinary pause still writes round.paused without a reason; only recoverPause writes round.recovered', async () => {
    const { db, svc } = await drawingRound();
    await svc.pause({ roundId: 'round-1', actorId: 'op-1' });
    assert.equal(db.state.audits.at(-1)!.action, 'round.paused');
    assert.equal(db.state.transitions.at(-1)!.reason, null);
    assert.ok(!Object.values(ROUND_AUDIT_ACTION).includes('round.recovered'));
  });
});

// P5-E: pauseAuto, the automatic pause the scheduler makes (plan §4.4). The actor and the causes are written out, as in
// test/domain.roundHistory.test.ts.
describe('RoundService.pauseAuto (P5-E automatic pause)', () => {
  const AUTO_ACTOR = 'system:autodraw';
  const CAUSES = ['auto_heartbeat_lost', 'auto_late_tick', 'auto_slow_draw', 'auto_draw_failed'] as const;
  const drawingAuto = async () => {
    const t = setup();
    await t.svc.create({ actorId: 'op-1', drawMode: 'auto' });
    await t.svc.start(ids());
    return t;
  };

  test('R1: pauseAuto writes the pause transition with system:autodraw as its actor and the cause as its reason', async () => {
    for (const cause of CAUSES) {
      const { db, svc } = await drawingAuto();
      const r = await svc.pauseAuto({ roundId: 'round-1', cause });
      assert.equal(r.state, 'paused', cause);
      const t = db.state.transitions.at(-1)!;
      assert.deepEqual({ command: t.command, from: t.fromState, to: t.toState, actor: t.actorId, reason: t.reason }, { command: 'pause', from: 'drawing', to: 'paused', actor: AUTO_ACTOR, reason: cause }, cause);
      assert.equal(db.state.rounds.get('round-1')!.cancelReason, null, 'the cause is not a cancel reason');
    }
  });

  test('R2: one round.paused audit record by system:autodraw with exactly {command, from, to, version, cause}', async () => {
    const { db, svc } = await drawingAuto();
    const audits = db.state.audits.length;
    await svc.pauseAuto({ roundId: 'round-1', cause: 'auto_slow_draw' });
    assert.equal(db.state.audits.length, audits + 1);
    assert.deepEqual(db.state.audits.at(-1), {
      actorId: AUTO_ACTOR, action: 'round.paused', roundId: 'round-1',
      payload: { command: 'pause', from: 'drawing', to: 'paused', version: 3, cause: 'auto_slow_draw' },
    });
    assert.equal(db.state.audits.filter((a) => a.action === 'round.recovered').length, 0);
  });

  test('R3: an unknown cause is refused before any transaction', async () => {
    const { db, svc } = await drawingAuto();
    const runs = db.runs;
    for (const cause of ['restart', 'operator', 'auto', 'AUTO_HEARTBEAT_LOST', ' auto_late_tick', 'auto_late_tick ', '', null, undefined, 42]) {
      await assert.rejects(svc.pauseAuto({ roundId: 'round-1', cause: cause as never }), (e: unknown) => e instanceof RoundInputError && e.field === 'reason' && e.reason === 'invalid', String(cause));
    }
    assert.equal(db.runs, runs);
    assert.equal(db.state.rounds.get('round-1')!.state, 'drawing');
  });

  test('R4: a round that is not drawing is refused (transition_refused) and nothing is written', async () => {
    for (const state of ['selling', 'paused', 'cancelled'] as const) {
      const { db, svc } = setup();
      await svc.create({ actorId: 'op-1', drawMode: 'auto' });
      if (state === 'paused') await svc.start(ids());
      if (state === 'paused') await svc.pause(ids());
      if (state === 'cancelled') await svc.cancel({ role: ADMIN, ...ids('admin-1'), reason: 'stop' });
      const before = [db.state.rounds.get('round-1')!.version, db.state.transitions.length, db.state.audits.length];
      const rollbacks = db.rollbacks;
      db.calls = [];
      await assert.rejects(svc.pauseAuto({ roundId: 'round-1', cause: 'auto_heartbeat_lost' }), (e: unknown) => e instanceof RoundTransitionError && e.code === 'transition_refused' && e.command === 'pause' && e.from === state, state);
      assert.deepEqual(db.calls, ['lockById'], state);
      assert.equal(db.rollbacks, rollbacks + 1, state);
      assert.deepEqual([db.state.rounds.get('round-1')!.version, db.state.transitions.length, db.state.audits.length], before, state);
      assert.equal(db.state.rounds.get('round-1')!.state, state);
    }
  });

  test('R5: the round version is incremented by one', async () => {
    const { db, svc } = await drawingAuto();
    assert.equal(db.state.rounds.get('round-1')!.version, 2);
    const r = await svc.pauseAuto({ roundId: 'round-1', cause: 'auto_late_tick' });
    assert.equal(r.version, 3);
    assert.equal(db.state.rounds.get('round-1')!.version, 3);
    assert.equal(db.state.transitions.at(-1)!.command, 'pause');
  });

  test('R6: the service\'s own unit of work is used: one transaction, lock first, audit last, through it', async () => {
    const { db, svc } = await drawingAuto();
    const runs = db.runs;
    db.calls = [];
    await svc.pauseAuto({ roundId: 'round-1', cause: 'auto_draw_failed' });
    assert.equal(db.runs, runs + 1);
    assert.equal(db.rollbacks, 0);
    assert.deepEqual(db.calls, ['lockById', 'applyChange', 'insertTransition', 'audit']);
  });

  test('R7: the operator pause() is unchanged: the operator is the actor, no reason, no cause', async () => {
    const { db, svc } = await drawingAuto();
    await svc.pause(ids('op-2'));
    const t = db.state.transitions.at(-1)!;
    assert.deepEqual([t.command, t.actorId, t.reason], ['pause', 'op-2', null]);
    assert.deepEqual(db.state.audits.at(-1), {
      actorId: 'op-2', action: 'round.paused', roundId: 'round-1',
      payload: { command: 'pause', from: 'drawing', to: 'paused', version: 3 },
    });
  });
});
