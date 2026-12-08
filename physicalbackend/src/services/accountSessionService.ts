// Physical account sign-in and sessions (B3b, owner-approved B3 plan and the B3b brief). The routes are src/routes/accounts.ts and
// POST /logout (src/routes/logout.ts). Passwords are checked with the B3a Argon2id functions (src/lib/passwordHash.ts) and the approved
// policy (src/domain/passwordPolicy.ts). Every write is one UnitOfWork transaction with its audit record; migration 0012 refuses the
// COMMIT otherwise.
//
// login(username, password, source)                               no session yet: the login unit of work (no session context)
//   0. the client address (src/lib/clientAddress.ts; none -> 503) reserves an attempt of its own: 20 failures from one address
//      (an IPv6 /64) in 15 minutes lock that address for 15 minutes (429), whatever usernames were tried. A sign-in that does not
//      end in a wrong password gives the address its attempt back.
//   1. the attempt limiter reserves an attempt for the typed username (src/lib/loginAttempts.ts); locked -> 429, Redis down -> 503
//   2. the account is read by username; unknown -> one dummy Argon2id verification (same cost) and the same 401 as a wrong password
//   3. wrong password -> counted; account.login.failed (and account.locked when this failure locked the username) -> 401
//   4. right password: one transaction, in the LOCK ORDER below: the open session's fence, the account row, the allowlist row and
//      the subscription row (FOR SHARE, held to the commit, so a removal or suspension waits and then ends the new session), refuses
//      a removed (403 account_disabled) or suspended (403 subscription_suspended) account, ends the open session (replaced, or expired
//      once past 12 h, with an account.session.ended record), opens a new 12-hour session and writes account.login naming it.
//      The username count is then cleared.
//   Answer: the new token, once. Its SHA-256 is all that is stored.
// changePassword(identity, current, new, confirm)                  the caller's own Physical session (HTTP unit of work, exclusive fence)
//   the current password is verified (a wrong one counts towards the same lock), the new one checked against the policy (it must
//   differ from the current one), hashed, then one transaction: the new hash with must_change_password cleared and the version + 1,
//   the calling session ended (password_changed), a new session opened, account.password.changed (forced: true when it was the
//   first-login change). Answer: the new token; the old one is refused from then on.
// logoutToken(tokenSha256)                                         POST /logout of a pbs_ token: ends that session (logout) with
//   account.logout by its own account, whatever the account's state; nothing open -> false. Never authenticates, never grants.
//
// LOCK ORDER (B3b corrections; test/lockOrder.static.test.ts checks the source, test/pg.sessionSuspension.test.ts the behaviour):
//   1. session fence locks (src/db/revocationRepository.ts): the caller's own, shared or exclusive, at the start of the transaction
//      (UnitOfWork); then, EXCLUSIVE, the fence of the session it will end, found by a read WITHOUT a row lock
//   2. physical_operator_accounts row                    FOR UPDATE
//   3. physical_operators row          (allowlist)       FOR SHARE (sign-in, new business) or UPDATE (removal)
//   4. physical_subscription_config    (gate)            FOR SHARE or UPDATE
//   5. physical_operator_subscriptions row               FOR SHARE (sign-in, new business) or UPDATE (suspend, reinstate, approve)
//   6. other domain rows
//   7. physical_account_sessions rows                    FOR UPDATE, UPDATE, INSERT
//   8. the audit lock                                    always last (src/db/unitOfWork.ts)
// Nobody takes a fence lock after a row lock. If the open session changed between steps 1 and 7 (a sign-in committed in between),
// the transaction rolls back and runs again, at most SESSION_FENCE_TRIES times, then 503 database_busy.
// Never audited, logged or answered: a password, a hash, a token. Audit payloads hold ids, reasons, versions and times only.
import { tokenFingerprint } from '../auth/bearer.ts';
import { newSessionToken } from '../auth/localSession.ts';
import type { AdminIdentity } from '../auth/types.ts';
import { PostgresAccountRepository, type StoredAccount, type StoredSession } from '../db/accountRepository.ts';
import type { SqlQueryable } from '../db/pgTypes.ts';
import { SessionRevokedError, type Tx, type UnitOfWork } from '../db/unitOfWork.ts';
import { ACCOUNT_LOGIN_ACTION, ACCOUNT_LOGOUT_ACTION, newSessionId, parseUsername, PW_CHANGED_ACTION, type SessionEndReason } from '../domain/account.ts';
import { checkNewPassword, normalizePassword } from '../domain/passwordPolicy.ts';
import { log } from '../lib/log.ts';
import { LoginAttemptsUnavailableError, loginKeyName, type LoginAttemptLimiter } from '../lib/loginAttempts.ts';
import { hashPassword, verifyDummy, verifyPassword } from '../lib/passwordHash.ts';
import type { TxRunner } from './cartelaService.ts';

