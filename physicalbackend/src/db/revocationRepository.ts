// Server-side session revocation (B3): the physical_session_revocations table of migration 0007.
// A row is keyed by the token's fingerprint (src/auth/bearer.ts tokenFingerprint: SHA-256, 64 lower-case hex). The token itself is
// never stored, never passed here and never logged; neither is the fingerprint, which appears in no error message.
//
//   RevocationRepository.isRevoked(fp)   one primary-key lookup on the pool, for authentication (before any cached identity).
//                                        Only a well-formed answer counts: no row is "not revoked", one row is "revoked",
//                                        anything else (a database error, a timeout, a malformed result) throws
//                                        RevocationStoreError, which authentication turns into 503. Never "not revoked" on doubt.
//   fence(tx, fp, mode)                  inside a write transaction: the session fence. Two statements, in this order:
//                                          1. the advisory lock: shared for an HTTP write, exclusive for a logout
//                                          2. the revocation SELECT on the full fingerprint
//                                        Under READ COMMITTED every statement takes a new snapshot when it starts. Statement 2
//                                        starts only after statement 1 returned, that is after the lock was granted, and
//                                        PostgreSQL releases a transaction's locks only after its commit is visible. So a write
//                                        that waited for a logout always sees that logout's row. One statement doing both would
//                                        take its snapshot BEFORE waiting and miss it (test/pg.revocation.test.ts proves both).
//   revoke(tx, input)                    the logout transaction: exclusive fence, re-check, INSERT, bounded prune, then the
//                                        session.revoked audit record (the audit lock is taken last, as everywhere). A token
//                                        already revoked throws AlreadyRevokedError before anything is written, so the caller
//                                        rolls back and no second audit record can exist.
//
// The advisory lock key is one bigint: the first 16 hex characters (64 bits) of the fingerprint, computed in SQL from the same
// parameter the lookup uses. The single-bigint form is a different key space from the two-int4 keys of the audit, migration and
// instance locks (pg_locks.objsubid 1 versus 2), so it can never collide with them. Two fingerprints that share the key only share
// the lock: the decision is always the SELECT on the full 64-character fingerprint, so a collision can make one wait, never refuse.
// Only the transaction-level lock functions are used: PostgreSQL releases them at COMMIT, at ROLLBACK and when the connection ends.
import type { SqlQueryable } from './pgTypes.ts';
import type { Tx } from './unitOfWork.ts';

export const FINGERPRINT_RE = /^[0-9a-f]{64}$/;
const USER_ID_RE = /^[A-Za-z0-9_.:-]{1,64}$/;
const SQLSTATE_RE = /^[0-9A-Z]{5}$/;
export const PRUNE_LIMIT = 100;

const KEY = `('x' || substr($1::text, 1, 16))::bit(64)::bigint`;
export const SQL = {
  lookup: 'SELECT 1 AS revoked FROM physical_session_revocations WHERE token_fp = $1::text',
  lockShared: `SELECT pg_advisory_xact_lock_shared(${KEY})`,
  lockExclusive: `SELECT pg_advisory_xact_lock(${KEY})`,
  insert: `INSERT INTO physical_session_revocations (token_fp, user_id, expires_at) VALUES ($1::text, $2::text, $3::timestamptz)
  ON CONFLICT (token_fp) DO NOTHING`,
  prune: `DELETE FROM physical_session_revocations WHERE token_fp IN (
  SELECT token_fp FROM physical_session_revocations WHERE expires_at < now() - interval '1 hour'
  ORDER BY expires_at LIMIT $1::int FOR UPDATE SKIP LOCKED)`,
} as const;

// The lookup could not give a certain answer. Carries the SQLSTATE at most: no value, no fingerprint.
export class RevocationStoreError extends Error {
  readonly code: string | null;
  constructor(message: string, code: string | null = null) {
    super(message);
    this.name = 'RevocationStoreError';
    this.code = code;
  }
}

// A programming error: a value that can never be a fingerprint or a user id. Nothing is queried.
export class RevocationInputError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'RevocationInputError';
  }
}

