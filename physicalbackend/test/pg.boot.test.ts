import { describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { StartupError, bootPostgres, type PostgresRuntime } from '../src/db/bootPostgres.ts';
import { testInstanceLockKey } from '../src/db/instanceLock.ts';
import { parseMigration } from '../src/db/migrate.ts';
import type { SqlPool } from '../src/db/pgTypes.ts';
import { createPhysicalPool, type PoolOptions } from '../src/db/postgres.ts';
import { PostgresAuditStore } from '../src/db/postgresAuditStore.ts';
import { AuditLog } from '../src/lib/audit.ts';
import { TestDb, pgConfigured, pgTest, type FreshSchema } from './helpers/pgTestDb.ts';

const run = promisify(execFile);
const SECRET = randomBytes(36).toString('base64url');
const OTHER_SECRET = randomBytes(36).toString('base64url');
const CHILD = fileURLToPath(new URL('./helpers/bootChild.ts', import.meta.url));
let db: TestDb;

// What bootPostgres would receive from loadConfig(), pointed at the isolated test database.
const bootConfig = (url: string, over: { auditSecret?: string; databasePoolMax?: number } = {}) => ({
  databaseUrl: url,
  databasePoolMax: over.databasePoolMax ?? 3,
  auditSecret: over.auditSecret ?? SECRET,
  nodeEnv: 'test' as const,
});

// One instance lock key per test schema (D10): restarts in a test reuse it, tests never block each other.
const instanceKeys = new Map<string, readonly [number, number]>();
const instanceKeyOf = (f: FreshSchema) => {
  if (!instanceKeys.has(f.schema)) instanceKeys.set(f.schema, testInstanceLockKey());
  return instanceKeys.get(f.schema)!;
};
const lockHolders = async (f: FreshSchema) => {
  const k = instanceKeyOf(f);
  return Number((await f.pool.query(
    `SELECT count(*)::int AS n FROM pg_locks WHERE locktype = 'advisory' AND granted AND objsubid = 2
       AND classid = ($1::bigint & 4294967295)::oid AND objid = ($2::bigint & 4294967295)::oid`, [k[0], k[1]],
  )).rows[0]?.['n']);
};

// Every pool the boot code creates (the main pool first, then the instance lock's own pool) lands on the schema of this test,
// and is counted so closing can be checked.
function bootIn(f: FreshSchema, over: Parameters<typeof bootConfig>[1] = {}, extra: { migrations?: ReturnType<typeof parseMigration>[] } = {}) {
  const pools: Array<{ pool: SqlPool; ended: () => number }> = [];
  const createPool = (o: PoolOptions): SqlPool => {
    const real = createPhysicalPool({ ...o, searchPath: f.schema });
    let ended = 0;
    const wrapped: SqlPool = { query: (t, v) => real.query(t, v), connect: () => real.connect(), end: async () => (ended++, real.end()) };
    pools.push({ pool: wrapped, ended: () => ended });
    return wrapped;
  };
  const promise = bootPostgres(bootConfig(db.target.url, over), {
    createPool, lockKey: f.lockKey, instanceLockKey: instanceKeyOf(f), ...(extra.migrations ? { migrations: extra.migrations } : {}),
  });
  const allClosed = () => pools.length > 0 && pools.every((p) => p.ended() === 1);
  return { promise, pools, allClosed };
}

const actions = async (f: FreshSchema) => (await new PostgresAuditStore(f.pool).readFrom(1, 1000)).map((r) => r.action);
const verifier = (f: FreshSchema, secret = SECRET) => new AuditLog(new PostgresAuditStore(f.pool), secret);

describe('PostgreSQL start-up and restart (real database)', () => {
  before(async () => {
    if (pgConfigured) db = await TestDb.open();
  });
  after(async () => {
    await db?.close();
  });

  pgTest('first start: migrates an empty database, verifies it, and writes service.started as seq 1', async () => {
    const f = await db.fresh({ migrate: false });
    const { promise } = bootIn(f);
    const pg = await promise;
    assert.deepEqual(pg.migrations.applied, ['0001', '0002', '0003', '0004', '0005', '0006', '0007', '0008', '0009', '0010', '0011', '0012', '0013', '0014', '0015', '0016', '0017', '0018', '0019', '0020']);
    assert.equal(pg.chain.count, 0);
    assert.equal(pg.connection.database, db.target.database);
    assert.deepEqual(await actions(f), ['service.started']);
    const first = (await new PostgresAuditStore(f.pool).readFrom(1, 1))[0]!;
    assert.equal(first.actorId, 'system');
    assert.deepEqual(first.payload, { nodeEnv: 'test', migrationsApplied: ['0001', '0002', '0003', '0004', '0005', '0006', '0007', '0008', '0009', '0010', '0011', '0012', '0013', '0014', '0015', '0016', '0017', '0018', '0019', '0020'], chainRecordsBefore: 0 });
    await pg.stop();
  });

  pgTest('stop writes service.stopped once, even when called twice, closes both pools and releases the instance lock', async () => {
    const f = await db.fresh({ migrate: false });
    const { promise, pools, allClosed } = bootIn(f);
    const pg = await promise;
    assert.equal(pools.length, 2, 'the main pool and the instance lock pool');
    assert.equal(await lockHolders(f), 1);
    await Promise.all([pg.stop(), pg.stop()]);
    await pg.stop();
    assert.deepEqual(await actions(f), ['service.started', 'service.stopped']);
    assert.ok(allClosed(), 'each pool closed exactly once');
    assert.equal(await lockHolders(f), 0, 'the instance lock was released');
  });

  pgTest('restart in the same process: records persist, the chain continues, and nothing is migrated twice', async () => {
    const f = await db.fresh({ migrate: false });
    const one = await bootIn(f).promise;
    for (const n of ['one', 'two', 'three']) await one.audit.append({ actorId: 'op-1', action: `sale.${n}`, payload: { n } });
    await one.stop();
    const anchorAfterFirstRun = await verifier(f).anchor();
    assert.equal(anchorAfterFirstRun?.seq, 5);

    const two = await bootIn(f).promise; // a brand new pool, like a new process
    assert.deepEqual(two.migrations.applied, []);
    assert.equal(two.chain.count, 5);
    assert.deepEqual(await actions(f), ['service.started', 'sale.one', 'sale.two', 'sale.three', 'service.stopped', 'service.started']);
    const all = await new PostgresAuditStore(f.pool).readFrom(1, 100);
    assert.deepEqual(all.map((r) => r.seq), [1, 2, 3, 4, 5, 6]);
    assert.equal(all[5]!.prevHash, all[4]!.hash, 'the new run continues from the last stored hash');
    assert.equal((await verifier(f).verify({ anchor: anchorAfterFirstRun! })).ok, true, 'the anchor taken before the restart still holds');
    assert.deepEqual(all[5]!.payload, { nodeEnv: 'test', migrationsApplied: [], chainRecordsBefore: 5 });
    await two.stop();
  });

  pgTest('restart as two real OS processes: the chain persists across process exits', async () => {
    const f = await db.fresh({ migrate: false });
    const env = {
      ...process.env,
      PT_SCHEMA: f.schema,
      PT_AUDIT_SECRET: SECRET,
      PT_LOCK_A: String(f.lockKey[0]),
      PT_LOCK_B: String(f.lockKey[1]),
      PT_INSTANCE_LOCK_A: String(instanceKeyOf(f)[0]),
      PT_INSTANCE_LOCK_B: String(instanceKeyOf(f)[1]),
    };
    const child = async (appends: number) => {
      const r = await run(process.execPath, [CHILD], { env: { ...env, PT_APPENDS: String(appends) }, timeout: 30_000 });
      return JSON.parse(r.stdout.trim().split('\n').pop()!) as { pid: number; migrationsApplied: string[]; chainBefore: number };
    };
    const a = await child(2);
    const b = await child(2);
    assert.notEqual(a.pid, b.pid, 'two different processes');
    assert.deepEqual(a.migrationsApplied, ['0001', '0002', '0003', '0004', '0005', '0006', '0007', '0008', '0009', '0010', '0011', '0012', '0013', '0014', '0015', '0016', '0017', '0018', '0019', '0020']);
    assert.deepEqual(b.migrationsApplied, []);
    assert.equal(a.chainBefore, 0);
    assert.equal(b.chainBefore, 4);
    assert.deepEqual(await actions(f), [
      'service.started', 'child.work', 'child.work', 'service.stopped',
      'service.started', 'child.work', 'child.work', 'service.stopped',
    ]);
    const v = await verifier(f).verify();
    assert.equal(v.ok, true);
    if (v.ok) assert.equal(v.count, 8);
  });

  pgTest('a different audit secret refuses to start, writes nothing and closes its pool', async () => {
    const f = await db.fresh({ migrate: false });
    await (await bootIn(f).promise).stop();
    const before = (await actions(f)).length;
    const { promise, allClosed } = bootIn(f, { auditSecret: OTHER_SECRET });
    await assert.rejects(promise, (e: unknown) => e instanceof StartupError && /audit chain verification failed at seq 1/.test((e as Error).message));
    assert.equal((await actions(f)).length, before);
    assert.ok(allClosed(), 'both pools closed');
    assert.equal(await lockHolders(f), 0);
  });

  pgTest('a tampered record refuses to start and names the seq', async () => {
    const f = await db.fresh({ migrate: false });
    const one = await bootIn(f).promise;
    await one.audit.append({ actorId: 'op-1', action: 'sale.created', payload: { cartela: 1 } });
    await one.audit.append({ actorId: 'op-1', action: 'sale.created', payload: { cartela: 2 } });
    await one.stop();
    await f.pool.query('ALTER TABLE physical_audit DISABLE TRIGGER USER');
    await f.pool.query(`UPDATE physical_audit SET payload = '{"cartela":999}' WHERE seq = 3`);
    await f.pool.query('ALTER TABLE physical_audit ENABLE TRIGGER USER');
    const { promise, allClosed } = bootIn(f);
    await assert.rejects(promise, (e: unknown) => e instanceof StartupError && /seq 3/.test((e as Error).message));
    assert.ok(allClosed(), 'both pools closed');
    assert.equal((await actions(f)).length, 4, 'no service.started was added on top of a broken chain');
  });

  pgTest('a failing migration stops the start, rolls back, writes no audit record and closes its pool', async () => {
    const f = await db.fresh({ migrate: false });
    const bad = parseMigration('0001_bad.sql', 'CREATE TABLE physical_half (x int);\nTHIS IS NOT SQL;');
    const { promise, allClosed } = bootIn(f, {}, { migrations: [bad] });
    await assert.rejects(promise, /0001.*rolled back/);
    assert.equal((await f.pool.query(`SELECT to_regclass('physical_half') AS t`)).rows[0]?.['t'], null);
    assert.equal((await f.pool.query(`SELECT to_regclass('physical_audit') AS t`)).rows[0]?.['t'], null);
    assert.ok(allClosed(), 'both pools closed');
    assert.equal(await lockHolders(f), 0);
  });

  pgTest('a migration set that never creates physical_audit is refused after the run', async () => {
    const f = await db.fresh({ migrate: false });
    const harmless = parseMigration('0001_other.sql', 'CREATE TABLE physical_other (x int);');
    const { promise, allClosed } = bootIn(f, {}, { migrations: [harmless] });
    await assert.rejects(promise, /physical_audit table is missing/);
    assert.ok(allClosed(), 'both pools closed');
  });

  pgTest('three instances starting at once: exactly one starts; the other two are refused before writing anything (D5, D10)', async () => {
    const f = await db.fresh({ migrate: false });
    const boots = [bootIn(f), bootIn(f), bootIn(f)];
    const out = await Promise.allSettled(boots.map((b) => b.promise));
    const won = out.filter((o): o is PromiseFulfilledResult<PostgresRuntime> => o.status === 'fulfilled');
    assert.equal(won.length, 1, 'exactly one of three starts');
    for (const [i, o] of out.entries()) {
      if (o.status === 'fulfilled') continue;
      assert.ok(o.reason instanceof StartupError, String(o.reason));
      assert.equal(o.reason.message, 'another physical bingo server instance is running (instance lock held)');
      assert.ok(boots[i]!.allClosed(), 'a refused instance closes both of its pools');
    }
    assert.deepEqual(won[0]!.value.migrations.applied, ['0001', '0002', '0003', '0004', '0005', '0006', '0007', '0008', '0009', '0010', '0011', '0012', '0013', '0014', '0015', '0016', '0017', '0018', '0019', '0020']);
    assert.deepEqual(await actions(f), ['service.started'], 'the refused instances wrote nothing');
    await won[0]!.value.stop();
    const next = await bootIn(f).promise; // the lock is free again
    assert.deepEqual(next.migrations.applied, []);
    await next.stop();
    assert.deepEqual(await actions(f), ['service.started', 'service.stopped', 'service.started', 'service.stopped']);
    assert.equal((await verifier(f).verify()).ok, true);
  });

  pgTest('a second instance while one runs: refused at once, before migrating; the running one is not affected', async () => {
    const f = await db.fresh({ migrate: false });
    const first = await bootIn(f).promise;
    const t0 = Date.now();
    const second = bootIn(f);
    await assert.rejects(second.promise, /instance lock held/);
    assert.ok(Date.now() - t0 < 5_000, 'no waiting');
    assert.ok(second.allClosed());
    await first.audit.append({ actorId: 'op-1', action: 'sale.created' });
    await first.uow.run(async (tx) => {
      await tx.audit.append({ actorId: 'op-1', action: 'sale.checked' });
    });
    await first.stop();
    assert.deepEqual(await actions(f), ['service.started', 'sale.created', 'sale.checked', 'service.stopped']);
  });

  pgTest('works with a pool of size 1 (migration lock and audit share one connection at a time)', async () => {
    const f = await db.fresh({ migrate: false });
    const pg = await bootIn(f, { databasePoolMax: 1 }).promise;
    await pg.audit.append({ actorId: 'op-1', action: 'sale.created' });
    await pg.stop();
    assert.equal((await verifier(f).verify()).ok, true);
  });
});
