// The instance lock against a real PostgreSQL test database: refusal without waiting, release, three at once, a terminated backend,
// a killed process, and separation from the migration and audit locks. Every test uses its own key (testInstanceLockKey), so parallel
// test files never collide; pg_locks is always filtered by both key halves and objsubid 2.
import { describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import net from 'node:net';
import { fileURLToPath } from 'node:url';
import {
  acquireInstanceLock, InstanceLockHeldError, testInstanceLockKey, type InstanceLock, type InstanceLockLostReason, type Schedule,
} from '../src/db/instanceLock.ts';
import { createPhysicalPool } from '../src/db/postgres.ts';
import type { SqlPool } from '../src/db/pgTypes.ts';
import { UnitOfWork } from '../src/db/unitOfWork.ts';
import { TestDb, pgConfigured, pgTest } from './helpers/pgTestDb.ts';

let db: TestDb;
let observer: SqlPool;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const CHILD = fileURLToPath(new URL('./helpers/holdChild.ts', import.meta.url));

const holders = async (key: readonly [number, number]): Promise<number[]> =>
  (await observer.query(
    `SELECT pid FROM pg_locks WHERE locktype = 'advisory' AND granted AND objsubid = 2
       AND classid = ($1::bigint & 4294967295)::oid AND objid = ($2::bigint & 4294967295)::oid ORDER BY pid`,
    [key[0], key[1]],
  )).rows.map((r) => Number(r['pid']));

// A loopback TCP proxy in front of the test cluster. freeze() turns it into a black hole (a silent network): every byte and every
// close is dropped in both directions and neither side sees an error. cut() then drops the upstream connections, as the database
// server would once its TCP timeout ran out. stall() is a SLOW but connected network: bytes are held back (not lost) while a close
// still passes through at once.
async function blackHoleProxy(targetPort: number) {
  let frozen = false;
  let stalled = false;
  const upstream: net.Socket[] = [];
  const sockets: net.Socket[] = [];
  const server = net.createServer((c) => {
    const u = net.connect(targetPort, '127.0.0.1');
    upstream.push(u);
    sockets.push(c, u);
    const held: Array<() => void> = [];
    const pass = (to: net.Socket, d: Buffer) => {
      if (frozen) return;
      if (stalled) held.push(() => void to.write(d));
      else to.write(d);
    };
    c.on('data', (d: Buffer) => pass(u, d));
    u.on('data', (d: Buffer) => pass(c, d));
    c.on('close', () => void (frozen || u.destroy()));
    u.on('close', () => void (frozen || c.destroy()));
    c.on('error', () => {});
    u.on('error', () => {});
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const port = (server.address() as net.AddressInfo).port;
  return {
    port,
    freeze: () => void (frozen = true),
    stall: () => void (stalled = true),
    cut: () => upstream.forEach((u) => u.destroy()),
    close: async () => {
      sockets.forEach((x) => x.destroy());
      await new Promise<void>((r) => server.close(() => r()));
    },
  };
}
// The real setInterval, recording when each heartbeat tick fired. Timing is asserted in TICKS: on a loaded machine a timer can fire a
// second late, which says nothing about the lock logic.
const recordingSchedule = (ticks: number[]): Schedule => (tick, everyMs) => {
  const t = setInterval(() => {
    ticks.push(Date.now());
    tick();
  }, everyMs);
  t.unref();
  return { stop: () => clearInterval(t) };
};
const ticksBetween = (ticks: number[], from: number, to: number) => ticks.filter((t) => t >= from && t <= to).length;

const viaPort = (url: string, port: number) => {
  const u = new URL(url);
  u.port = String(port);
  return u.toString();
};

async function until(cond: () => Promise<boolean>, ms: number): Promise<boolean> {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (await cond()) return true;
    await sleep(100);
  }
  return cond();
}

describe('instance lock against a real PostgreSQL test database', () => {
  const open: InstanceLock[] = [];
  const acquire = async (
    key: readonly [number, number],
    over: { heartbeatMs?: number; onLost?: (r: InstanceLockLostReason) => void; url?: string; ticks?: number[] } = {},
  ) => {
    const lock = await acquireInstanceLock({
      url: over.url ?? db.target.url, createPool: createPhysicalPool, key, heartbeatMs: over.heartbeatMs ?? 1000, onLost: over.onLost ?? (() => {}),
      ...(over.ticks ? { schedule: recordingSchedule(over.ticks) } : {}),
    });
    open.push(lock);
    return lock;
  };

  before(async () => {
    if (!pgConfigured) return;
    db = await TestDb.open();
    observer = createPhysicalPool({ url: db.target.url, max: 2, applicationName: 'physical_test_observer' });
  });
  after(async () => {
    for (const l of open) await l.release().catch(() => undefined);
    await observer?.end().catch(() => undefined);
    await db?.close();
  });

  pgTest('a second instance is refused at once without waiting; another key is unaffected; release frees the lock for the next one', async () => {
    const key = testInstanceLockKey();
    const a = await acquire(key);
    assert.deepEqual(await holders(key), [a.backendPid], 'exactly one session holds it: the lock connection');
    const t0 = Date.now();
    const e = await acquire(key).then(() => null, (x: unknown) => x);
    assert.ok(e instanceof InstanceLockHeldError, `expected InstanceLockHeldError, got ${e instanceof Error ? `${e.name}: ${e.message}` : String(e)}`);
    assert.ok(Date.now() - t0 < 2000, 'no waiting');
    assert.ok(!String((e as Error).message).includes(db.target.url));
    const other = await acquire(testInstanceLockKey());
    await other.release();
    await a.release();
    assert.deepEqual(await holders(key), []);
    const b = await acquire(key);
    assert.deepEqual(await holders(key), [b.backendPid]);
    await b.release();
    assert.deepEqual(await holders(key), []);
  });

  pgTest('three instances at once: exactly one gets the lock, two are refused', async () => {
    for (let round = 0; round < 3; round += 1) {
      const key = testInstanceLockKey();
      const out = await Promise.allSettled([acquire(key), acquire(key), acquire(key)]);
      const won = out.filter((o): o is PromiseFulfilledResult<InstanceLock> => o.status === 'fulfilled');
      assert.equal(won.length, 1, `round ${round}`);
      assert.ok(out.filter((o) => o.status === 'rejected').every((o) => (o as PromiseRejectedResult).reason instanceof InstanceLockHeldError));
      assert.deepEqual(await holders(key), [won[0]!.value.backendPid]);
      await won[0]!.value.release();
      assert.deepEqual(await holders(key), []);
    }
  });

  pgTest('heartbeats while healthy report nothing; a graceful release leaves no lock and never calls onLost', async () => {
    const key = testInstanceLockKey();
    const lost: string[] = [];
    const a = await acquire(key, { heartbeatMs: 200, onLost: (r) => void lost.push(r) });
    await sleep(1200); // about six heartbeats
    assert.deepEqual(lost, []);
    assert.equal(a.lost, false);
    await a.release();
    await sleep(300);
    assert.deepEqual(lost, []);
    assert.deepEqual(await holders(key), []);
  });

  pgTest('the lock backend terminated (pg_terminate_backend): onLost on the FIRST tick after it, exactly once; the lock is free afterwards', async () => {
    const key = testInstanceLockKey();
    const lost: Array<[InstanceLockLostReason, number]> = [];
    const ticks: number[] = [];
    const a = await acquire(key, { heartbeatMs: 200, ticks, onLost: (r) => void lost.push([r, Date.now()]) });
    await sleep(500);
    await observer.query('SELECT pg_terminate_backend($1)', [a.backendPid]);
    const terminatedAt = Date.now();
    assert.ok(await until(async () => lost.length > 0, 10_000), 'onLost was called');
    await sleep(600); // more ticks would have passed
    assert.equal(lost.length, 1, 'exactly once');
    assert.equal(lost[0]![0], 'check_failed');
    const took = lost[0]![1] - terminatedAt;
    assert.equal(ticksBetween(ticks, terminatedAt, lost[0]![1]), 1, `detected by the first check after the termination (after ${took} ms)`);
    assert.ok(took <= 5_000, `sanity bound (took ${took} ms)`);
    assert.equal(a.lost, true);
    assert.ok(await until(async () => (await holders(key)).length === 0, 3000));
    const b = await acquire(key);
    await b.release();
  });

  pgTest('silent network: check_timeout 3-4 intervals after it went silent; the server still holds the lock until release, so no second instance starts', async () => {
    const T = 400;
    const key = testInstanceLockKey();
    const proxy = await blackHoleProxy(db.target.port);
    try {
      const lost: Array<[InstanceLockLostReason, number]> = [];
      const ticks: number[] = [];
      const a = await acquire(key, { url: viaPort(db.target.url, proxy.port), heartbeatMs: T, ticks, onLost: (r) => void lost.push([r, Date.now()]) });
      await sleep(T * 2); // healthy checks through the proxy
      assert.deepEqual(lost, []);
      const frozenAt = Date.now();
      proxy.freeze();
      assert.ok(await until(async () => lost.length > 0, 20_000), 'onLost was called');
      const took = lost[0]![1] - frozenAt;
      assert.equal(lost[0]![0], 'check_timeout');
      // The first tick after the freeze sends a check into the black hole (or one is already in flight); the third tick after that
      // check started declares the loss: 3 ticks if a check was in flight at the freeze, otherwise 4.
      const n = ticksBetween(ticks, frozenAt, lost[0]![1]);
      assert.ok(n === 3 || n === 4, `detected on tick ${n} after the network went silent (after ${took} ms, T = ${T})`);
      assert.deepEqual(await holders(key), [a.backendPid], 'the server still holds the lock for the silent session');
      const second = await acquire(key).then(() => null, (x: unknown) => x);
      assert.ok(second instanceof InstanceLockHeldError, 'a second instance is refused while the old one may still run');
      const t0 = Date.now();
      await a.release();
      assert.ok(Date.now() - t0 < 500, `release after a loss destroys at once (took ${Date.now() - t0} ms)`);
      assert.deepEqual(await holders(key), [a.backendPid], 'still held: the server has not noticed the dead network yet');
      proxy.cut(); // the server's TCP timeout runs out
      assert.ok(await until(async () => (await holders(key)).length === 0, 5000), 'the lock came free');
      const left = await observer.query('SELECT count(*)::int AS n FROM pg_stat_activity WHERE pid = $1', [a.backendPid]);
      assert.equal(left.rows[0]?.['n'], 0, 'no session or query of the lock connection remains on the server');
      assert.equal(lost.length, 1);
      const next = await acquire(key);
      await next.release();
    } finally {
      await proxy.close();
    }
  });

  pgTest('slow but connected: a check answering too late is a loss, yet the lock stays held until release (never freed behind a running server)', async () => {
    const T = 300;
    const key = testInstanceLockKey();
    const proxy = await blackHoleProxy(db.target.port);
    try {
      const lost: InstanceLockLostReason[] = [];
      const a = await acquire(key, { url: viaPort(db.target.url, proxy.port), heartbeatMs: T, onLost: (r) => void lost.push(r) });
      proxy.stall();
      assert.ok(await until(async () => lost.length > 0, 20_000), 'onLost was called');
      assert.deepEqual(lost, ['check_timeout']);
      await sleep(T * 2); // the owner is still shutting down
      assert.deepEqual(await holders(key), [a.backendPid], 'the lock is still held: the session was not closed on the loss');
      assert.ok((await acquire(key).then(() => null, (x: unknown) => x)) instanceof InstanceLockHeldError, 'no second instance meanwhile');
      await a.release(); // the owner has stopped: now the close passes through
      assert.ok(await until(async () => (await holders(key)).length === 0, 5000), 'release freed the lock');
      const next = await acquire(key);
      await next.release();
    } finally {
      await proxy.close();
    }
  });

  pgTest('release while a check hangs on a silent network: destroyed at the one-interval limit; onLost is never called', async () => {
    const T = 600;
    const key = testInstanceLockKey();
    const proxy = await blackHoleProxy(db.target.port);
    try {
      const lost: string[] = [];
      const a = await acquire(key, { url: viaPort(db.target.url, proxy.port), heartbeatMs: T, onLost: (r) => void lost.push(r) });
      proxy.freeze();
      await sleep(T + 100); // one tick has sent a check into the black hole
      const t0 = Date.now();
      await a.release();
      const took = Date.now() - t0;
      assert.ok(took <= T + 1000 + 300, `release took ${took} ms (limit: one interval + the 1 s pool bound)`);
      assert.deepEqual(lost, [], 'a release is not a loss');
      proxy.cut();
      assert.ok(await until(async () => (await holders(key)).length === 0, 5000));
    } finally {
      await proxy.close();
    }
  });

  pgTest('release on a silent network with no check running: the unlock never answers and is destroyed at the limit', async () => {
    const T = 600;
    const key = testInstanceLockKey();
    const proxy = await blackHoleProxy(db.target.port);
    try {
      const a = await acquire(key, { url: viaPort(db.target.url, proxy.port), heartbeatMs: T });
      proxy.freeze();
      const t0 = Date.now();
      await a.release(); // pg_advisory_unlock goes into the black hole
      const took = Date.now() - t0;
      assert.ok(took >= T - 50 && took <= T + 1000 + 300, `release took ${took} ms`);
      assert.deepEqual(await holders(key), [a.backendPid], 'the unlock never reached the server');
      proxy.cut();
      assert.ok(await until(async () => (await holders(key)).length === 0, 5000));
    } finally {
      await proxy.close();
    }
  });

  pgTest('a process killed while holding the lock: the lock comes free without release(), and the next instance starts', async () => {
    const key = testInstanceLockKey();
    const child = spawn(process.execPath, [CHILD], {
      env: { ...process.env, PT_INSTANCE_LOCK_A: String(key[0]), PT_INSTANCE_LOCK_B: String(key[1]) },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    const exited = new Promise<void>((r) => child.once('exit', () => r()));
    try {
      const line = await new Promise<string>((resolve, reject) => {
        let buf = '';
        child.stdout.on('data', (d: Buffer) => {
          buf += d.toString('utf8');
          const nl = buf.indexOf('\n');
          if (nl >= 0) resolve(buf.slice(0, nl));
        });
        child.once('exit', (code) => reject(new Error(`holdChild exited early (${code})`)));
        setTimeout(() => reject(new Error('holdChild did not report the lock')), 20_000).unref();
      });
      const info = JSON.parse(line) as { locked: boolean; backendPid: number };
      assert.equal(info.locked, true);
      assert.deepEqual(await holders(key), [info.backendPid]);
      assert.ok((await acquire(key).then(() => null, (x: unknown) => x)) instanceof InstanceLockHeldError, 'refused while the child runs');
      child.kill('SIGKILL');
      await exited;
      const freed = await until(async () => (await holders(key)).length === 0, 10_000);
      assert.ok(freed, 'the server released the dead session within 10 s');
      const next = await acquire(key);
      assert.deepEqual(await holders(key), [next.backendPid]);
      await next.release();
    } finally {
      if (child.exitCode === null) child.kill('SIGKILL');
    }
  });

  pgTest('separate from the migration and audit locks: migrations and audited transactions run while the instance lock is held', async () => {
    const key = testInstanceLockKey();
    const a = await acquire(key);
    const f = await db.fresh({ poolMax: 2 }); // runs every migration under the migration lock
    const uow = new UnitOfWork({ pool: f.pool, auditSecret: randomBytes(36).toString('base64url') });
    await uow.run(async (tx) => {
      await tx.audit.append({ actorId: 'system', action: 'lock.check', payload: { ok: true } }); // takes the audit advisory lock
    });
    assert.equal(Number((await f.pool.query(`SELECT count(*)::int AS v FROM physical_audit`)).rows[0]?.['v']), 1);
    assert.deepEqual(await holders(key), [a.backendPid], 'the instance lock was never touched');
    assert.deepEqual(await holders(f.lockKey), [], 'the migration lock was released after migrating');
    await a.release();
    await f.pool.end();
  });
});
