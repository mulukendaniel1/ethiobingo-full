// P5-C: the winning pattern routes through the real app (test/helpers/httpAccess.ts) on a real PostgreSQL test schema.
//   GET  /patterns                   dashboard.view: operator and main admin, no fresh check, no PIN
//   GET  /rounds/:roundId/patterns   dashboard.view; `previous` only in a main admin's answer (C-2)
//   POST /rounds/:roundId/patterns   round.patterns.set: main admin only, fresh check, PIN
// Validation comes before the PIN check, so a malformed request never spends a PIN attempt. No PIN or PIN hash leaves the service.
import { describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { PATTERN_IDS } from '../src/domain/patterns.ts';
import { useGameFixture } from './helpers/gameFixture.ts';
import { TestDb, pgConfigured, pgTest, type FreshSchema } from './helpers/pgTestDb.ts';
import { buildAccessApp, PATTERN_ROUTES, type Account } from './helpers/httpAccess.ts';

const PIN = '482916';
const SELECTION_FIELDS = ['roundId', 'roundNumber', 'revision', 'patterns', 'setBy', 'setAt', 'locked'];

describe('winning pattern routes against a real PostgreSQL test database', () => {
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

  // A main admin with a PIN, an allowlisted operator, an active deck, an approved commission and one selling round.
  async function world(f: FreshSchema) {
    const t = buildAccessApp(f.pool, { sales: { countActiveSales: async () => 1 } });
    await useGameFixture(f, { auditSecret: t.cfg.auditSecret });
    const boss = t.account({ isMainAdmin: true });
    const op = t.account({ isMainAdmin: false });
    assert.equal((await t.send('POST', '/pin', boss, { newPin: PIN })).status, 201);
    assert.equal((await t.send('POST', '/operators', boss, { userId: op.user.id, pin: PIN })).status, 201);
    assert.equal((await t.send('PATCH', '/settings/operator_commission_bp', boss, { value: 1500, expectedVersion: 0, pin: PIN })).status, 200);
    const newRound = async (drawMode = 'auto') => {
      const r = await t.send('POST', '/rounds', op, { drawMode });
      assert.equal(r.status, 201, r.text);
      return String((r.json['round'] as Record<string, unknown>)['id']);
    };
    const roundId = await newRound();
    const save = (who: Account, body: Record<string, unknown> = {}, id = roundId) =>
      t.send('POST', `/rounds/${id}/patterns`, who, { patterns: ['corners', 'row1'], expectedRevision: 0, clientRequestId: 'pat-req-0001', pin: PIN, ...body });
    const read = (who: Account, id = roundId) => t.send('GET', `/rounds/${id}/patterns`, who);
    return { t, boss, op, roundId, newRound, save, read };
  }

  pgTest('without a session every pattern route is 401 and the database is never written', async () => {
    const f = await db.fresh({ poolMax: 2 });
    const t = buildAccessApp(f.pool);
    for (const [m, p, body] of PATTERN_ROUTES) {
      const r = await t.send(m, p, null, body);
      assert.equal(r.status, 401, `${m} ${p}`);
    }
    assert.equal(await count(f, 'physical_round_patterns'), 0);
    assert.equal(await count(f, 'physical_audit'), 0);
    await f.pool.end();
  });

  pgTest('GET /patterns: the 13 patterns for an operator and a main admin, with labels, positions and the numbers needed', async () => {
    const f = await db.fresh({ poolMax: 3 });
    const { t, boss, op } = await world(f);
    for (const who of [op, boss]) {
      const r = await t.send('GET', '/patterns', who);
      assert.equal(r.status, 200, r.text);
      const list = r.json['patterns'] as Array<Record<string, unknown>>;
      assert.deepEqual(list.map((p) => p['id']), [...PATTERN_IDS]);
      assert.deepEqual(Object.keys(list[0]!), ['id', 'label', 'positions', 'numbersNeeded']);
      assert.deepEqual(list.find((p) => p['id'] === 'row3'), { id: 'row3', label: 'Row 3', positions: [10, 11, 12, 13, 14], numbersNeeded: 4 });
    }
    await f.pool.end();
  });

  pgTest('POST: 201 revision 1 in canonical order and one round.patterns.set record; a repeat replays (200); GET shows it', async () => {
    const f = await db.fresh({ poolMax: 3 });
    const { boss, op, roundId, save, read } = await world(f);
    const r = await save(boss);
    assert.equal(r.status, 201, r.text);
    assert.deepEqual(Object.keys(r.json), ['replayed', ...SELECTION_FIELDS]);
    assert.deepEqual([r.json['replayed'], r.json['roundId'], r.json['revision'], r.json['patterns'], r.json['setBy'], r.json['locked']], [false, roundId, 1, ['row1', 'corners'], boss.user.id, false]);
    assert.equal(await audits(f, 'round.patterns.set'), 1);
    const again = await save(boss);
    assert.deepEqual([again.status, again.json['replayed'], again.json['revision']], [200, true, 1]);
    assert.equal(await audits(f, 'round.patterns.set'), 1, 'a repeat writes no second record');
    for (const who of [op, boss]) {
      const g = await read(who);
      assert.equal(g.status, 200);
      assert.deepEqual([g.json['revision'], g.json['patterns']], [1, ['row1', 'corners']]);
    }
    const next = await save(boss, { patterns: ['diag1'], expectedRevision: 1, clientRequestId: 'pat-req-0002' });
    assert.deepEqual([next.status, next.json['revision'], next.json['patterns']], [201, 2, ['diag1']]);
    await f.pool.end();
  });

  pgTest('C-2: `previous` is in a main admin\'s GET only; an operator\'s answer has the same selection and no previous key at all', async () => {
    const f = await db.fresh({ poolMax: 3 });
    const { t, boss, op, roundId, newRound, save, read } = await world(f);
    const first = await read(boss);
    assert.deepEqual(Object.keys(first.json), [...SELECTION_FIELDS, 'previous']);
    assert.equal(first.json['previous'], null, 'no earlier round');
    assert.equal((await save(boss, { patterns: ['colB', 'diag2'] })).status, 201);
    assert.equal((await t.send('POST', `/rounds/${roundId}/cancel`, boss, { reason: 'test', pin: PIN })).status, 200);
    const second = await newRound();
    const adminView = await read(boss, second);
    assert.equal(adminView.status, 200);
    assert.deepEqual(adminView.json['previous'], { roundNumber: 1, patterns: ['colB', 'diag2'] });
    assert.deepEqual([adminView.json['revision'], adminView.json['patterns']], [0, []], 'never copied into the new round');
    const opView = await read(op, second);
    assert.equal(opView.status, 200);
    assert.deepEqual(Object.keys(opView.json), SELECTION_FIELDS);
    assert.equal('previous' in opView.json, false);
    assert.doesNotMatch(opView.text, /previous|colB|diag2/);
    const { previous: _p, ...rest } = adminView.json;
    assert.deepEqual(opView.json, rest, 'the same saved selection');
    assert.equal(await count(f, 'physical_round_patterns'), 1, 'reads write nothing');
    await f.pool.end();
  });

  pgTest('X6 (C-2): rounds 1 and 2 saved differently, round 3 selling: previous = round 2 for the main admin only; the operator gets none, before and after round 3 is saved', async () => {
    const f = await db.fresh({ poolMax: 3 });
    const { t, boss, op, roundId, newRound, save, read } = await world(f);
    const cancel = async (id: string) => assert.equal((await t.send('POST', `/rounds/${id}/cancel`, boss, { reason: 'test', pin: PIN })).status, 200);
    assert.equal((await save(boss, { patterns: ['row2', 'row3'], clientRequestId: 'pat-x6-round-1' })).status, 201);
    await cancel(roundId);
    const r2 = await newRound();
    assert.equal((await save(boss, { patterns: ['colB', 'diag2'], clientRequestId: 'pat-x6-round-2' }, r2)).status, 201);
    await cancel(r2);
    const r3 = await newRound();
    const round2Ids = /previous|colB|diag2/;

    const admin = await read(boss, r3);
    assert.equal(admin.status, 200);
    assert.deepEqual(admin.json['previous'], { roundNumber: 2, patterns: ['colB', 'diag2'] }, 'the latest earlier round with a selection');
    assert.deepEqual([admin.json['roundNumber'], admin.json['revision'], admin.json['patterns']], [3, 0, []]);
    const opBefore = await read(op, r3);
    assert.equal(opBefore.status, 200);
    assert.deepEqual(Object.keys(opBefore.json), SELECTION_FIELDS);
    assert.equal('previous' in opBefore.json, false, 'no previous key at all, not even null');
    assert.doesNotMatch(opBefore.text, round2Ids, 'the raw body holds neither the key nor round 2 pattern ids');

    assert.equal((await save(boss, { patterns: ['corners', 'row1'], clientRequestId: 'pat-x6-round-3' }, r3)).status, 201);
    const opAfter = await read(op, r3);
    assert.equal(opAfter.status, 200);
    assert.deepEqual([opAfter.json['revision'], opAfter.json['patterns']], [1, ['row1', 'corners']]);
    assert.deepEqual(Object.keys(opAfter.json), SELECTION_FIELDS);
    assert.equal('previous' in opAfter.json, false);
    assert.doesNotMatch(opAfter.text, round2Ids);
    const adminAfter = await read(boss, r3);
    assert.deepEqual(adminAfter.json['previous'], { roundNumber: 2, patterns: ['colB', 'diag2'] });
    const { previous: _p, ...rest } = adminAfter.json;
    assert.deepEqual(opAfter.json, rest, 'the same saved selection');
    await f.pool.end();
  });

  pgTest('another main admin reusing a request id gets 409 idempotency_conflict, without the original result', async () => {
    const f = await db.fresh({ poolMax: 3 });
    const { t, boss, save } = await world(f);
    const second = t.account({ isMainAdmin: true });
    assert.equal((await t.send('POST', '/pin', second, { newPin: PIN })).status, 201);
    assert.equal((await save(boss)).status, 201);
    const r = await save(second);
    assert.deepEqual([r.status, r.json['code']], [409, 'idempotency_conflict'], r.text);
    assert.equal(r.json['patterns'], undefined);
    assert.doesNotMatch(r.text, new RegExp(boss.user.id));
    const changed = await save(boss, { patterns: ['row5'] });
    assert.deepEqual([changed.status, changed.json['code']], [409, 'idempotency_conflict']);
    assert.equal(await audits(f, 'round.patterns.set'), 1);
    await f.pool.end();
  });

  pgTest('an operator is refused the save with 403 main_admin_required; nothing is written; no PIN attempt is spent', async () => {
    const f = await db.fresh({ poolMax: 3 });
    const { op, save } = await world(f);
    const r = await save(op);
    assert.deepEqual([r.status, r.json['code']], [403, 'main_admin_required']);
    assert.equal(await count(f, 'physical_round_patterns'), 0);
    assert.equal(await audits(f, 'pin.failed'), 0);
    await f.pool.end();
  });

  pgTest('PIN: missing 403 pin_required (not counted), wrong 403 pin_rejected (counted), not set 403 pin_not_set; nothing saved', async () => {
    const f = await db.fresh({ poolMax: 3 });
    const { t, boss, roundId, save } = await world(f);
    const { pin: _pin, ...noPin } = { patterns: ['row1'], expectedRevision: 0, clientRequestId: 'pat-req-0001', pin: PIN };
    assert.equal((await t.send('POST', `/rounds/${roundId}/patterns`, boss, noPin)).json['code'], 'pin_required');
    const wrong = await save(boss, { pin: '000001' });
    assert.deepEqual([wrong.status, wrong.json['code']], [403, 'pin_rejected']);
    assert.equal(await audits(f, 'pin.failed'), 1, 'the missing PIN was not an attempt');
    const other = t.account({ isMainAdmin: true }); // a main admin without a PIN
    const none = await save(other);
    assert.deepEqual([none.status, none.json['code']], [403, 'pin_not_set']);
    assert.equal(await count(f, 'physical_round_patterns'), 0);
    await f.pool.end();
  });

  pgTest('validation comes before the PIN: bad patterns, revision, request id, round id or an extra field spend no PIN attempt', async () => {
    const f = await db.fresh({ poolMax: 3 });
    const { boss, save } = await world(f);
    const cases: Array<[Record<string, unknown>, string | null]> = [
      [{ patterns: [] }, 'empty'], [{ patterns: ['row1', 'row1'] }, 'duplicate'], [{ patterns: ['row9'] }, 'unknown'], [{ patterns: 'row1' }, 'not_a_list'],
      [{ patterns: [7] }, 'not_a_string'], [{ patterns: [...PATTERN_IDS, 'row1'] }, 'too_many'],
      [{ expectedRevision: -1 }, 'invalid'], [{ expectedRevision: '0' }, 'invalid'], [{ clientRequestId: 'short' }, 'invalid'], [{ extra: 1 }, null],
    ];
    for (const [over, reason] of cases) {
      const r = await save(boss, { ...over, pin: '000001' });
      assert.ok(r.status === 400 || r.status === 422, `${JSON.stringify(over)}: ${r.status} ${r.text}`);
      if (reason !== null) assert.equal(r.json['reason'], reason, JSON.stringify(over));
    }
    for (const id of ['r%201', 'x'.repeat(65)]) {
      const r = await save(boss, { pin: '000001' }, id);
      assert.ok(r.status === 400 || r.status === 422, `${id}: ${r.status} ${r.text}`);
    }
    assert.equal(await audits(f, 'pin.failed'), 0, 'no PIN attempt was spent');
    assert.equal(await count(f, 'physical_round_patterns'), 0);
    await f.pool.end();
  });

  pgTest('the start needs patterns (409 patterns_not_set); then it starts with drawIntervalMs; after it a save is 409 patterns_locked', async () => {
    const f = await db.fresh({ poolMax: 3 });
    const { t, boss, op, roundId, save, read } = await world(f);
    const refused = await t.send('POST', `/rounds/${roundId}/start`, op);
    assert.deepEqual([refused.status, refused.json['code']], [409, 'patterns_not_set'], refused.text);
    assert.equal((await save(boss)).status, 201);
    const stale = await save(boss, { patterns: ['row2'], clientRequestId: 'pat-req-0002' });
    assert.deepEqual([stale.status, stale.json['code']], [409, 'version_conflict']);
    const started = await t.send('POST', `/rounds/${roundId}/start`, op);
    assert.equal(started.status, 200, started.text);
    const round = started.json['round'] as Record<string, unknown>;
    assert.deepEqual([round['state'], round['drawIntervalMs']], ['drawing', 2000]);
    const got = await t.send('GET', `/rounds/${roundId}`, op);
    assert.equal((got.json['round'] as Record<string, unknown>)['drawIntervalMs'], 2000);
    const locked = await save(boss, { patterns: ['row2'], expectedRevision: 1, clientRequestId: 'pat-req-0003' });
    assert.deepEqual([locked.status, locked.json['code']], [409, 'patterns_locked']);
    assert.equal((await read(op)).json['locked'], true);
    const replay = await save(boss);
    assert.deepEqual([replay.status, replay.json['replayed'], replay.json['locked']], [200, true, true]);
    const unknown = await save(boss, { clientRequestId: 'pat-req-0004' }, 'no-such-round');
    assert.deepEqual([unknown.status, unknown.json['code']], [404, 'round_not_found']);
    assert.deepEqual([(await read(op, 'no-such-round')).status], [404]);
    await f.pool.end();
  });

  pgTest('the fresh check: a main admin demoted in the online system is refused the save at once', async () => {
    const f = await db.fresh({ poolMax: 3 });
    const { t, boss, save } = await world(f);
    await t.send('GET', '/session', boss);
    t.changeUser(boss, { isMainAdmin: false });
    assert.equal((await save(boss)).status, 403);
    assert.equal(await count(f, 'physical_round_patterns'), 0);
    await f.pool.end();
  });

  pgTest('no PIN, PIN hash or secret in any response, log line or audit payload of the pattern routes', async () => {
    const f = await db.fresh({ poolMax: 3 });
    const { t, boss, op, save, read } = await world(f);
    await save(boss);
    await save(boss, { pin: '000001', clientRequestId: 'pat-req-0002', expectedRevision: 1 });
    await read(boss);
    await read(op);
    await t.send('GET', '/patterns', boss);
    const hashes = (await f.pool.query(`SELECT pin_hash FROM physical_operator_pins`)).rows.map((r) => String(r['pin_hash']));
    const payloads = (await f.pool.query(`SELECT payload FROM physical_audit`)).rows.map((r) => String(r['payload'])).join('\n');
    for (const text of [...t.responses, ...t.logs, payloads]) {
      assert.ok(!text.includes(PIN) && !text.includes('000001'), 'no PIN');
      for (const h of hashes) assert.ok(!text.includes(h), 'no PIN hash');
    }
    await f.pool.end();
  });
});
