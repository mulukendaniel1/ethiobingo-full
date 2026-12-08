// Stage 4C unit tests: PostgresCartelaRepository against a scripted fake. No PostgreSQL needed.
// They prove what the repository sends and how it reads rows back. Real SQL behavior is in test/pg.cartela.test.ts.
import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { CartelaRowError, PostgresCartelaRepository, rowToCartela, rowToDeckCartela } from '../src/db/cartelaRepository.ts';
import { formatCartelaCode } from '../src/domain/cartela.ts';
import type { SqlQueryable, SqlResult } from '../src/db/pgTypes.ts';

const res = (rows: Array<Record<string, unknown>> = []): SqlResult => ({ rows, rowCount: rows.length });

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

const row = (n: number, o: Record<string, unknown> = {}) => ({
  number: n,
  printed_code: 'printed_code' in o ? o['printed_code'] : formatCartelaCode(n), // only valid numbers have a code
  registered_at: new Date('2026-11-15T10:00:00.000Z'),
  registered_by: 'op-1',
  ...o,
});

describe('rowToCartela', () => {
  test('maps a stored row, from a Date or an ISO string', () => {
    assert.deepEqual(rowToCartela(row(7)), { number: 7, code: formatCartelaCode(7), registeredAt: '2026-11-15T10:00:00.000Z', registeredBy: 'op-1' });
    assert.equal(rowToCartela(row(7, { registered_at: '2026-11-15T10:00:00Z' })).registeredAt, '2026-11-15T10:00:00.000Z');
    assert.equal(rowToCartela(row(400, { number: '400' })).number, 400);
  });

  test('refuses a row that breaks the domain rules', () => {
    assert.throws(() => rowToCartela(row(0, { printed_code: 'PB-000-0' })), CartelaRowError);
    assert.throws(() => rowToCartela(row(401, { printed_code: 'PB-401-0' })), CartelaRowError);
    assert.throws(() => rowToCartela(row(7, { printed_code: formatCartelaCode(8) })), CartelaRowError);
    assert.throws(() => rowToCartela(row(7, { registered_at: 'not a time' })), CartelaRowError);
  });
});

describe('PostgresCartelaRepository.insertNew', () => {
  test('one statement, numbers ascending with their domain codes, ON CONFLICT DO NOTHING, ordered insert', async () => {
    const { db, calls } = scripted((_t, v) => res((v[0] as number[]).map((n) => ({ number: n }))));
    const out = await new PostgresCartelaRepository(db).insertNew([30, 2, 15], 'op-1');
    assert.deepEqual(out, [2, 15, 30]);
    assert.equal(calls.length, 1);
    const { text, values } = calls[0]!;
    assert.match(text, /^INSERT INTO physical_cartelas/);
    assert.match(text, /ORDER BY t\.n/);
    assert.match(text, /ON CONFLICT DO NOTHING/);
    assert.match(text, /RETURNING number/);
    assert.deepEqual(values, [[2, 15, 30], [2, 15, 30].map(formatCartelaCode), 'op-1']);
  });

  test('returns only what the database inserted, ascending', async () => {
    const { db } = scripted(() => res([{ number: 9 }, { number: 3 }]));
    assert.deepEqual(await new PostgresCartelaRepository(db).insertNew([3, 5, 9], 'op-1'), [3, 9]);
  });

  test('refuses a returned number that was not requested', async () => {
    const { db } = scripted(() => res([{ number: 4 }]));
    await assert.rejects(new PostgresCartelaRepository(db).insertNew([3], 'op-1'), CartelaRowError);
  });

  test('invalid, duplicate or too many numbers are refused before any statement; an empty list sends nothing', async () => {
    const { db, calls } = scripted();
    const repo = new PostgresCartelaRepository(db);
    await assert.rejects(repo.insertNew([0], 'op-1'), RangeError);
    await assert.rejects(repo.insertNew([401], 'op-1'), RangeError);
    await assert.rejects(repo.insertNew([1.5], 'op-1'), RangeError);
    await assert.rejects(repo.insertNew([5, 5], 'op-1'), RangeError);
    await assert.rejects(repo.insertNew(Array.from({ length: 401 }, (_, i) => i + 1), 'op-1'), RangeError);
    assert.deepEqual(await repo.insertNew([], 'op-1'), []);
    assert.equal(calls.length, 0);
  });
});

