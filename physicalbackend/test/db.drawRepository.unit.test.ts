// Stage 4F unit tests: PostgresDrawRepository and PostgresCommittedOrderReader against a scripted fake. No PostgreSQL needed.
// They prove what the repository sends, that ordinary reads never name the hidden columns, how rows are read back, that errors are
// cleaned, and that a CommittedOrder cannot be serialized, inspected or logged. Real SQL behavior is in test/pg.drawSchema.test.ts.
import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { inspect } from 'node:util';
import {
  CommittedOrder,
  DRAW_COLUMNS,
  DrawRowError,
  DrawWriteError,
  PostgresCommittedOrderReader,
  PostgresDrawRepository,
  cleanDrawError,
  rowToDraw,
  type DrawStore,
  type NewDraw,
} from '../src/db/drawRepository.ts';
import { commitBallOrder, createBallOrder, nextBallFromOrder, newCommitmentSalt } from '../src/domain/draw.ts';
import type { SqlQueryable, SqlResult } from '../src/db/pgTypes.ts';
import { formatLogLine } from '../src/lib/log.ts';

const res = (rows: Array<Record<string, unknown>> = [], rowCount: number | null = rows.length): SqlResult => ({ rows, rowCount });

function scripted(answer: (text: string, values: unknown[]) => SqlResult | Promise<SqlResult> = () => res()) {
  const calls: Array<{ text: string; values: unknown[] }> = [];
  const db: SqlQueryable = {
    async query(text, values = []) {
      calls.push({ text, values });
      return answer(text, values);
    },
  };
  return { db, calls };
}

const drawRow = (o: Record<string, unknown> = {}) => ({
  id: 'd1',
  round_id: 'r1',
  seq: 1,
  ball: 42,
  source: 'server',
  drawn_by: 'op-1',
  drawn_at: new Date('2026-11-16T10:00:00.000Z'),
  ...o,
});
const newDraw = (o: Partial<NewDraw> = {}): NewDraw => ({ id: 'd1', roundId: 'r1', sequence: 1, ball: 42, source: 'server', drawnBy: 'op-1', ...o });

async function refusal(p: Promise<unknown>): Promise<unknown> {
  try {
    await p;
  } catch (err) {
    return err;
  }
  assert.fail('expected a refusal');
}

// Every way an error or object can reach a log, a response or a stack trace.
const surfaces = (x: unknown): string[] => [
  String(x),
  JSON.stringify(x) ?? '',
  inspect(x, { depth: 8, showHidden: true }),
  formatLogLine('error', 'draw failed', { err: x }),
  x instanceof Error ? (x.stack ?? '') : '',
];

