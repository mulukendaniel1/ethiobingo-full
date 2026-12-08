// Guard rails for tests that talk to a real PostgreSQL server.
// A test database is used ONLY when PHYSICAL_TEST_DATABASE_URL passes loadTestDatabaseUrl():
// loopback host, port 5434, database name physical*_test. Every test then works inside its own
// throw-away schema, so even a mistake cannot touch a table that already exists.
import { test } from 'node:test';
import { randomBytes, randomInt } from 'node:crypto';
import { PG_TEST_PORT, loadTestDatabaseUrl, type PostgresTarget } from '../../src/config.ts';
import { DEFAULT_LOCK_KEY, runMigrations } from '../../src/db/migrate.ts';
import type { SqlPool } from '../../src/db/pgTypes.ts';
import { createPhysicalPool, validateConnection } from '../../src/db/postgres.ts';

export const pgConfigured = Boolean(process.env['PHYSICAL_TEST_DATABASE_URL']?.trim());
export const pgRequired = process.env['PHYSICAL_REQUIRE_PG_TESTS'] === '1';
// Passed to describe(..., { skip }). A skipped test is reported as skipped, never as passed.
export const PG_SKIP: string | false = pgConfigured ? false : 'PHYSICAL_TEST_DATABASE_URL is not set: no PostgreSQL test database';

// One test that is SKIPPED (and counted as skipped in the summary) when no test database is configured.
export const pgTest = (name: string, fn: () => Promise<void>) => test(name, { skip: PG_SKIP }, fn);

const SCHEMA_RE = /^pt_[0-9a-f]{12}$/;

export interface FreshSchema {
  readonly schema: string;
  readonly pool: SqlPool;
  readonly lockKey: readonly [number, number]; // unique per schema so parallel test files never wait on each other
  makePool(max: number): SqlPool; // another independent pool on the same schema (a second "process")
}

export class TestDb {
  readonly target: PostgresTarget & { readonly url: string };
  readonly #admin: SqlPool;
  readonly #schemas: string[] = [];
  readonly #pools: SqlPool[] = [];

  private constructor(target: PostgresTarget & { readonly url: string }, admin: SqlPool) {
    this.target = target;
    this.#admin = admin;
  }

  static async open(): Promise<TestDb> {
    const target = loadTestDatabaseUrl(process.env);
    if (!target) throw new Error('PHYSICAL_TEST_DATABASE_URL is not set');
    const admin = createPhysicalPool({ url: target.url, max: 2, applicationName: 'physical_test_admin' });
    try {
      const info = await validateConnection(admin, { database: target.database, port: PG_TEST_PORT });
      if (!info.database.endsWith('_test')) throw new Error('the connected database name does not end with _test');
    } catch (err) {
      await admin.end().catch(() => undefined);
      throw err;
    }
    return new TestDb(target, admin);
  }

  async fresh(opts: { poolMax?: number; migrate?: boolean } = {}): Promise<FreshSchema> {
    const schema = `pt_${randomBytes(6).toString('hex')}`;
    if (!SCHEMA_RE.test(schema)) throw new Error('bad schema name');
    await this.#admin.query(`CREATE SCHEMA ${schema}`);
    this.#schemas.push(schema);
    const makePool = (max: number): SqlPool => {
      const p = createPhysicalPool({ url: this.target.url, max, searchPath: schema, applicationName: 'physical_test' });
      this.#pools.push(p);
      return p;
    };
    const pool = makePool(opts.poolMax ?? 5);
    const lockKey = [DEFAULT_LOCK_KEY[0], randomInt(1, 2 ** 31 - 1)] as const;
    if (opts.migrate !== false) await runMigrations(pool, { lockKey });
    return { schema, pool, lockKey, makePool };
  }

  async close(): Promise<void> {
    for (const p of this.#pools) await p.end().catch(() => undefined);
    for (const s of this.#schemas) {
      if (SCHEMA_RE.test(s)) await this.#admin.query(`DROP SCHEMA IF EXISTS ${s} CASCADE`).catch(() => undefined);
    }
    await this.#admin.end().catch(() => undefined);
  }
}
