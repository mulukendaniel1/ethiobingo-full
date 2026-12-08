import type { SqlClient, SqlPool, SqlResult } from '../../src/db/pgTypes.ts';

// A scripted stand-in for a database, used by the unit tests that must run without PostgreSQL.
// It understands only the statements the migration runner sends. It proves the runner's decisions
// (order, checks, rollback, lock) and says nothing about real SQL: test/pg.*.test.ts covers that.
export interface FakeMigrationRow {
  id: string;
  name: string;
  checksum: string;
}

export class FakeMigrationPool implements SqlPool {
  applied: FakeMigrationRow[] = [];
  log: string[] = [];
  lockHeldByOther = false;
  lockHeld = false;
  failWhen: ((sql: string) => boolean) | null = null;
  failRollback = false;
  connections = 0;
  destroyed = 0;
  #inTx = false;
  #txStart: FakeMigrationRow[] = [];

  #result(rows: Array<Record<string, unknown>> = []): SqlResult {
    return { rows, rowCount: rows.length };
  }

  async query(text: string, values?: unknown[]): Promise<SqlResult> {
    const t = text.trim();
    if (t.startsWith('SELECT pg_try_advisory_lock')) {
      this.log.push('lock');
      if (this.lockHeldByOther) return this.#result([{ ok: false }]);
      this.lockHeld = true;
      return this.#result([{ ok: true }]);
    }
    if (t.startsWith('SELECT pg_advisory_unlock')) {
      this.log.push('unlock');
      this.lockHeld = false;
      return this.#result([{ pg_advisory_unlock: true }]);
    }
    if (t.startsWith('CREATE TABLE IF NOT EXISTS physical_schema_migrations')) return this.#result();
    if (t.startsWith('SELECT id, name, checksum FROM physical_schema_migrations')) {
      return this.#result([...this.applied].sort((a, b) => (a.id < b.id ? -1 : 1)) as unknown as Array<Record<string, unknown>>);
    }
    if (t === 'BEGIN') {
      this.#inTx = true;
      this.#txStart = [...this.applied];
      this.log.push('begin');
      return this.#result();
    }
    if (t === 'COMMIT') {
      this.#inTx = false;
      this.log.push('commit');
      return this.#result();
    }
    if (t === 'ROLLBACK') {
      if (this.failRollback) throw new Error('rollback failed');
      this.#inTx = false;
      this.applied = this.#txStart;
      this.log.push('rollback');
      return this.#result();
    }
    if (t.startsWith('INSERT INTO physical_schema_migrations')) {
      const [id, name, checksum] = values as string[];
      this.applied.push({ id: id as string, name: name as string, checksum: checksum as string });
      this.log.push(`record:${id}`);
      return this.#result();
    }
    // anything else is migration SQL
    if (!this.#inTx) throw new Error('migration SQL ran outside a transaction');
    if (this.failWhen?.(t)) throw new Error('boom: syntax error near ' + 'mongodb://u:p@h/x');
    this.log.push(`sql:${t.slice(0, 24)}`);
    return this.#result();
  }

  async connect(): Promise<SqlClient> {
    this.connections++;
    return {
      query: (t, v) => this.query(t, v),
      release: (d) => {
        if (d) this.destroyed++;
      },
    };
  }

  async end(): Promise<void> {}
}
