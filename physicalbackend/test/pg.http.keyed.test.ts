// P5-D against a real PostgreSQL test database: the keyed double entry through the real app (createApp + plugins, app.handle()),
// KH1-KH12 and KR1-KR5 of the P5-D test plan. Every test runs in its own throw-away pt_ schema on the test cluster.
// Proves the route contract (ball and ballConfirm required, 422 keyed_mismatch, unknown fields refused, no PIN), the unchanged
// access rules (operators and main admins; signed out, signed out by logout, revoked or not allowlisted: refused, nothing written),
// concurrency over HTTP, and that only accepted draws reach the operator and TV streams: a rejection is never an event, never in a
// Last-Event-ID replay and never in the TV snapshot, and no stream byte holds an entered number.
// Entered numbers of mismatches are 61 and 62; they are never drawn here.
import { describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import type { SqlPool } from '../src/db/pgTypes.ts';
import { RevocationRepository } from '../src/db/revocationRepository.ts';
import { TestDb, pgConfigured, pgTest, type FreshSchema } from './helpers/pgTestDb.ts';
import { useGameFixture } from './helpers/gameFixture.ts';
import { selectPatterns } from './helpers/patternFixture.ts';
import { buildAccessApp, type Account } from './helpers/httpAccess.ts';
import { SseReader } from './helpers/sseRead.ts';

let db: TestDb;
const PIN = '482916';
const SOLD = { countActiveSales: async () => 1 };
const ENTERED = /\b6[12]\b/;

const n = async (p: SqlPool, sql: string, v: unknown[] = []) => Number((await p.query(sql, v)).rows[0]?.['n']);
const drawRows = (f: FreshSchema, id: string) => n(f.pool, 'SELECT count(*)::int AS n FROM physical_draws WHERE round_id = $1', [id]);
const rejections = (f: FreshSchema, id: string) => n(f.pool, `SELECT count(*)::int AS n FROM physical_audit WHERE action = 'draw.keyed_rejected' AND round_id = $1`, [id]);
const allAudits = (f: FreshSchema) => n(f.pool, 'SELECT count(*)::int AS n FROM physical_audit');
const payload = (m: { data: unknown }) => (m.data as { data: Record<string, unknown> }).data;

describe('P5-D keyed double entry over HTTP and the event streams, against a real PostgreSQL test database', () => {
  before(async () => {
    if (pgConfigured) db = await TestDb.open();
  });
  after(async () => {
    await db?.close();
  });

  // A main admin and an allowlisted operator, an approved commission, and (by default) a drawing manual-keyed round.
  async function world(f: FreshSchema, opts: { mode?: string; start?: boolean; revocations?: boolean } = {}) {
    const t = buildAccessApp(f.pool, { sales: SOLD, ...(opts.revocations ? { revocations: new RevocationRepository(f.pool) } : {}) });
    await useGameFixture(f, { auditSecret: t.cfg.auditSecret }); // P5-B1: an active deck, written into this app's audit chain
    const boss = t.account({ isMainAdmin: true });
    const op = t.account({ isMainAdmin: false });
    assert.equal((await t.send('POST', '/pin', boss, { newPin: PIN })).status, 201);
    assert.equal((await t.send('POST', '/operators', boss, { userId: op.user.id, pin: PIN })).status, 201);
    assert.equal((await t.send('PATCH', '/settings/operator_commission_bp', boss, { value: 1500, expectedVersion: 0, pin: PIN })).status, 200);
    const created = await t.send('POST', '/rounds', op, { drawMode: opts.mode ?? 'manual-keyed' });
    assert.equal(created.status, 201, created.text);
    const id = (created.json['round'] as { id: string }).id;
    if (opts.start !== false) {
      await selectPatterns(f, { auditSecret: t.cfg.auditSecret, roundId: id }); // P5-C: so it can start
      assert.equal((await t.send('POST', `/rounds/${id}/start`, op)).status, 200);
    }
    const keyed = (who: Account | string | null, body: unknown) => t.send('POST', `/rounds/${id}/draws/keyed`, who, body);
    const pair = (who: Account, expectedDrawCount: number, ball: unknown, ballConfirm: unknown) => keyed(who, { expectedDrawCount, ball, ballConfirm });
    const stream = async (who: Account, path: '/events' | '/tv/events', lastEventId?: string) => {
      const headers: Record<string, string> = { Authorization: `Bearer ${who.token}` };
      if (lastEventId !== undefined) headers['Last-Event-ID'] = lastEventId;
      const res = await t.app.handle(new Request(`http://localhost${path}`, { headers }));
      assert.equal(res.status, 200, res.status === 200 ? '' : await res.text());
      return new SseReader(res.body!);
    };
    return { t, boss, op, id, keyed, pair, stream };
  }

  pgTest('KH1 and KH5: a matching pair from an operator and from a main admin: 201 { draw, drawCount, remaining } with source keyed', async () => {
    const f = await db.fresh();
    const w = await world(f);
    const a = await w.pair(w.op, 0, 7, 7);
    assert.equal(a.status, 201, a.text);
    assert.deepEqual(Object.keys(a.json).sort(), ['draw', 'drawCount', 'remaining', 'win']); // W1c: + win
    assert.equal(a.json['win'], null, 'W1c: no sold card, no detection');
    assert.deepEqual([(a.json['draw'] as Record<string, unknown>)['ball'], (a.json['draw'] as Record<string, unknown>)['source'], a.json['drawCount'], a.json['remaining']], [7, 'keyed', 1, 74]);
    const b = await w.pair(w.boss, 1, 8, 8);
    assert.equal(b.status, 201, b.text);
    assert.equal(await drawRows(f, w.id), 2);
    await w.t.hub.close();
  });

  pgTest('KH2: a mismatch: 422 keyed_mismatch; the answer holds neither number; no draw; one rejection record; nothing logged', async () => {
    const f = await db.fresh();
    const w = await world(f);
    const r = await w.pair(w.op, 0, 61, 62);
    assert.equal(r.status, 422, r.text);
    assert.equal(r.json['code'], 'keyed_mismatch');
    assert.doesNotMatch(r.text, ENTERED);
    assert.equal(await drawRows(f, w.id), 0);
    assert.equal(await rejections(f, w.id), 1);
    assert.ok(!w.t.logs.some((l) => ENTERED.test(l) || l.includes('keyed')), 'a 4xx refusal is not logged');
    await w.t.hub.close();
  });

  pgTest('KH3 and KH11: ballConfirm missing, or either entry as text: 400 invalid_input naming the field; nothing written', async () => {
    const f = await db.fresh();
    const w = await world(f);
    const before = await allAudits(f);
    const cases: ReadonlyArray<readonly [unknown, string]> = [
      [{ expectedDrawCount: 0, ball: 7 }, 'ballConfirm'],
      [{ expectedDrawCount: 0, ball: 7, ballConfirm: null }, 'ballConfirm'],
      [{ expectedDrawCount: 0, ball: '7', ballConfirm: '7' }, 'ball'],
      [{ expectedDrawCount: 0, ball: 7, ballConfirm: '7' }, 'ballConfirm'],
      [{ expectedDrawCount: 0, ball: 7, ballConfirm: 76 }, 'ballConfirm'],
      [{ expectedDrawCount: 0, ballConfirm: 7 }, 'ball'],
    ];
    for (const [body, field] of cases) {
      const r = await w.keyed(w.op, body);
      assert.equal(r.status, 400, `${JSON.stringify(body)}: ${r.text}`);
      assert.equal(r.json['code'], 'invalid_input');
      assert.equal(r.json['field'], field, JSON.stringify(body));
    }
    assert.equal(await allAudits(f), before);
    assert.equal(await drawRows(f, w.id), 0);
    await w.t.hub.close();
  });

  pgTest('KH4: an extra field (pin, clientRequestId): 400 unknown_field; no PIN is ever read or spent on this route', async () => {
    const f = await db.fresh();
    const w = await world(f);
    for (const extra of [{ pin: PIN }, { clientRequestId: 'req-00000001' }]) {
      const r = await w.keyed(w.op, { expectedDrawCount: 0, ball: 7, ballConfirm: 7, ...extra });
      assert.equal(r.status, 400, r.text);
      assert.equal(r.json['code'], 'unknown_field');
    }
    assert.equal(await drawRows(f, w.id), 0);
    await w.t.hub.close();
  });

  pgTest('KH6 and KH12: signed out, not allowlisted, revoked, or signed out by POST /logout before the pair: refused; no draw, no rejection', async () => {
    const f = await db.fresh();
    const w = await world(f, { revocations: true });
    const stranger = w.t.account({ isMainAdmin: false });
    const before = await allAudits(f);
    const none = await w.keyed(null, { expectedDrawCount: 0, ball: 61, ballConfirm: 62 });
    assert.equal(none.status, 401, none.text);
    const out = await w.pair(stranger, 0, 61, 62);
    assert.equal(out.status, 403, out.text);
    assert.equal(out.json['code'], 'not_operator');
    const gone = w.t.account({ isMainAdmin: false });
    assert.equal((await w.t.send('POST', '/operators', w.boss, { userId: gone.user.id, pin: PIN })).status, 201);
    w.t.revokeSession(gone);
    const revoked = await w.pair(gone, 0, 61, 62);
    assert.equal(revoked.status, 401, `a session the online side revoked (first use, nothing cached): ${revoked.text}`);
    const logout = await w.t.send('POST', '/logout', w.op);
    assert.equal(logout.status, 204, `the operator signs out: ${logout.text}`);
    const late = await w.pair(w.op, 0, 7, 7);
    assert.equal(late.status, 401, `after logout: ${late.text}`);
    const lateMismatch = await w.pair(w.op, 0, 61, 62);
    assert.equal(lateMismatch.status, 401);
    assert.equal(await drawRows(f, w.id), 0);
    assert.equal(await rejections(f, w.id), 0);
    const added = (await f.pool.query('SELECT action FROM physical_audit ORDER BY seq OFFSET $1', [before])).rows.map((r) => String(r['action']));
    assert.ok(!added.some((x) => x.startsWith('draw.')), `no draw or rejection record: ${added.join(', ')}`);
    assert.deepEqual(added, ['pin.verified', 'operator.added', 'session.revoked'], 'only the setup (adding `gone` with the PIN, the logout): the refusals write nothing');
    await w.t.hub.close();
  });

  pgTest('KH7 and KH8: 5 matching pairs at once with the same count: one 201, four stale; 5 mismatches at once: five 422, five rejections, no draw', async () => {
    const f = await db.fresh();
    const w = await world(f);
    const race = await Promise.all([11, 12, 13, 14, 15].map((b) => w.pair(w.op, 0, b, b)));
    assert.deepEqual(race.map((r) => r.status).sort(), [201, 409, 409, 409, 409]);
    assert.ok(race.filter((r) => r.status === 409).every((r) => r.json['code'] === 'stale'));
    const bad = await Promise.all(Array.from({ length: 5 }, () => w.pair(w.op, 1, 61, 62)));
    assert.deepEqual(bad.map((r) => [r.status, r.json['code']]), Array.from({ length: 5 }, () => [422, 'keyed_mismatch']));
    assert.equal(await rejections(f, w.id), 5);
    const payloads = (await f.pool.query(`SELECT payload FROM physical_audit WHERE action = 'draw.keyed_rejected' AND round_id = $1`, [w.id])).rows.map((r) => JSON.parse(String(r['payload'])) as unknown);
    for (const p of payloads) assert.deepEqual(p, { roundId: w.id, expectedDrawCount: 1 });
    assert.equal(await drawRows(f, w.id), 1);
    await w.t.hub.close();
  });

  pgTest('KH9 and KH10: a paused keyed round is 409 round_not_drawing; a manual-server round is 409 wrong_draw_mode; no rejection either way', async () => {
    const f = await db.fresh();
    const w = await world(f);
    assert.equal((await w.t.send('POST', `/rounds/${w.id}/pause`, w.op)).status, 200);
    for (const [a, b] of [[7, 7], [61, 62]]) {
      const r = await w.pair(w.op, 0, a, b);
      assert.deepEqual([r.status, r.json['code']], [409, 'round_not_drawing'], r.text);
    }
    assert.equal(await rejections(f, w.id), 0);
    const g = await db.fresh();
    const s = await world(g, { mode: 'manual-server' });
    for (const [a, b] of [[7, 7], [61, 62]]) {
      const r = await s.pair(s.op, 0, a, b);
      assert.deepEqual([r.status, r.json['code']], [409, 'wrong_draw_mode'], r.text);
    }
    assert.equal(await rejections(g, s.id), 0);
    await w.t.hub.close();
    await s.t.hub.close();
  });

  pgTest('KR1, KR2, KR4 and KR5: a mismatch then an accepted pair: each stream gets exactly one draw.number; the rejection never appears; TV keeps its fields', async () => {
    const f = await db.fresh();
    const w = await world(f);
    const second = w.t.account({ isMainAdmin: false });
    assert.equal((await w.t.send('POST', '/operators', w.boss, { userId: second.user.id, pin: PIN })).status, 201);
    const tv = await w.stream(w.op, '/tv/events');
    const ops = await w.stream(w.op, '/events');
    const ops2 = await w.stream(second, '/events');
    for (const s of [tv, ops, ops2]) assert.ok(await s.read((x) => x.events.length >= 1), 'the snapshot');
    const tvSnap = payload(tv.events[0]!);

    assert.equal((await w.pair(w.op, 0, 61, 62)).status, 422);
    await tv.read(() => false, 300); // nothing arrives for the rejection
    assert.equal(tv.events.length, 1, 'no TV event for a rejection');
    assert.equal(ops.events.filter((m) => m.event !== 'game.snapshot').length, 0, 'no operator event for a rejection');

    // KR4: a TV snapshot taken after the mismatch is unchanged
    const tvAfter = await w.stream(w.op, '/tv/events');
    assert.ok(await tvAfter.read((x) => x.events.length >= 1));
    assert.deepEqual(payload(tvAfter.events[0]!), tvSnap, 'drawnNumbers and drawnCount unchanged by the rejection');
    await tvAfter.cancel();

    assert.equal((await w.pair(w.op, 0, 7, 7)).status, 201);
    for (const s of [tv, ops, ops2]) assert.ok(await s.read((x) => x.events.some((m) => m.event === 'draw.number')), 'the accepted draw arrives');
    await tv.read(() => false, 200);
    for (const [name, s] of [['tv', tv], ['ops', ops], ['ops2', ops2]] as const) {
      const d = s.events.filter((m) => m.event === 'draw.number');
      assert.equal(d.length, 1, `${name}: exactly one draw.number`);
      assert.equal(payload(d[0]!)['number'], 7);
      assert.equal(payload(d[0]!)['order'], 1);
      assert.ok(!s.raw.includes('keyed_rejected') && !s.raw.includes('ballConfirm') && !s.raw.includes('expectedDrawCount'), `${name}: nothing of the rejection`);
      assert.doesNotMatch(s.raw.replace(/^id: .*$/gm, ''), ENTERED, `${name}: no entered number outside the event ids`);
    }
    assert.equal(payload(ops.events.find((m) => m.event === 'draw.number')!)['source'], 'keyed', 'the operator copy keeps the source');
    assert.ok(!tv.raw.includes('"source"'), 'the TV copy has none');
    const tvDraw = payload(tv.events.find((m) => m.event === 'draw.number')!);
    assert.deepEqual(Object.keys(tvDraw).sort(), ['drawnCount', 'label', 'number', 'order', 'roundId']);
    assert.equal(tvDraw['drawnCount'], 1, 'the remaining count follows the accepted draw only (75 - 1)');
    for (const s of [tv, ops, ops2]) await s.cancel();
    await w.t.hub.close();
  });

  pgTest('KR3: Last-Event-ID replay across a rejection, on both streams: only the accepted draw; the id gap of the rejection is skipped', async () => {
    const f = await db.fresh();
    const w = await world(f);
    const last = await n(f.pool, 'SELECT max(seq)::int AS n FROM physical_audit');
    assert.equal((await w.pair(w.op, 0, 61, 62)).status, 422);
    const rejectedSeq = await n(f.pool, `SELECT max(seq)::int AS n FROM physical_audit WHERE action = 'draw.keyed_rejected'`);
    assert.equal((await w.pair(w.op, 0, 7, 7)).status, 201);
    const drawSeq = await n(f.pool, `SELECT max(seq)::int AS n FROM physical_audit WHERE action = 'draw.number'`);
    assert.ok(rejectedSeq > last && drawSeq > rejectedSeq);
    for (const path of ['/events', '/tv/events'] as const) {
      const s = await w.stream(w.op, path, String(last));
      assert.ok(await s.read((x) => x.events.some((m) => m.event === 'draw.number')), path);
      await s.read(() => false, 200);
      const replayed = s.events.filter((m) => m.event !== 'game.snapshot');
      assert.deepEqual(replayed.map((m) => [m.id, m.event]), [[drawSeq, 'draw.number']], `${path}: the replay holds the accepted draw only`);
      assert.ok(!s.events.some((m) => m.id === rejectedSeq), `${path}: never the rejection's seq`);
      await s.cancel();
    }
    await w.t.hub.close();
  });
});
