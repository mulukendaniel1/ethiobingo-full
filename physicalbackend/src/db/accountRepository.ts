// PostgreSQL access to the account tables of migrations/0012_physical_operator_accounts.sql (B3a). SQL and row mapping only: the
// services (B3b and later) decide, run each write inside a UnitOfWork transaction and append its audit record there; the database
// refuses a write without one at COMMIT.
// A password hash leaves this module only through credentialsByUsername / credentialsById, for verification. StoredAccount, the shape
// everything else sees, has no hash. Session tokens are never stored or read: only their SHA-256.
import { isSessionEndReason, SESSION_LIFETIME_MS, type SessionEndReason } from '../domain/account.ts';
import type { SqlQueryable } from './pgTypes.ts';
import { SQL as REVOCATION_SQL } from './revocationRepository.ts';

const FENCE_LOCK_EXCLUSIVE = REVOCATION_SQL.lockExclusive;

export interface StoredAccount {
  readonly userId: string;
  readonly username: string;
  readonly phoneE164: string;
  readonly fullName: string;
  readonly location: string;
  readonly mustChangePassword: boolean;
  readonly passwordChangedAt: string;
  readonly createdBy: string;
  readonly createdAt: string;
  readonly version: number;
}

// For verification only: never returned by a route, logged or audited.
export interface AccountCredentials {
  readonly account: StoredAccount;
  readonly passwordHash: string;
}

export interface StoredSession {
  readonly sessionId: string;
  readonly userId: string;
  readonly createdAt: string;
  readonly expiresAt: string;
  readonly endedAt: string | null;
  readonly endReason: SessionEndReason | null;
  readonly expired: boolean; // by the database clock, at the time of the read
}

export interface NewAccount {
  readonly userId: string;
  readonly username: string; // already parsed: lowercase
  readonly phoneE164: string;
  readonly fullName: string;
  readonly location: string;
  readonly passwordHash: string;
  readonly createdBy: string;
}

export class AccountRowError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'AccountRowError';
  }
}

// A unique index refused the write: which one, so a service can answer username_taken or phone_taken.
export class AccountConflictError extends Error {
  readonly field: 'username' | 'phone' | 'session';
  constructor(field: 'username' | 'phone' | 'session') {
    super(field === 'session' ? 'the account already has an open session' : `that ${field} is already taken`);
    this.name = 'AccountConflictError';
    this.field = field;
  }
}

const iso = (v: unknown, what: string): string => {
  const d = v instanceof Date ? v : new Date(String(v));
  if (Number.isNaN(d.getTime())) throw new AccountRowError(`stored ${what} is not a time`);
  return d.toISOString();
};
const int = (v: unknown, what: string): number => {
  const n = Number(v);
  if (!Number.isSafeInteger(n)) throw new AccountRowError(`stored ${what} is not an integer`);
  return n;
};

const ACCOUNT_COLUMNS = 'user_id, username, phone_e164, full_name, location, must_change_password, password_changed_at, created_by, created_at, version';
const SESSION_COLUMNS = 'session_id, user_id, created_at, expires_at, ended_at, end_reason, (now() >= expires_at) AS expired';

export function rowToAccount(row: Record<string, unknown>): StoredAccount {
  return {
    userId: String(row['user_id']),
    username: String(row['username']),
    phoneE164: String(row['phone_e164']),
    fullName: String(row['full_name']),
    location: String(row['location']),
    mustChangePassword: row['must_change_password'] === true,
    passwordChangedAt: iso(row['password_changed_at'], 'password change time'),
    createdBy: String(row['created_by']),
    createdAt: iso(row['created_at'], 'account creation time'),
    version: int(row['version'], 'account version'),
  };
}

export function rowToSession(row: Record<string, unknown>): StoredSession {
  const reason = row['end_reason'];
  if (reason !== null && reason !== undefined && !isSessionEndReason(reason)) throw new AccountRowError('a stored session end reason is unknown');
  const ended = row['ended_at'];
  return {
    sessionId: String(row['session_id']),
    userId: String(row['user_id']),
    createdAt: iso(row['created_at'], 'session start'),
    expiresAt: iso(row['expires_at'], 'session expiry'),
    endedAt: ended === null || ended === undefined ? null : iso(ended, 'session end'),
    endReason: reason === null || reason === undefined ? null : (reason as SessionEndReason),
    expired: row['expired'] === true,
  };
}

