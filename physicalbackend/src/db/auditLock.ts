// Audit store for use INSIDE one database transaction.
//
// Why it exists: the audit chain needs one writer at a time. Outside a transaction AuditLog copes with a lost race by reading the head
// again and retrying. Inside a transaction that does not work: a unique violation aborts the whole transaction (SQLSTATE 25P02 for every
// later statement). So here the race is prevented instead of repaired. The first read of the head takes a transaction level advisory lock.
// PostgreSQL releases it at COMMIT or ROLLBACK, on every path, including a dropped connection.
//
// Required order in a command (kept by the caller, not enforced here): business row locks, business changes, then this lock, the head
// read, the audit appends, COMMIT. Deadlocks are not ruled out: PostgreSQL aborts one transaction of a cycle (40P01) and UnitOfWork rolls it back.
import { AuditError, AuditConflictError, type AuditRecord, type AuditStore } from '../lib/audit.ts';
import type { SqlQueryable } from './pgTypes.ts';
import { PostgresAuditStore } from './postgresAuditStore.ts';

// Advisory lock key pair ('phys', 'audt'). Both values are valid int4. The migration runner uses ('phys', 'migr').
export const AUDIT_LOCK_KEY = [1885895027, 1635018868] as const;

export class AuditLockError extends AuditError {
  constructor(message: string) {
    super(message);
    this.name = 'AuditLockError';
  }
}

export class LockingAuditStore implements AuditStore {
  readonly #inner: PostgresAuditStore;
  readonly #db: SqlQueryable;
  #locking: Promise<void> | null = null;
  #held = false;

  constructor(db: SqlQueryable) {
    this.#db = db;
    this.#inner = new PostgresAuditStore(db);
  }

  get lockHeld(): boolean {
    return this.#held;
  }

  // Waits for the lock (bounded by the pool's lock_timeout). A failure is remembered: the transaction is unusable after it.
  #lock(): Promise<void> {
    this.#locking ??= (async () => {
      await this.#db.query('SELECT pg_advisory_xact_lock($1::int, $2::int)', [AUDIT_LOCK_KEY[0], AUDIT_LOCK_KEY[1]]);
      this.#held = true;
    })();
    return this.#locking;
  }

  // The head is always read AFTER the lock is held.
  async last(): Promise<AuditRecord | null> {
    await this.#lock();
    return this.#inner.last();
  }

  async append(record: AuditRecord): Promise<void> {
    if (!this.#held) throw new AuditLockError('audit lock is not held: read the head with last() before appending');
    try {
      await this.#inner.append(record);
    } catch (err) {
      // Someone wrote to the chain without taking the lock. The transaction is aborted now, so AuditLog's retry cannot work.
      // Say so once, clearly, and let the caller roll back.
      if (err instanceof AuditConflictError) {
        throw new AuditLockError('the audit chain moved while this transaction held the audit lock: a writer bypassed the lock');
      }
      throw err;
    }
  }

  // Reading needs no lock. A transaction sees its own uncommitted records, so it can verify the chain it is extending.
  readFrom(seq: number, limit: number): Promise<AuditRecord[]> {
    return this.#inner.readFrom(seq, limit);
  }
}
