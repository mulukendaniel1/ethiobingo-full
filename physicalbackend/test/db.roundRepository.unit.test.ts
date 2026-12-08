// Stage 4D unit tests: PostgresRoundRepository against a scripted fake. No PostgreSQL needed.
// They prove what the repository sends, that no read ever selects the hidden columns, and how rows are read back.
// Real SQL behavior is in test/pg.round.test.ts.
import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { inspect } from 'node:util';
import {
  LIST_LIMIT_MAX,
  LIVE_STATES,
  PUBLIC_COLUMNS,
  PostgresRoundRepository,
  RoundRowError,
  RoundWriteError,
  cleanWriteError,
  rowToRound,
  rowToTransition,
  type RoundChange,
} from '../src/db/roundRepository.ts';
import { FINAL_STATES, ROUND_STATES } from '../src/domain/roundStateMachine.ts';
import type { SqlQueryable, SqlResult } from '../src/db/pgTypes.ts';
import { formatLogLine } from '../src/lib/log.ts';

const res = (rows: Array<Record<string, unknown>> = [], rowCount: number | null = rows.length): SqlResult => ({ rows, rowCount });

function scripted(answer: (text: string, values: unknown[]) => SqlResult = () => res()) {
  const calls: Array<{ text: string; values: unknown[] }> = [];
  const db: SqlQueryable = {
    async query(text, values = []) {
      calls.push({ text, values });
      return answer(text, values);
    },
  };
  return { db, calls };
}

const roundRow = (o: Record<string, unknown> = {}) => ({
  id: 'r1',
  round_number: '7',
  state: 'selling',
  draw_mode: 'auto',
  price_santim: 1000,
  winners_bp: 8000,
  operator_bp: 2000,
  player_limit: 20,
  order_commitment: null,
  created_at: new Date('2026-11-15T10:00:00.000Z'),
  created_by: 'op-1',
  started_at: null,
  ended_at: null,
  cancel_reason: null,
  version: 1,
  ...o,
});

const change = (o: Partial<RoundChange> = {}): RoundChange => ({
  id: 'r1', fromState: 'selling', fromVersion: 1, toState: 'drawing', setStarted: true, setEnded: false, ballOrder: null, cancelReason: null, ...o,
});

describe('hidden data never leaves the database through a read', () => {
  test('PUBLIC_COLUMNS names neither ball_order nor order_salt', () => {
    assert.doesNotMatch(PUBLIC_COLUMNS, /ball_order|order_salt/);
    assert.match(PUBLIC_COLUMNS, /order_commitment/, 'the commitment is public');
  });

  test('every read statement selects PUBLIC_COLUMNS and nothing hidden', async () => {
    const { db, calls } = scripted(() => res([roundRow()]));
    const repo = new PostgresRoundRepository(db);
    await repo.findLive();
    await repo.findById('r1');
    await repo.lockById('r1');
    await repo.list();
    assert.equal(calls.length, 4);
    for (const c of calls) {
      assert.ok(c.text.includes(`SELECT ${PUBLIC_COLUMNS} FROM physical_rounds`), c.text);
      assert.doesNotMatch(c.text, /ball_order|order_salt|\*/, c.text);
    }
  });

  test('a mapped round has no hidden field, even when the row carries one', () => {
    const v = rowToRound(roundRow({ ball_order: [1, 2], order_salt: 'f'.repeat(64) }));
    assert.deepEqual(Object.keys(v).filter((k) => /order(?!Commitment)|salt/i.test(k)), []);
    assert.doesNotMatch(JSON.stringify(v), /f{64}/);
  });
});

