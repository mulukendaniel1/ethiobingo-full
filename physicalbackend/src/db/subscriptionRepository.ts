// PostgreSQL access to the operator subscription tables of migrations/0011_physical_subscriptions.sql. SQL and row mapping only:
// src/domain/subscription.ts holds the rules and src/services/subscriptionService.ts decides. Writes must run on a Tx from
// UnitOfWork.run: 0011 refuses the COMMIT of a change without its audit record from the same transaction and the same actor, an
// approval without the extension it pays for, and an extension without the approvals that pay for it.
//   plans          the three seeded rows only; a change replaces the price and the offer, version + 1
//   payments       read; created by an operator for themselves; decided (approved or rejected by the main admin); expired by
//                  their operator once overdue, when they submit the next one
//   subscriptions  one row per operator who ever paid: extended, suspended or reinstated, version + 1
//   history        the physical_audit records of these tables, newest first (the audit chain is the history: nothing else is kept)
// Times are returned as ISO-8601 UTC strings. Every "now" is the database's now(), the same one the 0011 checks use.
import { parsePlanCode, PAYMENT_PROVIDERS, PAYMENT_STATUSES, type PaymentProvider, type PaymentStatus, type PlanCode } from '../domain/subscription.ts';
import { AUDIT_CHAIN_ID } from './postgresAuditStore.ts';
import type { SqlQueryable } from './pgTypes.ts';

export interface StoredPlan {
  readonly code: PlanCode;
  readonly days: number;
  readonly priceSantim: number | null;
  readonly active: boolean;
  readonly version: number;
  readonly updatedBy: string;
  readonly updatedAt: string;
}

export interface StoredGate {
  readonly enabled: boolean;
  readonly version: number;
  readonly updatedBy: string;
  readonly updatedAt: string;
}

export interface StoredPayment {
  readonly id: string;
  readonly userId: string;
  readonly planCode: PlanCode;
  readonly days: number;
  readonly priceSantim: number;
  readonly provider: PaymentProvider;
  readonly transactionId: string | null;
  readonly receiptId: number | null;
  readonly status: PaymentStatus;
  readonly flagCodes: readonly string[];
  readonly review: 'auto' | 'manual' | null;
  readonly decisionReason: string | null;
  readonly createdBy: string;
  readonly createdAt: string;
  readonly expiresAt: string;
  readonly decidedBy: string | null;
  readonly decidedAt: string | null;
  readonly version: number;
  readonly overdue: boolean; // the database's now() is at or past expiresAt
}

export interface StoredSubscription {
  readonly userId: string;
  readonly endsAt: string;
  readonly suspendedAt: string | null;
  readonly suspendedBy: string | null;
  readonly suspendReason: string | null;
  readonly version: number;
  readonly updatedBy: string;
  readonly updatedAt: string;
}

// One line of the Operator subscriptions list: an operator on the allowlist, or anyone with a subscription row.
export interface OperatorSubscriptionRow {
  readonly userId: string;
  readonly onAllowlist: boolean;
  readonly subscription: StoredSubscription | null;
  readonly lastPlanCode: PlanCode | null; // the plan of the latest approved payment
  readonly lastPaidAt: string | null; // when that payment was approved
}

export interface StoredAuditRecord {
  readonly seq: number;
  readonly at: string;
  readonly actorId: string;
  readonly action: string;
  readonly payload: unknown;
}

export class SubscriptionRowError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'SubscriptionRowError';
  }
}

const iso = (v: unknown, what: string): string => {
  const d = v instanceof Date ? v : new Date(String(v));
  if (Number.isNaN(d.getTime())) throw new SubscriptionRowError(`stored ${what} is not a time`);
  return d.toISOString();
};
const isoOrNull = (v: unknown, what: string): string | null => (v === null || v === undefined ? null : iso(v, what));
const int = (v: unknown, what: string): number => {
  const n = Number(v);
  if (!Number.isSafeInteger(n)) throw new SubscriptionRowError(`stored ${what} is not an integer`);
  return n;
};
const intOrNull = (v: unknown, what: string): number | null => (v === null || v === undefined ? null : int(v, what));
const textOrNull = (v: unknown): string | null => (v === null || v === undefined ? null : String(v));
const planOf = (v: unknown): PlanCode => {
  const code = parsePlanCode(v);
  if (code === null) throw new SubscriptionRowError('a stored plan code is unknown');
  return code;
};

