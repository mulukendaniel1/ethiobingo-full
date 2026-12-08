// Stage 4G Checkpoint A: the read-only snapshot runner (src/db/readSnapshot.ts) against a real PostgreSQL test database, plus its
// statement guard and connection handling with fakes. Proves: one REPEATABLE READ READ ONLY transaction; changes committed by another
// connection stay invisible to an open snapshot; writes are refused by PostgreSQL (25006); nothing is audited; the connection is
// released (or destroyed when its state is unknown) on success and on every failure.
import { describe, before, after, test } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { UnitOfWork, TxDatabaseError } from '../src/db/unitOfWork.ts';
import type { SqlClient, SqlPool, SqlQueryable, SqlResult } from '../src/db/pgTypes.ts';
import { readSnapshot, assertSnapshotStatement, SnapshotStatementError } from '../src/db/readSnapshot.ts';
import { CartelaService } from '../src/services/cartelaService.ts';
import { TestDb, pgConfigured, pgTest, type FreshSchema } from './helpers/pgTestDb.ts';
import { useGameFixture } from './helpers/gameFixture.ts';

const SECRET = randomBytes(36).toString('base64url');
let db: TestDb;
// P5-B1: every schema gets an active deck first (test/helpers/gameFixture.ts), so rounds can be created and cartelas registered.
const fresh = async (max = 1): Promise<FreshSchema> => {
  const f = await db.fresh({ poolMax: max });
  await useGameFixture(f, { auditSecret: SECRET });
  return f;
};
const register = (pool: SqlPool, list: string) => new CartelaService({ uow: new UnitOfWork({ pool, auditSecret: SECRET }), db: pool }).registerList({ actorId: 'admin-1', list });
const n = async (q: SqlQueryable, sql: string) => Number((await q.query(sql)).rows[0]?.['n']);
const within = <T>(p: Promise<T>, ms: number, what: string) =>
  Promise.race([p, new Promise<never>((_, rej) => setTimeout(() => rej(new Error(`timed out after ${ms} ms: ${what}`)), ms))]);

async function refusal(p: Promise<unknown>): Promise<unknown> {
  try {
    await p;
  } catch (err) {
    return err;
  }
  assert.fail('expected a refusal');
}

// A pool whose connections record what they send and how they are released.
function recording(inner: SqlPool): { pool: SqlPool; sent: string[]; released: Array<boolean | Error | undefined> } {
  const sent: string[] = [];
  const released: Array<boolean | Error | undefined> = [];
  const pool: SqlPool = {
    query: (t, v) => inner.query(t, v),
    connect: async () => {
      const c = await inner.connect();
      return {
        query: (t: string, v?: unknown[]) => {
          sent.push(t.trim().replace(/\s+/g, ' '));
          return c.query(t, v);
        },
        release: (d?: boolean | Error) => {
          released.push(d);
          c.release(d);
        },
      };
    },
    end: () => inner.end(),
  };
  return { pool, sent, released };
}