describe('rowToRound and rowToTransition', () => {
  test('maps a stored round: bigint from text, times to ISO, nulls kept', () => {
    assert.deepEqual(rowToRound(roundRow({ started_at: '2026-11-15T10:05:00Z', order_commitment: 'a'.repeat(64) })), {
      id: 'r1', roundNumber: 7, state: 'selling', drawMode: 'auto', priceSantim: 1000, winnersBp: 8000, operatorBp: 2000, playerLimit: 20,
      orderCommitment: 'a'.repeat(64), createdAt: '2026-11-15T10:00:00.000Z', createdBy: 'op-1', startedAt: '2026-11-15T10:05:00.000Z',
      endedAt: null, cancelReason: null, version: 1, deckId: null, drawIntervalMs: null,
    });
  });

  test('P5-C: draw_interval_ms is mapped (a number, from text too); NULL or absent stays null; it is read, never written', () => {
    assert.equal(rowToRound(roundRow({ draw_interval_ms: 4000 })).drawIntervalMs, 4000);
    assert.equal(rowToRound(roundRow({ draw_interval_ms: '2500' })).drawIntervalMs, 2500);
    assert.equal(rowToRound(roundRow({ draw_interval_ms: null })).drawIntervalMs, null);
    assert.equal(rowToRound(roundRow()).drawIntervalMs, null);
    assert.throws(() => rowToRound(roundRow({ draw_interval_ms: 'x' })), RoundRowError);
    assert.match(PUBLIC_COLUMNS, /\bdraw_interval_ms\b/);
  });

  test('P5-B1: deck_id is mapped (a number, from text too); NULL stays null (a round from before migration 0008)', () => {
    assert.equal(rowToRound(roundRow({ deck_id: 3 })).deckId, 3);
    assert.equal(rowToRound(roundRow({ deck_id: '12' })).deckId, 12);
    assert.equal(rowToRound(roundRow({ deck_id: null })).deckId, null);
    assert.throws(() => rowToRound(roundRow({ deck_id: 'x' })), RoundRowError);
    assert.match(PUBLIC_COLUMNS, /\bdeck_id\b/);
  });

  test('refuses a stored round that breaks the domain types', () => {
    assert.throws(() => rowToRound(roundRow({ state: 'lost' })), RoundRowError);
    assert.throws(() => rowToRound(roundRow({ draw_mode: 'random' })), RoundRowError);
    assert.throws(() => rowToRound(roundRow({ round_number: '9007199254740993' })), RoundRowError);
    assert.throws(() => rowToRound(roundRow({ created_at: 'never' })), RoundRowError);
  });

  test('maps a transition, create has no from state; refuses an unknown command', () => {
    const t = rowToTransition({ id: '3', round_id: 'r1', from_state: null, to_state: 'selling', command: 'create', actor_id: 'op-1', at: new Date(0), reason: null });
    assert.deepEqual(t, { id: 3, roundId: 'r1', fromState: null, toState: 'selling', command: 'create', actorId: 'op-1', at: '1970-01-01T00:00:00.000Z', reason: null });
    assert.throws(() => rowToTransition({ id: 1, round_id: 'r1', from_state: 'selling', to_state: 'won', command: 'teleport', actor_id: 'a', at: new Date(0), reason: null }), RoundRowError);
  });
});

