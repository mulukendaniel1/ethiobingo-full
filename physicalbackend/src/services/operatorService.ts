// Operator allowlist (operator dashboard B1). An admin id is an operator only while it has an active entry; a main admin is whoever
// the online system says is one and needs no entry (src/domain/permissions.ts resolveRole).
//
// Who may call add and remove is decided by the route: authorize(role, 'operator.manage') is main admin only, with a fresh check and
// the PIN. This service validates the input and writes the change and its audit record in one UnitOfWork transaction; migration 0006
// refuses the COMMIT otherwise. isOperator and roleFor read the pool on every call: the allowlist is never cached.
import { PostgresOperatorRepository, type OperatorEntry } from '../db/operatorRepository.ts';
import type { SqlQueryable } from '../db/pgTypes.ts';
import { resolveRole, type Role } from '../domain/permissions.ts';
import { ACCOUNT_ID_PREFIX } from '../domain/account.ts';
import { endFencedAccountSession, fenceAccountSession, retryOnFenceChange } from './accountSessionService.ts';
import type { TxRunner } from './cartelaService.ts';

export const OPERATOR_ADDED_ACTION = 'operator.added';
export const OPERATOR_REMOVED_ACTION = 'operator.removed';
const ID_RE = /^[A-Za-z0-9_.:-]{1,64}$/;

export type OperatorServiceErrorCode = 'invalid_actor' | 'invalid_input' | 'already_operator' | 'not_operator';

export class OperatorServiceError extends Error {
  readonly code: OperatorServiceErrorCode;
  constructor(code: OperatorServiceErrorCode, message: string) {
    super(message);
    this.name = 'OperatorServiceError';
    this.code = code;
  }
}

export interface OperatorServiceOptions {
  readonly uow: TxRunner;
  readonly db: SqlQueryable;
}

function assertId(value: unknown, code: 'invalid_actor' | 'invalid_input', what: string): asserts value is string {
  if (typeof value !== 'string' || !ID_RE.test(value)) throw new OperatorServiceError(code, `${what} must be 1 to 64 characters: letters, digits, _ . : -`);
}

export class OperatorService {
  readonly #uow: TxRunner;
  readonly #db: SqlQueryable;

  constructor(opts: OperatorServiceOptions) {
    this.#uow = opts.uow;
    this.#db = opts.db;
  }

  isOperator(userId: string): Promise<boolean> {
    if (!ID_RE.test(userId)) return Promise.resolve(false);
    return new PostgresOperatorRepository(this.#db).isActive(userId);
  }

  // The caller's role for permissions.ts. isMainAdmin comes from the guard's identity; the allowlist is read now.
  async roleFor(identity: { readonly userId: string; readonly isMainAdmin: boolean }): Promise<Role | null> {
    if (identity.isMainAdmin) return resolveRole({ isMainAdmin: true, onAllowlist: false });
    return resolveRole({ isMainAdmin: false, onAllowlist: await this.isOperator(identity.userId) });
  }

  list(): Promise<OperatorEntry[]> {
    return new PostgresOperatorRepository(this.#db).listActive();
  }

  async add(cmd: { readonly actorId: string; readonly userId: string }): Promise<void> {
    assertId(cmd.actorId, 'invalid_actor', 'actor id');
    assertId(cmd.userId, 'invalid_input', 'operator id');
    const { actorId, userId } = cmd;
    await this.#uow.run(async (tx) => {
      if (!(await new PostgresOperatorRepository(tx).add(userId, actorId))) throw new OperatorServiceError('already_operator', `${userId} is already an operator`);
      await tx.audit.append({ actorId, action: OPERATOR_ADDED_ACTION, payload: { userId } });
    });
  }

  async remove(cmd: { readonly actorId: string; readonly userId: string }): Promise<void> {
    assertId(cmd.actorId, 'invalid_actor', 'actor id');
    assertId(cmd.userId, 'invalid_input', 'operator id');
    const { actorId, userId } = cmd;
    await retryOnFenceChange(() => this.#uow.run(async (tx) => {
      // B3b: disabling a Physical account ends its open session in the same transaction (reason disabled, migration 0012), so the
      // token stops working at once and adding the account back later never revives it. Online ids have no account session.
      // LOCK ORDER (src/services/accountSessionService.ts): the session's fence and the account row before the allowlist row.
      const fenced = userId.startsWith(ACCOUNT_ID_PREFIX) ? await fenceAccountSession(tx, userId) : null;
      if (!(await new PostgresOperatorRepository(tx).remove(userId, actorId))) throw new OperatorServiceError('not_operator', `${userId} is not an operator`);
      if (fenced !== null) await endFencedAccountSession(tx, fenced, actorId, 'disabled');
      await tx.audit.append({ actorId, action: OPERATOR_REMOVED_ACTION, payload: { userId } });
    }));
  }
}