describe('PostgresDrawRepository: statements', () => {
  test('insertDraw sends one INSERT with the six inputs and returns the stored row', async () => {
    const { db, calls } = scripted(() => res([drawRow()]));
    const draw = await new PostgresDrawRepository(db).insertDraw(newDraw());
    assert.equal(calls.length, 1);
    const c = calls[0]!;
    assert.match(c.text, /^\s*INSERT INTO physical_draws \(id, round_id, seq, ball, source, drawn_by\)\s+VALUES \(\$1, \$2, \$3, \$4, \$5, \$6\)/);
    assert.match(c.text, new RegExp(`RETURNING ${DRAW_COLUMNS}`));
    assert.deepEqual(c.values, ['d1', 'r1', 1, 42, 'server', 'op-1']);
    assert.deepEqual(draw, { id: 'd1', roundId: 'r1', sequence: 1, ball: 42, source: 'server', drawnBy: 'op-1', drawnAt: '2026-11-16T10:00:00.000Z' });
  });

  test('listDraws reads one round in sequence order; countDraws is one count', async () => {
    const { db, calls } = scripted((text) => (text.includes('count(') ? res([{ n: 2 }]) : res([drawRow(), drawRow({ id: 'd2', seq: 2, ball: 7 })])));
    const repo = new PostgresDrawRepository(db);
    const list = await repo.listDraws('r1');
    assert.deepEqual(list.map((d) => [d.sequence, d.ball]), [[1, 42], [2, 7]]);
    assert.equal(await repo.countDraws('r1'), 2);
    assert.match(calls[0]!.text, /FROM physical_draws WHERE round_id = \$1 ORDER BY seq$/);
    assert.deepEqual(calls[0]!.values, ['r1']);
    assert.match(calls[1]!.text, /^SELECT count\(\*\)::int AS n FROM physical_draws WHERE round_id = \$1$/);
  });

  test('no ordinary statement names the hidden columns, and DrawView has no field for them', async () => {
    const { db, calls } = scripted((text) => (text.includes('count(') ? res([{ n: 1 }]) : res([drawRow()])));
    const repo: DrawStore = new PostgresDrawRepository(db);
    const views = [await repo.insertDraw(newDraw()), ...(await repo.listDraws('r1'))];
    await repo.countDraws('r1');
    for (const c of calls) assert.doesNotMatch(c.text, /ball_order|order_salt|order_commitment|physical_rounds/);
    for (const v of views) assert.deepEqual(Object.keys(v).sort(), ['ball', 'drawnAt', 'drawnBy', 'id', 'roundId', 'sequence', 'source']);
  });

  test('insertDraw refuses bad input before any statement', async () => {
    const bad: Array<Partial<NewDraw>> = [
      { ball: 0 }, { ball: 76 }, { ball: 7.5 }, { ball: Number.NaN }, { ball: '7' as unknown as number },
      { sequence: 0 }, { sequence: 76 }, { sequence: 1.5 },
      { source: 'manual' as unknown as 'server' },
      { id: '' }, { id: 'a b' }, { roundId: 'x'.repeat(65) }, { drawnBy: 'op 1' },
    ];
    for (const o of bad) {
      const { db, calls } = scripted(() => res([drawRow()]));
      assert.ok((await refusal(new PostgresDrawRepository(db).insertDraw(newDraw(o)))) instanceof RangeError, JSON.stringify(o));
      assert.equal(calls.length, 0, JSON.stringify(o));
    }
  });

  test('insertDraw refuses a returned row that is not the draw it wrote, or no row at all', async () => {
    for (const rows of [[], [drawRow(), drawRow()], [drawRow({ ball: 41 })], [drawRow({ seq: 2 })], [drawRow({ id: 'other' })], [drawRow({ source: 'keyed' })]]) {
      const { db } = scripted(() => res(rows));
      assert.ok((await refusal(new PostgresDrawRepository(db).insertDraw(newDraw()))) instanceof DrawRowError, JSON.stringify(rows));
    }
  });

  test('listDraws refuses a history with a gap', async () => {
    const { db } = scripted(() => res([drawRow(), drawRow({ id: 'd3', seq: 3, ball: 9 })]));
    const err = await refusal(new PostgresDrawRepository(db).listDraws('r1'));
    assert.ok(err instanceof DrawRowError);
    assert.match((err as Error).message, /gap at sequence number 2/);
  });

  test('countDraws refuses a count outside 0 to 75', async () => {
    for (const n of [-1, 76, 'x', null]) {
      const { db } = scripted(() => res([{ n }]));
      assert.ok((await refusal(new PostgresDrawRepository(db).countDraws('r1'))) instanceof DrawRowError, String(n));
    }
  });
});

describe('rowToDraw', () => {
  test('accepts a valid row; integers sent as strings are read', () => {
    assert.equal(rowToDraw(drawRow({ seq: '75', ball: '75', source: 'keyed' })).sequence, 75);
  });

  test('refuses a stored row that is out of range or malformed', () => {
    const bad = [
      { seq: 0 }, { seq: 76 }, { seq: 1.5 }, { ball: 0 }, { ball: 76 }, { ball: '9007199254740993' },
      { source: 'manual' }, { source: null }, { id: '' }, { round_id: null }, { drawn_by: '' }, { drawn_at: 'not a time' },
    ];
    for (const o of bad) assert.throws(() => rowToDraw(drawRow(o)), DrawRowError, JSON.stringify(o));
  });
});

