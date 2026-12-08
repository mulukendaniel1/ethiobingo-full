// SQL migration runner. No dependencies beyond node:crypto and node:fs.
//
// Rules:
//  - Files live in src/db/migrations and are named NNNN_name.sql (4 digits, lower case, underscores).
//  - Each file runs in ONE transaction together with its bookkeeping row. All or nothing.
//  - The SHA-256 of every applied file is stored. If an applied file is edited later, the runner stops.
//    Line endings are normalised before hashing, so a Windows checkout and a Linux checkout agree.
//  - A session level advisory lock lets only one runner work at a time (several app instances can start together).
//  - Never edit an applied migration. Add a new one.
import { createHash } from 'node:crypto';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { scrubString } from '../lib/redact.ts';
import { runInTransaction, type SqlClient, type SqlPool } from './pgTypes.ts';

export class MigrationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'MigrationError';
  }
}

export interface Migration {
  readonly id: string; // "0001"
  readonly name: string; // "physical_audit"
  readonly file: string; // "0001_physical_audit.sql"
  readonly sql: string; // normalised text, exactly what is hashed and run
  readonly checksum: string; // sha256 hex
}

export const MIGRATIONS_DIR = fileURLToPath(new URL('./migrations/', import.meta.url));
export const MIGRATIONS_TABLE = 'physical_schema_migrations';
// Advisory lock key pair ('phys', 'migr'). Both are valid int4 values.
export const DEFAULT_LOCK_KEY: readonly [number, number] = [1885895027, 1835624306];

const FILE_RE = /^(\d{4})_([a-z0-9_]{1,60})\.sql$/;

export function normalizeSql(text: string): string {
  return text.replace(/^﻿/, '').replace(/\r\n?/g, '\n');
}

export function checksumOf(text: string): string {
  return createHash('sha256').update(normalizeSql(text), 'utf8').digest('hex');
}

export function parseMigration(file: string, rawText: string): Migration {
  const m = FILE_RE.exec(file);
  if (!m) throw new MigrationError(`migration file name "${file}" must look like 0001_name.sql`);
  const sql = normalizeSql(rawText);
  if (sql.trim() === '') throw new MigrationError(`migration ${file} is empty`);
  return { id: m[1] as string, name: m[2] as string, file, sql, checksum: checksumOf(sql) };
}

export function loadMigrations(dir: string = MIGRATIONS_DIR): Migration[] {
  const files = readdirSync(dir).filter((f) => !f.startsWith('.')).sort();
  const out: Migration[] = [];
  for (const file of files) {
    if (!file.endsWith('.sql')) throw new MigrationError(`unexpected file "${file}" in the migrations folder`);
    out.push(parseMigration(file, readFileSync(join(dir, file), 'utf8')));
  }
  const seen = new Set<string>();
  for (const m of out) {
    if (seen.has(m.id)) throw new MigrationError(`two migrations share the number ${m.id}`);
    seen.add(m.id);
  }
  return out;
}

export interface RunOptions {
  readonly migrations?: readonly Migration[];
  readonly lockKey?: readonly [number, number];
  readonly lockTimeoutMs?: number; // how long to wait for another runner. default 30000
  readonly lockPollMs?: number; // default 100
}

export interface RunResult {
  readonly applied: string[]; // ids applied by this call
  readonly alreadyApplied: string[]; // ids that were already recorded and verified
}

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

async function acquireLock(client: SqlClient, key: readonly [number, number], timeoutMs: number, pollMs: number): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const r = await client.query('SELECT pg_try_advisory_lock($1::int, $2::int) AS ok', [key[0], key[1]]);
    if (r.rows[0]?.['ok'] === true) return;
    if (Date.now() >= deadline) {
      throw new MigrationError('could not get the migration lock: another migration runner is still working');
    }
    await sleep(pollMs);
  }
}

export async function runMigrations(pool: SqlPool, opts: RunOptions = {}): Promise<RunResult> {
  const migrations = opts.migrations ?? loadMigrations();
  const key = opts.lockKey ?? DEFAULT_LOCK_KEY;
  const lockTimeoutMs = opts.lockTimeoutMs ?? 30_000;
  const pollMs = opts.lockPollMs ?? 100;

  const ids = new Set<string>();
  for (const m of migrations) {
    if (ids.has(m.id)) throw new MigrationError(`two migrations share the number ${m.id}`);
    ids.add(m.id);
  }
  const ordered = [...migrations].sort((a, b) => (a.id < b.id ? -1 : 1));

  // One dedicated connection holds the session lock for the whole run.
  const lockClient = await pool.connect();
  let destroy = false;
  let locked = false;
  try {
    await acquireLock(lockClient, key, lockTimeoutMs, pollMs);
    locked = true;

    await lockClient.query(
      `CREATE TABLE IF NOT EXISTS ${MIGRATIONS_TABLE} (
         id         text PRIMARY KEY CHECK (id ~ '^[0-9]{4}$'),
         name       text NOT NULL,
         checksum   text NOT NULL CHECK (checksum ~ '^[0-9a-f]{64}$'),
         applied_at timestamptz NOT NULL DEFAULT now()
       )`,
    );
    const rows = (await lockClient.query(`SELECT id, name, checksum FROM ${MIGRATIONS_TABLE} ORDER BY id`)).rows;

    const byId = new Map(ordered.map((m) => [m.id, m]));
    let highestApplied = '';
    const alreadyApplied: string[] = [];
    for (const row of rows) {
      const id = String(row['id']);
      const known = byId.get(id);
      if (!known) throw new MigrationError(`migration ${id} is recorded in the database but its file is missing from the code`);
      if (String(row['checksum']) !== known.checksum) {
        throw new MigrationError(`migration ${id} (${known.file}) was changed after it was applied. Never edit an applied migration. Add a new one.`);
      }
      if (String(row['name']) !== known.name) throw new MigrationError(`migration ${id} was applied under a different name`);
      alreadyApplied.push(id);
      if (id > highestApplied) highestApplied = id;
    }
    const appliedSet = new Set(alreadyApplied);
    const pending = ordered.filter((m) => !appliedSet.has(m.id));
    for (const m of pending) {
      if (m.id < highestApplied) {
        throw new MigrationError(`migration ${m.id} (${m.file}) is new but a later migration (${highestApplied}) is already applied. Renumber it.`);
      }
    }

    const applied: string[] = [];
    for (const m of pending) {
      try {
        // Same connection as the lock, so the runner needs only one connection and cannot starve a small pool.
        await runInTransaction(
          lockClient,
          async () => {
            await lockClient.query(m.sql);
            await lockClient.query(`INSERT INTO ${MIGRATIONS_TABLE} (id, name, checksum) VALUES ($1, $2, $3)`, [m.id, m.name, m.checksum]);
          },
          () => {
            destroy = true;
          },
        );
      } catch (err) {
        const detail = err instanceof Error ? scrubString(err.message) : 'unknown error';
        throw new MigrationError(`migration ${m.id} (${m.file}) failed and was rolled back: ${detail}`);
      }
      applied.push(m.id);
    }
    return { applied, alreadyApplied };
  } finally {
    try {
      if (locked) await lockClient.query('SELECT pg_advisory_unlock($1::int, $2::int)', [key[0], key[1]]);
    } catch {
      destroy = true; // closing the connection releases a session lock anyway
    }
    lockClient.release(destroy);
  }
}
