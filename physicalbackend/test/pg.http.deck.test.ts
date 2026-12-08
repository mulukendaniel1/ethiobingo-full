// P5-B1: the four card deck routes through the real app (test/helpers/httpAccess.ts) on a real PostgreSQL test schema.
//   GET  /decks, GET /decks/:deckId/cards   cartela.view: operator and main admin, no fresh check, no PIN
//   POST /decks, POST /decks/:deckId/activate  card.deck.manage: main admin only, fresh check, PIN
// Validation comes before the PIN check, so a malformed request never spends a PIN attempt. No PIN or PIN hash leaves the service.
import { describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { TestDb, pgConfigured, pgTest, type FreshSchema } from './helpers/pgTestDb.ts';
import { buildAccessApp, DECK_ROUTES, type Account } from './helpers/httpAccess.ts';

const PIN = '482916';
const DECK_FIELDS = ['id', 'label', 'status', 'cardCount', 'deckHash', 'createdAt', 'createdBy', 'activatedAt', 'retiredAt'];
const CARD_FIELDS = ['deckId', 'number', 'code', 'cells', 'grid', 'fingerprint'];

describe('card deck routes against a real PostgreSQL test database', () => {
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

  // A main admin with a PIN and an allowlisted operator.
  async function world(f: FreshSchema) {
    const t = buildAccessApp(f.pool);
    const boss = t.account({ isMainAdmin: true });
    const op = t.account({ isMainAdmin: false });
    assert.equal((await t.send('POST', '/pin', boss, { newPin: PIN })).status, 201);
    assert.equal((await t.send('POST', '/operators', boss, { userId: op.user.id, pin: PIN })).status, 201);
    const create = (who: Account, body: Record<string, unknown> = { clientRequestId: 'deck-create-01', pin: PIN }) => t.send('POST', '/decks', who, body);
    const activate = (who: Account, id: number | string, body: Record<string, unknown> = { clientRequestId: 'deck-activate-01', pin: PIN }) =>
      t.send('POST', `/decks/${id}/activate`, who, body);
    return { t, boss, op, create, activate };
  }

  pgTest('without a session every deck route is 401 and the database is never written', async () => {
    const f = await db.fresh({ poolMax: 2 });
    const t = buildAccessApp(f.pool);
    for (const [m, p, body] of DECK_ROUTES) {
      const r = await t.send(m, p, null, body);
      assert.equal(r.status, 401, `${m} ${p}`);
    }
    assert.equal(await count(f, 'physical_card_decks'), 0);
    assert.equal(await count(f, 'physical_audit'), 0);
    await f.pool.end();
  });

  pgTest('POST /decks: 201 with the new pending deck D1 of 400 cards and exactly one card.deck.created record; a repeat replays (200)', async () => {
    const f = await db.fresh({ poolMax: 3 });
    const { create, boss } = await world(f);
    const r = await create(boss);
    assert.equal(r.status, 201, r.text);
    assert.equal(r.json['replayed'], false);
    const deck = r.json['deck'] as Record<string, unknown>;
    assert.deepEqual(Object.keys(deck), DECK_FIELDS);
    assert.deepEqual([deck['id'], deck['label'], deck['status'], deck['cardCount'], deck['createdBy'], deck['activatedAt']], [1, 'D1', 'pending', 400, boss.user.id, null]);
    assert.match(String(deck['deckHash']), /^[0-9a-f]{64}$/);
    assert.equal(await count(f, 'physical_cards'), 400);
    assert.equal(await audits(f, 'card.deck.created'), 1);
    const again = await create(boss);
    assert.deepEqual([again.status, again.json['replayed'], (again.json['deck'] as Record<string, unknown>)['id']], [200, true, 1]);
    assert.equal(await audits(f, 'card.deck.created'), 1, 'a repeat writes no second record');
    const other = await create(boss, { clientRequestId: 'deck-create-02', pin: PIN });
    assert.deepEqual([other.status, other.json['code']], [409, 'deck_pending_activation']);
    await f.pool.end();
  });

  pgTest('POST /decks/:deckId/activate: 200, the deck becomes active, one card.deck.activated record; repeat replays; GET /decks shows it', async () => {
    const f = await db.fresh({ poolMax: 3 });
    const { t, create, activate, boss, op } = await world(f);
    assert.equal((await create(boss)).status, 201);
    const r = await activate(boss, 1);
    assert.equal(r.status, 200, r.text);
    assert.deepEqual([r.json['replayed'], r.json['previousDeckId'], (r.json['deck'] as Record<string, unknown>)['status']], [false, null, 'active']);
    assert.equal(await audits(f, 'card.deck.activated'), 1);
    const again = await activate(boss, 1);
    assert.deepEqual([again.status, again.json['replayed'], again.json['previousDeckId']], [200, true, null]);
    assert.equal(await audits(f, 'card.deck.activated'), 1);
    const twice = await activate(boss, 1, { clientRequestId: 'deck-activate-02', pin: PIN });
    assert.deepEqual([twice.status, twice.json['code']], [409, 'deck_already_active']);
    const missing = await activate(boss, 9, { clientRequestId: 'deck-activate-03', pin: PIN });
    assert.deepEqual([missing.status, missing.json['code']], [404, 'deck_not_found']);
    for (const who of [op, boss]) {
      const list = await t.send('GET', '/decks', who);
      assert.equal(list.status, 200);
      assert.equal(list.json['activeDeckId'], 1);
      assert.deepEqual((list.json['decks'] as Array<Record<string, unknown>>).map((d) => [d['id'], d['status']]), [[1, 'active']]);
    }
    // a live round blocks the next activation
    assert.equal((await t.send('PATCH', '/settings/operator_commission_bp', boss, { value: 1500, expectedVersion: 0, pin: PIN })).status, 200);
    assert.equal((await t.send('POST', '/rounds', op, { drawMode: 'auto' })).status, 201);
    assert.equal((await create(boss, { clientRequestId: 'deck-create-02', pin: PIN })).status, 201);
    const live = await activate(boss, 2, { clientRequestId: 'deck-activate-04', pin: PIN });
    assert.deepEqual([live.status, live.json['code']], [409, 'deck_round_live']);
    await f.pool.end();
  });

  pgTest('repeats answer with the original result (previousDeckId too); another main admin reusing a request id gets 409 idempotency_conflict', async () => {
    const f = await db.fresh({ poolMax: 3 });
    const { t, create, activate, boss } = await world(f);
    const second = t.account({ isMainAdmin: true });
    assert.equal((await t.send('POST', '/pin', second, { newPin: PIN })).status, 201);
    assert.equal((await create(boss)).status, 201);
    assert.equal((await activate(boss, 1)).status, 200);
    assert.equal((await create(boss, { clientRequestId: 'deck-create-02', pin: PIN })).status, 201);
    const original = await activate(boss, 2, { clientRequestId: 'deck-activate-02', pin: PIN });
    assert.deepEqual([original.status, original.json['replayed'], original.json['previousDeckId']], [200, false, 1]);
    const repeat = await activate(boss, 2, { clientRequestId: 'deck-activate-02', pin: PIN });
    assert.deepEqual([repeat.status, repeat.json['replayed'], repeat.json['previousDeckId'], (repeat.json['deck'] as Record<string, unknown>)['status']], [200, true, 1, 'active']);
    const deckRecords = async () => Number((await f.pool.query(`SELECT count(*)::int AS n FROM physical_audit WHERE action LIKE 'card.deck.%'`)).rows[0]?.['n']);
    const before = await deckRecords();
    for (const r of [
      await t.send('POST', '/decks', second, { clientRequestId: 'deck-create-02', pin: PIN }),
      await t.send('POST', '/decks/2/activate', second, { clientRequestId: 'deck-activate-02', pin: PIN }),
    ]) {
      assert.deepEqual([r.status, r.json['code']], [409, 'idempotency_conflict'], r.text);
      assert.equal(r.json['deck'], undefined, 'never the other admin\'s result');
    }
    assert.equal(await deckRecords(), before, 'no deck record written (only the two pin.verified records of the PIN checks)');
    assert.equal(await audits(f, 'pin.verified') >= 2, true);
    assert.equal(await count(f, 'physical_card_decks'), 2);
    await f.pool.end();
  });

  pgTest('an operator is refused both commands with 403 main_admin_required and nothing is written; no PIN attempt is spent', async () => {
    const f = await db.fresh({ poolMax: 3 });
    const { create, activate, op } = await world(f);
    for (const r of [await create(op), await activate(op, 1)]) assert.deepEqual([r.status, r.json['code']], [403, 'main_admin_required']);
    assert.equal(await count(f, 'physical_card_decks'), 0);
    assert.equal(await audits(f, 'pin.failed'), 0);
    await f.pool.end();
  });

  pgTest('PIN: missing 403 pin_required (not counted), wrong 403 pin_rejected (counted), not set 403 pin_not_set; nothing is created', async () => {
    const f = await db.fresh({ poolMax: 3 });
    const { t, create, activate, boss } = await world(f);
    assert.equal((await create(boss, { clientRequestId: 'deck-create-01' })).json['code'], 'pin_required');
    const wrong = await create(boss, { clientRequestId: 'deck-create-01', pin: '000001' });
    assert.deepEqual([wrong.status, wrong.json['code']], [403, 'pin_rejected']);
    assert.equal((await activate(boss, 1, { clientRequestId: 'deck-activate-01', pin: '000001' })).json['code'], 'pin_rejected');
    assert.equal(await audits(f, 'pin.failed'), 2, 'the missing PIN was not an attempt');
    const other = t.account({ isMainAdmin: true }); // a main admin without a PIN
    const none = await t.send('POST', '/decks', other, { clientRequestId: 'deck-create-01', pin: PIN });
    assert.deepEqual([none.status, none.json['code']], [403, 'pin_not_set']);
    assert.equal(await count(f, 'physical_card_decks'), 0);
    await f.pool.end();
  });

  pgTest('the fresh check: a main admin demoted in the online system is refused at once, though the identity cache says otherwise', async () => {
    const f = await db.fresh({ poolMax: 3 });
    const { t, create, boss } = await world(f);
    await t.send('GET', '/session', boss);
    t.changeUser(boss, { isMainAdmin: false });
    const r = await create(boss);
    assert.equal(r.status, 403);
    assert.equal(await count(f, 'physical_card_decks'), 0);
    await f.pool.end();
  });

  pgTest('validation comes before the PIN: a bad clientRequestId or deck id is 422 or 400 and spends no PIN attempt', async () => {
    const f = await db.fresh({ poolMax: 3 });
    const { create, activate, boss } = await world(f);
    for (const body of [{ pin: '000001' }, { clientRequestId: 'short', pin: '000001' }, { clientRequestId: 'has space 123', pin: '000001' }, { clientRequestId: 'deck-create-01', pin: '000001', extra: 1 }]) {
      const r = await create(boss, body);
      assert.ok(r.status === 400 || r.status === 422, `${JSON.stringify(body)}: ${r.status} ${r.text}`);
    }
    for (const id of ['0', '01', 'x', '-1']) {
      const r = await activate(boss, id, { clientRequestId: 'deck-activate-01', pin: '000001' });
      assert.ok(r.status === 400 || r.status === 422 || r.status === 404, `${id}: ${r.status} ${r.text}`);
    }
    assert.equal(await audits(f, 'pin.failed'), 0, 'no PIN attempt was spent');
    await f.pool.end();
  });

  pgTest('GET /decks/:deckId/cards: a range of stored cards with grid and fingerprint; bad range 422 deck_range_invalid; unknown deck 404', async () => {
    const f = await db.fresh({ poolMax: 3 });
    const { t, create, boss, op } = await world(f);
    assert.equal((await create(boss)).status, 201);
    const r = await t.send('GET', '/decks/1/cards?from=7&to=9', op);
    assert.equal(r.status, 200, r.text);
    assert.deepEqual([r.json['deckId'], r.json['from'], r.json['to']], [1, 7, 9]);
    const cards = r.json['cards'] as Array<Record<string, unknown>>;
    assert.deepEqual(cards.map((c) => c['number']), [7, 8, 9]);
    assert.deepEqual(Object.keys(cards[0]!), CARD_FIELDS);
    assert.equal((cards[0]!['cells'] as number[]).length, 24);
    assert.equal(((cards[0]!['grid'] as Array<Array<number | null>>)[2]!)[2], null, 'the free centre');
    assert.match(String(cards[0]!['fingerprint']), /^[0-9a-f]{8}$/);
    const all = await t.send('GET', '/decks/1/cards', boss);
    assert.equal((all.json['cards'] as unknown[]).length, 400);
    for (const q of ['from=0&to=5', 'from=5&to=401', 'from=9&to=7', 'from=a&to=3', 'from=1.5&to=3']) {
      const bad = await t.send('GET', `/decks/1/cards?${q}`, op);
      assert.deepEqual([bad.status, bad.json['code']], [422, 'deck_range_invalid'], q);
    }
    const unknown = await t.send('GET', '/decks/5/cards?from=1&to=1', op);
    assert.deepEqual([unknown.status, unknown.json['code']], [404, 'deck_not_found']);
    await f.pool.end();
  });

  pgTest('no PIN, PIN hash or secret in any response, log line or audit payload of the deck routes', async () => {
    const f = await db.fresh({ poolMax: 3 });
    const { t, create, activate, boss } = await world(f);
    await create(boss);
    await create(boss, { clientRequestId: 'deck-create-01', pin: '000001' });
    await activate(boss, 1);
    await t.send('GET', '/decks', boss);
    const hashes = (await f.pool.query(`SELECT pin_hash FROM physical_operator_pins`)).rows.map((r) => String(r['pin_hash']));
    const payloads = (await f.pool.query(`SELECT payload FROM physical_audit`)).rows.map((r) => String(r['payload'])).join('\n');
    for (const text of [...t.responses, ...t.logs, payloads]) {
      assert.ok(!text.includes(PIN) && !text.includes('000001'), 'no PIN');
      for (const h of hashes) assert.ok(!text.includes(h), 'no PIN hash');
    }
    await f.pool.end();
  });
});
