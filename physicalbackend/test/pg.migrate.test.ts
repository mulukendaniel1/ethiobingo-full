import { describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { MIGRATIONS_TABLE, MigrationError, checksumOf, loadMigrations, parseMigration, runMigrations } from '../src/db/migrate.ts';
import { PostgresGuardError, validateConnection } from '../src/db/postgres.ts';
import { TestDb, pgConfigured, pgTest } from './helpers/pgTestDb.ts';

const m = (file: string, sql: string) => parseMigration(file, sql);
let db: TestDb;

describe('migrations against a real PostgreSQL test database', () => {
  before(async () => {
    if (pgConfigured) db = await TestDb.open();
  });
  after(async () => {
    await db?.close();
  });

  pgTest('connection validation reports the real database, port and a supported server version', async () => {
    const f = await db.fresh({ migrate: false });
    const info = await validateConnection(f.pool, { database: db.target.database, port: 5434 });
    assert.equal(info.database, db.target.database);
    assert.ok(info.serverVersionNum >= 170000, 'PostgreSQL 17 or newer');
    assert.equal(info.serverEncoding, 'UTF8');
    const real = (await f.pool.query(`SELECT current_setting('server_encoding') AS e, (SELECT pg_encoding_to_char(encoding) FROM pg_database WHERE datname = current_database()) AS d`)).rows[0];
    assert.deepEqual(real, { e: 'UTF8', d: 'UTF8' }, 'server_encoding is the encoding of the connected database');
    await assert.rejects(validateConnection(f.pool, { database: 'physical_other' }), PostgresGuardError);
    await assert.rejects(validateConnection(f.pool, { database: db.target.database, port: 5999 }), PostgresGuardError);
    await assert.rejects(validateConnection(f.pool, { database: db.target.database, minVersionNum: 990000 }), PostgresGuardError);
  });

  pgTest('the shipped migrations apply, are recorded with their checksums, and a second run is a no-op', async () => {
    const f = await db.fresh({ migrate: false });
    const shipped = loadMigrations();
    const first = await runMigrations(f.pool, { lockKey: f.lockKey });
    assert.deepEqual(first.applied, shipped.map((x) => x.id));
    const rows = (await f.pool.query(`SELECT id, name, checksum FROM ${MIGRATIONS_TABLE} ORDER BY id`)).rows;
    assert.deepEqual(rows.map((r) => r['checksum']), shipped.map((x) => x.checksum));
    const second = await runMigrations(f.pool, { lockKey: f.lockKey });
    assert.deepEqual(second.applied, []);
    const t = await f.pool.query(`SELECT to_regclass('physical_audit') AS t`);
    assert.notEqual(t.rows[0]?.['t'], null);
  });

  pgTest('works with a pool of size 1 (no second connection needed)', async () => {
    const f = await db.fresh({ migrate: false, poolMax: 1 });
    const r = await runMigrations(f.pool, { lockKey: f.lockKey, migrations: [m('0001_a.sql', 'CREATE TABLE a (x int);')] });
    assert.deepEqual(r.applied, ['0001']);
  });

  pgTest('an edited applied migration stops the run and nothing new is applied', async () => {
    const f = await db.fresh({ migrate: false });
    const base = [m('0001_a.sql', 'CREATE TABLE a (x int);')];
    await runMigrations(f.pool, { lockKey: f.lockKey, migrations: base });
    const edited = [m('0001_a.sql', 'CREATE TABLE a (x int, y int);'), m('0002_b.sql', 'CREATE TABLE b (x int);')];
    await assert.rejects(runMigrations(f.pool, { lockKey: f.lockKey, migrations: edited }), /changed after it was applied/);
    assert.equal((await f.pool.query(`SELECT to_regclass('b') AS t`)).rows[0]?.['t'], null);
  });

  pgTest('CRLF and LF copies of one file have the same checksum, so a Windows checkout is accepted', async () => {
    const f = await db.fresh({ migrate: false });
    const sql = 'CREATE TABLE a (x int);\nCREATE TABLE b (x int);\n';
    await runMigrations(f.pool, { lockKey: f.lockKey, migrations: [m('0001_a.sql', sql)] });
    const crlf = m('0001_a.sql', sql.replace(/\n/g, '\r\n'));
    assert.equal(crlf.checksum, checksumOf(sql));
    assert.deepEqual((await runMigrations(f.pool, { lockKey: f.lockKey, migrations: [crlf] })).applied, []);
  });

  pgTest('a missing applied file and an out-of-order new file are refused', async () => {
    const f = await db.fresh({ migrate: false });
    const a = m('0001_a.sql', 'CREATE TABLE a (x int);');
    const c = m('0003_c.sql', 'CREATE TABLE c (x int);');
    await runMigrations(f.pool, { lockKey: f.lockKey, migrations: [a, c] });
    await assert.rejects(runMigrations(f.pool, { lockKey: f.lockKey, migrations: [a] }), /file is missing/);
    await assert.rejects(runMigrations(f.pool, { lockKey: f.lockKey, migrations: [a, m('0002_b.sql', 'CREATE TABLE b (x int);'), c] }), /Renumber/);
  });

  pgTest('a failing migration rolls back everything it did and is not recorded', async () => {
    const f = await db.fresh({ migrate: false });
    const ok = m('0001_ok.sql', 'CREATE TABLE ok (x int);');
    const bad = m('0002_bad.sql', 'CREATE TABLE half (x int);\nINSERT INTO no_such_table VALUES (1);');
    await assert.rejects(runMigrations(f.pool, { lockKey: f.lockKey, migrations: [ok, bad] }), (e: unknown) => {
      assert.ok(e instanceof MigrationError);
      assert.match(e.message, /0002.*rolled back/);
      return true;
    });
    assert.equal((await f.pool.query(`SELECT to_regclass('half') AS t`)).rows[0]?.['t'], null, 'the half-done table must be gone');
    assert.notEqual((await f.pool.query(`SELECT to_regclass('ok') AS t`)).rows[0]?.['t'], null, 'the earlier migration stays');
    const ids = (await f.pool.query(`SELECT id FROM ${MIGRATIONS_TABLE}`)).rows.map((r) => r['id']);
    assert.deepEqual(ids, ['0001']);
    // the failed migration can be fixed (it was never recorded) and then applied
    const fixed = m('0002_bad.sql', 'CREATE TABLE half (x int);');
    assert.deepEqual((await runMigrations(f.pool, { lockKey: f.lockKey, migrations: [ok, fixed] })).applied, ['0002']);
  });

  pgTest('four runners started at once apply each migration exactly once and none fails', async () => {
    const f = await db.fresh({ migrate: false });
    const migrations = [m('0001_a.sql', 'CREATE TABLE a (x int);'), m('0002_b.sql', 'CREATE TABLE b (x int);')];
    const pools = [f.pool, f.makePool(2), f.makePool(2), f.makePool(2)];
    const results = await Promise.all(pools.map((p) => runMigrations(p, { lockKey: f.lockKey, migrations })));
    const appliedTotal = results.flatMap((r) => r.applied);
    assert.deepEqual([...appliedTotal].sort(), ['0001', '0002']);
    assert.equal((await f.pool.query(`SELECT count(*)::int AS n FROM ${MIGRATIONS_TABLE}`)).rows[0]?.['n'], 2);
  });

  pgTest('a runner gives up with a clear error while another session holds the lock, and works after it is released', async () => {
    const f = await db.fresh({ migrate: false });
    const holder = await f.makePool(1).connect();
    await holder.query('SELECT pg_advisory_lock($1::int, $2::int)', [f.lockKey[0], f.lockKey[1]]);
    try {
      await assert.rejects(
        runMigrations(f.pool, { lockKey: f.lockKey, lockTimeoutMs: 300, lockPollMs: 20, migrations: [m('0001_a.sql', 'CREATE TABLE a (x int);')] }),
        /migration lock/,
      );
    } finally {
      await holder.query('SELECT pg_advisory_unlock($1::int, $2::int)', [f.lockKey[0], f.lockKey[1]]);
      holder.release();
    }
    const r = await runMigrations(f.pool, { lockKey: f.lockKey, migrations: [m('0001_a.sql', 'CREATE TABLE a (x int);')] });
    assert.deepEqual(r.applied, ['0001']);
  });

  pgTest('the migration lock is released after a failed run', async () => {
    const f = await db.fresh({ migrate: false });
    await assert.rejects(runMigrations(f.pool, { lockKey: f.lockKey, migrations: [m('0001_bad.sql', 'THIS IS NOT SQL;')] }), MigrationError);
    const r = await runMigrations(f.pool, { lockKey: f.lockKey, lockTimeoutMs: 500, migrations: [m('0001_bad.sql', 'CREATE TABLE fixed (x int);')] });
    assert.deepEqual(r.applied, ['0001']);
  });
});
