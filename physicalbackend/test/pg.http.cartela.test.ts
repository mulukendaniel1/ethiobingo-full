// Stage 4I against a real PostgreSQL test database: the cartela and sale routes through the real app (createApp + plugins) with
// app.handle(). Authentication and roles, all-or-nothing registration with its error detail (D1), sales with idempotent replays,
// duplicate and player-limit protection under concurrency, a sale racing the round start, the write gate, audit records and the audit
// chain, and player privacy: no player label in any log or audit payload, and no player key anywhere. Rounds here use the REAL sold
// count, so the end-to-end test also proves a real round can now be started.
import { describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { PostgresAuditStore } from '../src/db/postgresAuditStore.ts';
import type { SqlPool } from '../src/db/pgTypes.ts';
import { AuditLog } from '../src/lib/audit.ts';
import { TestDb, pgConfigured, pgTest, type FreshSchema } from './helpers/pgTestDb.ts';
import { useGameFixture } from './helpers/gameFixture.ts';
import { selectPatterns } from './helpers/patternFixture.ts';
import { CARTELA_ROUTES, buildAccessApp, type Account } from './helpers/httpAccess.ts';

let db: TestDb;
const PIN = '482916';
const SALE_FIELDS = ['id', 'cartelaNumber', 'cartelaCode', 'playerLabel', 'priceSantim', 'clientRequestId', 'soldBy', 'soldAt'];
const CARTELA_FIELDS = ['number', 'code', 'deckId', 'registeredAt', 'registeredBy']; // deckId: P5-B1
const range = (a: number, b: number) => Array.from({ length: b - a + 1 }, (_, i) => a + i);
const rid = (n: number | string) => `req-${String(n).padStart(8, '0')}`;

const n = async (p: SqlPool, sql: string, v: unknown[] = []) => Number((await p.query(sql, v)).rows[0]?.['n']);
const audits = (f: FreshSchema, action: string) => n(f.pool, 'SELECT count(*)::int AS n FROM physical_audit WHERE action = $1', [action]);
const allAudits = (f: FreshSchema) => n(f.pool, 'SELECT count(*)::int AS n FROM physical_audit');
const saleRows = (f: FreshSchema, roundId: string) => n(f.pool, 'SELECT count(*)::int AS n FROM physical_sales WHERE round_id = $1', [roundId]);
const cartelaRows = (f: FreshSchema) => n(f.pool, 'SELECT count(*)::int AS n FROM physical_cartelas');

describe('Stage 4I cartela and sale routes against a real PostgreSQL test database', () => {
  before(async () => {
    if (pgConfigured) db = await TestDb.open();
  });
  after(async () => {
    await db?.close();
  });

  // A main admin with a PIN, an allowlisted operator, an approved commission, and helpers for registering, creating and selling.
  async function world(f: FreshSchema, opts: { writes?: { open: boolean } } = {}) {
    const writes = opts.writes;
    const t = buildAccessApp(f.pool, writes ? { writesAllowed: () => writes.open } : {});
    await useGameFixture(f, { auditSecret: t.cfg.auditSecret }); // P5-B1: an active deck, written into this app's audit chain
    const boss = t.account({ isMainAdmin: true });
    const op = t.account({ isMainAdmin: false });
    assert.equal((await t.send('POST', '/pin', boss, { newPin: PIN })).status, 201);
    assert.equal((await t.send('POST', '/operators', boss, { userId: op.user.id, pin: PIN })).status, 201);
    assert.equal((await t.send('PATCH', '/settings/operator_commission_bp', boss, { value: 1500, expectedVersion: 0, pin: PIN })).status, 200);
    const register = async (who: Account, numbers: number[]) => {
      const r = await t.send('POST', '/cartelas', who, { cartelas: numbers });
      assert.equal(r.status, 201, r.text);
    };
    const round = async (who: Account) => {
      const r = await t.send('POST', '/rounds', who, { drawMode: 'manual-server' }); // P5-E (E-1): POST /draws refuses auto rounds; manual draws use manual-server
      assert.equal(r.status, 201, r.text);
      await selectPatterns(f, { auditSecret: t.cfg.auditSecret, roundId: (r.json['round'] as { id: string }).id }); // P5-C: so it can start
      return (r.json['round'] as { id: string }).id;
    };
    const sell = (who: Account, roundId: string, cartela: unknown, playerLabel: unknown, clientRequestId: unknown) =>
      t.send('POST', `/rounds/${roundId}/sales`, who, { cartela, playerLabel, clientRequestId });
    return { t, boss, op, register, round, sell };
  }

  pgTest('an authenticated account that is not on the allowlist gets 403 not_operator on every cartela route; nothing is written', async () => {
    const f = await db.fresh();
    const { t, op, register, round } = await world(f);
    await register(op, [7]);
    const roundId = await round(op);
    const stranger = t.account({ isMainAdmin: false });
    const before = await allAudits(f);
    for (const [m, p, b] of CARTELA_ROUTES) {
      const r = await t.send(m, p.replace('/r-1/', `/${roundId}/`), stranger, b);
      assert.equal(r.status, 403, `${m} ${p}`);
      assert.equal(r.json['code'], 'not_operator', `${m} ${p}`);
    }
    assert.equal(await allAudits(f), before);
    assert.equal(await saleRows(f, roundId), 0);
  });

  pgTest('registration: array and list forms, all or nothing, D1 detail without the raw input, one audit record per command', async () => {
    const f = await db.fresh();
    const { t, op } = await world(f);
    const a = await t.send('POST', '/cartelas', op, { cartelas: [3, 1, 'PB-002-'] });
    assert.equal(a.status, 400, 'a printed code without its check digit is refused');
    assert.equal(a.json['code'], 'invalid_input');
    assert.deepEqual(a.json['invalid'], [{ index: 2, reason: 'format' }]);

    const bad = await t.send('POST', '/cartelas', op, { cartelas: [5, 'Abebe 0911223344', 5, 401, 2.5] });
    assert.equal(bad.status, 400);
    assert.deepEqual(bad.json['invalid'], [{ index: 1, reason: 'format' }, { index: 2, reason: 'duplicate' }, { index: 3, reason: 'range' }, { index: 4, reason: 'format' }]);
    assert.doesNotMatch(bad.text, /Abebe|0911223344/, 'the refused input is never echoed');
    const badList = await t.send('POST', '/cartelas', op, { list: '1-5, x9, 7' });
    assert.equal(badList.status, 400);
    assert.deepEqual(badList.json['invalid'], [{ index: null, reason: 'list_piece' }]);
    assert.doesNotMatch(badList.text, /x9/);
    assert.equal(await cartelaRows(f), 0);
    assert.equal(await audits(f, 'cartela.registered'), 0);

    for (const b of [{}, { cartelas: [1], list: '2' }]) assert.equal((await t.send('POST', '/cartelas', op, b)).json['code'], 'invalid_body', JSON.stringify(b));
    assert.equal((await t.send('POST', '/cartelas', op, { cartelas: '1-5' })).json['field'], 'cartelas');
    assert.equal((await t.send('POST', '/cartelas', op, { list: [1] })).json['field'], 'list');
    assert.equal((await t.send('POST', '/cartelas', op, { cartelas: [1], actorId: 'someone-else' })).json['code'], 'unknown_field');

    const ok = await t.send('POST', '/cartelas', op, { cartelas: [3, 1, 2] });
    assert.equal(ok.status, 201);
    assert.deepEqual(ok.json['numbers'], [1, 2, 3]);
    assert.equal((ok.json['codes'] as string[]).length, 3);
    const list = await t.send('POST', '/cartelas', op, { list: '10-12, 20' });
    assert.deepEqual(list.json['numbers'], [10, 11, 12, 20]);
    const overlap = await t.send('POST', '/cartelas', op, { list: '3-5' });
    assert.equal(overlap.status, 409);
    assert.equal(overlap.json['code'], 'already_registered');
    assert.deepEqual(overlap.json['numbers'], [3]);
    assert.equal(await cartelaRows(f), 7, 'the refused command registered nothing (4 and 5 too)');
    assert.equal(await audits(f, 'cartela.registered'), 2);

    const all = await t.send('GET', '/cartelas', op);
    assert.equal(all.json['count'], 7);
    assert.deepEqual((all.json['cartelas'] as Array<Record<string, unknown>>).map((c) => Object.keys(c)), Array(7).fill(CARTELA_FIELDS));
    const code = (ok.json['codes'] as string[])[1]!;
    assert.equal(((await t.send('GET', `/cartelas/${code}`, op)).json['cartela'] as { number: number }).number, 2);
    assert.equal(((await t.send('GET', '/cartelas/11', op)).json['cartela'] as { registeredBy: string }).registeredBy, op.user.id);
    const missing = await t.send('GET', '/cartelas/399', op);
    assert.equal(missing.status, 404);
    assert.equal(missing.json['code'], 'not_registered');
    assert.equal((await t.send('GET', '/cartelas/401', op)).status, 400);
    const wrong = `${code.slice(0, -1)}${(Number(code.slice(-1)) + 1) % 10}`;
    assert.equal((await t.send('GET', `/cartelas/${wrong}`, op)).status, 400, 'a wrong check digit is refused');
  });

  pgTest('the full range 1 to 400 in one request fits the body limit and registers once; a second registration of any refuses all', async () => {
    const f = await db.fresh();
    const { t, op } = await world(f);
    const r = await t.send('POST', '/cartelas', op, { cartelas: range(1, 400) });
    assert.equal(r.status, 201, r.text);
    assert.equal((r.json['numbers'] as number[]).length, 400);
    assert.equal((await t.send('POST', '/cartelas', op, { list: '1-400' })).status, 409);
    assert.equal(await cartelaRows(f), 400);
    assert.equal(await audits(f, 'cartela.registered'), 1);
  });

  pgTest('concurrent overlapping registrations: exactly one wins, the other registers nothing', async () => {
    const f = await db.fresh({ poolMax: 10 });
    const { t, op, boss } = await world(f);
    const [a, b] = await Promise.all([
      t.send('POST', '/cartelas', op, { cartelas: range(1, 10) }),
      t.send('POST', '/cartelas', boss, { cartelas: range(5, 15) }),
    ]);
    assert.deepEqual([a.status, b.status].sort(), [201, 409]);
    const won = a.status === 201 ? range(1, 10) : range(5, 15);
    assert.equal(await cartelaRows(f), won.length);
    assert.equal(await audits(f, 'cartela.registered'), 1);
  });

  pgTest('sales: DTO, price snapshot, replay, idempotency conflict, unregistered, already sold, client fields refused, one audit per sale', async () => {
    const f = await db.fresh();
    const { t, op, boss, register, round, sell } = await world(f);
    await register(op, range(1, 5));
    const roundId = await round(op);
    const first = await sell(op, roundId, 1, '  Abebe   Kebede ', rid(1));
    assert.equal(first.status, 201, first.text);
    assert.deepEqual(Object.keys(first.json), ['replayed', 'sale', 'newPlayer', 'playerCount']);
    assert.deepEqual(Object.keys(first.json['sale'] as object), SALE_FIELDS);
    const sale = first.json['sale'] as Record<string, unknown>;
    assert.equal(sale['playerLabel'], 'Abebe Kebede', 'normalized by the database');
    assert.equal(sale['priceSantim'], 1000);
    assert.equal(sale['soldBy'], op.user.id);
    assert.equal(first.json['newPlayer'], true);
    assert.equal(first.json['playerCount'], 1);

    const replay = await sell(op, roundId, 1, 'abebe kebede', rid(1));
    assert.equal(replay.status, 200);
    assert.deepEqual(replay.json, { replayed: true, sale });
    const conflict = await sell(op, roundId, 2, 'Abebe Kebede', rid(1));
    assert.equal(conflict.status, 409);
    assert.equal(conflict.json['code'], 'idempotency_conflict');
    assert.equal((await sell(boss, roundId, 1, 'Abebe Kebede', rid(1))).json['code'], 'idempotency_conflict', 'another seller cannot replay it');
    assert.equal((await sell(op, roundId, 1, 'Almaz', rid(2))).json['code'], 'already_sold');
    const unregistered = await sell(op, roundId, 300, 'Almaz', rid(3));
    assert.equal(unregistered.status, 404);
    assert.equal(unregistered.json['code'], 'not_registered');
    for (const [b, field] of [
      [{ cartela: 2, playerLabel: '', clientRequestId: rid(4) }, 'playerLabel'], [{ cartela: 2, playerLabel: '<script>', clientRequestId: rid(4) }, 'playerLabel'],
      [{ cartela: 2, playerLabel: 'Almaz', clientRequestId: 'short' }, 'clientRequestId'], [{ cartela: 0, playerLabel: 'Almaz', clientRequestId: rid(4) }, 'cartela'],
    ] as const) {
      const r = await t.send('POST', `/rounds/${roundId}/sales`, op, b);
      assert.equal(r.status, 400, JSON.stringify(b));
      assert.equal(r.json['field'], field);
    }
    for (const extra of [{ priceSantim: 0 }, { actorId: boss.user.id }, { soldBy: 'x' }, { playerKey: 'x' }]) {
      assert.equal((await t.send('POST', `/rounds/${roundId}/sales`, op, { cartela: 2, playerLabel: 'Almaz', clientRequestId: rid(5), ...extra })).json['code'], 'unknown_field');
    }
    assert.equal((await sell(op, 'no-such-round', 2, 'Almaz', rid(6))).status, 404);
    const code2 = ((await t.send('GET', '/cartelas/2', op)).json['cartela'] as { code: string }).code;
    const second = await sell(op, roundId, code2, 'Abebe Kebede', rid(7));
    assert.equal(second.status, 201, 'sold by printed code');
    assert.equal(second.json['newPlayer'], false);
    assert.equal(second.json['playerCount'], 1);
    assert.equal(await saleRows(f, roundId), 2);
    assert.equal(await audits(f, 'sale.created'), 2);

    const list = await t.send('GET', `/rounds/${roundId}/sales`, op);
    assert.equal(list.status, 200);
    assert.equal(list.json['saleCount'], 2);
    assert.equal(list.json['playerCount'], 1);
    assert.deepEqual((list.json['sales'] as Array<{ cartelaNumber: number }>).map((s) => s.cartelaNumber), [1, 2]);
    assert.equal((await t.send('GET', '/rounds/no-such-round/sales', op)).status, 404);
  });

  pgTest('concurrency: 8 sales of one cartela give 1 sale; 8 copies of one request give 1 sale, 1 audit record and 7 replays', async () => {
    const f = await db.fresh({ poolMax: 10 });
    const { op, register, round, sell } = await world(f);
    await register(op, range(1, 5));
    const roundId = await round(op);
    const sameCartela = await Promise.all(range(1, 8).map((i) => sell(op, roundId, 1, `Player ${i}`, rid(100 + i))));
    assert.equal(sameCartela.filter((r) => r.status === 201).length, 1);
    assert.ok(sameCartela.every((r) => r.status === 201 || r.json['code'] === 'already_sold'), sameCartela.map((r) => r.text).join('\n'));
    const sameRequest = await Promise.all(range(1, 8).map(() => sell(op, roundId, 2, 'Almaz', rid(200))));
    assert.equal(sameRequest.filter((r) => r.status === 201).length, 1);
    assert.equal(sameRequest.filter((r) => r.status === 200 && r.json['replayed'] === true).length, 7, sameRequest.map((r) => r.text).join('\n'));
    const ids = new Set(sameRequest.map((r) => (r.json['sale'] as { id: string }).id));
    assert.equal(ids.size, 1, 'every replay names the one sale');
    assert.equal(await saleRows(f, roundId), 2);
    assert.equal(await audits(f, 'sale.created'), 2);
  });

  pgTest('player limit under concurrency: 25 new players race a limit of 20; exactly 20 sales; a known player may still buy', async () => {
    const f = await db.fresh({ poolMax: 10 });
    const { op, register, round, sell } = await world(f);
    await register(op, range(1, 30));
    const roundId = await round(op);
    const out = await Promise.all(range(1, 25).map((i) => sell(op, roundId, i, `Player ${String.fromCharCode(64 + i)}`, rid(i))));
    assert.equal(out.filter((r) => r.status === 201).length, 20);
    assert.ok(out.every((r) => r.status === 201 || (r.status === 409 && r.json['code'] === 'player_limit_reached')), out.map((r) => r.text).join('\n'));
    assert.equal(await n(f.pool, 'SELECT count(DISTINCT player_key)::int AS n FROM physical_sales WHERE round_id = $1', [roundId]), 20);
    const winner = (out.find((r) => r.status === 201)!.json['sale'] as { playerLabel: string }).playerLabel;
    assert.equal((await sell(op, roundId, 30, winner, rid(30))).status, 201, 'a player already in the round buys another cartela');
    assert.equal((await sell(op, roundId, 29, 'Brand New', rid(29))).json['code'], 'player_limit_reached');
    assert.equal(await audits(f, 'sale.created'), 21);
  });

  pgTest('a sale racing the round start: every sale either committed before the start or is refused; none after selling closed', async () => {
    const f = await db.fresh({ poolMax: 10 });
    const { t, op, register, round, sell } = await world(f);
    await register(op, range(1, 10));
    const roundId = await round(op);
    assert.equal((await sell(op, roundId, 1, 'First', rid(1))).status, 201);
    const [start, ...sales] = await Promise.all([
      t.send('POST', `/rounds/${roundId}/start`, op),
      ...range(2, 8).map((i) => sell(op, roundId, i, `Racer ${i}`, rid(i))),
    ]);
    assert.equal(start!.status, 200, start!.text);
    assert.ok(sales.every((r) => r.status === 201 || (r.status === 409 && r.json['code'] === 'round_not_selling')), sales.map((r) => r.text).join('\n'));
    assert.equal(await saleRows(f, roundId), 1 + sales.filter((r) => r.status === 201).length);
    assert.equal(await audits(f, 'sale.created'), await saleRows(f, roundId));
    assert.equal((await sell(op, roundId, 9, 'Late', rid(9))).json['code'], 'round_not_selling');
    assert.equal((await sell(op, roundId, 1, 'First', rid(1))).status, 200, 'a replay after selling closed still returns the original sale');
  });

  pgTest('end to end with the real sold count: register, create, sell, start and draw; a cancelled round refuses sales', async () => {
    const f = await db.fresh();
    const { t, op, boss, register, round, sell } = await world(f);
    await register(op, range(1, 3));
    const a = await round(op);
    assert.equal((await t.send('POST', `/rounds/${a}/start`, op)).json['reason'], 'no_sales', 'no sale yet: refused');
    assert.equal((await sell(op, a, 1, 'Abebe', rid(1))).status, 201);
    assert.equal((await t.send('POST', `/rounds/${a}/start`, op)).status, 200);
    assert.equal((await t.send('POST', `/rounds/${a}/draws`, op, { expectedDrawCount: 0 })).status, 201);
    assert.equal((await t.send('POST', `/rounds/${a}/cancel`, boss, { reason: 'end of test', pin: PIN })).status, 200);
    const b = await round(op);
    assert.equal((await sell(op, b, 1, 'Abebe', rid(1))).status, 201, 'the same clientRequestId is a new request in another round');
    assert.equal((await t.send('POST', `/rounds/${b}/cancel`, boss, { reason: 'wrong round', pin: PIN })).status, 200);
    assert.equal((await sell(op, b, 2, 'Almaz', rid(2))).json['code'], 'round_not_selling');
  });

  pgTest('the write gate closed (instance lock lost): registration and sales are 503 writes_stopped and write nothing; reads still answer', async () => {
    const f = await db.fresh();
    const writes = { open: true };
    const { t, op, register, round, sell } = await world(f, { writes });
    await register(op, range(1, 3));
    const roundId = await round(op);
    assert.equal((await sell(op, roundId, 1, 'Abebe', rid(1))).status, 201);
    const before = await allAudits(f);
    writes.open = false;
    for (const r of [
      await t.send('POST', '/cartelas', op, { cartelas: [50] }), await sell(op, roundId, 2, 'Almaz', rid(2)), await sell(op, roundId, 1, 'Abebe', rid(1)),
    ]) {
      assert.equal(r.status, 503, r.text);
      assert.deepEqual(r.json, { error: 'the server is shutting down: no changes are accepted', code: 'writes_stopped' });
      assert.equal(r.headers.get('retry-after'), '5');
    }
    assert.equal(await allAudits(f), before);
    assert.equal(await cartelaRows(f), 3);
    assert.equal(await saleRows(f, roundId), 1);
    assert.equal((await t.send('GET', '/cartelas', op)).status, 200);
    assert.equal((await t.send('GET', `/rounds/${roundId}/sales`, op)).json['saleCount'], 1);
  });

  pgTest('audit integrity and privacy: the chain verifies, records match the rows, no label in logs or audit, no player key anywhere', async () => {
    const f = await db.fresh({ poolMax: 10 });
    const { t, op, register, round, sell } = await world(f);
    await register(op, range(1, 12));
    const roundId = await round(op);
    const labels = ['Abebe Kebede', 'Almaz 0911223344', 'ሰላም ደስታ', "O'Neil-Smith"];
    for (let i = 0; i < 8; i += 1) await sell(op, roundId, i + 1, labels[i % labels.length], rid(i + 1));
    await sell(op, roundId, 1, labels[0], rid(1)); // replay
    await sell(op, roundId, 2, 'Someone Else', rid(1)); // conflict
    await sell(op, roundId, 1, 'Someone Else', rid(99)); // already sold
    await Promise.all(range(9, 12).map((i) => sell(op, roundId, i, labels[i % labels.length], rid(i))));
    await t.send('GET', `/rounds/${roundId}/sales`, op);

    const v = await new AuditLog(new PostgresAuditStore(f.pool), t.cfg.auditSecret).verify();
    assert.equal(v.ok, true);
    assert.equal(await audits(f, 'sale.created'), await saleRows(f, roundId));
    assert.equal(await saleRows(f, roundId), 12);
    const payloads = (await f.pool.query(`SELECT payload FROM physical_audit WHERE action = 'sale.created'`)).rows.map((r) => JSON.parse(String(r['payload'])) as Record<string, unknown>);
    for (const p of payloads) assert.deepEqual(Object.keys(p).sort(), ['cartelaNumber', 'newPlayer', 'playerCount', 'priceSantim', 'saleId']);

    // A key that happens to equal its stored label (a label with no letter case) is indistinguishable from the label, which operators
    // may see; every other key must never appear.
    const rows = (await f.pool.query('SELECT DISTINCT player_key AS k, player_label AS l FROM physical_sales WHERE round_id = $1', [roundId])).rows;
    const stored = new Set(rows.map((r) => String(r['l'])));
    const keys = rows.map((r) => String(r['k'])).filter((k) => !stored.has(k));
    assert.ok(keys.length > 0, 'at least one key differs from its label, so the check below is not empty');
    const allPayloads = (await f.pool.query('SELECT payload FROM physical_audit')).rows.map((r) => String(r['payload']));
    for (const label of [...labels, 'Someone Else', '0911223344', 'Kebede']) {
      for (const text of [...t.logs, ...allPayloads]) assert.ok(!text.includes(label), 'no player label in any log line or audit payload');
    }
    for (const text of [...t.logs, ...t.responses]) {
      for (const k of keys) assert.ok(!text.includes(`"${k}"`), 'no player key in any response or log');
      assert.doesNotMatch(text, /playerKey|player_key|physical_sales|SELECT /);
    }
  });
});
