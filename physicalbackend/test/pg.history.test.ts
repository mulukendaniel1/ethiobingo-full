// P5-J: the ended-round ball-order reveal and the integrity checks against a real PostgreSQL test database (throw-away pt_ schemas
// only), through the HTTP routes and the real services.
//   reveal     refused while the round is live (selling, win_pending); once won and once settled the order and salt give the
//              commitment published at the start, and the drawn balls are the order's first balls; a manual-keyed round and a round
//              cancelled before its start have no order. Any signed-in operator may read it (draw.history.view); nobody anonymous.
//   integrity  main admin only: the audit chain (the application's own AuditLog) and every round's history check out; a chain
//              checked with the wrong secret, or with one record changed after the fact, is reported as broken at that record, never
//              hidden; no AuditLog -> integrity_unavailable.
//   win.determined (plan v4, owner decision 2026-12-09)  the record holds patternCells (0020) and never a name; the operator event
//              adds the sale labels (playerLabels), the TV copy neither; a replay gives the same event; 0020 refuses any other record.
import { describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { PostgresAuditStore } from '../src/db/postgresAuditStore.ts';
import { PostgresEventReader } from '../src/db/eventReader.ts';
import { UnitOfWork, type Tx } from '../src/db/unitOfWork.ts';
import { patternCells, type PatternId } from '../src/domain/patterns.ts';
import { historyRoutes } from '../src/http/historyRoutes.ts';
import { paymentRoutes } from '../src/http/paymentRoutes.ts';
import { winRoutes } from '../src/http/winRoutes.ts';
import { AuditLog } from '../src/lib/audit.ts';
import { mapAuditRow } from '../src/realtime/auditEvents.ts';
import { projectForTv } from '../src/realtime/events.ts';
import { HistoryService } from '../src/services/historyService.ts';
import { PaymentService } from '../src/services/paymentService.ts';
import { WinDecisionService } from '../src/services/winDecisionService.ts';
import { withTriggersDisabled } from './helpers/damage.ts';
import { useGameFixture } from './helpers/gameFixture.ts';
import { buildAccessApp } from './helpers/httpAccess.ts';
import { TestDb, pgConfigured, pgTest, type FreshSchema } from './helpers/pgTestDb.ts';

const PIN = '482916';

describe('P5-J: ended-round reveal and integrity against a real PostgreSQL test database', () => {
  let db: TestDb;
  before(async () => {
    if (pgConfigured) db = await TestDb.open();
  });
  after(async () => {
    await db?.close();
  });

  const one = async (f: FreshSchema, sql: string, values: unknown[] = []) => (await f.pool.query(sql, values)).rows[0] ?? {};

  // A main admin with a PIN, an allowlisted operator, commission 15 %, cartelas 1-20 registered, pattern row1 on every round.
  async function world(f: FreshSchema) {
    const t = buildAccessApp(f.pool, { sales: { countActiveSales: async () => 1 } });
    const audit = new AuditLog(new PostgresAuditStore(f.pool), t.cfg.auditSecret);
    t.app.use(winRoutes({ auth: t.auth, operators: t.operators, pins: t.pins, wins: new WinDecisionService({ uow: t.uow, db: f.pool }), logger: { error() {} } }));
    t.app.use(paymentRoutes({ auth: t.auth, operators: t.operators, pins: t.pins, payments: new PaymentService({ uow: t.uow, db: f.pool }), logger: { error() {} } }));
    t.app.use(historyRoutes({ auth: t.auth, operators: t.operators, pins: t.pins, history: new HistoryService({ db: f.pool, audit }), logger: { error() {} } }));
    await useGameFixture(f, { auditSecret: t.cfg.auditSecret, register: '1-20' });
    const boss = t.account({ isMainAdmin: true });
    const op = t.account({ isMainAdmin: false });
    assert.equal((await t.send('POST', '/pin', boss, { newPin: PIN })).status, 201);
    assert.equal((await t.send('POST', '/operators', boss, { userId: op.user.id, pin: PIN })).status, 201);
    assert.equal((await t.send('PATCH', '/settings/operator_commission_bp', boss, { value: 1500, expectedVersion: 0, pin: PIN })).status, 200);
    const newRound = async (drawMode: 'manual-server' | 'manual-keyed', sold: number[]) => {
      const created = await t.send('POST', '/rounds', op, { drawMode });
      assert.equal(created.status, 201, created.text);
      const roundId = String((created.json['round'] as Record<string, unknown>)['id']);
      const p = await t.send('POST', `/rounds/${roundId}/patterns`, boss, { patterns: ['row1'], expectedRevision: 0, clientRequestId: `pat-${roundId}`.slice(0, 64), pin: PIN });
      assert.equal(p.status, 201, p.text);
      for (const c of sold) {
        const s = await t.send('POST', `/rounds/${roundId}/sales`, op, { cartela: c, playerLabel: `Player ${c}`, clientRequestId: `sale-${c}-${roundId}`.slice(0, 64) });
        assert.equal(s.status, 201, s.text);
      }
      return roundId;
    };
    // manual-server: start, then draw the committed order until the win is detected (row1 of a sold card completes within 75 balls).
    const drawToWin = async (roundId: string) => {
      assert.equal((await t.send('POST', `/rounds/${roundId}/start`, op)).status, 200);
      for (let drawn = 0; drawn < 75; drawn++) {
        const r = await t.send('POST', `/rounds/${roundId}/draws`, op, { expectedDrawCount: drawn });
        assert.equal(r.status, 201, r.text);
        if (r.json['win'] !== null && r.json['win'] !== undefined) return (r.json['win'] as { cartelas: number[] }).cartelas;
      }
      throw new Error('no win within 75 balls');
    };
    const fingerprint = async (roundId: string, cartela: number) =>
      String((await one(f, `SELECT c.fingerprint FROM physical_cards c JOIN physical_rounds r ON r.deck_id = c.deck_id WHERE r.id = $1 AND c.number = $2`, [roundId, cartela]))['fingerprint']);
    const reveal = (who: typeof boss | null, roundId: string) => t.send('GET', `/rounds/${roundId}/reveal`, who);
    return { t, audit, boss, op, newRound, drawToWin, fingerprint, reveal };
  }

  pgTest('reveal: refused while live; once won and once settled the order matches the commitment and the drawn balls; keyed and never-started rounds have none', async () => {
    const f = await db.fresh({ poolMax: 4 });
    const w = await world(f);
    const id = await w.newRound('manual-server', [1, 2]);
    for (const who of [w.op, w.boss]) {
      const r = await w.reveal(who, id);
      assert.equal(r.status, 409, r.text);
      assert.equal(r.json['code'], 'round_not_ended', 'selling');
    }
    const cartelas = await w.drawToWin(id);
    const pending = await w.reveal(w.boss, id);
    assert.equal(pending.status, 409);
    assert.equal(pending.json['code'], 'round_not_ended', 'win_pending is live: the order stays hidden');

    const cards = await Promise.all(cartelas.map(async (c) => ({ cartela: c, fingerprint: await w.fingerprint(id, c) })));
    assert.equal((await w.t.send('POST', `/rounds/${id}/win/confirm`, w.boss, { cards, pin: PIN })).status, 201);

    const balls = ((await w.t.send('GET', `/rounds/${id}/draws`, w.op)).json['draws'] as Array<{ ball: number }>).map((d) => d.ball);
    const committed = String((await one(f, `SELECT order_commitment FROM physical_rounds WHERE id = $1`, [id]))['order_commitment']);
    for (const who of [w.op, w.boss]) {
      const r = await w.reveal(who, id);
      assert.equal(r.status, 200, r.text);
      const order = r.json['order'] as number[];
      assert.equal(order.length, 75);
      assert.deepEqual([...order].sort((a, b) => a - b), Array.from({ length: 75 }, (_, i) => i + 1), 'every ball exactly once');
      assert.match(String(r.json['salt']), /^[0-9a-f]{64}$/);
      assert.equal(r.json['commitment'], committed);
      assert.equal(r.json['commitmentValid'], true);
      assert.deepEqual(r.json['drawn'], balls);
      assert.equal(r.json['drawnMatchOrder'], true);
      assert.deepEqual(order.slice(0, balls.length), balls, 'the server drew the committed order');
      assert.equal((r.json['round'] as Record<string, unknown>)['state'], 'won');
      assert.doesNotMatch(r.text, /Player \d|playerLabel|actorId|op-|admin-/, 'no player, seller or actor');
    }
    assert.equal((await w.reveal(null, id)).status, 401);

    // Settled: still revealed. Pay the payouts and close.
    const payouts = (await w.t.send('GET', `/rounds/${id}/payments`, w.boss)).json['payouts'] as Array<{ id: string }>;
    for (const [i, p] of payouts.entries()) assert.equal((await w.t.send('POST', `/payouts/${p.id}/paid`, w.boss, { clientRequestId: `pay-hist-${i}-000`, pin: PIN })).status, 201);
    assert.equal((await w.t.send('POST', `/rounds/${id}/close`, w.boss, { pin: PIN })).status, 201);
    const settled = await w.reveal(w.op, id);
    assert.equal(settled.status, 200, settled.text);
    assert.equal((settled.json['round'] as Record<string, unknown>)['state'], 'settled');
    assert.equal(settled.json['commitmentValid'], true);

    // Cancelled before its start (server round), and a manual-keyed round: no order.
    for (const mode of ['manual-server', 'manual-keyed'] as const) {
      const c = await w.newRound(mode, []);
      assert.equal((await w.t.send('POST', `/rounds/${c}/cancel`, w.boss, { reason: 'test round, not played', pin: PIN })).status, 200);
      const r = await w.reveal(w.boss, c);
      assert.equal(r.status, 409, r.text);
      assert.equal(r.json['code'], 'no_ball_order', mode);
    }
    assert.equal((await w.reveal(w.boss, 'no-such-round')).status, 404);
    await f.pool.end();
  });

  pgTest('integrity: main admin only; the audit chain and every round check out; a wrong secret is reported broken; no AuditLog is unavailable', async () => {
    const f = await db.fresh({ poolMax: 4 });
    const w = await world(f);
    const id = await w.newRound('manual-server', [1]);
    await w.drawToWin(id);
    assert.equal((await w.t.send('GET', '/integrity', null)).status, 401);
    const denied = await w.t.send('GET', '/integrity', w.op);
    assert.equal(denied.status, 403, denied.text);
    assert.equal(denied.json['code'], 'main_admin_required');

    const ok = await w.t.send('GET', '/integrity', w.boss);
    assert.equal(ok.status, 200, ok.text);
    const head = await one(f, `SELECT count(*)::int AS n, max(seq)::int AS last FROM physical_audit`);
    assert.deepEqual(ok.json['audit'], { ok: true, records: Number(head['n']), lastSeq: Number(head['last']) });
    const rounds = Number((await one(f, `SELECT count(*)::int AS n FROM physical_rounds`))['n']);
    assert.deepEqual(ok.json['rounds'], { checked: rounds, damaged: null });
    assert.equal(ok.json['boot'], null, 'this test app has no boot report');
    assert.match(String(ok.json['checkedAt']), /^\d{4}-\d\d-\d\dT/);
    assert.doesNotMatch(ok.text, /"hash"|prev_hash|prevHash|secret/i, 'no audit hash or secret in the answer');

    const wrong = await new HistoryService({ db: f.pool, audit: new AuditLog(new PostgresAuditStore(f.pool), 'x'.repeat(8) + 'wrong-secret-for-the-test-only') }).integrity();
    assert.equal(wrong.audit.ok, false, 'a chain that does not verify is reported, never hidden');
    if (!wrong.audit.ok) assert.equal(wrong.audit.seq, 1);
    await assert.rejects(new HistoryService({ db: f.pool }).integrity(), (e: unknown) => (e as { code?: string }).code === 'integrity_unavailable');
    await f.pool.end();
  });
  pgTest('integrity: a corrupted audit record is reported broken at its sequence, never hidden', async () => {
    const f = await db.fresh({ poolMax: 4 });
    const w = await world(f);
    await w.newRound('manual-server', [1]);
    const clean = await w.t.send('GET', '/integrity', w.boss);
    assert.equal((clean.json['audit'] as { ok: boolean }).ok, true);
    const seq = Number((await one(f, `SELECT max(seq)::int AS s FROM physical_audit WHERE action = 'sale.created'`))['s']);
    // One record's stored payload changed after the fact (test schema only; only the no-change trigger is off, and back on after).
    await withTriggersDisabled(f, [['physical_audit', 'physical_audit_no_change']], (c) => c.query(`UPDATE physical_audit SET payload = payload || ' ' WHERE seq = $1`, [seq]));
    const r = await w.t.send('GET', '/integrity', w.boss);
    assert.equal(r.status, 200, r.text);
    assert.equal((r.json['audit'] as { ok: boolean; seq: number }).ok, false, 'reported, never hidden');
    assert.equal((r.json['audit'] as { ok: boolean; seq: number }).seq, seq, 'at the changed record');
    assert.doesNotMatch(r.text, /secret|"hash"/i);
    assert.equal((await w.t.send('GET', '/integrity', w.op)).status, 403, 'still main admin only');
    await f.pool.end();
  });

  pgTest('win.determined (plan v4): the record holds patternCells and no name; the operator event adds playerLabels; the TV copy has neither; replay is identical', async () => {
    const f = await db.fresh({ poolMax: 4 });
    const w = await world(f);
    const id = await w.newRound('manual-server', [1, 2, 3]);
    const cartelas = await w.drawToWin(id);
    const cards = await Promise.all(cartelas.map(async (c) => ({ cartela: c, fingerprint: await w.fingerprint(id, c) })));
    assert.equal((await w.t.send('POST', `/rounds/${id}/win/confirm`, w.boss, { cards, pin: PIN })).status, 201);

    const rec = await one(f, `SELECT seq, payload FROM physical_audit WHERE action = 'win.determined' AND round_id = $1`, [id]);
    const payload = JSON.parse(String(rec['payload'])) as Record<string, unknown>;
    assert.deepEqual(Object.keys(payload).sort(), ['cartelas', 'command', 'from', 'patternCells', 'settlement', 'to', 'version']);
    const wins = (await f.pool.query(`SELECT cartela_number, patterns FROM physical_wins WHERE round_id = $1 ORDER BY cartela_number`, [id])).rows;
    assert.deepEqual(payload['patternCells'], wins.map((x) => patternCells(x['patterns'] as PatternId[])));
    assert.doesNotMatch(String(rec['payload']), /Player|label/i, 'the audit trail keeps no name');

    const seq = Number(rec['seq']);
    const read = async () => {
      const rows = (await new PostgresEventReader(f.pool).after(seq - 1, 1)).rows;
      assert.equal(rows.length, 1);
      const m = mapAuditRow(rows[0]!);
      assert.ok(m.ok && m.event.type === 'win.determined');
      return m.event;
    };
    const live = await read();
    const data = live.data as unknown as Record<string, unknown>;
    assert.deepEqual(data['cartelas'], cartelas);
    assert.deepEqual(data['patternCells'], payload['patternCells']);
    assert.deepEqual(data['playerLabels'], cartelas.map((c) => `Player ${c}`), 'the sale labels, in the order of the cartelas');
    assert.deepEqual(data['winnerPatterns'], wins.map((x) => x['patterns']));
    const tv = projectForTv(live);
    assert.deepEqual(Object.keys(tv?.data as object).sort(), ['drawMode', 'drawnCount', 'roundId', 'state', 'winnerPatterns', 'winners']);
    assert.doesNotMatch(JSON.stringify(tv), /Player|playerLabels|patternCells/, 'the TV never gets a name');
    assert.deepEqual(await read(), live, 'a replay of the same record gives the same event');
    await f.pool.end();
  });

  pgTest('0020: a confirmation whose win.determined record lacks patternCells, or carries a name, is refused and nothing is written', async () => {
    const f = await db.fresh({ poolMax: 4 });
    const w = await world(f);
    const id = await w.newRound('manual-server', [1]);
    const cartelas = await w.drawToWin(id);
    const cards = await Promise.all(cartelas.map(async (c) => ({ cartela: c, fingerprint: await w.fingerprint(id, c) })));
    type AuditEntryInput = Parameters<Tx['audit']['append']>[0];
    const uow = new UnitOfWork({ pool: f.pool, auditSecret: w.t.cfg.auditSecret });
    const changes: Array<(p: Record<string, unknown>) => Record<string, unknown>> = [
      ({ patternCells: _drop, ...rest }) => rest,
      (p) => ({ ...p, playerLabels: ['Player 1'] }),
      (p) => ({ ...p, patternCells: [[0, 1, 2, 3, 5]] }),
    ];
    for (const change of changes) {
      const tampered = {
        run: <T>(fn: (tx: Tx) => Promise<T>) => uow.run((tx) => fn({
          query: tx.query.bind(tx),
          audit: { verify: tx.audit.verify.bind(tx.audit), append: async (e: AuditEntryInput) =>
            tx.audit.append(e.action === 'win.determined' ? { ...e, payload: change(e.payload as Record<string, unknown>) } : e) },
        } as Tx)),
      };
      await assert.rejects(new WinDecisionService({ uow: tampered, db: f.pool }).confirm({ actorId: w.boss.user.id, roundId: id, cards }), /win\.determined/);
      assert.equal(String((await one(f, `SELECT state FROM physical_rounds WHERE id = $1`, [id]))['state']), 'win_pending');
    }
    assert.equal(Number((await one(f, `SELECT count(*)::int AS n FROM physical_audit WHERE action = 'win.determined'`))['n']), 0);
    assert.equal(Number((await one(f, `SELECT count(*)::int AS n FROM physical_wins`))['n']), 0);
    assert.equal((await w.t.send('POST', `/rounds/${id}/win/confirm`, w.boss, { cards, pin: PIN })).status, 201, 'the real confirmation still goes through');
    await f.pool.end();
  });
});
