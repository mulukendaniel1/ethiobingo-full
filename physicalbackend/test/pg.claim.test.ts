// W1d: the claim check through the real app (test/helpers/httpAccess.ts) on a real PostgreSQL test schema (migrations up to 0015),
// and the winner notification on the operator and TV streams.
//   POST /rounds/:roundId/claims { cartela, clientRequestId }   claim.check: operator and main admin, no fresh check, no PIN
// Every answer is checked against what the database stored (physical_claim_checks and the audit chain); duplicates (D3) write one
// claim.duplicate record naming the original check and no row; a forged body is refused before anything is read.
import { describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { formatCartelaCode } from '../src/domain/cartela.ts';
import { projectForTv } from '../src/realtime/events.ts';
import { useGameFixture } from './helpers/gameFixture.ts';
import { buildAccessApp, CLAIM_ROUTES, type Account } from './helpers/httpAccess.ts';
import { TestDb, pgConfigured, pgTest, type FreshSchema } from './helpers/pgTestDb.ts';
import { SseReader } from './helpers/sseRead.ts';
import { winningNumbers } from './helpers/winPending.ts';

const PIN = '482916';
const CLAIM_FIELDS = ['cartelaCode', 'cartelaNumber', 'checkedAt', 'checkedBy', 'drawCount', 'id', 'patterns', 'pendingConfirmation', 'result', 'state'];

describe('claim checks against a real PostgreSQL test database', () => {
  let db: TestDb;
  before(async () => {
    if (pgConfigured) db = await TestDb.open();
  });
  after(async () => {
    await db?.close();
  });

  const count = async (f: FreshSchema, table: string) => Number((await f.pool.query(`SELECT count(*)::int AS n FROM ${table}`)).rows[0]?.['n']);
  const auditsOf = async (f: FreshSchema, action: string) =>
    (await f.pool.query(`SELECT actor_id, round_id, payload FROM physical_audit WHERE action = $1 ORDER BY seq`, [action])).rows.map((r) => ({
      actorId: String(r['actor_id']), roundId: String(r['round_id']), payload: JSON.parse(String(r['payload'])) as Record<string, unknown>,
    }));
  const checks = async (f: FreshSchema) =>
    (await f.pool.query(`SELECT id, cartela_number, draw_count, round_state, result, patterns, checked_by FROM physical_claim_checks ORDER BY checked_at, id`)).rows;

  // A main admin with a PIN, an allowlisted operator, an approved commission, a deck with cartelas 1-20 registered, and one keyed
  // round with patterns row1, cartelas 1 and 2 sold. `start` starts it.
  async function world(f: FreshSchema) {
    const t = buildAccessApp(f.pool, { sales: { countActiveSales: async () => 1 } });
    await useGameFixture(f, { auditSecret: t.cfg.auditSecret, register: '1-20' });
    const boss = t.account({ isMainAdmin: true });
    const op = t.account({ isMainAdmin: false });
    const stranger = t.account({ isMainAdmin: false }); // not on the allowlist
    assert.equal((await t.send('POST', '/pin', boss, { newPin: PIN })).status, 201);
    assert.equal((await t.send('POST', '/operators', boss, { userId: op.user.id, pin: PIN })).status, 201);
    assert.equal((await t.send('PATCH', '/settings/operator_commission_bp', boss, { value: 1500, expectedVersion: 0, pin: PIN })).status, 200);
    const created = await t.send('POST', '/rounds', op, { drawMode: 'manual-keyed' });
    assert.equal(created.status, 201, created.text);
    const roundId = String((created.json['round'] as Record<string, unknown>)['id']);
    const p = await t.send('POST', `/rounds/${roundId}/patterns`, boss, { patterns: ['row1'], expectedRevision: 0, clientRequestId: 'pat-req-0001', pin: PIN });
    assert.equal(p.status, 201, p.text);
    for (const c of [1, 2]) {
      const s = await t.send('POST', `/rounds/${roundId}/sales`, op, { cartela: c, playerLabel: `Player ${c}`, clientRequestId: `sale-req-000${c}` });
      assert.equal(s.status, 201, s.text);
    }
    let drawn = 0;
    const start = async () => assert.equal((await t.send('POST', `/rounds/${roundId}/start`, op)).status, 200);
    const key = async (ball: number) => {
      const r = await t.send('POST', `/rounds/${roundId}/draws/keyed`, op, { expectedDrawCount: drawn, ball, ballConfirm: ball });
      assert.equal(r.status, 201, r.text);
      drawn += 1;
      return r.json;
    };
    // Keys cartela 1's row1 numbers; the last one completes it (cartela 2 may complete on the same ball).
    const win = async () => {
      let last: Record<string, unknown> = {};
      for (const n of await winningNumbers(f, roundId)) last = await key(n);
      assert.notEqual(last['win'], null, 'the last key detects the win');
      return last['win'] as { cartelas: number[] };
    };
    const claim = (who: Account | null, body: Record<string, unknown>, id = roundId) => t.send('POST', `/rounds/${id}/claims`, who, body);
    return { t, boss, op, stranger, roundId, start, key, win, claim };
  }

  pgTest('access: no session 401, a person not on the allowlist 403, nothing read or written; an operator and a main admin may check', async () => {
    const f = await db.fresh({ poolMax: 3 });
    const { op, boss, stranger, start, claim } = await world(f);
    await start();
    const before = await count(f, 'physical_audit');
    for (const [m, p, body] of CLAIM_ROUTES) { // W1e: the board (GET) too, each with its own method
      const t = buildAccessApp(f.pool);
      assert.equal((await t.send(m, p, null, body)).status, 401, `${m} ${p}`);
    }
    assert.equal((await claim(null, { cartela: 1, clientRequestId: 'claim-req-0001' })).status, 401);
    const denied = await claim(stranger, { cartela: 1, clientRequestId: 'claim-req-0001' });
    assert.equal(denied.status, 403, denied.text);
    assert.deepEqual([await count(f, 'physical_claim_checks'), await count(f, 'physical_audit')], [0, before]);
    assert.equal((await claim(op, { cartela: 1, clientRequestId: 'claim-req-0001' })).status, 201);
    assert.equal((await claim(boss, { cartela: 2, clientRequestId: 'claim-req-0002' })).status, 201);
    assert.deepEqual((await checks(f)).map((r) => r['checked_by']).sort(), [boss.user.id, op.user.id].sort());
    await f.pool.end();
  });

  pgTest('every result, as stored: not_registered, not_sold, not_won; a printed code works; each check has exactly its claim.checked record', async () => {
    const f = await db.fresh({ poolMax: 3 });
    const { op, roundId, start, key, claim } = await world(f);
    await start();
    await key(75); // not on row1 of cartela 1 unless it is: either way no win, the check is not_won or still not complete
    const cases: Array<[unknown, number, string]> = [[300, 300, 'not_registered'], [5, 5, 'not_sold'], [formatCartelaCode(1), 1, 'not_won']];
    let i = 0;
    for (const [cartela, number, result] of cases) {
      const r = await claim(op, { cartela, clientRequestId: `claim-req-000${++i}` });
      assert.equal(r.status, 201, r.text);
      assert.deepEqual([r.json['replayed'], r.json['duplicate']], [false, false]);
      const c = r.json['claim'] as Record<string, unknown>;
      assert.deepEqual(Object.keys(c).sort(), CLAIM_FIELDS);
      assert.deepEqual([c['cartelaNumber'], c['result'], c['patterns'], c['drawCount'], c['state'], c['pendingConfirmation'], c['checkedBy']], [number, result, [], 1, 'drawing', false, op.user.id]);
    }
    const stored = await checks(f);
    assert.deepEqual(stored.map((r) => [Number(r['cartela_number']), r['result'], Number(r['draw_count']), r['round_state']]), [[300, 'not_registered', 1, 'drawing'], [5, 'not_sold', 1, 'drawing'], [1, 'not_won', 1, 'drawing']]);
    const recs = await auditsOf(f, 'claim.checked');
    assert.deepEqual(recs.map((a) => [a.actorId, a.roundId, a.payload['claimId'], a.payload['result']]), stored.map((r) => [op.user.id, roundId, r['id'], r['result']]));
    await f.pool.end();
  });

  pgTest('a win: the candidate with its patterns while win_pending (waiting for the main admin), and not_won for a sold card it did not complete', async () => {
    const f = await db.fresh({ poolMax: 3 });
    const { op, boss, start, win, claim } = await world(f);
    await start();
    const { cartelas } = await win();
    assert.ok(cartelas.includes(1));
    const c1 = await claim(boss, { cartela: 1, clientRequestId: 'claim-req-0001' });
    assert.equal(c1.status, 201, c1.text);
    const claim1 = c1.json['claim'] as Record<string, unknown>;
    assert.deepEqual([claim1['result'], claim1['patterns'], claim1['state'], claim1['pendingConfirmation']], ['candidate', ['row1'], 'win_pending', true]);
    const c2 = await claim(op, { cartela: 2, clientRequestId: 'claim-req-0002' });
    assert.equal((c2.json['claim'] as Record<string, unknown>)['result'], cartelas.includes(2) ? 'candidate' : 'not_won');
    const round = (await f.pool.query(`SELECT state FROM physical_rounds`)).rows[0]?.['state'];
    assert.equal(round, 'win_pending', 'a check never changes the round');
    assert.equal(await count(f, 'physical_win_candidates'), cartelas.length, 'a check never adds a candidate');
    await f.pool.end();
  });

  pgTest('D3: the same cartela at the same draw count is a duplicate: 200 with the original, one claim.duplicate record naming it, no row', async () => {
    const f = await db.fresh({ poolMax: 3 });
    const { op, boss, roundId, start, key, claim } = await world(f);
    await start();
    const first = await claim(op, { cartela: 1, clientRequestId: 'claim-req-0001' });
    assert.equal(first.status, 201);
    const original = first.json['claim'] as Record<string, unknown>;
    const dup = await claim(boss, { cartela: 1, clientRequestId: 'claim-req-0002' });
    assert.equal(dup.status, 200, dup.text);
    assert.deepEqual([dup.json['replayed'], dup.json['duplicate'], dup.json['claim']], [false, true, original]);
    assert.equal(await count(f, 'physical_claim_checks'), 1);
    assert.deepEqual(await auditsOf(f, 'claim.duplicate'), [
      { actorId: boss.user.id, roundId, payload: { claimId: original['id'], cartelaNumber: 1, drawCount: 0, clientRequestId: 'claim-req-0002' } },
    ]);
    // The duplicate request again: replayed as a duplicate, no second record. The first request again: replayed, nothing written.
    const again = await claim(boss, { cartela: 1, clientRequestId: 'claim-req-0002' });
    assert.deepEqual([again.status, again.json['replayed'], again.json['duplicate'], again.json['claim']], [200, true, true, original]);
    const replay = await claim(op, { cartela: 1, clientRequestId: 'claim-req-0001' });
    assert.deepEqual([replay.status, replay.json['replayed'], replay.json['duplicate'], replay.json['claim']], [200, true, false, original]);
    assert.deepEqual([(await auditsOf(f, 'claim.duplicate')).length, (await auditsOf(f, 'claim.checked')).length], [1, 1]);
    // After another ball the same cartela is a new check.
    await key(75);
    const later = await claim(op, { cartela: 1, clientRequestId: 'claim-req-0003' });
    assert.deepEqual([later.status, (later.json['claim'] as Record<string, unknown>)['drawCount']], [201, 1]);
    await f.pool.end();
  });

  pgTest('concurrent checks of one cartela: exactly one row; every other request is a duplicate naming it, each with its own record', async () => {
    const f = await db.fresh({ poolMax: 6 });
    const { op, boss, start, claim } = await world(f);
    await start();
    const results = await Promise.all(Array.from({ length: 5 }, (_, i) => claim(i % 2 === 0 ? op : boss, { cartela: 1, clientRequestId: `claim-race-000${i}` })));
    assert.deepEqual(results.map((r) => r.status).sort(), [200, 200, 200, 200, 201], results.map((r) => r.text).join('\n'));
    const rows = await checks(f);
    assert.equal(rows.length, 1);
    const dups = await auditsOf(f, 'claim.duplicate');
    assert.equal(dups.length, 4);
    for (const d of dups) assert.equal(d.payload['claimId'], rows[0]?.['id']);
    assert.deepEqual(new Set(dups.map((d) => d.payload['clientRequestId'])).size, 4);
    await f.pool.end();
  });

  pgTest('refusals, nothing written: a forged body (result, patterns, state, actor), bad input, a reused request id, a selling round, an unknown round', async () => {
    const f = await db.fresh({ poolMax: 3 });
    const { op, roundId, start, claim } = await world(f);
    const selling = await claim(op, { cartela: 1, clientRequestId: 'claim-req-0001' });
    assert.deepEqual([selling.status, selling.json['code']], [409, 'round_not_claimable']);
    await start();
    const before = await count(f, 'physical_audit');
    for (const forged of [{ result: 'candidate' }, { patterns: ['row1'] }, { state: 'win_pending' }, { drawCount: 5 }, { actorId: 'admin-1' }, { checkedBy: 'admin-1' }, { claimId: 'x' }]) {
      const r = await claim(op, { cartela: 1, clientRequestId: 'claim-req-0001', ...forged });
      assert.deepEqual([r.status, r.json['code']], [400, 'unknown_field'], JSON.stringify(forged));
    }
    for (const bad of [{ cartela: 0 }, { cartela: 401 }, { cartela: 'PB-001-x' }, { cartela: 1, clientRequestId: 'short' }, { clientRequestId: 'claim-req-0009' }]) {
      const r = await claim(op, { clientRequestId: 'claim-req-0001', ...bad });
      assert.deepEqual([r.status, r.json['code']], [400, 'invalid_input'], JSON.stringify(bad));
    }
    assert.equal((await claim(op, { cartela: 1, clientRequestId: 'claim-req-0001' }, 'no-such-round')).status, 404);
    assert.deepEqual([await count(f, 'physical_claim_checks'), await count(f, 'physical_audit')], [0, before]);
    assert.equal((await claim(op, { cartela: 1, clientRequestId: 'claim-req-0001' })).status, 201);
    const reused = await claim(op, { cartela: 2, clientRequestId: 'claim-req-0001' });
    assert.deepEqual([reused.status, reused.json['code']], [409, 'idempotency_conflict']);
    assert.equal(await count(f, 'physical_claim_checks'), 1);
    assert.ok(roundId);
    await f.pool.end();
  });

  pgTest('a check can never be forged in SQL either: a row that does not match the facts, or one without its record, is refused', async () => {
    const f = await db.fresh({ poolMax: 3 });
    const { roundId, start } = await world(f);
    await start();
    const insert = (result: string) =>
      f.pool.query(`INSERT INTO physical_claim_checks (id, round_id, cartela_number, draw_count, round_state, result, patterns, client_request_id, checked_by)
                    VALUES ('forged-1', $1, 1, 0, 'drawing', $2, '{}', 'forged-req-01', 'op-1')`, [roundId, result]);
    await assert.rejects(insert('not_registered'), /must record the round state, the draw count and the result as they are now/);
    await assert.rejects(insert('not_won'), /needs exactly one matching claim.checked audit record/);
    assert.equal(await count(f, 'physical_claim_checks'), 0);
    await f.pool.end();
  });

  // W1e (owner decision): the TV is told win_pending ("Checking a possible BINGO") but never a cartela; claim checks and duplicates
  // are operator-stream signals (W1d kept them out); a stream that resumes after a break loses none of them.
  pgTest('the win on the streams: win.detected with the cartelas for the operator, without them for the TV; claim events for the operator only', async () => {
    const f = await db.fresh({ poolMax: 4 });
    const { t, op, roundId, start, win, claim } = await world(f);
    await start();
    const opConn = await t.hub.connect({ lastEventId: null, authorize: async () => true });
    const tvConn = await t.hub.connect({ lastEventId: null, authorize: async () => true, audience: 'tv', project: projectForTv });
    assert.ok(opConn.ok && tvConn.ok);
    const ops = new SseReader(opConn.stream);
    const tv = new SseReader(tvConn.stream);
    await ops.read((x) => x.events.length >= 1);
    await tv.read((x) => x.events.length >= 1);
    const { cartelas } = await win();
    const first = await claim(op, { cartela: 1, clientRequestId: 'claim-req-0001' });
    assert.equal(first.status, 201, first.text);
    const claimId = String((first.json['claim'] as Record<string, unknown>)['id']);
    assert.equal((await claim(op, { cartela: 1, clientRequestId: 'claim-req-0002' })).status, 200); // a duplicate
    await t.hub.flush();
    assert.ok(await ops.read((x) => x.events.some((e) => e.event === 'claim.duplicate')), ops.raw);
    const detected = ops.events.find((e) => e.event === 'win.detected')!;
    const drawn = ops.events.filter((e) => e.event === 'draw.number').length;
    // An SSE message's data is the whole event { type, at, data }.
    const inner = (m: { data: unknown }) => (m.data as { data: unknown }).data;
    assert.deepEqual(inner(detected), { roundId, state: 'win_pending', drawMode: 'manual-keyed', drawnCount: drawn, cartelas });
    const checked = ops.events.find((e) => e.event === 'claim.checked')!;
    const dup = ops.events.find((e) => e.event === 'claim.duplicate')!;
    assert.deepEqual(inner(checked), { roundId, claimId, cartelaNumber: 1, drawCount: drawn, result: 'candidate' });
    assert.deepEqual(inner(dup), { roundId, claimId, cartelaNumber: 1, drawCount: drawn });
    assert.ok(Number(detected.id) < Number(checked.id) && Number(checked.id) < Number(dup.id), 'in audit order');
    for (const s of ['claim-req-0001', 'claim-req-0002', op.user.id, 'Player 1', 'row1']) assert.ok(!JSON.stringify([inner(checked), inner(dup)]).includes(s), s);
    assert.ok(await tv.read((x) => x.events.some((e) => e.event === 'win.detected')), tv.raw);
    const tvWin = tv.events.find((e) => e.event === 'win.detected')!;
    assert.deepEqual(inner(tvWin), { roundId, state: 'win_pending', drawMode: 'manual-keyed', drawnCount: drawn });
    assert.equal(tvWin.id, detected.id, 'the same audit record, the same event id');
    assert.ok(!tv.raw.includes('cartelas') && !tv.raw.includes('claim.') && !tv.raw.includes('Player'), tv.raw);
    // A TV that connects now sees the round as win_pending in its snapshot.
    const late = await t.hub.connect({ lastEventId: null, authorize: async () => true, audience: 'tv', project: projectForTv });
    assert.ok(late.ok);
    const lateTv = new SseReader(late.stream);
    assert.ok(await lateTv.read((x) => x.events.length >= 1));
    assert.equal(lateTv.events[0]?.event, 'game.snapshot');
    assert.equal((inner(lateTv.events[0]!) as { round: { state: string } }).round.state, 'win_pending');
    await t.hub.close();
    await f.pool.end();
  });

  pgTest('a disconnect loses nothing: a stream resuming from its last id before the win gets the detection and the claim events, once, in order', async () => {
    const f = await db.fresh({ poolMax: 4 });
    const { t, op, start, key, win, claim } = await world(f);
    await start();
    await key(75); // one ball before the break, as in the D3 test above (not one of cartela 1's row1 numbers in this fixture)
    const before = await t.hub.connect({ lastEventId: null, authorize: async () => true });
    assert.ok(before.ok);
    const r0 = new SseReader(before.stream);
    assert.ok(await r0.read((x) => x.events.length >= 1));
    const resumeAt = Number(r0.events[0]!.id); // the snapshot's id: the last event this dashboard saw before it went away
    await t.hub.close(); // the break: every stream ends
    const { cartelas } = await win();
    assert.equal((await claim(op, { cartela: 1, clientRequestId: 'claim-req-0001' })).status, 201);
    assert.equal((await claim(op, { cartela: 1, clientRequestId: 'claim-req-0002' })).status, 200);
    for (const audience of ['operator', 'tv'] as const) {
      const hub = buildAccessApp(f.pool).hub; // a fresh hub, as after a server restart: the replay comes from PostgreSQL
      const c = await hub.connect({ lastEventId: resumeAt, authorize: async () => true, ...(audience === 'tv' ? { audience, project: projectForTv } : {}) });
      assert.ok(c.ok, audience);
      const r = new SseReader(c.stream);
      const want = audience === 'tv' ? 'win.detected' : 'claim.duplicate';
      assert.ok(await r.read((x) => x.events.some((e) => e.event === want)), r.raw);
      const types = r.events.map((e) => e.event);
      assert.equal(types[0] === 'game.snapshot', false, `${audience}: a replay, not a fresh snapshot`);
      assert.equal(types.filter((x) => x === 'win.detected').length, 1, audience);
      const ids = r.events.map((e) => Number(e.id));
      assert.deepEqual(ids, [...ids].sort((a, b) => a - b), `${audience}: in order`);
      assert.ok(ids.every((id) => id > resumeAt), `${audience}: nothing at or before the resume point again`);
      if (audience === 'operator') {
        assert.deepEqual(types.filter((x) => (x ?? '').startsWith('claim.')), ['claim.checked', 'claim.duplicate']);
        const w = r.events.find((e) => e.event === 'win.detected')!;
        assert.deepEqual(((w.data as { data: { cartelas: number[] } }).data).cartelas, cartelas);
      } else {
        assert.ok(!r.raw.includes('claim.') && !r.raw.includes('cartelas'), r.raw);
      }
      await hub.close();
    }
    await f.pool.end();
  });

  pgTest('GET /rounds/:roundId/claims: the board with the detection, every check with its status and duplicate count, numbers only', async () => {
    const f = await db.fresh({ poolMax: 3 });
    const { t, op, boss, stranger, roundId, start, key, win, claim } = await world(f);
    const board = async (who: Account | null, id = roundId) => t.send('GET', `/rounds/${id}/claims`, who);
    await start();
    let b = await board(op);
    assert.equal(b.status, 200, b.text);
    assert.deepEqual(b.json, { round: { id: roundId, roundNumber: (b.json['round'] as Record<string, unknown>)['roundNumber'], state: 'drawing', drawMode: 'manual-keyed', drawCount: 0 }, detection: null, claims: [], total: 0 });
    await key(75);
    assert.equal((await claim(op, { cartela: 5, clientRequestId: 'claim-req-0001' })).status, 201); // not sold
    const { cartelas } = await win();
    assert.equal((await claim(op, { cartela: 1, clientRequestId: 'claim-req-0002' })).status, 201);
    for (const req of ['claim-req-0003', 'claim-req-0004']) assert.equal((await claim(boss, { cartela: 1, clientRequestId: req })).status, 200); // two duplicates
    b = await board(boss);
    assert.equal(b.status, 200, b.text);
    const round = b.json['round'] as Record<string, unknown>;
    const det = b.json['detection'] as Record<string, unknown>;
    const drawn = Number(round['drawCount']);
    assert.deepEqual([round['state'], b.json['total']], ['win_pending', 2]);
    assert.deepEqual(Object.keys(det).sort(), ['ball', 'cartelas', 'detectedAt', 'drawSeq', 'status']);
    assert.deepEqual([det['status'], det['drawSeq']], ['pending', drawn]);
    const lastBall = (await f.pool.query('SELECT ball FROM physical_draws WHERE round_id = $1 AND seq = $2', [roundId, drawn])).rows[0]?.['ball'];
    assert.equal(det['ball'], Number(lastBall));
    assert.deepEqual((det['cartelas'] as Array<Record<string, unknown>>).map((c) => c['cartelaNumber']), cartelas);
    assert.deepEqual((det['cartelas'] as Array<Record<string, unknown>>)[0], { cartelaNumber: 1, cartelaCode: formatCartelaCode(1), patterns: ['row1'] });
    const listed = b.json['claims'] as Array<Record<string, unknown>>;
    assert.deepEqual(listed.map((c) => [c['cartelaNumber'], c['result'], c['status'], c['duplicates']]), [[1, 'candidate', 'pending', 2], [5, 'not_sold', 'not_sold', 0]], 'newest first');
    assert.deepEqual(Object.keys(listed[0]!).sort(), [...CLAIM_FIELDS, 'duplicates', 'status'].sort());
    for (const s of ['Player', 'player', 'soldBy', 'clientRequestId', 'claim-req-', PIN]) assert.ok(!b.text.includes(s), `the board never holds ${s}`);
    // access and refusals: nothing is written by a read
    const audits = await count(f, 'physical_audit');
    assert.equal((await board(null)).status, 401);
    assert.equal((await board(stranger)).status, 403);
    assert.equal((await board(op, 'no-such-round')).status, 404);
    assert.equal((await board(op, 'x'.repeat(65))).status, 400);
    assert.equal(await count(f, 'physical_audit'), audits, 'a read writes nothing');
    await f.pool.end();
  });
});
