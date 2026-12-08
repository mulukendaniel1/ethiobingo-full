// Main admin management of Physical-owned operator accounts (B3c, owner decisions of 2026-12-06). Who may call is decided by the route
// (src/routes/accountAdmin.ts): operator.manage, main admin only, fresh, with the admin's own PIN. This service validates the input
// with the B3a rules (src/domain/account.ts), issues a temporary password (src/domain/temporaryPassword.ts, policy-checked), hashes it
// with the B3a Argon2id parameters (src/lib/passwordHash.ts) and writes every change with its audit records in ONE UnitOfWork
// transaction; migrations 0006 and 0012 refuse the COMMIT otherwise.
//
// create   the account (version 1, must_change_password) AND its allowlist entry: account.created { userId, username, phone (last 4
//          digits only), version: 1 } and operator.added { userId }, both by the main admin. A taken username or phone: 409, nothing
//          written. The operator can sign in at once with the temporary password and must change it first (B3b).
// reset    a new temporary password (version + 1, must_change_password again), different from the current one (P8, compared with the
//          stored hash), and the open session ended (reason reset, account.session.ended by the main admin): account.password.reset
//          { userId, version }. LOCK ORDER of src/services/accountSessionService.ts: the session's fence and the account row first.
//          The sign-in lockout (Redis) is NOT cleared: an active lock expires on its own (owner decision).
// list     (B3d) every Physical-owned account with its allowlist and suspension state, read outside a transaction (accountListReader.ts).
// Answer of both: the account and the temporary password, once. Never audited, logged or stored: a password, a hash, a token.
import { AccountConflictError, PostgresAccountRepository, type StoredAccount } from '../db/accountRepository.ts';
import { listAccounts, type ListedAccount } from '../db/accountListReader.ts';
import { PostgresOperatorRepository } from '../db/operatorRepository.ts';
import type { SqlQueryable } from '../db/pgTypes.ts';
import {
  ACCOUNT_CREATED_ACTION, isAccountId, maskPhone, newAccountId, parseFullName, parseLocation, parsePhone, parseUsername, PW_RESET_ACTION,
  type FieldFailure, type FieldResult,
} from '../domain/account.ts';
import { generateTemporaryPassword } from '../domain/temporaryPassword.ts';
import { hashPassword, verifyPassword } from '../lib/passwordHash.ts';
import { endFencedAccountSession, fenceAccountSession, retryOnFenceChange } from './accountSessionService.ts';
import type { TxRunner } from './cartelaService.ts';
import { OPERATOR_ADDED_ACTION } from './operatorService.ts';

const ACTOR_RE = /^[A-Za-z0-9_.:-]{1,64}$/;
const MAX_RESET_DRAWS = 5;

export type AccountAdminErrorCode = 'invalid_actor' | 'invalid_input' | 'username_taken' | 'phone_taken' | 'account_not_found' | 'version_conflict';

export class AccountAdminError extends Error {
  readonly code: AccountAdminErrorCode;
  readonly field: string | undefined; // invalid_input: which field
  readonly reason: FieldFailure | undefined; // invalid_input: why
  constructor(code: AccountAdminErrorCode, message: string, field?: string, reason?: FieldFailure) {
    super(message);
    this.name = 'AccountAdminError';
    this.code = code;
    this.field = field;
    this.reason = reason;
  }
}

export interface IssuedTemporaryPassword {
  readonly account: StoredAccount;
  readonly temporaryPassword: string; // shown to the main admin once; never stored, logged or audited
}

export interface AccountAdminServiceOptions {
  readonly uow: TxRunner;
  readonly db: SqlQueryable; // reads outside a transaction
  readonly hash?: (password: string) => Promise<string>; // tests only; production uses the approved Argon2id parameters
  readonly newPassword?: typeof generateTemporaryPassword; // tests only
}

const FIELD_TEXT: Readonly<Record<FieldFailure, string>> = {
  missing: 'is required', too_short: 'is too short', too_long: 'is too long', format: 'has characters or a form that is not allowed', reserved: 'is reserved',
};

function field<T>(name: string, r: FieldResult<T>): T {
  if (!r.ok) throw new AccountAdminError('invalid_input', `${name} ${FIELD_TEXT[r.reason]}`, name, r.reason);
  return r.value;
}

function actorOf(actorId: unknown): string {
  if (typeof actorId !== 'string' || !ACTOR_RE.test(actorId)) throw new AccountAdminError('invalid_actor', 'actor id must be 1 to 64 characters: letters, digits, _ . : -');
  return actorId;
}

