// PostgreSQL access to physical_operators (migrations/0006_physical_operators_settings.sql). SQL and row mapping only: the rules are in
// src/domain/permissions.ts and src/services/operatorService.ts decides. Writes must run on a Tx from UnitOfWork.run: migration 0006
// refuses the COMMIT of an addition or a removal without its audit record from the same transaction and the same actor.
import type { SqlQueryable } from './pgTypes.ts';

export interface OperatorEntry {
  readonly userId: string;
  readonly addedBy: string;
  readonly addedAt: string; // ISO-8601 UTC
}

export class OperatorRowError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'OperatorRowError';
  }
}

const toIso = (v: unknown, what: string): string => {
  const d = v instanceof Date ? v : new Date(String(v));
  if (Number.isNaN(d.getTime())) throw new OperatorRowError(`stored ${what} is not a time`);
  return d.toISOString();
};

export function rowToOperator(row: Record<string, unknown>): OperatorEntry {
  return { userId: String(row['user_id']), addedBy: String(row['added_by']), addedAt: toIso(row['added_at'], 'time an operator was added') };
}

export class PostgresOperatorRepository {
  readonly #db: SqlQueryable;

  constructor(db: SqlQueryable) {
    this.#db = db;
  }

  // Never cached: the allowlist is read on every request (permissions.ts).
  async isActive(userId: string): Promise<boolean> {
    const res = await this.#db.query(`SELECT 1 FROM physical_operators WHERE user_id = $1 AND removed_at IS NULL`, [userId]);
    return res.rows.length === 1;
  }

  async listActive(): Promise<OperatorEntry[]> {
    const res = await this.#db.query(`SELECT user_id, added_by, added_at FROM physical_operators WHERE removed_at IS NULL ORDER BY added_at, id`);
    return res.rows.map(rowToOperator);
  }

  // Adds an active entry. false when the admin id already has one (the partial unique index decides, also under concurrency).
  async add(userId: string, actorId: string): Promise<boolean> {
    const res = await this.#db.query(
      `INSERT INTO physical_operators (user_id, added_by) VALUES ($1, $2) ON CONFLICT (user_id) WHERE removed_at IS NULL DO NOTHING RETURNING id`,
      [userId, actorId],
    );
    return res.rows.length === 1;
  }

  // Ends the active entry. false when there is none.
  async remove(userId: string, actorId: string): Promise<boolean> {
    const res = await this.#db.query(
      `UPDATE physical_operators SET removed_by = $2, removed_at = now() WHERE user_id = $1 AND removed_at IS NULL RETURNING id`,
      [userId, actorId],
    );
    return res.rows.length === 1;
  }
}