export const LOGIN_FAILED_ACTION = 'account.login.failed';
export const ACCOUNT_LOCKED_ACTION = 'account.locked';
export const SESSION_ENDED_ACTION = 'account.session.ended';
export const INVALID_CREDENTIALS_MESSAGE = 'Username or password is incorrect';

export type AccountSessionErrorCode =
  | 'invalid_credentials'
  | 'login_locked'
  | 'account_disabled'
  | 'subscription_suspended'
  | 'not_physical_account'
  | 'current_password_incorrect'
  | 'password_rejected'
  | 'version_conflict';

export class AccountSessionError extends Error {
  readonly code: AccountSessionErrorCode;
  readonly reason: string | undefined; // the broken password rule, for password_rejected
  constructor(code: AccountSessionErrorCode, message: string, reason?: string) {
    super(message);
    this.name = 'AccountSessionError';
    this.code = code;
    this.reason = reason;
  }
}

// Too many failed sign-ins for this username: refused without comparing the password. HTTP 429 with Retry-After.
export class LoginLockedError extends AccountSessionError {
  readonly retryAfterMs: number;
  constructor(retryAfterMs: number) {
    super('login_locked', 'Too many failed sign-in attempts: try again later');
    this.name = 'LoginLockedError';
    this.retryAfterMs = retryAfterMs;
  }
}

const invalidCredentials = () => new AccountSessionError('invalid_credentials', INVALID_CREDENTIALS_MESSAGE);

export interface IssuedSession {
  readonly token: string; // returned to the caller once; never stored, logged or audited
  readonly session: StoredSession;
  readonly account: StoredAccount;
}

export interface AccountSessionServiceOptions {
  readonly loginUow: TxRunner; // no session context: a login has no token yet
  readonly uow: UnitOfWork; // the HTTP unit of work (requireSession: true): password change and logout of the caller's own session
  readonly db: SqlQueryable;
  readonly attempts: LoginAttemptLimiter;
  readonly hash?: (password: string) => Promise<string>; // tests only; production uses the approved Argon2id parameters
}

function physicalSession(identity: AdminIdentity): { readonly userId: string; readonly sessionId: string } {
  if (identity.physical === undefined || identity.isMainAdmin) throw new AccountSessionError('not_physical_account', 'Only a Physical Bingo account can do this');
  return { userId: identity.userId, sessionId: identity.physical.sessionId };
}

export class AccountSessionService {
  readonly #loginUow: TxRunner;
  readonly #uow: UnitOfWork;
  readonly #db: SqlQueryable;
  readonly #attempts: LoginAttemptLimiter;
  readonly #hash: (password: string) => Promise<string>;

  constructor(opts: AccountSessionServiceOptions) {
    this.#loginUow = opts.loginUow;
    this.#uow = opts.uow;
    this.#db = opts.db;
    this.#attempts = opts.attempts;
    this.#hash = opts.hash ?? ((p) => hashPassword(p));
  }

