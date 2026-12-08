// The ONLY file in src allowed to import the PostgreSQL driver (see test/isolation.test.ts).
// UNVERIFIED until `bun add --exact pg @types/pg` has been run and test/pg.*.test.ts has
// been run against a real PostgreSQL test database (see docs/physical-bingo/POSTGRES.md).
import { Pool } from 'pg';
import { parsePostgresUrl } from '../config.ts';
import { log } from '../lib/log.ts';
import { scrubString } from '../lib/redact.ts';
import type { SqlClient, SqlPool, SqlResult } from './pgTypes.ts';

export class PostgresGuardError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'PostgresGuardError';
  }
}

export interface PoolOptions {
  readonly url: string; // may contain credentials: never log
  readonly max: number;
  // Optional. Puts every connection of the pool on one schema. Used by tests so they never touch real tables.
  readonly searchPath?: string;
  readonly applicationName?: string;
}

const SCHEMA_RE = /^[a-z_][a-z0-9_]{0,62}$/;
const APP_NAME_RE = /^[A-Za-z0-9_.-]{1,60}$/;

// Server side limits, sent as start-up parameters so they apply to every connection of the pool.
const LOCK_TIMEOUT_MS = 5_000;
const STATEMENT_TIMEOUT_MS = 15_000;
const IDLE_IN_TRANSACTION_TIMEOUT_MS = 15_000;

export function createPhysicalPool(opts: PoolOptions): SqlPool {
  const problems: string[] = [];
  if (!parsePostgresUrl('database url', opts.url, problems)) {
    throw new PostgresGuardError(`Refusing to create a pool: ${problems.join('; ')}`);
  }
  if (!Number.isInteger(opts.max) || opts.max < 1 || opts.max > 20) throw new PostgresGuardError('pool size must be between 1 and 20');
  const app = opts.applicationName ?? 'physicalbackend';
  if (!APP_NAME_RE.test(app)) throw new PostgresGuardError('invalid application name');
  const startup = [
    `-c lock_timeout=${LOCK_TIMEOUT_MS}`,
    `-c statement_timeout=${STATEMENT_TIMEOUT_MS}`,
    `-c idle_in_transaction_session_timeout=${IDLE_IN_TRANSACTION_TIMEOUT_MS}`,
  ];
  if (opts.searchPath !== undefined) {
    if (!SCHEMA_RE.test(opts.searchPath)) throw new PostgresGuardError('invalid search_path schema name');
    startup.push(`-c search_path=${opts.searchPath}`);
  }

  const pool = new Pool({
    connectionString: opts.url,
    max: opts.max,
    connectionTimeoutMillis: 5_000,
    idleTimeoutMillis: 30_000,
    application_name: app,
    options: startup.join(' '),
  });

  // An idle connection can fail (server restart, network drop). Without a handler this event crashes the process.
  pool.on('error', (err: Error) => {
    log.warn('postgres idle client error', { error: scrubString(err.message), code: (err as { code?: string }).code });
  });

  const toResult = (r: { rows: unknown[]; rowCount: number | null }): SqlResult => ({
    rows: r.rows as Array<Record<string, unknown>>,
    rowCount: r.rowCount,
  });

  return {
    async query(text, values) {
      return toResult(await pool.query(text, values));
    },
    async connect(): Promise<SqlClient> {
      const client = await pool.connect();
      // While a client is checked out the pool removes its own error listener. A backend that dies between statements
      // (pg_terminate_backend, server shutdown, network drop) then emits 'error' on the client with nobody listening, which crashes
      // the process. This listener covers the whole checkout and keeps the FIRST error it receives (for a terminated backend that is
      // the server's 57P01). A connection that broke is never returned to the pool, whatever the caller passes to release().
      let connError: Error | null = null;
      let released = false;
      const onError = (err: Error) => {
        if (connError !== null) return; // a dying connection often reports twice (the server message, then the closed socket)
        connError = err;
        log.warn('postgres client error during checkout', { error: scrubString(err.message), code: (err as { code?: string }).code });
      };
      client.on('error', onError);
      return {
        async query(text, values) {
          // The connection already broke: nothing can run on it. Reject with the original cause instead of the driver's generic
          // "not queryable". A statement that was really sent keeps its own error, so a SQL error is never replaced by this one.
          if (connError !== null) throw connError;
          return toResult(await client.query(text, values));
        },
        release(destroy) {
          // Exactly one pool release per checkout. pg-pool throws on a second one too, but this check runs before the listener is touched.
          if (released) throw new PostgresGuardError('this connection was already released');
          released = true;
          if (destroy || connError !== null) {
            // Destroyed: pg-pool calls client.end(). The listener stays, so an error still arriving while the socket closes is not uncaught.
            client.release(destroy instanceof Error ? destroy : true);
            return;
          }
          // Healthy: back to the pool, which attaches its idle listener again. Removing ours first is synchronous, so no event lands in between.
          client.removeListener('error', onError);
          client.release();
        },
      };
    },
    async end() {
      await pool.end();
    },
  };
}