const PLAN_COLUMNS = 'code, days, price_santim, active, version, updated_by, updated_at';
const PAYMENT_COLUMNS = `id, user_id, plan_code, days, price_santim, provider, transaction_id, receipt_id, status, flag_codes, review, decision_reason,
  created_by, created_at, expires_at, decided_by, decided_at, version, (now() >= expires_at) AS overdue`;
const SUBSCRIPTION_COLUMNS = 'user_id, ends_at, suspended_at, suspended_by, suspend_reason, version, updated_by, updated_at';

export function rowToPlan(row: Record<string, unknown>): StoredPlan {
  return {
    code: planOf(row['code']),
    days: int(row['days'], 'plan days'),
    priceSantim: intOrNull(row['price_santim'], 'plan price'),
    active: row['active'] === true,
    version: int(row['version'], 'plan version'),
    updatedBy: String(row['updated_by']),
    updatedAt: iso(row['updated_at'], 'plan time'),
  };
}

export function rowToGate(row: Record<string, unknown>): StoredGate {
  return { enabled: row['gate_enabled'] === true, version: int(row['version'], 'gate version'), updatedBy: String(row['updated_by']), updatedAt: iso(row['updated_at'], 'gate time') };
}

export function rowToPayment(row: Record<string, unknown>): StoredPayment {
  const status = row['status'];
  const provider = row['provider'];
  if (!(PAYMENT_STATUSES as readonly unknown[]).includes(status)) throw new SubscriptionRowError('a stored payment status is unknown');
  if (!(PAYMENT_PROVIDERS as readonly unknown[]).includes(provider)) throw new SubscriptionRowError('a stored payment provider is unknown');
  const review = row['review'];
  const flags = row['flag_codes'];
  return {
    id: String(row['id']),
    userId: String(row['user_id']),
    planCode: planOf(row['plan_code']),
    days: int(row['days'], 'payment days'),
    priceSantim: int(row['price_santim'], 'payment price'),
    provider: provider as PaymentProvider,
    transactionId: textOrNull(row['transaction_id']),
    receiptId: intOrNull(row['receipt_id'], 'receipt id'),
    status: status as PaymentStatus,
    flagCodes: Array.isArray(flags) ? flags.map(String) : [],
    review: review === 'auto' || review === 'manual' ? review : null,
    decisionReason: textOrNull(row['decision_reason']),
    createdBy: String(row['created_by']),
    createdAt: iso(row['created_at'], 'payment time'),
    expiresAt: iso(row['expires_at'], 'payment expiry'),
    decidedBy: textOrNull(row['decided_by']),
    decidedAt: isoOrNull(row['decided_at'], 'decision time'),
    version: int(row['version'], 'payment version'),
    overdue: row['overdue'] === true,
  };
}

export function rowToSubscription(row: Record<string, unknown>): StoredSubscription {
  return {
    userId: String(row['user_id']),
    endsAt: iso(row['ends_at'], 'subscription end'),
    suspendedAt: isoOrNull(row['suspended_at'], 'suspension time'),
    suspendedBy: textOrNull(row['suspended_by']),
    suspendReason: textOrNull(row['suspend_reason']),
    version: int(row['version'], 'subscription version'),
    updatedBy: String(row['updated_by']),
    updatedAt: iso(row['updated_at'], 'subscription time'),
  };
}

export class PostgresSubscriptionRepository {
  readonly #db: SqlQueryable;

  constructor(db: SqlQueryable) {
    this.#db = db;
  }