  // `source.ip`: the client address (src/lib/clientAddress.ts); null when it cannot be known: refused (503), nothing compared.
  async login(input: { readonly username: unknown; readonly password: unknown }, source: { readonly ip: string | null }): Promise<IssuedSession> {
    const ip = source.ip;
    if (ip === null) throw new LoginAttemptsUnavailableError();
    const fromIp = await this.#attempts.beginIp(ip); // LoginAttemptsUnavailableError: nothing is compared
    if (!fromIp.allowed) throw new LoginLockedError(fromIp.retryAfterMs);
    let counted = false; // a wrong password keeps the address's attempt; anything else gives it back
    try {
      const name = loginKeyName(input.username);
      const check = await this.#attempts.begin(name);
      if (!check.allowed) throw new LoginLockedError(check.retryAfterMs);
      const password = normalizePassword(input.password);
      const parsed = parseUsername(name);
      const creds = parsed.ok ? await new PostgresAccountRepository(this.#db).credentialsByUsername(parsed.value) : null;
      if (creds === null || password === null || password === '') {
        await verifyDummy(password ?? ''); // the same cost as a real verification: timing does not tell which usernames exist
        counted = true;
        await this.#countFailure(name, creds?.account ?? null, this.#loginUow, 'login', ip);
        throw invalidCredentials();
      }
      if (!(await verifyPassword(password, creds.passwordHash))) {
        counted = true;
        await this.#countFailure(name, creds.account, this.#loginUow, 'login', ip);
        throw invalidCredentials();
      }
      const issued = await retryOnFenceChange(() => this.#loginUow.run(async (tx) => {
        const fenced = await fenceAccountSession(tx, creds.account.userId); // LOCK ORDER 1 and 2
        const account = fenced.account;
        // The password was reset or changed after it was checked: the checked password is no longer the account's.
        if (account === null || account.version !== creds.account.version) throw invalidCredentials();
        await assertMayAct(tx, account.userId); // LOCK ORDER 3 and 5, FOR SHARE until the commit
        const ended = await new PostgresAccountRepository(tx).endFencedSession(account.userId, fenced.fenced, (s) => (s.expired ? 'expired' : 'replaced'));
        if (ended === 'changed') throw new SessionFenceChangedError();
        return this.#openSession(tx, account, ACCOUNT_LOGIN_ACTION, ended, {});
      }));
      await this.#attempts.succeeded(name).catch(() => undefined); // best effort: a failure only leaves the count to expire
      return issued;
    } finally {
      if (!counted) await this.#attempts.refundIp(ip).catch(() => undefined); // best effort: at worst one attempt expires later
    }
  }

  async changePassword(identity: AdminIdentity, input: { readonly currentPassword: unknown; readonly newPassword: unknown; readonly confirmPassword: unknown }): Promise<IssuedSession> {
    const { userId, sessionId } = physicalSession(identity);
    const creds = await new PostgresAccountRepository(this.#db).credentialsById(userId);
    if (creds === null) throw new SessionRevokedError();
    const name = loginKeyName(creds.account.username);
    const check = await this.#attempts.begin(name);
    if (!check.allowed) throw new LoginLockedError(check.retryAfterMs);
    const current = normalizePassword(input.currentPassword);
    if (current === null || current === '' || !(await verifyPassword(current, creds.passwordHash))) {
      await this.#countFailure(name, creds.account, this.#uow, 'password_change'); // the caller's own session: fenced
      throw new AccountSessionError('current_password_incorrect', 'The current password is incorrect');
    }
    await this.#attempts.succeeded(name).catch(() => undefined);
    const rules = checkNewPassword({ password: input.newPassword, confirm: input.confirmPassword, current }, { username: creds.account.username, phoneE164: creds.account.phoneE164 });
    if (!rules.ok) throw new AccountSessionError('password_rejected', rules.message, rules.rule);
    const newHash = await this.#hash(rules.password);
    const forced = creds.account.mustChangePassword;
    return this.#uow.runExclusive(async (tx) => {
      const repo = new PostgresAccountRepository(tx);
      const locked = await repo.accountById(userId, { lock: true });
      if (locked === null || locked.version !== creds.account.version) throw new AccountSessionError('version_conflict', 'The password was changed meanwhile: sign in again');
      const account = await repo.setPassword(userId, newHash, false, locked.version);
      if (account === null) throw new AccountSessionError('version_conflict', 'The password was changed meanwhile: sign in again');
      const ended = await repo.endSession(sessionId, 'password_changed');
      if (ended === null) throw new SessionRevokedError();
      return this.#openSession(tx, account, PW_CHANGED_ACTION, [], { version: account.version, endedSessionId: sessionId, forced });
    });
  }

  // POST /logout of a Physical token (its SHA-256): ends that session if it is still open, whatever the account's state (suspended,
  // disabled, password change pending) or the session's expiry. false when nothing was open: already ended, unknown. Runs in the
  // logout-only session context (src/http/logoutRoutes.ts), on the exclusive fence of that token.
  async logoutToken(tokenSha256: string): Promise<boolean> {
    return this.#uow.runExclusive(async (tx) => {
      const session = await new PostgresAccountRepository(tx).openSessionByTokenHash(tokenSha256);
      if (session === null) throw new SessionRevokedError(); // rolled back: nothing written
      const ended = await new PostgresAccountRepository(tx).endSession(session.sessionId, 'logout');
      if (ended === null) throw new SessionRevokedError();
      await tx.audit.append({ actorId: ended.userId, action: ACCOUNT_LOGOUT_ACTION, payload: { userId: ended.userId, sessionId: ended.sessionId } });
      return true;
    }).catch((err: unknown) => {
      if (err instanceof SessionRevokedError) return false;
      throw err;
    });
  }

  // The caller's own account and session, for the dashboard (also while the password must be changed).
  async me(identity: AdminIdentity): Promise<{ readonly account: StoredAccount; readonly session: StoredSession }> {
    const { userId, sessionId } = physicalSession(identity);
    const repo = new PostgresAccountRepository(this.#db);
    const account = await repo.accountById(userId);
    const session = await repo.openSession(userId);
    if (account === null || session === null || session.sessionId !== sessionId) throw new SessionRevokedError();
    return { account, session };
  }

  // A new session after the given records: ends are audited first (account.session.ended), then the record that opens the session.
  async #openSession(tx: Tx, account: StoredAccount, action: string, ended: readonly StoredSession[], extra: Record<string, unknown>): Promise<IssuedSession> {
    const token = newSessionToken();
    const session = await new PostgresAccountRepository(tx).insertSession({ sessionId: newSessionId(), tokenSha256: tokenFingerprint(token), userId: account.userId });
    for (const s of ended) {
      await tx.audit.append({ actorId: account.userId, action: SESSION_ENDED_ACTION, payload: { userId: account.userId, sessionId: s.sessionId, reason: s.endReason, by: session.sessionId } });
    }
    await tx.audit.append({ actorId: account.userId, action, payload: { userId: account.userId, sessionId: session.sessionId, ...extra } });
    return { token, session, account };
  }

  // A wrong password for `name`: counted; for an existing account also audited, with account.locked when this failure locked it.
  // Sign-in writes through the login unit of work (no session yet); a password change through the HTTP one (its own session).
  async #countFailure(name: string, account: StoredAccount | null, runner: TxRunner, during: 'login' | 'password_change', ip?: string): Promise<void> {
    if (ip !== undefined) {
      const fromIp = await this.#attempts.failedIp(ip);
      if (!fromIp.allowed) log.warn('login source locked', { lockedForMs: fromIp.retryAfterMs }); // never the address
    }
    const after = await this.#attempts.failed(name);
    if (account === null) {
      log.warn('login failed', { reason: 'unknown_username', locked: !after.allowed }); // never the username
      return;
    }
    await runner.run(async (tx) => {
      await tx.audit.append({ actorId: account.userId, action: LOGIN_FAILED_ACTION, payload: { userId: account.userId, during } });
      if (!after.allowed) {
        await tx.audit.append({ actorId: account.userId, action: ACCOUNT_LOCKED_ACTION, payload: { userId: account.userId, lockedForMs: after.retryAfterMs, during } });
      }
    });
  }
}

