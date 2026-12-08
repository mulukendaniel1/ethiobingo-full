// B1: the new-business check shared by RoundService.create and SaleService.sell. Both call it inside their transaction, before they
// write anything or take the audit lock, with the caller's role from requireAccess (src/http/access.ts).
//   main admin   passes without a read: never gated.
//   no role      checked as an operator. A caller that does not say who it is never gets past the check by saying nothing.
// The decision is src/domain/subscription.ts newBusinessDecision; the facts come from the EntitlementReader (FOR SHARE locks,
// src/db/entitlementRepository.ts). A refusal rolls the transaction back: nothing is written, nothing is audited. HTTP 403.
import { ROLES, type Role } from '../domain/permissions.ts';
import { newBusinessDecision, type NewBusinessRefusal } from '../domain/subscription.ts';
import type { EntitlementReader } from '../db/entitlementRepository.ts';
import type { SqlQueryable } from '../db/pgTypes.ts';

const MESSAGES: Readonly<Record<NewBusinessRefusal, string>> = {
  account_disabled: 'This operator account is disabled: it cannot create rounds or sell cartelas',
  subscription_suspended: 'Your subscription is suspended: new rounds and sales are blocked until the main admin reinstates it',
  subscription_inactive: 'No active subscription: new rounds and sales need a subscription approved by the main admin',
};

export class NewBusinessRefusedError extends Error {
  readonly code: NewBusinessRefusal;
  constructor(code: NewBusinessRefusal) {
    super(MESSAGES[code]);
    this.name = 'NewBusinessRefusedError';
    this.code = code;
  }
}

const isRole = (value: unknown): value is Role => typeof value === 'string' && (ROLES as readonly string[]).includes(value);

export async function enforceNewBusiness(read: EntitlementReader, db: SqlQueryable, actorId: string, role: unknown): Promise<void> {
  const checked: Role = isRole(role) ? role : 'operator';
  if (checked === 'main_admin') return;
  const facts = await read(db, actorId);
  const decision = newBusinessDecision({ role: checked, ...facts });
  if (!decision.allowed) throw new NewBusinessRefusedError(decision.code);
}
