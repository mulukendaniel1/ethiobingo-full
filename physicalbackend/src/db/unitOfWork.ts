// One database transaction for one business command. Business rows, the history rows and the audit record commit together or not at all.
//
// Flow of UnitOfWork.run(fn):
//   1. take one connection from the pool
//   2. BEGIN ISOLATION LEVEL READ COMMITTED  (the audit head read after the lock must see every committed record)
//   2b. the session fence (B3), only for the HTTP unit of work (requireSession: true): the shared fence lock on the request's token,
//        then the revocation SELECT on its full fingerprint (revocationRepository.ts fence, two statements so the SELECT takes its
//        snapshot after the lock was granted). A revoked token: SessionRevokedError, rolled back, nothing written.
//        runExclusive(fn) takes the lock exclusive instead: POST /logout only (correction C1). Never shared first, so
//        two logouts of one token never hold shared and wait to upgrade (no deadlock), and a second logout waits instead of failing.
//   3. fn(tx): business statements through tx.query, audit records through tx.audit.append
//        (the first audit append takes the audit lock before it reads the head, see auditLock.ts)
//   3b. whatever the callback did (returned, threw, rejected), tx is closed and EVERY tracked operation (query, audit append, verify)
//        is awaited to the end. Only then does the transaction commit or roll back. A connection is never released, and ROLLBACK is
//        never sent, while a tracked operation is still running on it.
//   4. checks before COMMIT:
//        a. no statement and no audit append failed (a failure the callback swallowed still rolls everything back)
//        b. at least one audit record was written (unless the caller said otherwise on purpose)
//        c. the audit records stamped with THIS transaction (xmin = pg_current_xact_id()::xid, the comparison proven in
//           test/pg.txid.test.ts) are exactly the ones tx.audit wrote. A hand written audit insert, or a savepoint that changed xmin,
//           fails here instead of at the database trigger.
//   4d. the write gate (Stage 4G): when the server lost its instance lock, writes are stopped. The gate is asked before a connection
//       is taken (a new transaction never starts) and again right before COMMIT (a transaction that was running rolls back).
//   5. COMMIT. The Stage 4A deferred triggers run now and are the last line of defence.
//   6. on any error: wait for tracked operations, then ROLLBACK. The connection goes back to the pool in every case, and is destroyed if
//      ROLLBACK or COMMIT failed.
//
// Database errors never leave this class raw. A PostgreSQL error carries row values in detail, where, internalQuery and friends (a
// CHECK failure on physical_rounds lists the whole failing row: ball order and salt included). Every database error the callback
// receives from tx, and every one run() throws (a failed connection attempt, the first failure it remembered, a COMMIT failure, an
// error the callback threw), is replaced by a TxDatabaseError that keeps only the SQLSTATE, the severity, the schema, table, column,
// type and constraint names and the server message. Other errors (our own, transport errors without server fields) pass through
// unchanged.
//
// Session context (B3, src/lib/sessionContext.ts). Checked before a connection is taken:
//   requireSession: true   (the HTTP unit of work, built in server.ts) refuses without a session context: SessionContextMissingError.
//                          A lost context therefore fails closed, it never skips the fence.
//   default                (boot, recovery, system work, logout's own transaction) refuses INSIDE a session context:
//                          SessionContextUnexpectedError (G6). HTTP write code wired to this unit of work fails loudly instead of
//                          writing without the fence. Its behaviour is otherwise unchanged.
// The fingerprint is read once, when run() starts: the fence of this transaction always uses that request's token.
//
// Lock order. Required order inside one command, kept by the caller (this class does NOT enforce it, except step 0):
//   0. the session fence (taken by this class right after BEGIN, HTTP unit of work only; shared, or exclusive for logout)
//   1. acquire the business row locks (SELECT ... FOR UPDATE)
//   2. make the business changes
//   3. acquire the audit advisory lock   (taken by the first tx.audit.append / tx.audit.verify, see auditLock.ts)
//   4. read the audit head
//   5. append the audit records
//   6. commit
// Deadlocks are not ruled out. Two commands that lock business rows in different orders can deadlock. PostgreSQL detects that (40P01),
// aborts one transaction and this class rolls it back and releases the connection. Keeping the audit lock last only means the audit lock
// never takes part in a cycle with a business row lock, when callers follow the order. Nothing here checks it.
//
// The callback never sees the connection. tx.query accepts one statement of a short allow list (SELECT, INSERT, UPDATE, DELETE, WITH,
// SHOW). Savepoints, transaction control, SET, DDL and multi-statement text are refused. This is a guard against mistakes in our own
// code, not a defence against hostile code. After the transaction ends, tx stops working, so a kept reference can never run on a
// connection another request has already taken from the pool.
import { AuditLog, type AuditEntryInput, type AuditRecord, type VerifyResult } from '../lib/audit.ts';
import { current as currentSession } from '../lib/sessionContext.ts';
import { LockingAuditStore } from './auditLock.ts';
import type { SqlClient, SqlPool, SqlQueryable, SqlResult } from './pgTypes.ts';
import { fence, type FenceMode } from './revocationRepository.ts';
import { localSessionOpen, localSessionUsable } from './accountSessionReader.ts';