// A removed or suspended account cannot sign in. LOCK ORDER 3 then 5, both FOR SHARE and held to the commit: a removal or suspension
// of this account waits for the sign-in, then sees (and ends) the session it opened.
async function assertMayAct(tx: SqlQueryable, userId: string): Promise<void> {
  const active = await tx.query(`SELECT 1 FROM physical_operators WHERE user_id = $1 AND removed_at IS NULL FOR SHARE`, [userId]);
  if (active.rows.length === 0) throw new AccountSessionError('account_disabled', 'This account is disabled');
  const res = await tx.query(`SELECT suspended_at FROM physical_operator_subscriptions WHERE user_id = $1 FOR SHARE`, [userId]);
  if (res.rows.some((r) => (r as Record<string, unknown>)['suspended_at'] !== null)) throw new AccountSessionError('subscription_suspended', 'This account is suspended');
}

export const SESSION_FENCE_TRIES = 3;

// The open session changed between LOCK ORDER steps 1 and 7: the transaction is rolled back and run again (retryOnFenceChange).
// After SESSION_FENCE_TRIES runs it reaches the client as 503 database_busy (src/http/errors.ts).
export class SessionFenceChangedError extends Error {
  readonly code = 'database_busy';
  constructor() {
    super('Database busy: try again');
    this.name = 'SessionFenceChangedError';
  }
}

