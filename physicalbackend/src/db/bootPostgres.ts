// Start-up of the PostgreSQL layer. PostgreSQL is the primary database of physical bingo.
// There is NO fallback: if anything here fails, the service does not start.
//
// Order (Stage 4G):
//   1. validate config, create the main pool, check which database we reached
//   2. the INSTANCE LOCK (src/db/instanceLock.ts) on its own one-connection pool, before anything is written. Held by another server:
//      StartupError, nothing written, both pools closed. From here on its heartbeat runs; a loss closes the write gate.
//   3. migrations, confirm the schema, verify the whole audit chain
//   4. RECOVERY (src/services/recoveryService.ts): validate every round's history in one read snapshot, pause the rounds a crash left
//      drawing ('round.recovered'). A damaged history stops the start-up.
//   5. write "service.started"
// Any failure after step 1 closes both pools (the instance lock last).
//
// The write gate: every UnitOfWork this runtime hands out (runtime.uow, and the one recovery uses) refuses to begin, and refuses to
// commit, once the instance lock is lost (WritesStoppedError). "service.stopped" is not written after a loss either.
//
// stop(): service.stopped (unless the lock was lost), close the main pool, then release the instance lock LAST, so no other server
// can start while this one still has connections. The steps before the release share PG_STOP_BUDGET_MS; the release itself is
// bounded by the instance lock (one heartbeat interval plus one second, LOCK_RELEASE_RESERVE_MS).
import { parsePostgresUrl, type PhysicalConfig } from '../config.ts';
import { AuditLog, type Anchor } from '../lib/audit.ts';
import { log } from '../lib/log.ts';
import { RecoveryDamageError, RecoveryService, type RecoveryReport } from '../services/recoveryService.ts';
import { RoundService } from '../services/roundService.ts';
import {
  INSTANCE_HEARTBEAT_MS, InstanceLockHeldError, acquireInstanceLock, type InstanceLock, type InstanceLockLostReason,
} from './instanceLock.ts';
import { runMigrations, type Migration, type RunResult } from './migrate.ts';
import type { SqlPool } from './pgTypes.ts';
import { createPhysicalPool, validateConnection, type ConnectionInfo, type PoolOptions } from './postgres.ts';
import { PostgresAuditStore } from './postgresAuditStore.ts';
import { UnitOfWork } from './unitOfWork.ts';

export class StartupError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'StartupError';
  }
}

export type PostgresBootConfig = Pick<PhysicalConfig, 'databaseUrl' | 'databasePoolMax' | 'auditSecret' | 'nodeEnv'>;

// Shutdown budget (the lifecycle forces an exit after 10 s): up to 6 s are reserved for releasing the instance lock, so
// service.stopped and closing the main pool get PG_STOP_BUDGET_MS together.
export const LOCK_RELEASE_RESERVE_MS = 6_000;
export const PG_STOP_BUDGET_MS = 1_500;

export interface BootOptions {
  // Tests inject a pool factory (for example one that sets a search_path). Production uses the default. Used for both pools.
  readonly createPool?: (opts: PoolOptions) => SqlPool;
  readonly migrations?: readonly Migration[];
  readonly lockKey?: readonly [number, number]; // migration lock
  readonly instanceLockKey?: readonly [number, number]; // default INSTANCE_LOCK_KEY; tests pass their own
  readonly instanceHeartbeatMs?: number; // default 5 s
  // Called once when the instance lock is lost (after start-up too). The owner must stop the server: src/server.ts maps it to
  // lifecycle.shutdown('instance lock lost', 1). Writes are already refused when it is called.
  readonly onInstanceLockLost?: (reason: InstanceLockLostReason) => void;
  readonly now?: () => Date;
}

export interface PostgresRuntime {
  readonly pool: SqlPool;
  readonly audit: AuditLog;
  readonly uow: UnitOfWork; // the write gate applies to it
  readonly connection: ConnectionInfo;
  readonly migrations: RunResult;
  readonly chain: { readonly count: number; readonly head: Anchor | null };
  readonly recovery: { readonly roundsValidated: number; readonly recovered: readonly string[] };
  readonly writesAllowed: () => boolean;
  // service.stopped (best effort, not after a lock loss), closes the pool, then releases the instance lock. Safe to call more than once.
  stop(): Promise<void>;
}

const ACTOR = 'system';

// Resolves when p settles or after ms, whichever is first. Never rejects. true = settled in time.
function within(p: Promise<unknown>, ms: number): Promise<boolean> {
  let t: ReturnType<typeof setTimeout> | undefined;
  return Promise.race([
    p.then(() => true, () => true),
    new Promise<boolean>((r) => {
      t = setTimeout(() => r(false), Math.max(0, ms));
      t.unref?.();
    }),
  ]).finally(() => clearTimeout(t));
}