export class TxError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'TxError';
  }
}
export class TxClosedError extends TxError {
  constructor() {
    super('the transaction has ended: this tx object can no longer be used');
    this.name = 'TxClosedError';
  }
}
export class TxStatementError extends TxError {
  constructor(message: string) {
    super(message);
    this.name = 'TxStatementError';
  }
}
export class TxAuditRequiredError extends TxError {
  constructor() {
    super('the transaction wrote no audit record, so it was rolled back');
    this.name = 'TxAuditRequiredError';
  }
}
export class TxAuditMismatchError extends TxError {
  constructor(expected: number, found: number) {
    super(`audit records stamped with this transaction: ${found}, written through tx.audit: ${expected}. Rolled back.`);
    this.name = 'TxAuditMismatchError';
  }
}

// The write gate is closed: the server lost its instance lock and is shutting down (Stage 4G). Nothing was written. HTTP 503.
export class WritesStoppedError extends TxError {
  readonly code = 'writes_stopped';
  constructor() {
    super('the server is shutting down: no changes are accepted');
    this.name = 'WritesStoppedError';
  }
}

// B3. The HTTP unit of work was asked to run without a session context. Nothing was written, no connection was taken. HTTP 500.
export class SessionContextMissingError extends TxError {
  readonly code = 'session_context_missing';
  constructor() {
    super('an HTTP write needs a session context: refused before any connection was taken');
    this.name = 'SessionContextMissingError';
  }
}

// B3 (G6). The default (boot and system) unit of work was asked to run inside a session context. Nothing was written. HTTP 500.
export class SessionContextUnexpectedError extends TxError {
  readonly code = 'session_context_unexpected';
  constructor() {
    super('this unit of work does not run inside a session context: use the HTTP unit of work');
    this.name = 'SessionContextUnexpectedError';
  }
}

// B3. The session fence found the request's token revoked. Rolled back, nothing written. HTTP 401.
export class SessionRevokedError extends TxError {
  readonly code = 'session_revoked';
  constructor() {
    super('the session was revoked: nothing was written');
    this.name = 'SessionRevokedError';
  }
}

// A PostgreSQL error with everything that can hold data values removed. See sanitizeDbError().
export class TxDatabaseError extends TxError {
  readonly code: string | null;
  readonly severity: string | null;
  readonly schema: string | null;
  readonly table: string | null;
  readonly column: string | null;
  readonly dataType: string | null;
  readonly constraint: string | null;
  constructor(f: { code: string | null; severity: string | null; schema: string | null; table: string | null; column: string | null; dataType: string | null; constraint: string | null }, message: string) {
    super(message);
    this.name = 'TxDatabaseError';
    this.code = f.code;
    this.severity = f.severity;
    this.schema = f.schema;
    this.table = f.table;
    this.column = f.column;
    this.dataType = f.dataType;
    this.constraint = f.constraint;
  }
}

