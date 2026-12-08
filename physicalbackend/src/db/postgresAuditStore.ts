// PostgreSQL implementation of AuditStore. Depends only on the SqlQueryable interface, never on the driver.
// Table: see migrations/0001_physical_audit.sql. The hash chain itself is computed by AuditLog (lib/audit.ts).
import { AuditConflictError, AuditError, canonicalJson, type AuditRecord, type AuditStore } from '../lib/audit.ts';
import type { SqlQueryable } from './pgTypes.ts';

export const AUDIT_CHAIN_ID = 'platform';
const MAX_READ_LIMIT = 10_000;
const UNIQUE_VIOLATION = '23505';

const COLUMNS = 'seq, at, actor_id, action, session_id, round_id, payload, prev_hash, hash';

// BIGINT comes back from the driver as a string. Anything that is not a safe integer is refused, never rounded.
function toSeq(value: unknown): number {
  const n = typeof value === 'string' ? Number(value) : value;
  if (typeof n !== 'number' || !Number.isSafeInteger(n) || n < 1) throw new AuditError('stored audit seq is not a safe positive integer');
  return n;
}

const nullable = (v: unknown): string | null => (v === null || v === undefined ? null : String(v));

export function rowToRecord(row: Record<string, unknown>): AuditRecord {
  let payload: unknown;
  try {
    payload = JSON.parse(String(row['payload']));
  } catch {
    // Keep the raw text. verify() reports a payload that is not an object as a malformed record.
    payload = String(row['payload']);
  }
  return {
    seq: toSeq(row['seq']),
    at: String(row['at']),
    actorId: String(row['actor_id']),
    action: String(row['action']),
    sessionId: nullable(row['session_id']),
    roundId: nullable(row['round_id']),
    payload: payload as AuditRecord['payload'],
    prevHash: String(row['prev_hash']),
    hash: String(row['hash']),
  };
}

export class PostgresAuditStore implements AuditStore {
  readonly #db: SqlQueryable;

  constructor(db: SqlQueryable) {
    this.#db = db;
  }

  async last(): Promise<AuditRecord | null> {
    const res = await this.#db.query(`SELECT ${COLUMNS} FROM physical_audit WHERE chain_id = $1 ORDER BY seq DESC LIMIT 1`, [AUDIT_CHAIN_ID]);
    const row = res.rows[0];
    return row ? rowToRecord(row) : null;
  }

  async append(record: AuditRecord): Promise<void> {
    try {
      await this.#db.query(
        `INSERT INTO physical_audit (chain_id, seq, at, actor_id, action, session_id, round_id, payload, prev_hash, hash)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)`,
        [
          AUDIT_CHAIN_ID,
          String(record.seq), // bigint column: send text, never a float
          record.at,
          record.actorId,
          record.action,
          record.sessionId,
          record.roundId,
          canonicalJson(record.payload), // stored exactly as it was hashed
          record.prevHash,
          record.hash,
        ],
      );
    } catch (err) {
      if ((err as { code?: string }).code === UNIQUE_VIOLATION) throw new AuditConflictError();
      throw err;
    }
  }

  async readFrom(seq: number, limit: number): Promise<AuditRecord[]> {
    if (!Number.isSafeInteger(seq) || seq < 1) throw new AuditError('readFrom: seq must be a positive integer');
    if (!Number.isInteger(limit) || limit < 1 || limit > MAX_READ_LIMIT) throw new AuditError(`readFrom: limit must be between 1 and ${MAX_READ_LIMIT}`);
    const res = await this.#db.query(
      `SELECT ${COLUMNS} FROM physical_audit WHERE chain_id = $1 AND seq >= $2 ORDER BY seq ASC LIMIT $3`,
      [AUDIT_CHAIN_ID, String(seq), limit],
    );
    return res.rows.map(rowToRecord);
  }
}
