// Stage 4D: RoundService and PostgresRoundRepository against a real PostgreSQL test database.
// P5-B1: every schema gets an active deck first (test/helpers/gameFixture.ts: F = 2 audit records before the test's own), and a new
// round carries it in deck_id.
// Every command goes through UnitOfWork, so each commit also passes the 0002 commit-time checks (history and audit agree with the round).
// Sales arrive in Stage 4E: these tests pass a fixed ActiveSalesCounter.
import { ENTITLED } from './helpers/entitlement.ts';
import { describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { inspect } from 'node:util';
import { AuditLog } from '../src/lib/audit.ts';
import { PostgresAuditStore } from '../src/db/postgresAuditStore.ts';
import { TxDatabaseError, UnitOfWork } from '../src/db/unitOfWork.ts';
import type { SqlClient, SqlPool, SqlResult } from '../src/db/pgTypes.ts';
import { PostgresRoundRepository, RoundWriteError } from '../src/db/roundRepository.ts';
import { formatLogLine } from '../src/lib/log.ts';
import { ROUND_COMMANDS } from '../src/domain/roundStateMachine.ts';
import { commitBallOrder, isCompleteBallOrder, verifyReveal } from '../src/domain/draw.ts';
import {
  ROUND_AUDIT_ACTION,
  RoundAlreadyLiveError,
  RoundCommissionError,
  RoundNoActiveDeckError,
  RoundInputError,
  RoundPermissionError,
  RoundService,
  RoundTransitionError,
  type ActiveSalesCounter,
  type ApprovedCommissionSource,
} from '../src/services/roundService.ts';
import { TestDb, pgConfigured, pgTest, type FreshSchema } from './helpers/pgTestDb.ts';
import { FIXTURE_AUDIT_RECORDS as F, useGameFixture } from './helpers/gameFixture.ts';
import { PATTERN_FIXTURE_AUDIT_RECORDS as P, selectPatterns, selectingBeforeStart } from './helpers/patternFixture.ts';
import { drawUntilWin, sellForWin } from './helpers/winPending.ts';
import { confirmWinForTest } from './helpers/winDecision.ts'; // W2: from 0016 only the main admin's confirmation reaches won
import { payPayoutsForTest } from './helpers/payPayouts.ts'; // P5-H: from 0019 a won round settles only with every payout paid

const SECRET = randomBytes(36).toString('base64url');
let db: TestDb;

const fresh = async (max = 4): Promise<FreshSchema> => {
  const f = await db.fresh({ poolMax: max });
  await useGameFixture(f, { auditSecret: SECRET });
  return f;
};
// The approved commission the stand-in setting returns. Deliberately not 2000, so nothing can pass by matching an old default.
// The PostgreSQL setting itself comes in the settings stage; until then a test source stands in for it.
const OP = 1500;
const ADMIN = 'main_admin' as const;
const sold = (n: number): ActiveSalesCounter => ({ countActiveSales: async () => n });
const approved = (v: unknown): ApprovedCommissionSource => ({ approvedOperatorBp: async () => v as number | null });
const uow = (pool: SqlPool) => new UnitOfWork({ pool, auditSecret: SECRET });
// P5-C: a round starts only with a pattern selection: the round services below save the fixture selection first
// (selectingBeforeStart, test/helpers/patternFixture.ts: one round.patterns.set record per started round).
const service = (pool: SqlPool, sales: ActiveSalesCounter = sold(3), commission: ApprovedCommissionSource = approved(OP)) =>
  selectingBeforeStart(new RoundService({ entitlement: ENTITLED, uow: uow(pool), db: pool, sales, commission }), pool, SECRET);
const count = async (p: SqlPool, table: string) => Number((await p.query(`SELECT count(*)::int AS n FROM ${table}`)).rows[0]?.['n']);
const verifyChain = (p: SqlPool) => new AuditLog(new PostgresAuditStore(p), SECRET).verify();
const ids = (roundId: string, actorId = 'op-1') => ({ roundId, actorId });

// Test-only read of the hidden columns. The service and repository never select them.
async function secretOf(p: SqlPool, id: string) {
  const r = (await p.query(`SELECT ball_order, order_salt, order_commitment FROM physical_rounds WHERE id = $1`, [id])).rows[0];
  return { order: (r?.['ball_order'] as number[] | null) ?? null, salt: (r?.['order_salt'] as string | null) ?? null, commitment: (r?.['order_commitment'] as string | null) ?? null };
}

// Every transition has an audit record written by the SAME transaction, for the same round and actor, with the action of its command.
// Returns the transitions that break this. Must always be empty.
const unaudited = async (p: SqlPool) =>
  (await p.query(
    `SELECT t.id, t.command FROM physical_round_transitions t
      WHERE NOT EXISTS (SELECT 1 FROM physical_audit a
                         WHERE a.xmin = t.tx_id::xid AND a.round_id = t.round_id
                           AND a.actor_id = t.actor_id AND a.action = ANY (physical_round_audit_actions(t.command)))
      ORDER BY t.id`,
  )).rows;

// A pool whose checked-out connections pass each statement and its values through `change` first: it returns the values to send.
function rewritten(inner: SqlPool, change: (text: string, values: unknown[]) => unknown[]): SqlPool {
  return {
    query: (t, v) => inner.query(t, v),
    async connect(): Promise<SqlClient> {
      const c = await inner.connect();
      return {
        query: (text: string, values?: unknown[]): Promise<SqlResult> => c.query(text, values === undefined ? values : change(text.trim(), values)),
        release: (d) => c.release(d),
      };
    },
    end: () => inner.end(),
  };
}

// A pool whose checked-out connections pass each statement through `change` first: it may throw.
function intercepted(inner: SqlPool, change: (text: string) => void): SqlPool {
  return {
    query: (t, v) => inner.query(t, v),
    async connect(): Promise<SqlClient> {
      const c = await inner.connect();
      return {
        query: async (text: string, values?: unknown[]): Promise<SqlResult> => {
          change(text.trim());
          return c.query(text, values);
        },
        release: (d) => c.release(d),
      };
    },
    end: () => inner.end(),
  };
}

async function failure(p: Promise<unknown>): Promise<unknown> {
  try {
    await p;
  } catch (err) {
    return err;
  }
  return null;
}

async function outcome(p: Promise<unknown>): Promise<string> {
  try {
    await p;
  } catch (err) {
    if (err instanceof RoundAlreadyLiveError) return 'already_live';
    if (err instanceof RoundTransitionError) return `refused:${err.reason}`;
    if (err instanceof RoundPermissionError) return `denied:${err.reason}:${err.state}`;
    return String((err as { code?: string }).code ?? (err as Error).name) + '|' + String((err as Error).message);
  }
  return 'OK';
}

describe('RoundService against a real PostgreSQL test database', () => {
  before(async () => {
    if (pgConfigured) db = await TestDb.open();
  });
  after(async () => {
    await db?.close();
  });

  // ------------------------------------------------------------------ creation

  pgTest('create: a selling round with the fixed snapshot, its create transition and ONE audit record in the same transaction', async () => {
    const f = await fresh();
    const r = await service(f.pool).create({ actorId: 'op-1', drawMode: 'auto' });
    assert.deepEqual(
      [r.state, r.version, r.drawMode, r.priceSantim, r.playerLimit, r.winnersBp, r.operatorBp, r.createdBy, r.orderCommitment, r.startedAt, r.endedAt],
      ['selling', 1, 'auto', 1000, 20, 8500, 1500, 'op-1', null, null, null],
    );
    assert.ok(Number.isSafeInteger(r.roundNumber) && r.roundNumber >= 1);
    assert.match(r.id, /^[0-9a-f-]{36}$/);
    const row = (await f.pool.query(`SELECT player_limit, price_santim, xmin::text AS x FROM physical_rounds`)).rows[0];
    assert.deepEqual([row?.['player_limit'], row?.['price_santim']], [20, 1000], 'the stored snapshot');
    const t = (await f.pool.query(`SELECT from_state, to_state, command, actor_id FROM physical_round_transitions`)).rows;
    assert.deepEqual(t, [{ from_state: null, to_state: 'selling', command: 'create', actor_id: 'op-1' }]);
    const a = (await f.pool.query(`SELECT action, actor_id, round_id, payload, xmin::text AS x FROM physical_audit WHERE seq > $1`, [F])).rows;
    assert.equal(a.length, 1);
    assert.deepEqual([a[0]?.['action'], a[0]?.['actor_id'], a[0]?.['round_id'], a[0]?.['x']], ['round.created', 'op-1', r.id, row?.['x']]);
    assert.deepEqual(JSON.parse(String(a[0]?.['payload'])), { drawMode: 'auto', priceSantim: 1000, winnersBp: 8500, operatorBp: 1500, playerLimit: 20 });
    assert.equal((await verifyChain(f.pool)).ok, true);
  });

  pgTest('P5-B1: a new round carries the active deck in deck_id; RoundView.deckId reads it back', async () => {
    const f = await fresh();
    const r = await service(f.pool).create({ actorId: 'op-1', drawMode: 'auto' });
    assert.equal(r.deckId, 1);
    assert.equal(Number((await f.pool.query(`SELECT deck_id FROM physical_rounds WHERE id = $1`, [r.id])).rows[0]?.['deck_id']), 1);
    assert.equal((await service(f.pool).get(r.id))?.deckId, 1);
  });

  pgTest('P5-B1: with no active deck a round is refused with no_active_deck and nothing is written', async () => {
    const f = await db.fresh({ poolMax: 2 }); // migrated, no deck
    await assert.rejects(service(f.pool).create({ actorId: 'op-1', drawMode: 'auto' }), (e: unknown) => e instanceof RoundNoActiveDeckError && e.code === 'no_active_deck');
    assert.equal(await count(f.pool, 'physical_rounds'), 0);
    assert.equal(await count(f.pool, 'physical_audit'), 0, 'no deck in this schema: no record at all');
  });

  pgTest('commission: no approved value, or an invalid one, refuses the creation and writes nothing', async () => {
    const f = await fresh();
    const refusals: Array<[unknown, string]> = [[null, 'missing'], [undefined, 'missing'], [-1, 'out_of_range'], [5001, 'out_of_range'], [1.5, 'invalid'], ['2000', 'invalid'], [NaN, 'invalid']];
    for (const [v, reason] of refusals) {
      await assert.rejects(service(f.pool, sold(3), approved(v)).create({ actorId: 'op-1', drawMode: 'auto' }),
        (e: unknown) => e instanceof RoundCommissionError && e.code === 'commission_not_approved' && e.reason === reason, String(v));
    }
    assert.equal(await count(f.pool, 'physical_rounds'), 0);
    assert.equal(await count(f.pool, 'physical_round_transitions'), 0);
    assert.equal(await count(f.pool, 'physical_audit'), F);
  });

  pgTest('commission: a commission in the request is ignored; zero and the 50 % maximum store both shares on the round and in the audit record', async () => {
    const f = await fresh();
    for (const [operatorBp, winnersBp] of [[0, 10000], [5000, 5000]] as const) {
      const svc = service(f.pool, sold(3), approved(operatorBp));
      const r = await svc.create({ actorId: 'op-1', drawMode: 'auto', operatorBp: 2500, winnersBp: 7500 } as never);
      const row = (await f.pool.query(`SELECT operator_bp, winners_bp FROM physical_rounds WHERE id = $1`, [r.id])).rows[0];
      assert.deepEqual([row?.['operator_bp'], row?.['winners_bp']], [operatorBp, winnersBp], 'both shares stored on the round');
      const audit = (await f.pool.query(`SELECT payload FROM physical_audit WHERE round_id = $1 AND action = 'round.created'`, [r.id])).rows[0];
      const p = JSON.parse(String(audit?.['payload'])) as Record<string, unknown>;
      assert.deepEqual([p['operatorBp'], p['winnersBp']], [operatorBp, winnersBp], 'both shares in the audit record');
      await svc.cancel({ role: ADMIN, ...ids(r.id), reason: 'next value' });
    }
    assert.equal((await verifyChain(f.pool)).ok, true);
  });

  pgTest('create: every draw mode, and each approved operator share, are stored', async () => {
    const f = await fresh();
    for (const [drawMode, operatorBp] of [['auto', 0], ['manual-server', 5000], ['manual-keyed', 1500]] as const) {
      const svc = service(f.pool, sold(3), approved(operatorBp));
      const r = await svc.create({ actorId: 'op-1', drawMode });
      assert.deepEqual([r.drawMode, r.operatorBp, r.winnersBp, r.playerLimit], [drawMode, operatorBp, 10000 - operatorBp, 20]);
      await svc.cancel({ role: ADMIN, ...ids(r.id), reason: 'next mode' });
    }
    await assert.rejects(service(f.pool, sold(3), approved(5001)).create({ actorId: 'op-1', drawMode: 'auto' }), RoundCommissionError);
    assert.equal(await count(f.pool, 'physical_rounds'), 3);
  });

  // ------------------------------------------------------------------ one live round

  pgTest('one live round: a second create is refused while a round is selling, drawing, paused or won; final rounds free the slot', async () => {
    const f = await fresh();
    const svc = service(f.pool);
    const r = await svc.create({ actorId: 'op-1', drawMode: 'auto' });
    await sellForWin(f, { auditSecret: SECRET, roundId: r.id }); // W1c: a win needs a sold card
    const refused = async () => assert.rejects(svc.create({ actorId: 'op-2', drawMode: 'auto' }), (e: unknown) => e instanceof RoundAlreadyLiveError && e.liveRoundId === r.id);
    await refused(); // selling
    await svc.start(ids(r.id));
    await refused(); // drawing
    await svc.pause(ids(r.id));
    await refused(); // paused
    await svc.resume(ids(r.id));
    await drawUntilWin(f, { auditSecret: SECRET, roundId: r.id }); // W1c: the draw that completes the sold card
    await refused(); // win_pending
    await confirmWinForTest(f, { auditSecret: SECRET, roundId: r.id }); // W2: the main admin's confirmation (0016)
    await refused(); // won
    await payPayoutsForTest(f, { auditSecret: SECRET, roundId: r.id }); // P5-H: 0019 settles only with every payout paid
    await svc.settle(ids(r.id, 'system'));
    const next = await svc.create({ actorId: 'op-2', drawMode: 'auto' }); // settled frees it
    await svc.cancel({ role: ADMIN, ...ids(next.id), reason: 'test' });
    await svc.create({ actorId: 'op-2', drawMode: 'auto' }); // cancelled frees it
    assert.equal(await count(f.pool, 'physical_rounds'), 3);
    assert.equal((await svc.live())?.createdBy, 'op-2');
    assert.deepEqual(await unaudited(f.pool), []);
  });

  pgTest('concurrency: 10 creates on 3 pools at once give exactly one round; the rest are refused cleanly (no 23505)', async () => {
    const f = await fresh(4);
    const svcs = [service(f.pool), service(f.makePool(4)), service(f.makePool(4))];
    const results = await Promise.all(Array.from({ length: 10 }, (_, i) => outcome(svcs[i % 3]!.create({ actorId: `op-${i % 3}`, drawMode: 'auto' }))));
    assert.equal(results.filter((r) => r === 'OK').length, 1, results.join(' / '));
    assert.equal(results.filter((r) => r === 'already_live').length, 9, results.join(' / '));
    assert.equal(await count(f.pool, 'physical_rounds'), 1);
    assert.equal(await count(f.pool, 'physical_round_transitions'), 1);
    assert.equal(await count(f.pool, 'physical_audit'), F + 1);
    assert.equal((await verifyChain(f.pool)).ok, true);
  });

  // ------------------------------------------------------------------ transitions

  pgTest('lifecycle: create, start, pause, resume, pause, resume, detection, declareWin, settle; history, versions and audit agree', async () => {
    const f = await fresh();
    const svc = service(f.pool);
    const r = await svc.create({ actorId: 'op-1', drawMode: 'manual-server' });
    await sellForWin(f, { auditSecret: SECRET, roundId: r.id }); // W1c: a win needs a sold card
    await svc.start(ids(r.id));
    await svc.pause(ids(r.id, 'op-2'));
    await svc.resume(ids(r.id));
    await svc.pause(ids(r.id));
    await svc.resume(ids(r.id, 'op-2'));
    const det = await drawUntilWin(f, { auditSecret: SECRET, roundId: r.id, actorId: 'op-2' }); // W1c: the detecting draw, by its operator
    const won = await confirmWinForTest(f, { auditSecret: SECRET, roundId: r.id }); // W2: the main admin's confirmation (0016)
    await payPayoutsForTest(f, { auditSecret: SECRET, roundId: r.id }); // P5-H: 0019 settles only with every payout paid
    const done = await svc.settle(ids(r.id, 'system'));
    assert.deepEqual([won.state, done.state, done.version, done.endedAt], ['won', 'settled', 9, won.endedAt]);
    const h = await svc.history(r.id);
    assert.deepEqual(h.map((t) => [t.fromState, t.toState, t.command, t.actorId]), [
      [null, 'selling', 'create', 'op-1'], ['selling', 'drawing', 'start', 'op-1'], ['drawing', 'paused', 'pause', 'op-2'],
      ['paused', 'drawing', 'resume', 'op-1'], ['drawing', 'paused', 'pause', 'op-1'], ['paused', 'drawing', 'resume', 'op-2'],
      ['drawing', 'win_pending', 'detect_win', 'op-2'], ['win_pending', 'won', 'declare_win', 'admin-1'], ['won', 'settled', 'settle', 'system'],
    ]);
    // W1c: the round's own records (the cartela registration has no round); every draw up to the detecting one, then win.detected.
    const actions = (await f.pool.query(`SELECT action FROM physical_audit WHERE seq > $1 AND round_id = $2 ORDER BY seq`, [F, r.id])).rows.map((x) => x['action']);
    assert.deepEqual(actions, ['round.created', 'sale.created', 'round.patterns.set', 'round.started', 'round.paused', 'round.resumed', 'round.paused', 'round.resumed',
      ...Array(det.drawCount).fill('draw.number'), 'win.detected', 'win.determined', 'payout.created', 'payout.paid', 'settlement.computed', 'round.closed']); // W2: one payout per win; P5-H: paid before the close
    assert.deepEqual(det.win?.cartelas, [1]);
    assert.deepEqual(await unaudited(f.pool), []);
    assert.equal((await verifyChain(f.pool)).ok, true);
  });

  pgTest('invalid transitions are refused by the domain before any write: version and history unchanged', async () => {
    const f = await fresh();
    const svc = service(f.pool);
    const r = await svc.create({ actorId: 'op-1', drawMode: 'auto' });
    const results = [
      await outcome(svc.pause(ids(r.id))), await outcome(svc.resume(ids(r.id))), await outcome(svc.declareWin(ids(r.id))), await outcome(svc.settle(ids(r.id))),
    ];
    assert.deepEqual(results, Array(4).fill('refused:invalid_transition'));
    await svc.cancel({ role: ADMIN, ...ids(r.id), reason: 'x' });
    assert.deepEqual(await outcome(svc.start(ids(r.id))), 'refused:final_state');
    assert.equal((await svc.get(r.id))?.version, 2);
    assert.equal(await count(f.pool, 'physical_round_transitions'), 2);
    assert.equal(await count(f.pool, 'physical_audit'), F + 2);
  });

  pgTest('start without a sale is refused (no_sales): no order is generated, nothing changes', async () => {
    const f = await fresh();
    const r = await service(f.pool).create({ actorId: 'op-1', drawMode: 'auto' });
    assert.equal(await outcome(service(f.pool, sold(0)).start(ids(r.id))), 'refused:no_sales');
    assert.deepEqual(await secretOf(f.pool, r.id), { order: null, salt: null, commitment: null });
    assert.equal((await service(f.pool).get(r.id))?.state, 'selling');
  });

  pgTest('concurrency: 8 pauses of one drawing round on 3 pools: exactly one applies, the rest are refused', async () => {
    const f = await fresh(4);
    const r = await service(f.pool).create({ actorId: 'op-1', drawMode: 'auto' });
    await service(f.pool).start(ids(r.id));
    const svcs = [service(f.pool), service(f.makePool(4)), service(f.makePool(4))];
    const results = await Promise.all(Array.from({ length: 8 }, (_, i) => outcome(svcs[i % 3]!.pause(ids(r.id, `op-${i}`)))));
    assert.equal(results.filter((x) => x === 'OK').length, 1, results.join(' / '));
    assert.equal(results.filter((x) => x === 'refused:invalid_transition').length, 7, results.join(' / '));
    const v = await service(f.pool).get(r.id);
    assert.deepEqual([v?.state, v?.version], ['paused', 3]);
    assert.deepEqual(await unaudited(f.pool), []);
    assert.equal((await verifyChain(f.pool)).ok, true);
  });

  // ------------------------------------------------------------------ cancellation

  pgTest('cancel from selling, drawing and paused: trimmed reason stored on the round and its transition, ended_at set', async () => {
    const f = await fresh();
    const svc = service(f.pool);
    for (const before of ['selling', 'drawing', 'paused'] as const) {
      const r = await svc.create({ actorId: 'op-1', drawMode: 'auto' });
      if (before !== 'selling') await svc.start(ids(r.id));
      if (before === 'paused') await svc.pause(ids(r.id));
      const c = await svc.cancel({ role: ADMIN, ...ids(r.id, 'admin-1'), reason: `  stopped while ${before}  ` });
      assert.deepEqual([c.state, c.cancelReason, c.endedAt !== null], ['cancelled', `stopped while ${before}`, true]);
      assert.equal((await svc.history(r.id)).at(-1)?.reason, `stopped while ${before}`);
    }
    assert.deepEqual(await unaudited(f.pool), []);
  });

  pgTest('cancel permission is decided on the locked row: an operator cancel that saw selling is refused once a concurrent start commits', async () => {
    const f = await fresh(2);
    const r = await service(f.pool).create({ actorId: 'op-1', drawMode: 'auto' });
    // The start holds the row lock (FOR UPDATE) while its sales count waits on this gate.
    let open!: () => void;
    const gate = new Promise<void>((res) => { open = res; });
    let locked!: () => void;
    const holding = new Promise<void>((res) => { locked = res; });
    let startPid = 0;
    const waitingSales: ActiveSalesCounter = {
      async countActiveSales(q) {
        startPid = Number((await q.query('SELECT pg_backend_pid() AS pid')).rows[0]?.['pid']);
        locked();
        await gate;
        return 3;
      },
    };
    const starting = service(f.pool, waitingSales).start(ids(r.id));
    await holding;
    // What the route saw when it checked the permission: selling, where an operator may cancel. The start has not committed.
    assert.equal((await service(f.pool).get(r.id))?.state, 'selling');
    const other = f.makePool(1);
    const cancelling = outcome(service(other).cancel({ role: 'operator', ...ids(r.id, 'op-cancel'), reason: 'saw selling' }));
    // Wait until the cancel is blocked behind the start's row lock, then let the start commit.
    for (let i = 0; ; i++) {
      const n = Number((await f.pool.query(`SELECT count(*)::int AS n FROM pg_stat_activity WHERE $1::int = ANY (pg_blocking_pids(pid))`, [startPid])).rows[0]?.['n']);
      if (n > 0) break;
      assert.ok(i < 500, 'the cancel never blocked on the round lock');
      await new Promise((res) => setTimeout(res, 10));
    }
    open();
    assert.equal((await starting).state, 'drawing');
    assert.equal(await cancelling, 'denied:main_admin_required:drawing');
    await other.end(); // free its connection now rather than at the end of the file (the suite runs files in parallel)
    const v = await service(f.pool).get(r.id);
    assert.deepEqual([v?.state, v?.version], ['drawing', 2]);
    assert.equal((await service(f.pool).history(r.id)).some((t) => t.command === 'cancel'), false, 'no cancel transition');
    assert.equal((await service(f.pool).cancel({ role: ADMIN, ...ids(r.id, 'admin-1'), reason: 'admin may' })).state, 'cancelled', 'a main admin may cancel while drawing');
    assert.deepEqual(await unaudited(f.pool), []);
    assert.equal((await verifyChain(f.pool)).ok, true);
    await f.pool.end(); // free the connections now; the suite runs files in parallel against one server
  });

  pgTest('cancel permission race: start against an operator cancel on 2 pools, 15 rounds; an operator never cancels a started round', async () => {
    const f = await fresh(2);
    const a = service(f.pool);
    const otherPool = f.makePool(2);
    const b = service(otherPool);
    const seen = new Set<string>();
    for (let i = 0; i < 15; i++) {
      const r = await a.create({ actorId: 'op-1', drawMode: 'auto' });
      const [s, c] = await Promise.all([outcome(a.start(ids(r.id))), outcome(b.cancel({ role: 'operator', ...ids(r.id, 'op-cancel'), reason: 'race' }))]);
      seen.add(`start ${s}, cancel ${c}`);
      assert.ok((s === 'OK' && c === 'denied:main_admin_required:drawing') || (c === 'OK' && s === 'refused:final_state'), `start ${s}, cancel ${c}`);
      if (s === 'OK') await a.cancel({ role: ADMIN, ...ids(r.id, 'admin-1'), reason: 'cleanup' });
    }
    await otherPool.end(); // free its connections now rather than at the end of the file
    const bad = (await f.pool.query(`SELECT id FROM physical_round_transitions WHERE command = 'cancel' AND actor_id = 'op-cancel' AND from_state <> 'selling'`)).rows;
    assert.deepEqual(bad, [], [...seen].join(' / '));
    assert.deepEqual(await unaudited(f.pool), []);
    assert.equal((await verifyChain(f.pool)).ok, true);
    await f.pool.end();
  });

  pgTest('cancel reasons: empty, blank and 501 characters refused before the database; 500 characters stored', async () => {
    const f = await fresh();
    let connects = 0;
    const counting: SqlPool = { query: (t, v) => f.pool.query(t, v), connect: () => { connects++; return f.pool.connect(); }, end: () => f.pool.end() };
    const svc = service(counting);
    const r = await svc.create({ actorId: 'op-1', drawMode: 'auto' });
    const before = connects;
    for (const reason of ['', '   ', 'x'.repeat(501), 'é'.repeat(501)]) {
      await assert.rejects(svc.cancel({ role: ADMIN, ...ids(r.id), reason }), RoundInputError, reason.slice(0, 10));
    }
    assert.equal(connects, before, 'a refused reason takes no connection');
    const c = await svc.cancel({ role: ADMIN, ...ids(r.id), reason: 'é'.repeat(500) });
    assert.equal(c.cancelReason, 'é'.repeat(500));
    assert.equal((await f.pool.query(`SELECT char_length(cancel_reason)::int AS n FROM physical_rounds`)).rows[0]?.['n'], 500);
  });

  // ------------------------------------------------------------------ ball order, salt, commitment, hidden data

  pgTest('start: the stored order holds 1 to 75 once each, the salt is 64 hex, the commitment matches in JS and in SQL', async () => {
    const f = await fresh();
    const svc = service(f.pool);
    const seen: { orders: string[]; salts: string[] } = { orders: [], salts: [] };
    for (let i = 0; i < 5; i++) {
      const r = await svc.create({ actorId: 'op-1', drawMode: i % 2 === 0 ? 'auto' : 'manual-server' });
      const started = await svc.start(ids(r.id));
      const s = await secretOf(f.pool, r.id);
      assert.ok(s.order && isCompleteBallOrder(s.order), 'complete order');
      assert.equal(new Set(s.order).size, 75);
      assert.ok(s.order.every((b) => b >= 1 && b <= 75));
      assert.match(String(s.salt), /^[0-9a-f]{64}$/);
      assert.equal(s.commitment, commitBallOrder(s.order, String(s.salt)));
      assert.ok(verifyReveal(String(s.commitment), s.order, String(s.salt)));
      const sql = (await f.pool.query(`SELECT physical_commit_ball_order(ball_order, order_salt) AS c FROM physical_rounds WHERE id = $1`, [r.id])).rows[0]?.['c'];
      assert.equal(sql, s.commitment);
      assert.equal(started.orderCommitment, s.commitment, 'the commitment is public');
      seen.orders.push(s.order.join(','));
      seen.salts.push(String(s.salt));
      await svc.cancel({ role: ADMIN, ...ids(r.id), reason: 'next' });
    }
    assert.equal(new Set(seen.orders).size, 5, 'five rounds, five different orders');
    assert.equal(new Set(seen.salts).size, 5, 'five rounds, five different salts');
  });

  pgTest('start: a manual-keyed round stores no order, salt or commitment', async () => {
    const f = await fresh();
    const svc = service(f.pool);
    const r = await svc.create({ actorId: 'op-1', drawMode: 'manual-keyed' });
    const s = await svc.start(ids(r.id));
    assert.equal(s.orderCommitment, null);
    assert.deepEqual(await secretOf(f.pool, r.id), { order: null, salt: null, commitment: null });
  });

  pgTest('hidden data: no ordinary read and no audit record ever contains the order or the salt', async () => {
    const f = await fresh();
    const svc = service(f.pool);
    const r = await svc.create({ actorId: 'op-1', drawMode: 'auto' });
    const started = await svc.start(ids(r.id));
    const s = await secretOf(f.pool, r.id);
    const reads = [started, await svc.get(r.id), await svc.live(), await svc.list(), await svc.history(r.id), await new PostgresRoundRepository(f.pool).lockById(r.id)];
    const text = JSON.stringify(reads);
    assert.ok(!text.includes(String(s.salt)), 'salt leaked through a read');
    assert.ok(!text.includes(String(s.order?.join(','))), 'order leaked through a read');
    for (const v of [started, reads[1], reads[2]]) assert.deepEqual(Object.keys(v ?? {}).filter((k) => /ballOrder|salt/i.test(k)), []);
    const payloads = (await f.pool.query(`SELECT payload FROM physical_audit`)).rows.map((x) => String(x['payload'])).join('\n');
    assert.ok(!payloads.includes(String(s.salt)), 'salt in the audit trail');
    assert.ok(!payloads.includes(String(s.order?.join(','))), 'order in the audit trail');
    assert.ok(payloads.includes(String(s.commitment)), 'the commitment is audited');
  });

  // ------------------------------------------------------------------ refused writes never leak the hidden order or salt

  pgTest('a database-refused round update never exposes the order or the salt: error, inspect, JSON, stack and log line', async () => {
    const f = await fresh();
    const r = await service(f.pool).create({ actorId: 'op-1', drawMode: 'auto' });
    let secret: { order: number[]; salt: string } | null = null;
    // Break the commitment the service computed, so physical_rounds_order_ck refuses the UPDATE. PostgreSQL's DETAIL lists the row.
    const breaking = rewritten(f.pool, (text, values) => {
      if (!/^UPDATE physical_rounds/.test(text) || values[7] == null) return values;
      secret = { order: values[6] as number[], salt: String(values[7]) };
      const v = [...values];
      v[8] = '0'.repeat(64);
      return v;
    });
    const err = await failure(service(breaking).start(ids(r.id)));
    assert.ok(secret, 'the update carried an order and a salt');
    const { order, salt } = secret as { order: number[]; salt: string };
    const orderText = order.join(',');
    const leaksNothing = (e: unknown) => {
      for (const shown of [JSON.stringify(e), inspect(e, { depth: 10, showHidden: true }), String(e), (e as Error).stack ?? '', formatLogLine('error', 'round write failed', { error: e })]) {
        assert.ok(!shown.includes(salt), `salt in ${shown}`);
        assert.ok(!shown.includes(orderText), `order in ${shown}`);
      }
    };
    assert.ok(err instanceof RoundWriteError, String(err));
    assert.deepEqual([err.code, err.constraint, err.table], ['23514', 'physical_rounds_order_ck', 'physical_rounds']);
    assert.equal('detail' in err, false);
    leaksNothing(err);
    const v = await service(f.pool).get(r.id);
    assert.deepEqual([v?.state, v?.version, v?.orderCommitment], ['selling', 1, null], 'rolled back');
    assert.equal(await count(f.pool, 'physical_audit'), F + 1 + P, 'round.created and the selection saved before the start');

    // Control: the same UPDATE sent raw does carry the salt in DETAIL, so the cleaning above is what keeps it out.
    const c = await f.pool.connect();
    let raw: { detail?: string } | null = null;
    try {
      await c.query('BEGIN');
      await c.query(
        `UPDATE physical_rounds SET state = 'drawing', version = 2, started_at = now(), ball_order = $2, order_salt = $3, order_commitment = $4 WHERE id = $1`,
        [r.id, order, salt, '0'.repeat(64)],
      ).catch((e: unknown) => { raw = e as { detail?: string }; });
    } finally {
      await c.query('ROLLBACK');
      c.release();
    }
    assert.ok((raw as { detail?: string } | null)?.detail?.includes(salt), 'the uncleaned PostgreSQL error carries the salt in DETAIL');

    // The repository used directly inside a UnitOfWork transaction gives the same cleaned error.
    const repoErr = await failure(uow(f.pool).run(async (tx) => {
      const repo = new PostgresRoundRepository(tx);
      await repo.lockById(r.id);
      await repo.applyChange({ id: r.id, fromState: 'selling', fromVersion: 1, toState: 'drawing', setStarted: true, setEnded: false, ballOrder: { order, salt, commitment: '0'.repeat(64) }, cancelReason: null });
    }));
    assert.ok(repoErr instanceof RoundWriteError, String(repoErr));
    assert.equal(repoErr.constraint, 'physical_rounds_order_ck');
    leaksNothing(repoErr);
    await f.pool.end();
  });

  pgTest('UnitOfWork: a refused round update, raw or caught by the callback, escapes only as a sanitized TxDatabaseError', async () => {
    const f = await fresh(2);
    const r = await service(f.pool).create({ actorId: 'op-1', drawMode: 'auto' });
    await selectPatterns(f, { auditSecret: SECRET, roundId: r.id }); // P5-C: a start needs a pattern selection
    const salt = randomBytes(32).toString('hex');
    const order = Array.from({ length: 75 }, (_, i) => 75 - i);
    const orderText = order.join(',');
    const UPDATE = `UPDATE physical_rounds SET state = 'drawing', version = 2, started_at = now(), ball_order = $2, order_salt = $3, order_commitment = $4 WHERE id = $1`;
    const params = [r.id, order, salt, '0'.repeat(64)]; // wrong commitment: physical_rounds_order_ck refuses the row
    const leaksNothing = (e: unknown) => {
      for (const shown of [JSON.stringify(e), inspect(e, { depth: 10, showHidden: true }), String(e), (e as Error).stack ?? '', formatLogLine('error', 'command failed', { error: e })]) {
        assert.ok(!shown.includes(salt), `salt in ${shown}`);
        assert.ok(!shown.includes(orderText), `order in ${shown}`);
      }
    };
    const clean = (e: unknown) => {
      assert.ok(e instanceof TxDatabaseError, String(e));
      assert.deepEqual([e.code, e.constraint, e.table, e.severity], ['23514', 'physical_rounds_order_ck', 'physical_rounds', 'ERROR']);
      for (const k of ['detail', 'where', 'internalQuery', 'hint', 'routine']) assert.equal(k in e, false, k);
      leaksNothing(e);
    };
    const u = uow(f.pool);

    // Direct: a raw tx.query failure the callback does not catch.
    let seenDirect: unknown = null;
    clean(await failure(u.run(async (tx) => {
      await tx.query(UPDATE, params).catch((e: unknown) => { seenDirect = e; throw e; });
      await tx.audit.append({ actorId: 'op-1', action: 'round.started', roundId: r.id });
    })));
    clean(seenDirect);

    // Callback-caught: the callback swallows the failure and returns normally.
    let caught: unknown = null;
    clean(await failure(u.run(async (tx) => {
      try {
        await tx.query(UPDATE, params);
      } catch (e) {
        caught = e;
      }
      return 'ok';
    })));
    clean(caught);

    // Callback-caught through the repository: the callback sees a RoundWriteError, run() throws the sanitized database error.
    let repoCaught: unknown = null;
    clean(await failure(u.run(async (tx) => {
      const repo = new PostgresRoundRepository(tx);
      await repo.lockById(r.id);
      try {
        await repo.applyChange({ id: r.id, fromState: 'selling', fromVersion: 1, toState: 'drawing', setStarted: true, setEnded: false, ballOrder: { order, salt, commitment: '0'.repeat(64) }, cancelReason: null });
      } catch (e) {
        repoCaught = e;
      }
      return 'ok';
    })));
    assert.ok(repoCaught instanceof RoundWriteError);
    leaksNothing(repoCaught);

    // Every attempt rolled back and the pool still works.
    const v = await service(f.pool).get(r.id);
    assert.deepEqual([v?.state, v?.version, v?.orderCommitment], ['selling', 1, null]);
    assert.equal(await count(f.pool, 'physical_audit'), F + 1 + P, 'round.created and the selection');
    assert.equal((await service(f.pool).start(ids(r.id))).state, 'drawing', 'the round starts cleanly afterwards');
    assert.equal((await verifyChain(f.pool)).ok, true);
    await f.pool.end();
  });

  // ------------------------------------------------------------------ audit consistency

  pgTest('audit: every action the service writes is one migration 0002 accepts for that command', async () => {
    const f = await fresh();
    for (const command of ['create', ...ROUND_COMMANDS] as const) {
      const allowed = (await f.pool.query(`SELECT physical_round_audit_actions($1) AS a`, [command])).rows[0]?.['a'] as string[];
      assert.ok(allowed.includes(ROUND_AUDIT_ACTION[command]), `${command}: ${ROUND_AUDIT_ACTION[command]} not in ${allowed.join(',')}`);
    }
  });

  // ------------------------------------------------------------------ rollback

  for (const [label, re] of [
    ['round update', /^UPDATE physical_rounds/],
    ['transition insert', /^INSERT INTO physical_round_transitions/],
    ['audit insert', /^INSERT INTO physical_audit/],
  ] as const) {
    pgTest(`rollback: a failing ${label} during start leaves the round selling, version 1, with no order and no new history`, async () => {
      const f = await fresh();
      const r = await service(f.pool).create({ actorId: 'op-1', drawMode: 'auto' });
      // P5-C: selected first on the real pool, so the injected failure hits the start itself and not the selection.
      await selectPatterns(f, { auditSecret: SECRET, roundId: r.id });
      const failing = intercepted(f.pool, (text) => {
        if (re.test(text)) throw new Error('injected failure');
      });
      assert.match(await outcome(service(failing).start(ids(r.id))), /injected failure/);
      const v = await service(f.pool).get(r.id);
      assert.deepEqual([v?.state, v?.version, v?.startedAt, v?.orderCommitment], ['selling', 1, null, null]);
      assert.deepEqual(await secretOf(f.pool, r.id), { order: null, salt: null, commitment: null });
      assert.equal(await count(f.pool, 'physical_round_transitions'), 1);
      assert.equal(await count(f.pool, 'physical_audit'), F + 1 + P);
      assert.equal((await service(f.pool).start(ids(r.id))).state, 'drawing', 'the same round starts cleanly afterwards');
      assert.equal((await verifyChain(f.pool)).ok, true);
    });
  }

  pgTest('rollback: a failing audit insert during create leaves no round, so the live slot stays free', async () => {
    const f = await fresh();
    const failing = intercepted(f.pool, (text) => {
      if (/^INSERT INTO physical_audit/.test(text)) throw new Error('injected failure');
    });
    assert.match(await outcome(service(failing).create({ actorId: 'op-1', drawMode: 'auto' })), /injected failure/);
    assert.equal(await count(f.pool, 'physical_rounds'), 0);
    assert.equal(await count(f.pool, 'physical_round_transitions'), 0);
    await service(f.pool).create({ actorId: 'op-1', drawMode: 'auto' });
  });

  // ------------------------------------------------------------------ database constraints (the repository used wrongly on purpose)

  pgTest('constraints: the database refuses a wrong price, player limit or split, and the transaction rolls back', async () => {
    const f = await fresh();
    const base = { drawMode: 'auto' as const, priceSantim: 1000, winnersBp: 8000, operatorBp: 2000, playerLimit: 20, createdBy: 'op-1', deckId: 1 };
    for (const [label, bad] of [
      ['price', { priceSantim: 999 }], ['player limit 21', { playerLimit: 21 }], ['player limit 19', { playerLimit: 19 }],
      ['operator share', { operatorBp: 6000, winnersBp: 4000 }], ['split sum', { winnersBp: 7000 }], ['actor', { createdBy: 'bad actor' }],
    ] as const) {
      const r = await outcome(uow(f.pool).run(async (tx) => {
        const repo = new PostgresRoundRepository(tx);
        await repo.insertRound({ ...base, ...bad, id: `bad-${label.replace(/\W/g, '')}` });
        await repo.insertTransition({ roundId: `bad-${label.replace(/\W/g, '')}`, fromState: null, toState: 'selling', command: 'create', actorId: 'op-1', reason: null });
        await tx.audit.append({ actorId: 'op-1', action: 'round.created', roundId: `bad-${label.replace(/\W/g, '')}` });
      }));
      assert.match(r, /^23514\|/, label);
    }
    assert.equal(await count(f.pool, 'physical_rounds'), 0);
    assert.equal(await count(f.pool, 'physical_audit'), F);
  });

  pgTest('constraints: a round change without its transition row is refused at COMMIT and rolls back', async () => {
    const f = await fresh();
    const r = await service(f.pool).create({ actorId: 'op-1', drawMode: 'manual-keyed' });
    await selectPatterns(f, { auditSecret: SECRET, roundId: r.id }); // P5-C: a start needs a pattern selection
    const res = await outcome(uow(f.pool).run(async (tx) => {
      const repo = new PostgresRoundRepository(tx);
      const cur = await repo.lockById(r.id);
      assert.ok(cur);
      await repo.applyChange({ id: r.id, fromState: 'selling', fromVersion: 1, toState: 'drawing', setStarted: true, setEnded: false, ballOrder: null, cancelReason: null });
      await tx.audit.append({ actorId: 'op-1', action: 'round.started', roundId: r.id }); // audit but no transition
    }));
    assert.match(res, /^23514\|.*transition history/s);
    const v = await service(f.pool).get(r.id);
    assert.deepEqual([v?.state, v?.version], ['selling', 1]);
  });

  pgTest('constraints: a server drawn round cannot start without its order, and a cancel needs its reason', async () => {
    const f = await fresh();
    const r = await service(f.pool).create({ actorId: 'op-1', drawMode: 'auto' });
    await selectPatterns(f, { auditSecret: SECRET, roundId: r.id }); // P5-C: a start needs a pattern selection
    const tryChange = (change: Parameters<PostgresRoundRepository['applyChange']>[0], cmd: 'start' | 'cancel', action: string) =>
      outcome(uow(f.pool).run(async (tx) => {
        const repo = new PostgresRoundRepository(tx);
        await repo.lockById(r.id);
        await repo.applyChange(change);
        await repo.insertTransition({ roundId: r.id, fromState: 'selling', toState: change.toState, command: cmd, actorId: 'op-1', reason: change.cancelReason });
        await tx.audit.append({ actorId: 'op-1', action, roundId: r.id });
      }));
    const common = { id: r.id, fromState: 'selling' as const, fromVersion: 1, setStarted: false, setEnded: false, ballOrder: null, cancelReason: null };
    assert.match(await tryChange({ ...common, toState: 'drawing', setStarted: true }, 'start', 'round.started'), /^23514\|(?!.*winning patterns)/s, 'no order');
    assert.match(await tryChange({ ...common, toState: 'cancelled', setEnded: true }, 'cancel', 'round.cancelled'), /^23514\|/, 'no reason');
    const v = await service(f.pool).get(r.id);
    assert.deepEqual([v?.state, v?.version], ['selling', 1]);
  });
});