describe('PostgresCartelaRepository reads', () => {
  test('findByNumbers sends the sorted numbers and maps the rows', async () => {
    const { db, calls } = scripted(() => res([row(3), row(8)]));
    const out = await new PostgresCartelaRepository(db).findByNumbers([8, 3]);
    assert.deepEqual(out.map((c) => c.number), [3, 8]);
    assert.deepEqual(calls[0]?.values, [[3, 8]]);
    assert.match(calls[0]!.text, /WHERE number = ANY \(\$1::smallint\[\]\) ORDER BY number/);
  });

  test('list orders by number, count reads a whole number', async () => {
    const { db, calls } = scripted((t) => (t.includes('count(*)') ? res([{ n: 2 }]) : res([row(1), row(2)])));
    const repo = new PostgresCartelaRepository(db);
    assert.deepEqual((await repo.list()).map((c) => c.number), [1, 2]);
    assert.match(calls[0]!.text, /ORDER BY number$/);
    assert.equal(await repo.count(), 2);
  });

  test('count refuses something that is not a whole number', async () => {
    const { db } = scripted(() => res([{ n: 'x' }]));
    await assert.rejects(new PostgresCartelaRepository(db).count(), CartelaRowError);
  });
});

// P5-B1 (P-4): the cartelas of one deck, from physical_deck_cartelas joined to physical_cartelas.
describe('cartelas in a deck', () => {
  test('rowToDeckCartela adds the deck id and refuses one that is not a deck id', () => {
    assert.deepEqual(rowToDeckCartela(row(7, { deck_id: 2 })), { number: 7, code: formatCartelaCode(7), registeredAt: '2026-11-15T10:00:00.000Z', registeredBy: 'op-1', deckId: 2 });
    assert.equal(rowToDeckCartela(row(7, { deck_id: '3' })).deckId, 3);
    for (const bad of [0, -1, 1.5, null, 'x']) assert.throws(() => rowToDeckCartela(row(7, { deck_id: bad })), CartelaRowError, String(bad));
  });

  test('findInDeck: the deck id and the sorted numbers as parameters, ordered by number; no numbers sends nothing', async () => {
    const { db, calls } = scripted(() => res([row(3, { deck_id: 2 }), row(8, { deck_id: 2 })]));
    const repo = new PostgresCartelaRepository(db);
    assert.deepEqual((await repo.findInDeck(2, [8, 3])).map((c) => [c.number, c.deckId]), [[3, 2], [8, 2]]);
    assert.deepEqual(calls[0]?.values, [2, [3, 8]]);
    assert.match(calls[0]!.text, /FROM physical_deck_cartelas d/);
    assert.match(calls[0]!.text, /WHERE d\.deck_id = \$1 AND d\.number = ANY \(\$2::smallint\[\]\) ORDER BY d\.number$/);
    assert.deepEqual(await repo.findInDeck(2, []), []);
    assert.equal(calls.length, 1);
    await assert.rejects(repo.findInDeck(2, [3, 3]), RangeError);
  });

  test('listInDeck orders by number; countInDeck counts physical_deck_cartelas of that deck only', async () => {
    const { db, calls } = scripted((t) => (t.includes('count(*)') ? res([{ n: 12 }]) : res([row(1, { deck_id: 4 })])));
    const repo = new PostgresCartelaRepository(db);
    assert.deepEqual((await repo.listInDeck(4)).map((c) => c.deckId), [4]);
    assert.match(calls[0]!.text, /WHERE d\.deck_id = \$1 ORDER BY d\.number$/);
    assert.deepEqual(calls[0]?.values, [4]);
    assert.equal(await repo.countInDeck(4), 12);
    assert.deepEqual(calls[1], { text: 'SELECT count(*)::int AS n FROM physical_deck_cartelas WHERE deck_id = $1', values: [4] });
    const bad = scripted(() => res([{ n: -1 }]));
    await assert.rejects(new PostgresCartelaRepository(bad.db).countInDeck(4), CartelaRowError);
  });
});