  // The database's now(): what "overdue", "active" and "days left" are measured against.
  async now(): Promise<string> {
    return iso((await this.#db.query('SELECT now() AS now')).rows[0]?.['now'], 'database time');
  }

  // ---- plans and the gate

  async plans(): Promise<StoredPlan[]> {
    return (await this.#db.query(`SELECT ${PLAN_COLUMNS} FROM physical_subscription_plans ORDER BY days`)).rows.map(rowToPlan);
  }

  async plan(code: PlanCode, opts: { readonly lock?: boolean } = {}): Promise<StoredPlan | null> {
    const res = await this.#db.query(`SELECT ${PLAN_COLUMNS} FROM physical_subscription_plans WHERE code = $1${opts.lock ? ' FOR UPDATE' : ''}`, [code]);
    const row = res.rows[0];
    return row === undefined ? null : rowToPlan(row);
  }

  // The new price and offer of version `expectedVersion`. null when the version moved on.
  async replacePlan(code: PlanCode, priceSantim: number, active: boolean, actorId: string, expectedVersion: number): Promise<StoredPlan | null> {
    const res = await this.#db.query(
      `UPDATE physical_subscription_plans SET price_santim = $2, active = $3, version = version + 1, updated_by = $4, updated_at = now()
        WHERE code = $1 AND version = $5 RETURNING ${PLAN_COLUMNS}`,
      [code, priceSantim, active, actorId, expectedVersion],
    );
    const row = res.rows[0];
    return row === undefined ? null : rowToPlan(row);
  }

  // lock: FOR UPDATE (B2, the gate change). B1's new-business check reads the same row FOR SHARE, so a change waits for the round
  // creations and sales in flight and every later one sees it.
  async gate(opts: { readonly lock?: boolean } = {}): Promise<StoredGate> {
    const row = (await this.#db.query(`SELECT gate_enabled, version, updated_by, updated_at FROM physical_subscription_config${opts.lock ? ' FOR UPDATE' : ''}`)).rows[0];
    if (row === undefined) throw new SubscriptionRowError('the subscription gate row is missing');
    return rowToGate(row);
  }

  // B2: turns the gate on or off, version + 1. null when the version moved meanwhile. 0011 refuses the COMMIT without a
  // subscription.gate.changed record from the same transaction, by the same actor, naming the new value.
  async setGate(enabled: boolean, actorId: string, expectedVersion: number): Promise<StoredGate | null> {
    const res = await this.#db.query(
      `UPDATE physical_subscription_config SET gate_enabled = $1, version = version + 1, updated_by = $2, updated_at = now()
        WHERE version = $3 RETURNING gate_enabled, version, updated_by, updated_at`,
      [enabled, actorId, expectedVersion],
    );
    const row = res.rows[0];
    return row === undefined ? null : rowToGate(row);
  }

  // ---- payments

  async payments(limit: number): Promise<StoredPayment[]> {
    const res = await this.#db.query(`SELECT ${PAYMENT_COLUMNS} FROM physical_subscription_payments ORDER BY created_at DESC, id DESC LIMIT $1`, [limit]);
    return res.rows.map(rowToPayment);
  }

  async payment(id: string, opts: { readonly lock?: boolean } = {}): Promise<StoredPayment | null> {
    const res = await this.#db.query(`SELECT ${PAYMENT_COLUMNS} FROM physical_subscription_payments WHERE id = $1${opts.lock ? ' FOR UPDATE' : ''}`, [id]);
    const row = res.rows[0];
    return row === undefined ? null : rowToPayment(row);
  }

  // A main admin's decision on an open payment of version `expectedVersion`, dated now() (0011 requires it). null when the payment
  // moved on or is no longer open.
  async decide(id: string, status: 'approved' | 'rejected', reason: string, actorId: string, expectedVersion: number): Promise<StoredPayment | null> {
    const res = await this.#db.query(
      `UPDATE physical_subscription_payments
          SET status = $2, review = 'manual', decision_reason = $3, decided_by = $4, decided_at = now(),
              version = version + 1, updated_by = $4, updated_at = now()
        WHERE id = $1 AND version = $5 AND status IN ('pending', 'flagged')
        RETURNING ${PAYMENT_COLUMNS}`,
      [id, status, reason, actorId, expectedVersion],
    );
    const row = res.rows[0];
    return row === undefined ? null : rowToPayment(row);
  }

  // An operator's own payment request: pending, version 1, written by the operator for themselves, with the plan's days and price
  // as they are now and the window from now() (expiresAt = now() + windowMs, paymentExpiresAt in src/domain/subscription.ts).
  // 0011 refuses an inactive plan, another price or days, a second open payment and a transaction id already in use.
  async createPayment(p: {
    readonly id: string;
    readonly userId: string;
    readonly planCode: PlanCode;
    readonly days: number;
    readonly priceSantim: number;
    readonly provider: PaymentProvider;
    readonly transactionId: string | null;
    readonly windowMs: number;
  }): Promise<StoredPayment> {
    const res = await this.#db.query(
      `INSERT INTO physical_subscription_payments (id, user_id, plan_code, days, price_santim, provider, transaction_id, status, created_by, expires_at,
              version, updated_by)
       VALUES ($1, $2, $3, $4, $5, $6, $7, 'pending', $2, now() + make_interval(secs => $8::double precision / 1000), 1, $2)
       RETURNING ${PAYMENT_COLUMNS}`,
      [p.id, p.userId, p.planCode, p.days, p.priceSantim, p.provider, p.transactionId, p.windowMs],
    );
    const row = res.rows[0];
    if (row === undefined) throw new SubscriptionRowError('the new payment was not returned');
    return rowToPayment(row);
  }