// 23505 on a known index -> which field; anything else is passed on unchanged.
function conflictOf(err: unknown): AccountConflictError | null {
  const e = err as { code?: unknown; constraint?: unknown };
  if (e?.code !== '23505') return null;
  if (e.constraint === 'physical_operator_accounts_username_uq') return new AccountConflictError('username');
  if (e.constraint === 'physical_operator_accounts_phone_uq') return new AccountConflictError('phone');
  if (e.constraint === 'physical_account_sessions_open_uq') return new AccountConflictError('session');
  return null;
}

export class PostgresAccountRepository {
  readonly #db: SqlQueryable;

  constructor(db: SqlQueryable) {
    this.#db = db;
  }

  // ---- accounts

  // Version 1, temporary password (must_change_password), as migration 0012 requires. Throws AccountConflictError on a taken
  // username or phone.
  async insertAccount(a: NewAccount): Promise<StoredAccount> {
    try {
      const res = await this.#db.query(
        `INSERT INTO physical_operator_accounts (user_id, username, phone_e164, full_name, location, password_hash, must_change_password, created_by, version)
         VALUES ($1, $2, $3, $4, $5, $6, true, $7, 1) RETURNING ${ACCOUNT_COLUMNS}`,
        [a.userId, a.username, a.phoneE164, a.fullName, a.location, a.passwordHash, a.createdBy],
      );
      return rowToAccount(res.rows[0] as Record<string, unknown>);
    } catch (err) {
      throw conflictOf(err) ?? err;
    }
  }

  async accountById(userId: string, opts: { readonly lock?: boolean } = {}): Promise<StoredAccount | null> {
    const res = await this.#db.query(`SELECT ${ACCOUNT_COLUMNS} FROM physical_operator_accounts WHERE user_id = $1${opts.lock ? ' FOR UPDATE' : ''}`, [userId]);
    const row = res.rows[0];
    return row === undefined ? null : rowToAccount(row);
  }

  async accountByUsername(username: string): Promise<StoredAccount | null> {
    const res = await this.#db.query(`SELECT ${ACCOUNT_COLUMNS} FROM physical_operator_accounts WHERE username = $1`, [username]);
    const row = res.rows[0];
    return row === undefined ? null : rowToAccount(row);
  }

  async credentialsByUsername(username: string): Promise<AccountCredentials | null> {
    const res = await this.#db.query(`SELECT ${ACCOUNT_COLUMNS}, password_hash FROM physical_operator_accounts WHERE username = $1`, [username]);
    const row = res.rows[0];
    return row === undefined ? null : { account: rowToAccount(row), passwordHash: String(row['password_hash']) };
  }

  async credentialsById(userId: string, opts: { readonly lock?: boolean } = {}): Promise<AccountCredentials | null> {
    const res = await this.#db.query(
      `SELECT ${ACCOUNT_COLUMNS}, password_hash FROM physical_operator_accounts WHERE user_id = $1${opts.lock ? ' FOR UPDATE' : ''}`, [userId]);
    const row = res.rows[0];
    return row === undefined ? null : { account: rowToAccount(row), passwordHash: String(row['password_hash']) };
  }

  async listAccounts(): Promise<StoredAccount[]> {
    const res = await this.#db.query(`SELECT ${ACCOUNT_COLUMNS} FROM physical_operator_accounts ORDER BY created_at, user_id`);
    return res.rows.map(rowToAccount);
  }

  // A new password: temporary (a main-admin reset) or the operator's own (the flag cleared). Applied only at expectedVersion; null when
  // the version moved meanwhile.
  async setPassword(userId: string, passwordHash: string, temporary: boolean, expectedVersion: number): Promise<StoredAccount | null> {
    const res = await this.#db.query(
      `UPDATE physical_operator_accounts SET password_hash = $2, must_change_password = $3, password_changed_at = now(), version = version + 1
        WHERE user_id = $1 AND version = $4 RETURNING ${ACCOUNT_COLUMNS}`,
      [userId, passwordHash, temporary, expectedVersion],
    );
    const row = res.rows[0];
    return row === undefined ? null : rowToAccount(row);
  }

  // ---- sessions

  // Opens a session for 12 hours from the database's now(). Throws AccountConflictError('session') while another one is open.
  async insertSession(s: { readonly sessionId: string; readonly tokenSha256: string; readonly userId: string }): Promise<StoredSession> {
    try {
      const res = await this.#db.query(
        `INSERT INTO physical_account_sessions (session_id, token_sha256, user_id, created_at, expires_at)
         VALUES ($1, $2, $3, now(), now() + make_interval(secs => $4)) RETURNING ${SESSION_COLUMNS}`,
        [s.sessionId, s.tokenSha256, s.userId, SESSION_LIFETIME_MS / 1000],
      );
      return rowToSession(res.rows[0] as Record<string, unknown>);
    } catch (err) {
      throw conflictOf(err) ?? err;
    }
  }

  async sessionByTokenHash(tokenSha256: string): Promise<StoredSession | null> {
    const res = await this.#db.query(`SELECT ${SESSION_COLUMNS} FROM physical_account_sessions WHERE token_sha256 = $1`, [tokenSha256]);
    const row = res.rows[0];
    return row === undefined ? null : rowToSession(row);
  }

  async openSession(userId: string, opts: { readonly lock?: boolean } = {}): Promise<StoredSession | null> {
    const res = await this.#db.query(
      `SELECT ${SESSION_COLUMNS} FROM physical_account_sessions WHERE user_id = $1 AND ended_at IS NULL${opts.lock ? ' FOR UPDATE' : ''}`, [userId]);
    const row = res.rows[0];
    return row === undefined ? null : rowToSession(row);
  }

  // Ends one open session; null when it was not open (already ended or unknown).
  async endSession(sessionId: string, reason: SessionEndReason): Promise<StoredSession | null> {
    const res = await this.#db.query(
      `UPDATE physical_account_sessions SET ended_at = now(), end_reason = $2 WHERE session_id = $1 AND ended_at IS NULL RETURNING ${SESSION_COLUMNS}`,
      [sessionId, reason],
    );
    const row = res.rows[0];
    return row === undefined ? null : rowToSession(row);
  }

  // B3b lock order, step 1 (src/services/accountSessionService.ts, LOCK ORDER): the open session's token hash, read WITHOUT a row
  // lock, and its session fence lock (src/db/revocationRepository.ts: the advisory lock every HTTP write of that token holds shared)
  // taken EXCLUSIVE, so a write of that session already running finishes first. null: no open session. Runs on a Tx.
  async fenceOpenSession(userId: string): Promise<string | null> {
    const res = await this.#db.query(`SELECT token_sha256 FROM physical_account_sessions WHERE user_id = $1 AND ended_at IS NULL`, [userId]);
    const token = res.rows[0]?.['token_sha256'];
    if (typeof token !== 'string') return null;
    await this.#db.query(FENCE_LOCK_EXCLUSIVE, [token]);
    return token;
  }

  // B3b lock order, last step before the audit records: ends the open session, now locked, if it is the one fenced in step 1.
  // 'changed' when another session is open now (a login or a password change committed in between): the caller rolls back and
  // retries, because fencing it now would take a fence lock after a row lock. `reasonFor` picks the reason from the row.
  async endFencedSession(userId: string, fenced: string | null, reasonFor: (s: StoredSession) => SessionEndReason): Promise<StoredSession[] | 'changed'> {
    const open = await this.#db.query(
      `SELECT ${SESSION_COLUMNS}, token_sha256 FROM physical_account_sessions WHERE user_id = $1 AND ended_at IS NULL FOR UPDATE`, [userId]);
    const row = open.rows[0];
    if (row === undefined) return [];
    if (row['token_sha256'] !== fenced) return 'changed';
    const session = rowToSession(row);
    const done = await this.endSession(session.sessionId, reasonFor(session));
    return done === null ? [] : [done];
  }

  // B3b logout: the open session of this token hash, locked (the caller holds its fence exclusive). null: none open.
  async openSessionByTokenHash(tokenSha256: string): Promise<StoredSession | null> {
    const res = await this.#db.query(
      `SELECT ${SESSION_COLUMNS} FROM physical_account_sessions WHERE token_sha256 = $1 AND ended_at IS NULL FOR UPDATE`, [tokenSha256]);
    const row = res.rows[0];
    return row === undefined ? null : rowToSession(row);
  }

  // Ends every open session of an account (at most one); returns those ended.
  async endOpenSessions(userId: string, reason: SessionEndReason): Promise<StoredSession[]> {
    const res = await this.#db.query(
      `UPDATE physical_account_sessions SET ended_at = now(), end_reason = $2 WHERE user_id = $1 AND ended_at IS NULL RETURNING ${SESSION_COLUMNS}`,
      [userId, reason],
    );
    return res.rows.map(rowToSession);
  }
}
