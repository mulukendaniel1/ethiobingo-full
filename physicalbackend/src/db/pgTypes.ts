// The small slice of a PostgreSQL pool that the rest of the code needs.
// Only db/postgres.ts imports the real driver. Everything else depends on these
// interfaces, so it can be unit tested with a fake and never sees the driver.

export interface SqlResult {
  readonly rows: Array<Record<string, unknown>>;
  readonly rowCount: number | null;
}

export interface SqlQueryable {
  query(text: string, values?: unknown[]): Promise<SqlResult>;
}

export interface SqlClient extends SqlQueryable {
  // Pass true (or an Error) to destroy the connection instead of returning it to the pool.
  release(destroy?: boolean | Error): void;
}

export interface SqlPool extends SqlQueryable {
  connect(): Promise<SqlClient>;
  end(): Promise<void>;
}

// Runs fn inside one transaction on an already held connection. Rolls back on any error.
// Returns destroy=true through onBroken when ROLLBACK itself failed, so the caller can discard the connection.
export async function runInTransaction<T>(client: SqlQueryable, fn: () => Promise<T>, onBroken?: () => void): Promise<T> {
  await client.query('BEGIN');
  try {
    const out = await fn();
    await client.query('COMMIT');
    return out;
  } catch (err) {
    try {
      await client.query('ROLLBACK');
    } catch {
      onBroken?.(); // the connection is in an unknown state: do not reuse it
    }
    throw err;
  }
}

// Takes its own connection from the pool, runs fn inside one transaction, and returns the connection.
export async function withTransaction<T>(pool: SqlPool, fn: (client: SqlClient) => Promise<T>): Promise<T> {
  const client = await pool.connect();
  let destroy = false;
  try {
    return await runInTransaction(client, () => fn(client), () => {
      destroy = true;
    });
  } finally {
    client.release(destroy);
  }
}