// The token is already revoked: the logout transaction must roll back (no INSERT, no audit record) and answer 204.
export class AlreadyRevokedError extends Error {
  constructor() {
    super('the session is already revoked');
    this.name = 'AlreadyRevokedError';
  }
}

export type RevocationState = 'revoked' | 'not_revoked';
export type FenceMode = 'shared' | 'exclusive';

export interface RevokeInput {
  readonly fp: string;
  readonly userId: string; // from the authenticated identity, never from the token's unverified claims
  readonly expiresAt: Date | null; // the token's own exp; null when it has none (the row is then never pruned)
}

function checkFingerprint(fp: unknown): asserts fp is string {
  if (typeof fp !== 'string' || !FINGERPRINT_RE.test(fp)) throw new RevocationInputError('not a token fingerprint');
}

// Exactly no row, or exactly one row holding 1. Anything else is not an answer.
function stateOf(result: unknown): RevocationState {
  const r = result as { rows?: unknown; rowCount?: unknown } | null;
  if (r === null || typeof r !== 'object' || !Array.isArray(r.rows)) throw new RevocationStoreError('malformed revocation result');
  if (r.rows.length === 0 && (r.rowCount === 0 || r.rowCount === null || r.rowCount === undefined)) return 'not_revoked';
  if (r.rows.length === 1 && (r.rowCount === 1 || r.rowCount === null || r.rowCount === undefined)) {
    const row = r.rows[0] as Record<string, unknown> | null;
    if (row !== null && typeof row === 'object' && Number(row['revoked']) === 1) return 'revoked';
  }
  throw new RevocationStoreError('malformed revocation result');
}

function sqlStateOf(err: unknown): string | null {
  const code = typeof err === 'object' && err !== null ? (err as Record<string, unknown>)['code'] : undefined;
  return typeof code === 'string' && SQLSTATE_RE.test(code) ? code : null;
}

export class RevocationRepository {
  readonly #db: SqlQueryable;

  constructor(db: SqlQueryable) {
    this.#db = db;
  }

  // For authentication. Throws RevocationStoreError whenever the answer is not certain.
  async isRevoked(fp: string): Promise<boolean> {
    checkFingerprint(fp);
    let result: unknown;
    try {
      result = await this.#db.query(SQL.lookup, [fp]);
    } catch (err) {
      throw new RevocationStoreError('revocation lookup failed', sqlStateOf(err)); // the driver error (and its values) stays here
    }
    return stateOf(result) === 'revoked';
  }
}

// Inside a write transaction. Two statements: the lock, then a fresh-snapshot SELECT on the full fingerprint.
export async function fence(tx: SqlQueryable, fp: string, mode: FenceMode): Promise<RevocationState> {
  checkFingerprint(fp);
  await tx.query(mode === 'exclusive' ? SQL.lockExclusive : SQL.lockShared, [fp]);
  return stateOf(await tx.query(SQL.lookup, [fp]));
}

// The logout transaction. Returns the number of expired rows pruned.
export async function revoke(tx: Tx, input: RevokeInput): Promise<{ pruned: number }> {
  checkFingerprint(input.fp);
  if (typeof input.userId !== 'string' || !USER_ID_RE.test(input.userId)) throw new RevocationInputError('not a user id');
  if (input.expiresAt !== null && (!(input.expiresAt instanceof Date) || Number.isNaN(input.expiresAt.getTime()))) {
    throw new RevocationInputError('not an expiry time');
  }
  if ((await fence(tx, input.fp, 'exclusive')) === 'revoked') throw new AlreadyRevokedError();
  const inserted = await tx.query(SQL.insert, [input.fp, input.userId, input.expiresAt === null ? null : input.expiresAt.toISOString()]);
  if (inserted.rowCount !== 1) throw new AlreadyRevokedError(); // second safety net: the primary key held
  const pruned = (await tx.query(SQL.prune, [PRUNE_LIMIT])).rowCount ?? 0;
  await tx.audit.append({ actorId: input.userId, action: 'session.revoked', payload: {} }); // the audit lock: last
  return { pruned };
}
