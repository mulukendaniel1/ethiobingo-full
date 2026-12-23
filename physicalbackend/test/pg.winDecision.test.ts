
// W2 (P5-G): the main admin's decision on a detected win, through the real app on a real PostgreSQL test schema (migrations up to 0019). The win routes are mounted on the test's own app (test/helpers/httpAccess.ts is not changed).
//   POST /rounds/:roundId/win/confirm { cartelas: number[], pin }   win.declare: main admin, fresh check, PIN
//   POST /rounds/:roundId/win/reject  { reason, pin }              win.declare: main admin, fresh check, PIN
//   GET  /rounds/:roundId/win                                      dashboard.view
// The backend retrieves trusted fingerprints from PostgreSQL. Every answer is checked against what the database stored:
// wins, the settlement, payouts, refunds and their audit records. The commit checks of 0016 to 0018 refuse rows written
// any other way. The rollbacks remove exactly what each migration created.
import { describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { computeSettlement } from '../src/domain/settlement.ts';
import { validateAllRounds } from '../src/db/historyReader.ts';
import { loadMigrations, runMigrations } from '../src/db/migrate.ts';
import type { SqlPool } from '../src/db/pgTypes.ts';
import { paymentRoutes } from '../src/http/paymentRoutes.ts';
import { winRoutes } from '../src/http/winRoutes.ts';
import { PaymentService } from '../src/services/paymentService.ts';
import { WinDecisionService } from '../src/services/winDecisionService.ts';
import { useGameFixture } from './helpers/gameFixture.ts';
import { buildAccessApp, type Account } from './helpers/httpAccess.ts';
import { TestDb, pgConfigured, pgTest, type FreshSchema } from './helpers/pgTestDb.ts';
import { winningNumbers } from './helpers/winPending.ts';

const PIN = '482916';
const rollbackSql = (name: string) => readFileSync(fileURLToPath(new URL(`../src/db/rollback/${name}.rollback.sql`, import.meta.url)), 'utf8');
const ROLLBACKS = {
  '0019': rollbackSql('0019_physical_round_close'),
  '0018': rollbackSql('0018_physical_refunds'),
  '0017': rollbackSql('0017_physical_payouts'),
  '0016': rollbackSql('0016_physical_settlements'),
} as const;

describe('W2: confirming and rejecting a detected win against a real PostgreSQL test database', () => {
  let db: TestDb;

  before(async () => {
    if (pgConfigured) db = await TestDb.open();
  });

  after(async () => {
    await db?.close();
  });

  const count = async (f: FreshSchema, table: string) =>
    Number((await f.pool.query(`SELECT count(*)::int AS n FROM ${table}`)).rows[0]?.['n']);

  const auditsOf = async (f: FreshSchema, action: string) =>
    (await f.pool.query(
      `SELECT actor_id, round_id, payload FROM physical_audit WHERE action = $1 ORDER BY seq`,
      [action],
    )).rows.map((r) => ({
      actorId: String(r['actor_id']),
      roundId: String(r['round_id']),
      payload: JSON.parse(String(r['payload'])) as Record<string, unknown>,
    }));

  const moneyRows = async (f: FreshSchema) => [
    await count(f, 'physical_wins'),
    await count(f, 'physical_settlements'),
    await count(f, 'physical_payouts'),
    await count(f, 'physical_refunds'),
  ];

  // A main admin with a PIN, an allowlisted operator, commission 15 %, cartelas 1-20 registered,
  // and one keyed round with pattern row1 and cartelas 1, 2 and 3 sold.
  // `win` starts it and keys cartela 1's row1 numbers until the win is detected.
  async function world(f: FreshSchema) {
    const t = buildAccessApp(f.pool, { sales: { countActiveSales: async () => 1 } });
    const wins = new WinDecisionService({ uow: t.uow, db: f.pool });
    const payments = new PaymentService({ uow: t.uow, db: f.pool });
    const disarmed: string[] = [];

    t.app.use(winRoutes({
      auth: t.auth,
      operators: t.operators,
      pins: t.pins,
      wins,
      disarm: (id) => void disarmed.push(id),
      logger: { error() {} },
    }));

    t.app.use(paymentRoutes({
      auth: t.auth,
      operators: t.operators,
      pins: t.pins,
      payments,
      logger: { error() {} },
    }));

    await useGameFixture(f, { auditSecret: t.cfg.auditSecret, register: '1-20' });

    const boss = t.account({ isMainAdmin: true });
    const op = t.account({ isMainAdmin: false });

    assert.equal((await t.send('POST', '/pin', boss, { newPin: PIN })).status, 201);
    assert.equal((await t.send('POST', '/operators', boss, { userId: op.user.id, pin: PIN })).status, 201);
    assert.equal(
      (await t.send('PATCH', '/settings/operator_commission_bp', boss, {
        value: 1500,
        expectedVersion: 0,
        pin: PIN,
      })).status,
      200,
    );

    const newRound = async (sold: number[]) => {
      const created = await t.send('POST', '/rounds', op, { drawMode: 'manual-keyed' });
      assert.equal(created.status, 201, created.text);

      const roundId = String((created.json['round'] as Record<string, unknown>)['id']);

      const p = await t.send('POST', `/rounds/${roundId}/patterns`, boss, {
        patterns: ['row1'],
        expectedRevision: 0,
        clientRequestId: `pat-${roundId}`.slice(0, 64),
        pin: PIN,
      });
      assert.equal(p.status, 201, p.text);

      for (const c of sold) {
        const s = await t.send('POST', `/rounds/${roundId}/sales`, op, {
          cartela: c,
          playerLabel: `Player ${c}`,
          clientRequestId: `sale-${c}-${roundId}`.slice(0, 64),
        });
        assert.equal(s.status, 201, s.text);
      }

      return roundId;
    };

    const win = async (roundId: string) => {
      assert.equal((await t.send('POST', `/rounds/${roundId}/start`, op)).status, 200);

      let drawn = 0;
      let last: Record<string, unknown> = {};

      for (const ball of await winningNumbers(f, roundId)) {
        const r = await t.send('POST', `/rounds/${roundId}/draws/keyed`, op, {
          expectedDrawCount: drawn,
          ball,
          ballConfirm: ball,
        });

        assert.equal(r.status, 201, r.text);
        drawn += 1;
        last = r.json;
      }

      assert.notEqual(last['win'], null, 'the last key detects the win');
      return (last['win'] as { cartelas: number[] }).cartelas;
    };

    // This remains for the direct-SQL integrity test.
    // It is not part of the W2 confirmation request.
    const fingerprint = async (roundId: string, cartela: number) =>
      String((await f.pool.query(
        `SELECT c.fingerprint
         FROM physical_cards c
         JOIN physical_rounds r ON r.deck_id = c.deck_id
         WHERE r.id = $1 AND c.number = $2`,
        [roundId, cartela],
      )).rows[0]?.['fingerprint']);

    const confirm = (who: Account | null, roundId: string, body: Record<string, unknown>) =>
      t.send('POST', `/rounds/${roundId}/win/confirm`, who, body);

    const reject = (who: Account | null, roundId: string, body: Record<string, unknown>) =>
      t.send('POST', `/rounds/${roundId}/win/reject`, who, body);

    const stateOf = async (roundId: string) =>
      String((await f.pool.query(
        `SELECT state FROM physical_rounds WHERE id = $1`,
        [roundId],
      )).rows[0]?.['state']);

    return {
      t,
      boss,
      op,
      newRound,
      win,
      fingerprint,
      confirm,
      reject,
      stateOf,
      disarmed,
    };
  }

  pgTest('access and order: 401 without a session, 403 for an operator, validation before the PIN, a wrong PIN refused; nothing written', async () => {
    const f = await db.fresh({ poolMax: 3 });
    const w = await world(f);
    const roundId = await w.newRound([1, 2]);
    const cartelas = await w.win(roundId);
    const audits = await count(f, 'physical_audit');

    assert.equal(
      (await w.confirm(null, roundId, { cartelas, pin: PIN })).status,
      401,
    );

    const denied = await w.confirm(w.op, roundId, { cartelas, pin: PIN });
    assert.equal(denied.status, 403, denied.text);
    assert.equal(denied.json['code'], 'main_admin_required');

    assert.equal(
      (await w.reject(w.op, roundId, { reason: 'paper does not match', pin: PIN })).status,
      403,
    );

    // Malformed requests return 400 even with a wrong PIN, so no PIN attempt is spent.
    for (const body of [
      { cartelas: [], pin: '000000' },
      { cartelas: ['not-a-cartela'], pin: '000000' },
      { cartelas: [cartelas[0], cartelas[0]], pin: '000000' },
      { cartelas, pin: '000000', state: 'won' },
    ]) {
      const r = await w.confirm(w.boss, roundId, body);
      assert.equal(r.status, 400, JSON.stringify(body) + r.text);
    }

    assert.equal(
      (await w.reject(w.boss, roundId, { reason: 'no', pin: '000000' })).status,
      400,
    );

    const wrongPin = await w.confirm(w.boss, roundId, { cartelas, pin: '000000' });
    assert.equal(wrongPin.status, 403, wrongPin.text);

    assert.equal(await w.stateOf(roundId), 'win_pending');
    assert.deepEqual(await moneyRows(f), [0, 0, 0, 0]);

    for (const a of ['win.determined', 'win.rejected', 'payout.created', 'refund.created']) {
      assert.deepEqual(await auditsOf(f, a), [], a);
    }

    assert.ok(await count(f, 'physical_audit') <= audits + 1, 'at most the failed PIN attempt is recorded');
    await f.pool.end();
  });

  pgTest('confirm: wrong cartela numbers write nothing; the right ones make the round won with wins, settlement and pending payouts', async () => {
    const f = await db.fresh({ poolMax: 3 });
    const w = await world(f);
    const roundId = await w.newRound([1, 2, 3]);
    const cartelas = await w.win(roundId);

    const missing = await w.confirm(w.boss, roundId, {
      cartelas: [20],
      pin: PIN,
    });

    assert.equal(missing.status, 422, missing.text);
    assert.equal(missing.json['code'], 'win_cards_mismatch');
    assert.equal(await w.stateOf(roundId), 'win_pending');
    assert.deepEqual(await moneyRows(f), [0, 0, 0, 0]);

    // The backend obtains trusted fingerprints from PostgreSQL.
    // The main admin submits only the detected cartela numbers and PIN.
    const ok = await w.confirm(w.boss, roundId, { cartelas, pin: PIN });

    assert.equal(ok.status, 201, ok.text);
    assert.equal(ok.json['decision'], 'confirmed');
    assert.equal(await w.stateOf(roundId), 'won');
    assert.deepEqual(w.disarmed, [roundId]);

    const pool = Number((await f.pool.query(
      `SELECT sum(price_santim)::int AS n FROM physical_sales WHERE round_id = $1`,
      [roundId],
    )).rows[0]?.['n']);

    const expected = computeSettlement({
      poolSantim: pool,
      operatorBp: 1500,
      winnerCount: cartelas.length,
    });

    assert.deepEqual(ok.json['settlement'], { ...expected });

    assert.deepEqual(
      (ok.json['wins'] as Array<Record<string, unknown>>).map((x) => x['cartelaNumber']),
      cartelas,
    );

    const payouts = ok.json['payouts'] as Array<Record<string, unknown>>;

    assert.deepEqual(
      payouts.map((p) => [p['cartelaNumber'], p['amountSantim'], p['status']]),
      cartelas.map((c) => [c, expected.perWinnerSantim, 'pending']),
    );

    assert.doesNotMatch(ok.text, /fingerprint|Player|playerLabel/, 'no fingerprint and no player in the answer');

    assert.deepEqual(await moneyRows(f), [cartelas.length, 1, cartelas.length, 0]);

    const determined = await auditsOf(f, 'win.determined');
    assert.equal(determined.length, 1);
    assert.equal(determined[0]!.actorId, w.boss.user.id);
    assert.deepEqual(determined[0]!.payload['cartelas'], cartelas);
    assert.deepEqual(determined[0]!.payload['settlement'], { ...expected });

    assert.deepEqual(
      (await auditsOf(f, 'payout.created')).map((a) => a.payload['cartelaNumber']),
      cartelas,
    );

    // Replay: the same request answers the original (200), nothing new.
    // A different decision is refused (409), nothing new.
    const again = await w.confirm(w.boss, roundId, { cartelas, pin: PIN });
    assert.equal(again.status, 200, again.text);
    assert.equal(again.json['replay'], true);
    assert.deepEqual(again.json['payouts'], payouts);

    const other = await w.reject(w.boss, roundId, {
      reason: 'too late to reject',
      pin: PIN,
    });

    assert.equal(other.status, 409, other.text);
    assert.equal(other.json['code'], 'win_already_decided');
    assert.deepEqual(await moneyRows(f), [cartelas.length, 1, cartelas.length, 0]);
    assert.equal((await auditsOf(f, 'win.determined')).length, 1);

    // The decision view, a claim check in the won round (D6: winner), and the claim board status verified.
    const view = await w.t.send('GET', `/rounds/${roundId}/win`, w.op);
    assert.equal(view.status, 200, view.text);
    assert.equal(view.json['decision'], 'confirmed');

    const claim = await w.t.send('POST', `/rounds/${roundId}/claims`, w.op, {
      cartela: cartelas[0],
      clientRequestId: 'claim-after-win-1',
    });

    assert.equal(claim.status, 201, claim.text);
    assert.equal((claim.json['claim'] as Record<string, unknown>)['result'], 'winner');

    const loser = await w.t.send('POST', `/rounds/${roundId}/claims`, w.op, {
      cartela: [1, 2, 3].find((c) => !cartelas.includes(c)),
      clientRequestId: 'claim-after-win-2',
    });

    if (cartelas.length < 3) {
      assert.equal((loser.json['claim'] as Record<string, unknown>)['result'], 'not_won');
    }

    const board = await w.t.send('GET', `/rounds/${roundId}/claims`, w.op);
    assert.equal(board.status, 200, board.text);
    assert.equal((board.json['detection'] as Record<string, unknown>)['status'], 'verified');

    assert.ok(
      (board.json['claims'] as Array<Record<string, unknown>>)
        .some((c) => c['result'] === 'winner' && c['status'] === 'verified'),
    );

    assert.deepEqual(await validateAllRounds(f.pool), { roundsChecked: 1, damaged: null });
    await f.pool.end();
  });

  pgTest('reject: the round is cancelled with the reason and every sale refunded (win_rejected); a replay answers the original; a confirm after it is 409', async () => {
    const f = await db.fresh({ poolMax: 3 });
    const w = await world(f);
    const roundId = await w.newRound([1, 2, 3]);
    const cartelas = await w.win(roundId);

    const r = await w.reject(w.boss, roundId, {
      reason: '  paper does not match  ',
      pin: PIN,
    });

    assert.equal(r.status, 201, r.text);
    assert.equal(r.json['decision'], 'rejected');
    assert.equal(r.json['reason'], 'paper does not match');
    assert.equal(await w.stateOf(roundId), 'cancelled');

    const refunds = r.json['refunds'] as Array<Record<string, unknown>>;

    assert.deepEqual(
      refunds.map((x) => [x['cartelaNumber'], x['cause'], x['status']]),
      [
        [1, 'win_rejected', 'pending'],
        [2, 'win_rejected', 'pending'],
        [3, 'win_rejected', 'pending'],
      ],
    );

    const prices = (await f.pool.query(
      `SELECT cartela_number, price_santim
       FROM physical_sales
       WHERE round_id = $1
       ORDER BY cartela_number`,
      [roundId],
    )).rows.map((x) => Number(x['price_santim']));

    assert.deepEqual(refunds.map((x) => x['amountSantim']), prices);
    assert.deepEqual(await moneyRows(f), [0, 0, 0, 3]);

    const rejected = await auditsOf(f, 'win.rejected');
    assert.equal(rejected.length, 1);

    assert.deepEqual(rejected[0]!.payload, {
      command: 'reject_win',
      from: 'win_pending',
      to: 'cancelled',
      version: rejected[0]!.payload['version'],
      reason: 'paper does not match',
    });

    assert.equal((await auditsOf(f, 'refund.created')).length, 3);

    const again = await w.reject(w.boss, roundId, {
      reason: 'paper does not match',
      pin: PIN,
    });

    assert.equal(again.status, 200, again.text);
    assert.equal(again.json['replay'], true);

    const different = await w.reject(w.boss, roundId, {
      reason: 'another reason here',
      pin: PIN,
    });

    assert.equal(different.status, 409, different.text);

    const confirm = await w.confirm(w.boss, roundId, { cartelas, pin: PIN });
    assert.equal(confirm.status, 409, confirm.text);

    assert.deepEqual(await moneyRows(f), [0, 0, 0, 3]);

    // Cancelled-round claim visibility: the board still shows the detection, now rejected.
    // A new check is refused (409).
    const board = await w.t.send('GET', `/rounds/${roundId}/claims`, w.op);
    assert.equal(board.status, 200, board.text);
    assert.equal((board.json['detection'] as Record<string, unknown>)['status'], 'rejected');

    assert.equal(
      (await w.t.send('POST', `/rounds/${roundId}/claims`, w.op, {
        cartela: 1,
        clientRequestId: 'claim-after-reject',
      })).status,
      409,
    );

    const view = await w.t.send('GET', `/rounds/${roundId}/win`, w.boss);
    assert.equal(view.json['decision'], 'rejected');
    assert.equal(view.json['reason'], 'paper does not match');

    assert.deepEqual(await validateAllRounds(f.pool), { roundsChecked: 1, damaged: null });
    await f.pool.end();
  });

  pgTest('an ordinary cancel refunds every sale (round_cancelled); a decision on a round that is not win_pending is 409', async () => {
    const f = await db.fresh({ poolMax: 3 });
    const w = await world(f);
    const roundId = await w.newRound([4, 5]);

    const notPending = await w.reject(w.boss, roundId, {
      reason: 'nothing to reject',
      pin: PIN,
    });

    assert.equal(notPending.status, 409, notPending.text);
    assert.equal(notPending.json['code'], 'win_not_pending');

    const c = await w.t.send('POST', `/rounds/${roundId}/cancel`, w.boss, {
      reason: 'end of day',
      pin: PIN,
    });

    assert.equal(c.status, 200, c.text);

    const rows = (await f.pool.query(
      `SELECT cartela_number, cause, status, created_by
       FROM physical_refunds
       WHERE round_id = $1
       ORDER BY cartela_number`,
      [roundId],
    )).rows;

    assert.deepEqual(
      rows.map((x) => [
        Number(x['cartela_number']),
        x['cause'],
        x['status'],
        x['created_by'],
      ]),
      [
        [4, 'round_cancelled', 'pending', w.boss.user.id],
        [5, 'round_cancelled', 'pending', w.boss.user.id],
      ],
    );

    assert.equal((await auditsOf(f, 'refund.created')).length, 2);

    // A cancelled round with no sale has no refund and still commits.
    const empty = await w.newRound([]);

    assert.equal(
      (await w.t.send('POST', `/rounds/${empty}/cancel`, w.boss, {
        reason: 'no players',
        pin: PIN,
      })).status,
      200,
    );

    assert.equal(await count(f, 'physical_refunds'), 2);
    assert.deepEqual(await validateAllRounds(f.pool), { roundsChecked: 2, damaged: null });
    await f.pool.end();
  });

  pgTest('direct SQL: wins, settlements, payouts and refunds cannot be written, changed or removed outside a decision', async () => {
    const f = await db.fresh({ poolMax: 3 });
    const w = await world(f);
    const roundId = await w.newRound([1, 2]);
    const cartelas = await w.win(roundId);

    // The physical card fingerprint remains in the database and is still protected by SQL integrity checks.
    const fp = await w.fingerprint(roundId, cartelas[0]!);

    const sale = String((await f.pool.query(
      `SELECT id
       FROM physical_sales
       WHERE round_id = $1 AND cartela_number = $2`,
      [roundId, cartelas[0]],
    )).rows[0]?.['id']);

    const refused = async (sql: string, values: unknown[] = []) => {
      await assert.rejects(
        f.pool.query(sql, values),
        (e: Error) => e instanceof Error,
        sql,
      );
    };

    await refused(
      `INSERT INTO physical_wins
       (round_id, cartela_number, sale_id, draw_seq, patterns, fingerprint, declared_by)
       VALUES ($1, $2, $3, 1, ARRAY['row1'], $4, 'x')`,
      [roundId, cartelas[0], sale, fp],
    );

    await refused(
      `INSERT INTO physical_refunds
       (id, round_id, sale_id, cartela_number, amount_santim, cause, created_by)
       VALUES ('rf-1', $1, $2, $3, 1, 'win_rejected', 'x')`,
      [roundId, sale, cartelas[0]],
    );

    assert.deepEqual(await moneyRows(f), [0, 0, 0, 0]);

    // W2 confirmation now sends only cartela numbers and PIN.
    assert.equal(
      (await w.confirm(w.boss, roundId, { cartelas, pin: PIN })).status,
      201,
    );

    await refused(`UPDATE physical_payouts SET amount_santim = amount_santim + 1`);
    await refused(`UPDATE physical_payouts SET status = 'paid'`);
    await refused(`DELETE FROM physical_payouts`);
    await refused(`UPDATE physical_settlements SET pool_santim = pool_santim + 100`);
    await refused(`DELETE FROM physical_wins`);
    await refused(`UPDATE physical_wins SET fingerprint = '00000000'`);

    assert.deepEqual(await moneyRows(f), [cartelas.length, 1, cartelas.length, 0]);
    assert.deepEqual(await validateAllRounds(f.pool), { roundsChecked: 1, damaged: null });
    await f.pool.end();
  });

  pgTest('rollbacks: migrations 0019 through 0016 remove exactly what they created, newest first; refused with money rows; reapplied to the same result', async () => {
    const objects = async (pool: SqlPool) =>
      (await pool.query(
        `SELECT 'r:' || relname AS o
         FROM pg_class
         WHERE relnamespace = current_schema()::regnamespace
         UNION ALL
         SELECT 'f:' || proname
         FROM pg_proc
         WHERE pronamespace = current_schema()::regnamespace
         UNION ALL
         SELECT 't:' || tgname
         FROM pg_trigger t
         JOIN pg_class c ON c.oid = t.tgrelid
         WHERE c.relnamespace = current_schema()::regnamespace
           AND NOT t.tgisinternal
         UNION ALL
         SELECT 'c:' || conname || '=' || pg_get_constraintdef(oid)
         FROM pg_constraint
         WHERE connamespace = current_schema()::regnamespace
         ORDER BY 1`,
      )).rows.map((r) => String(r['o']));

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

    const at = async (id: string) => {
      const g = await db.fresh({ poolMax: 1, migrate: false });

      await runMigrations(g.pool, {
        lockKey: g.lockKey,
        migrations: loadMigrations().filter((m) => m.id <= id),
      });

      const o = await objects(g.pool);
      await g.pool.end();
      return o;
    };

    const ref = {
      '0015': await at('0015'),
      '0016': await at('0016'),
      '0017': await at('0017'),
      '0018': await at('0018'),
      '0019': await at('0019'),
    };

    const f = await db.fresh({ poolMax: 2 });
    const full = await objects(f.pool);

    // Older migrations must refuse rollback while a newer migration is still recorded.
    assert.match(
      String(await run(f.pool, ROLLBACKS['0016']).catch((e: Error) => e.message)),
      /later migration/,
    );

    assert.match(
      String(await run(f.pool, ROLLBACKS['0017']).catch((e: Error) => e.message)),
      /later migration/,
    );

    assert.match(
      String(await run(f.pool, ROLLBACKS['0018']).catch((e: Error) => e.message)),
      /later migration/,
    );

    assert.deepEqual(await objects(f.pool), full);

    // 0019 is the newest approved migration, so roll it back first.
    await run(f.pool, ROLLBACKS['0019']);
    assert.deepEqual(await objects(f.pool), ref['0018']);

    await run(f.pool, ROLLBACKS['0018']);
    assert.deepEqual(await objects(f.pool), ref['0017']);

    await run(f.pool, ROLLBACKS['0017']);
    assert.deepEqual(await objects(f.pool), ref['0016']);

    await run(f.pool, ROLLBACKS['0016']);
    assert.deepEqual(await objects(f.pool), ref['0015']);

    // Reapply the four approved migrations.
    assert.deepEqual(
      (await runMigrations(f.pool, { lockKey: f.lockKey })).applied,
      ['0016', '0017', '0018', '0019'],
    );

    assert.deepEqual(await objects(f.pool), full);

    // A pending refund is allowed. A paid refund must block rollback 0019.
    const w = await world(f);
    const roundId = await w.newRound([1]);

    assert.equal(
      (await w.t.send('POST', `/rounds/${roundId}/cancel`, w.boss, {
        reason: 'before the rollback',
        pin: PIN,
      })).status,
      200,
    );

    assert.equal(await count(f, 'physical_refunds'), 1);

    const refund = (await f.pool.query(
      `SELECT id FROM physical_refunds`,
    )).rows[0];

    assert.ok(refund, 'the cancellation creates a refund');

    const refundId = String(refund['id']);

    const paid = await w.t.send(
      'POST',
      `/refunds/${refundId}/paid`,
      w.boss,
      {
        clientRequestId: 'rollback-paid-refund-0019',
        pin: PIN,
      },
    );

    assert.equal(paid.status, 201, paid.text);

    const status = await f.pool.query(
      `SELECT status FROM physical_refunds WHERE id = $1`,
      [refundId],
    );

    assert.equal(status.rows[0]?.['status'], 'paid');

    const blocked = await run(f.pool, ROLLBACKS['0019'])
      .then(() => 'applied', (e: Error) => e.message);

    assert.match(blocked, /payouts or refunds are recorded paid/);
    assert.deepEqual(await objects(f.pool), full);
    await f.pool.end();
  });
});
