// Instance lock unit tests (src/db/instanceLock.ts) without a database: a scripted fake pool and a hand-driven heartbeat.
// The real PostgreSQL behaviour (refusal, release, termination, a killed process) is test/pg.instanceLock.test.ts.
import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import {
  acquireInstanceLock, INSTANCE_CHECK_TIMEOUT_INTERVALS, INSTANCE_HEARTBEAT_MS, INSTANCE_LOCK_KEY, InstanceLockError, InstanceLockHeldError, testInstanceLockKey,
  type InstanceLockLostReason, type Schedule,
} from '../src/db/instanceLock.ts';
import { DEFAULT_LOCK_KEY } from '../src/db/migrate.ts';
import { AUDIT_LOCK_KEY } from '../src/db/auditLock.ts';
import type { SqlClient, SqlPool, SqlResult } from '../src/db/pgTypes.ts';
import type { PoolOptions } from '../src/db/postgres.ts';

const URL_WITH_SECRET = 'postgres://u:s3cr3t-pass@127.0.0.1:5434/physical_x_test';

type Reply = SqlResult | Error | 'hang' | Promise<SqlResult>;
function fake(script: { tryLock?: boolean; held?: () => Reply; unlock?: () => Reply; connectError?: Error } = {}) {
  const log: string[] = [];
  const created: PoolOptions[] = [];
  const state = { ended: 0, released: [] as Array<boolean | Error | undefined> };
  const result = (rows: Array<Record<string, unknown>>): SqlResult => ({ rows, rowCount: rows.length });
  const answer = (r: Reply): Promise<SqlResult> =>
    r === 'hang' ? new Promise(() => {}) : r instanceof Promise ? r : r instanceof Error ? Promise.reject(r) : Promise.resolve(r);
  const client: SqlClient = {
    async query(text, values) {
      log.push(`${text.trim().split(/\s+/).slice(0, 2).join(' ')} ${JSON.stringify(values ?? [])}`);
      if (text.includes('pg_try_advisory_lock')) return result([{ ok: script.tryLock ?? true, pid: 4242 }]);
      if (text.includes('pg_locks')) return answer(script.held?.() ?? result([{ n: 1 }]));
      if (text.includes('pg_advisory_unlock')) return answer(script.unlock?.() ?? result([{ ok: true }]));
      throw new Error(`unexpected query ${text}`);
    },
    release(destroy) {
      state.released.push(destroy);
    },
  };
  const createPool = (o: PoolOptions): SqlPool => {
    created.push(o);
    return {
      query: () => Promise.reject(new Error('the lock pool is used through its one client')),
      connect: () => (script.connectError ? Promise.reject(script.connectError) : Promise.resolve(client)),
      end: async () => {
        state.ended += 1;
      },
    };
  };
  // A heartbeat driven by hand: tick() runs one interval.
  const timer = { tick: () => {}, stopped: 0, everyMs: 0 };
  const schedule: Schedule = (tick, everyMs) => {
    timer.tick = tick;
    timer.everyMs = everyMs;
    return { stop: () => void (timer.stopped += 1) };
  };
  const lost: InstanceLockLostReason[] = [];
  const opts = { url: URL_WITH_SECRET, createPool, schedule, onLost: (r: InstanceLockLostReason) => void lost.push(r), logger: { warn: (m: string, f: Record<string, unknown>) => void log.push(`WARN ${m} ${JSON.stringify(f)}`) } };
  return { log, created, state, timer, lost, opts };
}
const flush = () => new Promise((r) => setImmediate(r));

