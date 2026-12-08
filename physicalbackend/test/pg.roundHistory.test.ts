// Stage 4G Checkpoint A: the history reader (src/db/historyReader.ts) and the validator (src/domain/roundHistory.ts) against real
// histories built through the services on a PostgreSQL test database, read inside a read snapshot (src/db/readSnapshot.ts).
// Every damage case switches off only the named triggers of a disposable schema (test/helpers/damage.ts), never a constraint, and
// checks they are on again afterwards. Two damage cases are blocked by CHECK constraints even with every trigger off (an order on a
// manual-keyed round; a commitment changed alone): the test proves PostgreSQL refuses them, the validator covers them in
// test/domain.roundHistory.test.ts. Duplicate draw sequence numbers and balls are unit tests only (D9).
import { ENTITLED } from './helpers/entitlement.ts';
import { describe, before, after, test } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { inspect } from 'node:util';
import { TxDatabaseError, UnitOfWork } from '../src/db/unitOfWork.ts';
import type { SqlClient, SqlPool, SqlQueryable } from '../src/db/pgTypes.ts';
import { CommittedOrder } from '../src/db/drawRepository.ts';
import { readSnapshot } from '../src/db/readSnapshot.ts';
import { HISTORY_BATCH_SIZE, HistoryReadError, PostgresHistoryReader, validateAllRounds } from '../src/db/historyReader.ts';
import { COMMAND_AUDIT_ACTIONS, describeDamage, validateRoundHistory, type DamageAt, type DamageCode, type RoundHistory } from '../src/domain/roundHistory.ts';
import { RoundService, type ApprovedCommissionSource } from '../src/services/roundService.ts';
import { DrawService } from '../src/services/drawService.ts';
import { createBallOrder, hasServerBallOrder, type DrawMode } from '../src/domain/draw.ts';
import { PG_SKIP, TestDb, pgConfigured, pgTest, type FreshSchema } from './helpers/pgTestDb.ts';
import { useGameFixture } from './helpers/gameFixture.ts';
import { selectPatterns, selectingBeforeStart } from './helpers/patternFixture.ts';
import { PATTERN_IDS } from '../src/domain/patterns.ts';
import { DamageRefusedError, triggerStates, withTriggersDisabled, type TriggerRef } from './helpers/damage.ts';
import { drawUntilWin, sellForWin, winningNumbers } from './helpers/winPending.ts';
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

// The triggers each damage case switches off (and only those).
const T = 'physical_round_transitions';
const ROUND_GUARDS: TriggerRef[] = [['physical_rounds', 'physical_rounds_update_guard'], ['physical_rounds', 'physical_rounds_commit_check']];
const DRAW_NO_CHANGE: TriggerRef[] = [['physical_draws', 'physical_draws_no_change']];
const AUDIT_NO_CHANGE: TriggerRef[] = [['physical_audit', 'physical_audit_no_change']];
const TRANSITION_NO_CHANGE: TriggerRef[] = [['physical_round_transitions', 'physical_round_transitions_no_change']];
const EVERY_TRIGGER: TriggerRef[] = [
  ...ROUND_GUARDS, ['physical_rounds', 'physical_rounds_insert_guard'], ['physical_rounds', 'physical_rounds_no_delete'], ['physical_rounds', 'physical_rounds_no_truncate'],
  ...DRAW_NO_CHANGE, ['physical_draws', 'physical_draws_insert_guard'], ['physical_draws', 'physical_draws_commit_check'], ['physical_draws', 'physical_draws_no_truncate'],
  ...AUDIT_NO_CHANGE, ['physical_audit', 'physical_audit_insert_guard'], ['physical_audit', 'physical_audit_no_truncate'],
  ...TRANSITION_NO_CHANGE, ['physical_round_transitions', 'physical_transition_insert_guard'], ['physical_round_transitions', 'physical_transition_commit_check'],
  ['physical_round_transitions', 'physical_transition_version_guard'], ['physical_round_transitions', 'physical_transition_version_check'],
  ['physical_round_transitions', 'physical_round_transitions_no_truncate'],
];