  // One operator's payments, newest first.
  async paymentsOf(userId: string, limit: number): Promise<StoredPayment[]> {
    const res = await this.#db.query(
      `SELECT ${PAYMENT_COLUMNS} FROM physical_subscription_payments WHERE user_id = $1 ORDER BY created_at DESC, id DESC LIMIT $2`,
      [userId, limit],
    );
    return res.rows.map(rowToPayment);
  }

  // The operator's open payment (pending or flagged; 0011 allows at most one), locked, or null.
  async openPaymentOf(userId: string): Promise<StoredPayment | null> {
    const res = await this.#db.query(
      `SELECT ${PAYMENT_COLUMNS} FROM physical_subscription_payments WHERE user_id = $1 AND status IN ('pending', 'flagged') FOR UPDATE`,
      [userId],
    );
    const row = res.rows[0];
    return row === undefined ? null : rowToPayment(row);
  }

  // Whether a transaction id already backs an open or approved payment (0011 allows only one).
  async transactionInUse(provider: PaymentProvider, transactionId: string): Promise<boolean> {
    const res = await this.#db.query(
      `SELECT 1 FROM physical_subscription_payments
        WHERE provider = $1 AND transaction_id = $2 AND status IN ('pending', 'flagged', 'approved') LIMIT 1`,
      [provider, transactionId],
    );
    return res.rows.length > 0;
  }

  // A pending payment of version `expectedVersion` whose window has passed (the database's now() >= expires_at), marked expired by
  // `actorId` and dated now() (0011 requires both). null when it moved on, is not pending, or is not overdue yet.
  async expire(id: string, actorId: string, expectedVersion: number): Promise<StoredPayment | null> {
    const res = await this.#db.query(
      `UPDATE physical_subscription_payments
          SET status = 'expired', decided_by = $2, decided_at = now(), version = version + 1, updated_by = $2, updated_at = now()
        WHERE id = $1 AND version = $3 AND status = 'pending' AND now() >= expires_at
        RETURNING ${PAYMENT_COLUMNS}`,
      [id, actorId, expectedVersion],
    );
    const row = res.rows[0];
    return row === undefined ? null : rowToPayment(row);
  }

  // ---- subscriptions

  async subscription(userId: string, opts: { readonly lock?: boolean } = {}): Promise<StoredSubscription | null> {
    const res = await this.#db.query(`SELECT ${SUBSCRIPTION_COLUMNS} FROM physical_operator_subscriptions WHERE user_id = $1${opts.lock ? ' FOR UPDATE' : ''}`, [userId]);
    const row = res.rows[0];
    return row === undefined ? null : rowToSubscription(row);
  }

  // The first paid time: `days` from now(). null when a concurrent first write won.
  async start(userId: string, days: number, actorId: string): Promise<StoredSubscription | null> {
    const res = await this.#db.query(
      `INSERT INTO physical_operator_subscriptions (user_id, ends_at, version, updated_by) VALUES ($1, now() + make_interval(days => $2), 1, $3)
       ON CONFLICT (user_id) DO NOTHING RETURNING ${SUBSCRIPTION_COLUMNS}`,
      [userId, days, actorId],
    );
    const row = res.rows[0];
    return row === undefined ? null : rowToSubscription(row);
  }

  // `days` more, from the later of now() and the old end (renewedEnd in src/domain/subscription.ts). null when the version moved on.
  async extend(userId: string, days: number, actorId: string, expectedVersion: number): Promise<StoredSubscription | null> {
    const res = await this.#db.query(
      `UPDATE physical_operator_subscriptions SET ends_at = greatest(ends_at, now()) + make_interval(days => $2), version = version + 1,
              updated_by = $3, updated_at = now()
        WHERE user_id = $1 AND version = $4 RETURNING ${SUBSCRIPTION_COLUMNS}`,
      [userId, days, actorId, expectedVersion],
    );
    const row = res.rows[0];
    return row === undefined ? null : rowToSubscription(row);
  }

  // Suspends an unsuspended subscription of version `expectedVersion`; the end date stays where it is (D6). null otherwise.
  async suspend(userId: string, reason: string, actorId: string, expectedVersion: number): Promise<StoredSubscription | null> {
    const res = await this.#db.query(
      `UPDATE physical_operator_subscriptions SET suspended_at = now(), suspended_by = $2, suspend_reason = $3, version = version + 1,
              updated_by = $2, updated_at = now()
        WHERE user_id = $1 AND version = $4 AND suspended_at IS NULL RETURNING ${SUBSCRIPTION_COLUMNS}`,
      [userId, actorId, reason, expectedVersion],
    );
    const row = res.rows[0];
    return row === undefined ? null : rowToSubscription(row);
  }

  // Ends the suspension of a suspended subscription of version `expectedVersion`; the end date stays where it is. null otherwise.
  async reinstate(userId: string, actorId: string, expectedVersion: number): Promise<StoredSubscription | null> {
    const res = await this.#db.query(
      `UPDATE physical_operator_subscriptions SET suspended_at = NULL, suspended_by = NULL, suspend_reason = NULL, version = version + 1,
              updated_by = $2, updated_at = now()
        WHERE user_id = $1 AND version = $3 AND suspended_at IS NOT NULL RETURNING ${SUBSCRIPTION_COLUMNS}`,
      [userId, actorId, expectedVersion],
    );
    const row = res.rows[0];
    return row === undefined ? null : rowToSubscription(row);
  }

  // Every operator on the allowlist and everyone with a subscription row (a removed operator keeps theirs), by user id, each with
  // the plan and time of their latest approved payment.
  async operatorRows(): Promise<OperatorSubscriptionRow[]> {
    const res = await this.#db.query(
      `WITH ids AS (SELECT user_id FROM physical_operators WHERE removed_at IS NULL UNION SELECT user_id FROM physical_operator_subscriptions)
       SELECT i.user_id, EXISTS (SELECT 1 FROM physical_operators o WHERE o.user_id = i.user_id AND o.removed_at IS NULL) AS on_allowlist,
              s.ends_at, s.suspended_at, s.suspended_by, s.suspend_reason, s.version, s.updated_by, s.updated_at,
              lp.plan_code AS last_plan_code, lp.decided_at AS last_paid_at
         FROM ids i
         LEFT JOIN physical_operator_subscriptions s ON s.user_id = i.user_id
         LEFT JOIN LATERAL (SELECT p.plan_code, p.decided_at FROM physical_subscription_payments p
                             WHERE p.user_id = i.user_id AND p.status = 'approved' ORDER BY p.decided_at DESC, p.id DESC LIMIT 1) lp ON true
        ORDER BY i.user_id`,
    );
    return res.rows.map((row) => ({
      userId: String(row['user_id']),
      onAllowlist: row['on_allowlist'] === true,
      subscription: row['ends_at'] === null || row['ends_at'] === undefined ? null : rowToSubscription(row),
      lastPlanCode: row['last_plan_code'] === null || row['last_plan_code'] === undefined ? null : planOf(row['last_plan_code']),
      lastPaidAt: isoOrNull(row['last_paid_at'], 'payment decision time'),
    }));
  }

  // ---- history

  async auditRecords(actions: readonly string[], limit: number): Promise<StoredAuditRecord[]> {
    const res = await this.#db.query(
      `SELECT seq, at, actor_id, action, payload FROM physical_audit WHERE chain_id = $1 AND action = ANY($2::text[]) ORDER BY seq DESC LIMIT $3`,
      [AUDIT_CHAIN_ID, [...actions], limit],
    );
    return res.rows.map((row) => {
      let payload: unknown = null;
      try {
        payload = JSON.parse(String(row['payload']));
      } catch {
        throw new SubscriptionRowError('a stored audit payload is not JSON');
      }
      return { seq: int(row['seq'], 'audit seq'), at: String(row['at']), actorId: String(row['actor_id']), action: String(row['action']), payload };
    });
  }
}
