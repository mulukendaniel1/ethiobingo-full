// The instance lock (Stage 4G, decision D5): at most one physical bingo server runs against a database. Not yet wired into boot
// (that is Checkpoint D).
//
//   connection  a dedicated pool of exactly ONE connection, created only for this lock (D8). The main pool is not touched.
//   acquire     pg_try_advisory_lock once, never waiting. Taken by another session -> InstanceLockHeldError, and the lock pool is closed.
//   lifetime    a session-level lock: held until release(), or until the connection closes (process exit, crash, termination).
//   heartbeat   every 5 s (D7, unref'd): the lock connection asks pg_locks whether IT still holds the lock (filtered by both key halves,
//               objsubid 2 and its own backend pid). At most ONE check runs at a time; a tick that finds the previous check still
//               running starts nothing. A confirmed missing lock or a failed query -> onLost at once (when that answer arrives). A SLOW
//               answer is not a loss: a check may stay unanswered until the INSTANCE_CHECK_TIMEOUT_INTERVALS-th tick after it started
//               (3 x 5 s = 15 s, the server's statement_timeout); still unanswered then -> onLost('check_timeout'). onLost fires exactly
//               once, the heartbeat stops for good, and a late answer changes nothing.
//   on loss     the lock connection is NOT closed here. If the lock is in fact still held (a slow server, a silent network) it stays held
//               until the owner has stopped the server and calls release(), so the lock is never freed behind a running server.
//               The owner must call release() (or exit) after onLost.
//   release     idempotent and bounded: every step shares one limit of one heartbeat interval, plus RELEASE_END_MS for closing the pool.
//               Not lost: wait for a check in flight, pg_advisory_unlock, close. Lost, or anything not answered within the limit: destroy
//               the connection (pg force-closes a socket with a query running; closing the session ends the lock). onLost is never
//               called after release() began.
//
// Keys: the instance key is separate from the migration lock (migrate.ts DEFAULT_LOCK_KEY) and the audit lock (auditLock.ts); keys equal
// to either are refused. Advisory locks are database-wide, so tests pass their own key (testInstanceLockKey) and never collide.
import { randomInt } from 'node:crypto';
import { log } from '../lib/log.ts';
import { AUDIT_LOCK_KEY } from './auditLock.ts';
import { DEFAULT_LOCK_KEY } from './migrate.ts';
import type { SqlClient, SqlPool } from './pgTypes.ts';
import type { PoolOptions } from './postgres.ts';

// 'phys' 'inst', in the same style as the migration ('phys' 'migr') and audit ('phys' 'audt') keys.
export const INSTANCE_LOCK_KEY: readonly [number, number] = [1885895027, 1768846196];
export const INSTANCE_HEARTBEAT_MS = 5_000;
export const INSTANCE_CHECK_TIMEOUT_INTERVALS = 3;
// The last step of release(): closing the pool. After a destroy this is immediate; the bound only guards against a stuck socket.
const RELEASE_END_MS = 1_000;
// Test keys use 'inst' as their FIRST half; every migration and audit key starts with 'phys', so a test key never equals one.
const TEST_KEY_CLASS = 1768846196;

export type InstanceLockLostReason = 'lock_missing' | 'check_failed' | 'check_timeout';

export class InstanceLockHeldError extends Error {
  constructor() {
    super('another physical bingo server instance is running (instance lock held)');
    this.name = 'InstanceLockHeldError';
  }
}

export class InstanceLockError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'InstanceLockError';
  }
}

// A repeating timer. The default is setInterval with unref(), so the heartbeat never keeps the process alive; unit tests drive ticks by hand.
export type Schedule = (tick: () => void, everyMs: number) => { stop(): void };
const defaultSchedule: Schedule = (tick, everyMs) => {
  const t = setInterval(tick, everyMs);
  t.unref?.();
  return { stop: () => clearInterval(t) };
};

export interface InstanceLockLogger {
  warn(message: string, fields: Record<string, unknown>): void;
}

export interface InstanceLockOptions {
  readonly url: string; // never logged
  readonly createPool: (opts: PoolOptions) => SqlPool; // createPhysicalPool in production; called with max: 1
  readonly onLost: (reason: InstanceLockLostReason) => void;
  readonly key?: readonly [number, number];
  readonly heartbeatMs?: number;
  readonly schedule?: Schedule;
  readonly logger?: InstanceLockLogger;
}

export interface InstanceLock {
  readonly key: readonly [number, number];
  readonly backendPid: number;
  readonly lost: boolean;
  release(): Promise<void>;
}

// Resolves to the promise's value, or to false when it has not settled within ms. Never rejects.
function within(p: Promise<boolean>, ms: number): Promise<boolean> {
  let t: ReturnType<typeof setTimeout> | undefined;
  return Promise.race([
    p.catch(() => false),
    new Promise<boolean>((r) => {
      t = setTimeout(() => r(false), Math.max(0, ms));
      t.unref?.();
    }),
  ]).finally(() => clearTimeout(t));
}

