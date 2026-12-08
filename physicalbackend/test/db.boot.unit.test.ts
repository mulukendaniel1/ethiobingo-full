import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { StartupError, bootPostgres, type PostgresBootConfig } from '../src/db/bootPostgres.ts';
import type { SqlClient, SqlPool, SqlResult } from '../src/db/pgTypes.ts';
import { MIN_SERVER_VERSION_NUM, PostgresGuardError, validateConnection, type PoolOptions } from '../src/db/postgres.ts';

const USER = `u${randomBytes(4).toString('hex')}`;
const PASS = randomBytes(10).toString('hex');
const SECRET = randomBytes(36).toString('base64url');
const URL_OK = `postgres://${USER}:${PASS}@localhost:5432/physical_bingo`;

const cfg = (over: Partial<PostgresBootConfig> = {}): PostgresBootConfig => ({
  databaseUrl: URL_OK,
  databasePoolMax: 3,
  auditSecret: SECRET,
  nodeEnv: 'test',
  ...over,
});

// A pool that answers only the connection check. Anything else fails the test, so nothing runs past a refused connection.
class StubPool implements SqlPool {
  queries: string[] = [];
  ended = 0;
  readonly db: string;
  readonly version: number;
  readonly encoding: unknown;
  constructor(db: string, version = 170000, encoding: unknown = 'UTF8') {
    this.db = db;
    this.version = version;
    this.encoding = encoding;
  }
  async query(text: string): Promise<SqlResult> {
    this.queries.push(text);
    if (text.includes('current_database()')) {
      return { rows: [{ db: this.db, usr: 'u', ver: this.version, enc: this.encoding, port: 5432 }], rowCount: 1 };
    }
    throw new Error('unexpected query after a refused connection check');
  }
  async connect(): Promise<SqlClient> {
    throw new Error('unexpected connect after a refused connection check');
  }
  async end(): Promise<void> {
    this.ended++;
  }
}

describe('bootPostgres: refusals that need no database', () => {
  test('no PHYSICAL_DATABASE_URL: refuses, names the variable, says there is no MongoDB fallback, creates no pool', async () => {
    let created = 0;
    await assert.rejects(
      bootPostgres(cfg({ databaseUrl: null }), { createPool: () => (created++, new StubPool('x')) }),
      (e: unknown) => e instanceof StartupError && /PHYSICAL_DATABASE_URL/.test(e.message) && /no MongoDB fallback/.test(e.message),
    );
    assert.equal(created, 0);
  });
  test('an invalid URL is refused before any pool is created, and the message does not repeat the URL', async () => {
    let created = 0;
    await assert.rejects(
      bootPostgres(cfg({ databaseUrl: `postgres://${USER}:${PASS}@localhost:5432/bingo_online` }), { createPool: () => (created++, new StubPool('x')) }),
      (e: unknown) => e instanceof StartupError && !e.message.includes(PASS) && !e.message.includes(USER),
    );
    assert.equal(created, 0);
  });
  test('connected to a database other than the one in the URL: refuses and closes the pool', async () => {
    const pool = new StubPool('physical_other');
    await assert.rejects(bootPostgres(cfg(), { createPool: () => pool }), PostgresGuardError);
    assert.equal(pool.ended, 1);
    assert.equal(pool.queries.length, 1, 'nothing ran after the failed check');
  });
  test('connected to a database whose name does not start with physical: refuses', async () => {
    const pool = new StubPool('bingo_online');
    await assert.rejects(bootPostgres(cfg(), { createPool: () => pool }), PostgresGuardError);
    assert.equal(pool.ended, 1);
  });
  test('a server older than PostgreSQL 17 is refused before anything else runs', async () => {
    for (const v of [130000, 140000, 160000, 169999]) {
      const pool = new StubPool('physical_bingo', v);
      await assert.rejects(bootPostgres(cfg(), { createPool: () => pool }), (e: unknown) => e instanceof PostgresGuardError && /too old/.test(e.message) && e.message.includes('170000'));
      assert.equal(pool.ended, 1);
      assert.equal(pool.queries.length, 1, 'no migration ran');
    }
  });
  test('a database whose encoding is not UTF8 is refused before anything else runs', async () => {
    for (const enc of ['SQL_ASCII', 'LATIN1', 'WIN1252', 'utf8', '', null, 42]) {
      const pool = new StubPool('physical_bingo', 180006, enc);
      await assert.rejects(bootPostgres(cfg(), { createPool: () => pool }), (e: unknown) => e instanceof PostgresGuardError && /encoding/.test(e.message) && /UTF8/.test(e.message));
      assert.equal(pool.ended, 1);
      assert.equal(pool.queries.length, 1, 'no migration ran');
    }
  });
  test('PostgreSQL 17 and 18 on UTF8 pass the connection check (boot then goes on to the migrations)', async () => {
    for (const v of [170000, 170006, 180006]) {
      const pool = new StubPool('physical_bingo', v);
      // The stub refuses every connect(), first the instance lock's (Stage 4G): reaching it means the connection check passed.
      await assert.rejects(bootPostgres(cfg(), { createPool: () => pool }), /unexpected connect/);
    }
  });
  test('the pool is created with the URL and the configured size', async () => {
    let seen: PoolOptions | null = null;
    const pool = new StubPool('physical_other');
    await assert.rejects(bootPostgres(cfg({ databasePoolMax: 7 }), { createPool: (o) => ((seen = o), pool) }));
    assert.equal(seen!.max, 7);
    assert.equal(seen!.url, URL_OK);
  });
});

describe('validateConnection: version floor and encoding', () => {
  test('the floor is PostgreSQL 17 and a caller can raise it but never lower it', async () => {
    assert.equal(MIN_SERVER_VERSION_NUM, 170000);
    await assert.rejects(validateConnection(new StubPool('physical_bingo', 160000), { database: 'physical_bingo', minVersionNum: 140000 }), /too old/);
    await assert.rejects(validateConnection(new StubPool('physical_bingo', 170000), { database: 'physical_bingo', minVersionNum: 180000 }), /too old/);
    const info = await validateConnection(new StubPool('physical_bingo', 170000), { database: 'physical_bingo', minVersionNum: 140000 });
    assert.equal(info.serverVersionNum, 170000);
    assert.equal(info.serverEncoding, 'UTF8');
  });
  test('a non-number version is refused', async () => {
    for (const v of [Number.NaN, 170000.5]) {
      await assert.rejects(validateConnection(new StubPool('physical_bingo', v), { database: 'physical_bingo' }), /too old/);
    }
  });
  test('an encoding name that is not a plain identifier is not echoed', async () => {
    await assert.rejects(validateConnection(new StubPool('physical_bingo', 170000, 'x<script>'), { database: 'physical_bingo' }), (e: unknown) => {
      assert.ok(e instanceof PostgresGuardError);
      assert.ok(!e.message.includes('script'), e.message);
      assert.match(e.message, /encoding is unknown, need UTF8/);
      return true;
    });
  });
});
