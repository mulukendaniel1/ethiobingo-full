// B1: the facts the new-business check decides on (src/domain/subscription.ts newBusinessDecision), read INSIDE the transaction of a
// round creation or a sale. SELECT only, so it also runs on RoundService's read-only view of the transaction.
//   allowlist      physical_operators, the active entry of the caller                       FOR SHARE
//   gate           physical_subscription_config, its single row                             FOR SHARE
//   subscription   physical_operator_subscriptions, the caller's row (none: never paid)      FOR SHARE
//   now            clock_timestamp(), read AFTER the locks, so time spent waiting for one is not counted as before the expiry
// The share locks conflict with the UPDATE of a removal, a suspension, a reinstatement, an approval that extends, and a gate change, so
// each of those commits either before this read (and is seen) or after this transaction (and cannot change what it decided). A row
// that does not exist yet (a first approval, a new allowlist entry) cannot be locked; it is then read as missing, which refuses.
// None of those writers locks a round, a deck or the audit chain before its row, so these locks add no lock-order cycle.
import type { SubscriptionState } from '../domain/subscription.ts';
import type { SqlQueryable } from './pgTypes.ts';

export interface EntitlementFacts {
  readonly onAllowlist: boolean;
  readonly gateEnabled: boolean;
  readonly subscription: SubscriptionState | null;
  readonly now: Date;
}

export type EntitlementReader = (db: SqlQueryable, userId: string) => Promise<EntitlementFacts>;

export class EntitlementRowError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'EntitlementRowError';
  }
}

const toDate = (v: unknown, what: string): Date => {
  const d = v instanceof Date ? v : new Date(String(v));
  if (Number.isNaN(d.getTime())) throw new EntitlementRowError(`stored ${what} is not a time`);
  return d;
};

export const postgresEntitlement: EntitlementReader = async (db, userId) => {
  const operator = await db.query(`SELECT 1 FROM physical_operators WHERE user_id = $1 AND removed_at IS NULL FOR SHARE`, [userId]);
  const gate = await db.query(`SELECT gate_enabled FROM physical_subscription_config FOR SHARE`);
  const gateRow = gate.rows[0];
  if (gate.rows.length !== 1 || gateRow === undefined || typeof gateRow['gate_enabled'] !== 'boolean') {
    throw new EntitlementRowError('the subscription gate row is missing or damaged');
  }
  const sub = await db.query(`SELECT ends_at, suspended_at FROM physical_operator_subscriptions WHERE user_id = $1 FOR SHARE`, [userId]);
  const subRow = sub.rows[0];
  const now = toDate((await db.query(`SELECT clock_timestamp() AS now`)).rows[0]?.['now'], 'database time');
  return {
    onAllowlist: operator.rows.length === 1,
    gateEnabled: gateRow['gate_enabled'] === true,
    subscription: subRow === undefined ? null : { endsAt: toDate(subRow['ends_at'], 'subscription end'), suspended: subRow['suspended_at'] !== null && subRow['suspended_at'] !== undefined },
    now,
  };
};