export interface ConnectionInfo {
  readonly database: string;
  readonly user: string;
  readonly serverVersionNum: number;
  readonly serverEncoding: string;
  readonly serverPort: number | null; // null when connected over a unix socket
}

// Migration 0003 derives player identity with the built-in collation pg_c_utf8, which exists from PostgreSQL 17 and only works on a
// UTF-8 database. An older or non-UTF-8 server is refused at start-up, before any migration runs, with a clear message.
export const MIN_SERVER_VERSION_NUM = 170_000;
export const REQUIRED_SERVER_ENCODING = 'UTF8';

export interface ValidateOptions {
  readonly database: string; // the name we expect to be connected to
  readonly port?: number; // when set, the server must report exactly this port (tests use 5434)
  readonly minVersionNum?: number; // may only raise the floor: a value below MIN_SERVER_VERSION_NUM (PostgreSQL 17) is ignored
}

// Asks the server who we really are. Refuses to continue if the answer is not what the config promised.
export async function validateConnection(pool: SqlPool, expect: ValidateOptions): Promise<ConnectionInfo> {
  const res = await pool.query(
    `SELECT current_database() AS db, current_user AS usr,
            current_setting('server_version_num')::int AS ver, current_setting('server_encoding') AS enc,
            inet_server_port() AS port`,
  );
  const row = res.rows[0];
  if (!row) throw new PostgresGuardError('connection check returned no row');
  const info: ConnectionInfo = {
    database: String(row['db']),
    user: String(row['usr']),
    serverVersionNum: Number(row['ver']),
    serverEncoding: typeof row['enc'] === 'string' ? row['enc'] : '',
    serverPort: row['port'] === null || row['port'] === undefined ? null : Number(row['port']),
  };
  if (info.database !== expect.database || !info.database.startsWith('physical')) {
    throw new PostgresGuardError('Connected to an unexpected database name. Refusing to continue.');
  }
  if (expect.port !== undefined && info.serverPort !== null && info.serverPort !== expect.port) {
    throw new PostgresGuardError('Connected to an unexpected server port. Refusing to continue.');
  }
  const min = Math.max(expect.minVersionNum ?? 0, MIN_SERVER_VERSION_NUM);
  if (!Number.isInteger(info.serverVersionNum) || info.serverVersionNum < min) {
    throw new PostgresGuardError(`PostgreSQL server is too old (version number ${info.serverVersionNum}, need ${min} or newer)`);
  }
  if (info.serverEncoding !== REQUIRED_SERVER_ENCODING) {
    const shown = /^[A-Za-z0-9_]{1,32}$/.test(info.serverEncoding) ? info.serverEncoding : 'unknown';
    throw new PostgresGuardError(`PostgreSQL database encoding is ${shown}, need ${REQUIRED_SERVER_ENCODING}. Create the database with ENCODING 'UTF8' TEMPLATE template0.`);
  }
  return info;
}