export class AccountAdminService {
  readonly #uow: TxRunner;
  readonly #db: SqlQueryable;
  readonly #hash: (password: string) => Promise<string>;
  readonly #newPassword: typeof generateTemporaryPassword;

  constructor(opts: AccountAdminServiceOptions) {
    this.#uow = opts.uow;
    this.#db = opts.db;
    this.#hash = opts.hash ?? ((p) => hashPassword(p));
    this.#newPassword = opts.newPassword ?? generateTemporaryPassword;
  }

  async list(): Promise<ListedAccount[]> {
    return listAccounts(this.#db);
  }

  async create(cmd: { readonly actorId: string; readonly username: unknown; readonly fullName: unknown; readonly phone: unknown; readonly location: unknown }): Promise<IssuedTemporaryPassword> {
    const actorId = actorOf(cmd.actorId);
    const username = field('username', parseUsername(cmd.username));
    const fullName = field('fullName', parseFullName(cmd.fullName));
    const phoneE164 = field('phone', parsePhone(cmd.phone));
    const location = field('location', parseLocation(cmd.location));
    const temporaryPassword = this.#newPassword({ username, phoneE164 });
    const passwordHash = await this.#hash(temporaryPassword);
    const userId = newAccountId();
    try {
      const account = await this.#uow.run(async (tx) => {
        const a = await new PostgresAccountRepository(tx).insertAccount({ userId, username, phoneE164, fullName, location, passwordHash, createdBy: actorId });
        if (!(await new PostgresOperatorRepository(tx).add(userId, actorId))) throw new Error('a new account id is already on the allowlist'); // never: ids are random
        await tx.audit.append({ actorId, action: ACCOUNT_CREATED_ACTION, payload: { userId, username: a.username, phone: maskPhone(a.phoneE164), version: a.version } });
        await tx.audit.append({ actorId, action: OPERATOR_ADDED_ACTION, payload: { userId } });
        return a;
      });
      return { account, temporaryPassword };
    } catch (err) {
      if (err instanceof AccountConflictError && err.field === 'username') throw new AccountAdminError('username_taken', 'That username is already taken', 'username');
      if (err instanceof AccountConflictError && err.field === 'phone') throw new AccountAdminError('phone_taken', 'That phone number is already used by another account', 'phone');
      throw err;
    }
  }

  async resetPassword(cmd: { readonly actorId: string; readonly userId: unknown }): Promise<IssuedTemporaryPassword> {
    const actorId = actorOf(cmd.actorId);
    if (!isAccountId(cmd.userId)) throw new AccountAdminError('invalid_input', 'userId is not a Physical account id', 'userId', 'format');
    const userId = cmd.userId;
    const before = await new PostgresAccountRepository(this.#db).credentialsById(userId);
    if (before === null) throw new AccountAdminError('account_not_found', 'No such account');
    // P8: the new temporary password differs from the current one, compared with the stored hash.
    let temporaryPassword = '';
    for (let i = 0; i < MAX_RESET_DRAWS && temporaryPassword === ''; i += 1) {
      const candidate = this.#newPassword({ username: before.account.username, phoneE164: before.account.phoneE164 });
      if (!(await verifyPassword(candidate, before.passwordHash))) temporaryPassword = candidate;
    }
    if (temporaryPassword === '') throw new Error('no temporary password differed from the current one');
    const passwordHash = await this.#hash(temporaryPassword);
    const account = await retryOnFenceChange(() => this.#uow.run(async (tx) => {
      const fenced = await fenceAccountSession(tx, userId); // LOCK ORDER 1 and 2: the session's fence, then the account row
      if (fenced.account === null) throw new AccountAdminError('account_not_found', 'No such account');
      if (fenced.account.version !== before.account.version) throw new AccountAdminError('version_conflict', 'The password was changed meanwhile: reset again');
      const saved = await new PostgresAccountRepository(tx).setPassword(userId, passwordHash, true, fenced.account.version);
      if (saved === null) throw new AccountAdminError('version_conflict', 'The password was changed meanwhile: reset again');
      await endFencedAccountSession(tx, fenced, actorId, 'reset');
      await tx.audit.append({ actorId, action: PW_RESET_ACTION, payload: { userId, version: saved.version } });
      return saved;
    }));
    return { account, temporaryPassword };
  }
}