describe('PostgresRoundRepository writes', () => {
  test('insertRound: one INSERT as selling with ON CONFLICT DO NOTHING; true when a row came back, false otherwise', async () => {
    const { db, calls } = scripted((_t, v) => res(v[0] === 'r1' ? [{ id: 'r1' }] : []));
    const repo = new PostgresRoundRepository(db);
    const nr = { id: 'r1', drawMode: 'auto' as const, priceSantim: 1000, winnersBp: 8000, operatorBp: 2000, playerLimit: 20, createdBy: 'op-1', deckId: 4 };
    assert.equal(await repo.insertRound(nr), true);
    assert.equal(await repo.insertRound({ ...nr, id: 'r2' }), false);
    assert.match(calls[0]!.text, /^INSERT INTO physical_rounds .*VALUES \(\$1, 'selling'/s);
    assert.match(calls[0]!.text, /created_by, deck_id\)/, 'P5-B1: the deck is written with the round');
    assert.match(calls[0]!.text, /ON CONFLICT DO NOTHING\s+RETURNING id$/);
    assert.deepEqual(calls[0]!.values, ['r1', 'auto', 1000, 8000, 2000, 20, 'op-1', 4]);
  });

  test('applyChange: guarded by id, version and state; sends the order as an array and nulls when absent', async () => {
    const { db, calls } = scripted(() => res([], 1));
    const repo = new PostgresRoundRepository(db);
    const order = Array.from({ length: 75 }, (_, i) => i + 1);
    await repo.applyChange(change({ ballOrder: { order, salt: 's'.repeat(64), commitment: 'c'.repeat(64) } }));
    await repo.applyChange(change({ fromState: 'drawing', fromVersion: 2, toState: 'cancelled', setStarted: false, setEnded: true, cancelReason: 'power cut' }));
    assert.match(calls[0]!.text, /WHERE id = \$1 AND version = \$2 AND state = \$3$/);
    assert.deepEqual(calls[0]!.values, ['r1', 1, 'selling', 'drawing', true, false, order, 's'.repeat(64), 'c'.repeat(64), null]);
    assert.deepEqual(calls[1]!.values, ['r1', 2, 'drawing', 'cancelled', false, true, null, null, null, 'power cut']);
  });

  test('applyChange refuses when no row (or more than one) changed', async () => {
    for (const n of [0, 2, null]) {
      const { db } = scripted(() => res([], n));
      await assert.rejects(new PostgresRoundRepository(db).applyChange(change()), RoundRowError, String(n));
    }
  });

  test('insertTransition sends every column, create with a null from state', async () => {
    const { db, calls } = scripted();
    await new PostgresRoundRepository(db).insertTransition({ roundId: 'r1', fromState: null, toState: 'selling', command: 'create', actorId: 'op-1', reason: null });
    assert.match(calls[0]!.text, /^INSERT INTO physical_round_transitions \(round_id, from_state, to_state, command, actor_id, reason\)/);
    assert.deepEqual(calls[0]!.values, ['r1', null, 'selling', 'create', 'op-1', null]);
  });
});

