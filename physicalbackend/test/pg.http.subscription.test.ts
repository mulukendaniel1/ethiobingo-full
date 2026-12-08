// The operator subscription routes (the Subscriptions tab) through the real app (test/helpers/httpAccess.ts) on a real PostgreSQL
// test schema with migration 0011 (physical*_test on port 5434 only).
//   GET  /subscriptions, GET /subscriptions/history      subscription.manage: main admin only, fresh check, no PIN
//   every change                                         subscription.manage: main admin only, fresh check, PIN
// Validation comes before the PIN check, so a malformed request never spends a PIN attempt. The approval and its extension are one
// transaction; a refused approval changes nothing. The operator's route that creates a payment is tested in pg.http.myPayment.test.ts;
// here the tests insert pending payments the way 0011 expects their creator to (a payment.created record by the same actor), with a
// unit of work of their own, to set any window and transaction id.
import { describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { UnitOfWork } from '../src/db/unitOfWork.ts';
import { TestDb, pgConfigured, pgTest, type FreshSchema } from './helpers/pgTestDb.ts';
import { buildAccessApp, SUBSCRIPTION_ROUTES, type Account } from './helpers/httpAccess.ts';

const PIN = '482916';
const DAY_MS = 86_400_000;
const PLAN_FIELDS = ['code', 'days', 'priceSantim', 'active', 'version', 'updatedBy', 'updatedAt'];
const PAYMENT_FIELDS = ['id', 'userId', 'planCode', 'days', 'priceSantim', 'provider', 'transactionId', 'receiptId', 'status', 'flagCodes', 'review',
  'decisionReason', 'createdBy', 'createdAt', 'expiresAt', 'decidedBy', 'decidedAt', 'version', 'overdue'];
const SUBSCRIPTION_FIELDS = ['userId', 'endsAt', 'suspendedAt', 'suspendedBy', 'suspendReason', 'version', 'updatedBy', 'updatedAt'];

describe('subscription routes against a real PostgreSQL test database', () => {
  let db: TestDb;
  before(async () => {
    if (pgConfigured) db = await TestDb.open();
  });
  after(async () => {
    await db?.close();
  });

  const audits = async (f: FreshSchema, action: string) =>
    Number((await f.pool.query(`SELECT count(*)::int AS n FROM physical_audit WHERE action = $1`, [action])).rows[0]?.['n']);
  const count = async (f: FreshSchema, table: string) => Number((await f.pool.query(`SELECT count(*)::int AS n FROM ${table}`)).rows[0]?.['n']);
  const pause = (ms: number) => new Promise((r) => setTimeout(r, ms));

  // A main admin with a PIN, an allowlisted operator, and every plan offered.
  async function world(f: FreshSchema, opts: { offer?: boolean } = {}) {
    const t = buildAccessApp(f.pool);
    const boss = t.account({ isMainAdmin: true });
    const op = t.account({ isMainAdmin: false });
    assert.equal((await t.send('POST', '/pin', boss, { newPin: PIN })).status, 201);
    assert.equal((await t.send('POST', '/operators', boss, { userId: op.user.id, pin: PIN })).status, 201);
    const plan = (code: string, body: Record<string, unknown>, who: Account = boss) => t.send('PATCH', `/subscriptions/plans/${code}`, who, body);
    if (opts.offer !== false) {
      for (const [code, price] of [['7d', 10_000], ['15d', 20_000], ['30d', 35_000]] as const) {
        assert.equal((await plan(code, { priceSantim: price, active: true, expectedVersion: 1, pin: PIN })).status, 200);
      }
    }
    // The operator's side (not a route yet): a pending payment and its payment.created record, by the operator.
    const setup = new UnitOfWork({ pool: f.pool, auditSecret: t.cfg.auditSecret });
    const pay = async (id: string, o: { plan?: string; provider?: 'cash' | 'telebirr'; tx?: string | null; window?: string; user?: string } = {}) => {
      const user = o.user ?? op.user.id;
      await setup.run(async (tx) => {
        await tx.query(
          `INSERT INTO physical_subscription_payments (id, user_id, plan_code, days, price_santim, provider, transaction_id, status, created_by, updated_by, version, expires_at)
           SELECT $1, $2, code, days, price_santim, $3, $4, 'pending', $2, $2, 1, now() + $6::interval FROM physical_subscription_plans WHERE code = $5`,
          [id, user, o.provider ?? 'cash', o.tx ?? null, o.plan ?? '7d', o.window ?? '24 hours'],
        );
        await tx.audit.append({ actorId: user, action: 'payment.created', payload: { paymentId: id } });
      });
      return id;
    };
    const decide = (id: string, verb: 'approve' | 'reject', body: Record<string, unknown> = {}, who: Account = boss) =>
      t.send('POST', `/subscriptions/payments/${id}/${verb}`, who, { reason: 'checked against the cash book', expectedVersion: 1, pin: PIN, ...body });
    const suspension = (verb: 'suspend' | 'reinstate', body: Record<string, unknown>, who: Account = boss, userId = op.user.id) =>
      t.send('POST', `/subscriptions/operators/${userId}/${verb}`, who, { reason: 'test', pin: PIN, ...body });
    const overview = async () => {
      const r = await t.send('GET', '/subscriptions', boss);
      assert.equal(r.status, 200, r.text);
      return r.json as { now: string; gate: Record<string, unknown>; plans: Record<string, unknown>[]; operators: Record<string, unknown>[]; payments: Record<string, unknown>[] };
    };
    return { t, boss, op, plan, pay, decide, suspension, overview };
  }

  pgTest('without a session every subscription route is 401 and the database is never written', async () => {
    const f = await db.fresh({ poolMax: 2 });
    const t = buildAccessApp(f.pool);
    for (const [m, p, body] of SUBSCRIPTION_ROUTES) {
      const r = await t.send(m, p, null, body);
      assert.equal(r.status, 401, `${m} ${p}`);
    }
    assert.equal(await count(f, 'physical_audit'), 0);
    await f.pool.end();
  });

  pgTest('an operator gets 403 main_admin_required on every subscription route, reads included, and nothing is written', async () => {
    const f = await db.fresh({ poolMax: 3 });
    const { t, op } = await world(f, { offer: false });
    const before = await count(f, 'physical_audit');
    for (const [m, p, body] of SUBSCRIPTION_ROUTES) {
      const r = await t.send(m, p, op, body);
      assert.deepEqual([r.status, r.json['code']], [403, 'main_admin_required'], `${m} ${p}`);
    }
    assert.equal(await count(f, 'physical_audit'), before);
    await f.pool.end();
  });

  pgTest('GET /subscriptions: the three seeded plans, the gate off, the allowlisted operator without a subscription; no PIN needed', async () => {
    const f = await db.fresh({ poolMax: 3 });
    const { overview, op } = await world(f, { offer: false });
    const o = await overview();
    assert.deepEqual(Object.keys(o), ['now', 'gate', 'plans', 'operators', 'payments']);
    assert.equal(o.gate['enabled'], false, 'the gate stays off');
    assert.deepEqual(o.plans.map((p) => [p['code'], p['days'], p['priceSantim'], p['active'], p['version']]), [['7d', 7, null, false, 1], ['15d', 15, null, false, 1], ['30d', 30, null, false, 1]]);
    assert.deepEqual(Object.keys(o.plans[0] ?? {}), PLAN_FIELDS);
    assert.deepEqual(o.operators.map((r) => [r['userId'], r['onAllowlist'], r['status'], r['subscription']]), [[op.user.id, true, 'none', null]]);
    assert.deepEqual(o.payments, []);
    await f.pool.end();
  });

  pgTest('PATCH /subscriptions/plans/:planCode: the PIN, then version + 1 and one subscription.plan.changed record; stale -> 409; bad input -> 400 without a PIN attempt', async () => {
    const f = await db.fresh({ poolMax: 3 });
    const { t, plan, boss } = await world(f, { offer: false });
    assert.deepEqual([(await plan('7d', { priceSantim: 10_000, active: true, expectedVersion: 1 })).json['code']], ['pin_required']);
    const wrong = await plan('7d', { priceSantim: 10_000, active: true, expectedVersion: 1, pin: '000000' });
    assert.deepEqual([wrong.status, wrong.json['code']], [403, 'pin_rejected']);
    for (const bad of [{ priceSantim: 99 }, { priceSantim: 10.5 }, { priceSantim: '100' }, { active: 'yes' }, { expectedVersion: 0 }]) {
      const r = await plan('7d', { priceSantim: 10_000, active: true, expectedVersion: 1, pin: '000000', ...bad });
      assert.equal(r.status, 400, JSON.stringify(bad));
    }
    for (const code of ['1d', '90d']) {
      const r = await plan(code, { priceSantim: 10_000, active: true, expectedVersion: 1, pin: PIN });
      assert.deepEqual([r.status, r.json['code']], [404, 'plan_not_found'], code);
    }
    const ok = await plan('7d', { priceSantim: 10_000, active: true, expectedVersion: 1, pin: PIN });
    assert.equal(ok.status, 200, ok.text);
    const saved = ok.json['plan'] as Record<string, unknown>;
    assert.deepEqual([saved['code'], saved['priceSantim'], saved['active'], saved['version'], saved['updatedBy']], ['7d', 10_000, true, 2, boss.user.id]);
    assert.equal(await audits(f, 'subscription.plan.changed'), 1);
    const stale = await plan('7d', { priceSantim: 12_000, active: true, expectedVersion: 1, pin: PIN });
    assert.deepEqual([stale.status, stale.json['code']], [409, 'version_conflict']);
    const same = await plan('7d', { priceSantim: 10_000, active: true, expectedVersion: 2, pin: PIN });
    assert.deepEqual([same.status, same.json['reason']], [400, 'unchanged']);
    const off = await plan('7d', { priceSantim: 10_000, active: false, expectedVersion: 2, pin: PIN });
    assert.deepEqual([off.status, (off.json['plan'] as Record<string, unknown>)['active']], [200, false]);
    assert.equal(await audits(f, 'subscription.plan.changed'), 2, 'only the two changes were recorded');
    assert.equal(t.logs.length, 0);
    await f.pool.end();
  });

  pgTest('approve: the payment approved (manual, reason) and the subscription started for exactly its days, in one transaction; a repeat is 409 payment_final', async () => {
    const f = await db.fresh({ poolMax: 3 });
    const { pay, decide, overview, op, boss } = await world(f);
    await pay('pay-0001');
    const r = await decide('pay-0001', 'approve');
    assert.equal(r.status, 200, r.text);
    const payment = r.json['payment'] as Record<string, unknown>;
    const sub = r.json['subscription'] as Record<string, unknown>;
    assert.deepEqual(Object.keys(payment), PAYMENT_FIELDS);
    assert.deepEqual(Object.keys(sub), SUBSCRIPTION_FIELDS);
    assert.deepEqual([payment['status'], payment['review'], payment['decisionReason'], payment['decidedBy'], payment['version']],
      ['approved', 'manual', 'checked against the cash book', boss.user.id, 2]);
    const days = (Date.parse(String(sub['endsAt'])) - Date.parse(String(payment['decidedAt']))) / DAY_MS;
    assert.equal(days, 7, 'the end is exactly 7 days after the approval (one now())');
    assert.equal(await audits(f, 'payment.approved'), 1);
    assert.equal(await audits(f, 'subscription.extended'), 1);
    const again = await decide('pay-0001', 'approve', { expectedVersion: 2 });
    assert.deepEqual([again.status, again.json['code']], [409, 'payment_final']);
    const o = await overview();
    assert.deepEqual(o.operators.map((x) => [x['userId'], x['status'], x['lastPlanCode']]), [[op.user.id, 'active', '7d']]);
    await f.pool.end();
  });

  pgTest('a renewal extends from the old end, not from now; a payment of an operator removed later still shows', async () => {
    const f = await db.fresh({ poolMax: 3 });
    const { t, pay, decide, overview, op, boss } = await world(f);
    await pay('pay-0001');
    const first = await decide('pay-0001', 'approve');
    const end1 = Date.parse(String((first.json['subscription'] as Record<string, unknown>)['endsAt']));
    await pay('pay-0002', { plan: '15d' });
    const second = await decide('pay-0002', 'approve');
    assert.equal(second.status, 200, second.text);
    const sub = second.json['subscription'] as Record<string, unknown>;
    assert.equal((Date.parse(String(sub['endsAt'])) - end1) / DAY_MS, 15);
    assert.equal(sub['version'], 2);
    assert.equal((await t.send('POST', `/operators/${op.user.id}/remove`, boss, { pin: PIN })).status, 200);
    const o = await overview();
    assert.deepEqual(o.operators.map((x) => [x['userId'], x['onAllowlist'], x['status'], x['lastPlanCode']]), [[op.user.id, false, 'active', '15d']]);
    await f.pool.end();
  });

  pgTest('approve is refused, and nothing changes, for: a Telebirr payment without a transaction id, an overdue payment, a stale version, no reason', async () => {
    const f = await db.fresh({ poolMax: 3 });
    const { pay, decide } = await world(f);
    await pay('pay-tele', { provider: 'telebirr', tx: null });
    const noTx = await decide('pay-tele', 'approve');
    assert.deepEqual([noTx.status, noTx.json['code']], [409, 'transaction_required']);
    assert.deepEqual([(await decide('pay-tele', 'approve', { reason: '' })).json['field'], (await decide('pay-tele', 'approve', { expectedVersion: 7 })).json['code']],
      ['reason', 'version_conflict']);
    assert.equal((await decide('pay-tele', 'reject', { reason: 'no transaction id' })).status, 200, 'it can still be rejected');
    await pay('pay-late', { window: '1 second' });
    await pause(1_200);
    const late = await decide('pay-late', 'approve');
    assert.deepEqual([late.status, late.json['code']], [409, 'payment_overdue']);
    assert.equal(await count(f, 'physical_operator_subscriptions'), 0);
    assert.equal(await audits(f, 'payment.approved'), 0);
    assert.equal(await audits(f, 'subscription.extended'), 0);
    await f.pool.end();
  });

  pgTest('a Telebirr payment with its transaction id is approved by hand (review manual): no receipt is invented', async () => {
    const f = await db.fresh({ poolMax: 3 });
    const { pay, decide } = await world(f);
    await pay('pay-tele', { provider: 'telebirr', tx: 'CHK1234567' });
    const r = await decide('pay-tele', 'approve', { reason: 'seen in the Telebirr app' });
    assert.equal(r.status, 200, r.text);
    const p = r.json['payment'] as Record<string, unknown>;
    assert.deepEqual([p['provider'], p['transactionId'], p['receiptId'], p['review']], ['telebirr', 'CHK1234567', null, 'manual']);
    assert.equal(await count(f, 'physical_payment_receipts'), 0);
    await f.pool.end();
  });

  pgTest('reject: the payment rejected with the reason, one payment.rejected record, no subscription', async () => {
    const f = await db.fresh({ poolMax: 3 });
    const { pay, decide, overview } = await world(f);
    await pay('pay-0001');
    const wrongPin = await decide('pay-0001', 'reject', { pin: '000000' });
    assert.deepEqual([wrongPin.status, wrongPin.json['code']], [403, 'pin_rejected']);
    const r = await decide('pay-0001', 'reject', { reason: 'cash not received' });
    assert.equal(r.status, 200, r.text);
    assert.deepEqual([(r.json['payment'] as Record<string, unknown>)['status'], (r.json['payment'] as Record<string, unknown>)['decisionReason']], ['rejected', 'cash not received']);
    assert.equal(await audits(f, 'payment.rejected'), 1);
    assert.equal(await count(f, 'physical_operator_subscriptions'), 0);
    assert.equal((await decide('pay-0001', 'approve', { expectedVersion: 2 })).json['code'], 'payment_final');
    assert.equal((await decide('pay-none', 'approve')).status, 404);
    const o = await overview();
    assert.deepEqual(o.payments.map((p) => [p['id'], p['status']]), [['pay-0001', 'rejected']]);
    await f.pool.end();
  });

  pgTest('suspend and reinstate: the end date never moves; 404 without a subscription; 409 twice; a suspended operator shows suspended', async () => {
    const f = await db.fresh({ poolMax: 3 });
    const { pay, decide, suspension, overview } = await world(f);
    assert.deepEqual([(await suspension('suspend', { expectedVersion: 1 })).status, (await suspension('suspend', { expectedVersion: 1 })).json['code']], [404, 'subscription_not_found']);
    await pay('pay-0001');
    const end = (await decide('pay-0001', 'approve')).json['subscription'] as Record<string, unknown>;
    assert.equal((await suspension('suspend', { expectedVersion: 1, reason: '' })).json['field'], 'reason');
    const s = await suspension('suspend', { expectedVersion: 1, reason: 'unpaid hall rent' });
    assert.equal(s.status, 200, s.text);
    const sub = s.json['subscription'] as Record<string, unknown>;
    assert.deepEqual([sub['endsAt'], sub['suspendReason'], sub['version']], [end['endsAt'], 'unpaid hall rent', 2]);
    assert.equal((await suspension('suspend', { expectedVersion: 2 })).json['code'], 'already_suspended');
    assert.equal((await overview()).operators[0]?.['status'], 'suspended');
    const back = await suspension('reinstate', { expectedVersion: 2, reason: 'rent settled' });
    assert.equal(back.status, 200, back.text);
    const re = back.json['subscription'] as Record<string, unknown>;
    assert.deepEqual([re['endsAt'], re['suspendedAt'], re['suspendReason'], re['version']], [end['endsAt'], null, null, 3]);
    assert.equal((await suspension('reinstate', { expectedVersion: 3 })).json['code'], 'not_suspended');
    assert.equal((await suspension('suspend', { expectedVersion: 2 })).json['code'], 'version_conflict');
    assert.equal((await overview()).operators[0]?.['status'], 'active');
    assert.deepEqual([await audits(f, 'subscription.suspended'), await audits(f, 'subscription.reinstated')], [1, 1]);
    await f.pool.end();
  });

  pgTest('GET /subscriptions/history: the audit records of the subscription tables only, newest first, limit checked', async () => {
    const f = await db.fresh({ poolMax: 3 });
    const { t, boss, pay, decide, suspension } = await world(f);
    await pay('pay-0001');
    await decide('pay-0001', 'approve');
    await suspension('suspend', { expectedVersion: 1, reason: 'test' });
    const r = await t.send('GET', '/subscriptions/history', boss);
    assert.equal(r.status, 200, r.text);
    const records = r.json['records'] as Record<string, unknown>[];
    assert.deepEqual(records.map((x) => x['action']), [
      'subscription.suspended', 'subscription.extended', 'payment.approved', 'payment.created',
      'subscription.plan.changed', 'subscription.plan.changed', 'subscription.plan.changed',
    ], 'no operator or PIN records');
    assert.deepEqual(Object.keys(records[0] ?? {}), ['seq', 'at', 'actorId', 'action', 'payload']);
    const seqs = records.map((x) => Number(x['seq']));
    assert.deepEqual(seqs, [...seqs].sort((a, b) => b - a));
    assert.equal(((await t.send('GET', '/subscriptions/history?limit=2', boss)).json['records'] as unknown[]).length, 2);
    assert.equal((await t.send('GET', '/subscriptions/history?limit=0', boss)).status, 400);
    assert.equal((await t.send('GET', '/subscriptions/history?limit=501', boss)).status, 400);
    assert.doesNotMatch(t.responses.join('\n'), new RegExp(PIN), 'no response holds the PIN');
    await f.pool.end();
  });
});
