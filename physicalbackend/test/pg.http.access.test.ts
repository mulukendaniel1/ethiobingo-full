// Operator dashboard B2 against a real PostgreSQL test database: the access routes through the real app (createApp + plugin) with
// app.handle(). Roles come only from the verified identity and the allowlist; fresh checks reach the admin API; PINs guard the
// protected actions; and no response, log line or audit record ever holds a PIN, a hash or the audit secret.
import { describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { actionsFor } from '../src/domain/permissions.ts';
import { TestDb, pgConfigured, pgTest, type FreshSchema } from './helpers/pgTestDb.ts';
import { buildAccessApp, ORIGIN, type Account } from './helpers/httpAccess.ts';

let db: TestDb;
const one = async (f: FreshSchema, sql: string) => (await f.pool.query(sql)).rows[0]?.['v'];

describe('operator dashboard B2 routes against a real PostgreSQL test database', () => {
  before(async () => {
    if (pgConfigured) db = await TestDb.open();
  });
  after(async () => {
    await db?.close();
  });

  // A main admin with a PIN, and an allowlisted operator.
  async function world(f: FreshSchema) {
    const t = buildAccessApp(f.pool);
    const boss = t.account({ isMainAdmin: true });
    const op = t.account({ isMainAdmin: false });
    assert.equal((await t.send('POST', '/pin', boss, { newPin: '482916' })).status, 201);
    assert.equal((await t.send('POST', '/operators', boss, { userId: op.user.id, pin: '482916' })).status, 201);
    return { t, boss, op };
  }
  const audits = async (f: FreshSchema, action: string) => Number(await one(f, `SELECT count(*)::int AS v FROM physical_audit WHERE action = '${action}'`));

  pgTest('an authenticated account that is not on the allowlist gets 403 not_operator on every route, and nothing is written', async () => {
    const f = await db.fresh({ poolMax: 3 });
    const t = buildAccessApp(f.pool);
    const stranger = t.account({ isMainAdmin: false });
    for (const [method, path, b] of [
      ['GET', '/session'], ['GET', '/pin'], ['POST', '/pin', { newPin: '482916' }], ['GET', '/settings'], ['GET', '/operators'],
      ['POST', '/operators', { userId: stranger.user.id, pin: '482916' }], ['PATCH', '/settings/auto_draw_interval_ms', { value: 5000, expectedVersion: 0, pin: '482916' }],
    ] as const) {
      const r = await t.send(method, path, stranger, b);
      assert.equal(r.status, 403, `${method} ${path}`);
      assert.deepEqual(r.json, { error: 'This account is not a physical bingo operator', code: 'not_operator' });
    }
    assert.equal(Number(await one(f, `SELECT count(*)::int AS v FROM physical_audit`)), 0);
    await f.pool.end();
  });

  pgTest('/session reports the role the server decided; client-supplied roles in the body, query or headers change nothing', async () => {
    const f = await db.fresh({ poolMax: 3 });
    const { t, boss, op } = await world(f);
    const s = await t.send('GET', '/session', op);
    assert.equal(s.status, 200);
    assert.deepEqual(s.json, { userId: op.user.id, isMainAdmin: false, role: 'operator', actions: [...actionsFor('operator')], pinSet: false });
    assert.deepEqual((await t.send('GET', '/session', boss)).json['role'], 'main_admin');
    // An operator claiming to be a main admin.
    const tries = [
      await t.send('GET', '/operators?role=main_admin&isMainAdmin=true', op),
      await t.send('GET', '/operators', op, undefined, { 'X-Role': 'main_admin', 'X-Is-Main-Admin': 'true', 'X-User-Id': boss.user.id }),
      await t.send('POST', '/operators', op, { userId: 'op-9', pin: '482916', role: 'main_admin' }),
      await t.send('POST', '/operators', op, { userId: 'op-9', pin: '482916', isMainAdmin: true }),
      await t.send('POST', '/operators', op, { userId: 'op-9', pin: '482916' }),
      await t.send('PATCH', '/settings/operator_commission_bp', op, { value: 4000, expectedVersion: 0, pin: '482916', actorId: boss.user.id }),
    ];
    assert.deepEqual(tries.map((r) => [r.status, r.json['code']]), [
      [403, 'main_admin_required'], [403, 'main_admin_required'], [403, 'main_admin_required'], [403, 'main_admin_required'],
      [403, 'main_admin_required'], [403, 'main_admin_required'],
    ], 'the role check comes before the body is even read');
    assert.equal(await t.operators.isOperator('op-9'), false);
    assert.equal((await t.send('GET', '/session', op, undefined, { 'X-Role': 'main_admin' })).json['role'], 'operator');
    await f.pool.end();
  });

  pgTest('a main admin with an unknown body field is refused with 400 before any change', async () => {
    const f = await db.fresh({ poolMax: 3 });
    const { t, boss } = await world(f);
    const r = await t.send('POST', '/operators', boss, { userId: 'op-9', pin: '482916', role: 'operator' });
    assert.deepEqual([r.status, r.json['code'], r.json['field']], [400, 'unknown_field', 'role']);
    assert.equal(await t.operators.isOperator('op-9'), false);
    await f.pool.end();
  });

  pgTest('fresh checks: main-admin routes ask the admin API on every request; ordinary routes use the 30 s cache', async () => {
    const f = await db.fresh({ poolMax: 3 });
    const { t, boss, op } = await world(f);
    let before = t.calls.length;
    await t.send('GET', '/session', op);
    await t.send('GET', '/session', op);
    await t.send('GET', '/settings', op);
    assert.ok(t.calls.length - before <= 1, 'cached identity for ordinary routes');
    before = t.calls.length;
    for (let i = 0; i < 3; i += 1) assert.equal((await t.send('GET', '/operators', boss)).status, 200);
    assert.equal(t.calls.length - before, 3, 'one admin API call per main-admin request');
    // The online system demotes the main admin: the very next main-admin request is refused, though the cache still says otherwise.
    await t.send('GET', '/session', boss);
    t.changeUser(boss, { isMainAdmin: false });
    const r = await t.send('GET', '/operators', boss);
    assert.deepEqual([r.status, r.json['code']], [403, 'not_operator']);
    await f.pool.end();
  });

  pgTest('the allowlist is read on every request: a removed operator is refused at once, a re-added one is accepted', async () => {
    const f = await db.fresh({ poolMax: 3 });
    const { t, boss, op } = await world(f);
    assert.equal((await t.send('GET', '/session', op)).status, 200);
    const rm = await t.send('POST', `/operators/${op.user.id}/remove`, boss, { pin: '482916' });
    assert.deepEqual([rm.status, rm.json], [200, { removed: true }]);
    assert.deepEqual((await t.send('GET', '/session', op)).json['code'], 'not_operator');
    assert.equal((await t.send('POST', '/operators', boss, { userId: op.user.id, pin: '482916' })).status, 201);
    assert.equal((await t.send('GET', '/session', op)).status, 200);
    const list = await t.send('GET', '/operators', boss);
    assert.deepEqual((list.json['operators'] as Array<Record<string, unknown>>).map((o) => [o['userId'], o['addedBy']]), [[op.user.id, boss.user.id]]);
    assert.equal(await audits(f, 'operator.added'), 2);
    assert.equal(await audits(f, 'operator.removed'), 1);
    await f.pool.end();
  });

  pgTest('PIN-protected routes: no PIN 403 pin_required (not counted), PIN not set 403, wrong PIN 403 (counted, audited), right PIN works', async () => {
    const f = await db.fresh({ poolMax: 3 });
    const t = buildAccessApp(f.pool);
    const boss = t.account({ isMainAdmin: true });
    const add = (b: Record<string, unknown>) => t.send('POST', '/operators', boss, b);
    assert.deepEqual((await add({ userId: 'op-1' })).json['code'], 'pin_required');
    assert.deepEqual((await add({ userId: 'op-1', pin: '' })).json['code'], 'pin_required');
    assert.deepEqual((await add({ userId: 'op-1', pin: '482916' })).json['code'], 'pin_not_set');
    assert.equal((await t.send('POST', '/pin', boss, { newPin: '482916' })).status, 201);
    const again = await t.send('POST', '/pin', boss, { newPin: '590341' });
    assert.deepEqual([again.status, again.json['code']], [409, 'pin_already_set']);
    const wrong = await add({ userId: 'op-1', pin: '000001' });
    assert.deepEqual([wrong.status, wrong.json], [403, { error: 'wrong PIN', code: 'pin_rejected' }]);
    const badFormat = await add({ userId: 'op-1', pin: 482916 });
    assert.deepEqual([badFormat.status, badFormat.json['code']], [403, 'pin_rejected'], 'a malformed PIN is just a wrong PIN here');
    assert.equal(await t.operators.isOperator('op-1'), false);
    assert.equal((await add({ userId: 'op-1', pin: '482916' })).status, 201);
    assert.equal(await audits(f, 'pin.failed'), 2, 'missing PINs were not attempts');
    assert.equal(await audits(f, 'pin.verified'), 1);
    await f.pool.end();
  });

  pgTest('PIN lockout over HTTP: the 5th wrong PIN locks with Retry-After; the right PIN is refused while locked; the lock runs out', async () => {
    const f = await db.fresh({ poolMax: 3 });
    let now = 10_000_000;
    const t = buildAccessApp(f.pool, { now: () => now });
    const boss = t.account({ isMainAdmin: true });
    await t.send('POST', '/pin', boss, { newPin: '482916' });
    const patch = (pin: string) => t.send('PATCH', '/settings/auto_draw_interval_ms', boss, { value: 5000, expectedVersion: 0, pin });
    for (let i = 0; i < 4; i += 1) assert.equal((await patch('000001')).json['code'], 'pin_rejected');
    const locked = await patch('000001');
    assert.deepEqual([locked.status, locked.json['code'], locked.json['retryAfterMs'], locked.headers.get('retry-after')], [403, 'pin_locked', 900_000, '900']);
    assert.equal((await patch('482916')).json['code'], 'pin_locked');
    assert.equal((await t.send('POST', '/pin/change', boss, { currentPin: '482916', newPin: '590341' })).json['code'], 'pin_locked');
    now += 900_000;
    const ok = await patch('482916');
    assert.equal(ok.status, 200);
    assert.equal((ok.json['setting'] as Record<string, unknown>)['value'], 5000);
    await f.pool.end();
  });

  pgTest('PIN change and reset over HTTP; an operator cannot reset anyone, a main admin can', async () => {
    const f = await db.fresh({ poolMax: 3 });
    const { t, boss, op } = await world(f);
    assert.deepEqual((await t.send('GET', '/pin', op)).json, { set: false });
    assert.equal((await t.send('POST', '/pin', op, { newPin: '771204' })).status, 201);
    assert.deepEqual((await t.send('GET', '/pin', op)).json, { set: true });
    assert.equal((await t.send('POST', '/pin/change', op, { currentPin: '771204', newPin: '123456' })).json['code'], 'invalid_pin');
    assert.equal((await t.send('POST', '/pin/change', op, { currentPin: '771204', newPin: '305918' })).status, 200);
    const opReset = await t.send('POST', `/operators/${boss.user.id}/pin-reset`, op, { pin: '305918' });
    assert.deepEqual([opReset.status, opReset.json['code']], [403, 'main_admin_required']);
    assert.equal((await t.send('POST', `/operators/${op.user.id}/pin-reset`, boss, { pin: '482916' })).status, 200);
    assert.deepEqual((await t.send('GET', '/pin', op)).json, { set: false });
    const none = await t.send('POST', `/operators/${op.user.id}/pin-reset`, boss, { pin: '482916' });
    assert.deepEqual([none.status, none.json['code']], [403, 'pin_not_set']);
    await f.pool.end();
  });

  pgTest('settings over HTTP: anyone on the list reads; only a main admin with the PIN changes; versions and ranges enforced', async () => {
    const f = await db.fresh({ poolMax: 3 });
    const { t, boss, op } = await world(f);
    const list = await t.send('GET', '/settings', op);
    assert.deepEqual((list.json['settings'] as Array<Record<string, unknown>>).map((s) => [s['key'], s['value'], s['version']]), [
      ['operator_commission_bp', null, 0], ['auto_draw_interval_ms', 2000, 0],
    ]);
    const patch = (key: string, b: Record<string, unknown>) => t.send('PATCH', `/settings/${key}`, boss, { pin: '482916', ...b });
    const v1 = await patch('operator_commission_bp', { value: 2000, expectedVersion: 0 });
    assert.equal(v1.status, 200);
    assert.deepEqual([(v1.json['setting'] as Record<string, unknown>)['value'], (v1.json['setting'] as Record<string, unknown>)['version']], [2000, 1]);
    const results = [
      await patch('operator_commission_bp', { value: 2500, expectedVersion: 0 }),
      await patch('operator_commission_bp', { value: 5001, expectedVersion: 1 }),
      await patch('operator_commission_bp', { value: '2500', expectedVersion: 1 }),
      await patch('price', { value: 1000, expectedVersion: 0 }),
      await patch('operator_commission_bp', { expectedVersion: 1 }),
    ];
    assert.deepEqual(results.map((r) => [r.status, r.json['code'], r.json['field'] ?? null]), [
      [409, 'version_conflict', null], [400, 'invalid_input', 'value'], [400, 'invalid_input', 'value'], [400, 'invalid_input', 'key'], [400, 'invalid_input', 'value'],
    ]);
    assert.equal((await t.settings.get('operator_commission_bp')).value, 2000);
    await f.pool.end();
  });

  pgTest('invalid input over HTTP: wrong content type, bad JSON, too large, arrays, bad path ids; nothing is changed', async () => {
    const f = await db.fresh({ poolMax: 3 });
    const { t, boss } = await world(f);
    const before = Number(await one(f, `SELECT count(*)::int AS v FROM physical_audit`));
    const rs = [
      await t.send('POST', '/operators', boss, '{"userId":"op-9","pin":"482916"}', { 'Content-Type': 'text/plain' }),
      await t.send('POST', '/operators', boss, '{"userId":"op-9","pin":"4829'),
      await t.send('POST', '/operators', boss, JSON.stringify({ userId: 'op-9', pin: '482916', pad: 'x'.repeat(9000) })),
      await t.send('POST', '/operators', boss, '[{"userId":"op-9"}]'),
      await t.send('POST', '/operators', boss, { userId: 'has space', pin: '482916' }),
      await t.send('POST', '/operators/a%20b/remove', boss, { pin: '482916' }),
      await t.send('POST', `/operators/${'x'.repeat(65)}/remove`, boss, { pin: '482916' }),
    ];
    assert.deepEqual(rs.map((r) => [r.status, r.json['code']]), [
      [415, 'unsupported_media_type'], [400, 'invalid_json'], [413, 'body_too_large'], [400, 'invalid_body'], [400, 'invalid_parameter'],
      [400, 'invalid_parameter'], [400, 'invalid_parameter'],
    ]);
    for (const r of rs) assert.ok(!r.text.includes('4829'), r.text);
    // Every id is checked before the PIN: no request reached the PIN check, so nothing at all was written.
    assert.equal(Number(await one(f, `SELECT count(*)::int AS v FROM physical_audit`)) - before, 0);
    assert.equal(await audits(f, 'operator.added'), 1);
    await f.pool.end();
  });

  pgTest('no response, log line or audit record ever holds a PIN, a PIN hash, a salt or the audit secret; CORS answers the dashboard origin only', async () => {
    const f = await db.fresh({ poolMax: 3 });
    const { t, boss, op } = await world(f);
    await t.send('POST', '/pin', op, { newPin: '771204' });
    await t.send('POST', '/pin/change', op, { currentPin: '771204', newPin: '305918' });
    await t.send('POST', '/pin/change', op, { currentPin: '999990', newPin: '305919' });
    await t.send('PATCH', '/settings/auto_draw_interval_ms', boss, { value: 7000, expectedVersion: 0, pin: '482916' });
    await t.send('PATCH', '/settings/auto_draw_interval_ms', boss, { value: 7000, expectedVersion: 0, pin: '999991' });
    await t.send('GET', '/session', boss);
    await t.send('GET', '/operators', boss);
    const hashes = (await f.pool.query(`SELECT pin_hash FROM physical_operator_pins`)).rows.map((r) => String(r['pin_hash']));
    assert.equal(hashes.length, 2);
    const secrets = ['482916', '771204', '305918', '305919', '999990', '999991', t.cfg.auditSecret, ...hashes, ...hashes.map((h) => h.split('$')[4]!), ...hashes.map((h) => h.split('$')[5]!)];
    const auditText = String(await one(f, `SELECT string_agg(payload || action || actor_id, '|') AS v FROM physical_audit`));
    for (const s of secrets) {
      assert.ok(!t.responses.join('\n').includes(s), 'a response holds a secret');
      assert.ok(!t.logs.join('\n').includes(s), 'a log line holds a secret');
      assert.ok(!auditText.includes(s), 'an audit record holds a secret');
    }
    const pre = await t.app.handle(new Request('http://localhost/operators', { method: 'OPTIONS', headers: { Origin: ORIGIN, 'Access-Control-Request-Method': 'POST' } }));
    assert.equal(pre.headers.get('access-control-allow-origin'), ORIGIN);
    const evil = await t.app.handle(new Request('http://localhost/operators', { method: 'OPTIONS', headers: { Origin: 'http://evil.example', 'Access-Control-Request-Method': 'POST' } }));
    assert.notEqual(evil.headers.get('access-control-allow-origin'), 'http://evil.example');
    await f.pool.end();
  });

  pgTest('an online account id the physical side cannot use is never accepted: the authenticator answers 503 and nothing is written', async () => {
    const f = await db.fresh({ poolMax: 3 });
    const t = buildAccessApp(f.pool);
    const odd: Account = t.account({ id: 'has space', isMainAdmin: true });
    const r = await t.send('POST', '/pin', odd, { newPin: '482916' });
    assert.deepEqual([r.status, r.json], [503, { error: 'Authentication service unavailable' }]);
    assert.equal(Number(await one(f, `SELECT count(*)::int AS v FROM physical_audit`)), 0);
    await f.pool.end();
  });
});