// Fields the server (or the driver) fills that can contain data values or SQL text. Any one of them, or a severity, marks a database error.
const DB_VALUE_FIELDS = ['detail', 'hint', 'where', 'internalQuery', 'internalPosition', 'position', 'query', 'parameters', 'values'] as const;
const SQLSTATE_RE = /^[0-9A-Z]{5}$/;
const DB_NAME_RE = /^[A-Za-z0-9_$ ]{1,63}$/;
const SEVERITY_RE = /^[A-Z]{1,10}$/;

const field = (err: object, key: string, re: RegExp): string | null => {
  const v = (err as Record<string, unknown>)[key];
  return typeof v === 'string' && re.test(v) ? v : null;
};

// Returns err itself when it is not a database error, so our own errors (and their identity) pass through unchanged. A database error
// becomes a TxDatabaseError: SQLSTATE, severity and object names are kept, everything else (detail, where, internalQuery, hint,
// position, file, line, routine, cause, any other property) is dropped. The server message is kept, except for class 22 (data
// exception), whose messages quote the input value (invalid input syntax for type ...: "<value>").
export function sanitizeDbError(err: unknown): unknown {
  if (typeof err !== 'object' || err === null || err instanceof TxDatabaseError) return err;
  const o = err as Record<string, unknown>;
  if (typeof o['severity'] !== 'string' && !DB_VALUE_FIELDS.some((k) => k in o)) return err;
  const code = field(err, 'code', SQLSTATE_RE);
  const raw = err instanceof Error ? err.message : '';
  const message = raw !== '' && !(code?.startsWith('22') ?? false) ? raw : `database error${code ? ` (SQLSTATE ${code})` : ''}`;
  return new TxDatabaseError(
    {
      code,
      severity: field(err, 'severity', SEVERITY_RE),
      schema: field(err, 'schema', DB_NAME_RE),
      table: field(err, 'table', DB_NAME_RE),
      column: field(err, 'column', DB_NAME_RE),
      dataType: field(err, 'dataType', DB_NAME_RE),
      constraint: field(err, 'constraint', DB_NAME_RE),
    },
    message,
  );
}

const ALLOWED_FIRST_WORDS: ReadonlySet<string> = new Set(['SELECT', 'INSERT', 'UPDATE', 'DELETE', 'WITH', 'SHOW']);
const AUDIT_TABLE_RE = /\bphysical_audit\b/i;

// After a failed COMMIT: may the connection go back to the pool? Yes only when PostgreSQL itself answered with a rejection that ends
// the transaction and leaves the session healthy. Everything else is treated as unsafe: connection exceptions (class 08), server
// shutdown and crash (57P01, 57P02, 57P03), out of resources (53), system errors (58, XX), transport errors (no SQLSTATE, for example
// ECONNRESET), and 40003 (statement completion unknown: the COMMIT may or may not have happened). A list of known good codes is used, not
// a list of bad ones, so an unknown code destroys the connection.
//   class 23  integrity constraint violation (deferred constraint triggers raise 23514, 23505, 23503, 23P01 at COMMIT)
//   40000, 40001, 40002, 40P01  transaction rollback (serialization failure, deadlock, integrity violation)
//   P0001     raise_exception from a PL/pgSQL trigger
const REJECTION_CODES: ReadonlySet<string> = new Set(['40000', '40001', '40002', '40P01', 'P0001']);
export function commitRejectionKeepsConnection(err: unknown): boolean {
  const code = typeof err === 'object' && err !== null ? (err as { code?: unknown }).code : undefined;
  if (typeof code !== 'string' || code.length !== 5) return false;
  return code.startsWith('23') || REJECTION_CODES.has(code);
}

