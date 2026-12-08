// PostgreSQL access to physical_operator_pins (migrations/0006_physical_operators_settings.sql). SQL only: src/services/pinService.ts
// decides. The hash leaves this file only through readHash, which only PinService calls; nothing here logs or echoes it.
// Writes must run on a Tx from UnitOfWork.run: 0006 refuses the COMMIT of a set, change or reset without its audit record.
import type { SqlQueryable } from './pgTypes.ts';

export interface StoredPin {
  readonly hash: string;
  readonly version: number;
}

export class PostgresPinRepository {
  readonly #db: SqlQueryable;

  constructor(db: SqlQueryable) {
    this.#db = db;
  }

  async isSet(userId: string): Promise<boolean> {
    const res = await this.#db.query(`SELECT 1 FROM physical_operator_pins WHERE user_id = $1`, [userId]);
    return res.rows.length === 1;
  }

  // forUpdate: lock the row inside a change transaction, so two changes of the same PIN are serialized.
  async readHash(userId: string, opts: { readonly forUpdate?: boolean } = {}): Promise<StoredPin | null> {
    const res = await this.#db.query(
      `SELECT pin_hash, version FROM physical_operator_pins WHERE user_id = $1${opts.forUpdate === true ? ' FOR UPDATE' : ''}`,
      [userId],
    );
    const row = res.rows[0];
    if (row === undefined) return null;
    return { hash: String(row['pin_hash']), version: Number(row['version']) };
  }

  // First PIN. false when one exists already (a concurrent first set loses here).
  async insert(userId: string, hash: string, actorId: string): Promise<boolean> {
    const res = await this.#db.query(
      `INSERT INTO physical_operator_pins (user_id, pin_hash, set_by, version) VALUES ($1, $2, $3, 1) ON CONFLICT (user_id) DO NOTHING RETURNING version`,
      [userId, hash, actorId],
    );
    return res.rows.length === 1;
  }

  // Replaces the hash of version `expectedVersion`. false when the version moved on.
  async replace(userId: string, hash: string, actorId: string, expectedVersion: number): Promise<boolean> {
    const res = await this.#db.query(
      `UPDATE physical_operator_pins SET pin_hash = $2, set_by = $3, set_at = now(), version = version + 1
        WHERE user_id = $1 AND version = $4 RETURNING version`,
      [userId, hash, actorId, expectedVersion],
    );
    return res.rows.length === 1;
  }

  // Reset: the operator sets a new PIN on next use. false when no PIN was set.
  async delete(userId: string): Promise<boolean> {
    const res = await this.#db.query(`DELETE FROM physical_operator_pins WHERE user_id = $1 RETURNING user_id`, [userId]);
    return res.rows.length === 1;
  }
}