describe('instance lock (unit)', () => {
  test('keys: the production key is fixed, separate from the migration and audit keys; test keys never equal any of them', () => {
    assert.deepEqual([...INSTANCE_LOCK_KEY], [1885895027, 1768846196]);
    assert.notDeepEqual([...INSTANCE_LOCK_KEY], [...DEFAULT_LOCK_KEY]);
    assert.notDeepEqual([...INSTANCE_LOCK_KEY], [...AUDIT_LOCK_KEY]);
    assert.equal(INSTANCE_HEARTBEAT_MS, 5_000);
    assert.equal(INSTANCE_CHECK_TIMEOUT_INTERVALS, 3);
    for (let i = 0; i < 200; i += 1) {
      const k = testInstanceLockKey();
      assert.notEqual(k[0], DEFAULT_LOCK_KEY[0], 'a test key never shares the first half of the migration and audit keys');
      assert.notDeepEqual([...k], [...INSTANCE_LOCK_KEY]);
    }
  });

  test('a key equal to the migration or audit lock, or not two int32 values, is refused before any connection', async () => {
    for (const key of [DEFAULT_LOCK_KEY, AUDIT_LOCK_KEY, [1, 2 ** 31] as const, [1.5, 2] as const]) {
      const f = fake();
      await assert.rejects(acquireInstanceLock({ ...f.opts, key }), InstanceLockError);
      assert.equal(f.created.length, 0);
    }
    const f = fake();
    await assert.rejects(acquireInstanceLock({ ...f.opts, heartbeatMs: 5 }), InstanceLockError);
  });

  test('acquire: one dedicated 1-connection pool, pg_try_advisory_lock once (never waits), the default 5 s heartbeat', async () => {
    const f = fake();
    const lock = await acquireInstanceLock({ ...f.opts, key: [7, 8] });
    assert.deepEqual(f.created, [{ url: URL_WITH_SECRET, max: 1, applicationName: 'physicalbackend-instance-lock' }]);
    assert.deepEqual(f.log, ['SELECT pg_try_advisory_lock($1::int, [7,8]']);
    assert.equal(f.timer.everyMs, 5_000);
    assert.equal(lock.backendPid, 4242);
    assert.equal(lock.lost, false);
    await lock.release();
  });

  test('held by someone else: InstanceLockHeldError at once, the connection returned, the pool closed, no heartbeat', async () => {
    const f = fake({ tryLock: false });
    const e = await acquireInstanceLock(f.opts).then(() => null, (x: unknown) => x);
    assert.ok(e instanceof InstanceLockHeldError);
    assert.equal((e as Error).message, 'another physical bingo server instance is running (instance lock held)');
    assert.equal(f.log.length, 1, 'one attempt, no waiting');
    assert.deepEqual(f.state.released, [undefined]);
    assert.equal(f.state.ended, 1);
    assert.equal(f.timer.everyMs, 0, 'no heartbeat was scheduled');
  });

  test('a connection failure closes the pool and passes the error on; nothing names the URL or password', async () => {
    const f = fake({ connectError: new Error('timeout exceeded when trying to connect') });
    const e = await acquireInstanceLock(f.opts).then(() => null, (x: unknown) => x);
    assert.match(String((e as Error).message), /timeout exceeded/);
    assert.equal(f.state.ended, 1);
    assert.ok(!f.log.join('\n').includes('s3cr3t'));
  });

  test('heartbeat: each tick checks pg_locks for this backend and both key halves; a healthy lock stays', async () => {
    const f = fake();
    const lock = await acquireInstanceLock({ ...f.opts, key: [7, 8] });
    for (let i = 0; i < 3; i += 1) {
      f.timer.tick();
      await flush();
    }
    assert.equal(f.log.filter((l) => l.startsWith('SELECT count(*)::int')).length, 3);
    assert.ok(f.log.every((l) => !l.includes('pg_locks') || l.includes('[7,8]')));
    assert.deepEqual(f.lost, []);
    await lock.release();
  });

  for (const [name, held, reason] of [
    ['the lock is gone', () => ({ rows: [{ n: 0 }], rowCount: 1 }), 'lock_missing'],
    ['the check fails (terminated backend)', () => Object.assign(new Error('terminating connection due to administrator command'), { code: '57P01' }), 'check_failed'],
  ] as const) {
    test(`lock loss when ${name}: onLost('${reason}') IMMEDIATELY on that answer, exactly once; the connection is kept until release()`, async () => {
      const f = fake({ held });
      const lock = await acquireInstanceLock(f.opts);
      f.timer.tick(); // ONE tick: no further interval is waited for
      await flush();
      assert.deepEqual(f.lost, [reason]);
      assert.equal(lock.lost, true);
      assert.equal(f.timer.stopped, 1, 'the heartbeat stopped for good');
      assert.deepEqual(f.state.released, [], 'not closed behind a running server: the owner stops first, then releases');
      assert.equal(f.state.ended, 0);
      assert.ok(f.log.some((l) => l.startsWith('WARN instance lock lost') && l.includes(reason)));
      for (let i = 0; i < 5; i += 1) f.timer.tick(); // late ticks
      await flush();
      assert.equal(f.log.filter((l) => l.startsWith('SELECT count(*)::int')).length, 1, 'no check after the loss');
      await lock.release();
      assert.deepEqual(f.state.released, [true], 'release destroys the connection');
      assert.equal(f.state.ended, 1);
      assert.ok(!f.log.some((l) => l.includes('pg_advisory_unlock')), 'no unlock on a connection in doubt');
      assert.deepEqual(f.lost, [reason]);
    });
  }

  test('a slow check is not a loss: it may run for up to 3 intervals; still unanswered at the third -> onLost(check_timeout)', async () => {
    const f = fake({ held: () => 'hang' });
    const lock = await acquireInstanceLock(f.opts);
    f.timer.tick(); // the check starts and never answers
    await flush();
    f.timer.tick();
    f.timer.tick();
    assert.deepEqual(f.lost, [], 'two intervals late: still waiting');
    f.timer.tick();
    assert.deepEqual(f.lost, ['check_timeout']);
    assert.equal(f.log.filter((l) => l.startsWith('SELECT count(*)::int')).length, 1, 'no second check was started over the first');
    assert.deepEqual(f.state.released, [], 'the hung connection is kept: if the lock is still held, it stays held until release()');
    await lock.release();
  });

  test('a check answering AFTER check_timeout changes nothing: still lost, onLost once, no new check', async () => {
    let answer!: (r: SqlResult) => void;
    const f = fake({ held: () => new Promise<SqlResult>((r) => (answer = r)) });
    const lock = await acquireInstanceLock(f.opts);
    for (let i = 0; i < 4; i += 1) f.timer.tick();
    assert.deepEqual(f.lost, ['check_timeout']);
    answer({ rows: [{ n: 1 }], rowCount: 1 }); // "the lock is fine" arrives too late
    await flush();
    f.timer.tick();
    await flush();
    assert.equal(lock.lost, true);
    assert.deepEqual(f.lost, ['check_timeout']);
    assert.equal(f.log.filter((l) => l.startsWith('SELECT count(*)::int')).length, 1);
    await lock.release();
  });

  test('release after check_timeout destroys at once: it does not wait for the hung check', async () => {
    const f = fake({ held: () => 'hang' });
    const lock = await acquireInstanceLock({ ...f.opts, heartbeatMs: 5_000 });
    for (let i = 0; i < 4; i += 1) f.timer.tick();
    assert.equal(lock.lost, true);
    const t0 = Date.now();
    await lock.release();
    assert.ok(Date.now() - t0 < 200, `took ${Date.now() - t0} ms`);
    assert.deepEqual(f.state.released, [true]);
    assert.equal(f.state.ended, 1);
  });

  test('a check that answers late but within 3 intervals keeps the lock, and the next check starts normally', async () => {
    let answer!: (r: SqlResult) => void;
    let calls = 0;
    const f = fake({ held: () => (calls++ === 0 ? new Promise<SqlResult>((r) => (answer = r)) : { rows: [{ n: 1 }], rowCount: 1 }) });
    const lock = await acquireInstanceLock(f.opts);
    f.timer.tick();
    f.timer.tick();
    f.timer.tick(); // two intervals late
    answer({ rows: [{ n: 1 }], rowCount: 1 });
    await flush();
    f.timer.tick();
    await flush();
    assert.deepEqual(f.lost, []);
    assert.equal(calls, 2);
    await lock.release();
  });

  test('a throwing onLost handler does not break the cleanup', async () => {
    const f = fake({ held: () => ({ rows: [{ n: 0 }], rowCount: 1 }) });
    const lock = await acquireInstanceLock({ ...f.opts, onLost: () => { throw new Error('handler bug'); } });
    f.timer.tick();
    await flush();
    assert.equal(lock.lost, true);
    await lock.release();
    assert.equal(f.state.ended, 1);
  });

  test('release: stops the heartbeat, unlocks, returns the connection, closes the pool; idempotent; never reports a loss', async () => {
    const f = fake();
    const lock = await acquireInstanceLock({ ...f.opts, key: [7, 8] });
    await Promise.all([lock.release(), lock.release()]);
    await lock.release();
    assert.equal(f.log.filter((l) => l.includes('pg_advisory_unlock')).length, 1);
    assert.ok(f.log.at(-1)!.endsWith('[7,8]'));
    assert.deepEqual(f.state.released, [undefined]);
    assert.equal(f.state.ended, 1);
    assert.equal(f.timer.stopped, 1);
    f.timer.tick(); // a late tick after release
    await flush();
    assert.deepEqual(f.lost, []);
  });

  test('release while a check is in flight waits for it, then unlocks; a check failing during release is not a loss', async () => {
    let fail!: (e: Error) => void;
    const f = fake({ held: () => new Promise<SqlResult>((_, reject) => (fail = reject)) });
    const lock = await acquireInstanceLock(f.opts);
    f.timer.tick(); // a check is now in flight
    const done = lock.release();
    await flush();
    assert.ok(!f.log.some((l) => l.includes('pg_advisory_unlock')), 'release waits for the check');
    fail(new Error('connection reset'));
    await done;
    assert.deepEqual(f.lost, [], 'no loss reported during release');
    assert.equal(f.log.filter((l) => l.includes('pg_advisory_unlock')).length, 1);
    assert.equal(f.state.ended, 1);
  });

  test('release with a HUNG check gives it one interval, then destroys the connection (shutdown never stalls)', async () => {
    const f = fake({ held: () => 'hang' });
    const lock = await acquireInstanceLock({ ...f.opts, heartbeatMs: 50 });
    f.timer.tick();
    const t0 = Date.now();
    await lock.release();
    const took = Date.now() - t0;
    assert.ok(took >= 40 && took < 1000, `took ${took} ms`);
    assert.deepEqual(f.state.released, [true], 'destroyed, not returned');
    assert.ok(!f.log.some((l) => l.includes('pg_advisory_unlock')));
    assert.equal(f.state.ended, 1);
    assert.deepEqual(f.lost, []);
  });

  test('an unlock that never answers is destroyed at the release limit (release always finishes)', async () => {
    const f = fake({ unlock: () => 'hang' });
    const lock = await acquireInstanceLock({ ...f.opts, heartbeatMs: 50 });
    const t0 = Date.now();
    await lock.release();
    const took = Date.now() - t0;
    assert.ok(took >= 40 && took < 1000, `took ${took} ms`);
    assert.deepEqual(f.state.released, [true]);
    assert.equal(f.state.ended, 1);
  });

  test('a hung check and a hung unlock share ONE limit: release finishes within one interval, not two', async () => {
    let answer!: (r: SqlResult) => void;
    const f = fake({ held: () => new Promise<SqlResult>((r) => (answer = r)), unlock: () => 'hang' });
    const lock = await acquireInstanceLock({ ...f.opts, heartbeatMs: 200 });
    f.timer.tick();
    const t0 = Date.now();
    const done = lock.release();
    setTimeout(() => answer({ rows: [{ n: 1 }], rowCount: 1 }), 150); // the check answers late, then the unlock hangs
    await done;
    const took = Date.now() - t0;
    assert.ok(took >= 180 && took < 380, `took ${took} ms`);
    assert.deepEqual(f.state.released, [true]);
  });

  test('a pool that never finishes closing does not hold up release() beyond its bound', async () => {
    const f = fake();
    const lock = await acquireInstanceLock({
      ...f.opts,
      createPool: (o) => ({ ...f.opts.createPool(o), end: () => new Promise<void>(() => {}) }),
    });
    const t0 = Date.now();
    await lock.release();
    const took = Date.now() - t0;
    assert.ok(took >= 900 && took < 2000, `took ${took} ms`);
  });

  test('a failing unlock destroys the connection instead (closing the session ends the lock)', async () => {
    const f = fake({ unlock: () => new Error('connection reset') });
    const lock = await acquireInstanceLock(f.opts);
    await lock.release();
    assert.deepEqual(f.state.released, [true]);
    assert.equal(f.state.ended, 1);
  });
});