// Throws TxStatementError for anything tx.query must not run. Exported for the unit tests.
export function assertAllowedStatement(text: unknown): void {
  if (typeof text !== 'string' || text.trim() === '') throw new TxStatementError('an empty statement is not allowed');
  const body = text.trim().replace(/;\s*$/, '');
  if (body.includes(';')) throw new TxStatementError('one statement per call: put values in parameters, never in the SQL text');
  const first = (/^[A-Za-z]+/.exec(body)?.[0] ?? '').toUpperCase();
  if (!ALLOWED_FIRST_WORDS.has(first)) {
    throw new TxStatementError(`${first === '' ? 'this statement' : first} is not allowed inside a transaction callback (allowed: ${[...ALLOWED_FIRST_WORDS].join(', ')})`);
  }
  if (/\b(SAVEPOINT|RELEASE\s+SAVEPOINT|ROLLBACK\s+TO)\b/i.test(body)) throw new TxStatementError('savepoints are not allowed: they break the audit transaction check');
  // Audit records are written through tx.audit only. Reading the table is fine.
  if (first !== 'SELECT' && AUDIT_TABLE_RE.test(body)) throw new TxStatementError('physical_audit is written through tx.audit only');
}

export interface TxAudit {
  append(input: AuditEntryInput): Promise<AuditRecord>;
  verify(opts?: { batch?: number }): Promise<VerifyResult>;
}

export interface Tx extends SqlQueryable {
  readonly audit: TxAudit;
}

export interface UnitOfWorkOptions {
  readonly pool: SqlPool;
  readonly auditSecret: string;
  readonly now?: () => Date;
  // Stage 4G: false once the instance lock is lost. Default: always open (tests and tools that hold no instance lock).
  readonly writesAllowed?: () => boolean;
  // B3: true for the HTTP unit of work: a session context is required and every transaction is fenced on its token. Default false:
  // a session context is refused (G6).
  readonly requireSession?: boolean;
}

export class UnitOfWork {
  readonly #pool: SqlPool;
  readonly #secret: string;
  readonly #now: (() => Date) | undefined;
  readonly #writesAllowed: () => boolean;
  readonly #requireSession: boolean;

  constructor(opts: UnitOfWorkOptions) {
    // Fail at construction, not on the first business command.
    new AuditLog(new LockingAuditStore({ query: async () => ({ rows: [], rowCount: 0 }) }), opts.auditSecret);
    this.#pool = opts.pool;
    this.#secret = opts.auditSecret;
    this.#now = opts.now;
    this.#writesAllowed = opts.writesAllowed ?? (() => true);
    this.#requireSession = opts.requireSession === true;
  }

  async run<T>(fn: (tx: Tx) => Promise<T>): Promise<T> {
    return this.#run(fn, 'shared');
  }