export async function retryOnFenceChange<T>(run: () => Promise<T>): Promise<T> {
  for (let attempt = 1; ; attempt += 1) {
    try {
      return await run();
    } catch (err) {
      if (!(err instanceof SessionFenceChangedError) || attempt >= SESSION_FENCE_TRIES) throw err;
    }
  }
}

export interface FencedAccountSession {
  readonly userId: string;
  readonly fenced: string | null; // the token hash of the open session fenced in step 1; null: none was open
  readonly account: StoredAccount | null; // locked in step 2; null for an id without a Physical account (an Online Bingo user)
}

// LOCK ORDER 1 and 2 for an account whose session this transaction may end: the open session's fence EXCLUSIVE, then the account
// row FOR UPDATE. Call it before any other row lock of the transaction.
export async function fenceAccountSession(tx: Tx, userId: string): Promise<FencedAccountSession> {
  const repo = new PostgresAccountRepository(tx);
  const fenced = await repo.fenceOpenSession(userId);
  const account = await repo.accountById(userId, { lock: true });
  return { userId, fenced, account };
}

// LOCK ORDER 7: ends the session fenced by fenceAccountSession, with an account.session.ended record by `actorId`. The ending is
// allowed by the record of the same transaction that migration 0012/0013 names for `reason` (operator.removed for disabled,
// subscription.suspended or subscription.reinstated with the subscription row changed for suspended). SessionFenceChangedError
// when another session is open now: run the transaction again (retryOnFenceChange). Returns the number of sessions ended.
export async function endFencedAccountSession(tx: Tx, f: FencedAccountSession, actorId: string, reason: SessionEndReason, extra: Record<string, unknown> = {}): Promise<number> {
  const ended = await new PostgresAccountRepository(tx).endFencedSession(f.userId, f.fenced, () => reason);
  if (ended === 'changed') throw new SessionFenceChangedError();
  for (const s of ended) await tx.audit.append({ actorId, action: SESSION_ENDED_ACTION, payload: { userId: s.userId, sessionId: s.sessionId, reason: s.endReason, ...extra } });
  return ended.length;
}
