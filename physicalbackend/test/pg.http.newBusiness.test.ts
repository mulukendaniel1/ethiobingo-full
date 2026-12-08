// B1: the new-business check through the real app (test/helpers/httpAccess.ts, the real PostgreSQL reader) on a real PostgreSQL test
// schema (physical*_test on port 5434 only). The routes pass the caller's role from requireAccess, never from the request:
//   POST /rounds, POST /rounds/:id/sales      403 with code subscription_inactive, subscription_suspended or account_disabled
//   everything else an operator needs         unchanged: the subscription page, a payment request, the dashboard, and starting a
//                                             round created before the refusal (selling to drawing)
// A 403 never ends the session (401 is reserved for session failures, src/auth/guard.ts).
import { describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { UnitOfWork } from '../src/db/unitOfWork.ts';
import { TestDb, pgConfigured, pgTest, type FreshSchema } from './helpers/pgTestDb.ts';
import { buildAccessApp, type Account } from './helpers/httpAccess.ts';
import { useGameFixture } from './helpers/gameFixture.ts';
import { selectPatterns } from './helpers/patternFixture.ts';

const PIN = '482916';
const OP_PIN = '719305';

describe('B1 new business through the HTTP routes against a real PostgreSQL test database', () => {
  let db: TestDb;
  before(async () => {
    if (pgConfigured) db = await TestDb.open();
  });
  after(async () => {
    await db?.close();
  });

  async function world(f: FreshSchema) {
    const t = buildAccessApp(f.pool);
    await useGameFixture(f, { auditSecret: t.cfg.auditSecret });
    const boss = t.account({ isMainAdmin: true });
    const op = t.account({ isMainAdmin: false });
    assert.equal((await t.send('POST', '/pin', boss, { newPin: PIN })).status, 201);
    assert.equal((await t.send('POST', '/operators', boss, { userId: op.user.id, pin: PIN })).status, 201);
    assert.equal((await t.send('POST', '/pin', op, { newPin: OP_PIN })).status, 201);
    assert.equal((await t.send('PATCH', '/settings/operator_commission_bp', boss, { value: 1500, expectedVersion: 0, pin: PIN })).status, 200);
    assert.equal((await t.send('PATCH', '/subscriptions/plans/7d', boss, { priceSantim: 10_000, active: true, expectedVersion: 1, pin: PIN })).status, 200);
    assert.equal((await t.send('POST', '/cartelas', boss, { list: '1-30' })).status, 201);
    const gate = (enabled: boolean) => new UnitOfWork({ pool: f.pool, auditSecret: t.cfg.auditSecret }).run(async (tx) => {
      await tx.query('UPDATE physical_subscription_config SET gate_enabled = $1, version = version + 1, updated_by = $2', [enabled, boss.user.id]);
      await tx.audit.append({ actorId: boss.user.id, action: 'subscription.gate.changed', payload: { enabled } });
    });
    let cartela = 1;
    const sell = (who: Account, roundId: string) =>
      t.send('POST', `/rounds/${roundId}/sales`, who, { cartela: cartela++, playerLabel: 'Abebe', clientRequestId: `req-${cartela}-abcdefgh` });
    const submit = () => t.send('POST', '/subscriptions/payments', op, { plan: '7d', provider: 'cash', priceSantim: 10_000 });
    const approve = async (id: string) =>
      assert.equal((await t.send('POST', `/subscriptions/payments/${id}/approve`, boss, { reason: 'cash counted', expectedVersion: 1, pin: PIN })).status, 200);
    const mine = async () => {
      const r = await t.send('GET', '/subscriptions/mine', op);
      assert.equal(r.status, 200, r.text);
      return r.json as { status: string };
    };
    return { t, boss, op, gate, sell, submit, approve, mine };
  }

  const refusal = (r: { status: number; json: Record<string, unknown> }) => [r.status, r.json['code']];

  pgTest('gate on, no subscription: 403 subscription_inactive on both routes; the payment pages work; approval opens both', async () => {
    const f = await db.fresh({ poolMax: 3 });
    const { t, boss, op, gate, sell, submit, approve, mine } = await world(f);
    await gate(true);
    assert.deepEqual(refusal(await t.send('POST', '/rounds', op, { drawMode: 'manual-server' })), [403, 'subscription_inactive']);
    const live = await t.send('POST', '/rounds', boss, { drawMode: 'manual-server' });
    assert.equal(live.status, 201, 'the main admin is never gated');
    const roundId = (live.json['round'] as { id: string }).id;
    assert.deepEqual(refusal(await sell(op, roundId)), [403, 'subscription_inactive']);
    assert.equal((await sell(boss, roundId)).status, 201, 'the main admin sells');
    assert.equal((await mine()).status, 'none');
    const submitted = await submit();
    assert.equal(submitted.status, 201, 'a payment request is never gated');
    assert.deepEqual(refusal(await sell(op, roundId)), [403, 'subscription_inactive'], 'a pending payment grants nothing');
    assert.equal((await t.send('GET', '/dashboard', op)).status, 200, 'the 403 did not end the session');
    await approve((submitted.json['payment'] as { id: string }).id);
    assert.equal((await sell(op, roundId)).status, 201, 'the approval opens sales');
    assert.equal((await mine()).status, 'active');
    await f.pool.end();
  });

  pgTest('gate off, suspended: 403 subscription_suspended on both routes; the round created before still starts; the page shows it', async () => {
    const f = await db.fresh({ poolMax: 3 });
    const { t, boss, op, sell, submit, approve, mine } = await world(f);
    await approve(((await submit()).json['payment'] as { id: string }).id);
    const created = await t.send('POST', '/rounds', op, { drawMode: 'manual-server' });
    assert.equal(created.status, 201, created.text);
    const roundId = (created.json['round'] as { id: string }).id;
    assert.equal((await sell(op, roundId)).status, 201);
    assert.equal((await t.send('POST', `/subscriptions/operators/${op.user.id}/suspend`, boss, { reason: 'test', expectedVersion: 1, pin: PIN })).status, 200);
    assert.deepEqual(refusal(await sell(op, roundId)), [403, 'subscription_suspended']);
    // A round is live, but the refusal comes first: the check runs before the live-round check.
    assert.deepEqual(refusal(await t.send('POST', '/rounds', op, { drawMode: 'manual-server' })), [403, 'subscription_suspended']);
    assert.equal((await mine()).status, 'suspended');
    await selectPatterns(f, { auditSecret: t.cfg.auditSecret, roundId });
    const start = await t.send('POST', `/rounds/${roundId}/start`, op);
    assert.equal(start.status, 200, start.text);
    assert.equal((start.json['round'] as { state: string }).state, 'drawing');
    await f.pool.end();
  });

  pgTest('the role comes from the session only: a role in the body is refused as an unknown field', async () => {
    const f = await db.fresh({ poolMax: 3 });
    const { t, op, gate } = await world(f);
    await gate(true);
    const r = await t.send('POST', '/rounds', op, { drawMode: 'manual-server', role: 'main_admin' });
    assert.deepEqual(refusal(r), [400, 'unknown_field']);
    await f.pool.end();
  });
});