  // B3, correction C1: POST /logout only. The same transaction as run(), with the session fence taken EXCLUSIVE right after BEGIN.
  // Only the HTTP unit of work has it: the default unit of work has no session fence at all.
  async runExclusive<T>(fn: (tx: Tx) => Promise<T>): Promise<T> {
    if (!this.#requireSession) throw new TxError('an exclusive session fence needs the HTTP unit of work');
    return this.#run(fn, 'exclusive');
  }

  async #run<T>(fn: (tx: Tx) => Promise<T>, mode: FenceMode): Promise<T> {
    // B3: every check before any connection is taken. The fingerprint is captured here, once.
    const session = currentSession();
    if (this.#requireSession && session === undefined) throw new SessionContextMissingError();
    if (!this.#requireSession && session !== undefined) throw new SessionContextUnexpectedError();
    if (!this.#writesAllowed()) throw new WritesStoppedError(); // before any connection is taken
    let client: SqlClient;
    try {
      client = await this.#pool.connect();
    } catch (err) {
      throw sanitizeDbError(err); // no connection was taken, so there is nothing to roll back or release
    }
    let destroy = false;
    let open = true;
    let firstFailure: unknown = null;
    let appended = 0;
    const inflight = new Set<Promise<unknown>>();

    const track = <R>(p: Promise<R>): Promise<R> => {
      inflight.add(p);
      const done = () => inflight.delete(p);
      p.then(done, done);
      return p;
    };
    // Records the first failure, sanitized, and returns the sanitized error for the callback to receive.
    const failed = (err: unknown): unknown => {
      const clean = sanitizeDbError(err);
      firstFailure ??= clean;
      return clean;
    };
    // Waits for every tracked operation to end, successful or not. tx is closed before this is called, so no new one can start.
    const drain = async (): Promise<void> => {
      await Promise.allSettled([...inflight]);
    };

    try {
      try {
        await client.query('BEGIN ISOLATION LEVEL READ COMMITTED');
      } catch (err) {
        destroy = true; // a connection that cannot even begin is not trusted again
        throw err;
      }
      // B3 step 2b: the session fence, before the callback runs. A lock timeout, a database error or a malformed answer rolls back.
      if (session !== undefined && (await fence(client, session.fp, mode)) === 'revoked') throw new SessionRevokedError();
      // B3b: a Physical session must also still be open, unexpired, allowlisted and not suspended (one statement, after the lock).
      if (session?.local === true && !(await (session.logoutOnly === true ? localSessionOpen : localSessionUsable)(client, session.fp))) throw new SessionRevokedError();
      const store = new LockingAuditStore(client);
      const log = new AuditLog(store, this.#secret, this.#now ? { now: this.#now } : {});

      const tx: Tx = {
        query: (text: string, values?: unknown[]): Promise<SqlResult> => {
          if (!open) return Promise.reject(new TxClosedError());
          try {
            assertAllowedStatement(text);
          } catch (err) {
            failed(err);
            return Promise.reject(err);
          }
          return track(client.query(text, values).catch((err: unknown) => {
            throw failed(err);
          }));
        },
        audit: {
          append: (input: AuditEntryInput): Promise<AuditRecord> => {
            if (!open) return Promise.reject(new TxClosedError());
            return track(log.append(input).then(
              (rec) => {
                appended += 1;
                return rec;
              },
              (err: unknown) => {
                throw failed(err);
              },
            ));
          },
          verify: (vopts = {}): Promise<VerifyResult> => {
            if (!open) return Promise.reject(new TxClosedError());
            return track(log.verify(vopts).catch((err: unknown) => {
              throw failed(err);
            }));
          },
        },
      };

      let result: T;
      try {
        result = await fn(tx);
      } finally {
        open = false; // from here on, tx is dead even if the callback kept a reference
        await drain(); // work the callback started but did not wait for, also when the callback failed
      }

      // A failed statement aborts a PostgreSQL transaction and a later COMMIT then silently becomes a ROLLBACK.
      // Never report success for that: raise the first failure, even if the callback caught it.
      if (firstFailure !== null) throw firstFailure;
      if (appended === 0) throw new TxAuditRequiredError();
      if (appended > 0) {
        const res = await client.query('SELECT count(*)::int AS n FROM physical_audit WHERE xmin = pg_current_xact_id()::xid');
        const found = Number(res.rows[0]?.['n']);
        if (!Number.isInteger(found) || found !== appended) throw new TxAuditMismatchError(appended, found);
      }
      if (!this.#writesAllowed()) throw new WritesStoppedError(); // lost while this transaction ran: roll it back
      try {
        await client.query('COMMIT');
      } catch (err) {
        // Only a confirmed rejection by PostgreSQL keeps the connection (see commitRejectionKeepsConnection).
        // Any other failure leaves the outcome of this COMMIT unknown or the session broken, so the connection is destroyed.
        // The original COMMIT error is always the one thrown (sanitized): the ROLLBACK that follows can never replace it.
        if (!commitRejectionKeepsConnection(err)) destroy = true;
        throw err;
      }
      return result;
    } catch (err) {
      open = false;
      await drain();
      try {
        await client.query('ROLLBACK');
      } catch {
        destroy = true;
      }
      throw sanitizeDbError(err); // whatever failed (BEGIN, a remembered failure, COMMIT, the callback's own throw), never raw
    } finally {
      open = false;
      await drain();
      client.release(destroy);
    }
  }
}

