// Stage 4H against a real PostgreSQL test database: the round and draw routes through the real app (createApp + plugins) with
// app.handle(). Every rule of the approved scope: authentication, roles, the cancel permission by round state (fresh check and PIN),
// expectedDrawCount checked inside the draw transaction, concurrent draws, the write gate, audit records and the audit chain, and no
// ball order, salt or internal object in any response or log. A round start needs a sold cartela: there are no sale routes yet, so
// most tests replace the sold count (`sales`); one test keeps the real count and is refused.
// P5-E (E-1): POST /draws and /draws/keyed refuse auto rounds (only the scheduler draws on them), so the manual draw cases use
// manual-server rounds; one test proves the refusal on an auto round.
import { describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { PostgresAuditStore } from '../src/db/postgresAuditStore.ts';
import type { SqlPool } from '../src/db/pgTypes.ts';
import { AuditLog } from '../src/lib/audit.ts';
import { TestDb, pgConfigured, pgTest, type FreshSchema } from './helpers/pgTestDb.ts';
import { useGameFixture } from './helpers/gameFixture.ts';
import { selectPatterns } from './helpers/patternFixture.ts';
import { ROUND_ROUTES, buildAccessApp, type Account } from './helpers/httpAccess.ts';

let db: TestDb;
const PIN = '482916';
const OP_PIN = '590341';
const ROUND_FIELDS = ['id', 'roundNumber', 'state', 'drawMode', 'priceSantim', 'winnersBp', 'operatorBp', 'playerLimit', 'orderCommitment',
  'createdAt', 'createdBy', 'startedAt', 'endedAt', 'cancelReason', 'version', 'deckId', 'drawIntervalMs']; // deckId: P5-B1; drawIntervalMs: P5-C
const DRAW_FIELDS = ['sequence', 'ball', 'source', 'drawnBy', 'drawnAt'];
const SOLD = { countActiveSales: async () => 1 };

const n = async (p: SqlPool, sql: string, v: unknown[] = []) => Number((await p.query(sql, v)).rows[0]?.['n']);
const audits = (f: FreshSchema, action: string) => n(f.pool, 'SELECT count(*)::int AS n FROM physical_audit WHERE action = $1', [action]);
const allAudits = (f: FreshSchema) => n(f.pool, 'SELECT count(*)::int AS n FROM physical_audit');
const drawRows = (f: FreshSchema, id: string) => n(f.pool, 'SELECT count(*)::int AS n FROM physical_draws WHERE round_id = $1', [id]);
// The hidden values of a round, read here only to prove they never leave the server. Never printed.
const hidden = async (f: FreshSchema, id: string) => {
  const r = (await f.pool.query(`SELECT array_to_string(ball_order, ',') AS o, order_salt AS s FROM physical_rounds WHERE id = $1`, [id])).rows[0];
  return { order: (r?.['o'] as string | null) ?? null, salt: (r?.['s'] as string | null) ?? null };
};

describe('Stage 4H round and draw routes against a real PostgreSQL test database', () => {
  before(async () => {
    if (pgConfigured) db = await TestDb.open();
  });
  after(async () => {
    await db?.close();
  });

  // A main admin with a PIN, an allowlisted operator with a PIN, and (unless told otherwise) an approved commission of 1500 bp.
  async function world(f: FreshSchema, opts: { commission?: boolean; realSales?: boolean; writes?: { open: boolean } } = {}) {
    const writes = opts.writes;
    const t = buildAccessApp(f.pool, { ...(opts.realSales ? {} : { sales: SOLD }), ...(writes ? { writesAllowed: () => writes.open } : {}) });
    await useGameFixture(f, { auditSecret: t.cfg.auditSecret }); // P5-B1: an active deck, written into this app's audit chain
    const boss = t.account({ isMainAdmin: true });
    const op = t.account({ isMainAdmin: false });
    assert.equal((await t.send('POST', '/pin', boss, { newPin: PIN })).status, 201);
    assert.equal((await t.send('POST', '/operators', boss, { userId: op.user.id, pin: PIN })).status, 201);
    assert.equal((await t.send('POST', '/pin', op, { newPin: OP_PIN })).status, 201);
    if (opts.commission !== false) {
      assert.equal((await t.send('PATCH', '/settings/operator_commission_bp', boss, { value: 1500, expectedVersion: 0, pin: PIN })).status, 200);
    }
    const create = async (who: Account, drawMode = 'auto') => {
      const r = await t.send('POST', '/rounds', who, { drawMode });
      assert.equal(r.status, 201, r.text);
      return r.json['round'] as Record<string, unknown> & { id: string };
    };
    const started = async (who: Account, drawMode = 'manual-server') => {
      const round = await create(who, drawMode);
      await selectPatterns(f, { auditSecret: t.cfg.auditSecret, roundId: round.id }); // P5-C: so it can start
      const r = await t.send('POST', `/rounds/${round.id}/start`, who);
      assert.equal(r.status, 200, r.text);
      return r.json['round'] as Record<string, unknown> & { id: string };
    };
    return { t, boss, op, create, started };
  }

  pgTest('an authenticated account that is not on the allowlist gets 403 not_operator on every round route; nothing is written', async () => {
    const f = await db.fresh();
    const { t } = await world(f);
    const stranger = t.account({ isMainAdmin: false });
    const before = await allAudits(f);
    for (const [m, p, b] of ROUND_ROUTES) {
      const r = await t.send(m, p, stranger, b);
      assert.equal(r.status, 403, `${m} ${p}`);
      assert.equal(r.json['code'], 'not_operator', `${m} ${p}`);
    }
    assert.equal(await allAudits(f), before);
    assert.equal(await n(f.pool, 'SELECT count(*)::int AS n FROM physical_rounds'), 0);
  });

  pgTest('create, list, live and view: exact DTO fields, the approved snapshot, round.created audited; client fields refused', async () => {
    const f = await db.fresh();
    const { t, op, create } = await world(f);
    const refused = await t.send('POST', '/rounds', op, { drawMode: 'auto', operatorBp: 0, role: 'main_admin' });
    assert.equal(refused.status, 400);
    assert.equal(refused.json['code'], 'unknown_field');
    assert.equal((await t.send('POST', '/rounds', op, { drawMode: 'turbo' })).json['field'], 'drawMode');
    assert.equal(await audits(f, 'round.created'), 0);

    const round = await create(op);
    assert.deepEqual(Object.keys(round), ROUND_FIELDS);
    assert.equal(round['state'], 'selling');
    assert.equal(round['operatorBp'], 1500);
    assert.equal(round['winnersBp'], 8500);
    assert.equal(round['priceSantim'], 1000);
    assert.equal(round['orderCommitment'], null, 'no order before the start');
    assert.equal(round['createdBy'], op.user.id);
    assert.equal(await audits(f, 'round.created'), 1);

    const again = await t.send('POST', '/rounds', op, { drawMode: 'auto' });
    assert.equal(again.status, 409);
    assert.equal(again.json['code'], 'round_already_live');

    const list = await t.send('GET', '/rounds', op);
    assert.equal(list.status, 200);
    assert.deepEqual((list.json['rounds'] as Array<{ id: string }>).map((r) => r.id), [round.id]);
    assert.equal((await t.send('GET', '/rounds?limit=1', op)).status, 200);
    assert.equal((await t.send('GET', '/rounds?limit=abc', op)).json['code'], 'invalid_parameter');
    const zero = await t.send('GET', '/rounds?limit=0', op);
    assert.equal(zero.status, 400);
    assert.equal(zero.json['field'], 'limit');
    assert.equal(((await t.send('GET', '/rounds/live', op)).json['round'] as { id: string }).id, round.id);
    const one = await t.send('GET', `/rounds/${round.id}`, op);
    assert.deepEqual(Object.keys(one.json['round'] as object), ROUND_FIELDS);
    const missing = await t.send('GET', '/rounds/no-such-round', op);
    assert.equal(missing.status, 404);
    assert.equal(missing.json['code'], 'round_not_found');
    assert.equal((await t.send('GET', '/rounds/bad%20id', op)).json['code'], 'invalid_parameter');
  });

  pgTest('no approved commission: creation refused 409, nothing written', async () => {
    const f = await db.fresh();
    const { t, op } = await world(f, { commission: false });
    const before = await allAudits(f);
    const r = await t.send('POST', '/rounds', op, { drawMode: 'auto' });
    assert.equal(r.status, 409);
    assert.equal(r.json['code'], 'commission_not_approved');
    assert.equal(await allAudits(f), before);
  });

  pgTest('with the real sold-cartela count (no sale routes yet) a start is refused: 409 transition_refused, reason no_sales', async () => {
    const f = await db.fresh();
    const { t, op, create } = await world(f, { realSales: true });
    const round = await create(op);
    const r = await t.send('POST', `/rounds/${round.id}/start`, op);
    assert.equal(r.status, 409);
    assert.equal(r.json['code'], 'transition_refused');
    assert.equal(r.json['reason'], 'no_sales');
    assert.equal(await audits(f, 'round.started'), 0);
  });

  pgTest('start, pause, resume: state moves audited; a paused round cannot draw; a refused move writes nothing', async () => {
    const f = await db.fresh();
    const { t, op, create } = await world(f);
    const round = await create(op, 'manual-server');
    assert.equal((await t.send('POST', `/rounds/${round.id}/pause`, op)).json['code'], 'transition_refused');
    await selectPatterns(f, { auditSecret: t.cfg.auditSecret, roundId: round.id }); // P5-C: so it can start
    const s = await t.send('POST', `/rounds/${round.id}/start`, op);
    assert.equal((s.json['round'] as { state: string }).state, 'drawing');
    assert.match(String((s.json['round'] as { orderCommitment: unknown }).orderCommitment), /^[0-9a-f]{64}$/, 'the public commitment is published');
    assert.equal((await t.send('POST', `/rounds/${round.id}/pause`, op)).status, 200);
    const blocked = await t.send('POST', `/rounds/${round.id}/draws`, op, { expectedDrawCount: 0 });
    assert.equal(blocked.status, 409);
    assert.equal(blocked.json['code'], 'round_not_drawing');
    assert.equal((await t.send('POST', `/rounds/${round.id}/resume`, op)).status, 200);
    assert.equal((await t.send('POST', `/rounds/${round.id}/draws`, op, { expectedDrawCount: 0 })).status, 201);
    for (const a of ['round.started', 'round.paused', 'round.resumed']) assert.equal(await audits(f, a), 1, a);
    assert.equal(await audits(f, 'draw.number'), 1);
  });

  pgTest('server draws: expectedDrawCount checked in the transaction; stale, missing and invalid counts draw nothing; history matches', async () => {
    const f = await db.fresh();
    const { t, op, started } = await world(f);
    const round = await started(op);
    const first = await t.send('POST', `/rounds/${round.id}/draws`, op, { expectedDrawCount: 0 });
    assert.equal(first.status, 201);
    assert.deepEqual(Object.keys(first.json), ['draw', 'drawCount', 'remaining', 'win']); // W1c: + win
    assert.equal(first.json['win'], null, 'W1c: no sold card, no detection');
    assert.deepEqual(Object.keys(first.json['draw'] as object), DRAW_FIELDS);
    assert.equal(first.json['drawCount'], 1);
    assert.equal(first.json['remaining'], 74);
    const stale = await t.send('POST', `/rounds/${round.id}/draws`, op, { expectedDrawCount: 0 });
    assert.equal(stale.status, 409);
    assert.equal(stale.json['code'], 'stale');
    for (const [b, field] of [[{}, 'expectedDrawCount'], [{ expectedDrawCount: '1' }, 'expectedDrawCount'], [{ expectedDrawCount: -1 }, 'expectedDrawCount']] as const) {
      const r = await t.send('POST', `/rounds/${round.id}/draws`, op, b);
      assert.equal(r.status, 400, JSON.stringify(b));
      assert.equal(r.json['field'], field);
    }
    assert.equal((await t.send('POST', `/rounds/${round.id}/draws`, op, { expectedDrawCount: 1, ball: 5 })).json['code'], 'unknown_field');
    assert.equal((await t.send('POST', `/rounds/${round.id}/draws/keyed`, op, { expectedDrawCount: 1, ball: 5, ballConfirm: 5 })).json['code'], 'wrong_draw_mode');
    assert.equal((await t.send('POST', `/rounds/${round.id}/draws`, op, { expectedDrawCount: 1 })).status, 201);
    assert.equal(await drawRows(f, round.id), 2);
    assert.equal(await audits(f, 'draw.number'), 2);
    const h = await t.send('GET', `/rounds/${round.id}/draws`, op);
    assert.equal(h.status, 200);
    assert.equal(h.json['drawCount'], 2);
    const stored = (await f.pool.query('SELECT seq, ball FROM physical_draws WHERE round_id = $1 ORDER BY seq', [round.id])).rows.map((r) => [Number(r['seq']), Number(r['ball'])]);
    assert.deepEqual((h.json['draws'] as Array<{ sequence: number; ball: number }>).map((d) => [d.sequence, d.ball]), stored);
    assert.equal((await t.send('GET', '/rounds/no-such-round/draws', op)).status, 404);
  });

  pgTest('P5-E (E-1): an auto round refuses POST /draws and /draws/keyed with 409 wrong_draw_mode before any transaction: no row, no audit, no transition', async () => {
    const f = await db.fresh();
    const { t, op, started } = await world(f);
    const round = await started(op, 'auto');
    assert.equal(round['drawMode'], 'auto');
    const before = { audits: await allAudits(f), transitions: await n(f.pool, 'SELECT count(*)::int AS n FROM physical_round_transitions') };
    for (const [p, b] of [
      ['draws', { expectedDrawCount: 0 }], ['draws', { expectedDrawCount: 3 }],
      ['draws/keyed', { expectedDrawCount: 0, ball: 7, ballConfirm: 7 }], ['draws/keyed', { expectedDrawCount: 0, ball: 7, ballConfirm: 8 }],
    ] as const) {
      const r = await t.send('POST', `/rounds/${round.id}/${p}`, op, b);
      assert.deepEqual([r.status, r.json['code']], [409, 'wrong_draw_mode'], `${p} ${JSON.stringify(b)}`);
    }
    assert.equal(await drawRows(f, round.id), 0);
    assert.equal(await allAudits(f), before.audits, 'no draw.number, no draw.keyed_rejected');
    assert.equal(await n(f.pool, 'SELECT count(*)::int AS n FROM physical_round_transitions'), before.transitions);
    assert.equal(((await t.send('GET', `/rounds/${round.id}`, op)).json['round'] as { state: string }).state, 'drawing');
  });

  pgTest('concurrent draws with the same expectedDrawCount (3 bursts of 8): exactly one succeeds each time; no duplicate or gap', async () => {
    const f = await db.fresh({ poolMax: 10 });
    const { t, op, boss, started } = await world(f);
    const round = await started(op);
    for (let burst = 0; burst < 3; burst += 1) {
      const out = await Promise.all(Array.from({ length: 8 }, (_, i) => t.send('POST', `/rounds/${round.id}/draws`, i % 2 ? op : boss, { expectedDrawCount: burst })));
      assert.equal(out.filter((r) => r.status === 201).length, 1, `burst ${burst}: one winner`);
      assert.ok(out.every((r) => r.status === 201 || (r.status === 409 && r.json['code'] === 'stale')), out.map((r) => r.text).join('\n'));
    }
    const rows = (await f.pool.query('SELECT seq, ball FROM physical_draws WHERE round_id = $1 ORDER BY seq', [round.id])).rows;
    assert.deepEqual(rows.map((r) => Number(r['seq'])), [1, 2, 3]);
    assert.equal(new Set(rows.map((r) => Number(r['ball']))).size, 3, 'no ball twice');
    assert.equal(await audits(f, 'draw.number'), 3, 'one audit record per committed draw');
  });

  pgTest('keyed draws: manual-keyed only; a typed number is checked; a repeated ball and concurrent entries draw nothing extra', async () => {
    const f = await db.fresh({ poolMax: 10 });
    const { t, op, started } = await world(f);
    const round = await started(op, 'manual-keyed');
    assert.equal(round['orderCommitment'], null, 'manual-keyed rounds have no order');
    assert.equal((await t.send('POST', `/rounds/${round.id}/draws`, op, { expectedDrawCount: 0 })).json['code'], 'wrong_draw_mode');
    for (const ball of ['7', 7.5, 0, 76, null]) {
      const r = await t.send('POST', `/rounds/${round.id}/draws/keyed`, op, { expectedDrawCount: 0, ball, ballConfirm: ball });
      assert.equal(r.status, 400, JSON.stringify(ball));
      assert.equal(r.json['field'], 'ball');
    }
    const ok = await t.send('POST', `/rounds/${round.id}/draws/keyed`, op, { expectedDrawCount: 0, ball: 7, ballConfirm: 7 });
    assert.equal(ok.status, 201);
    assert.equal((ok.json['draw'] as { ball: number; source: string }).ball, 7);
    const dup = await t.send('POST', `/rounds/${round.id}/draws/keyed`, op, { expectedDrawCount: 1, ball: 7, ballConfirm: 7 });
    assert.equal(dup.status, 409);
    assert.equal(dup.json['code'], 'already_drawn');
    const race = await Promise.all([11, 12, 13, 14, 15].map((ball) => t.send('POST', `/rounds/${round.id}/draws/keyed`, op, { expectedDrawCount: 1, ball, ballConfirm: ball })));
    assert.equal(race.filter((r) => r.status === 201).length, 1);
    assert.equal(await drawRows(f, round.id), 2);
    assert.equal(await audits(f, 'draw.number'), 2);
  });

  pgTest('cancel: selling = any operator with the PIN; drawing = main admin only; final = nobody; PIN and reason enforced; fresh check', async () => {
    const f = await db.fresh();
    const { t, op, boss, create, started } = await world(f);
    const a = await create(op);
    const noPin = await t.send('POST', `/rounds/${a.id}/cancel`, op, { reason: 'wrong round' });
    assert.equal(noPin.status, 403);
    assert.equal(noPin.json['code'], 'pin_required');
    const wrongPin = await t.send('POST', `/rounds/${a.id}/cancel`, op, { reason: 'wrong round', pin: '111111' });
    assert.equal(wrongPin.status, 403);
    assert.equal(wrongPin.json['code'], 'pin_rejected');
    const noReason = await t.send('POST', `/rounds/${a.id}/cancel`, op, { pin: OP_PIN });
    assert.equal(noReason.status, 400);
    assert.equal(noReason.json['field'], 'reason');
    assert.equal(await audits(f, 'round.cancelled'), 0);
    const upstreamBefore = t.calls.length;
    const ok = await t.send('POST', `/rounds/${a.id}/cancel`, op, { reason: 'wrong round', pin: OP_PIN });
    assert.equal(ok.status, 200, ok.text);
    assert.ok(t.calls.length > upstreamBefore, 'cancel asked the admin API again (fresh)');
    assert.equal((ok.json['round'] as { state: string; cancelReason: string }).state, 'cancelled');
    assert.equal((ok.json['round'] as { cancelReason: string }).cancelReason, 'wrong round');
    const final = await t.send('POST', `/rounds/${a.id}/cancel`, boss, { reason: 'again', pin: PIN });
    assert.equal(final.status, 403);
    assert.equal(final.json['code'], 'not_authorized');

    const b = await started(op);
    await t.send('POST', `/rounds/${b.id}/draws`, op, { expectedDrawCount: 0 });
    const pinAudits = async () => (await audits(f, 'pin.verified')) + (await audits(f, 'pin.failed'));
    assert.ok((await pinAudits()) >= 2, 'the earlier wrong and right PINs were audited');
    const pinAuditsBefore = await pinAudits();
    const opRefused = await t.send('POST', `/rounds/${b.id}/cancel`, op, { reason: 'stop', pin: OP_PIN });
    assert.equal(opRefused.status, 403);
    assert.equal(opRefused.json['code'], 'main_admin_required');
    assert.equal(await pinAudits(), pinAuditsBefore, 'refused before any PIN check');
    const bossOk = await t.send('POST', `/rounds/${b.id}/cancel`, boss, { reason: 'machine fault', pin: PIN });
    assert.equal(bossOk.status, 200, bossOk.text);
    assert.equal(await audits(f, 'round.cancelled'), 2);
    const cancelled = (await f.pool.query(`SELECT payload FROM physical_audit WHERE action = 'round.cancelled' ORDER BY seq`)).rows.map((r) => JSON.parse(String(r['payload'])) as { reason: string });
    assert.deepEqual(cancelled.map((p) => p.reason), ['wrong round', 'machine fault']);
    assert.equal((await t.send('POST', '/rounds/no-such-round/cancel', boss, { reason: 'x', pin: PIN })).status, 404);
  });

  pgTest('the write gate closed (instance lock lost): every change is 503 writes_stopped and writes nothing; reads still answer', async () => {
    const f = await db.fresh();
    const writes = { open: true };
    const { t, op, boss, started } = await world(f, { writes });
    const round = await started(op);
    await t.send('POST', `/rounds/${round.id}/draws`, op, { expectedDrawCount: 0 });
    const before = await allAudits(f);
    writes.open = false;
    for (const [m, p, b] of [
      ['POST', `/rounds/${round.id}/draws`, { expectedDrawCount: 1 }], ['POST', `/rounds/${round.id}/pause`, undefined],
      ['POST', `/rounds/${round.id}/cancel`, { reason: 'x', pin: OP_PIN }],
    ] as const) {
      const r = await t.send(m, p, op, b);
      if (p.endsWith('/cancel')) {
        assert.equal(r.status, 403, 'operator may not cancel a drawing round: refused before the gate');
        continue;
      }
      assert.equal(r.status, 503, `${m} ${p}`);
      assert.deepEqual(r.json, { error: 'the server is shutting down: no changes are accepted', code: 'writes_stopped' });
      assert.equal(r.headers.get('retry-after'), '5');
    }
    const bossCancel = await t.send('POST', `/rounds/${round.id}/cancel`, boss, { reason: 'x', pin: PIN });
    assert.equal(bossCancel.status, 503, 'a permitted cancel is stopped by the gate');
    assert.equal(bossCancel.json['code'], 'writes_stopped');
    assert.equal((await t.send('POST', '/rounds', op, { drawMode: 'auto' })).json['code'], 'writes_stopped');
    assert.equal(await allAudits(f), before);
    assert.equal(((await t.send('GET', `/rounds/${round.id}`, op)).json['round'] as { state: string }).state, 'drawing');
    assert.equal(await drawRows(f, round.id), 1);
    assert.equal((await t.send('GET', `/rounds/${round.id}/draws`, op)).status, 200);
    assert.equal((await t.send('GET', '/rounds', op)).status, 200);
  });

  pgTest('audit integrity and secrecy: the chain verifies, records match the stored history, and no response or log holds the order or salt', async () => {
    const f = await db.fresh();
    const { t, op, boss, started } = await world(f);
    const a = await started(op, 'manual-server');
    for (let i = 0; i < 5; i += 1) assert.equal((await t.send('POST', `/rounds/${a.id}/draws`, op, { expectedDrawCount: i })).status, 201);
    await t.send('POST', `/rounds/${a.id}/pause`, op);
    await t.send('GET', `/rounds/${a.id}`, op);
    await t.send('GET', `/rounds/${a.id}/draws`, op);
    await t.send('POST', `/rounds/${a.id}/cancel`, boss, { reason: 'end of test', pin: PIN });
    const v = await new AuditLog(new PostgresAuditStore(f.pool), t.cfg.auditSecret).verify();
    assert.equal(v.ok, true);
    const transitions = await n(f.pool, `SELECT count(*)::int AS n FROM physical_round_transitions WHERE round_id = $1`, [a.id]);
    // P5-C: round.patterns.set is the selection saved before the start, not a transition
    const roundAudits = await n(f.pool, `SELECT count(*)::int AS n FROM physical_audit WHERE round_id = $1 AND action LIKE 'round.%' AND action <> 'round.patterns.set'`, [a.id]);
    assert.equal(roundAudits, transitions, 'one round audit record per transition');
    assert.equal(await audits(f, 'draw.number'), await drawRows(f, a.id));

    const { order, salt } = await hidden(f, a.id);
    assert.ok(order && salt, 'a server drawn round has a hidden order and salt');
    const undrawn = order.split(',').slice(5).join(',');
    for (const text of [...t.responses, ...t.logs]) {
      assert.ok(!text.includes(salt), 'no salt in any response or log');
      assert.ok(!text.includes(order) && !text.includes(undrawn), 'no ball order in any response or log');
      assert.doesNotMatch(text, /ball_order|order_salt|ballOrder|orderSalt|physical_rounds|SELECT /);
    }
    const payloads = (await f.pool.query('SELECT payload FROM physical_audit')).rows.map((r) => String(r['payload']));
    assert.ok(payloads.every((p) => !p.includes(salt) && !p.includes(order)), 'audit payloads hold the public commitment only');
  });
});