describe('readSnapshot against a real PostgreSQL test database', () => {
  before(async () => {
    if (pgConfigured) db = await TestDb.open();
  });
  after(async () => {
    await db?.close();
  });

  pgTest('one REPEATABLE READ READ ONLY transaction: BEGIN, the queries, COMMIT; no audit record; the connection goes back', async () => {
    const f = await fresh();
    await register(f.pool, '1-3');
    const auditBefore = await n(f.pool, 'SELECT count(*)::int AS n FROM physical_audit');
    const rec = recording(f.pool);
    const out = await readSnapshot(rec.pool, async (q) => ({
      iso: (await q.query('SHOW transaction_isolation')).rows[0]?.['transaction_isolation'],
      ro: (await q.query('SHOW transaction_read_only')).rows[0]?.['transaction_read_only'],
      cartelas: await n(q, 'SELECT count(*)::int AS n FROM physical_cartelas'),
    }));
    assert.deepEqual(out, { iso: 'repeatable read', ro: 'on', cartelas: 3 });
    assert.deepEqual([rec.sent[0], rec.sent.at(-1)], ['BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY', 'COMMIT']);
    assert.deepEqual(rec.released, [false]);
    assert.equal(await n(f.pool, 'SELECT count(*)::int AS n FROM physical_audit'), auditBefore, 'nothing audited');
    await f.pool.end();
  });

  pgTest('changes another connection commits after the first query stay invisible to the open snapshot; a new snapshot sees them', async () => {
    const f = await fresh(1);
    const writer = f.makePool(2);
    await register(f.pool, '1-5');
    const seen = await readSnapshot(f.pool, async (q) => {
      const first = await n(q, 'SELECT count(*)::int AS n FROM physical_cartelas');
      const auditsFirst = await n(q, 'SELECT count(*)::int AS n FROM physical_audit');
      await register(writer, '6-10'); // committed by another connection while the snapshot is open
      const audits = await n(q, 'SELECT count(*)::int AS n FROM physical_audit');
      const again = await n(q, 'SELECT count(*)::int AS n FROM physical_cartelas');
      const outside = await n(writer, 'SELECT count(*)::int AS n FROM physical_cartelas');
      return { first, again, audits, auditsFirst, outside };
    });
    assert.equal(seen.first, 5);
    assert.equal(seen.again, 5, 'the open snapshot does not see the new rows');
    assert.equal(seen.outside, 10, 'they are committed');
    assert.equal(seen.audits, seen.auditsFirst, 'nor the new audit records');
    assert.equal(await readSnapshot(f.pool, (q) => n(q, 'SELECT count(*)::int AS n FROM physical_cartelas')), 10);
    await writer.end();
    await f.pool.end();
  });

  pgTest('statements that write anyway are refused by PostgreSQL with 25006 and nothing changes', async () => {
    const f = await fresh();
    await register(f.pool, '1-2');
    const writes = [
      `WITH x AS (INSERT INTO physical_cartelas (number, printed_code, registered_by) VALUES (9, physical_cartela_code(9), 'admin-1') RETURNING 1) SELECT count(*) FROM x`,
      `WITH x AS (DELETE FROM physical_cartelas RETURNING 1) SELECT count(*) FROM x`,
      `SELECT number FROM physical_cartelas FOR UPDATE`,
      `SELECT nextval(pg_get_serial_sequence('physical_rounds', 'round_number'))`,
    ];
    for (const sql of writes) {
      const e = await refusal(readSnapshot(f.pool, (q) => q.query(sql)));
      assert.ok(e instanceof TxDatabaseError, String(e));
      assert.equal(e.code, '25006', sql);
    }
    assert.equal(await n(f.pool, 'SELECT count(*)::int AS n FROM physical_cartelas'), 2);
    await f.pool.end();
  });

  pgTest('the statement guard refuses before anything reaches the server: writes, DDL, transaction control, several statements', async () => {
    const f = await fresh();
    const rec = recording(f.pool);
    const refused = [
      `INSERT INTO physical_cartelas (number) VALUES (1)`, `UPDATE physical_rounds SET state = 'x'`, `DELETE FROM physical_audit`,
      `CREATE TABLE physical_x (a int)`, `COMMIT`, `ROLLBACK`, `BEGIN`, `SAVEPOINT s`, `SELECT 1; DELETE FROM physical_audit`,
      `SET TRANSACTION READ WRITE`, `SELECT 1 /* COMMIT */`, ``, `   `,
    ];
    for (const sql of refused) {
      const e = await refusal(readSnapshot(rec.pool, (q) => q.query(sql)));
      assert.ok(e instanceof SnapshotStatementError, `${sql}: ${String(e)}`);
    }
    assert.ok(rec.sent.every((t) => t === 'BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY' || t === 'ROLLBACK'), rec.sent.join(' | '));
    assert.ok(rec.released.every((d) => d === false));
    await f.pool.end();
  });

  pgTest('the connection is released after a callback error, a database error and a guard error; a pool of 1 keeps working', async () => {
    const f = await fresh(1);
    const rec = recording(f.pool);
    let pid = 0;
    const fails: Array<(q: SqlQueryable) => Promise<unknown>> = [
      async (q) => {
        pid = Number((await q.query('SELECT pg_backend_pid() AS pid')).rows[0]?.['pid']);
        throw new Error('callback failed on purpose');
      },
      (q) => q.query('SELECT * FROM physical_no_such_table'),
      (q) => q.query('SELECT 1 / 0'),
      (q) => q.query('INSERT INTO physical_cartelas DEFAULT VALUES'),
    ];
    for (const fn of fails) await within(refusal(readSnapshot(rec.pool, fn)), 3000, 'a snapshot on a pool of 1');
    assert.deepEqual(rec.released, [false, false, false, false], 'released, not destroyed: the session was rolled back cleanly');
    assert.equal(await within(readSnapshot(f.pool, (q) => n(q, 'SELECT 7 AS n')), 3000, 'next snapshot'), 7);
    const state = (await f.makePool(1).query(`SELECT state FROM pg_stat_activity WHERE pid = $1`, [pid])).rows[0]?.['state'];
    assert.equal(state, 'idle', 'not left idle in transaction');
    await f.pool.end();
  });

  pgTest('the handle is closed once the callback returns', async () => {
    const f = await fresh();
    let kept = null as SqlQueryable | null;
    await readSnapshot(f.pool, async (q) => {
      kept = q;
    });
    const e = await refusal(kept!.query('SELECT 1'));
    assert.ok(e instanceof SnapshotStatementError);
    assert.match((e as Error).message, /closed/);
    await f.pool.end();
  });
});

