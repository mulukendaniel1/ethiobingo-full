// The permission guard every operator-dashboard route goes through (operator dashboard B2). In order:
//   1. authentication   guardRequest (src/auth/guard.ts). Actions permissions.ts marks fresh skip the identity cache from the start.
//   2. role             OperatorService.roleFor: the main-admin flag from the verified identity, the allowlist read from PostgreSQL now.
//                       Nothing the client sends (body, query, headers other than Authorization) takes part.
//   3. decision         authorize(role, action, { roundState }) from src/domain/permissions.ts.
//   4. freshness        a fresh decision on a cached identity is checked again upstream, and the role recomputed, before going on.
//   5. PIN              when the decision needs it: confirmPin -> PinService.verify (attempt limit, audit of every check). It is a
//                       separate step so a route can read its body (where the PIN is) only after the caller is authenticated.
// Every refusal after step 1 is 403 (never 401, which would log the operator out of the whole adminportal).
import type { AdminAuthenticator } from '../auth/authenticator.ts';
import { guardRequest } from '../auth/guard.ts';
import type { AdminIdentity } from '../auth/types.ts';
import { authorize, type Action, type DenialReason, type Role } from '../domain/permissions.ts';
import type { RoundState } from '../domain/roundStateMachine.ts';
import type { OperatorService } from '../services/operatorService.ts';
import type { PinService } from '../services/pinService.ts';
import { errorResponse, forbidden, type ErrorLogger } from './errors.ts';

export interface AccessDeps {
  readonly auth: AdminAuthenticator;
  readonly operators: OperatorService;
  readonly pins: PinService;
  readonly logger?: ErrorLogger;
}

export interface AccessOptions {
  readonly roundState?: RoundState; // required for round.cancel
  // Reading a PIN-protected resource (the operator list): the role and freshness still apply, the PIN protects the changes only.
  readonly read?: boolean;
}

export type AccessResult =
  | { readonly ok: true; readonly identity: AdminIdentity; readonly role: Role; readonly pinRequired: boolean }
  | { readonly ok: false; readonly response: Response };

const DENIAL_MESSAGES: Readonly<Record<DenialReason, string>> = {
  not_authorized: 'You are not allowed to do this',
  main_admin_required: 'Only a main admin may do this',
  round_state_unknown: 'round state unknown',
};

// Whether any role could get a fresh decision for this action: then the cache is skipped from the first call.
function mayNeedFresh(action: Action): boolean {
  if (action === 'round.cancel') return true;
  const d = authorize('main_admin', action, {});
  return d.allowed && d.fresh;
}

export async function requireAccess(deps: AccessDeps, request: Request, action: Action, opts: AccessOptions = {}): Promise<AccessResult> {
  const refuse = (response: Response): AccessResult => ({ ok: false, response });
  let guarded = await guardRequest(deps.auth, request, { fresh: mayNeedFresh(action) });
  if (!guarded.ok) return refuse(guarded.response);
  try {
    let role = await deps.operators.roleFor(guarded.identity);
    if (role === null) return refuse(forbidden('not_operator', 'This account is not a physical bingo operator'));
    let decision = authorize(role, action, opts.roundState === undefined ? {} : { roundState: opts.roundState });
    if (decision.allowed && decision.fresh && guarded.source !== 'upstream') {
      guarded = await guardRequest(deps.auth, request, { fresh: true });
      if (!guarded.ok) return refuse(guarded.response);
      role = await deps.operators.roleFor(guarded.identity);
      if (role === null) return refuse(forbidden('not_operator', 'This account is not a physical bingo operator'));
      decision = authorize(role, action, opts.roundState === undefined ? {} : { roundState: opts.roundState });
    }
    if (!decision.allowed) {
      if (decision.reason === 'round_state_unknown') return refuse(errorResponse(new Error('round state missing'), deps.logger));
      return refuse(forbidden(decision.reason, DENIAL_MESSAGES[decision.reason]));
    }
    return { ok: true, identity: guarded.identity, role, pinRequired: decision.pin && opts.read !== true };
  } catch (err) {
    return refuse(errorResponse(err, deps.logger));
  }
}

// Step 5. null = go on; a Response = refused. A missing PIN is refused without counting as an attempt.
export async function confirmPin(deps: AccessDeps, access: Extract<AccessResult, { ok: true }>, pin: unknown): Promise<Response | null> {
  if (!access.pinRequired) return null;
  if (pin === undefined || pin === null || pin === '') return forbidden('pin_required', 'Enter your PIN to do this');
  try {
    await deps.pins.verify({ actorId: access.identity.userId, pin });
    return null;
  } catch (err) {
    return errorResponse(err, deps.logger);
  }
}
