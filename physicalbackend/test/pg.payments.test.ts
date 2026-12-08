// P5-H: recording payouts and refunds as paid, closing a won round, and the Money tab, through the real app on a real PostgreSQL
// test schema (migrations up to 0019). The money and win routes are mounted on the test's own app (test/helpers/httpAccess.ts is not
// changed).
//   POST /payouts/:payoutId/paid { clientRequestId, pin }   payment.record: main admin, fresh check, PIN
//   POST /refunds/:refundId/paid { clientRequestId, pin }   payment.record: main admin, fresh check, PIN
//   POST /rounds/:roundId/close  { pin }                    round.close: main admin, fresh check, PIN
//   GET  /rounds/:roundId/payments, GET /money              payment.record: main admin, no PIN
// Every answer is checked against what the database stored; the 0019 guards refuse any other change, and its rollback removes
// exactly what it created.
import { describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { validateAllRounds } from '../src/db/historyReader.ts';
import { loadMigrations, runMigrations } from '../src/db/migrate.ts';
import type { SqlPool } from '../src/db/pgTypes.ts';
import { UnitOfWork, type Tx } from '../src/db/unitOfWork.ts';
import { paymentRoutes } from '../src/http/paymentRoutes.ts';
import { winRoutes } from '../src/http/winRoutes.ts';
import { PaymentService } from '../src/services/paymentService.ts';
import { WinDecisionService } from '../src/services/winDecisionService.ts';
import { useGameFixture } from './helpers/gameFixture.ts';
import { buildAccessApp, type Account } from './helpers/httpAccess.ts';
import { TestDb, pgConfigured, pgTest, type FreshSchema } from './helpers/pgTestDb.ts';
import { winningNumbers } from './helpers/winPending.ts';

const PIN = '482916';
const ROLLBACK_0019 = readFileSync(fileURLToPath(new URL('../src/db/rollback/0019_physical_round_close.rollback.sql', import.meta.url)), 'utf8');
const ROLLBACK_0020 = readFileSync(fileURLToPath(new URL('../src/db/rollback/0020_physical_win_pattern_cells.rollback.sql', import.meta.url)), 'utf8');

describe('P5-H: payouts and refunds paid, the close and the Money tab against a real PostgreSQL test database', () => {
  let db: TestDb;
  before(async () => {
    if (pgConfigured) db = await TestDb.open();
  });
  after(async () => {
    await db?.close();
  });

  const count = async (f: FreshSchema, sql: string, values: unknown[] = []) => Number((await f.pool.query(`SELECT count(*)::int AS n FROM ${sql}`, values)).rows[0]?.['n']);
  const auditsOf = async (f: FreshSchema, action: string) =>
    (await f.pool.query(`SELECT actor_id, round_id, payload FROM physical_audit WHERE action = $1 ORDER BY seq`, [action])).rows.map((r) => ({
      actorId: String(r['actor_id']), roundId: String(r['round_id']), payload: JSON.parse(String(r['payload'])) as Record<string, unknown>,
    }));

  // A main admin with a PIN, an allowlisted operator, commission 15 %, cartelas 1-20 registered; keyed rounds with pattern row1.
  async function world(f: FreshSchema) {
    const t = buildAccessApp(f.pool, { sales: { countActiveSales: async () => 1 } });
    const wins = new WinDecisionService({ uow: t.uow, db: f.pool });
    const payments = new PaymentService({ uow: t.uow, db: f.pool });
    t.app.use(winRoutes({ auth: t.auth, operators: t.operators, pins: t.pins, wins, logger: { error() {} } }));
    t.app.use(paymentRoutes({ auth: t.auth, operators: t.operators, pins: t.pins, payments, logger: { error() {} } }));
    await useGameFixture(f, { auditSecret: t.cfg.auditSecret, register: '1-20' });
    const boss = t.account({ isMainAdmin: true });
    const op = t.account({ isMainAdmin: false });
    assert.equal((await t.send('POST', '/pin', boss, { newPin: PIN })).status, 201);
    assert.equal((await t.send('POST', '/operators', boss, { userId: op.user.id, pin: PIN })).status, 201);
    assert.equal((await t.send('PATCH', '/settings/operator_commission_bp', boss, { value: 1500, expectedVersion: 0, pin: PIN })).status, 200);
    const newRound = async (sold: number[]) => {
      const created = await t.send('POST', '/rounds', op, { drawMode: 'manual-keyed' });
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
    // Starts the round and keys cartela 1's row1 numbers until the win is detected; returns the candidate cartelas.
    const detect = async (roundId: string) => {
      assert.equal((await t.send('POST', `/rounds/${roundId}/start`, op)).status, 200);
      let drawn = 0;
      let last: Record<string, unknown> = {};
      for (const ball of await winningNumbers(f, roundId)) {
        const r = await t.send('POST', `/rounds/${roundId}/draws/keyed`, op, { expectedDrawCount: drawn, ball, ballConfirm: ball });
        assert.equal(r.status, 201, r.text);
        drawn += 1;
        last = r.json;
      }
      assert.notEqual(last['win'], null, 'the last key detects the win');
      return (last['win'] as { cartelas: number[] }).cartelas;
    };
    const fingerprint = async (roundId: string, cartela: number) =>
      String((await f.pool.query(`SELECT c.fingerprint FROM physical_cards c JOIN physical_rounds r ON r.deck_id = c.deck_id WHERE r.id = $1 AND c.number = $2`, [roundId, cartela])).rows[0]?.['fingerprint']);
    const confirmWin = async (roundId: string) => {
      const cartelas = await detect(roundId);
      const cards = await Promise.all(cartelas.map(async (c) => ({ cartela: c, fingerprint: await fingerprint(roundId, c) })));
      const r = await t.send('POST', `/rounds/${roundId}/win/confirm`, boss, { cards, pin: PIN });
      assert.equal(r.status, 201, r.text);
      return r.json['payouts'] as Array<{ id: string; cartelaNumber: number; amountSantim: number; status: string }>;
    };
    const rejectWin = async (roundId: string) => {
      await detect(roundId);
      const r = await t.send('POST', `/rounds/${roundId}/win/reject`, boss, { reason: 'the paper card does not match', pin: PIN });
      assert.equal(r.status, 201, r.text);
      return r.json['refunds'] as Array<{ id: string; cartelaNumber: number; amountSantim: number; status: string }>;
    };
    const payPayout = (who: Account | null, id: string, body: Record<string, unknown>) => t.send('POST', `/payouts/${id}/paid`, who, body);
    const payRefund = (who: Account | null, id: string, body: Record<string, unknown>) => t.send('POST', `/refunds/${id}/paid`, who, body);
    const close = (who: Account | null, roundId: string, body: Record<string, unknown>) => t.send('POST', `/rounds/${roundId}/close`, who, body);
    const stateOf = async (roundId: string) => String((await f.pool.query(`SELECT state FROM physical_rounds WHERE id = $1`, [roundId])).rows[0]?.['state']);
    return { t, boss, op, newRound, confirmWin, rejectWin, payPayout, payRefund, close, stateOf };
  }

  pgTest('access and order: 401 without a session, 403 for an operator on every money route, validation before the PIN, a wrong PIN refused; nothing written', async () => {
    const f = await db.fresh({ poolMax: 3 });
    const w = await world(f);
    const roundId = await w.newRound([1, 2]);
    const payouts = await w.confirmWin(roundId);
    const id = payouts[0]!.id;
    assert.equal((await w.payPayout(null, id, { clientRequestId: 'pay-0000001', pin: PIN })).status, 401);
    for (const r of [
      await w.payPayout(w.op, id, { clientRequestId: 'pay-0000001', pin: PIN }),
      await w.close(w.op, roundId, { pin: PIN }),
      await w.t.send('GET', `/rounds/${roundId}/payments`, w.op),
      await w.t.send('GET', '/money', w.op),
    ]) {
      assert.equal(r.status, 403, r.text);
      assert.equal(r.json['code'], 'main_admin_required');
    }
    // Malformed requests: 400 even with a wrong PIN, so no PIN attempt is spent.
    for (const body of [{ clientRequestId: 'short', pin: '000000' }, { pin: '000000' }, { clientRequestId: 'pay-0000001', pin: '000000', amountSantim: 1 }, { clientRequestId: 'pay 0000001', pin: '000000' }]) {
      const r = await w.payPayout(w.boss, id, body);
      assert.equal(r.status, 400, JSON.stringify(body) + r.text);
    }
    assert.equal((await w.close(w.boss, roundId, { pin: '000000', force: true })).status, 400);
    const wrongPin = await w.payPayout(w.boss, id, { clientRequestId: 'pay-0000001', pin: '000000' });
    assert.equal(wrongPin.status, 403, wrongPin.text);
    assert.equal((await w.payPayout(w.boss, 'no-such-payout', { clientRequestId: 'pay-0000001', pin: PIN })).status, 404);
    assert.equal(await count(f, `physical_payouts WHERE status = 'paid'`), 0);
    assert.deepEqual(await auditsOf(f, 'payout.paid'), []);
    assert.equal(await w.stateOf(roundId), 'won');
    await f.pool.end();
  });

  pgTest('payouts and the close: refused while a payout is pending; paid once (replay 200, another request 409, a reused request 409); closed to settled; the next round after the close', async () => {
    const f = await db.fresh({ poolMax: 3 });
    const w = await world(f);
    const roundId = await w.newRound([1, 2, 3]);
    const payouts = await w.confirmWin(roundId);
    assert.ok(payouts.length >= 1);
    assert.ok(payouts.every((p) => p.status === 'pending'));
    // A won round is live: no new round until the close.
    assert.equal((await w.t.send('POST', '/rounds', w.op, { drawMode: 'manual-keyed' })).status, 409);

    let view = await w.t.send('GET', `/rounds/${roundId}/payments`, w.boss);
    assert.equal(view.status, 200, view.text);
    const s = view.json['settlement'] as Record<string, number>;
    const settlement = { poolSantim: Number(s['poolSantim']), perWinnerSantim: Number(s['perWinnerSantim']), winnerCount: Number(s['winnerCount']), operatorFinalSantim: Number(s['operatorFinalSantim']) };
    assert.equal(settlement.poolSantim, 3000);
    assert.equal(settlement.perWinnerSantim * settlement.winnerCount + settlement.operatorFinalSantim, 3000);
    assert.equal(view.json['outstandingSantim'], settlement.perWinnerSantim * payouts.length);

    const early = await w.close(w.boss, roundId, { pin: PIN });
    assert.equal(early.status, 409, early.text);
    assert.equal(early.json['code'], 'payouts_pending');
    assert.equal(await w.stateOf(roundId), 'won');

    const first = payouts[0]!;
    const paid = await w.payPayout(w.boss, first.id, { clientRequestId: 'pay-first-0001', pin: PIN });
    assert.equal(paid.status, 201, paid.text);
    const record = paid.json['record'] as Record<string, unknown>;
    assert.equal(record['status'], 'paid');
    assert.equal(record['amountSantim'], settlement.perWinnerSantim);
    assert.equal(record['paidBy'], undefined, 'the payer is not in the answer');
    const again = await w.payPayout(w.boss, first.id, { clientRequestId: 'pay-first-0001', pin: PIN });
    assert.equal(again.status, 200, again.text);
    assert.deepEqual(again.json['record'], record);
    const second = await w.payPayout(w.boss, first.id, { clientRequestId: 'pay-first-0002', pin: PIN });
    assert.equal(second.status, 409);
    assert.equal(second.json['code'], 'already_paid');
    assert.deepEqual(await auditsOf(f, 'payout.paid'), [{
      actorId: w.boss.user.id, roundId, payload: { payoutId: first.id, cartelaNumber: first.cartelaNumber, amountSantim: settlement.perWinnerSantim, clientRequestId: 'pay-first-0001' },
    }]);
    const row = (await f.pool.query(`SELECT status, paid_by, paid_request_id, paid_at IS NOT NULL AS has_time FROM physical_payouts WHERE id = $1`, [first.id])).rows[0];
    assert.deepEqual(row, { status: 'paid', paid_by: w.boss.user.id, paid_request_id: 'pay-first-0001', has_time: true });

    for (const [i, p] of payouts.slice(1).entries()) {
      if (i === 0) {
        const reused = await w.payPayout(w.boss, p.id, { clientRequestId: 'pay-first-0001', pin: PIN });
        assert.equal(reused.status, 409, reused.text);
        assert.equal(reused.json['code'], 'request_id_reused');
      }
      assert.equal((await w.payPayout(w.boss, p.id, { clientRequestId: `pay-rest-${i}-000`, pin: PIN })).status, 201);
    }
    view = await w.t.send('GET', `/rounds/${roundId}/payments`, w.boss);
    assert.equal(view.json['outstandingSantim'], 0);

    const closed = await w.close(w.boss, roundId, { pin: PIN });
    assert.equal(closed.status, 201, closed.text);
    assert.equal((closed.json['round'] as Record<string, unknown>)['state'], 'settled');
    assert.equal(await w.stateOf(roundId), 'settled');
    const settles = await auditsOf(f, 'settlement.computed');
    assert.equal(settles.length, 1);
    assert.deepEqual(settles[0]!.payload, { command: 'settle', from: 'won', to: 'settled', version: Number((await f.pool.query(`SELECT version FROM physical_rounds WHERE id = $1`, [roundId])).rows[0]?.['version']) });
    const closes = await auditsOf(f, 'round.closed'); // owner decision 2026-12-08: the close has its own record, checked by 0019
    assert.equal(closes.length, 1);
    assert.deepEqual(closes[0]!.payload, { roundId, from: 'won', to: 'settled', version: Number((await f.pool.query(`SELECT version FROM physical_rounds WHERE id = $1`, [roundId])).rows[0]?.['version']) });
    assert.equal(await count(f, `physical_round_transitions WHERE round_id = $1 AND command = 'settle'`, [roundId]), 1);
    const replay = await w.close(w.boss, roundId, { pin: PIN });
    assert.equal(replay.status, 200, replay.text);
    assert.equal((await auditsOf(f, 'settlement.computed')).length, 1);
    assert.equal((await auditsOf(f, 'round.closed')).length, 1);
    // Settled is final: no payout change, and the next round can be created.
    assert.equal((await w.t.send('POST', '/rounds', w.op, { drawMode: 'manual-keyed' })).status, 201);
    assert.deepEqual(await validateAllRounds(f.pool), { roundsChecked: 2, damaged: null });
    await f.pool.end();
  });

  pgTest('refunds: a rejected win refunds every sale; paid once by the main admin; pending refunds do not block the next round; the Money tab totals', async () => {
    const f = await db.fresh({ poolMax: 3 });
    const w = await world(f);
    const roundId = await w.newRound([1, 2]);
    const refunds = await w.rejectWin(roundId);
    assert.equal(refunds.length, 2);
    let money = await w.t.send('GET', '/money', w.boss);
    assert.equal(money.status, 200, money.text);
    assert.deepEqual(money.json['refunds'], { pendingCount: 2, pendingSantim: 2000, paidCount: 0, paidSantim: 0 });
    assert.equal(money.json['outstandingSantim'], 2000);
    // The pending refunds do not block a new round.
    const next = await w.newRound([5]);
    assert.ok(next.length > 0);

    const r = await w.payRefund(w.boss, refunds[0]!.id, { clientRequestId: 'refund-0000001', pin: PIN });
    assert.equal(r.status, 201, r.text);
    assert.equal((r.json['record'] as Record<string, unknown>)['cause'], 'win_rejected');
    assert.equal((await w.payRefund(w.boss, refunds[0]!.id, { clientRequestId: 'refund-0000001', pin: PIN })).status, 200);
    assert.equal((await w.payRefund(w.boss, refunds[0]!.id, { clientRequestId: 'refund-0000002', pin: PIN })).status, 409);
    assert.deepEqual(await auditsOf(f, 'refund.paid'), [{
      actorId: w.boss.user.id, roundId, payload: { refundId: refunds[0]!.id, cartelaNumber: refunds[0]!.cartelaNumber, amountSantim: 1000, clientRequestId: 'refund-0000001' },
    }]);
    money = await w.t.send('GET', '/money', w.boss);
    assert.deepEqual(money.json['refunds'], { pendingCount: 1, pendingSantim: 1000, paidCount: 1, paidSantim: 1000 });
    assert.equal(money.json['outstandingSantim'], 1000);
    const listed = money.json['refundRecords'] as Array<Record<string, unknown>>;
    assert.equal(listed.length, 2);
    for (const rec of listed) for (const k of Object.keys(rec)) assert.doesNotMatch(k, /player|label|seller|paidBy|request/i, k);
    // A closed round cannot be closed; a cancelled one is not won.
    assert.equal((await w.close(w.boss, roundId, { pin: PIN })).json['code'], 'round_not_won');
    await f.pool.end();
  });

  pgTest('database guards (0019): only pending -> paid with its exact audit record; a paid record never changes; no delete; no close with a pending payout', async () => {
    const f = await db.fresh({ poolMax: 3 });
    const w = await world(f);
    const roundId = await w.newRound([1, 2]);
    const payouts = await w.confirmWin(roundId);
    const id = payouts[0]!.id;
    const refused = async (sql: string, values: unknown[] = []) => {
      const client = await f.pool.connect();
      try {
        await client.query('BEGIN');
        const failed = await client.query(sql, values).then(() => client.query('COMMIT')).then(() => false, () => true);
        await client.query('ROLLBACK').catch(() => undefined);
        assert.ok(failed, sql);
      } finally {
        client.release(true);
      }
    };
    // Without the payout.paid record the commit is refused; without who and which request the row is refused.
    await refused(`UPDATE physical_payouts SET status = 'paid', paid_by = 'admin-x', paid_request_id = 'req-00000001' WHERE id = $1`, [id]);
    await refused(`UPDATE physical_payouts SET status = 'paid' WHERE id = $1`, [id]);
    await refused(`UPDATE physical_payouts SET amount_santim = amount_santim + 1 WHERE id = $1`, [id]);
    await refused(`DELETE FROM physical_payouts`);
    assert.equal(await count(f, `physical_payouts WHERE status = 'paid'`), 0);
    // The settle move with a pending payout: the 0019 commit check refuses it (RoundService.settle has no route).
    const { RoundService } = await import('../src/services/roundService.ts');
    const rounds = new RoundService({ uow: new UnitOfWork({ pool: f.pool, auditSecret: w.t.cfg.auditSecret }), db: f.pool, commission: { approvedOperatorBp: async () => 1500 } });
    await assert.rejects(rounds.settle({ roundId, actorId: w.boss.user.id }));
    assert.equal(await w.stateOf(roundId), 'won');

    for (const [i, p] of payouts.entries()) assert.equal((await w.payPayout(w.boss, p.id, { clientRequestId: `pay-guard-${i}-00`, pin: PIN })).status, 201);
    await refused(`UPDATE physical_payouts SET status = 'pending', paid_by = NULL, paid_at = NULL, paid_request_id = NULL, paid_tx_id = NULL WHERE id = $1`, [id]);
    await refused(`UPDATE physical_payouts SET paid_request_id = 'req-00000002' WHERE id = $1`, [id]);
    await refused(`DELETE FROM physical_payouts WHERE id = $1`, [id]);
    // Every payout paid, but the close without its round.closed record, or with a wrong one: the 0019 commit check refuses it.
    type AuditEntryInput = Parameters<Tx['audit']['append']>[0];
    const uow = new UnitOfWork({ pool: f.pool, auditSecret: w.t.cfg.auditSecret });
    const changes: Array<(e: AuditEntryInput) => AuditEntryInput | null> = [() => null, (e) => ({ ...e, payload: { ...(e.payload as object), version: 999 } })];
    for (const change of changes) {
      const tampered = {
        run: <T>(fn: (tx: Tx) => Promise<T>) => uow.run((tx) => fn({
          query: tx.query.bind(tx),
          audit: { verify: tx.audit.verify.bind(tx.audit), append: async (e: AuditEntryInput) => {
            const out = e.action === 'round.closed' ? change(e) : e;
            return out === null ? (undefined as never) : tx.audit.append(out);
          } },
        } as Tx)),
      };
      await assert.rejects(new PaymentService({ uow: tampered, db: f.pool }).close({ actorId: w.boss.user.id, roundId }), /round\.closed/);
      assert.equal(await w.stateOf(roundId), 'won');
    }
    assert.equal((await auditsOf(f, 'round.closed')).length, 0);
    assert.equal((await w.close(w.boss, roundId, { pin: PIN })).status, 201);
    // A second settle of the same round: one settle per round.
    await refused(`INSERT INTO physical_round_transitions (round_id, from_state, to_state, command, actor_id) VALUES ($1, 'won', 'settled', 'settle', 'admin-x')`, [roundId]);
    assert.deepEqual(await validateAllRounds(f.pool), { roundsChecked: 1, damaged: null });
    await f.pool.end();
  });

  pgTest('rollback 0019: removes exactly what it created and is reapplied to the same result; refused once a record is paid', async () => {
    const objects = async (pool: SqlPool) => (await pool.query(`SELECT 'r:' || relname AS o FROM pg_class WHERE relnamespace = current_schema()::regnamespace
      UNION ALL SELECT 'f:' || proname FROM pg_proc WHERE pronamespace = current_schema()::regnamespace
      UNION ALL SELECT 't:' || tgname FROM pg_trigger t JOIN pg_class c ON c.oid = t.tgrelid WHERE c.relnamespace = current_schema()::regnamespace AND NOT t.tgisinternal
      UNION ALL SELECT 'c:' || conname || '=' || pg_get_constraintdef(oid) FROM pg_constraint WHERE connamespace = current_schema()::regnamespace
      UNION ALL SELECT 'a:' || attrelid::regclass::text || '.' || attname FROM pg_attribute WHERE attrelid IN ('physical_payouts'::regclass, 'physical_refunds'::regclass) AND attnum > 0 AND NOT attisdropped
      ORDER BY 1`)).rows.map((r) => String(r['o']));
    const run = async (pool: SqlPool, sql: string) => {
      const client = await pool.connect();
      try {
        await client.query(sql);
      } catch (err) {
        await client.query('ROLLBACK').catch(() => undefined);
        throw err;
      } finally {
        client.release(true);
      }
    };
    const g = await db.fresh({ poolMax: 1, migrate: false });
    await runMigrations(g.pool, { lockKey: g.lockKey, migrations: loadMigrations().filter((m) => m.id <= '0018') });
    const before = await objects(g.pool);
    await g.pool.end();

    const f = await db.fresh({ poolMax: 3 });
    const full = await objects(f.pool);
    await run(f.pool, ROLLBACK_0020); // plan v4 patternCells: the later migration first
    await run(f.pool, ROLLBACK_0019);
    assert.deepEqual(await objects(f.pool), before);
    assert.deepEqual((await runMigrations(f.pool, { lockKey: f.lockKey })).applied, ['0019', '0020']);
    assert.deepEqual(await objects(f.pool), full);

    // Once a refund is paid, the rollback is refused and changes nothing.
    const w = await world(f);
    const roundId = await w.newRound([1]);
    const refunds = await w.rejectWin(roundId);
    assert.equal((await w.payRefund(w.boss, refunds[0]!.id, { clientRequestId: 'refund-rollback-1', pin: PIN })).status, 201);
    await run(f.pool, ROLLBACK_0020);
    const blocked = await run(f.pool, ROLLBACK_0019).then(() => 'applied', (e: Error) => e.message);
    assert.match(blocked, /recorded paid/);
    assert.deepEqual((await runMigrations(f.pool, { lockKey: f.lockKey })).applied, ['0020']);
    assert.deepEqual(await objects(f.pool), full);
    await f.pool.end();
  });
});
