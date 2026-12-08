// B2: PATCH /subscriptions/gate { enabled, expectedVersion, pin } through the real app (test/helpers/httpAccess.ts) on a real
// PostgreSQL test schema (physical*_test on port 5434 only). subscription.gate.change: main admin only, the fresh online check, the PIN.
// Order: access -> body -> values -> PIN -> work, so a malformed request never spends a PIN attempt. No refusal changes the gate.
// After a change, POST /rounds and POST /rounds/:id/sales decide on it at once (B1); the payment pages stay open.
import { describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { TestDb, pgConfigured, pgTest, type FreshSchema } from './helpers/pgTestDb.ts';
import { buildAccessApp } from './helpers/httpAccess.ts';
import { useGameFixture } from './helpers/gameFixture.ts';

const PIN = '482916';

describe('B2 subscription gate through the HTTP routes against a real PostgreSQL test database', () => {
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
    const stranger = t.account({ isMainAdmin: false });
    assert.equal((await t.send('POST', '/pin', boss, { newPin: PIN })).status, 201);
    assert.equal((await t.send('POST', '/operators', boss, { userId: op.user.id, pin: PIN })).status, 201);
    const one = async (sql: string) => (await f.pool.query(sql)).rows[0] as Record<string, unknown>;
    const gateRow = () => one('SELECT gate_enabled, version FROM physical_subscription_config');
    const gateRecords = async () => Number((await one(`SELECT count(*)::int AS n FROM physical_audit WHERE action = 'subscription.gate.changed'`))['n']);
    const pinFailures = async () => Number((await one(`SELECT count(*)::int AS n FROM physical_audit WHERE action = 'pin.failed'`))['n']);
    const gate = (who: typeof boss | null, body: Record<string, unknown>) => t.send('PATCH', '/subscriptions/gate', who, body);
    return { t, boss, op, stranger, gateRow, gateRecords, pinFailures, gate };
  }

  const answer = (r: { status: number; json: Record<string, unknown> }) => [r.status, r.json['code']];

  pgTest('refusals: no session 401, an operator 403 main_admin_required, a stranger 403 not_operator, PIN missing, wrong and locked; the gate never changes', async () => {
    const f = await db.fresh({ poolMax: 3 });
    const { boss, op, stranger, gateRow, gateRecords, pinFailures, gate } = await world(f);
    const body = { enabled: true, expectedVersion: 1, pin: PIN };
    assert.equal((await gate(null, body)).status, 401);
    assert.deepEqual(answer(await gate(op, body)), [403, 'main_admin_required'], 'an operator, even with a PIN');
    assert.deepEqual(answer(await gate(stranger, body)), [403, 'not_operator']);
    assert.deepEqual(answer(await gate(boss, { enabled: true, expectedVersion: 1 })), [403, 'pin_required']);
    assert.equal(await pinFailures(), 0, 'a missing PIN is not an attempt');
    assert.deepEqual(answer(await gate(boss, { ...body, pin: '000001' })), [403, 'pin_rejected']);
    assert.equal(await pinFailures(), 1, 'a wrong PIN is audited as pin.failed');
    for (let i = 0; i < 3; i += 1) assert.deepEqual(answer(await gate(boss, { ...body, pin: '000001' })), [403, 'pin_rejected']);
    assert.deepEqual(answer(await gate(boss, { ...body, pin: '000001' })), [403, 'pin_locked']);
    assert.deepEqual(answer(await gate(boss, body)), [403, 'pin_locked'], 'the right PIN is refused while locked');
    assert.deepEqual(await gateRow(), { gate_enabled: false, version: 1 });
    assert.equal(await gateRecords(), 0);
    await f.pool.end();
  });

  pgTest('bad input is 400 before the PIN (no attempt spent): a string, a missing version, an unknown field such as a role', async () => {
    const f = await db.fresh({ poolMax: 3 });
    const { boss, gateRow, pinFailures, gate } = await world(f);
    for (const [b, code] of [
      [{ enabled: 'true', expectedVersion: 1, pin: '000001' }, 'invalid_input'],
      [{ enabled: 1, expectedVersion: 1, pin: '000001' }, 'invalid_input'],
      [{ enabled: true, pin: '000001' }, 'invalid_input'],
      [{ enabled: true, expectedVersion: 0, pin: '000001' }, 'invalid_input'],
      [{ enabled: true, expectedVersion: 1, pin: '000001', role: 'main_admin' }, 'unknown_field'],
    ] as const) {
      assert.deepEqual(answer(await gate(boss, b)), [400, code], JSON.stringify(b));
    }
    assert.equal(await pinFailures(), 0);
    assert.deepEqual(await gateRow(), { gate_enabled: false, version: 1 });
    await f.pool.end();
  });

  pgTest('enable and disable: 200 with the gate; GET /subscriptions shows it; same value 400 unchanged and stale 409, neither recorded', async () => {
    const f = await db.fresh({ poolMax: 3 });
    const { t, boss, gateRow, gateRecords, gate } = await world(f);
    const on = await gate(boss, { enabled: true, expectedVersion: 1, pin: PIN });
    assert.equal(on.status, 200, on.text);
    assert.deepEqual(Object.keys(on.json['gate'] as object).sort(), ['enabled', 'updatedAt', 'updatedBy', 'version']);
    assert.deepEqual([(on.json['gate'] as Record<string, unknown>)['enabled'], (on.json['gate'] as Record<string, unknown>)['version']], [true, 2]);
    assert.deepEqual(((await t.send('GET', '/subscriptions', boss)).json['gate'] as Record<string, unknown>)['enabled'], true);
    const same = await gate(boss, { enabled: true, expectedVersion: 2, pin: PIN });
    assert.deepEqual([same.status, same.json['code'], same.json['reason']], [400, 'invalid_input', 'unchanged']);
    assert.deepEqual(answer(await gate(boss, { enabled: false, expectedVersion: 1, pin: PIN })), [409, 'version_conflict']);
    assert.equal(await gateRecords(), 1);
    const off = await gate(boss, { enabled: false, expectedVersion: 2, pin: PIN });
    assert.equal(off.status, 200, off.text);
    assert.deepEqual(await gateRow(), { gate_enabled: false, version: 3 });
    assert.equal(await gateRecords(), 2);
    const history = (await t.send('GET', '/subscriptions/history', boss)).json['records'] as { action: string; payload: unknown }[];
    assert.deepEqual(history.filter((r) => r.action === 'subscription.gate.changed').map((r) => r.payload), [
      { enabled: false, previous: true, version: 3 },
      { enabled: true, previous: false, version: 2 },
    ]);
    await f.pool.end();
  });

  pgTest('enforcement after each HTTP change: an operator without a subscription is refused only while it is on; the payment pages stay open', async () => {
    const f = await db.fresh({ poolMax: 3 });
    const { t, boss, op, gate } = await world(f);
    assert.equal((await t.send('PATCH', '/settings/operator_commission_bp', boss, { value: 1500, expectedVersion: 0, pin: PIN })).status, 200);
    assert.equal((await t.send('PATCH', '/subscriptions/plans/7d', boss, { priceSantim: 10_000, active: true, expectedVersion: 1, pin: PIN })).status, 200);
    assert.equal((await t.send('POST', '/cartelas', boss, { list: '1-30' })).status, 201);
    const live = await t.send('POST', '/rounds', boss, { drawMode: 'manual-server' });
    assert.equal(live.status, 201, live.text);
    const roundId = (live.json['round'] as { id: string }).id;
    let cartela = 1;
    const sell = () => t.send('POST', `/rounds/${roundId}/sales`, op, { cartela: cartela++, playerLabel: 'Abebe', clientRequestId: `req-${cartela}-abcdefgh` });
    assert.equal((await sell()).status, 201, 'off: sold');
    assert.equal((await gate(boss, { enabled: true, expectedVersion: 1, pin: PIN })).status, 200);
    assert.deepEqual(answer(await sell()), [403, 'subscription_inactive'], 'on: refused');
    assert.deepEqual(answer(await t.send('POST', '/rounds', op, { drawMode: 'manual-server' })), [403, 'subscription_inactive']);
    assert.equal((await t.send('GET', '/subscriptions/mine', op)).status, 200, 'the subscription page stays open');
    assert.equal((await t.send('POST', '/subscriptions/payments', op, { plan: '7d', provider: 'cash', priceSantim: 10_000 })).status, 201, 'a payment request stays open');
    assert.equal((await t.send('GET', '/dashboard', op)).status, 200, 'the session is not ended');
    assert.equal((await gate(boss, { enabled: false, expectedVersion: 2, pin: PIN })).status, 200);
    assert.equal((await sell()).status, 201, 'off again: sold');
    await f.pool.end();
  });
});
