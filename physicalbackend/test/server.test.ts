// Stage 4G Checkpoint D: the server composition (src/server.ts) with every outside system replaced. No PostgreSQL, Redis or port.
// It proves the start-up order, that nothing starts after a refused PostgreSQL boot, the shut-down order, that a lost instance lock
// shuts the server down exactly once, that the shut-down budgets fit the lifecycle limit, and that PIN attempts always use Redis.
// P5-E, SV1-SV4: startServer creates the heartbeat store and the scheduler; its stop step is registered last, so it runs first; the
// budgets still fit; a lost instance lock stops the scheduler.
import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { StartupError, LOCK_RELEASE_RESERVE_MS, type BootOptions, type PostgresRuntime } from '../src/db/bootPostgres.ts';
import type { InstanceLockLostReason } from '../src/db/instanceLock.ts';
import type { SqlPool } from '../src/db/pgTypes.ts';
import { UnitOfWork } from '../src/db/unitOfWork.ts';
import { createLifecycle } from '../src/lifecycle.ts';
import { AuditLog } from '../src/lib/audit.ts';
import { PhysicalRedis } from '../src/lib/redis.ts';
import { SHUTDOWN_LIMIT_MS, SHUTDOWN_STEPS_MS, startServer, type ServerFactories } from '../src/server.ts';
import { AutoDrawHeartbeats } from '../src/services/autoDrawHeartbeats.ts';
import { AutoDrawScheduler, AutoDrawSchedulerError, type SchedulerTimers } from '../src/services/autoDrawScheduler.ts';
import { testConfig } from './helpers/httpAccess.ts';
import { MemoryRedis } from './helpers/memoryRedis.ts';

const quietLogger = { info() {}, error() {} };
const noPool: SqlPool = {
  query: async () => {
    throw new Error('no database in this test');
  },
  connect: async () => {
    throw new Error('no database in this test');
  },
  end: async () => {},
};

function fakeRuntime(events: string[], writes = { open: true }): PostgresRuntime {
  return {
    pool: noPool,
    audit: new AuditLog({ readFrom: async () => [], head: async () => null, append: async () => undefined } as never, 'x'.repeat(48)),
    uow: new UnitOfWork({ pool: noPool, auditSecret: 'x'.repeat(48), writesAllowed: () => writes.open }),
    connection: { database: 'physical_test', user: 'u', serverVersionNum: 170000, serverEncoding: 'UTF8', serverPort: 5434 },
    migrations: { applied: [], alreadyApplied: [] },
    chain: { count: 0, head: null },
    recovery: { roundsValidated: 0, recovered: [] },
    writesAllowed: () => writes.open,
    stop: async () => void events.push('stop postgres'),
  };
}

// Every factory records what it was asked to do. bootPostgres keeps the onInstanceLockLost it was given, so a test can fire it.
function harness(over: { boot?: (o: BootOptions) => Promise<PostgresRuntime> } = {}) {
  const events: string[] = [];
  const exits: number[] = [];
  const lifecycle = createLifecycle({ exit: (c) => void exits.push(c), logger: quietLogger });
  let lost: ((r: InstanceLockLostReason) => void) | undefined;
  const writes = { open: true };
  const f: ServerFactories = {
    bootPostgres: async (_cfg, o) => {
      events.push('boot postgres');
      lost = o.onInstanceLockLost;
      return over.boot ? over.boot(o) : fakeRuntime(events, writes);
    },
    openRedis: () => {
      events.push('open redis');
      return { redis: new PhysicalRedis(new MemoryRedis()), close: async () => void events.push('stop redis') };
    },
    createAuthenticator: () => {
      events.push('create auth');
      return { authenticate: async () => ({ ok: false as const, kind: 'unauthenticated' as const, reason: 'missing_token' as never }) };
    },
    listen: (_app, port) => {
      events.push(`listen ${port}`);
      return { stop: async () => void events.push('stop http') };
    },
  };
  return { events, exits, lifecycle, f, writes, fireLost: (r: InstanceLockLostReason) => lost!(r) };
}

describe('startServer: start-up order', () => {
  test('PostgreSQL (recovery included) first, then Redis, authentication, and the HTTP port last', async () => {
    const h = harness();
    await startServer(testConfig(), h.lifecycle, h.f);
    assert.deepEqual(h.events, ['boot postgres', 'open redis', 'create auth', `listen ${testConfig().port}`]);
  });

  test('a refused PostgreSQL boot (instance lock held, damaged history) starts nothing else and registers nothing', async () => {
    for (const msg of ['another physical bingo server instance is running (instance lock held)', 'round r-1 history is damaged']) {
      const h = harness({ boot: async () => Promise.reject(new StartupError(msg)) });
      await assert.rejects(startServer(testConfig(), h.lifecycle, h.f), (e: unknown) => e instanceof StartupError && e.message === msg);
      assert.deepEqual(h.events, ['boot postgres']);
      await h.lifecycle.shutdown('startup failed', 1);
      assert.deepEqual(h.events, ['boot postgres'], 'no stop step: nothing had started');
      assert.deepEqual(h.exits, [1]);
    }
  });

  test('a failure after PostgreSQL started: shutdown stops what had started, in reverse', async () => {
    const h = harness();
    const f: ServerFactories = { ...h.f, listen: () => { throw new Error('port in use'); } };
    await assert.rejects(startServer(testConfig(), h.lifecycle, f), /port in use/);
    await h.lifecycle.shutdown('startup failed', 1);
    assert.deepEqual(h.events, ['boot postgres', 'open redis', 'create auth', 'stop redis', 'stop postgres']);
  });
});

