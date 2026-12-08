// A read-only, consistent view of the database (Stage 4G): one connection, one REPEATABLE READ READ ONLY transaction, so every query
// of the callback sees the same snapshot, taken at its first query, and PostgreSQL itself refuses any write (SQLSTATE 25006).
// No audit record is written: nothing changes. UnitOfWork is for changes and requires an audit record; this is for reading only.
//
// The callback gets a SqlQueryable that sends one SELECT, WITH or SHOW per call. Anything else is refused before it reaches the
// server, a statement that writes anyway (a data-modifying WITH, nextval, FOR UPDATE) is refused by the server. After the callback
// returns, the handle is closed. The connection always goes back to the pool, or is destroyed when the session state is unknown.
import type { SqlClient, SqlPool, SqlQueryable } from './pgTypes.ts';
import { sanitizeDbError } from './unitOfWork.ts';

export class SnapshotStatementError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'SnapshotStatementError';
  }
}

const ALLOWED_FIRST_WORDS: ReadonlySet<string> = new Set(['SELECT', 'WITH', 'SHOW']);

// Throws SnapshotStatementError for anything a snapshot query must not send. Exported for the unit tests.
export function assertSnapshotStatement(text: unknown): void {
  if (typeof text !== 'string' || text.trim() === '') throw new SnapshotStatementError('an empty statement is not allowed');
  const body = text.trim().replace(/;\s*$/, '');
  if (body.includes(';')) throw new SnapshotStatementError('one statement per call: put values in parameters, never in the SQL text');
  const first = (/^[A-Za-z]+/.exec(body)?.[0] ?? '').toUpperCase();
  if (!ALLOWED_FIRST_WORDS.has(first)) {
    throw new SnapshotStatementError(`${first === '' ? 'this statement' : first} is not allowed in a read snapshot (allowed: SELECT, WITH, SHOW)`);
  }
  if (/\b(SAVEPOINT|ROLLBACK|COMMIT|BEGIN|SET\s+TRANSACTION)\b/i.test(body)) throw new SnapshotStatementError('a read snapshot cannot control its transaction');
}

export async function readSnapshot<T>(pool: SqlPool, fn: (q: SqlQueryable) => Promise<T>): Promise<T> {
  let client: SqlClient;
  try {
    client = await pool.connect();
  } catch (err) {
    throw sanitizeDbError(err);
  }
  let destroy = false;
  let open = true;
  const q: SqlQueryable = {
    query: async (text, values) => {
      if (!open) throw new SnapshotStatementError('the read snapshot is closed');
      assertSnapshotStatement(text);
      try {
        return await client.query(text, values);
      } catch (err) {
        throw sanitizeDbError(err);
      }
    },
  };
  try {
    try {
      await client.query('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY');
    } catch (err) {
      destroy = true;
      throw sanitizeDbError(err);
    }
    let out: T;
    try {
      out = await fn(q);
    } finally {
      open = false;
    }
    try {
      await client.query('COMMIT');
    } catch (err) {
      destroy = true;
      throw sanitizeDbError(err);
    }
    return out;
  } catch (err) {
    if (!destroy) {
      try {
        await client.query('ROLLBACK');
      } catch {
        destroy = true; // the session is in an unknown state: do not reuse it
      }
    }
    throw err;
  } finally {
    client.release(destroy);
  }
}
