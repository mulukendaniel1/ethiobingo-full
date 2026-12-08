// PostgreSQL access to physical_settings (migrations/0006_physical_operators_settings.sql). SQL and row mapping only: the keys and
// ranges are in src/domain/settings.ts and src/services/settingsService.ts decides. Writes must run on a Tx from UnitOfWork.run: 0006
// refuses the COMMIT of a change without a settings.changed audit record from the same transaction and the same actor.
import { parseSettingKey, type SettingKey } from '../domain/settings.ts';
import type { SqlQueryable } from './pgTypes.ts';

export interface StoredSetting {
  readonly key: SettingKey;
  readonly value: number;
  readonly version: number;
  readonly updatedBy: string;
  readonly updatedAt: string; // ISO-8601 UTC
}

export class SettingRowError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'SettingRowError';
  }
}

const COLUMNS = 'key, value, version, updated_by, updated_at';

export function rowToSetting(row: Record<string, unknown>): StoredSetting {
  const key = parseSettingKey(row['key']);
  if (key === null) throw new SettingRowError('a stored setting has an unknown key');
  const value = Number(row['value']);
  const version = Number(row['version']);
  if (!Number.isSafeInteger(value) || !Number.isSafeInteger(version)) throw new SettingRowError(`stored setting ${key} is not an integer`);
  const at = row['updated_at'];
  const when = at instanceof Date ? at : new Date(String(at));
  if (Number.isNaN(when.getTime())) throw new SettingRowError(`stored time of setting ${key} is not a time`);
  return { key, value, version, updatedBy: String(row['updated_by']), updatedAt: when.toISOString() };
}

export class PostgresSettingsRepository {
  readonly #db: SqlQueryable;

  constructor(db: SqlQueryable) {
    this.#db = db;
  }

  async list(): Promise<StoredSetting[]> {
    const res = await this.#db.query(`SELECT ${COLUMNS} FROM physical_settings ORDER BY key`);
    return res.rows.map(rowToSetting);
  }

  // lock 'share': a round creation reads the commission FOR SHARE, so a concurrent change waits for it and the round snapshots exactly
  // the value approved at that moment. lock 'update': a change locks the row it replaces.
  async get(key: SettingKey, opts: { readonly lock?: 'share' | 'update' } = {}): Promise<StoredSetting | null> {
    const lock = opts.lock === 'share' ? ' FOR SHARE' : opts.lock === 'update' ? ' FOR UPDATE' : '';
    const res = await this.#db.query(`SELECT ${COLUMNS} FROM physical_settings WHERE key = $1${lock}`, [key]);
    const row = res.rows[0];
    return row === undefined ? null : rowToSetting(row);
  }

  // First value of a setting (version 1). null when a concurrent first write won.
  async insert(key: SettingKey, value: number, actorId: string): Promise<StoredSetting | null> {
    const res = await this.#db.query(
      `INSERT INTO physical_settings (key, value, version, updated_by) VALUES ($1, $2, 1, $3) ON CONFLICT (key) DO NOTHING RETURNING ${COLUMNS}`,
      [key, value, actorId],
    );
    const row = res.rows[0];
    return row === undefined ? null : rowToSetting(row);
  }

  // New value of version `expectedVersion`. null when the version moved on.
  async replace(key: SettingKey, value: number, actorId: string, expectedVersion: number): Promise<StoredSetting | null> {
    const res = await this.#db.query(
      `UPDATE physical_settings SET value = $2, version = version + 1, updated_by = $3, updated_at = now()
        WHERE key = $1 AND version = $4 RETURNING ${COLUMNS}`,
      [key, value, actorId, expectedVersion],
    );
    const row = res.rows[0];
    return row === undefined ? null : rowToSetting(row);
  }
}
