// Stage 4G Checkpoint D against a real PostgreSQL test database: bootPostgres runs the instance lock, validation and recovery before
// service.started. A crash is a real OS process that exits without stopping (test/helpers/crashChild.ts). Damage is planted only by
// switching off a named trigger of the disposable test schema (D6). Every test uses its own instance lock key (D10).
import { describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { StartupError, bootPostgres } from '../src/db/bootPostgres.ts';
import { testInstanceLockKey, type InstanceLockLostReason } from '../src/db/instanceLock.ts';
import type { SqlPool } from '../src/db/pgTypes.ts';
import { createPhysicalPool, type PoolOptions } from '../src/db/postgres.ts';
import { PostgresAuditStore } from '../src/db/postgresAuditStore.ts';
import { runMigrations } from '../src/db/migrate.ts';
import { WritesStoppedError } from '../src/db/unitOfWork.ts';
import { AuditLog } from '../src/lib/audit.ts';
import { RECOVERY_REASON } from '../src/services/roundService.ts';
import { withTriggersDisabled } from './helpers/damage.ts';
import { TestDb, pgConfigured, pgTest, type FreshSchema } from './helpers/pgTestDb.ts';
import { useGameFixture } from './helpers/gameFixture.ts';

const run = promisify(execFile);
const SECRET = randomBytes(36).toString('base64url');
const CRASH_CHILD = fileURLToPath(new URL('./helpers/crashChild.ts', import.meta.url));
let db: TestDb;

const keys = new Map<string, readonly [number, number]>();
const keyOf = (f: FreshSchema) => {
  if (!keys.has(f.schema)) keys.set(f.schema, testInstanceLockKey());
  return keys.get(f.schema)!;
};

function boot(f: FreshSchema, extra: { onLost?: (r: InstanceLockLostReason) => void; heartbeatMs?: number; beforeQuery?: (text: string) => Promise<void> } = {}) {
  const pools: Array<() => number> = [];
  const createPool = (o: PoolOptions): SqlPool => {
    const real = createPhysicalPool({ ...o, searchPath: f.schema });
    let ended = 0;
    pools.push(() => ended);
    return {
      query: async (t, v) => (await extra.beforeQuery?.(t), real.query(t, v)),
      connect: () => real.connect(),
      end: async () => (ended++, real.end()),
    };
  };
  const promise = bootPostgres(
    { databaseUrl: db.target.url, databasePoolMax: 3, auditSecret: SECRET, nodeEnv: 'test' },
    {
      createPool, lockKey: f.lockKey, instanceLockKey: keyOf(f),
      ...(extra.heartbeatMs ? { instanceHeartbeatMs: extra.heartbeatMs } : {}),
      ...(extra.onLost ? { onInstanceLockLost: extra.onLost } : {}),
    },
  );
  return { promise, allClosed: () => pools.length > 0 && pools.every((e) => e() === 1) };
}

// P5-B1: the child creates a round, which needs an active deck. The schema is migrated and given one (test/helpers/gameFixture.ts)
// here, before the child starts; the child's boot then finds every migration applied and reads that deck.
async function crash(f: FreshSchema, draws: number): Promise<{ roundId: string }> {
  await runMigrations(f.pool, { lockKey: f.lockKey });
  await useGameFixture(f, { auditSecret: SECRET });
  const env = {
    ...process.env, PT_SCHEMA: f.schema, PT_AUDIT_SECRET: SECRET, PT_DRAWS: String(draws),
    PT_LOCK_A: String(f.lockKey[0]), PT_LOCK_B: String(f.lockKey[1]),
    PT_INSTANCE_LOCK_A: String(keyOf(f)[0]), PT_INSTANCE_LOCK_B: String(keyOf(f)[1]),
  };
  const r = await run(process.execPath, [CRASH_CHILD], { env, timeout: 60_000 });
  return JSON.parse(r.stdout.trim().split('\n').pop()!) as { roundId: string };
}

const actions = async (f: FreshSchema) => (await new PostgresAuditStore(f.pool).readFrom(1, 10_000)).map((r) => r.action);
const state = async (f: FreshSchema, id: string) => (await f.pool.query('SELECT state FROM physical_rounds WHERE id = $1', [id])).rows[0]?.['state'];
const recoveredCount = async (f: FreshSchema, id: string) =>
  Number((await f.pool.query(`SELECT count(*)::int AS n FROM physical_audit WHERE round_id = $1 AND action = 'round.recovered'`, [id])).rows[0]?.['n']);
const lockPid = async (f: FreshSchema) => {
  const k = keyOf(f);
  const r = await f.pool.query(
    `SELECT pid FROM pg_locks WHERE locktype = 'advisory' AND granted AND objsubid = 2
       AND classid = ($1::bigint & 4294967295)::oid AND objid = ($2::bigint & 4294967295)::oid`, [k[0], k[1]],
  );
  return r.rows.map((x) => Number(x['pid']));
};

describe('boot with recovery and the instance lock (real database)', () => {
  before(async () => {
    if (pgConfigured) db = await TestDb.open();
  });
  after(async () => {
    await db?.close();
  });

  pgTest('a process crash mid-draw: the next boot pauses the round BEFORE service.started, and reports it', async () => {
    const f = await db.fresh({ migrate: false });
    const { roundId } = await crash(f, 7);
    assert.equal(await state(f, roundId), 'drawing');
    const before = await actions(f);
    assert.ok(!before.includes('service.stopped'), 'the crash wrote no service.stopped');
    const versionBefore = Number((await f.pool.query('SELECT version FROM physical_rounds WHERE id = $1', [roundId])).rows[0]?.['version']);

    const pg = await boot(f).promise;
    assert.deepEqual(pg.recovery.recovered, [roundId]);
    assert.ok(pg.recovery.roundsValidated >= 1);
    assert.equal(await state(f, roundId), 'paused');
    const after = await actions(f);
    assert.deepEqual(after.slice(before.length), ['round.recovered', 'service.started'], 'recovery runs before service.started');
    const rec = (await f.pool.query(`SELECT actor_id, payload FROM physical_audit WHERE action = 'round.recovered'`)).rows[0]!;
    assert.equal(rec['actor_id'], 'system');
    assert.deepEqual(JSON.parse(String(rec['payload'])), { command: 'pause', from: 'drawing', to: 'paused', version: versionBefore + 1, cause: 'restart', drawCount: 7 });
    const tr = (await f.pool.query(`SELECT reason FROM physical_round_transitions WHERE round_id = $1 ORDER BY id DESC LIMIT 1`, [roundId])).rows[0];
    assert.equal(tr?.['reason'], RECOVERY_REASON);
    await pg.stop();
    assert.equal((await new AuditLog(new PostgresAuditStore(f.pool), SECRET).verify()).ok, true);
  });

  pgTest('five restarts after one crash: the round is recovered exactly once', async () => {
    const f = await db.fresh({ migrate: false });
    const { roundId } = await crash(f, 3);
    const seen: string[][] = [];
    for (let i = 0; i < 5; i += 1) {
      const pg = await boot(f).promise;
      seen.push([...pg.recovery.recovered]);
      await pg.stop();
    }
    assert.deepEqual(seen, [[roundId], [], [], [], []]);
    assert.equal(await recoveredCount(f, roundId), 1);
    assert.equal(await state(f, roundId), 'paused');
  });

  pgTest('a damaged history refuses the start: StartupError, nothing written, both pools closed, the lock released', async () => {
    const f = await db.fresh({ migrate: false });
    const { roundId } = await crash(f, 4);
    const drawn = new Set((await f.pool.query('SELECT ball FROM physical_draws WHERE round_id = $1', [roundId])).rows.map((r) => Number(r['ball'])));
    const free = Array.from({ length: 75 }, (_, i) => i + 1).find((b) => !drawn.has(b))!;
    await withTriggersDisabled(f, [['physical_draws', 'physical_draws_no_change']], (c) =>
      c.query('UPDATE physical_draws SET ball = $1 WHERE round_id = $2 AND seq = 2', [free, roundId]));
    const before = await actions(f);
    const b = boot(f);
    // The exact message: round id, damage code and position only, so no ball value can be in it.
    await assert.rejects(b.promise, (e: unknown) => e instanceof StartupError
      && e.message === `draw history of round ${roundId} is damaged: order_mismatch at draw 2. The service will not start until a person has looked at this.`);
    assert.deepEqual(await actions(f), before, 'no round.recovered and no service.started');
    assert.equal(await state(f, roundId), 'drawing');
    assert.ok(b.allClosed());
    assert.deepEqual(await lockPid(f), []);
  });

  pgTest('a second instance is refused before it migrates or recovers anything', async () => {
    const f = await db.fresh({ migrate: false });
    const { roundId } = await crash(f, 2);
    const first = await boot(f).promise; // recovers the crashed round and holds the instance lock
    const before = await actions(f);
    const second = boot(f);
    await assert.rejects(second.promise, /instance lock held/);
    assert.deepEqual(await actions(f), before);
    assert.ok(second.allClosed());
    await first.stop();
    assert.equal(await recoveredCount(f, roundId), 1, 'only the first instance recovered');
  });

  pgTest('the instance lock lost DURING bootPostgres: start refused, nothing written, both pools closed once, lock gone', async () => {
    const f = await db.fresh({ migrate: false });
    const reasons: InstanceLockLostReason[] = [];
    let triggered = false;
    const b = boot(f, {
      heartbeatMs: 1000,
      onLost: (r) => void reasons.push(r),
      // After the migrations, before the chain check: kill the lock session and wait until the heartbeat reports it.
      beforeQuery: async (text) => {
        if (triggered || !text.includes("to_regclass('physical_audit')")) return;
        triggered = true;
        const pids = await lockPid(f);
        assert.equal(pids.length, 1);
        await f.pool.query('SELECT pg_terminate_backend($1)', [pids[0]]);
        const t0 = Date.now();
        while (reasons.length === 0 && Date.now() - t0 < 5_000) await new Promise((r) => setTimeout(r, 50));
      },
    });
    await assert.rejects(b.promise, (e: unknown) => e instanceof StartupError && /lost during start-up/.test(e.message));
    assert.equal(triggered, true);
    assert.equal(reasons.length, 1, 'onLost called once');
    assert.deepEqual(await actions(f), [], 'no service.started, nothing written');
    assert.ok(b.allClosed(), 'main pool and lock pool each closed exactly once');
    assert.deepEqual(await lockPid(f), []);
    const next = await boot(f).promise; // the next start is not blocked
    await next.stop();
    assert.deepEqual(await actions(f), ['service.started', 'service.stopped']);
  });

  pgTest('the instance lock lost while running: onLost once, writes refused at once, no service.stopped, both pools closed', async () => {
    const f = await db.fresh({ migrate: false });
    const reasons: InstanceLockLostReason[] = [];
    const b = boot(f, { heartbeatMs: 1000, onLost: (r) => void reasons.push(r) });
    const pg = await b.promise;
    const pids = await lockPid(f);
    assert.equal(pids.length, 1);
    await f.pool.query('SELECT pg_terminate_backend($1)', [pids[0]]);
    const t0 = Date.now();
    while (reasons.length === 0 && Date.now() - t0 < 5_000) await new Promise((r) => setTimeout(r, 50));
    assert.equal(reasons.length, 1, 'onLost called once');
    assert.equal(pg.writesAllowed(), false);
    const before = await actions(f);
    await assert.rejects(pg.uow.run(async (tx) => void (await tx.audit.append({ actorId: 'op-1', action: 'sale.created' }))), WritesStoppedError);
    await pg.stop();
    assert.deepEqual(await actions(f), before, 'nothing written after the loss, not even service.stopped');
    assert.ok(b.allClosed());
    assert.equal(reasons.length, 1);
  });
});
