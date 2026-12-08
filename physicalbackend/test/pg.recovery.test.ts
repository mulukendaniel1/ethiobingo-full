// Stage 4G Checkpoint C: recovery against a real PostgreSQL test database. Histories are built through the services; recovery runs
// the real snapshot, the real validator and RoundService.recoverPause in real transactions, under the 0002 commit checks.
// Damage is planted only by switching off named triggers of a disposable schema (test/helpers/damage.ts, D6). Recovery is not wired
// into boot yet (Checkpoint D): every test calls RecoveryService.run() itself.
import { ENTITLED } from './helpers/entitlement.ts';
import { describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { UnitOfWork } from '../src/db/unitOfWork.ts';
import type { SqlPool } from '../src/db/pgTypes.ts';
import { PostgresAuditStore } from '../src/db/postgresAuditStore.ts';
import { readSnapshot } from '../src/db/readSnapshot.ts';
import { validateAllRounds } from '../src/db/historyReader.ts';
import { AuditLog } from '../src/lib/audit.ts';
import { createBallOrder, type DrawMode } from '../src/domain/draw.ts';
import { DrawService, DrawServiceError } from '../src/services/drawService.ts';
import { RECOVERY_REASON, RoundService, type ApprovedCommissionSource, type RecoveryHistoryCheck } from '../src/services/roundService.ts';
import { RecoveryDamageError, RecoveryService } from '../src/services/recoveryService.ts';
import { TestDb, pgConfigured, pgTest, type FreshSchema } from './helpers/pgTestDb.ts';
import { useGameFixture } from './helpers/gameFixture.ts';
import { selectingBeforeStart } from './helpers/patternFixture.ts';
import { withTriggersDisabled, type TriggerRef } from './helpers/damage.ts';
import { drawUntilWin, sellForWin } from './helpers/winPending.ts';
import { confirmWinForTest } from './helpers/winDecision.ts'; // W2: from 0016 only the main admin's confirmation reaches won
import { payPayoutsForTest } from './helpers/payPayouts.ts'; // P5-H: from 0019 a won round settles only with every payout paid

const SECRET = randomBytes(36).toString('base64url');
let db: TestDb;
// P5-B1: a migrated schema gets an active deck first (test/helpers/gameFixture.ts), so rounds can be created and cartelas registered.
const fresh = async (o: { poolMax: number }): Promise<FreshSchema> => {
  const f = await db.fresh(o);
  await useGameFixture(f, { auditSecret: SECRET });
  return f;
};

const uow = (pool: SqlPool) => new UnitOfWork({ pool, auditSecret: SECRET });
const approved: ApprovedCommissionSource = { approvedOperatorBp: async () => 1500 };
// P5-C: a round starts only with a pattern selection: the round services below save the fixture selection first
// (selectingBeforeStart, test/helpers/patternFixture.ts: one round.patterns.set record per started round).
const rounds = (pool: SqlPool) => selectingBeforeStart(new RoundService({ entitlement: ENTITLED, uow: uow(pool), db: pool, sales: { countActiveSales: async () => 1 }, commission: approved }), pool, SECRET);
const draws = (pool: SqlPool) => new DrawService({ uow: uow(pool), db: pool });
const cancel = (pool: SqlPool, roundId: string) => rounds(pool).cancel({ roundId, actorId: 'admin-1', role: 'main_admin', reason: 'test' });
const verifyChain = (p: SqlPool) => new AuditLog(new PostgresAuditStore(p), SECRET).verify();
const validate = (pool: SqlPool) => readSnapshot(pool, (q) => validateAllRounds(q));
const DRAW_NO_CHANGE: TriggerRef[] = [['physical_draws', 'physical_draws_no_change']];

type Rounds = ConstructorParameters<typeof RecoveryService>[0]['rounds'];
function recovery(pool: SqlPool, wrap?: (real: RoundService) => Rounds) {
  const logs: string[] = [];
  const real = rounds(pool);
  const svc = new RecoveryService({
    pool,
    rounds: wrap ? wrap(real) : real,
    logger: { info: (m, f) => void logs.push(`info ${m} ${JSON.stringify(f)}`), warn: (m, f) => void logs.push(`warn ${m} ${JSON.stringify(f)}`) },
  });
  return { svc, logs };
}

// A started round with `n` draws, left drawing. W1c: `sell` sells cartela 1 first, so a win can be detected later (drawUntilWin).
async function drawingRound(pool: SqlPool, mode: DrawMode, n: number, sell = false): Promise<{ id: string; keyed: number[] }> {
  const id = (await rounds(pool).create({ actorId: 'op-1', drawMode: mode })).id;
  if (sell) await sellForWin({ pool }, { auditSecret: SECRET, roundId: id });
  await rounds(pool).start({ roundId: id, actorId: 'op-1' });
  const keyed = [...createBallOrder()];
  await drawMore(pool, id, mode, 0, n, keyed);
  return { id, keyed };
}
async function drawMore(pool: SqlPool, id: string, mode: DrawMode, from: number, n: number, keyed: number[]) {
  for (let i = from; i < from + n; i += 1) {
    if (mode === 'manual-keyed') await draws(pool).drawKeyed({ roundId: id, actorId: 'op-2', expectedDrawCount: i, ball: keyed[i], ballConfirm: keyed[i] });
    else await draws(pool).drawNext({ roundId: id, actorId: 'op-2', expectedDrawCount: i });
  }
}

const one = async (pool: SqlPool, sql: string, values: unknown[] = []) => (await pool.query(sql, values)).rows[0];
const auditCount = async (pool: SqlPool) => Number((await one(pool, 'SELECT count(*)::int AS n FROM physical_audit'))?.['n']);
const roundRow = (pool: SqlPool, id: string) => one(pool, 'SELECT state, version, ended_at, order_commitment FROM physical_rounds WHERE id = $1', [id]);
const recoveredAudits = async (pool: SqlPool, id: string) =>
  (await pool.query(`SELECT actor_id, payload FROM physical_audit WHERE round_id = $1 AND action = 'round.recovered' ORDER BY seq`, [id])).rows
    .map((r) => ({ actor: r['actor_id'], payload: JSON.parse(String(r['payload'])) as Record<string, unknown> }));
// The hidden values of a round, read here only to prove they never change and never leak. Never printed.
const secrets = async (pool: SqlPool, id: string) => {
  const r = await one(pool, `SELECT array_to_string(ball_order, ',') AS o, order_salt AS s, order_commitment AS c FROM physical_rounds WHERE id = $1`, [id]);
  return { order: r?.['o'] as string | null, salt: r?.['s'] as string | null, commitment: r?.['c'] as string | null };
};

// Changes the ball of one draw to one never drawn in that round. Only physical_draws_no_change is switched off.
async function damageDraw(f: FreshSchema, roundId: string, seq: number) {
  const drawn = new Set((await f.pool.query('SELECT ball FROM physical_draws WHERE round_id = $1', [roundId])).rows.map((r) => Number(r['ball'])));
  const free = Array.from({ length: 75 }, (_, i) => i + 1).find((b) => !drawn.has(b))!;
  await withTriggersDisabled(f, DRAW_NO_CHANGE, (c) => c.query('UPDATE physical_draws SET ball = $1 WHERE round_id = $2 AND seq = $3', [free, roundId, seq]));
}

describe('recovery against a real PostgreSQL test database', () => {
  before(async () => {
    if (pgConfigured) db = await TestDb.open();
  });
  after(async () => {
    await db?.close();
  });

  pgTest('settled, cancelled and a drawing round: only the drawing one is paused (system, reason, exact payload); the rest is untouched', async () => {
    const f = await fresh({ poolMax: 4 });
    const settled = (await drawingRound(f.pool, 'auto', 3, true)).id;
    await drawUntilWin(f, { auditSecret: SECRET, roundId: settled }); // W1c
    await confirmWinForTest(f, { auditSecret: SECRET, roundId: settled }); // W2: the main admin's confirmation (0016)
    await payPayoutsForTest(f, { auditSecret: SECRET, roundId: settled }); // P5-H: 0019 settles only with every payout paid
    await rounds(f.pool).settle({ roundId: settled, actorId: 'system' });
    const cancelled = (await drawingRound(f.pool, 'manual-keyed', 2)).id;
    await cancel(f.pool, cancelled);
    const { id } = await drawingRound(f.pool, 'manual-server', 4);
    const before = { settled: await roundRow(f.pool, settled), cancelled: await roundRow(f.pool, cancelled), live: await roundRow(f.pool, id) };
    const hidden = await secrets(f.pool, id);
    const audits = await auditCount(f.pool);
    const drawsBefore = (await f.pool.query('SELECT id, seq, ball FROM physical_draws ORDER BY round_id, seq')).rows;

    const { svc, logs } = recovery(f.pool);
    const report = await svc.run();
    assert.deepEqual(report, { roundsValidated: 3, recovered: [id], skipped: [] });

    const after = await roundRow(f.pool, id);
    assert.deepEqual([after?.['state'], after?.['version'], after?.['ended_at']], ['paused', Number(before.live?.['version']) + 1, null]);
    assert.deepEqual(await roundRow(f.pool, settled), before.settled);
    assert.deepEqual(await roundRow(f.pool, cancelled), before.cancelled);
    assert.deepEqual(await secrets(f.pool, id), hidden, 'ball order, salt and commitment unchanged');
    assert.deepEqual((await f.pool.query('SELECT id, seq, ball FROM physical_draws ORDER BY round_id, seq')).rows, drawsBefore, 'no draw changed');
    const t = await one(f.pool, 'SELECT command, from_state, to_state, actor_id, reason, version FROM physical_round_transitions WHERE round_id = $1 ORDER BY version DESC LIMIT 1', [id]);
    assert.deepEqual(t, { command: 'pause', from_state: 'drawing', to_state: 'paused', actor_id: 'system', reason: RECOVERY_REASON, version: Number(after?.['version']) });
    assert.deepEqual(await recoveredAudits(f.pool, id), [
      { actor: 'system', payload: { command: 'pause', from: 'drawing', to: 'paused', version: Number(after?.['version']), cause: 'restart', drawCount: 4 } },
    ]);
    assert.equal(await auditCount(f.pool), audits + 1, 'exactly one record: round.recovered, no summary record (D4)');
    assert.equal((await validate(f.pool)).damaged, null, 'the recovered history validates');
    assert.equal((await verifyChain(f.pool)).ok, true, 'the audit chain is intact');
    assert.deepEqual(logs, [`info round recovered after a restart {"roundId":"${id}","drawCount":4}`]);
    for (const v of [hidden.order, hidden.salt, hidden.commitment]) assert.ok(v && !logs.join('\n').includes(v), 'no hidden value in the logs');
    await f.pool.end();
  });

  for (const live of ['selling', 'paused', 'win_pending', 'won'] as const) { // RULES.md: a restart leaves win_pending unchanged
    pgTest(`a live round that is ${live}: validated and left exactly as it is, nothing written`, async () => {
      const f = await fresh({ poolMax: 3 });
      const id = (await rounds(f.pool).create({ actorId: 'op-1', drawMode: 'auto' })).id;
      if (live === 'win_pending' || live === 'won') await sellForWin(f, { auditSecret: SECRET, roundId: id }); // W1c: a win needs a sold card
      if (live !== 'selling') {
        await rounds(f.pool).start({ roundId: id, actorId: 'op-1' });
        await drawMore(f.pool, id, 'auto', 0, 2, []);
      }
      if (live === 'paused') await rounds(f.pool).pause({ roundId: id, actorId: 'op-1' });
      if (live === 'win_pending' || live === 'won') await drawUntilWin(f, { auditSecret: SECRET, roundId: id });
      if (live === 'won') await confirmWinForTest(f, { auditSecret: SECRET, roundId: id }); // W2: the main admin's confirmation (0016)
      const row = await roundRow(f.pool, id);
      const audits = await auditCount(f.pool);
      assert.deepEqual(await recovery(f.pool).svc.run(), { roundsValidated: 1, recovered: [], skipped: [] });
      assert.deepEqual(await roundRow(f.pool, id), row);
      assert.equal(await auditCount(f.pool), audits);
      await f.pool.end();
    });
  }

  pgTest('manual-keyed (no ball order) and a round started without any draw are recovered too (D1); drawCount 0 is recorded', async () => {
    const f = await fresh({ poolMax: 3 });
    const keyed = await drawingRound(f.pool, 'manual-keyed', 3);
    assert.deepEqual((await recovery(f.pool).svc.run()).recovered, [keyed.id]);
    assert.equal((await recoveredAudits(f.pool, keyed.id))[0]?.payload['drawCount'], 3);
    assert.deepEqual(await secrets(f.pool, keyed.id), { order: null, salt: null, commitment: null });
    await cancel(f.pool, keyed.id);
    const bare = await drawingRound(f.pool, 'auto', 0);
    assert.deepEqual((await recovery(f.pool).svc.run()).recovered, [bare.id]);
    assert.equal((await recoveredAudits(f.pool, bare.id))[0]?.payload['drawCount'], 0);
    assert.equal((await validate(f.pool)).damaged, null);
    await f.pool.end();
  });

  pgTest('idempotent across restarts: a second run changes nothing; resume, draw and crash again -> recovered again with the new count', async () => {
    const f = await fresh({ poolMax: 3 });
    const { id } = await drawingRound(f.pool, 'auto', 3);
    assert.deepEqual((await recovery(f.pool).svc.run()).recovered, [id]);
    const audits = await auditCount(f.pool);
    for (let i = 0; i < 3; i += 1) assert.deepEqual((await recovery(f.pool).svc.run()).recovered, [], `run ${i + 2}`);
    assert.equal(await auditCount(f.pool), audits, 'later runs wrote nothing');
    for (const more of [2, 1]) {
      await rounds(f.pool).resume({ roundId: id, actorId: 'op-1' });
      const drawn = Number((await one(f.pool, 'SELECT count(*)::int AS n FROM physical_draws WHERE round_id = $1', [id]))?.['n']);
      await drawMore(f.pool, id, 'auto', drawn, more, []);
      assert.deepEqual((await recovery(f.pool).svc.run()).recovered, [id]);
    }
    assert.deepEqual((await recoveredAudits(f.pool, id)).map((a) => a.payload['drawCount']), [3, 5, 6]);
    assert.equal((await validate(f.pool)).damaged, null);
    assert.equal((await verifyChain(f.pool)).ok, true);
    await f.pool.end();
  });

  pgTest('a damaged OLDER round blocks recovery: RecoveryDamageError (code and position only), the drawing round is not touched', async () => {
    const f = await fresh({ poolMax: 3 });
    const old = (await drawingRound(f.pool, 'auto', 3)).id;
    await cancel(f.pool, old);
    const { id } = await drawingRound(f.pool, 'auto', 2);
    await damageDraw(f, old, 1);
    const row = await roundRow(f.pool, id);
    const audits = await auditCount(f.pool);
    const hidden = await secrets(f.pool, old);
    const e = await recovery(f.pool).svc.run().then(() => null, (x: unknown) => x);
    assert.ok(e instanceof RecoveryDamageError);
    assert.deepEqual([e.roundId, e.code, e.at, e.index], [old, 'order_mismatch', 'draw', 1]);
    assert.equal(e.message, `draw history of round ${old} is damaged: order_mismatch at draw 1`);
    for (const v of [hidden.order, hidden.salt, hidden.commitment]) assert.ok(v && !e.message.includes(v));
    assert.deepEqual(await roundRow(f.pool, id), row, 'still drawing');
    assert.equal(await auditCount(f.pool), audits, 'nothing written');
    await f.pool.end();
  });

  pgTest('damage that appears after the snapshot is caught UNDER THE LOCK: rolled back, still drawing, nothing written', async () => {
    const f = await fresh({ poolMax: 3 });
    const { id } = await drawingRound(f.pool, 'auto', 3);
    const audits = await auditCount(f.pool);
    const { svc } = recovery(f.pool, (real) => ({
      recoverPause: async (cmd: { roundId: string; checkHistory: RecoveryHistoryCheck }) => {
        await damageDraw(f, cmd.roundId, 2); // the snapshot already validated it
        return real.recoverPause(cmd);
      },
    }));
    const e = await svc.run().then(() => null, (x: unknown) => x);
    assert.ok(e instanceof RecoveryDamageError);
    assert.deepEqual([e.roundId, e.code, e.at, e.index], [id, 'order_mismatch', 'draw', 2]);
    assert.equal((await roundRow(f.pool, id))?.['state'], 'drawing');
    assert.equal(await auditCount(f.pool), audits);
    await f.pool.end();
  });

  pgTest('between the snapshot and the lock: a draw is counted (drawCount 4); a pause by an operator makes recovery skip the round', async () => {
    const f = await fresh({ poolMax: 3 });
    const a = await drawingRound(f.pool, 'auto', 3);
    const drew = recovery(f.pool, (real) => ({
      recoverPause: async (cmd: { roundId: string; checkHistory: RecoveryHistoryCheck }) => {
        await draws(f.pool).drawNext({ roundId: cmd.roundId, actorId: 'op-2', expectedDrawCount: 3 });
        return real.recoverPause(cmd);
      },
    }));
    assert.deepEqual((await drew.svc.run()).recovered, [a.id]);
    assert.equal((await recoveredAudits(f.pool, a.id))[0]?.payload['drawCount'], 4);
    assert.equal((await validate(f.pool)).damaged, null);
    await cancel(f.pool, a.id);

    const b = await drawingRound(f.pool, 'auto', 1);
    const paused = recovery(f.pool, (real) => ({
      recoverPause: async (cmd: { roundId: string; checkHistory: RecoveryHistoryCheck }) => {
        await rounds(f.pool).pause({ roundId: cmd.roundId, actorId: 'op-1' });
        return real.recoverPause(cmd);
      },
    }));
    assert.deepEqual(await paused.svc.run(), { roundsValidated: 2, recovered: [], skipped: [{ roundId: b.id, state: 'paused' }] });
    assert.deepEqual(await recoveredAudits(f.pool, b.id), []);
    await f.pool.end();
  });

  pgTest('a draw racing the recovery transaction (5 times): serialized by the row lock; the recorded drawCount always equals the stored draws', async () => {
    const f = await fresh({ poolMax: 4 });
    const outcomes: string[] = [];
    for (let i = 0; i < 5; i += 1) {
      const { id } = await drawingRound(f.pool, 'auto', 2);
      const [rec, drawn] = await Promise.allSettled([
        recovery(f.pool).svc.run(),
        draws(f.pool).drawNext({ roundId: id, actorId: 'op-2', expectedDrawCount: 2 }),
      ]);
      assert.equal(rec.status, 'fulfilled');
      if (drawn.status === 'rejected') {
        assert.ok(drawn.reason instanceof DrawServiceError && drawn.reason.code === 'round_not_drawing', String(drawn.reason));
        outcomes.push('draw refused');
      } else {
        outcomes.push('draw first');
      }
      const stored = Number((await one(f.pool, 'SELECT count(*)::int AS n FROM physical_draws WHERE round_id = $1', [id]))?.['n']);
      assert.equal((await recoveredAudits(f.pool, id))[0]?.payload['drawCount'], stored);
      assert.equal((await roundRow(f.pool, id))?.['state'], 'paused');
      await cancel(f.pool, id);
    }
    assert.equal((await validate(f.pool)).damaged, null);
    assert.equal((await verifyChain(f.pool)).ok, true);
    assert.equal(outcomes.length, 5);
  });

  pgTest('the round row held by another session past lock_timeout: 55P03, retried, then recovered once the lock is gone', async () => {
    const f = await fresh({ poolMax: 4 });
    const { id } = await drawingRound(f.pool, 'auto', 1);
    const holder = await f.pool.connect();
    let released = false;
    try {
      await holder.query('BEGIN');
      await holder.query('SELECT id FROM physical_rounds WHERE id = $1 FOR UPDATE', [id]);
      const free = setTimeout(() => {
        released = true;
        void holder.query('ROLLBACK');
      }, 6_000); // longer than the 5 s lock_timeout of the pool
      const { svc, logs } = recovery(f.pool);
      const report = await svc.run();
      clearTimeout(free);
      assert.ok(released);
      assert.deepEqual(report.recovered, [id]);
      const retries = logs.filter((l) => l.startsWith('warn round recovery retried'));
      assert.equal(retries.length, 1);
      assert.ok(retries[0]!.includes('"sqlState":"55P03"'));
      assert.equal((await recoveredAudits(f.pool, id)).length, 1, 'the failed attempt wrote nothing');
    } finally {
      if (!released) await holder.query('ROLLBACK').catch(() => undefined);
      holder.release();
    }
    await f.pool.end();
  });
});