describe('readSnapshot with fakes', () => {
  const ok: SqlResult = { rows: [], rowCount: 0 };
  function fakePool(onQuery: (t: string) => Promise<SqlResult>): { pool: SqlPool; released: Array<boolean | Error | undefined> } {
    const released: Array<boolean | Error | undefined> = [];
    const client: SqlClient = { query: (t) => onQuery(t), release: (d) => void released.push(d) };
    return { pool: { query: async () => ok, connect: async () => client, end: async () => undefined }, released };
  }

  test('a failed connect is reported and nothing is released', async () => {
    const pool: SqlPool = { query: async () => ok, connect: () => Promise.reject(new Error('no connection')), end: async () => undefined };
    assert.match(String(((await refusal(readSnapshot(pool, async () => 1))) as Error).message), /no connection/);
  });

  test('a failed ROLLBACK destroys the connection', async () => {
    const f = fakePool(async (t) => (t === 'ROLLBACK' ? Promise.reject(new Error('socket gone')) : ok));
    await refusal(readSnapshot(f.pool, async () => {
      throw new Error('boom');
    }));
    assert.deepEqual(f.released, [true]);
  });

  test('a failed BEGIN or COMMIT destroys the connection', async () => {
    for (const bad of ['BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY', 'COMMIT']) {
      const f = fakePool(async (t) => (t === bad ? Promise.reject(new Error('lost')) : ok));
      await refusal(readSnapshot(f.pool, async () => 1));
      assert.deepEqual(f.released, [true], bad);
    }
  });

  test('assertSnapshotStatement allows one SELECT, WITH or SHOW only', () => {
    for (const ok2 of ['SELECT 1', ' select 1 ;', 'WITH a AS (SELECT 1) SELECT * FROM a', 'SHOW server_version']) assertSnapshotStatement(ok2);
    for (const bad of ['', 'INSERT INTO t VALUES (1)', 'SELECT 1; SELECT 2', 'VALUES (1)', 'EXPLAIN SELECT 1', 'SELECT 1 FROM t -- COMMIT', 42]) {
      assert.throws(() => assertSnapshotStatement(bad), SnapshotStatementError, String(bad));
    }
  });
});