describe('cleanDrawError: database refusals lose every value-bearing field', () => {
  // A driver error the way pg builds one for a duplicate ball: the key values are in detail.
  const pgError = (message: string, o: Record<string, unknown> = {}) =>
    Object.assign(new Error(message), {
      code: '23505',
      severity: 'ERROR',
      constraint: 'physical_draws_ball_uq',
      table: 'physical_draws',
      schema: 'pt_x',
      detail: 'Key (round_id, ball)=(r1, 42) already exists. SECRET-DETAIL',
      where: 'PL/pgSQL function physical_draws_insert_guard() SECRET-WHERE',
      internalQuery: 'SELECT SECRET-QUERY',
      hint: 'SECRET-HINT',
      ...o,
    });

  test('keeps code, constraint, table and a known message; drops detail, where, internalQuery, hint and the cause', async () => {
    const { db } = scripted(() => {
      throw pgError('duplicate key value violates unique constraint "physical_draws_ball_uq"');
    });
    const err = await refusal(new PostgresDrawRepository(db).insertDraw(newDraw()));
    assert.ok(err instanceof DrawWriteError);
    assert.equal(err.code, '23505');
    assert.equal(err.constraint, 'physical_draws_ball_uq');
    assert.equal(err.table, 'physical_draws');
    assert.equal(err.message, 'duplicate key value violates unique constraint "physical_draws_ball_uq"');
    assert.equal((err as Error & { cause?: unknown }).cause, undefined);
    for (const s of surfaces(err)) assert.ok(!/SECRET|Key \(|already exists/.test(s), s);
  });

  test('the messages of migration 0004 and of its constraints are kept', () => {
    for (const m of [
      'physical_draws: round r1 is paused, draws are allowed only while drawing',
      'physical_draws: the ball does not follow the committed order of round r1',
      'new row for relation "physical_draws" violates check constraint "physical_draws_ball_ck"',
      'insert or update on table "physical_draws" violates foreign key constraint "physical_draws_round_fk"',
    ]) {
      assert.equal(cleanDrawError(pgError(m)).message, m);
    }
  });

  test('any other message is replaced by a generic one (a data error can quote input)', () => {
    for (const m of ['invalid input syntax for type smallint: "SECRET"', 'value "SECRET" is out of range for type smallint', '', 'anything else']) {
      const e = cleanDrawError(pgError(m, { code: '22P02', constraint: undefined }));
      assert.equal(e.message, 'draw refused by the database (SQLSTATE 22P02)');
    }
    assert.equal(cleanDrawError('not an error').message, 'draw refused by the database');
  });

  test('malformed code, constraint and table fields are dropped', () => {
    const e = cleanDrawError(pgError('x', { code: 'nope; drop', constraint: 'a b', table: 'x'.repeat(64) }));
    assert.deepEqual([e.code, e.constraint, e.table], [null, null, null]);
  });
});

describe('CommittedOrder: the hidden order is sealed', () => {
  const order = createBallOrder();
  const salt = newCommitmentSalt();
  const commitment = commitBallOrder(order, salt);
  const sealed = () => new CommittedOrder(order, salt, commitment);

  test('matches only the published commitment, and only when order and salt produce it', () => {
    assert.equal(sealed().matches(commitment), true);
    assert.equal(sealed().matches(null), false);
    assert.equal(sealed().matches('0'.repeat(64)), false, 'another published commitment');
    const swapped = [...order];
    [swapped[0], swapped[1]] = [swapped[1]!, swapped[0]!];
    assert.equal(new CommittedOrder(swapped, salt, commitment).matches(commitment), false, 'a changed order');
    assert.equal(new CommittedOrder(order, newCommitmentSalt(), commitment).matches(commitment), false, 'another salt');
    assert.equal(new CommittedOrder(order.slice(1), salt, commitment).matches(commitment), false, 'an incomplete order');
  });

  test('ballAfter follows nextBallFromOrder for all 75 positions, then null', () => {
    const s = sealed();
    for (let i = 0; i < 75; i += 1) assert.equal(s.ballAfter(i), nextBallFromOrder(order, i));
    assert.equal(s.ballAfter(0), order[0], 'the first draw is the first committed ball');
    assert.equal(s.ballAfter(75), null);
    assert.throws(() => s.ballAfter(-1), RangeError);
  });

  test('keeps its own copy: changing the input array later changes nothing', () => {
    const input = [...order];
    const s = new CommittedOrder(input, salt, commitment);
    input.reverse();
    assert.equal(s.ballAfter(0), order[0]);
    assert.equal(s.matches(commitment), true);
  });

  test('JSON, inspect, String, the logger and an error that carries it show the commitment only', () => {
    const s = sealed();
    const carrier = Object.assign(new Error('boom'), { order: s });
    const orderText = order.join(',');
    for (const x of [s, { round: 'r1', committed: s }, carrier]) {
      for (const text of surfaces(x)) {
        assert.ok(!text.includes(salt), `salt leaked: ${text}`);
        assert.ok(!text.includes(orderText), `order leaked: ${text}`);
        assert.ok(!text.includes(`${order[0]},${order[1]},${order[2]}`), `order fragment leaked: ${text}`);
      }
    }
    assert.deepEqual(JSON.parse(JSON.stringify(s)), { commitment });
    assert.deepEqual(Object.keys(s), ['commitment']);
  });
});

describe('PostgresCommittedOrderReader', () => {
  const order = createBallOrder();
  const salt = newCommitmentSalt();
  const commitment = commitBallOrder(order, salt);
  const row = (o: Record<string, unknown> = {}) => ({ order_text: order.join(','), order_salt: salt, order_commitment: commitment, ...o });

  test('reads the order as text with one SELECT of one round and seals it', async () => {
    const { db, calls } = scripted(() => res([row()]));
    const s = await new PostgresCommittedOrderReader(db).readCommittedOrder('r1');
    assert.ok(s instanceof CommittedOrder);
    assert.equal(s.matches(commitment), true);
    for (let i = 0; i < 75; i += 1) assert.equal(s.ballAfter(i), order[i]);
    assert.equal(calls.length, 1);
    assert.equal(calls[0]!.text, `SELECT array_to_string(ball_order, ',') AS order_text, order_salt, order_commitment FROM physical_rounds WHERE id = $1`);
    assert.deepEqual(calls[0]!.values, ['r1']);
  });

  test('null for no such round and for a round without an order (manual-keyed, or not started)', async () => {
    for (const rows of [[], [row({ order_text: null, order_salt: null, order_commitment: null })]]) {
      const { db } = scripted(() => res(rows));
      assert.equal(await new PostgresCommittedOrderReader(db).readCommittedOrder('r1'), null);
    }
  });

  test('a malformed stored order is refused, and the error names no stored value', async () => {
    const bad = [
      { order_text: order.slice(1).join(',') },
      { order_text: `${order.join(',')},1` },
      { order_text: order.join(';') },
      { order_text: null },
      { order_salt: 'short' },
      { order_salt: null },
      { order_commitment: 'X'.repeat(64) },
    ];
    for (const o of bad) {
      const { db } = scripted(() => res([row(o)]));
      const err = await refusal(new PostgresCommittedOrderReader(db).readCommittedOrder('r1'));
      assert.ok(err instanceof DrawRowError, JSON.stringify(Object.keys(o)));
      assert.equal((err as Error).message, 'the committed order of round r1 is malformed');
      for (const s of surfaces(err)) assert.ok(!s.includes(salt) && !s.includes(order.slice(0, 3).join(',')), s);
    }
  });

  test('a failed read is replaced by an error that carries nothing from the database', async () => {
    const { db } = scripted(() => {
      throw Object.assign(new Error(`could not read ${salt}`), { code: '57014', detail: order.join(','), where: salt });
    });
    const err = await refusal(new PostgresCommittedOrderReader(db).readCommittedOrder('r1'));
    assert.ok(err instanceof DrawRowError);
    assert.equal((err as Error).message, 'the committed order of round r1 could not be read');
    assert.equal((err as Error & { cause?: unknown }).cause, undefined);
    for (const s of surfaces(err)) assert.ok(!s.includes(salt) && !s.includes(order.join(',')), s);
  });
});