describe('startServer: shut-down', () => {
  test('stops HTTP, then Redis, then PostgreSQL (whose stop releases the instance lock last)', async () => {
    const h = harness();
    await startServer(testConfig(), h.lifecycle, h.f);
    await h.lifecycle.shutdown('SIGTERM');
    assert.deepEqual(h.events.slice(4), ['stop http', 'stop redis', 'stop postgres']);
    assert.deepEqual(h.exits, [0]);
  });

  test('the stop budgets fit inside the forced-exit limit, with 6 s reserved for the instance lock release', () => {
    assert.equal(SHUTDOWN_LIMIT_MS, 10_000);
    assert.equal(LOCK_RELEASE_RESERVE_MS, 6_000);
    assert.ok(SHUTDOWN_STEPS_MS < SHUTDOWN_LIMIT_MS, `${SHUTDOWN_STEPS_MS} ms of steps within ${SHUTDOWN_LIMIT_MS} ms`);
  });

  test('a stop step that never answers is cut off at its budget, and the following steps still run', async () => {
    const h = harness();
    const f: ServerFactories = { ...h.f, listen: () => ({ stop: () => new Promise<void>(() => {}) }) };
    await startServer(testConfig(), h.lifecycle, f);
    const t0 = Date.now();
    await h.lifecycle.shutdown('SIGTERM');
    assert.ok(Date.now() - t0 < 3_000);
    assert.deepEqual(h.events.slice(-2), ['stop redis', 'stop postgres']);
  });
});

describe('startServer: instance lock lost', () => {
  test('one loss shuts the server down once with exit code 1, in the normal order', async () => {
    const h = harness();
    await startServer(testConfig(), h.lifecycle, h.f);
    h.fireLost('lock_missing');
    h.fireLost('check_failed'); // the lock reports once; even a second call must not run the steps twice
    await h.lifecycle.shutdown('again');
    assert.deepEqual(h.events.slice(4), ['stop http', 'stop redis', 'stop postgres']);
    assert.deepEqual(h.exits, [1]);
  });

  test('a loss while bootPostgres runs does not exit early: no exit until bootPostgres has cleaned up; no Redis, no HTTP', async () => {
    let exitsAtLoss = -1;
    const h = harness({
      boot: async (o) => {
        o.onInstanceLockLost!('lock_missing');
        await new Promise((r) => setTimeout(r, 20)); // bootPostgres still closing its pools
        exitsAtLoss = h.exits.length;
        h.events.push('boot cleaned up');
        throw new StartupError('the instance lock was lost during start-up'); // what bootPostgres does after a loss
      },
    });
    await assert.rejects(startServer(testConfig(), h.lifecycle, h.f), /lost during start-up/);
    assert.equal(exitsAtLoss, 0, 'the lifecycle did not exit while bootPostgres was still cleaning up');
    assert.deepEqual(h.exits, []);
    await h.lifecycle.shutdown('startup failed', 1); // index.ts
    assert.deepEqual(h.events, ['boot postgres', 'boot cleaned up']);
    assert.deepEqual(h.exits, [1]);
  });

  test('a loss after bootPostgres\' last check: PostgreSQL is stopped, nothing else starts, shutdown runs once', async () => {
    const writes = { open: true };
    const h = harness({
      boot: async (o) => {
        o.onInstanceLockLost!('check_failed');
        writes.open = false;
        return fakeRuntime(h.events, writes);
      },
    });
    await assert.rejects(startServer(testConfig(), h.lifecycle, h.f), (e: unknown) => e instanceof StartupError && /lost during start-up/.test(e.message));
    assert.deepEqual(h.events, ['boot postgres'], 'no Redis, no authenticator, no port');
    assert.deepEqual(h.exits, []);
    await Promise.all([h.lifecycle.shutdown('startup failed', 1), h.lifecycle.shutdown('again'), h.lifecycle.shutdown('SIGTERM')]);
    assert.deepEqual(h.events, ['boot postgres', 'stop postgres'], 'the PostgreSQL stop step ran exactly once');
    assert.deepEqual(h.exits, [1], 'exit once, code 1');
  });

  test('a loss during start-up: steps registered afterwards are stopped at once, not left running', async () => {
    const h = harness();
    const f: ServerFactories = {
      ...h.f,
      openRedis: (url) => {
        h.fireLost('check_timeout'); // shutdown has begun before Redis registers
        return h.f.openRedis!(url);
      },
    };
    await assert.rejects(startServer(testConfig(), h.lifecycle, f), /during shutdown/);
    await h.lifecycle.shutdown('x');
    assert.ok(h.events.includes('stop redis'), 'Redis was closed');
    assert.ok(!h.events.some((e) => e.startsWith('listen')), 'no port was opened');
    assert.deepEqual(h.exits, [1]);
  });
});