const INT32 = (n: number) => Number.isInteger(n) && n >= -(2 ** 31) && n < 2 ** 31;
const sameKey = (a: readonly [number, number], b: readonly [number, number]) => a[0] === b[0] && a[1] === b[1];

function checkKey(key: readonly [number, number]): void {
  if (key.length !== 2 || !INT32(key[0]) || !INT32(key[1])) throw new InstanceLockError('instance lock key must be two 32-bit integers');
  if (sameKey(key, DEFAULT_LOCK_KEY) || sameKey(key, AUDIT_LOCK_KEY)) throw new InstanceLockError('instance lock key must differ from the migration and audit lock keys');
}

// A fresh key for one test: never the production key, never a migration or audit key.
export function testInstanceLockKey(): readonly [number, number] {
  return [TEST_KEY_CLASS, randomInt(1, 2 ** 31 - 1)];
}

// pg_locks shows a two-int4 advisory lock as classid = key[0], objid = key[1] (both as unsigned oid), objsubid = 2.
const HELD_SQL = `SELECT count(*)::int AS n FROM pg_locks
  WHERE locktype = 'advisory' AND pid = pg_backend_pid() AND granted AND objsubid = 2
    AND classid = ($1::bigint & 4294967295)::oid AND objid = ($2::bigint & 4294967295)::oid`;

export async function acquireInstanceLock(opts: InstanceLockOptions): Promise<InstanceLock> {
  const key = opts.key ?? INSTANCE_LOCK_KEY;
  checkKey(key);
  const heartbeatMs = opts.heartbeatMs ?? INSTANCE_HEARTBEAT_MS;
  if (!Number.isInteger(heartbeatMs) || heartbeatMs < 10 || heartbeatMs > 60_000) throw new InstanceLockError('heartbeat must be 10 ms to 60 s');
  const logger = opts.logger ?? { warn: (m, f) => log.warn(m, f) };
  const schedule = opts.schedule ?? defaultSchedule;

  const pool = opts.createPool({ url: opts.url, max: 1, applicationName: 'physicalbackend-instance-lock' });
  let client: SqlClient;
  try {
    client = await pool.connect();
  } catch (err) {
    await pool.end().catch(() => undefined);
    throw err;
  }

  let backendPid: number;
  try {
    const r = await client.query('SELECT pg_try_advisory_lock($1::int, $2::int) AS ok, pg_backend_pid() AS pid', [key[0], key[1]]);
    const row = r.rows[0];
    if (row?.['ok'] !== true) {
      client.release();
      await pool.end().catch(() => undefined);
      throw new InstanceLockHeldError();
    }
    backendPid = Number(row['pid']);
  } catch (err) {
    if (!(err instanceof InstanceLockHeldError)) {
      client.release(true);
      await pool.end().catch(() => undefined);
    }
    throw err;
  }

  let lost = false;
  let releasing: Promise<void> | null = null;
  let inFlight: Promise<void> | null = null;
  let waitedTicks = 0;

  const endPool = () => within(pool.end().then(() => true), RELEASE_END_MS);
  const closeBroken = async () => {
    try {
      client.release(true); // destroy: closing the session ends the lock if the server still had it
    } catch {
      // already released
    }
    await endPool();
  };

  const loseLock = (reason: InstanceLockLostReason) => {
    if (lost || releasing !== null) return;
    lost = true;
    timer.stop();
    logger.warn('instance lock lost', { reason });
    try {
      opts.onLost(reason);
    } catch {
      // the caller's handler must not break the lock's own cleanup
    }
  };

  const check = async () => {
    try {
      const r = await client.query(HELD_SQL, [key[0], key[1]]);
      if (releasing === null && Number(r.rows[0]?.['n']) !== 1) loseLock('lock_missing');
    } catch {
      if (releasing === null) loseLock('check_failed');
    }
  };

  const timer = schedule(() => {
    if (lost || releasing !== null) return;
    if (inFlight !== null) {
      waitedTicks += 1; // the previous check is still running: give it up to INSTANCE_CHECK_TIMEOUT_INTERVALS intervals
      if (waitedTicks >= INSTANCE_CHECK_TIMEOUT_INTERVALS) loseLock('check_timeout');
      return;
    }
    waitedTicks = 0;
    inFlight = check().finally(() => {
      inFlight = null;
    });
  }, heartbeatMs);

  return {
    key,
    backendPid,
    get lost() {
      return lost;
    },
    release() {
      releasing ??= (async () => {
        timer.stop();
        // Lost: the session is dead or its lock is in doubt. Destroy it now: no unlock, no waiting for a check.
        if (lost) return closeBroken();
        const deadline = Date.now() + heartbeatMs;
        if (inFlight !== null && !(await within(inFlight.then(() => true), deadline - Date.now()))) return closeBroken();
        const unlock = client.query('SELECT pg_advisory_unlock($1::int, $2::int) AS ok', [key[0], key[1]]).then(() => true);
        if (!(await within(unlock, deadline - Date.now()))) return closeBroken(); // failed or unanswered
        client.release();
        await endPool();
      })();
      return releasing;
    },
  };
}
