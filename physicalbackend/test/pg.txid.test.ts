// Gate test for migration 0002. The round guard decides "this audit record and this transition belong to my transaction" by comparing
//   audit row system column  xmin            (type xid,  32 bit)
//   current transaction      pg_current_xact_id()  (type xid8, 64 bit: epoch + xid)
// These two types are NOT interchangeable. This file proves, on the server it runs against, exactly which comparison is correct,
// what it does across transactions, savepoints and concurrent sessions, and that the deferred check fires at COMMIT.
// It uses probe tables in a throw-away schema and never touches a real table.
import { describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { TestDb, pgConfigured, pgTest, type FreshSchema } from './helpers/pgTestDb.ts';
import { withTransaction, type SqlQueryable } from '../src/db/pgTypes.ts';

let db: TestDb;

const PROBE_SQL = `
CREATE TABLE physical_probe_audit (round_id text NOT NULL, note text);
CREATE TABLE physical_probe_state (
  id    text PRIMARY KEY,
  tx_id xid8 NOT NULL DEFAULT pg_current_xact_id()
);
-- The transaction id is never trusted from the caller: the database stamps it.
CREATE FUNCTION physical_probe_stamp() RETURNS trigger LANGUAGE plpgsql AS $f$
BEGIN
  NEW.tx_id := pg_current_xact_id();
  RETURN NEW;
END $f$;
CREATE TRIGGER physical_probe_stamp BEFORE INSERT ON physical_probe_state
  FOR EACH ROW EXECUTE FUNCTION physical_probe_stamp();
-- Commit time check: a state row needs an audit row written by THIS transaction.
CREATE FUNCTION physical_probe_check() RETURNS trigger LANGUAGE plpgsql AS $f$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM physical_probe_audit a WHERE a.round_id = NEW.id AND a.xmin = pg_current_xact_id()::xid) THEN
    RAISE EXCEPTION 'probe: no audit record from this transaction for %', NEW.id USING ERRCODE = 'check_violation';
  END IF;
  RETURN NULL;
END $f$;
CREATE CONSTRAINT TRIGGER physical_probe_check AFTER INSERT ON physical_probe_state
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION physical_probe_check();
`;

async function probeSchema(): Promise<FreshSchema> {
  const f = await db.fresh({ migrate: false, poolMax: 4 });
  await f.pool.query(PROBE_SQL);
  return f;
}

const one = async (q: SqlQueryable, sql: string, values?: unknown[]): Promise<Record<string, unknown>> => {
  const r = (await q.query(sql, values)).rows[0];
  assert.ok(r, `no row for: ${sql}`);
  return r;
};

async function failsWith(promise: Promise<unknown>, code: string): Promise<void> {
  await assert.rejects(promise, (err: unknown) => (err as { code?: string }).code === code, `expected SQLSTATE ${code}`);
}

describe('transaction id proof (xid8 against xmin) on a real PostgreSQL test database', () => {
  before(async () => {
    if (pgConfigured) db = await TestDb.open();
  });
  after(async () => {
    await db?.close();
  });

  pgTest('server version is reported, and is 14 or newer', async () => {
    const f = await probeSchema();
    const row = await one(f.pool, `SELECT current_setting('server_version') AS v, current_setting('server_version_num')::int AS n`);
    console.log(`server_version ${String(row['v'])}`); // read this line in the test output: it names the server the proof ran on
    assert.ok(Number(row['n']) >= 140000);
  });

  pgTest('xid8 and xid are different types and cannot be compared directly', async () => {
    const f = await probeSchema();
    await f.pool.query(`INSERT INTO physical_probe_audit VALUES ('r1', 'x')`);
    // No operator exists for xid8 = xid: PostgreSQL refuses (42883). A plain comparison would never be written by accident.
    await failsWith(f.pool.query(`SELECT 1 FROM physical_probe_audit WHERE xmin = pg_current_xact_id()`), '42883');
  });

  pgTest('the cast xid8 to xid keeps the low 32 bits, which is exactly what xmin holds', async () => {
    const f = await probeSchema();
    await withTransaction(f.pool, async (c) => {
      const row = await one(c, `SELECT pg_current_xact_id()::text AS big, pg_current_xact_id()::xid::text AS low`);
      const big = BigInt(String(row['big']));
      assert.equal(big % 4294967296n, BigInt(String(row['low'])), 'cast must equal the xid8 value modulo 2^32');
      // Epoch part: xid8 >> 32. It is 0 on a young cluster, and the comparison must stay correct when it is not.
      assert.ok(big >= 0n);
    });
  });

  pgTest('a row written by this transaction matches, on every statement of the transaction', async () => {
    const f = await probeSchema();
    await withTransaction(f.pool, async (c) => {
      await c.query(`INSERT INTO physical_probe_audit VALUES ('r1', 'a')`);
      await c.query(`INSERT INTO physical_probe_audit VALUES ('r1', 'b')`);
      const row = await one(c, `SELECT count(*)::int AS n, count(*) FILTER (WHERE xmin = pg_current_xact_id()::xid)::int AS mine FROM physical_probe_audit`);
      assert.equal(row['n'], 2);
      assert.equal(row['mine'], 2);
    });
  });

  pgTest('a row from an earlier committed transaction never matches', async () => {
    const f = await probeSchema();
    await f.pool.query(`INSERT INTO physical_probe_audit VALUES ('r1', 'old')`);
    await withTransaction(f.pool, async (c) => {
      const row = await one(c, `SELECT count(*)::int AS n, count(*) FILTER (WHERE xmin = pg_current_xact_id()::xid)::int AS mine FROM physical_probe_audit`);
      assert.equal(row['n'], 1);
      assert.equal(row['mine'], 0);
    });
  });

  pgTest('two transactions on the same pooled connection get different ids', async () => {
    const f = await db.fresh({ migrate: false, poolMax: 1 });
    const ids: string[] = [];
    for (let i = 0; i < 3; i++) {
      await withTransaction(f.pool, async (c) => {
        ids.push(String((await one(c, `SELECT pg_current_xact_id()::text AS x`))['x']));
      });
    }
    assert.equal(new Set(ids).size, 3);
  });

  pgTest('the state row id is stamped by the database, a forged value is replaced', async () => {
    const f = await probeSchema();
    await withTransaction(f.pool, async (c) => {
      await c.query(`INSERT INTO physical_probe_audit VALUES ('r1', 'a')`);
      await c.query(`INSERT INTO physical_probe_state (id, tx_id) VALUES ('r1', '1'::xid8)`);
      const row = await one(c, `SELECT tx_id = pg_current_xact_id() AS ok FROM physical_probe_state WHERE id = 'r1'`);
      assert.equal(row['ok'], true);
    });
  });

  pgTest('commit succeeds when the audit row and the state row share the transaction, in either order', async () => {
    const f = await probeSchema();
    await withTransaction(f.pool, async (c) => {
      await c.query(`INSERT INTO physical_probe_state (id) VALUES ('r1')`); // state first
      await c.query(`INSERT INTO physical_probe_audit VALUES ('r1', 'a')`); // audit second
    });
    await withTransaction(f.pool, async (c) => {
      await c.query(`INSERT INTO physical_probe_audit VALUES ('r2', 'a')`); // audit first
      await c.query(`INSERT INTO physical_probe_state (id) VALUES ('r2')`);
    });
    assert.equal((await one(f.pool, `SELECT count(*)::int AS n FROM physical_probe_state`))['n'], 2);
  });

  pgTest('COMMIT is refused, and nothing is stored, when the audit row is missing', async () => {
    const f = await probeSchema();
    await failsWith(
      withTransaction(f.pool, async (c) => {
        await c.query(`INSERT INTO physical_probe_state (id) VALUES ('r1')`);
      }),
      '23514',
    );
    assert.equal((await one(f.pool, `SELECT count(*)::int AS n FROM physical_probe_state`))['n'], 0);
  });

  pgTest('COMMIT is refused when the only audit row was written by an earlier transaction', async () => {
    const f = await probeSchema();
    await f.pool.query(`INSERT INTO physical_probe_audit VALUES ('r1', 'old')`);
    await failsWith(
      withTransaction(f.pool, async (c) => {
        await c.query(`INSERT INTO physical_probe_state (id) VALUES ('r1')`);
      }),
      '23514',
    );
    assert.equal((await one(f.pool, `SELECT count(*)::int AS n FROM physical_probe_state`))['n'], 0);
  });

  pgTest('an audit row from another open or committed session cannot satisfy the check', async () => {
    const f = await probeSchema();
    const other = await f.pool.connect();
    const mine = await f.pool.connect();
    try {
      await other.query('BEGIN');
      await other.query(`INSERT INTO physical_probe_audit VALUES ('r1', 'other session')`);
      await mine.query('BEGIN');
      await mine.query(`INSERT INTO physical_probe_state (id) VALUES ('r1')`);
      await failsWith(mine.query('COMMIT'), '23514'); // the other row is not even visible yet
      await mine.query('ROLLBACK').catch(() => undefined);
      await other.query('COMMIT'); // now committed, but still not mine
      await mine.query('BEGIN');
      await mine.query(`INSERT INTO physical_probe_state (id) VALUES ('r1')`);
      await failsWith(mine.query('COMMIT'), '23514'); // visible now, different xmin
      await mine.query('ROLLBACK').catch(() => undefined);
    } finally {
      other.release();
      mine.release();
    }
    assert.equal((await one(f.pool, `SELECT count(*)::int AS n FROM physical_probe_state`))['n'], 0);
  });

  pgTest('a savepoint changes xmin, so the check fails closed (the code base must not use savepoints around audit writes)', async () => {
    const f = await probeSchema();
    await failsWith(
      withTransaction(f.pool, async (c) => {
        await c.query('SAVEPOINT s1');
        await c.query(`INSERT INTO physical_probe_audit VALUES ('r1', 'inside savepoint')`);
        await c.query('RELEASE SAVEPOINT s1');
        await c.query(`INSERT INTO physical_probe_state (id) VALUES ('r1')`);
      }),
      '23514',
    );
  });

  pgTest('rows are not mixed up between rounds in one transaction', async () => {
    const f = await probeSchema();
    await failsWith(
      withTransaction(f.pool, async (c) => {
        await c.query(`INSERT INTO physical_probe_audit VALUES ('r1', 'a')`);
        await c.query(`INSERT INTO physical_probe_state (id) VALUES ('r2')`); // audit is for r1 only
      }),
      '23514',
    );
  });
});