describe('startServer: automatic drawing (P5-E)', () => {
  // Timers the test owns: nothing fires by itself, so no draw ever reaches the (absent) database.
  const fakeTimers = () => {
    const pending = new Set<number>();
    let next = 1;
    const timers: SchedulerTimers = { set: () => (pending.add(next), next++), clear: (h) => void pending.delete(h as number) };
    return { timers, pending };
  };
  const stepsLogger = (steps: string[]) => ({ info: (m: string, f?: Record<string, unknown>) => void (m === 'stopped' && steps.push(String(f?.['step']))), error() {} });
  const isStopped = (s: AutoDrawScheduler) => {
    try {
      s.arm('round-probe', 4000, 0);
      return false;
    } catch (e) {
      return e instanceof AutoDrawSchedulerError && e.code === 'stopped';
    }
  };

  test('SV1: startServer creates one heartbeat store and one scheduler and hands them to the round routes', async () => {
    const h = harness();
    const t = fakeTimers();
    const running = await startServer(testConfig(), h.lifecycle, { ...h.f, autoDraw: { timers: t.timers, monotonic: () => 0 } });
    assert.ok(running.autoDraw.heartbeats instanceof AutoDrawHeartbeats);
    assert.ok(running.autoDraw.scheduler instanceof AutoDrawScheduler);
    assert.equal(t.pending.size, 0, 'nothing is armed at boot: recovery paused every drawing round');
    running.autoDraw.scheduler.arm('round-1', 4000, 0);
    assert.equal(running.autoDraw.heartbeats.isArmed('round-1'), true, 'the scheduler and the store are the same pair');
    assert.equal(t.pending.size, 1);
    assert.ok(running.app.routes.some((r) => r.method === 'POST' && r.path === '/rounds/:roundId/auto/heartbeat'));
    await h.lifecycle.shutdown('SIGTERM');
  });

  test('SV2: the stop step "automatic drawing" is registered last, so it runs first: before the event streams, HTTP, Redis and PostgreSQL', async () => {
    const steps: string[] = [];
    const h = harness();
    const lifecycle = createLifecycle({ exit: (c) => void h.exits.push(c), logger: stepsLogger(steps) });
    const t = fakeTimers();
    let stoppedAtHttp: boolean | null = null;
    let scheduler: AutoDrawScheduler | null = null;
    const f: ServerFactories = { ...h.f, autoDraw: { timers: t.timers }, listen: () => ({ stop: async () => void (stoppedAtHttp = isStopped(scheduler!)) }) };
    const running = await startServer(testConfig(), lifecycle, f);
    scheduler = running.autoDraw.scheduler;
    scheduler.arm('round-1', 4000, 0);
    await lifecycle.shutdown('SIGTERM');
    assert.deepEqual(steps, ['automatic drawing', 'event streams', 'http server', 'redis', 'postgres']);
    assert.equal(stoppedAtHttp, true, 'the scheduler was already stopped when HTTP stopped');
    assert.equal(t.pending.size, 0, 'no timer left');
    assert.deepEqual(scheduler.status('round-1'), { state: 'idle', reason: null });
  });

  test('SV3: the stop budgets still fit inside the forced-exit limit (the scheduler stop is synchronous and has no budget of its own)', () => {
    assert.equal(SHUTDOWN_STEPS_MS, 9_750);
    assert.ok(SHUTDOWN_STEPS_MS < SHUTDOWN_LIMIT_MS, `${SHUTDOWN_STEPS_MS} ms of steps within ${SHUTDOWN_LIMIT_MS} ms`);
  });

  test('SV4: instance-lock loss: the shutdown stops the scheduler first, synchronously, then the rest; exit 1', async () => {
    const steps: string[] = [];
    const h = harness();
    const lifecycle = createLifecycle({ exit: (c) => void h.exits.push(c), logger: stepsLogger(steps) });
    const t = fakeTimers();
    const running = await startServer(testConfig(), lifecycle, { ...h.f, autoDraw: { timers: t.timers } });
    running.autoDraw.scheduler.arm('round-1', 4000, 0);
    h.writes.open = false; // the instance lock's write gate closes first
    h.fireLost('lock_missing');
    assert.equal(isStopped(running.autoDraw.scheduler), true, 'stopped in the same step as the loss');
    assert.equal(t.pending.size, 0);
    assert.equal(running.autoDraw.heartbeats.isArmed('round-1'), false);
    await lifecycle.shutdown('again');
    assert.deepEqual(steps, ['automatic drawing', 'event streams', 'http server', 'redis', 'postgres']);
    assert.deepEqual(h.exits, [1]);
  });
});
