// Stage 4E unit tests: PostgresSalesRepository against a scripted fake. No PostgreSQL needed.
// They prove what the repository sends (labels go through the database functions, never normalized here), that the active sales
// counter is one SELECT, how rows are read back, and that no error carries a player label. Real SQL behavior is in the pg tests.
import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { inspect } from 'node:util';
import {
  CLIENT_REQUEST_ID_RE,
  PostgresActiveSalesCounter,
  PostgresSalesRepository,
  SALE_COLUMNS,
  SaleRowError,
  SaleWriteError,
  cleanSaleError,
  rowToSale,
  type NewSale,
  type SaleStore,
} from '../src/db/salesRepository.ts';
import type { ActiveSalesCounter } from '../src/services/roundService.ts';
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

const LABEL = '  Abebe   Kebede ';
const saleRow = (o: Record<string, unknown> = {}) => ({
  id: 's1',
  round_id: 'r1',
  cartela_number: 12,
  player_label: 'Abebe Kebede',
  player_key: 'abebe kebede',
  price_santim: 1000,
  client_request_id: 'req-0001',
  sold_by: 'op-1',
  sold_at: new Date('2026-11-16T10:00:00.000Z'),
  ...o,
});
const newSale = (o: Partial<NewSale> = {}): NewSale => ({
  id: 's1', roundId: 'r1', cartelaNumber: 12, rawPlayerLabel: LABEL, priceSantim: 1000, clientRequestId: 'req-0001', soldBy: 'op-1', ...o,
});

// A driver error the way pg builds one for a refused insert: the failing row, with the label, is in detail.
function pgError(o: Record<string, unknown> = {}): Error {
  return Object.assign(new Error('new row for relation "physical_sales" violates check constraint "physical_sales_label_3_chars_ck"'), {
    code: '23514',
    severity: 'ERROR',
    constraint: 'physical_sales_label_3_chars_ck',
    table: 'physical_sales',
    schema: 'pt_x',
    detail: 'Failing row contains (s1, r1, 12, Abebe Kebede, abebe kebede, 1000, req-0001, op-1, ...).',
    where: 'SQL function "physical_player_label" Abebe Kebede',
    internalQuery: 'select Abebe Kebede',
    ...o,
  });
}

function assertNoLabel(err: unknown, forms: readonly string[] = ['Abebe', 'abebe', 'Kebede', 'kebede']): void {
  const seen = [String(err), JSON.stringify(err), inspect(err, { depth: 5, showHidden: true }), formatLogLine('error', 'sale failed', { err }), (err as Error).stack ?? ''];
  for (const s of seen) for (const f of forms) assert.ok(!s.includes(f), `label form ${JSON.stringify(f)} leaked: ${s}`);
}

