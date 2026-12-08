// P5-D: the manual-keyed double entry against a real PostgreSQL test database (KP1-KP15 of the P5-D test plan). Every test runs in
// its own throw-away pt_ schema on the test cluster (test/helpers/pgTestDb.ts); nothing here touches another database.
// Proves: a matching pair draws through the existing transaction; a mismatch writes no draw and exactly one draw.keyed_rejected
// {roundId, expectedDrawCount} that commits and keeps the audit chain valid; entered numbers are never stored; concurrency on two
// pools; the round row lock during a mismatch; every non-drawing state; the replay rules (stale, already_drawn, a replayed mismatch
// audited again); recovery and history validation with rejection records present.
// Entered numbers of mismatches are 61 to 64 and are never drawn in the rounds that use them.
import { ENTITLED } from './helpers/entitlement.ts';
import { describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { AuditLog } from '../src/lib/audit.ts';
import { PostgresAuditStore } from '../src/db/postgresAuditStore.ts';
import { UnitOfWork } from '../src/db/unitOfWork.ts';
import type { SqlPool, SqlQueryable } from '../src/db/pgTypes.ts';
import { PostgresDrawRepository, type DrawStore } from '../src/db/drawRepository.ts';
import { readSnapshot } from '../src/db/readSnapshot.ts';
import { PostgresHistoryReader, validateAllRounds } from '../src/db/historyReader.ts';
import { RoundService, type ApprovedCommissionSource } from '../src/services/roundService.ts';
import { RecoveryService } from '../src/services/recoveryService.ts';
import {
  DrawAlreadyDrawnError,
  DrawExhaustedError,
  DrawKeyedMismatchError,
  DrawRoundNotDrawingError,
  DrawService,
  DrawStaleError,
} from '../src/services/drawService.ts';
import type { DrawMode } from '../src/domain/draw.ts';
import { TestDb, pgConfigured, pgTest, type FreshSchema } from './helpers/pgTestDb.ts';
import { useGameFixture } from './helpers/gameFixture.ts';
import { selectingBeforeStart } from './helpers/patternFixture.ts';

const SECRET = randomBytes(36).toString('base64url');
let db: TestDb;

const fresh = async (max = 2): Promise<FreshSchema> => {
  const f = await db.fresh({ poolMax: max });
  await useGameFixture(f, { auditSecret: SECRET });
  return f;
};
const uow = (pool: SqlPool) => new UnitOfWork({ pool, auditSecret: SECRET });
const approved: ApprovedCommissionSource = { approvedOperatorBp: async () => 1500 };
const rounds = (pool: SqlPool) => selectingBeforeStart(new RoundService({ entitlement: ENTITLED, uow: uow(pool), db: pool, sales: { countActiveSales: async () => 1 }, commission: approved }), pool, SECRET);
const draws = (pool: SqlPool, o: Partial<ConstructorParameters<typeof DrawService>[0]> = {}) => new DrawService({ uow: uow(pool), db: pool, ...o });
const verifyChain = (p: SqlPool) => new AuditLog(new PostgresAuditStore(p), SECRET).verify();
const count = async (p: SqlQueryable, sql: string, values: unknown[] = []) => Number((await p.query(sql, values)).rows[0]?.['n']);
const drawCount = (p: SqlQueryable, roundId: string) => count(p, `SELECT count(*)::int AS n FROM physical_draws WHERE round_id = $1`, [roundId]);
const actionCount = (p: SqlQueryable, action: string, roundId: string) =>
  count(p, `SELECT count(*)::int AS n FROM physical_audit WHERE action = $1 AND round_id = $2`, [action, roundId]);
const rejections = async (p: SqlQueryable, roundId: string) =>
  (await p.query(`SELECT actor_id, round_id, payload FROM physical_audit WHERE action = 'draw.keyed_rejected' AND round_id = $1 ORDER BY seq`, [roundId])).rows
    .map((r) => ({ actorId: r['actor_id'], roundId: r['round_id'], payload: JSON.parse(String(r['payload'])) as unknown }));

async function refusal(p: Promise<unknown>): Promise<unknown> {
  try {
    await p;
  } catch (err) {
    return err;
  }
  assert.fail('expected a refusal');
}

async function keyedRound(f: FreshSchema, mode: DrawMode = 'manual-keyed', start = true): Promise<string> {
  const svc = rounds(f.pool);
  const r = await svc.create({ actorId: 'op-1', drawMode: mode });
  if (start) await svc.start({ roundId: r.id, actorId: 'op-1' });
  return r.id;
}
const pair = (pool: SqlPool, roundId: string, expectedDrawCount: number, ball: unknown, ballConfirm: unknown, actorId = 'op-1') =>
  draws(pool).drawKeyed({ roundId, actorId, expectedDrawCount, ball, ballConfirm });
// Draws n balls, none of them 61 to 64, as matching pairs.
async function drawSafe(pool: SqlPool, roundId: string, from: number, n: number): Promise<number[]> {
  const balls = Array.from({ length: 75 }, (_, i) => i + 1).filter((b) => b < 61 || b > 64).slice(from, from + n);
  for (const [i, b] of balls.entries()) await pair(pool, roundId, from + i, b, b);
  return balls;
}

// A draw store whose listDraws (step 3, under the round row lock) waits for release(): holds a draw transaction open on purpose.
function heldStore() {
  let release!: () => void;
  const gate = new Promise<void>((r) => { release = r; });
  let reached!: () => void;
  const inside = new Promise<void>((r) => { reached = r; });
  const store = (q: SqlQueryable): DrawStore => {
    const real = new PostgresDrawRepository(q);
    return {
      insertDraw: (d) => real.insertDraw(d),
      countDraws: (r) => real.countDraws(r),
      listDraws: async (r) => { const out = await real.listDraws(r); reached(); await gate; return out; },
    };
  };
  return { store, inside, release };
}
// Resolves once some backend of the pool waits for a lock (the second transaction queued behind the round row lock).
async function waitingForLock(p: SqlQueryable): Promise<void> {
  for (let i = 0; i < 200; i += 1) {
    if (await count(p, `SELECT count(*)::int AS n FROM pg_stat_activity WHERE wait_event_type = 'Lock' AND datname = current_database()`) > 0) return;
    await new Promise((r) => setTimeout(r, 25));
  }
  assert.fail('the second transaction never waited for the round row lock');
}

// Every number and string anywhere inside a parsed JSON value.
function leaves(v: unknown, out: unknown[] = []): unknown[] {
  if (Array.isArray(v)) v.forEach((x) => leaves(x, out));
  else if (typeof v === 'object' && v !== null) Object.values(v).forEach((x) => leaves(x, out));
  else out.push(v);
  return out;
}

describe('P5-D keyed double entry against a real PostgreSQL test database', () => {
  before(async () => {
    if (pgConfigured) db = await TestDb.open();
  });
  after(async () => {
    await db?.close();
  });

  pgTest('KP1: an accepted pair: one keyed draw row (seq 1), one draw.number record with exactly {drawId, seq, ball, source}; the chain verifies', async () => {
    const f = await fresh();
    const id = await keyedRound(f);
    const r = await pair(f.pool, id, 0, 7, 7);
    assert.deepEqual([r.draw.sequence, r.draw.ball, r.draw.source, r.drawCount, r.remaining], [1, 7, 'keyed', 1, 74]);
    assert.equal(await drawCount(f.pool, id), 1);
    const a = (await f.pool.query(`SELECT payload FROM physical_audit WHERE action = 'draw.number' AND round_id = $1`, [id])).rows;
    assert.equal(a.length, 1);
    assert.deepEqual(JSON.parse(String(a[0]!['payload'])), { drawId: r.draw.id, seq: 1, ball: 7, source: 'keyed' });
    assert.equal(await actionCount(f.pool, 'draw.keyed_rejected', id), 0);
    assert.equal((await verifyChain(f.pool)).ok, true);
    await f.pool.end();
  });

  pgTest('KP2: a mismatch: 0 draws, exactly one draw.keyed_rejected (round_id, actor, payload exactly {roundId, expectedDrawCount}); the chain verifies', async () => {
    const f = await fresh();
    const id = await keyedRound(f);
    await drawSafe(f.pool, id, 0, 3);
    const before = await count(f.pool, `SELECT count(*)::int AS n FROM physical_audit`);
    const e = await refusal(pair(f.pool, id, 3, 61, 62, 'op-2'));
    assert.ok(e instanceof DrawKeyedMismatchError, String(e));
    assert.equal(await drawCount(f.pool, id), 3, 'no draw inserted');
    assert.equal(await count(f.pool, `SELECT count(*)::int AS n FROM physical_audit`), before + 1, 'exactly one audit record');
    assert.deepEqual(await rejections(f.pool, id), [{ actorId: 'op-2', roundId: id, payload: { roundId: id, expectedDrawCount: 3 } }]);
    assert.equal((await verifyChain(f.pool)).ok, true);
    await f.pool.end();
  });

  pgTest('KP3: entered numbers are never recorded: after mismatches 61/62 and 63/64 no draw and no audit payload value is 61 to 64', async () => {
    const f = await fresh();
    const id = await keyedRound(f);
    await drawSafe(f.pool, id, 0, 3);
    assert.ok((await refusal(pair(f.pool, id, 3, 61, 62))) instanceof DrawKeyedMismatchError);
    assert.ok((await refusal(pair(f.pool, id, 3, 63, 64))) instanceof DrawKeyedMismatchError);
    assert.equal(await count(f.pool, `SELECT count(*)::int AS n FROM physical_draws WHERE ball BETWEEN 61 AND 64`), 0);
    const payloads = (await f.pool.query(`SELECT payload FROM physical_audit`)).rows.map((r) => JSON.parse(String(r['payload'])) as unknown);
    const values = payloads.flatMap((p) => leaves(p));
    for (const n of [61, 62, 63, 64]) {
      assert.ok(!values.includes(n) && !values.includes(String(n)), `${n} is stored in an audit payload`);
    }
    assert.equal(await actionCount(f.pool, 'draw.keyed_rejected', id), 2);
    await f.pool.end();
  });

  pgTest('KP4: two operators on two pools, same count, different matching pairs, at once (8 times): one draw each time, the other stale', async () => {
    const f = await fresh(2);
    const other = f.makePool(2);
    const id = await keyedRound(f);
    for (let n = 0; n < 8; n += 1) {
      const a = 2 * n + 1;
      const b = 2 * n + 2;
      const out = await Promise.allSettled([pair(f.pool, id, n, a, a, 'op-1'), pair(other, id, n, b, b, 'op-2')]);
      assert.equal(out.filter((r) => r.status === 'fulfilled').length, 1, `round ${n}`);
      const lost = out.find((r): r is PromiseRejectedResult => r.status === 'rejected');
      assert.ok(lost?.reason instanceof DrawStaleError, String(lost?.reason));
    }
    assert.equal(await drawCount(f.pool, id), 8);
    assert.equal(await actionCount(f.pool, 'draw.keyed_rejected', id), 0);
    await other.end();
    await f.pool.end();
  });

  pgTest('KP5: a mismatch at the same count as an accepted draw: serialized on the round row; the draw always lands; mismatch first is audited, draw first makes it stale', async () => {
    const f = await fresh(2);
    const other = f.makePool(2);
    const id = await keyedRound(f);
    let audited = 0;
    for (let n = 0; n < 8; n += 1) {
      const before = await actionCount(f.pool, 'draw.keyed_rejected', id);
      const [ok, bad] = await Promise.allSettled([pair(f.pool, id, n, n + 1, n + 1), pair(other, id, n, 61, 62, 'op-2')]);
      assert.equal(ok.status, 'fulfilled', 'a rejection does not change the count, so the draw lands in either order');
      assert.equal(bad.status, 'rejected');
      const after = await actionCount(f.pool, 'draw.keyed_rejected', id);
      const reason = (bad as PromiseRejectedResult).reason;
      if (reason instanceof DrawKeyedMismatchError) {
        assert.equal(after, before + 1, 'the mismatch came first: one rejection record');
        audited += 1;
      } else {
        assert.ok(reason instanceof DrawStaleError, String(reason));
        assert.equal(after, before, 'the draw came first: the stale mismatch is not audited');
      }
    }
    assert.equal(await drawCount(f.pool, id), 8);
    console.log(`# mismatches audited before the concurrent draw: ${audited} of 8 (unforced race)`);
    // Forced orders, so both outcomes are proven whatever the race did. Mismatch first: held under the lock, the draw queues behind it.
    const m = heldStore();
    const mismatch = refusal(draws(other, { draws: m.store }).drawKeyed({ roundId: id, actorId: 'op-2', expectedDrawCount: 8, ball: 61, ballConfirm: 62 }));
    await m.inside;
    const queued = pair(f.pool, id, 8, 9, 9);
    await waitingForLock(f.pool);
    m.release();
    assert.ok((await mismatch) instanceof DrawKeyedMismatchError, 'mismatch first: audited');
    assert.equal((await queued).draw.ball, 9, 'then the draw lands');
    // Draw first: held under the lock, the mismatch queues behind it and then finds the count moved.
    const d = heldStore();
    const drawing = draws(f.pool, { draws: d.store }).drawKeyed({ roundId: id, actorId: 'op-1', expectedDrawCount: 9, ball: 10, ballConfirm: 10 });
    await d.inside;
    const late = refusal(pair(other, id, 9, 61, 62, 'op-2'));
    await waitingForLock(f.pool);
    d.release();
    assert.equal((await drawing).draw.ball, 10);
    assert.ok((await late) instanceof DrawStaleError, 'draw first: the mismatch is stale and not audited');
    assert.equal(await actionCount(f.pool, 'draw.keyed_rejected', id), audited + 1);
    assert.equal(await drawCount(f.pool, id), 10);
    for (const r of await rejections(f.pool, id)) assert.deepEqual(Object.keys(r.payload as object).sort(), ['expectedDrawCount', 'roundId']);
    await other.end();
    await f.pool.end();
  });

  pgTest('KP6: a mismatch transaction holds the round row FOR UPDATE: a NOWAIT probe from another pool is refused (55P03) until it commits', async () => {
    const f = await fresh(2);
    const probe = f.makePool(1);
    const id = await keyedRound(f);
    const { store, inside, release } = heldStore();
    const pending = refusal(draws(f.pool, { draws: store }).drawKeyed({ roundId: id, actorId: 'op-1', expectedDrawCount: 0, ball: 61, ballConfirm: 62 }));
    await inside;
    const c = await probe.connect();
    try {
      await c.query('BEGIN');
      const e = await refusal(c.query(`SELECT 1 FROM physical_rounds WHERE id = $1 FOR UPDATE NOWAIT`, [id]));
      assert.equal((e as { code?: string }).code, '55P03', 'the round row is locked by the mismatch transaction');
      await c.query('ROLLBACK');
    } finally {
      c.release();
    }
    release();
    assert.ok((await pending) instanceof DrawKeyedMismatchError);
    assert.equal(await actionCount(f.pool, 'draw.keyed_rejected', id), 1);
    await probe.end();
    await f.pool.end();
  });

  pgTest('KP7: selling, paused and cancelled rounds: a pair or a mismatch is round_not_drawing; no draw, no rejection record', async () => {
    const f = await fresh();
    const id = await keyedRound(f, 'manual-keyed', false); // one live round at a time: the same round, selling then paused
    const refusedIn = async (state: string) => {
      for (const [a, b] of [[7, 7], [61, 62]] as const) {
        const e = await refusal(pair(f.pool, id, 0, a, b));
        assert.ok(e instanceof DrawRoundNotDrawingError, `${state} ${a}/${b}: ${String(e)}`);
      }
      assert.equal(await drawCount(f.pool, id), 0, state);
      assert.equal(await actionCount(f.pool, 'draw.keyed_rejected', id), 0, state);
    };
    await refusedIn('selling');
    await rounds(f.pool).start({ roundId: id, actorId: 'op-1' });
    await rounds(f.pool).pause({ roundId: id, actorId: 'op-1' });
    await refusedIn('paused');
    await rounds(f.pool).cancel({ roundId: id, actorId: 'admin-1', role: 'main_admin', reason: 'test' });
    await refusedIn('cancelled');
    await f.pool.end();
  });

  pgTest('KP8: a successful request replayed with the original expectedDrawCount: 409 stale, no write', async () => {
    const f = await fresh();
    const id = await keyedRound(f);
    await pair(f.pool, id, 0, 7, 7);
    const audits = await count(f.pool, `SELECT count(*)::int AS n FROM physical_audit`);
    const e = await refusal(pair(f.pool, id, 0, 7, 7));
    assert.ok(e instanceof DrawStaleError, String(e));
    assert.equal(await drawCount(f.pool, id), 1);
    assert.equal(await count(f.pool, `SELECT count(*)::int AS n FROM physical_audit`), audits, 'no new audit record');
    await f.pool.end();
  });

  pgTest('KP9: the same ball sent with the updated expectedDrawCount: 409 already_drawn, no write', async () => {
    const f = await fresh();
    const id = await keyedRound(f);
    await pair(f.pool, id, 0, 7, 7);
    const audits = await count(f.pool, `SELECT count(*)::int AS n FROM physical_audit`);
    const e = await refusal(pair(f.pool, id, 1, 7, 7));
    assert.ok(e instanceof DrawAlreadyDrawnError, String(e));
    assert.equal(await drawCount(f.pool, id), 1);
    assert.equal(await count(f.pool, `SELECT count(*)::int AS n FROM physical_audit`), audits, 'no new audit record');
    await f.pool.end();
  });

  pgTest('KP10: restart: recovery pauses a drawing keyed round that has rejection records; history validates; the history reader leaves them out', async () => {
    const f = await fresh();
    const id = await keyedRound(f);
    await drawSafe(f.pool, id, 0, 2);
    assert.ok((await refusal(pair(f.pool, id, 2, 61, 62))) instanceof DrawKeyedMismatchError);
    await drawSafe(f.pool, id, 2, 1);
    assert.ok((await refusal(pair(f.pool, id, 3, 63, 64))) instanceof DrawKeyedMismatchError);
    const report = await new RecoveryService({ pool: f.pool, rounds: rounds(f.pool), logger: { info: () => {}, warn: () => {} } }).run();
    assert.deepEqual(report.recovered, [id]);
    assert.equal((await rounds(f.pool).get(id))?.state, 'paused');
    assert.deepEqual(await readSnapshot(f.pool, (q) => validateAllRounds(q)), { roundsChecked: 1, damaged: null });
    const h = await new PostgresHistoryReader(f.pool).readRound(id);
    assert.ok(h !== null);
    assert.ok(!h.audits.some((a) => a.action === 'draw.keyed_rejected'), 'rejections are not round history');
    assert.equal(h.draws.length, 3);
    assert.equal(await actionCount(f.pool, 'draw.keyed_rejected', id), 2, 'the records are kept');
    await f.pool.end();
  });

  pgTest('KP11: a cancelled keyed round with rejection records validates; recovery leaves it unchanged', async () => {
    const f = await fresh();
    const id = await keyedRound(f);
    await drawSafe(f.pool, id, 0, 1);
    assert.ok((await refusal(pair(f.pool, id, 1, 61, 62))) instanceof DrawKeyedMismatchError);
    await rounds(f.pool).cancel({ roundId: id, actorId: 'admin-1', role: 'main_admin', reason: 'test' });
    assert.deepEqual(await readSnapshot(f.pool, (q) => validateAllRounds(q)), { roundsChecked: 1, damaged: null });
    const report = await new RecoveryService({ pool: f.pool, rounds: rounds(f.pool), logger: { info: () => {}, warn: () => {} } }).run();
    assert.deepEqual(report.recovered, []);
    await f.pool.end();
  });

  pgTest('KP12: pause between the two entries: refused while paused with no audit; after the resume the pair is accepted', async () => {
    const f = await fresh();
    const id = await keyedRound(f);
    await rounds(f.pool).pause({ roundId: id, actorId: 'op-1' });
    assert.ok((await refusal(pair(f.pool, id, 0, 7, 7))) instanceof DrawRoundNotDrawingError);
    assert.ok((await refusal(pair(f.pool, id, 0, 61, 62))) instanceof DrawRoundNotDrawingError);
    assert.equal(await actionCount(f.pool, 'draw.keyed_rejected', id), 0);
    await rounds(f.pool).resume({ roundId: id, actorId: 'op-1' });
    assert.equal((await pair(f.pool, id, 0, 7, 7)).draw.ball, 7);
    await f.pool.end();
  });

  pgTest('KP13: after a main-admin cancel a pair or a mismatch is round_not_drawing; nothing recorded', async () => {
    const f = await fresh();
    const id = await keyedRound(f);
    await drawSafe(f.pool, id, 0, 1);
    await rounds(f.pool).cancel({ roundId: id, actorId: 'admin-1', role: 'main_admin', reason: 'test' });
    assert.ok((await refusal(pair(f.pool, id, 1, 9, 9))) instanceof DrawRoundNotDrawingError);
    assert.ok((await refusal(pair(f.pool, id, 1, 61, 62))) instanceof DrawRoundNotDrawingError);
    assert.equal(await drawCount(f.pool, id), 1);
    assert.equal(await actionCount(f.pool, 'draw.keyed_rejected', id), 0);
    await f.pool.end();
  });

  pgTest('KP14: 75 balls by pairs, then a mismatch: all_balls_drawn and no rejection record', async () => {
    const f = await fresh();
    const id = await keyedRound(f);
    for (let i = 0; i < 75; i += 1) await pair(f.pool, id, i, i + 1, i + 1);
    assert.ok((await refusal(pair(f.pool, id, 75, 61, 62))) instanceof DrawExhaustedError);
    assert.equal(await actionCount(f.pool, 'draw.keyed_rejected', id), 0);
    assert.equal(await drawCount(f.pool, id), 75);
    await f.pool.end();
  });

  pgTest('KP15: a mismatched pair replayed with the same expectedDrawCount: two keyed_mismatch refusals, exactly two rejection records, zero draws', async () => {
    const f = await fresh();
    const id = await keyedRound(f);
    await drawSafe(f.pool, id, 0, 3);
    for (let i = 0; i < 2; i += 1) assert.ok((await refusal(pair(f.pool, id, 3, 61, 62))) instanceof DrawKeyedMismatchError, `attempt ${i + 1}`);
    assert.equal(await drawCount(f.pool, id), 3, 'zero inserted draws');
    assert.deepEqual((await rejections(f.pool, id)).map((r) => r.payload), [{ roundId: id, expectedDrawCount: 3 }, { roundId: id, expectedDrawCount: 3 }]);
    assert.equal((await verifyChain(f.pool)).ok, true);
    await f.pool.end();
  });
});