// Recovery uses this RoundService for recoverPause() only. Creating a round needs the approved commission, which recovery never
// reads: a creation through this instance is refused.
const NO_COMMISSION = { approvedOperatorBp: async () => null };

export async function bootPostgres(cfg: PostgresBootConfig, opts: BootOptions = {}): Promise<PostgresRuntime> {
  if (!cfg.databaseUrl) {
    throw new StartupError('PHYSICAL_DATABASE_URL is required. PostgreSQL is the primary database and there is no MongoDB fallback.');
  }
  const problems: string[] = [];
  const target = parsePostgresUrl('PHYSICAL_DATABASE_URL', cfg.databaseUrl, problems, cfg.nodeEnv);
  if (!target) throw new StartupError(problems.join('; '));

  const create = opts.createPool ?? createPhysicalPool;
  const pool = create({ url: cfg.databaseUrl, max: cfg.databasePoolMax });
  let lock: InstanceLock | null = null;
  let lostReason: InstanceLockLostReason | null = null;
  const writesAllowed = () => lostReason === null;
  try {
    const connection = await validateConnection(pool, { database: target.database });

    try {
      lock = await acquireInstanceLock({
        url: cfg.databaseUrl,
        createPool: create,
        ...(opts.instanceLockKey ? { key: opts.instanceLockKey } : {}),
        heartbeatMs: opts.instanceHeartbeatMs ?? INSTANCE_HEARTBEAT_MS,
        onLost: (reason) => {
          lostReason = reason; // closes the write gate before anyone is told
          log.error('instance lock lost: writes stopped', { reason });
          opts.onInstanceLockLost?.(reason);
        },
      });
    } catch (err) {
      if (err instanceof InstanceLockHeldError) throw new StartupError(err.message);
      throw err;
    }

    const migrations = await runMigrations(pool, {
      ...(opts.migrations ? { migrations: opts.migrations } : {}),
      ...(opts.lockKey ? { lockKey: opts.lockKey } : {}),
    });

    // Do not trust "the runner said OK": ask the database whether the audit table is really there.
    const present = await pool.query(`SELECT to_regclass('physical_audit') AS t`);
    if (present.rows[0]?.['t'] === null || present.rows[0]?.['t'] === undefined) {
      throw new StartupError('the physical_audit table is missing after migration');
    }

    const audit = new AuditLog(new PostgresAuditStore(pool), cfg.auditSecret, opts.now ? { now: opts.now } : {});
    const verified = await audit.verify();
    if (!verified.ok) {
      throw new StartupError(
        `audit chain verification failed${verified.seq === null ? '' : ` at seq ${verified.seq}`}: ${verified.reason}. The service will not start until a person has looked at this.`,
      );
    }

    const uow = new UnitOfWork({ pool, auditSecret: cfg.auditSecret, writesAllowed, ...(opts.now ? { now: opts.now } : {}) });
    let report: RecoveryReport;
    try {
      report = await new RecoveryService({ pool, rounds: new RoundService({ uow, db: pool, commission: NO_COMMISSION }) }).run();
    } catch (err) {
      if (err instanceof RecoveryDamageError) throw new StartupError(`${err.message}. The service will not start until a person has looked at this.`);
      throw err;
    }

    if (!writesAllowed()) throw new StartupError('the instance lock was lost during start-up');
    await audit.append({
      actorId: ACTOR,
      action: 'service.started',
      payload: { nodeEnv: cfg.nodeEnv, migrationsApplied: migrations.applied, chainRecordsBefore: verified.count },
    });

    const heldLock = lock;
    let stopped: Promise<void> | null = null;
    return {
      pool,
      audit,
      uow,
      connection,
      migrations,
      chain: { count: verified.count, head: verified.head },
      recovery: { roundsValidated: report.roundsValidated, recovered: report.recovered },
      writesAllowed,
      stop() {
        stopped ??= (async () => {
          const deadline = Date.now() + PG_STOP_BUDGET_MS;
          if (writesAllowed()) {
            // The missing record, when this fails or runs out of time, is visible in the chain as a start without a stop.
            await within(audit.append({ actorId: ACTOR, action: 'service.stopped', payload: {} }), deadline - Date.now());
          }
          if (!(await within(pool.end(), deadline - Date.now()))) log.warn('postgres pool did not close in time', { budgetMs: PG_STOP_BUDGET_MS });
          await heldLock.release(); // last; bounded by the instance lock itself
        })();
        return stopped;
      },
    };
  } catch (err) {
    await pool.end().catch(() => undefined);
    await lock?.release().catch(() => undefined);
    throw err;
  }
}
