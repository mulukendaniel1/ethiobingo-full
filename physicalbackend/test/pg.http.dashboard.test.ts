// Stage 4J against a real PostgreSQL test database: GET /dashboard through the real app. Every number equals what the tables hold;
// sales of cancelled rounds are reported apart; "today" follows the (injected) clock without touching stored rows; one overview is
// one consistent snapshot even while sales commit; the overview is read only and still answers with the write gate closed; and no
// response or log holds a player label, a player key, the ball order or the salt.
import { describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import type { SqlPool } from '../src/db/pgTypes.ts';
import { TestDb, pgConfigured, pgTest, type FreshSchema } from './helpers/pgTestDb.ts';
import { useGameFixture } from './helpers/gameFixture.ts';
import { selectPatterns } from './helpers/patternFixture.ts';
import { buildAccessApp, type Account } from './helpers/httpAccess.ts';

let db: TestDb;
const PIN = '482916';
const DAY_MS = 24 * 3600 * 1000;
const range = (a: number, b: number) => Array.from({ length: b - a + 1 }, (_, i) => a + i);
const rid = (n: number | string) => `req-${String(n).padStart(8, '0')}`;
const n = async (p: SqlPool, sql: string, v: unknown[] = []) => Number((await p.query(sql, v)).rows[0]?.['n']);
const allAudits = (f: FreshSchema) => n(f.pool, 'SELECT count(*)::int AS n FROM physical_audit');

type Overview = {
  day: { date: string; from: string; to: string; timeZone: string };
  cartelas: { registered: number; max: number };
  liveRound: null | {
    round: { id: string; state: string; orderCommitment: string | null };
    drawCount: number; remaining: number; lastDraw: null | { sequence: number; ball: number };
    saleCount: number; playerCount: number; poolSantim: number;
  };
  today: Record<string, number>;
};

describe('Stage 4J dashboard overview against a real PostgreSQL test database', () => {
  before(async () => {
    if (pgConfigured) db = await TestDb.open();
  });
  after(async () => {
    await db?.close();
  });

  async function world(f: FreshSchema, opts: { writes?: { open: boolean }; clock?: { offset: number } } = {}) {
    const { writes, clock } = opts;
    const t = buildAccessApp(f.pool, {
      ...(writes ? { writesAllowed: () => writes.open } : {}),
      ...(clock ? { dashboardNow: () => Date.now() + clock.offset } : {}),
    });
    await useGameFixture(f, { auditSecret: t.cfg.auditSecret }); // P5-B1: an active deck, written into this app's audit chain
    const boss = t.account({ isMainAdmin: true });
    const op = t.account({ isMainAdmin: false });
    assert.equal((await t.send('POST', '/pin', boss, { newPin: PIN })).status, 201);
    assert.equal((await t.send('POST', '/operators', boss, { userId: op.user.id, pin: PIN })).status, 201);
    assert.equal((await t.send('PATCH', '/settings/operator_commission_bp', boss, { value: 1500, expectedVersion: 0, pin: PIN })).status, 200);
    const register = async (numbers: number[]) => assert.equal((await t.send('POST', '/cartelas', op, { cartelas: numbers })).status, 201);
    const round = async (drawMode = 'manual-server') => { // P5-E (E-1): POST /draws refuses auto rounds; manual draws use manual-server
      const r = await t.send('POST', '/rounds', op, { drawMode });
      assert.equal(r.status, 201, r.text);
      await selectPatterns(f, { auditSecret: t.cfg.auditSecret, roundId: (r.json['round'] as { id: string }).id }); // P5-C: so it can start
      return (r.json['round'] as { id: string }).id;
    };
    const sell = (who: Account, roundId: string, cartela: number, playerLabel: string, req: string) =>
      t.send('POST', `/rounds/${roundId}/sales`, who, { cartela, playerLabel, clientRequestId: req });
    const overview = async (who: Account = op) => {
      const r = await t.send('GET', '/dashboard', who);
      assert.equal(r.status, 200, r.text);
      return r.json as unknown as Overview;
    };
    return { t, boss, op, register, round, sell, overview };
  }

  const zeroToday = { roundsCreated: 0, roundsStarted: 0, roundsCancelled: 0, saleCount: 0, salesSantim: 0, cancelledSaleCount: 0, cancelledSalesSantim: 0 };

  pgTest('an empty database: no live round and zero counts; the day is today in Africa/Addis_Ababa', async () => {
    const f = await db.fresh();
    const { overview } = await world(f);
    const before = Date.now();
    const o = await overview();
    assert.equal(o.liveRound, null);
    assert.deepEqual(o.cartelas, { registered: 0, max: 400 });
    assert.deepEqual(o.today, zeroToday);
    assert.equal(o.day.timeZone, 'Africa/Addis_Ababa');
    assert.ok(Date.parse(o.day.from) <= before && before < Date.parse(o.day.to));
  });

  pgTest('access: a non-allowlisted account gets 403 not_operator; any query parameter or body is refused with 400 after authentication', async () => {
    const f = await db.fresh();
    const { t, op } = await world(f);
    const stranger = t.account({ isMainAdmin: false });
    const r = await t.send('GET', '/dashboard', stranger);
    assert.equal(r.status, 403);
    assert.equal(r.json['code'], 'not_operator');
    for (const q of ['?date=2026-11-01', '?x=1', '?']) {
      const bad = await t.send('GET', `/dashboard${q}`, op);
      assert.equal(bad.status, q === '?' ? 200 : 400, q); // a bare "?" carries no parameter: URL.search is ''
      if (q !== '?') assert.equal(bad.json['code'], 'invalid_parameter');
    }
    const withBody = await t.app.handle(new Request('http://localhost/dashboard', { method: 'GET', headers: { Authorization: `Bearer ${op.token}`, 'Content-Length': '7' } }));
    assert.equal(withBody.status, 400);
    assert.equal((JSON.parse(await withBody.text()) as { code: string }).code, 'invalid_body');
  });

  pgTest('a live round: every number equals the tables; cancelling it moves its sales to the cancelled bucket', async () => {
    const f = await db.fresh();
    const { t, op, boss, register, round, sell, overview } = await world(f);
    await register(range(1, 10));
    const a = await round();
    let o = await overview();
    assert.equal(o.liveRound?.round.id, a);
    assert.deepEqual([o.liveRound?.saleCount, o.liveRound?.playerCount, o.liveRound?.poolSantim, o.liveRound?.drawCount, o.liveRound?.remaining], [0, 0, 0, 0, 75]);
    assert.equal(o.liveRound?.lastDraw, null);
    assert.equal(o.liveRound?.round.orderCommitment, null);

    for (const [c, label, i] of [[1, 'Abebe', 1], [2, 'Abebe', 2], [3, 'Almaz 0911223344', 3], [4, 'ሰላም', 4]] as const) assert.equal((await sell(op, a, c, label, rid(i))).status, 201);
    assert.equal((await t.send('POST', `/rounds/${a}/start`, op)).status, 200);
    for (let i = 0; i < 3; i += 1) assert.equal((await t.send('POST', `/rounds/${a}/draws`, op, { expectedDrawCount: i })).status, 201);
    o = await overview();
    const live = o.liveRound!;
    assert.equal(live.round.state, 'drawing');
    assert.match(String(live.round.orderCommitment), /^[0-9a-f]{64}$/);
    assert.equal(live.saleCount, await n(f.pool, 'SELECT count(*)::int AS n FROM physical_sales WHERE round_id = $1', [a]));
    assert.equal(live.playerCount, await n(f.pool, 'SELECT count(DISTINCT player_key)::int AS n FROM physical_sales WHERE round_id = $1', [a]));
    assert.equal(live.playerCount, 3);
    assert.equal(live.poolSantim, await n(f.pool, 'SELECT sum(price_santim)::int AS n FROM physical_sales WHERE round_id = $1', [a]));
    assert.equal(live.poolSantim, 4000);
    assert.equal(live.drawCount, 3);
    assert.equal(live.remaining, 72);
    const last = (await f.pool.query('SELECT seq, ball FROM physical_draws WHERE round_id = $1 ORDER BY seq DESC LIMIT 1', [a])).rows[0]!;
    assert.deepEqual([live.lastDraw?.sequence, live.lastDraw?.ball], [Number(last['seq']), Number(last['ball'])]);
    assert.deepEqual(o.cartelas, { registered: 10, max: 400 });
    assert.deepEqual(o.today, { ...zeroToday, roundsCreated: 1, roundsStarted: 1, saleCount: 4, salesSantim: 4000 });

    assert.equal((await t.send('POST', `/rounds/${a}/cancel`, boss, { reason: 'end of test', pin: PIN })).status, 200);
    const b = await round();
    assert.equal((await sell(op, b, 5, 'Kebede', rid(5))).status, 201);
    o = await overview();
    assert.equal(o.liveRound?.round.id, b);
    assert.deepEqual([o.liveRound?.saleCount, o.liveRound?.poolSantim], [1, 1000]);
    assert.deepEqual(o.today, {
      roundsCreated: 2, roundsStarted: 1, roundsCancelled: 1, saleCount: 1, salesSantim: 1000, cancelledSaleCount: 4, cancelledSalesSantim: 4000,
    });
    assert.equal((await t.send('POST', `/rounds/${b}/cancel`, boss, { reason: 'end of test', pin: PIN })).status, 200);
    o = await overview();
    assert.equal(o.liveRound, null, 'a cancelled round is not live');
    assert.deepEqual([o.today['saleCount'], o.today['cancelledSaleCount'], o.today['cancelledSalesSantim']], [0, 5, 5000]);
  });

  pgTest('the clock decides "today": one day later every today count is zero; registered cartelas and the live round stay; no row is touched', async () => {
    const f = await db.fresh();
    const clock = { offset: 0 };
    const { op, register, round, sell, overview } = await world(f, { clock });
    await register(range(1, 3));
    const a = await round();
    assert.equal((await sell(op, a, 1, 'Abebe', rid(1))).status, 201);
    const today = await overview();
    assert.equal(today.today['saleCount'], 1);
    const fingerprint = async () => (await f.pool.query(
      `SELECT (SELECT count(*) FROM physical_sales)::int AS s, (SELECT count(*) FROM physical_audit)::int AS a,
              (SELECT max(sold_at)::text FROM physical_sales) AS t`)).rows[0];
    const before = await fingerprint();
    clock.offset = DAY_MS;
    const tomorrow = await overview();
    assert.deepEqual(tomorrow.today, zeroToday);
    assert.equal(Date.parse(tomorrow.day.from), Date.parse(today.day.to), 'the next business day starts where today ends');
    assert.equal(tomorrow.cartelas.registered, 3);
    assert.equal(tomorrow.liveRound?.saleCount, 1);
    clock.offset = -DAY_MS;
    assert.deepEqual((await overview()).today, zeroToday);
    assert.deepEqual(await fingerprint(), before);
  });

  pgTest('snapshot consistency: overviews taken while 30 sales commit are each internally consistent; none mixes two moments', async () => {
    const f = await db.fresh({ poolMax: 10 });
    const { op, boss, register, round, sell, overview } = await world(f);
    await register(range(1, 30));
    const a = await round();
    const sales = range(1, 30).map((i) => () => sell(i % 2 ? op : boss, a, i, `Player ${String.fromCharCode(64 + ((i - 1) % 15) + 1)}`, rid(i)));
    const views: Overview[] = [];
    let stop = false;
    const watcher = (async () => {
      while (!stop) views.push(await overview());
    })();
    for (let i = 0; i < sales.length; i += 6) {
      const out = await Promise.all(sales.slice(i, i + 6).map((s) => s()));
      assert.ok(out.every((r) => r.status === 201), out.map((r) => r.text).join('\n'));
    }
    stop = true;
    await watcher;
    views.push(await overview());
    assert.ok(views.length >= 3, `only ${views.length} overviews were taken`);
    let previous = -1;
    for (const v of views) {
      const live = v.liveRound!;
      assert.equal(live.poolSantim, live.saleCount * 1000, 'pool and sale count from the same moment');
      assert.equal(v.today['saleCount'], live.saleCount, 'today and the live round from the same moment');
      assert.equal(v.today['salesSantim'], live.poolSantim);
      assert.ok(live.playerCount <= live.saleCount && live.playerCount <= 15);
      assert.ok(live.saleCount >= previous, 'counts never go backwards');
      previous = live.saleCount;
    }
    assert.equal(views.at(-1)!.liveRound!.saleCount, 30);
    assert.equal(views.at(-1)!.liveRound!.playerCount, 15);
  });

  pgTest('read only: an overview writes nothing, and with the write gate closed it still answers 200 while writes are refused', async () => {
    const f = await db.fresh();
    const writes = { open: true };
    const { t, op, boss, register, round, sell, overview } = await world(f, { writes });
    await register(range(1, 3));
    const a = await round();
    assert.equal((await sell(op, a, 1, 'Abebe', rid(1))).status, 201);
    const before = await allAudits(f);
    const started = Date.now();
    for (let i = 0; i < 5; i += 1) await overview(i % 2 ? op : boss);
    const perOverviewMs = (Date.now() - started) / 5;
    assert.equal(await allAudits(f), before, 'an overview writes no audit record');
    writes.open = false;
    const o = await overview();
    assert.equal(o.liveRound?.saleCount, 1);
    assert.equal((await sell(op, a, 2, 'Almaz', rid(2))).json['code'], 'writes_stopped');
    assert.equal(await allAudits(f), before);
    console.log(`dashboard overview: ${perOverviewMs.toFixed(1)} ms per request (through app.handle, test database)`);
  });

  pgTest('privacy: no response or log holds a player label, a player key, the ball order or the salt', async () => {
    const f = await db.fresh();
    const { t, op, register, round, sell, overview } = await world(f);
    await register(range(1, 6));
    const a = await round('manual-server');
    const labels = ['Abebe Kebede', 'Almaz 0911223344', 'ሰላም ደስታ', "O'Neil-Smith"];
    for (let i = 0; i < labels.length; i += 1) assert.equal((await sell(op, a, i + 1, labels[i]!, rid(i + 1))).status, 201);
    t.responses.length = 0; // only what the overview itself returns is scanned below
    await overview();
    assert.equal((await t.send('POST', `/rounds/${a}/start`, op)).status, 200);
    for (let i = 0; i < 4; i += 1) assert.equal((await t.send('POST', `/rounds/${a}/draws`, op, { expectedDrawCount: i })).status, 201);
    const mark = t.responses.length;
    await overview();
    await overview();
    const dashboardResponses = [t.responses[0]!, ...t.responses.slice(mark)];
    const hidden = (await f.pool.query(`SELECT array_to_string(ball_order, ',') AS o, order_salt AS s FROM physical_rounds WHERE id = $1`, [a])).rows[0]!;
    const order = String(hidden['o']);
    const salt = String(hidden['s']);
    const undrawn = order.split(',').slice(4).join(',');
    const keys = (await f.pool.query('SELECT DISTINCT player_key AS k FROM physical_sales')).rows.map((r) => String(r['k']));
    for (const text of [...dashboardResponses, ...t.logs]) {
      for (const s of [...labels, '0911223344', ...keys]) assert.ok(!text.includes(s), 'no player label or key');
      assert.ok(!text.includes(salt) && !text.includes(order) && !text.includes(undrawn), 'no ball order or salt');
      assert.doesNotMatch(text, /playerLabel|playerKey|player_key|ball_order|order_salt|physical_|SELECT /);
    }
  });
});
