// The operator's payment requests through the real app (test/helpers/httpAccess.ts) on a real PostgreSQL test schema with migration
// 0011 (physical*_test on port 5434 only).
//   GET  /subscriptions/mine        subscription.pay: operators only, fresh check, no PIN; the caller's own data only
//   POST /subscriptions/payments    subscription.pay: a payment request for the caller's own account, never anyone else's
// A request names no operator: the caller is the operator, and a userId in the body is refused (400 unknown_field). One open payment
// per operator; a pending one past its window (the database's now() >= expires_at) is expired by the next request, with its own
// audit record. Nothing is subscribed until the main admin approves with the PIN. The audit chain verifies at the end.
import { describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { AuditLog } from '../src/lib/audit.ts';
import { PostgresAuditStore } from '../src/db/postgresAuditStore.ts';
import { UnitOfWork } from '../src/db/unitOfWork.ts';
import { PAYMENT_WINDOW_MS } from '../src/domain/subscription.ts';
import { TestDb, pgConfigured, pgTest, type FreshSchema } from './helpers/pgTestDb.ts';
import { buildAccessApp, MY_SUBSCRIPTION_ROUTES, type Account } from './helpers/httpAccess.ts';

const PIN = '482916';
const MY_PAYMENT_FIELDS = ['id', 'planCode', 'days', 'priceSantim', 'provider', 'transactionId', 'status', 'decisionReason', 'createdAt', 'expiresAt', 'decidedAt', 'overdue'];

describe('operator payment requests against a real PostgreSQL test database', () => {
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

  // A main admin with a PIN, two allowlisted operators, and the plans offered (or not).
  async function world(f: FreshSchema, opts: { offer?: boolean } = {}) {
    const t = buildAccessApp(f.pool);
    const boss = t.account({ isMainAdmin: true });
    const op = t.account({ isMainAdmin: false });
    const other = t.account({ isMainAdmin: false });
    const stranger = t.account({ isMainAdmin: false }); // signed in, not on the allowlist
    assert.equal((await t.send('POST', '/pin', boss, { newPin: PIN })).status, 201);
    for (const o of [op, other]) assert.equal((await t.send('POST', '/operators', boss, { userId: o.user.id, pin: PIN })).status, 201);
    const plan = (code: string, body: Record<string, unknown>) => t.send('PATCH', `/subscriptions/plans/${code}`, boss, { pin: PIN, ...body });
    if (opts.offer !== false) {
      for (const [code, price] of [['7d', 10_000], ['15d', 20_000], ['30d', 35_000]] as const) {
        assert.equal((await plan(code, { priceSantim: price, active: true, expectedVersion: 1 })).status, 200);
      }
    }
    const submit = (body: Record<string, unknown>, who: Account = op) => t.send('POST', '/subscriptions/payments', who, body);
    const mine = async (who: Account = op) => {
      const r = await t.send('GET', '/subscriptions/mine', who);
      assert.equal(r.status, 200, r.text);
      return r.json as { now: string; userId: string; status: string; subscription: Record<string, unknown> | null; plans: Record<string, unknown>[]; payments: Record<string, unknown>[] };
    };
    const decide = (id: string, verb: 'approve' | 'reject', body: Record<string, unknown> = {}) =>
      t.send('POST', `/subscriptions/payments/${id}/${verb}`, boss, { reason: 'checked against the cash book', expectedVersion: 1, pin: PIN, ...body });
    // A pending payment with a short window, written the way 0011 expects its creator to: to make an overdue one without a clock.
    const setup = new UnitOfWork({ pool: f.pool, auditSecret: t.cfg.auditSecret });
    const shortWindow = async (id: string, user: string, o: { provider?: 'cash' | 'telebirr'; tx?: string | null } = {}) => {
      await setup.run(async (tx) => {
        await tx.query(
          `INSERT INTO physical_subscription_payments (id, user_id, plan_code, days, price_santim, provider, transaction_id, status, created_by, updated_by, version, expires_at)
           SELECT $1, $2, code, days, price_santim, $3, $4, 'pending', $2, $2, 1, now() + interval '1 second' FROM physical_subscription_plans WHERE code = '7d'`,
          [id, user, o.provider ?? 'cash', o.tx ?? null],
        );
        await tx.audit.append({ actorId: user, action: 'payment.created', payload: { paymentId: id } });
      });
    };
    const verify = async () => new AuditLog(new PostgresAuditStore(f.pool), t.cfg.auditSecret).verify();
    return { t, boss, op, other, stranger, plan, submit, mine, decide, shortWindow, verify };
  }

  pgTest('without a session both routes are 401; a main admin and a signed-in non-operator get 403; nothing is written', async () => {
    const f = await db.fresh({ poolMax: 3 });
    const { t, boss, stranger } = await world(f);
    const before = await count(f, 'physical_audit');
    for (const [m, p, body] of MY_SUBSCRIPTION_ROUTES) {
      assert.equal((await t.send(m, p, null, body)).status, 401, `${m} ${p}`);
      for (const [who, code] of [[boss, 'not_authorized'], [stranger, 'not_operator']] as const) {
        const r = await t.send(m, p, who, body);
        assert.deepEqual([r.status, r.json['code']], [403, code], `${m} ${p}`);
      }
    }
    assert.deepEqual([await count(f, 'physical_audit'), await count(f, 'physical_subscription_payments')], [before, 0]);
    await f.pool.end();
  });

  pgTest('GET /subscriptions/mine: no subscription, only the offered and priced plans, no payments; an operator cannot use the main admin routes', async () => {
    const f = await db.fresh({ poolMax: 3 });
    const { t, op, plan, mine } = await world(f);
    assert.equal((await plan('30d', { priceSantim: 35_000, active: false, expectedVersion: 2 })).status, 200);
    const m = await mine();
    assert.deepEqual([m.userId, m.status, m.subscription, m.payments], [op.user.id, 'none', null, []]);
    assert.deepEqual(m.plans, [{ code: '7d', days: 7, priceSantim: 10_000 }, { code: '15d', days: 15, priceSantim: 20_000 }]);
    assert.ok(!Number.isNaN(Date.parse(m.now)));
    const r = await t.send('GET', '/subscriptions', op);
    assert.deepEqual([r.status, r.json['code']], [403, 'main_admin_required']);
    await f.pool.end();
  });

  pgTest('cash: a pending request for the caller only, the plan price copied, 24 hours from the database clock, payment.created; no subscription', async () => {
    const f = await db.fresh({ poolMax: 3 });
    const { op, submit, mine } = await world(f);
    const r = await submit({ plan: '15d', provider: 'cash', priceSantim: 20_000 });
    assert.equal(r.status, 201, r.text);
    const p = r.json['payment'] as Record<string, unknown>;
    assert.deepEqual(Object.keys(p), MY_PAYMENT_FIELDS);
    assert.deepEqual([p['planCode'], p['days'], p['priceSantim'], p['provider'], p['transactionId'], p['status'], p['decisionReason'], p['overdue'], r.json['expired']],
      ['15d', 15, 20_000, 'cash', null, 'pending', null, false, null]);
    assert.match(String(p['id']), /^pay_[0-9a-f]{24}$/);
    assert.equal(Date.parse(String(p['expiresAt'])) - Date.parse(String(p['createdAt'])), PAYMENT_WINDOW_MS);
    const row = (await f.pool.query(`SELECT user_id, created_by, updated_by, version FROM physical_subscription_payments WHERE id = $1`, [p['id']])).rows[0];
    assert.deepEqual([row?.['user_id'], row?.['created_by'], row?.['updated_by'], row?.['version']], [op.user.id, op.user.id, op.user.id, 1]);
    const a = (await f.pool.query(`SELECT actor_id, payload FROM physical_audit WHERE action = 'payment.created'`)).rows;
    assert.equal(a.length, 1);
    assert.equal(a[0]?.['actor_id'], op.user.id);
    assert.deepEqual(JSON.parse(String(a[0]?.['payload'])), {
      paymentId: p['id'], userId: op.user.id, plan: '15d', days: 15, priceSantim: 20_000, provider: 'cash', transactionId: null, expiresAt: p['expiresAt'],
    });
    assert.equal(await count(f, 'physical_operator_subscriptions'), 0, 'nothing is subscribed before approval');
    const m = await mine();
    assert.deepEqual([m.status, m.payments.length, m.payments[0]?.['id']], ['none', 1, p['id']]);
    await f.pool.end();
  });

  pgTest('the operator is always the caller: a userId in the body is 400 unknown_field; another operator sees none of it', async () => {
    const f = await db.fresh({ poolMax: 3 });
    const { op, other, submit, mine } = await world(f);
    for (const extra of [{ userId: other.user.id }, { user_id: other.user.id }, { createdBy: other.user.id }, { amount: 1 }]) {
      const r = await submit({ plan: '7d', provider: 'cash', priceSantim: 10_000, ...extra });
      assert.deepEqual([r.status, r.json['code']], [400, 'unknown_field'], JSON.stringify(extra));
    }
    assert.equal(await count(f, 'physical_subscription_payments'), 0);
    assert.equal((await submit({ plan: '7d', provider: 'cash', priceSantim: 10_000 })).status, 201);
    assert.deepEqual([(await mine(other)).payments, (await mine(op)).payments.length], [[], 1]);
    const owner = (await f.pool.query(`SELECT user_id FROM physical_subscription_payments`)).rows.map((r) => r['user_id']);
    assert.deepEqual(owner, [op.user.id]);
    await f.pool.end();
  });

  pgTest('telebirr: the transaction id is required, normalized and checked; cash refuses one; bad plan, provider and price are 400', async () => {
    const f = await db.fresh({ poolMax: 3 });
    const { submit } = await world(f);
    const refused: [Record<string, unknown>, string, string][] = [
      [{ plan: '7d', provider: 'telebirr', priceSantim: 10_000 }, 'transactionId', 'missing'],
      [{ plan: '7d', provider: 'telebirr', priceSantim: 10_000, transactionId: '  ' }, 'transactionId', 'missing'],
      [{ plan: '7d', provider: 'telebirr', priceSantim: 10_000, transactionId: 'AB-12' }, 'transactionId', 'invalid'],
      [{ plan: '7d', provider: 'cash', priceSantim: 10_000, transactionId: 'CHK1234567' }, 'transactionId', 'not_allowed'],
      [{ plan: '9d', provider: 'cash', priceSantim: 10_000 }, 'plan', 'invalid'],
      [{ plan: '7d', provider: 'card', priceSantim: 10_000 }, 'provider', 'invalid'],
      [{ plan: '7d', provider: 'cash', priceSantim: '10000' }, 'priceSantim', 'invalid'],
      [{ plan: '7d', provider: 'cash' }, 'priceSantim', 'invalid'],
    ];
    for (const [body, field, reason] of refused) {
      const r = await submit(body);
      assert.deepEqual([r.status, r.json['code'], r.json['field'], r.json['reason']], [400, 'invalid_input', field, reason], JSON.stringify(body));
    }
    assert.equal(await count(f, 'physical_subscription_payments'), 0);
    const ok = await submit({ plan: '7d', provider: 'telebirr', priceSantim: 10_000, transactionId: ' chk1234567 ' });
    assert.equal(ok.status, 201, ok.text);
    assert.deepEqual([(ok.json['payment'] as Record<string, unknown>)['transactionId'], (ok.json['payment'] as Record<string, unknown>)['provider']], ['CHK1234567', 'telebirr']);
    await f.pool.end();
  });

  pgTest('the price shown must be the plan price (price_changed); an inactive or unpriced plan is plan_not_offered; nothing is written', async () => {
    const f = await db.fresh({ poolMax: 3 });
    const { plan, submit } = await world(f, { offer: false });
    let r = await submit({ plan: '7d', provider: 'cash', priceSantim: 10_000 });
    assert.deepEqual([r.status, r.json['code']], [409, 'plan_not_offered'], 'no price yet');
    assert.equal((await plan('7d', { priceSantim: 10_000, active: false, expectedVersion: 1 })).status, 200);
    r = await submit({ plan: '7d', provider: 'cash', priceSantim: 10_000 });
    assert.deepEqual([r.status, r.json['code']], [409, 'plan_not_offered'], 'priced, not offered');
    assert.equal((await plan('7d', { priceSantim: 12_000, active: true, expectedVersion: 2 })).status, 200);
    r = await submit({ plan: '7d', provider: 'cash', priceSantim: 10_000 });
    assert.deepEqual([r.status, r.json['code']], [409, 'price_changed'], 'the operator saw the old price');
    assert.deepEqual([await count(f, 'physical_subscription_payments'), await audits(f, 'payment.created')], [0, 0]);
    assert.equal((await submit({ plan: '7d', provider: 'cash', priceSantim: 12_000 })).status, 201);
    await f.pool.end();
  });

  pgTest('duplicates: one open request per operator (payment_open), a transaction id once (transaction_in_use), concurrent requests too', async () => {
    const f = await db.fresh({ poolMax: 6 });
    const { op, other, submit, decide } = await world(f);
    const first = await submit({ plan: '7d', provider: 'telebirr', priceSantim: 10_000, transactionId: 'CHK1234567' });
    assert.equal(first.status, 201);
    let r = await submit({ plan: '15d', provider: 'cash', priceSantim: 20_000 });
    assert.deepEqual([r.status, r.json['code']], [409, 'payment_open']);
    r = await submit({ plan: '7d', provider: 'telebirr', priceSantim: 10_000, transactionId: 'chk1234567' }, other);
    assert.deepEqual([r.status, r.json['code']], [409, 'transaction_in_use'], 'another operator, the same transaction');
    // a rejected request releases its transaction id (0011), and the operator may ask again
    const id = String((first.json['payment'] as Record<string, unknown>)['id']);
    assert.equal((await decide(id, 'reject', { reason: 'no such transaction' })).status, 200);
    assert.equal((await submit({ plan: '7d', provider: 'telebirr', priceSantim: 10_000, transactionId: 'CHK1234567' }, other)).status, 201);
    // two at once from one operator: exactly one is created
    const both = await Promise.all([submit({ plan: '7d', provider: 'cash', priceSantim: 10_000 }), submit({ plan: '15d', provider: 'cash', priceSantim: 20_000 })]);
    assert.deepEqual(both.map((x) => x.status).sort(), [201, 409]);
    assert.equal(both.find((x) => x.status === 409)?.json['code'], 'payment_open');
    const open = (await f.pool.query(`SELECT count(*)::int AS n FROM physical_subscription_payments WHERE user_id = $1 AND status = 'pending'`, [op.user.id])).rows[0]?.['n'];
    assert.equal(open, 1);
    await f.pool.end();
  });

  pgTest('an overdue pending request is expired by the next one, in one transaction, with payment.expired by the operator; not before', async () => {
    const f = await db.fresh({ poolMax: 3 });
    const { op, submit, shortWindow, mine, decide } = await world(f);
    await shortWindow('pay-old', op.user.id, { provider: 'telebirr', tx: 'CHK7654321' });
    let r = await submit({ plan: '7d', provider: 'cash', priceSantim: 10_000 });
    assert.deepEqual([r.status, r.json['code']], [409, 'payment_open'], 'still inside its window');
    await pause(1_200);
    assert.equal((await mine()).payments[0]?.['overdue'], true);
    r = await submit({ plan: '7d', provider: 'telebirr', priceSantim: 10_000, transactionId: 'CHK7654321' });
    assert.equal(r.status, 201, r.text);
    const expired = r.json['expired'] as Record<string, unknown>;
    const created = r.json['payment'] as Record<string, unknown>;
    assert.deepEqual([expired['id'], expired['status'], created['status']], ['pay-old', 'expired', 'pending']);
    const old = (await f.pool.query(`SELECT status, decided_by, review, decision_reason, version FROM physical_subscription_payments WHERE id = 'pay-old'`)).rows[0];
    assert.deepEqual([old?.['status'], old?.['decided_by'], old?.['review'], old?.['decision_reason'], old?.['version']], ['expired', op.user.id, null, null, 2]);
    const rec = (await f.pool.query(`SELECT actor_id, payload FROM physical_audit WHERE action = 'payment.expired'`)).rows;
    assert.equal(rec.length, 1);
    assert.equal(rec[0]?.['actor_id'], op.user.id);
    const payload = JSON.parse(String(rec[0]?.['payload'])) as Record<string, unknown>;
    assert.deepEqual([payload['paymentId'], payload['userId'], payload['transactionId'], payload['replacedBy']], ['pay-old', op.user.id, 'CHK7654321', created['id']]);
    const made = JSON.parse(String((await f.pool.query(`SELECT payload FROM physical_audit WHERE action = 'payment.created' ORDER BY seq DESC LIMIT 1`)).rows[0]?.['payload']));
    assert.equal(made['replaces'], 'pay-old');
    assert.deepEqual((await mine()).payments.map((p) => [p['id'], p['status']]), [[created['id'], 'pending'], ['pay-old', 'expired']]);
    // an expired request can no longer be decided
    const late = await decide('pay-old', 'approve', { expectedVersion: 2 });
    assert.deepEqual([late.status, late.json['code']], [409, 'payment_final']);
    await f.pool.end();
  });

  pgTest('only the main admin approval (PIN) subscribes; the operator sees Approved and Active; a rejection reason is shown to the operator', async () => {
    const f = await db.fresh({ poolMax: 3 });
    const { op, other, submit, mine, decide, verify } = await world(f);
    const a = await submit({ plan: '30d', provider: 'cash', priceSantim: 35_000 });
    const id = String((a.json['payment'] as Record<string, unknown>)['id']);
    assert.equal((await mine()).status, 'none');
    const noPin = await decide(id, 'approve', { pin: undefined });
    assert.deepEqual([noPin.status, await count(f, 'physical_operator_subscriptions')], [403, 0], 'the approval still needs the PIN');
    assert.equal((await decide(id, 'approve', { reason: 'cash counted' })).status, 200);
    const m = await mine();
    assert.equal(m.status, 'active');
    assert.deepEqual(Object.keys(m.subscription ?? {}), ['endsAt', 'suspendedAt', 'suspendReason']);
    assert.deepEqual([m.payments[0]?.['status'], m.payments[0]?.['decisionReason']], ['approved', 'cash counted']);
    assert.ok(Date.parse(String(m.subscription?.['endsAt'])) - Date.parse(m.now) > 29 * 86_400_000);
    const b = await submit({ plan: '7d', provider: 'cash', priceSantim: 10_000 }, other);
    const bid = String((b.json['payment'] as Record<string, unknown>)['id']);
    assert.equal((await decide(bid, 'reject', { reason: 'no cash was handed over' })).status, 200);
    const mo = await mine(other);
    assert.deepEqual([mo.status, mo.payments[0]?.['status'], mo.payments[0]?.['decisionReason']], ['none', 'rejected', 'no cash was handed over']);
    assert.ok(!JSON.stringify(mo).includes(op.user.id), 'nothing about another operator');
    const v = await verify();
    assert.equal(v.ok, true, JSON.stringify(v));
    await f.pool.end();
  });

  pgTest('the last 20 payments, newest first; the main admin sees operator requests in GET /subscriptions', async () => {
    const f = await db.fresh({ poolMax: 3 });
    const { t, boss, op, submit, mine, decide } = await world(f);
    for (let i = 0; i < 22; i += 1) {
      const r = await submit({ plan: '7d', provider: 'cash', priceSantim: 10_000 });
      assert.equal(r.status, 201, r.text);
      assert.equal((await decide(String((r.json['payment'] as Record<string, unknown>)['id']), 'reject', { reason: `attempt ${i}` })).status, 200);
    }
    const m = await mine();
    assert.equal(m.payments.length, 20);
    assert.equal(m.payments[0]?.['decisionReason'], 'attempt 21');
    const last = await submit({ plan: '15d', provider: 'cash', priceSantim: 20_000 });
    const o = await t.send('GET', '/subscriptions', boss);
    const listed = (o.json['payments'] as Record<string, unknown>[]).find((p) => p['id'] === (last.json['payment'] as Record<string, unknown>)['id']);
    assert.deepEqual([listed?.['userId'], listed?.['createdBy'], listed?.['status'], listed?.['priceSantim']], [op.user.id, op.user.id, 'pending', 20_000]);
    await f.pool.end();
  });
});