async function refusal(p: Promise<unknown>): Promise<unknown> {
  try {
    await p;
  } catch (err) {
    return err;
  }
  assert.fail('expected a refusal');
}
const dbCode = (e: unknown) => (e instanceof TxDatabaseError ? e.code : (e as { code?: unknown })?.code);
const one = async (p: SqlQueryable, sql: string, values: unknown[] = []) => (await p.query(sql, values)).rows[0]?.['v'];
const validate = (pool: SqlPool, batchSize?: number) => readSnapshot(pool, (q) => validateAllRounds(q, batchSize === undefined ? {} : { batchSize }));
const allOn = async (f: FreshSchema) => assert.deepEqual(await triggerStates(f.pool, f.schema, EVERY_TRIGGER), EVERY_TRIGGER.map(() => 'O'), 'every trigger is on');

type Live = 'paused' | 'win_pending' | 'won' | 'drawing' | 'selling';
// Real histories through the services only: every mode in turn; cancelled while selling, while drawing and while paused; pause and
// resume cycles; won and settled; round 6 (index 5) with all 75 balls; the last round left live in the given state.
// W1c: a round that is won sells cartela 1 before it starts and wins through the draw that completes it (test/helpers/winPending.ts).
// Its earlier draws never complete it: a keyed round keys the card's winning numbers last (round 6 wins on the 75th ball), a server
// round draws at most 3 balls first (every pattern needs at least 4 numbers). A server round sells cartelas 1 to 6 and selects all 13
// patterns, so its win comes within a few draws of the committed order (one card on row1 alone needs some 40 to 60).
async function buildHistory(pool: SqlPool, n: number, live: Live = 'paused'): Promise<string[]> {
  const modes: DrawMode[] = ['auto', 'manual-server', 'manual-keyed'];
  const rs = rounds(pool);
  const ds = draws(pool);
  const ids: string[] = [];
  const drawSome = async (id: string, mode: DrawMode, k: number, from: number, keyed: number[]) => {
    for (let i = 0; i < k; i += 1) {
      if (mode === 'manual-keyed') await ds.drawKeyed({ roundId: id, actorId: 'op-2', expectedDrawCount: from + i, ball: keyed[from + i], ballConfirm: keyed[from + i] });
      else await ds.drawNext({ roundId: id, actorId: 'op-2', expectedDrawCount: from + i });
    }
    return from + k;
  };
  const pauseResume = async (id: string) => {
    await rs.pause({ roundId: id, actorId: 'op-1' });
    await rs.resume({ roundId: id, actorId: 'op-1' });
  };
  for (let i = 0; i <= n; i += 1) {
    const mode = modes[i % 3]!;
    const keyed = [...createBallOrder()];
    const id = (await rs.create({ actorId: 'op-1', drawMode: mode })).id;
    ids.push(id);
    const kind = i === n ? 'live' : i % 6;
    if (kind === 0 || (kind === 'live' && live === 'selling')) {
      if (kind === 0) await cancel(pool, id);
      continue;
    }
    const wins = kind === 3 || kind === 5 || (kind === 'live' && (live === 'win_pending' || live === 'won'));
    if (wins && mode === 'manual-keyed') await sellForWin({ pool }, { auditSecret: SECRET, roundId: id });
    if (wins && mode !== 'manual-keyed') {
      for (let c = 1; c <= 6; c += 1) await sellForWin({ pool }, { auditSecret: SECRET, roundId: id, cartela: c });
      await selectPatterns({ pool }, { auditSecret: SECRET, roundId: id, patterns: PATTERN_IDS });
    }
    await rs.start({ roundId: id, actorId: 'op-1' });
    if (wins && mode === 'manual-keyed') {
      const need = await winningNumbers({ pool }, id);
      keyed.splice(0, keyed.length, ...keyed.filter((b) => !need.includes(b)), ...need);
    }
    const pre = kind === 5 && i === 5 ? 74 : 1 + (i % 9);
    let drawn = await drawSome(id, mode, wins && mode !== 'manual-keyed' ? Math.min(pre, 3) : pre, 0, keyed);
    if (kind === 1) {
      await cancel(pool, id);
    } else if (kind === 2) {
      await pauseResume(id);
      drawn = await drawSome(id, mode, 2, drawn, keyed);
      await rs.pause({ roundId: id, actorId: 'op-1' });
      await cancel(pool, id);
    } else if (kind === 3 || kind === 5) {
      await drawUntilWin({ pool }, { auditSecret: SECRET, roundId: id, actorId: 'op-2' });
      await confirmWinForTest({ pool }, { auditSecret: SECRET, roundId: id }); // W2: the main admin's confirmation (0016)
      await payPayoutsForTest({ pool }, { auditSecret: SECRET, roundId: id }); // P5-H: 0019 settles only with every payout paid
      await rs.settle({ roundId: id, actorId: 'system' });
    } else if (kind === 4) {
      await pauseResume(id);
      drawn = await drawSome(id, mode, 1, drawn, keyed);
      await pauseResume(id);
      await drawSome(id, mode, 1, drawn, keyed);
      await cancel(pool, id);
    } else if (live === 'paused') {
      await rs.pause({ roundId: id, actorId: 'op-1' });
    } else if (live === 'win_pending' || live === 'won') {
      await drawUntilWin({ pool }, { auditSecret: SECRET, roundId: id, actorId: 'op-2' });
      if (live === 'won') await confirmWinForTest({ pool }, { auditSecret: SECRET, roundId: id }); // W2: the main admin's confirmation (0016)
    }
  }
  return ids;
}

