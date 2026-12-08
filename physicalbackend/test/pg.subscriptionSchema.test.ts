// Operator subscriptions P1: migration 0011 against a real PostgreSQL test database (physical*_test on port 5434 only).
//   - the seed: three plans without a price, inactive; the gate off; the codes, days, flags and statuses equal src/domain/subscription.ts;
//   - every write needs its audit record from the same transaction and the same actor;
//   - a payment copies an offered plan's days and price; a final payment never changes; expiry only after the window;
//   - one transaction id (and one receipt) backs at most one open or approved payment; one open payment per operator;
//   - an approval and its extension are one transaction, and the extension equals the paid days from the later of now() and the
//     old end; no extension without a payment; an automatic approval needs a receipt of exactly the price inside the window;
//   - suspension never moves the end date (D6); receipts are append-only.
import { describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { AuditLog } from '../src/lib/audit.ts';
import { LockingAuditStore } from '../src/db/auditLock.ts';
import { UnitOfWork, type Tx } from '../src/db/unitOfWork.ts';
import type { SqlPool } from '../src/db/pgTypes.ts';
import { FLAG_CODES, PAYMENT_STATUSES, PLAN_CODES, PLAN_DAYS, PLAN_PRICE_MAX_SANTIM, PLAN_PRICE_MIN_SANTIM } from '../src/domain/subscription.ts';
import { TestDb, pgConfigured, pgTest, type FreshSchema } from './helpers/pgTestDb.ts';

const SECRET = 'test-audit-secret-0123456789abcdef-0011';
const ADMIN = 'localmainadmin0000000001';
const OP = 'op-1001';
const OP2 = 'op-2002';
const MATCHER = 'system:telebirr';
const PRICE = 35_000;

let db: TestDb;
const uow = (pool: SqlPool) => new UnitOfWork({ pool, auditSecret: SECRET });
const one = async (pool: SqlPool, sql: string, values: unknown[] = []) => (await pool.query(sql, values)).rows[0] ?? {};
const count = async (pool: SqlPool, sql: string, values: unknown[] = []) => Number((await one(pool, sql, values))['n']);
const pause = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function refused(p: Promise<unknown>, re: RegExp) {
  await assert.rejects(p, (err: unknown) => {
    assert.match(err instanceof Error ? err.message : String(err), re);
    return true;
  });
}

// ---- the writes the services of phase P2 and P3 will make, each with its audit record

async function setPlan(pool: SqlPool, code: string, price: number | null, active: boolean, actor = ADMIN) {
  await uow(pool).run(async (tx) => {
    await tx.query(`UPDATE physical_subscription_plans SET price_santim = $2, active = $3, version = version + 1, updated_by = $4, updated_at = now()
                     WHERE code = $1`, [code, price, active, actor]);
    await tx.audit.append({ actorId: actor, action: 'subscription.plan.changed', payload: { plan: code } });
  });
}

async function offerAll(pool: SqlPool) {
  for (const c of PLAN_CODES) await setPlan(pool, c, PRICE * PLAN_DAYS[c] / 7 | 0, true);
}

interface NewPayment { id?: string; user?: string; plan?: string; provider?: 'telebirr' | 'cash'; tx?: string | null; window?: string }
async function createPayment(pool: SqlPool, o: NewPayment = {}): Promise<string> {
  const id = o.id ?? `pay-${randomUUID()}`;
  const user = o.user ?? OP;
  await uow(pool).run(async (tx) => {
    await insertPayment(tx, id, user, o);
    await tx.audit.append({ actorId: user, action: 'payment.created', payload: { paymentId: id } });
  });
  return id;
}
async function insertPayment(tx: Tx, id: string, user: string, o: NewPayment) {
  await tx.query(
    `INSERT INTO physical_subscription_payments (id, user_id, plan_code, days, price_santim, provider, transaction_id, status, created_by,
       updated_by, version, expires_at)
     SELECT $1, $2, code, days, price_santim, $3, $4, 'pending', $2, $2, 1, now() + $6::interval FROM physical_subscription_plans WHERE code = $5`,
    [id, user, o.provider ?? 'telebirr', o.tx === undefined ? null : o.tx, o.plan ?? '7d', o.window ?? '24 hours']);
}

async function recordReceipt(pool: SqlPool, txId: string, amount: number, paidAt = 'now()'): Promise<number> {
  return uow(pool).run(async (tx) => {
    const r = await tx.query(
      `INSERT INTO physical_payment_receipts (provider, transaction_id, amount_santim, receiver_name, payer_name, paid_at, sms_sender, raw_sha256, recorded_by)
       VALUES ('telebirr', $1, $2, 'Physical Bingo Venue', 'Abebe K', ${paidAt}, '127', $3, $4) RETURNING id`,
      [txId, amount, createHash('sha256').update(`sms ${txId}`).digest('hex'), MATCHER]);
    await tx.audit.append({ actorId: MATCHER, action: 'payment.receipt.recorded', payload: { transactionId: txId } });
    return Number(r.rows[0]?.['id']);
  });
}

// The approved shape of an approval: the payment, then the subscription extended in SQL from the later of now() and the old end.
interface Approve { review?: 'auto' | 'manual'; actor?: string; reason?: string | null; receiptId?: number; tx?: string; extend?: boolean; audits?: boolean }
async function approve(pool: SqlPool, id: string, o: Approve = {}) {
  const review = o.review ?? 'manual';
  const actor = o.actor ?? (review === 'auto' ? MATCHER : ADMIN);
  await uow(pool).run(async (tx) => {
    const r = await tx.query(
      `UPDATE physical_subscription_payments SET status = 'approved', review = $2, decision_reason = $3, decided_by = $4, decided_at = now(),
         receipt_id = coalesce($5, receipt_id), transaction_id = coalesce($6, transaction_id), updated_by = $4, version = version + 1, updated_at = now()
       WHERE id = $1 RETURNING user_id, days`,
      [id, review, o.reason === undefined ? (review === 'manual' ? 'checked the Telebirr app' : null) : o.reason, actor, o.receiptId ?? null, o.tx ?? null]);
    const user = String(r.rows[0]?.['user_id']);
    // audits: false still writes one unrelated record, so the unit of work commits and the database's own check is what refuses.
    if (o.audits === false) await tx.audit.append({ actorId: actor, action: 'payment.note', payload: { paymentId: id } });
    else await tx.audit.append({ actorId: actor, action: 'payment.approved', payload: { paymentId: id } });
    if (o.extend !== false) {
      await extend(tx, user, Number(r.rows[0]?.['days']), actor);
      if (o.audits !== false) await tx.audit.append({ actorId: actor, action: 'subscription.extended', payload: { userId: user, paymentId: id } });
    }
  });
}
async function extend(tx: Tx, user: string, days: number, actor: string) {
  await tx.query(
    `INSERT INTO physical_operator_subscriptions AS s (user_id, ends_at, version, updated_by) VALUES ($1, now() + make_interval(days => $2), 1, $3)
     ON CONFLICT (user_id) DO UPDATE SET ends_at = greatest(s.ends_at, now()) + make_interval(days => $2), version = s.version + 1,
       updated_by = EXCLUDED.updated_by, updated_at = now()`, [user, days, actor]);
}

async function decide(pool: SqlPool, id: string, status: 'rejected' | 'expired', actor = ADMIN) {
  await uow(pool).run(async (tx) => {
    await tx.query(
      `UPDATE physical_subscription_payments SET status = $2, review = $3, decision_reason = $4, decided_by = $5, decided_at = now(),
         updated_by = $5, version = version + 1, updated_at = now() WHERE id = $1`,
      [id, status, status === 'rejected' ? 'manual' : null, status === 'rejected' ? 'not our account' : null, actor]);
    await tx.audit.append({ actorId: actor, action: `payment.${status}`, payload: { paymentId: id } });
  });
}

const sub = (pool: SqlPool, user = OP) => one(pool, `SELECT ends_at, suspended_at IS NOT NULL AS suspended, version,
  round(extract(epoch FROM ends_at - now()) / 86400)::int AS days_left FROM physical_operator_subscriptions WHERE user_id = $1`, [user]);
const statusOf = async (pool: SqlPool, id: string) => String((await one(pool, 'SELECT status FROM physical_subscription_payments WHERE id = $1', [id]))['status']);

describe('migration 0011: operator subscriptions', () => {
  before(async () => {
    if (pgConfigured) db = await TestDb.open();
  });
  after(async () => {
    await db?.close();
  });
  const fresh = (): Promise<FreshSchema> => db.fresh();

  pgTest('S1: the seed is three unpriced, inactive plans and the gate off; codes, days, flags and statuses equal the domain', async () => {
    const f = await fresh();
    const plans = (await f.pool.query('SELECT code, days, price_santim, active, version, updated_by FROM physical_subscription_plans ORDER BY days')).rows;
    assert.deepEqual(plans.map((p) => [p['code'], p['days'], p['price_santim'], p['active'], p['version'], p['updated_by']]),
      PLAN_CODES.map((c) => [c, PLAN_DAYS[c], null, false, 1, 'system:migration']));
    assert.deepEqual(await one(f.pool, 'SELECT gate_enabled, version FROM physical_subscription_config'), { gate_enabled: false, version: 1 });
    assert.equal(await count(f.pool, `SELECT count(*)::int AS n FROM physical_audit`), 0, 'the seed writes no audit record');
    const def = async (name: string) => String((await one(f.pool, `SELECT pg_get_constraintdef(oid) AS d FROM pg_constraint WHERE conname = $1
      AND connamespace = current_schema()::regnamespace`, [name]))['d']);
    const flags = await def('physical_subscription_payments_flags_ck');
    const listed = (flags.match(/ARRAY\[(.*?)\]/)?.[1] ?? '').match(/'[a-z_]+'/g) ?? [];
    assert.deepEqual(listed, FLAG_CODES.map((c) => `'${c}'`), flags);
    const statuses = await def('physical_subscription_payments_status_ck');
    for (const s of PAYMENT_STATUSES) assert.ok(statuses.includes(`'${s}'`), s);
    // PostgreSQL stores BETWEEN as >= and <=.
    assert.match(await def('physical_subscription_plans_price_ck'),
      new RegExp(`price_santim >= ${PLAN_PRICE_MIN_SANTIM}\\).*price_santim <= ${PLAN_PRICE_MAX_SANTIM}\\)`));
  });

  pgTest('S2: a plan changes only its price and offer, with its audit record; never inserted, deleted, truncated or re-dayed', async () => {
    const f = await fresh();
    await setPlan(f.pool, '7d', PRICE, true);
    assert.deepEqual(await one(f.pool, `SELECT price_santim, active, version FROM physical_subscription_plans WHERE code = '7d'`),
      { price_santim: PRICE, active: true, version: 2 });
    await refused(f.pool.query(`UPDATE physical_subscription_plans SET price_santim = 1000, version = version + 1, updated_by = $1 WHERE code = '15d'`, [ADMIN]),
      /without a subscription\.plan\.changed audit record/);
    await refused(setPlan(f.pool, '15d', null, true), /physical_subscription_plans_active_ck/);
    for (const p of [PLAN_PRICE_MIN_SANTIM - 1, PLAN_PRICE_MAX_SANTIM + 1]) await refused(setPlan(f.pool, '15d', p, false), /physical_subscription_plans_price_ck/);
    await refused(uow(f.pool).run(async (tx) => {
      await tx.query(`UPDATE physical_subscription_plans SET days = 8, version = version + 1, updated_by = $1 WHERE code = '7d'`, [ADMIN]);
      await tx.audit.append({ actorId: ADMIN, action: 'subscription.plan.changed', payload: { plan: '7d' } });
    }), /physical_subscription_plans_code_ck|keeps the plan and its days/);
    await refused(f.pool.query(`UPDATE physical_subscription_plans SET price_santim = 9900 WHERE code = '7d'`), /adds 1 to the version/);
    await refused(f.pool.query(`INSERT INTO physical_subscription_plans (code, days, active, version, updated_by) VALUES ('7d', 7, false, 1, 'x')`), /append-only/);
    await refused(f.pool.query(`DELETE FROM physical_subscription_plans WHERE code = '30d'`), /append-only/);
    await refused(f.pool.query('TRUNCATE physical_subscription_plans CASCADE'), /append-only/);
    // the audit record must be by the same actor and name the same plan
    await refused(uow(f.pool).run(async (tx) => {
      await tx.query(`UPDATE physical_subscription_plans SET price_santim = 7000, version = version + 1, updated_by = $1 WHERE code = '30d'`, [ADMIN]);
      await tx.audit.append({ actorId: ADMIN, action: 'subscription.plan.changed', payload: { plan: '7d' } });
    }), /without a subscription\.plan\.changed audit record/);
  });

  pgTest('S3: the gate changes only with a subscription.gate.changed record naming the new value', async () => {
    const f = await fresh();
    const gate = (enabled: boolean, said: boolean) => uow(f.pool).run(async (tx) => {
      await tx.query('UPDATE physical_subscription_config SET gate_enabled = $1, version = version + 1, updated_by = $2', [enabled, ADMIN]);
      await tx.audit.append({ actorId: ADMIN, action: 'subscription.gate.changed', payload: { enabled: said } });
    });
    await refused(gate(true, false), /without a subscription\.gate\.changed audit record/);
    await gate(true, true);
    assert.deepEqual(await one(f.pool, 'SELECT gate_enabled, version FROM physical_subscription_config'), { gate_enabled: true, version: 2 });
    await refused(f.pool.query(`INSERT INTO physical_subscription_config (id, gate_enabled, version, updated_by) VALUES (true, false, 1, 'x')`), /append-only|duplicate key/);
    await refused(f.pool.query('DELETE FROM physical_subscription_config'), /append-only/);
  });

  pgTest('S4: a payment copies an offered plan exactly, starts pending at version 1, and needs payment.created by its creator', async () => {
    const f = await fresh();
    await refused(createPayment(f.pool), /the plan is not offered/); // nothing offered yet
    await offerAll(f.pool);
    const id = await createPayment(f.pool, { tx: 'CL12AB34CD' });
    assert.deepEqual(await one(f.pool, 'SELECT status, version, days, price_santim, (expires_at - created_at) = interval \'24 hours\' AS day FROM physical_subscription_payments WHERE id = $1', [id]),
      { status: 'pending', version: 1, days: 7, price_santim: PRICE, day: true });
    // a price that is not the plan's, days that are not the plan's, a non-pending start, no audit record
    for (const [sql, re] of [
      [`INSERT INTO physical_subscription_payments (id, user_id, plan_code, days, price_santim, provider, status, created_by, updated_by, version, expires_at)
        VALUES ('p-x', '${OP2}', '7d', 7, 100, 'telebirr', 'pending', '${OP2}', '${OP2}', 1, now() + interval '1 hour')`, /the plan is not offered, or its days or price differ/],
      [`INSERT INTO physical_subscription_payments (id, user_id, plan_code, days, price_santim, provider, status, created_by, updated_by, version, expires_at)
        VALUES ('p-x', '${OP2}', '7d', 15, ${PRICE}, 'telebirr', 'pending', '${OP2}', '${OP2}', 1, now() + interval '1 hour')`, /the plan is not offered, or its days or price differ/],
      [`INSERT INTO physical_subscription_payments (id, user_id, plan_code, days, price_santim, provider, status, created_by, updated_by, version, expires_at)
        VALUES ('p-x', '${OP2}', '7d', 7, ${PRICE}, 'telebirr', 'flagged', '${OP2}', '${OP2}', 1, now() + interval '1 hour')`, /a new payment is pending|flags_ck/],
      [`INSERT INTO physical_subscription_payments (id, user_id, plan_code, days, price_santim, provider, status, created_by, updated_by, version, expires_at)
        VALUES ('p-x', '${OP2}', '7d', 7, ${PRICE}, 'telebirr', 'pending', '${OP2}', '${OP2}', 1, now() + interval '1 hour')`, /without a matching payment\.created audit record/],
    ] as const) await refused(f.pool.query(sql), re);
    // a window longer than 7 days, a lower-case transaction id, cash with a transaction id
    await refused(createPayment(f.pool, { user: OP2, window: '8 days' }), /physical_subscription_payments_window_ck/);
    await refused(createPayment(f.pool, { user: OP2, tx: 'cl12ab34cd' }), /physical_subscription_payments_tx_ck/);
    await refused(createPayment(f.pool, { user: OP2, provider: 'cash', tx: 'CL99AB34CD' }), /physical_subscription_payments_cash_ck/);
    // a later price change leaves the open payment's copy alone
    await setPlan(f.pool, '7d', PRICE + 500, true);
    assert.equal((await one(f.pool, 'SELECT price_santim FROM physical_subscription_payments WHERE id = $1', [id]))['price_santim'], PRICE);
  });

  pgTest('S5: one open payment per operator; a transaction id backs one open or approved payment; a rejection releases it', async () => {
    const f = await fresh();
    await offerAll(f.pool);
    const a = await createPayment(f.pool, { tx: 'CL12AB34CD' });
    await refused(createPayment(f.pool, { plan: '15d' }), /physical_subscription_payments_open_uq/);
    await refused(createPayment(f.pool, { user: OP2, tx: 'CL12AB34CD' }), /physical_subscription_payments_tx_uq/);
    await decide(f.pool, a, 'rejected');
    const b = await createPayment(f.pool, { user: OP2, tx: 'CL12AB34CD' });
    await approve(f.pool, b);
    assert.equal(await statusOf(f.pool, b), 'approved');
    // approved: the id is spent for good, for every operator
    await refused(createPayment(f.pool, { tx: 'CL12AB34CD' }), /physical_subscription_payments_tx_uq/);
    const c = await createPayment(f.pool);
    await refused(approve(f.pool, c, { tx: 'CL12AB34CD' }), /physical_subscription_payments_tx_uq/);
  });

  pgTest('S6: an approval and its extension are one transaction; the extension is exactly the paid days from now() or the old end', async () => {
    const f = await fresh();
    await offerAll(f.pool);
    const a = await createPayment(f.pool, { tx: 'CL12AB34CD' });
    await refused(approve(f.pool, a, { extend: false }), /approved without extending its subscription/);
    assert.equal(await statusOf(f.pool, a), 'pending', 'nothing was kept');
    await approve(f.pool, a);
    const s1 = await sub(f.pool);
    assert.deepEqual([s1['suspended'], s1['version'], s1['days_left']], [false, 1, 7]);
    // an early renewal keeps the days left: 7 + 30
    const b = await createPayment(f.pool, { plan: '30d', tx: 'CL12AB34CE' });
    await approve(f.pool, b);
    assert.equal((await sub(f.pool))['days_left'], 37);
    assert.equal((await sub(f.pool))['version'], 2);
    // no extension without a payment approved in the same transaction, and never a day more than paid
    await refused(uow(f.pool).run(async (tx) => {
      await extend(tx, OP, 7, ADMIN);
      await tx.audit.append({ actorId: ADMIN, action: 'subscription.extended', payload: { userId: OP } });
    }), /an extension must equal the days of the payments approved in the same transaction/);
    const c = await createPayment(f.pool, { tx: 'CL12AB34CF' });
    await refused(uow(f.pool).run(async (tx) => {
      await tx.query(`UPDATE physical_subscription_payments SET status = 'approved', review = 'manual', decision_reason = 'ok', decided_by = $2,
        decided_at = now(), updated_by = $2, version = version + 1 WHERE id = $1`, [c, ADMIN]);
      await tx.audit.append({ actorId: ADMIN, action: 'payment.approved', payload: { paymentId: c } });
      await extend(tx, OP, 8, ADMIN); // the plan is 7 days
      await tx.audit.append({ actorId: ADMIN, action: 'subscription.extended', payload: { userId: OP } });
    }), /an extension must equal the days/);
    // without the audit records
    await refused(approve(f.pool, c, { audits: false }), /without a matching payment\.approved audit record|without a matching subscription\.extended/);
    assert.equal((await sub(f.pool))['days_left'], 37, 'unchanged by every refusal');
  });

  pgTest('S6b (D-1): an approval must extend; approving while suspending, reinstating or correcting the subscription is refused', async () => {
    const f = await fresh();
    await offerAll(f.pool);
    // 30 paid days: the end already lies more than 7 days ahead, so only the D-1 rule can refuse a 7-day approval below.
    await approve(f.pool, await createPayment(f.pool, { plan: '30d', tx: 'CL30AB34CD' }));
    const p = await createPayment(f.pool, { tx: 'CL07AB34CD' });
    const approveOnly = async (tx: Tx, decidedAt = 'now()') => {
      await tx.query(`UPDATE physical_subscription_payments SET status = 'approved', review = 'manual', decision_reason = 'checked', decided_by = $2,
        decided_at = ${decidedAt}, updated_by = $2, version = version + 1, updated_at = now() WHERE id = $1`, [p, ADMIN]);
      await tx.audit.append({ actorId: ADMIN, action: 'payment.approved', payload: { paymentId: p } });
    };
    const change = async (tx: Tx, set: string, action: string, user = OP) => {
      await tx.query(`UPDATE physical_operator_subscriptions SET ${set}, version = version + 1, updated_by = $2, updated_at = now() WHERE user_id = $1`, [user, ADMIN]);
      await tx.audit.append({ actorId: ADMIN, action, payload: { userId: user } });
    };
    const SUSPEND = `suspended_at = now(), suspended_by = '${ADMIN}', suspend_reason = 'review'`;
    const REINSTATE = 'suspended_at = NULL, suspended_by = NULL, suspend_reason = NULL';
    const onlyExtends = /an approval only extends/;
    const before = await sub(f.pool);

    // 1. approve plus suspend
    await refused(uow(f.pool).run(async (tx) => { await approveOnly(tx); await change(tx, SUSPEND, 'subscription.suspended'); }), onlyExtends);
    // the other order: suspend first, then approve
    await refused(uow(f.pool).run(async (tx) => { await change(tx, SUSPEND, 'subscription.suspended'); await approveOnly(tx); }), onlyExtends);
    // 2. approve plus reinstate (the operator is suspended beforehand, in its own transaction, which is allowed)
    await uow(f.pool).run(async (tx) => change(tx, SUSPEND, 'subscription.suspended'));
    await refused(uow(f.pool).run(async (tx) => { await approveOnly(tx); await change(tx, REINSTATE, 'subscription.reinstated'); }), onlyExtends);
    await uow(f.pool).run(async (tx) => change(tx, REINSTATE, 'subscription.reinstated'));
    // 3. approve plus correction (an earlier end)
    await refused(uow(f.pool).run(async (tx) => { await approveOnly(tx); await change(tx, `ends_at = ends_at - interval '1 day'`, 'subscription.corrected'); }), onlyExtends);
    // 4. a genuine extension, then a suspension in the same transaction: the extension does not excuse the suspension
    await refused(uow(f.pool).run(async (tx) => {
      await approveOnly(tx);
      await extend(tx, OP, 7, ADMIN);
      await tx.audit.append({ actorId: ADMIN, action: 'subscription.extended', payload: { userId: OP } });
      await change(tx, SUSPEND, 'subscription.suspended');
    }), onlyExtends);
    // 5. another operator's subscription extended instead of the payer's
    await approve(f.pool, await createPayment(f.pool, { user: OP2, tx: 'CL22AB34CD' }));
    await refused(uow(f.pool).run(async (tx) => {
      await approveOnly(tx);
      await extend(tx, OP2, 7, ADMIN);
      await tx.audit.append({ actorId: ADMIN, action: 'subscription.extended', payload: { userId: OP2 } });
    }), /approved without extending its subscription by its days|an extension must equal the days/);
    // 6. the approval inside a savepoint, the suspension outside it: still detected (decided_at is the transaction's now())
    // UnitOfWork refuses SAVEPOINT, so the app cannot do this; a raw connection can, and the database must still refuse. The audit
    // records are written outside the savepoint, so the audit checks pass and only the D-1 rule can refuse.
    const client = await f.pool.connect();
    try {
      const log = new AuditLog(new LockingAuditStore(client), SECRET);
      await client.query('BEGIN ISOLATION LEVEL READ COMMITTED');
      await client.query('SAVEPOINT approval');
      await client.query(`UPDATE physical_subscription_payments SET status = 'approved', review = 'manual', decision_reason = 'checked', decided_by = $2,
        decided_at = now(), updated_by = $2, version = version + 1, updated_at = now() WHERE id = $1`, [p, ADMIN]);
      await client.query('RELEASE SAVEPOINT approval');
      await log.append({ actorId: ADMIN, action: 'payment.approved', payload: { paymentId: p } });
      await client.query(`UPDATE physical_operator_subscriptions SET ${SUSPEND}, version = version + 1, updated_by = $2 WHERE user_id = $1`, [OP, ADMIN]);
      await log.append({ actorId: ADMIN, action: 'subscription.suspended', payload: { userId: OP } });
      await refused(client.query('COMMIT'), onlyExtends);
    } finally {
      client.release(true);
    }
    // 7. a decision dated anything but its transaction's now() is refused
    await refused(uow(f.pool).run(async (tx) => {
      await approveOnly(tx, `now() + interval '1 second'`);
      await extend(tx, OP, 7, ADMIN);
      await tx.audit.append({ actorId: ADMIN, action: 'subscription.extended', payload: { userId: OP } });
    }), /a decision is dated now\(\) of its transaction/);

    // nothing of the refused transactions remains; the genuine approval still works afterwards
    assert.equal(await statusOf(f.pool, p), 'pending');
    const after = await sub(f.pool);
    assert.deepEqual([after['ends_at'], after['suspended']], [before['ends_at'], false]);
    await approve(f.pool, p);
    assert.equal((await sub(f.pool))['days_left'], 37);
  });

  pgTest('S7: a manual approval or rejection states its reason; an automatic one needs a clean receipt of exactly the price, in the window', async () => {
    const f = await fresh();
    await offerAll(f.pool);
    const a = await createPayment(f.pool, { tx: 'CL12AB34CD' });
    await refused(approve(f.pool, a, { reason: null }), /physical_subscription_payments_reason_ck/);
    await refused(approve(f.pool, a, { review: 'auto' }), /physical_subscription_payments_auto_ck/); // no receipt
    const wrong = await recordReceipt(f.pool, 'CL12AB34CD', PRICE - 1);
    await refused(approve(f.pool, a, { review: 'auto', receiptId: wrong }), /a receipt of exactly the price, paid inside the window/);
    const other = await recordReceipt(f.pool, 'CL12AB34ZZ', PRICE);
    await refused(approve(f.pool, a, { review: 'auto', receiptId: other }), /the linked receipt is for another transaction/);
    const old = await recordReceipt(f.pool, 'CL12AB34YY', PRICE, `now() - interval '11 minutes'`);
    const b = await createPayment(f.pool, { user: OP2, tx: 'CL12AB34YY' });
    await refused(approve(f.pool, b, { review: 'auto', receiptId: old }), /paid inside the window/);
    // the manual path may still approve what the matcher could not, with a reason
    await approve(f.pool, a, { receiptId: wrong, reason: 'paid 349.99 ETB, accepted' });
    assert.equal(await statusOf(f.pool, a), 'approved');
    // a clean receipt: automatic approval by the matcher
    const c = await createPayment(f.pool, { tx: 'CL55AB34CD' });
    const good = await recordReceipt(f.pool, 'CL55AB34CD', PRICE);
    await approve(f.pool, c, { review: 'auto', receiptId: good });
    assert.deepEqual(await one(f.pool, 'SELECT status, review, decided_by FROM physical_subscription_payments WHERE id = $1', [c]),
      { status: 'approved', review: 'auto', decided_by: MATCHER });
    // one receipt backs one payment
    const d = await createPayment(f.pool, { user: 'op-3003', plan: '15d', tx: 'CL77AB34CD' }); // OP2 still has b open
    await refused(approve(f.pool, d, { review: 'auto', receiptId: good }), /physical_subscription_payments_receipt_uq|another transaction/);
  });

  pgTest('S8: a final payment never changes; expiry only once the window has passed', async () => {
    const f = await fresh();
    await offerAll(f.pool);
    const a = await createPayment(f.pool, { tx: 'CL12AB34CD' });
    await approve(f.pool, a);
    await refused(decide(f.pool, a, 'rejected'), /is final \(approved\)/);
    await refused(f.pool.query(`UPDATE physical_subscription_payments SET decision_reason = 'edited', version = version + 1 WHERE id = $1`, [a]), /is final/);
    await refused(f.pool.query('DELETE FROM physical_subscription_payments WHERE id = $1', [a]), /append-only/);
    const b = await createPayment(f.pool, { user: OP2, window: '400 milliseconds' });
    await refused(decide(f.pool, b, 'expired', 'system:expiry'), /expires only after/);
    await pause(600);
    await decide(f.pool, b, 'expired', 'system:expiry');
    assert.equal(await statusOf(f.pool, b), 'expired');
    // the plan, price and window of an open payment are fixed
    const c = await createPayment(f.pool, { user: OP2 });
    for (const set of [`price_santim = 100`, `days = 30`, `plan_code = '30d'`, `expires_at = expires_at + interval '1 day'`, `user_id = 'op-9'`]) {
      await refused(f.pool.query(`UPDATE physical_subscription_payments SET ${set}, version = version + 1 WHERE id = $1`, [c]), /keeps the payment|plan is not offered/);
    }
  });

  pgTest('S9: suspension never moves the end date (D6); suspend and reinstate need their records; an earlier end is a correction', async () => {
    const f = await fresh();
    await offerAll(f.pool);
    await approve(f.pool, await createPayment(f.pool, { tx: 'CL12AB34CD' }));
    const before = (await sub(f.pool))['ends_at'];
    const suspend = (alsoMove: boolean, action = 'subscription.suspended') => uow(f.pool).run(async (tx) => {
      await tx.query(`UPDATE physical_operator_subscriptions SET suspended_at = now(), suspended_by = $2, suspend_reason = 'unpaid cash',
        ends_at = ends_at + ${alsoMove ? `interval '1 day'` : `interval '0'`}, version = version + 1, updated_by = $2 WHERE user_id = $1`, [OP, ADMIN]);
      await tx.audit.append({ actorId: ADMIN, action, payload: { userId: OP } });
    });
    await refused(suspend(true), /never moves the end date/);
    await refused(suspend(false, 'subscription.extended'), /without a matching subscription\.suspended audit record/);
    await suspend(false);
    assert.deepEqual([(await sub(f.pool))['suspended'], (await sub(f.pool))['ends_at']], [true, before]);
    await refused(f.pool.query(`UPDATE physical_operator_subscriptions SET suspend_reason = 'other', version = version + 1, updated_by = $2 WHERE user_id = $1`, [OP, ADMIN]),
      /only started or ended/);
    await uow(f.pool).run(async (tx) => {
      await tx.query(`UPDATE physical_operator_subscriptions SET suspended_at = NULL, suspended_by = NULL, suspend_reason = NULL, version = version + 1,
        updated_by = $2 WHERE user_id = $1`, [OP, ADMIN]);
      await tx.audit.append({ actorId: ADMIN, action: 'subscription.reinstated', payload: { userId: OP } });
    });
    assert.deepEqual([(await sub(f.pool))['suspended'], (await sub(f.pool))['ends_at']], [false, before]);
    const correct = (action: string) => uow(f.pool).run(async (tx) => {
      await tx.query(`UPDATE physical_operator_subscriptions SET ends_at = ends_at - interval '2 days', version = version + 1, updated_by = $2 WHERE user_id = $1`, [OP, ADMIN]);
      await tx.audit.append({ actorId: ADMIN, action, payload: { userId: OP } });
    });
    await refused(correct('subscription.extended'), /without a matching subscription\.corrected audit record/);
    await correct('subscription.corrected');
    assert.equal((await sub(f.pool))['days_left'], 5);
    await refused(f.pool.query('DELETE FROM physical_operator_subscriptions'), /append-only/);
    await refused(f.pool.query('TRUNCATE physical_operator_subscriptions'), /append-only/);
  });

  pgTest('S10: receipts are append-only, one per transaction id, each with its audit record; no raw SMS column exists (D5)', async () => {
    const f = await fresh();
    const id = await recordReceipt(f.pool, 'CL12AB34CD', PRICE);
    await refused(recordReceipt(f.pool, 'CL12AB34CD', PRICE), /physical_payment_receipts_tx_uq/);
    await refused(f.pool.query(`INSERT INTO physical_payment_receipts (provider, transaction_id, amount_santim, receiver_name, paid_at, sms_sender, raw_sha256, recorded_by)
      VALUES ('telebirr', 'CL12AB34CE', 100, 'x', now(), '127', $1, $2)`, ['a'.repeat(64), MATCHER]), /without a payment\.receipt\.recorded audit record/);
    for (const [col, val] of [['raw_sha256', 'not-a-hash'], ['transaction_id', 'cl-lower'], ['provider', 'cbebirr'], ['receiver_name', 'a\nb'], ['amount_santim', 0]] as const) {
      await refused(uow(f.pool).run(async (tx) => {
        const v: Record<string, unknown> = { provider: 'telebirr', transaction_id: 'CL99AB34CD', amount_santim: 100, receiver_name: 'x', raw_sha256: 'b'.repeat(64), [col]: val };
        await tx.query(`INSERT INTO physical_payment_receipts (provider, transaction_id, amount_santim, receiver_name, paid_at, sms_sender, raw_sha256, recorded_by)
          VALUES ($1, $2, $3, $4, now(), '127', $5, $6)`, [v['provider'], v['transaction_id'], v['amount_santim'], v['receiver_name'], v['raw_sha256'], MATCHER]);
        await tx.audit.append({ actorId: MATCHER, action: 'payment.receipt.recorded', payload: { transactionId: 'CL99AB34CD' } });
      }), /physical_payment_receipts_[a-z]+_ck/);
    }
    await refused(f.pool.query('UPDATE physical_payment_receipts SET amount_santim = 1 WHERE id = $1', [id]), /append-only/);
    await refused(f.pool.query('DELETE FROM physical_payment_receipts WHERE id = $1', [id]), /append-only/);
    await refused(f.pool.query('TRUNCATE physical_payment_receipts CASCADE'), /append-only/);
    const cols = (await f.pool.query(`SELECT column_name AS c FROM information_schema.columns WHERE table_schema = current_schema()
      AND table_name = 'physical_payment_receipts' ORDER BY ordinal_position`)).rows.map((r) => String(r['c']));
    assert.deepEqual(cols, ['id', 'provider', 'transaction_id', 'amount_santim', 'receiver_name', 'payer_name', 'paid_at', 'sms_sender', 'raw_sha256',
      'recorded_by', 'recorded_at']);
  });
});
