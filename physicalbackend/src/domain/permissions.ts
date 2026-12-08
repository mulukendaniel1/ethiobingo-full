// Operator permissions. Pure functions. Two roles only: an allowlisted operator, and a main admin. There is no role system in the
// online admin accounts (docs/physical-bingo/AUTH_AND_SECURITY.md), so the physical side derives the role from two facts.
//   main admin  true when the online system says so (the identity from the guard)
//   operator    the admin id is on the physical operator allowlist, which is checked on every request and never cached
// Every refusal is HTTP 403, never 401: a 401 makes the adminportal log the operator out of the whole portal.
import type { RoundState } from './roundStateMachine.ts';

export const ROLES = ['operator', 'main_admin'] as const;
export type Role = (typeof ROLES)[number];

export const ACTIONS = [
  'dashboard.view',
  'cartela.view',
  'cartela.register',
  'cartela.sell',
  'session.view',
  'session.create',
  'round.create',
  'round.start',
  'round.pause',
  'round.resume',
  'round.cancel',
  'draw.manual',
  'draw.auto',
  'draw.history.view',
  'audit.view',
  'operator.manage',
  'settings.change',
  'card.deck.manage',
  'round.patterns.set',
  'subscription.manage',
  'subscription.pay',
  'subscription.gate.change',
  'claim.check',
  'win.declare',
  'payment.record',
  'round.close',
] as const;
export type Action = (typeof ACTIONS)[number];

export function parseAction(value: unknown): Action | null {
  return typeof value === 'string' && (ACTIONS as readonly string[]).includes(value) ? (value as Action) : null;
}

export function resolveRole(input: { readonly isMainAdmin: boolean; readonly onAllowlist: boolean }): Role | null {
  if (input.isMainAdmin) return 'main_admin';
  return input.onAllowlist ? 'operator' : null;
}

const OPERATOR_ACTIONS: ReadonlySet<Action> = new Set<Action>([
  'dashboard.view',
  'cartela.view',
  'cartela.register',
  'cartela.sell',
  'session.view',
  'session.create',
  'round.create',
  'round.start',
  'round.pause',
  'round.resume',
  'draw.manual',
  'draw.auto',
  'draw.history.view',
  // W1 (RULES.md "Claim check"): an operator or the main admin checks a cartela a player calls BINGO on. Informational: it never changes
  // the round, so no fresh check and no PIN, and it is not new business (no subscription gate, owner decision D5).
  'claim.check',
]);

// Only a main admin: reading the audit trail, managing the allowlist, changing settings, creating and activating card decks
// (P5-B1, variant A: dashboard routes with a fresh check and the PIN), selecting the winning patterns of a round (P5-C), and the
// operator subscriptions: plan prices, payment decisions, suspension (the Subscriptions tab; reading it needs no PIN), and (B2) turning
// the subscription gate on or off, an action of its own so no other subscription permission ever implies it.
// W2 (RULES.md "Finding and declaring winners"): confirming or rejecting a detected win (win.declare), fresh check and PIN.
// P5-H (RULES.md "Payouts" and "Refunds"): recording payouts and refunds as paid and reading the Money tab (payment.record), and
// closing a won round (round.close). Main admin only in the first release, fresh check and PIN (reads: no PIN).
const MAIN_ADMIN_ONLY: ReadonlySet<Action> = new Set<Action>(['audit.view', 'operator.manage', 'settings.change', 'card.deck.manage', 'round.patterns.set', 'subscription.manage', 'subscription.gate.change', 'win.declare', 'payment.record', 'round.close']);

// Only an operator: paying for their own subscription (reading it, and submitting a payment request). A main admin has no
// subscription and is refused. The fresh online check every time (a payment is a money claim), and no PIN: the main admin's
// approval, with its PIN, is what makes a payment count.
const OPERATOR_ONLY: ReadonlySet<Action> = new Set<Action>(['subscription.pay']);

export interface AuthzContext {
  readonly roundState?: RoundState;
}

export type DenialReason = 'not_authorized' | 'main_admin_required' | 'round_state_unknown';

export type AuthzDecision =
  | {
      readonly allowed: true;
      // true = skip every cache and ask the online system again (RULES.md: cancellations, settings and main-admin actions)
      readonly fresh: boolean;
      // true = the operator PIN must be checked too
      readonly pin: boolean;
    }
  | { readonly allowed: false; readonly reason: DenialReason; readonly status: 403 };

const deny = (reason: DenialReason): AuthzDecision => ({ allowed: false, reason, status: 403 });

// RULES.md "Cancelled rounds": before the first draw any allowlisted operator may cancel, with a reason and the PIN.
// After draws begin and before a winner, only a main admin may. A round that has a winner or is final cannot be cancelled.
function decideCancel(role: Role, state: RoundState | undefined): AuthzDecision {
  if (state === undefined) return deny('round_state_unknown');
  if (state === 'selling') return { allowed: true, fresh: true, pin: true };
  if (state === 'drawing' || state === 'paused') return role === 'main_admin' ? { allowed: true, fresh: true, pin: true } : deny('main_admin_required');
  return deny('not_authorized'); // won, settled and cancelled rounds cannot be cancelled
}

export function authorize(role: Role | null, action: Action, ctx: AuthzContext = {}): AuthzDecision {
  if (role === null) return deny('not_authorized');
  if (action === 'round.cancel') return decideCancel(role, ctx.roundState);
  if (MAIN_ADMIN_ONLY.has(action)) {
    if (role !== 'main_admin') return deny('main_admin_required');
    return { allowed: true, fresh: true, pin: action !== 'audit.view' };
  }
  if (OPERATOR_ONLY.has(action)) return role === 'operator' ? { allowed: true, fresh: true, pin: false } : deny('not_authorized');
  if (OPERATOR_ACTIONS.has(action)) return { allowed: true, fresh: false, pin: false };
  return deny('not_authorized');
}

// Every action a role may ever take. Used for the permission list the dashboard shows, and for tests.
export function actionsFor(role: Role): readonly Action[] {
  return ACTIONS.filter((a) => (a === 'round.cancel' ? true : authorize(role, a, {}).allowed));
}