// A small valid history for one damage case: one finished round of the given shape and mode.
// 'paused-cancel': create 1, start 2, draws 1-5, pause 3, resume 4, draws 6-7, cancel 5.
async function oneRound(pool: SqlPool, mode: DrawMode): Promise<string> {
  const rs = rounds(pool);
  const ds = draws(pool);
  const keyed = [...createBallOrder()];
  const id = (await rs.create({ actorId: 'op-1', drawMode: mode })).id;
  await rs.start({ roundId: id, actorId: 'op-1' });
  let k = 0;
  const draw = async (count: number) => {
    for (let i = 0; i < count; i += 1, k += 1) {
      if (mode === 'manual-keyed') await ds.drawKeyed({ roundId: id, actorId: 'op-2', expectedDrawCount: k, ball: keyed[k], ballConfirm: keyed[k] });
      else await ds.drawNext({ roundId: id, actorId: 'op-2', expectedDrawCount: k });
    }
  };
  await draw(5);
  await rs.pause({ roundId: id, actorId: 'op-1' });
  await rs.resume({ roundId: id, actorId: 'op-1' });
  await draw(2);
  await cancel(pool, id);
  return id;
}

describe('round history validation against a real PostgreSQL test database', () => {
  before(async () => {
    if (pgConfigured) db = await TestDb.open();
  });
  after(async () => {
    await db?.close();
  });

  pgTest('36 real rounds across every mode and final state validate; every server commitment is checked against its order', async () => {
    const f = await fresh({ poolMax: 2 });
    const ids = await buildHistory(f.pool, 35);
    const res = await validate(f.pool);
    assert.deepEqual(res, { roundsChecked: 36, damaged: null });

    // What was covered, from the rows themselves.
    const shape = await f.pool.query(`
      SELECT r.state, r.draw_mode, count(*)::int AS n FROM physical_rounds r GROUP BY 1, 2 ORDER BY 1, 2`);
    const states = new Set(shape.rows.map((r) => String(r['state'])));
    assert.deepEqual([...states].sort(), ['cancelled', 'paused', 'settled']);
    assert.equal(Number(await one(f.pool, `SELECT max(c)::int AS v FROM (SELECT count(*) AS c FROM physical_draws GROUP BY round_id) x`)), 75);
    assert.ok(Number(await one(f.pool, `SELECT count(*)::int AS v FROM physical_round_transitions WHERE command = 'resume'`)) >= 10, 'pause/resume cycles');
    assert.ok(Number(await one(f.pool, `SELECT count(*)::int AS v FROM physical_rounds r WHERE state = 'cancelled' AND started_at IS NULL`)) >= 5, 'cancelled before any draw');

    // Every started server round: a sealed order whose commitment verifies and equals the published one; every drawn ball follows it.
    let checked = 0;
    let keyedRounds = 0;
    await readSnapshot(f.pool, async (q) => {
      for await (const batch of new PostgresHistoryReader(q).batches()) {
        for (const h of batch) {
          if (hasServerBallOrder(h.round.drawMode) && h.round.startedAt !== null) {
            assert.ok(h.order instanceof CommittedOrder, h.round.id);
            assert.ok(h.order.matches(h.round.orderCommitment), h.round.id);
            h.draws.forEach((d, i) => assert.ok(d.ball === (h.order as CommittedOrder).ballAfter(i), `${h.round.id} draw ${i + 1}`));
            checked += 1;
          } else {
            assert.equal(h.order, null);
            if (h.round.drawMode === 'manual-keyed') keyedRounds += 1;
          }
        }
      }
    });
    const expected = Number(await one(f.pool, `SELECT count(*)::int AS v FROM physical_rounds WHERE draw_mode <> 'manual-keyed' AND started_at IS NOT NULL`));
    assert.equal(checked, expected);
    assert.ok(checked >= 18, `${checked} server rounds checked`);
    assert.equal(keyedRounds, 12);
    assert.equal(ids.length, 36);
    await f.pool.end();
  });

  pgTest('a live round in each state validates: selling, drawing, paused, win_pending, won (D2)', async () => {
    for (const live of ['selling', 'drawing', 'paused', 'win_pending', 'won'] as const) {
      const f = await fresh({ poolMax: 2 });
      const ids = await buildHistory(f.pool, 4, live);
      assert.deepEqual(await validate(f.pool), { roundsChecked: 5, damaged: null }, live);
      assert.equal(await one(f.pool, `SELECT state AS v FROM physical_rounds WHERE id = $1`, [ids.at(-1)]), live);
      await f.pool.end();
    }
  });

  pgTest('an empty database validates with no rounds', async () => {
    const f = await fresh({ poolMax: 1 });
    assert.deepEqual(await validate(f.pool), { roundsChecked: 0, damaged: null });
    await f.pool.end();
  });

  pgTest('batches: at most the batch size, every round exactly once in round_number order, any batch size gives the same result', async () => {
    const f = await fresh({ poolMax: 2 });
    await buildHistory(f.pool, 22);
    const expected = (await f.pool.query(`SELECT id FROM physical_rounds ORDER BY round_number`)).rows.map((r) => String(r['id']));
    for (const size of [1, 7, 23, 100]) {
      const seen: string[] = [];
      let largest = 0;
      await readSnapshot(f.pool, async (q) => {
        for await (const batch of new PostgresHistoryReader(q).batches(size)) {
          largest = Math.max(largest, batch.length);
          seen.push(...batch.map((h) => h.round.id));
        }
      });
      assert.deepEqual(seen, expected, `size ${size}`);
      assert.ok(largest <= size);
      assert.deepEqual(await validate(f.pool, size), { roundsChecked: 23, damaged: null });
    }
    assert.equal(HISTORY_BATCH_SIZE, 100);
    for (const bad of [0, 501, 1.5, Number.NaN]) {
      const e = await refusal(readSnapshot(f.pool, async (q) => {
        for await (const _ of new PostgresHistoryReader(q).batches(bad)) void _;
      }));
      assert.ok(e instanceof HistoryReadError, String(bad));
    }
    await f.pool.end();
  });

  pgTest('ordering uses the transition version and the draw seq, never ids: an id order that disagrees leaves the history valid', async () => {
    const f = await fresh({ poolMax: 2 });
    const id = await oneRound(f.pool, 'auto');
    // Delete the pause (version 3) and insert it again unchanged: it gets the highest id, so the id order disagrees with the version order.
    const reinsert: TriggerRef[] = [...TRANSITION_NO_CHANGE, [T, 'physical_transition_insert_guard'], [T, 'physical_transition_version_guard'], [T, 'physical_transition_commit_check']];
    await withTriggersDisabled(f, reinsert, async (c) => {
      await c.query(`WITH d AS (DELETE FROM ${T} WHERE round_id = $1 AND version = 3 RETURNING *)
                     INSERT INTO ${T} (round_id, version, from_state, to_state, command, actor_id, at, reason, tx_id)
                     SELECT round_id, version, from_state, to_state, command, actor_id, at, reason, tx_id FROM d`, [id]);
    });
    // Draw ids that sort in reverse of seq (the audit drawId follows the id).
    await withTriggersDisabled(f, DRAW_NO_CHANGE, async (c) => {
      await c.query(`UPDATE physical_draws SET id = 'z' || lpad((100 - seq)::text, 3, '0') WHERE round_id = $1`, [id]);
    });
    await withTriggersDisabled(f, AUDIT_NO_CHANGE, async (c) => {
      await c.query(`UPDATE physical_audit SET payload = replace(payload, '"drawId":"' || (payload::jsonb->>'drawId') || '"',
                       '"drawId":"z' || lpad((100 - (payload::jsonb->>'seq')::int)::text, 3, '0') || '"')
                      WHERE round_id = $1 AND action = 'draw.number'`, [id]);
    });
    await allOn(f);
    const byId = (await f.pool.query(`SELECT command FROM physical_round_transitions WHERE round_id = $1 ORDER BY id`, [id])).rows.map((r) => r['command']);
    assert.deepEqual(byId, ['create', 'start', 'resume', 'cancel', 'pause'], 'by id the chain is now broken');
    const drawIds = (await f.pool.query(`SELECT seq FROM physical_draws WHERE round_id = $1 ORDER BY id`, [id])).rows.map((r) => Number(r['seq']));
    assert.deepEqual(drawIds, [7, 6, 5, 4, 3, 2, 1], 'by id the draws run backwards');
    assert.deepEqual(await validate(f.pool), { roundsChecked: 1, damaged: null }, 'by version it is intact');
    await f.pool.end();
  });

  pgTest('the audit actions per command equal physical_round_audit_actions() in the database', async () => {
    const f = await fresh({ poolMax: 1 });
    for (const [command, actions] of Object.entries(COMMAND_AUDIT_ACTIONS)) {
      const r = await f.pool.query(`SELECT physical_round_audit_actions($1) AS a`, [command]);
      assert.deepEqual(r.rows[0]?.['a'], actions, command);
    }
    await f.pool.end();
  });

  pgTest('ordinary reads carry no order or salt: only the sealed order holds them, and it prints nothing', async () => {
    const f = await fresh({ poolMax: 2 });
    await buildHistory(f.pool, 5);
    const secrets = (await f.pool.query(`SELECT array_to_string(ball_order, ',') AS o, order_salt AS s FROM physical_rounds WHERE ball_order IS NOT NULL`)).rows;
    assert.ok(secrets.length >= 3);
    await readSnapshot(f.pool, async (q) => {
      for await (const batch of new PostgresHistoryReader(q).batches()) {
        const surfaces = [JSON.stringify(batch), inspect(batch, { depth: 8 }), String(batch.map((h) => h.order)), batch.map((h) => describeDamage(h.round.id, validateRoundHistory(h))).join()];
        for (const s of surfaces) {
          for (const r of secrets) {
            assert.ok(!s.includes(String(r['s'])), 'no salt');
            assert.ok(!s.includes(String(r['o']).split(',').slice(0, 6).join(',')), 'no order');
          }
        }
        for (const h of batch) assert.deepEqual(Object.keys(h.round).filter((k) => /order|salt/i.test(k)), ['orderCommitment']);
      }
    });
    await f.pool.end();
  });

  pgTest('reading one round (for the recovery transaction): the same history as the batch read; null for an unknown round', async () => {
    const f = await fresh({ poolMax: 2 });
    const ids = await buildHistory(f.pool, 5);
    await readSnapshot(f.pool, async (q) => {
      const reader = new PostgresHistoryReader(q);
      const all: RoundHistory[] = [];
      for await (const b of reader.batches()) all.push(...b);
      for (const [i, id] of ids.entries()) {
        const h = await reader.readRound(id);
        assert.deepEqual(JSON.stringify(h), JSON.stringify(all[i]));
        assert.deepEqual(validateRoundHistory(h!), { ok: true });
      }
      assert.equal(await reader.readRound('no-such-round'), null);
    });
    await f.pool.end();
  });

  // ------------------------------------------------------------------------------------------------ damage
  type Damage = [name: string, code: DamageCode, at: DamageAt, mode: DrawMode, triggers: TriggerRef[], damage: (c: SqlClient, id: string) => Promise<void>];
  const cases: Damage[] = [
    ['a draw is deleted', 'draw_sequence', 'draw', 'auto', DRAW_NO_CHANGE, async (c, id) => {
      await c.query(`DELETE FROM physical_draws WHERE round_id = $1 AND seq = 3`, [id]);
    }],
    ['a draw is re-sequenced', 'draw_sequence', 'draw', 'manual-keyed', DRAW_NO_CHANGE, async (c, id) => {
      await c.query(`UPDATE physical_draws SET seq = 12 WHERE round_id = $1 AND seq = 7`, [id]);
    }],
    ['a drawn ball is changed off the committed order', 'order_mismatch', 'draw', 'manual-server', DRAW_NO_CHANGE, async (c, id) => {
      // Another ball the round has not drawn; its value never leaves the database.
      await c.query(`UPDATE physical_draws SET ball = (SELECT x FROM generate_series(1, 75) x WHERE x NOT IN (SELECT ball FROM physical_draws WHERE round_id = $1) LIMIT 1)
                      WHERE round_id = $1 AND seq = 4`, [id]);
    }],
    ['a draw audit record is removed', 'audit_missing', 'draw', 'auto', AUDIT_NO_CHANGE, async (c, id) => {
      await c.query(`DELETE FROM physical_audit WHERE round_id = $1 AND action = 'draw.number' AND payload::jsonb->>'seq' = '2'`, [id]);
    }],
    ['a transition is removed', 'version_mismatch', 'transition', 'auto', TRANSITION_NO_CHANGE, async (c, id) => {
      await c.query(`DELETE FROM ${T} WHERE round_id = $1 AND version = 3`, [id]);
    }],
    ['two transitions are reordered (versions swapped)', 'transition_chain_broken', 'transition', 'manual-server', TRANSITION_NO_CHANGE, async (c, id) => {
      await c.query(`UPDATE ${T} SET version = 1000 WHERE round_id = $1 AND version = 3`, [id]);
      await c.query(`UPDATE ${T} SET version = 3 WHERE round_id = $1 AND version = 4`, [id]);
      await c.query(`UPDATE ${T} SET version = 4 WHERE round_id = $1 AND version = 1000`, [id]);
    }],
    ['the round version is edited', 'version_mismatch', 'round', 'auto', ROUND_GUARDS, async (c, id) => {
      await c.query(`UPDATE physical_rounds SET version = version + 1 WHERE id = $1`, [id]);
    }],
    ['the round state is edited (cancelled to settled)', 'state_mismatch', 'round', 'manual-keyed', ROUND_GUARDS, async (c, id) => {
      await c.query(`UPDATE physical_rounds SET state = 'settled', cancel_reason = NULL WHERE id = $1`, [id]);
    }],
    ['the salt of a finished round is changed and its commitment recomputed', 'start_commitment_mismatch', 'transition', 'auto', ROUND_GUARDS, async (c, id) => {
      await c.query(`UPDATE physical_rounds SET order_salt = md5(order_salt) || md5(order_salt || 'x'),
                       order_commitment = physical_commit_ball_order(ball_order, md5(order_salt) || md5(order_salt || 'x')) WHERE id = $1`, [id]);
    }],
    ['the order of a finished round is changed and its commitment recomputed', 'order_mismatch', 'draw', 'manual-server', ROUND_GUARDS, async (c, id) => {
      await c.query(`UPDATE physical_rounds SET ball_order = ball_order[2:75] || ball_order[1:1],
                       order_commitment = physical_commit_ball_order(ball_order[2:75] || ball_order[1:1], order_salt) WHERE id = $1`, [id]);
    }],
    ['the commitment in the round.started payload is changed', 'start_commitment_mismatch', 'transition', 'auto', AUDIT_NO_CHANGE, async (c, id) => {
      await c.query(`UPDATE physical_audit SET payload = replace(payload, payload::jsonb->>'orderCommitment', repeat('f', 64))
                      WHERE round_id = $1 AND action = 'round.started'`, [id]);
    }],
    ['a draw audit record is moved after round.paused', 'draw_outside_drawing', 'draw', 'manual-keyed', AUDIT_NO_CHANGE, async (c, id) => {
      const seqOf = async (where: string) => Number(await one(c, `SELECT seq AS v FROM physical_audit WHERE round_id = $1 AND ${where}`, [id]));
      const d = await seqOf(`action = 'draw.number' AND payload::jsonb->>'seq' = '5'`);
      const p = await seqOf(`action = 'round.paused'`);
      await c.query(`UPDATE physical_audit SET seq = 9000000000 WHERE round_id = $1 AND seq = $2`, [id, d]);
      await c.query(`UPDATE physical_audit SET seq = $2 WHERE round_id = $1 AND seq = $3`, [id, d, p]);
      await c.query(`UPDATE physical_audit SET seq = $2 WHERE round_id = $1 AND seq = 9000000000`, [id, p]);
    }],
  ];

  for (const [name, code, at, mode, triggers, damage] of cases) {
    pgTest(`damage, ${code}: ${name}`, async () => {
      const f = await fresh({ poolMax: 2 });
      const before = await buildHistory(f.pool, 2, 'selling'); // other rounds around the damaged one
      const id = await (async () => {
        await cancel(f.pool, before.at(-1)!);
        return oneRound(f.pool, mode);
      })();
      assert.deepEqual(await validate(f.pool), { roundsChecked: 4, damaged: null }, 'valid before the damage');
      await withTriggersDisabled(f, triggers, (c) => damage(c, id));
      await allOn(f);
      const res = await validate(f.pool);
      assert.equal(res.damaged?.roundId, id);
      assert.equal(res.damaged?.check.code, code);
      assert.equal(res.damaged?.check.at, at);
      assert.equal(res.roundsChecked, 4, 'the earlier rounds were checked and passed');
      // No value from the damaged round in the result or its message.
      const salt = await one(f.pool, `SELECT order_salt AS v FROM physical_rounds WHERE id = $1`, [id]);
      const surface = JSON.stringify(res) + describeDamage(id, res.damaged!.check);
      if (typeof salt === 'string') assert.ok(!surface.includes(salt));
      assert.match(describeDamage(id, res.damaged!.check), new RegExp(`^draw history of round ${id} is damaged: ${code}`));
      await f.pool.end();
    });
  }

  pgTest('damage blocked by CHECK constraints even with every trigger off: an order on a manual-keyed round, a commitment alone', async () => {
    const f = await fresh({ poolMax: 2 });
    const keyed = await oneRound(f.pool, 'manual-keyed');
    const errors = await withTriggersDisabled(f, EVERY_TRIGGER, async (c) => {
      const order = await refusal(c.query(`UPDATE physical_rounds SET ball_order = ARRAY(SELECT x::smallint FROM generate_series(1, 75) x),
                                              order_salt = repeat('a', 64), order_commitment = physical_commit_ball_order(ARRAY(SELECT x::smallint FROM generate_series(1, 75) x), repeat('a', 64))
                                            WHERE id = $1`, [keyed]));
      return [order];
    });
    const server = await (async () => {
      await cancel(f.pool, (await rounds(f.pool).create({ actorId: 'op-1', drawMode: 'auto' })).id);
      return oneRound(f.pool, 'auto');
    })();
    const alone = await withTriggersDisabled(f, EVERY_TRIGGER, (c) => refusal(c.query(`UPDATE physical_rounds SET order_commitment = repeat('f', 64) WHERE id = $1`, [server])));
    for (const e of [...errors, alone]) {
      assert.equal(dbCode(e), '23514');
      assert.equal((e as { constraint?: unknown }).constraint, 'physical_rounds_order_ck');
    }
    await allOn(f);
    assert.deepEqual(await validate(f.pool), { roundsChecked: 3, damaged: null }, 'nothing changed');
    await f.pool.end();
  });

  pgTest('cleanup safety: a damage callback that throws leaves every trigger on, and the guards work again', async () => {
    const f = await fresh({ poolMax: 2 });
    const id = await oneRound(f.pool, 'auto');
    const e = await refusal(withTriggersDisabled(f, [...DRAW_NO_CHANGE, ...AUDIT_NO_CHANGE, ...ROUND_GUARDS], async (c) => {
      assert.deepEqual(await triggerStates(f.pool, f.schema, DRAW_NO_CHANGE), ['D'], 'off inside the callback');
      await c.query('BEGIN');
      await c.query(`UPDATE physical_draws SET drawn_by = 'op-9' WHERE round_id = $1`, [id]);
      throw new Error('the callback failed on purpose');
    }));
    assert.match((e as Error).message, /on purpose/);
    await allOn(f);
    assert.deepEqual(await validate(f.pool), { roundsChecked: 1, damaged: null }, 'the open transaction was rolled back');
    const guarded = await refusal(f.pool.query(`UPDATE physical_draws SET drawn_by = 'op-9' WHERE round_id = $1`, [id]));
    assert.ok(dbCode(guarded) !== undefined && dbCode(guarded) !== null, 'the draw guard refuses again');
    const audit = await refusal(f.pool.query(`DELETE FROM physical_audit WHERE round_id = $1`, [id]));
    assert.ok(dbCode(audit) !== undefined, 'the audit guard refuses again');
    const outside = await refusal(withTriggersDisabled({ schema: 'public', pool: f.pool }, DRAW_NO_CHANGE, async () => undefined));
    assert.ok(outside instanceof DamageRefusedError, 'never outside a disposable schema');
    await f.pool.end();
  });

  // W1c (owner decision, option B): this test alone has 120 s. Building its 200 real histories (W1c: real sales and real winning
  // draws) takes about a minute on its own; the validation it measures takes well under a second. Every other test keeps 60 s.
  test('about 200 rounds with full histories: validation time measured', { skip: PG_SKIP, timeout: 120_000 }, async () => {
    const f = await fresh({ poolMax: 2 });
    const t0 = performance.now();
    await buildHistory(f.pool, 199);
    const built = performance.now() - t0;
    const counts = (await f.pool.query(`SELECT (SELECT count(*) FROM physical_rounds)::int AS r, (SELECT count(*) FROM physical_draws)::int AS d,
      (SELECT count(*) FROM physical_round_transitions)::int AS t, (SELECT count(*) FROM physical_audit)::int AS a`)).rows[0]!;
    const times: number[] = [];
    for (let i = 0; i < 3; i += 1) {
      const s = performance.now();
      const res = await validate(f.pool);
      times.push(performance.now() - s);
      assert.deepEqual(res, { roundsChecked: 200, damaged: null });
    }
    console.log(`ROUND_HISTORY_TIMING rounds=${counts['r']} draws=${counts['d']} transitions=${counts['t']} audit=${counts['a']} build_ms=${built.toFixed(0)} validate_ms=${times.map((t) => t.toFixed(1)).join(',')}`);
    assert.ok(Math.min(...times) < 10_000, 'well within a boot budget');
    await f.pool.end();
  });
});