describe('a refused write never carries the hidden order or salt', () => {
  const SALT = 'ab'.repeat(32);
  const ORDER = Array.from({ length: 75 }, (_, i) => 75 - i);
  const secretChange = change({ ballOrder: { order: ORDER, salt: SALT, commitment: '0'.repeat(64) } });

  // What node-postgres raises for a CHECK failure: the failing row, salt and order included, is in `detail`.
  const pgError = (message = 'new row for relation "physical_rounds" violates check constraint "physical_rounds_order_ck"') =>
    Object.assign(new Error(message), {
      code: '23514', severity: 'ERROR', table: 'physical_rounds', constraint: 'physical_rounds_order_ck', schema: 'public',
      detail: `Failing row contains (r1, 7, drawing, auto, 1000, 8000, 2000, 20, {${ORDER.join(',')}}, ${SALT}, 000...).`,
      where: `row values ${SALT}`, internalQuery: `UPDATE ... '${SALT}'`, cause: { salt: SALT },
    });
  const failing = (err: Error) => scripted(() => { throw err; });

  const leaksNothing = (err: unknown) => {
    for (const shown of [JSON.stringify(err), inspect(err, { depth: 10, showHidden: true }), String(err), formatLogLine('error', 'round write failed', { error: err })]) {
      assert.ok(!shown.includes(SALT), `salt in ${shown}`);
      assert.ok(!shown.includes(ORDER.join(',')), `order in ${shown}`);
    }
  };

  test('applyChange: only code, constraint, table and the server message are kept; detail, where and cause are dropped', async () => {
    const { db } = failing(pgError());
    await assert.rejects(new PostgresRoundRepository(db).applyChange(secretChange), (err: unknown) => {
      assert.ok(err instanceof RoundWriteError, String(err));
      assert.deepEqual([err.code, err.constraint, err.table], ['23514', 'physical_rounds_order_ck', 'physical_rounds']);
      assert.match(err.message, /physical_rounds_order_ck/);
      for (const k of ['detail', 'where', 'internalQuery', 'cause', 'schema']) assert.equal(k in err, false, k);
      leaksNothing(err);
      return true;
    });
  });

  test('a server message that contains the salt or the order is replaced', async () => {
    for (const message of [`bad value ${SALT}`, `bad order {${ORDER.join(',')}}`]) {
      const { db } = failing(pgError(message));
      await assert.rejects(new PostgresRoundRepository(db).applyChange(secretChange), (err: unknown) => {
        assert.ok(err instanceof RoundWriteError);
        assert.equal(err.message, 'round write refused by the database (SQLSTATE 23514), constraint physical_rounds_order_ck');
        leaksNothing(err);
        return true;
      });
    }
  });

  test('insertRound failures are cleaned too; odd error fields are not copied', async () => {
    const odd = Object.assign(new Error('insert refused'), { code: `x${SALT}`, constraint: 'has space', table: SALT.repeat(2), detail: SALT });
    const { db } = failing(odd);
    const nr = { id: 'r1', drawMode: 'auto' as const, priceSantim: 1000, winnersBp: 8000, operatorBp: 2000, playerLimit: 20, createdBy: 'op-1', deckId: 1 };
    await assert.rejects(new PostgresRoundRepository(db).insertRound(nr), (err: unknown) => {
      assert.ok(err instanceof RoundWriteError);
      assert.deepEqual([err.code, err.constraint, err.table, err.message], [null, null, null, 'insert refused']);
      leaksNothing(err);
      return true;
    });
  });

  test('cleanWriteError of a non-Error still gives a RoundWriteError with a generic message', () => {
    const err = cleanWriteError({ detail: SALT });
    assert.ok(err instanceof RoundWriteError);
    assert.equal(err.message, 'round write refused by the database');
    leaksNothing(err);
  });
});

describe('PostgresRoundRepository reads', () => {
  test('LIVE_STATES are exactly the non-final states, which the one-live index also uses', () => {
    assert.deepEqual([...LIVE_STATES].sort(), ROUND_STATES.filter((s) => !FINAL_STATES.includes(s)).sort());
  });

  test('findLive asks for the live states, newest first; list is newest first with a bounded limit', async () => {
    const { db, calls } = scripted(() => res([roundRow()]));
    const repo = new PostgresRoundRepository(db);
    await repo.findLive();
    assert.deepEqual(calls[0]!.values, [LIVE_STATES]);
    assert.match(calls[0]!.text, /ORDER BY round_number DESC LIMIT 1$/);
    await repo.list();
    assert.match(calls[1]!.text, /ORDER BY round_number DESC LIMIT \$1$/);
    assert.deepEqual(calls[1]!.values, [50]);
    for (const limit of [0, LIST_LIMIT_MAX + 1, 1.5]) await assert.rejects(repo.list({ limit }), RangeError, String(limit));
    assert.equal(calls.length, 2, 'a bad limit sends nothing');
  });

  test('findById and lockById return null when there is no row; lockById locks', async () => {
    const { db, calls } = scripted(() => res([]));
    const repo = new PostgresRoundRepository(db);
    assert.equal(await repo.findById('x'), null);
    assert.equal(await repo.lockById('x'), null);
    assert.match(calls[1]!.text, /FOR UPDATE$/);
    assert.doesNotMatch(calls[0]!.text, /FOR UPDATE/);
  });

  test('listTransitions is oldest first', async () => {
    const { db, calls } = scripted(() => res([]));
    await new PostgresRoundRepository(db).listTransitions('r1');
    assert.match(calls[0]!.text, /WHERE round_id = \$1 ORDER BY id$/);
  });
});