describe('PostgresSalesRepository: statements', () => {
  test('insertSale sends the raw label through physical_player_label in the statement and returns the stored row', async () => {
    const { db, calls } = scripted(() => res([saleRow()]));
    const sale = await new PostgresSalesRepository(db).insertSale(newSale());
    assert.equal(calls.length, 1);
    const c = calls[0]!;
    assert.match(c.text, /^\s*INSERT INTO physical_sales \(id, round_id, cartela_number, player_label, price_santim, client_request_id, sold_by\)/);
    assert.match(c.text, /physical_player_label\(\$4::text\)/);
    assert.ok(c.text.includes(`RETURNING ${SALE_COLUMNS}`));
    assert.doesNotMatch(c.text.split('RETURNING')[0]!, /player_key|sold_at|tx_id/i, 'the generated key and the forced columns are never sent');
    assert.deepEqual(c.values, ['s1', 'r1', 12, LABEL, 1000, 'req-0001', 'op-1'], 'the label is sent exactly as typed');
    assert.equal(sale.playerLabel, 'Abebe Kebede');
    assert.equal(sale.playerKey, 'abebe kebede');
    assert.equal(sale.soldAt, '2026-11-16T10:00:00.000Z');
  });

  test('insertSale refuses a returned row that is not the requested sale, or not exactly one row', async () => {
    for (const rows of [[], [saleRow(), saleRow({ id: 's2' })], [saleRow({ id: 'other' })], [saleRow({ cartela_number: 13 })], [saleRow({ round_id: 'r2' })], [saleRow({ client_request_id: 'req-0002' })]]) {
      const { db } = scripted(() => res(rows));
      await assert.rejects(new PostgresSalesRepository(db).insertSale(newSale()), SaleRowError);
    }
  });

  test('insertSale backstops: bad cartela number or request id are refused before any statement', async () => {
    const { db, calls } = scripted(() => res([saleRow()]));
    const repo = new PostgresSalesRepository(db);
    for (const n of [0, 401, 1.5, Number.NaN]) await assert.rejects(repo.insertSale(newSale({ cartelaNumber: n })), RangeError);
    for (const id of ['short', 'x'.repeat(65), 'has space1', 'semi;colon', '']) await assert.rejects(repo.insertSale(newSale({ clientRequestId: id })), RangeError);
    await assert.rejects(repo.insertSale(newSale({ rawPlayerLabel: 42 as unknown as string })), TypeError);
    assert.equal(calls.length, 0);
  });

  test('every player comparison is done by the database: the key of the raw label is derived inside the statement', async () => {
    const { db, calls } = scripted((t) => (t.includes('EXISTS') ? res([{ known: true }]) : res([{ k: 'abebe kebede' }])));
    const repo = new PostgresSalesRepository(db);
    assert.equal(await repo.hasPlayer('r1', LABEL), true);
    assert.equal(await repo.playerKeyOf(LABEL), 'abebe kebede');
    assert.equal(calls.length, 2);
    assert.match(calls[0]!.text, /player_key = physical_player_key\(physical_player_label\(\$2::text\)\)/);
    assert.deepEqual(calls[0]!.values, ['r1', LABEL]);
    assert.match(calls[1]!.text, /physical_player_key\(physical_player_label\(\$1::text\)\)/);
    assert.deepEqual(calls[1]!.values, [LABEL]);
    for (const c of calls) assert.doesNotMatch(c.text, /lower\(|normalize\(/i, 'no normalization outside the two database functions');
  });

  test('playerKeyOf returns null for a label that normalizes to nothing, and refuses a non-text answer', async () => {
    assert.equal(await new PostgresSalesRepository(scripted(() => res([{ k: null }])).db).playerKeyOf('   '), null);
    await assert.rejects(new PostgresSalesRepository(scripted(() => res([{ k: 5 }])).db).playerKeyOf('a'), SaleRowError);
  });

  test('hasPlayer refuses an answer that is not a boolean', async () => {
    for (const rows of [[], [{ known: 't' }], [{ known: null }]]) {
      await assert.rejects(new PostgresSalesRepository(scripted(() => res(rows)).db).hasPlayer('r1', 'a'), SaleRowError);
    }
  });

  test('lookups by request id and by cartela are scoped to the round and select SALE_COLUMNS', async () => {
    const { db, calls } = scripted(() => res([saleRow()]));
    const repo = new PostgresSalesRepository(db);
    assert.equal((await repo.findByRequestId('r1', 'req-0001'))?.id, 's1');
    assert.equal((await repo.findActiveByCartela('r1', 12))?.id, 's1');
    assert.equal(calls[0]!.text, `SELECT ${SALE_COLUMNS} FROM physical_sales WHERE round_id = $1 AND client_request_id = $2`);
    assert.deepEqual(calls[0]!.values, ['r1', 'req-0001']);
    assert.equal(calls[1]!.text, `SELECT ${SALE_COLUMNS} FROM physical_sales WHERE round_id = $1 AND cartela_number = $2`);
    assert.deepEqual(calls[1]!.values, ['r1', 12]);
    const none = new PostgresSalesRepository(scripted(() => res([])).db);
    assert.equal(await none.findByRequestId('r1', 'req-0001'), null);
    assert.equal(await none.findActiveByCartela('r1', 12), null);
    await assert.rejects(repo.findByRequestId('r1', 'bad'), RangeError);
    await assert.rejects(repo.findActiveByCartela('r1', 0), RangeError);
  });

  test('distinctPlayers, count and list are scoped to the round', async () => {
    const { db, calls } = scripted((t) => (t.startsWith('SELECT count') ? res([{ n: 3 }]) : res([saleRow(), saleRow({ id: 's2', cartela_number: 13 })])));
    const repo = new PostgresSalesRepository(db);
    assert.equal(await repo.distinctPlayers('r1'), 3);
    assert.equal(await repo.count('r1'), 3);
    assert.deepEqual((await repo.list('r1')).map((s) => s.id), ['s1', 's2']);
    assert.equal(calls[0]!.text, 'SELECT count(DISTINCT player_key)::int AS n FROM physical_sales WHERE round_id = $1');
    assert.equal(calls[1]!.text, 'SELECT count(*)::int AS n FROM physical_sales WHERE round_id = $1');
    assert.equal(calls[2]!.text, `SELECT ${SALE_COLUMNS} FROM physical_sales WHERE round_id = $1 ORDER BY sold_at, id`);
    for (const c of calls) assert.deepEqual(c.values, ['r1']);
  });

  test('counts must be whole, non-negative, safe integers', async () => {
    for (const n of [-1, 1.5, 'x', null, undefined, '9007199254740993']) {
      const repo = new PostgresSalesRepository(scripted(() => res([{ n }])).db);
      await assert.rejects(repo.count('r1'), SaleRowError);
      await assert.rejects(repo.distinctPlayers('r1'), SaleRowError);
    }
    assert.equal(await new PostgresSalesRepository(scripted(() => res([{ n: '4' }])).db).count('r1'), 4, 'an integer sent as a string is read');
  });

  test('the repository satisfies the SaleStore contract', () => {
    const store: SaleStore = new PostgresSalesRepository(scripted().db);
    assert.ok(store);
  });
});

describe('PostgresActiveSalesCounter: a read-only PostgreSQL query', () => {
  test('is an ActiveSalesCounter and sends exactly one SELECT on the connection it is given', async () => {
    const counter: ActiveSalesCounter = new PostgresActiveSalesCounter();
    const { db, calls } = scripted(() => res([{ n: 2 }]));
    assert.equal(await counter.countActiveSales(db, 'r1'), 2);
    assert.equal(calls.length, 1);
    assert.match(calls[0]!.text, /^SELECT\b/);
    assert.doesNotMatch(calls[0]!.text, /\b(INSERT|UPDATE|DELETE|FOR UPDATE|FOR SHARE)\b|;/i);
    assert.deepEqual(calls[0]!.values, ['r1']);
  });

  test('works through a SELECT-only view: it would be refused if it sent anything else', async () => {
    const { db: inner } = scripted(() => res([{ n: 0 }]));
    const selectOnly: SqlQueryable = { query: (t, v) => (/^\s*SELECT\b/i.test(t) ? inner.query(t, v) : Promise.reject(new Error('not read-only'))) };
    assert.equal(await new PostgresActiveSalesCounter().countActiveSales(selectOnly, 'r1'), 0);
  });

  test('refuses a count that is not a whole non-negative number', async () => {
    for (const n of [-1, 0.5, 'many', null]) {
      await assert.rejects(new PostgresActiveSalesCounter().countActiveSales(scripted(() => res([{ n }])).db, 'r1'), SaleRowError);
    }
    await assert.rejects(new PostgresActiveSalesCounter().countActiveSales(scripted(() => res([])).db, 'r1'), SaleRowError);
  });
});

describe('rowToSale: stored rows are checked, never trusted', () => {
  test('maps a good row, including bigint-as-string numbers and a text time', () => {
    const s = rowToSale(saleRow({ cartela_number: '400', price_santim: '2500', sold_at: '2026-11-16T10:00:00Z' }));
    assert.deepEqual(s, {
      id: 's1', roundId: 'r1', cartelaNumber: 400, playerLabel: 'Abebe Kebede', playerKey: 'abebe kebede', priceSantim: 2500,
      clientRequestId: 'req-0001', soldBy: 'op-1', soldAt: '2026-11-16T10:00:00.000Z',
    });
  });

  test('an Ethiopic label of 40 characters is read', () => {
    const label = 'አበበ'.repeat(13) + 'ከ'; // 40 code points
    assert.equal(rowToSale(saleRow({ player_label: label, player_key: label })).playerLabel, label);
  });

  test('refuses malformed rows, and no refusal names the label or the key', () => {
    const bad: Array<Record<string, unknown>> = [
      { id: '' },
      { id: 5 },
      { round_id: null },
      { cartela_number: 0 },
      { cartela_number: 401 },
      { cartela_number: 'x' },
      { price_santim: 0 },
      { price_santim: -5 },
      { price_santim: 1.5 },
      { player_label: '' },
      { player_label: null },
      { player_label: 'Abebe Kebede'.padEnd(41, 'x') },
      { player_key: null },
      { client_request_id: 'short' },
      { client_request_id: null },
      { sold_by: '' },
      { sold_at: 'not a time' },
    ];
    for (const o of bad) {
      assert.throws(() => rowToSale(saleRow(o)), (err: unknown) => {
        assert.ok(err instanceof SaleRowError, inspect(o));
        assertNoLabel(err);
        return true;
      });
    }
  });

  test('the request id rule matches the database CHECK', () => {
    for (const ok of ['abcdefgh', 'A1_-b2C3', 'x'.repeat(64)]) assert.match(ok, CLIENT_REQUEST_ID_RE);
    for (const no of ['abcdefg', 'x'.repeat(65), 'abc def1', 'abcdefgé', 'abcd.efg']) assert.doesNotMatch(no, CLIENT_REQUEST_ID_RE);
  });
});

describe('sale errors never carry a player label', () => {
  test('cleanSaleError keeps the code, constraint, table and a label-free server message, and drops everything else', () => {
    const e = cleanSaleError(pgError(), LABEL);
    assert.ok(e instanceof SaleWriteError);
    assert.equal(e.code, '23514');
    assert.equal(e.constraint, 'physical_sales_label_3_chars_ck');
    assert.equal(e.table, 'physical_sales');
    assert.equal(e.message, 'new row for relation "physical_sales" violates check constraint "physical_sales_label_3_chars_ck"');
    for (const k of ['detail', 'where', 'internalQuery', 'schema', 'severity', 'cause', 'parameters']) assert.ok(!(k in e), k);
    assertNoLabel(e);
  });

  test('a server message that contains the label in any form or case is replaced', () => {
    const forms = [LABEL, 'Abebe Kebede', 'ABEBE KEBEDE', 'abebe   kebede', 'abebe kebede', 'Kebede', 'ABEBE'];
    for (const f of forms) {
      const e = cleanSaleError(pgError({ message: `refused: ${f}` }), LABEL);
      assert.equal(e.message, 'sale refused by the database (SQLSTATE 23514), constraint physical_sales_label_3_chars_ck');
      assertNoLabel(e);
    }
    const nfd = 'Zéna'; // decomposed é
    for (const m of [`x ${nfd} y`, 'x Zéna y']) {
      const e = cleanSaleError(pgError({ message: m }), nfd);
      assert.ok(!e.message.includes('Z'), e.message);
    }
  });

  test('unsafe codes and names are not copied; a non-error value still becomes a SaleWriteError', () => {
    const e = cleanSaleError(pgError({ code: 'Abebe', constraint: 'Abebe Kebede', table: 'x; drop' }), LABEL);
    assert.equal(e.code, null);
    assert.equal(e.constraint, null);
    assert.equal(e.table, null);
    const v = cleanSaleError({ detail: 'Abebe Kebede' }, LABEL);
    assert.ok(v instanceof SaleWriteError);
    assert.equal(v.message, 'sale refused by the database');
    assertNoLabel(v);
  });

  test('a refused insert escapes only as a SaleWriteError without the label', async () => {
    const { db } = scripted(() => Promise.reject(pgError()));
    await assert.rejects(new PostgresSalesRepository(db).insertSale(newSale()), (err: unknown) => {
      assert.ok(err instanceof SaleWriteError);
      assert.equal(err.code, '23514');
      assertNoLabel(err);
      return true;
    });
  });

  test('a unique violation keeps the constraint the service needs and drops the key detail', async () => {
    const dup = pgError({
      message: 'duplicate key value violates unique constraint "physical_sales_cartela_uq"',
      code: '23505',
      constraint: 'physical_sales_cartela_uq',
      detail: 'Key (round_id, cartela_number)=(r1, 12) already exists.',
    });
    await assert.rejects(new PostgresSalesRepository(scripted(() => Promise.reject(dup)).db).insertSale(newSale()), (err: unknown) => {
      assert.ok(err instanceof SaleWriteError);
      assert.equal(err.code, '23505');
      assert.equal(err.constraint, 'physical_sales_cartela_uq');
      assert.ok(!JSON.stringify(err).includes('already exists'));
      return true;
    });
  });

  test('a failed player lookup or key derivation escapes only as a SaleWriteError without the label', async () => {
    const repo = new PostgresSalesRepository(scripted(() => Promise.reject(pgError({ message: 'oops Abebe Kebede', code: '22021' }))).db);
    for (const p of [repo.hasPlayer('r1', LABEL), repo.playerKeyOf(LABEL)]) {
      await assert.rejects(p, (err: unknown) => {
        assert.ok(err instanceof SaleWriteError);
        assertNoLabel(err);
        return true;
      });
    }
  });
});
