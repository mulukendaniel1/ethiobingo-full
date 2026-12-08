// P5-E automatic drawing against a real PostgreSQL test database (AP1 to AP25): the real AutoDrawScheduler, AutoDrawHeartbeats,
// RoundService, DrawService (on the fenced system unit of work, fencedDrawer) and RecoveryService, with a driven clock.
//
// The driver (Driver below) is the scheduler's monotonic clock and its timers. The clock moves only when a test moves it:
// advanceTo() fires every due timer in time order and waits for the scheduler's draws and pauses (tracked promises) after each one;
// jumpTo() fires due timers without waiting, for hooks that run INSIDE a draw transaction (a hooked pool, below). No real timer is used.
// Heartbeats are recorded straight into the store with the driven clock, as the route does with performance.now().
import { ENTITLED } from './helpers/entitlement.ts';
import { describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { UnitOfWork } from '../src/db/unitOfWork.ts';
import type { SqlClient, SqlPool, SqlResult } from '../src/db/pgTypes.ts';
import { readSnapshot } from '../src/db/readSnapshot.ts';
import { validateAllRounds } from '../src/db/historyReader.ts';
import { AUTO_DRAW_ACTOR, RECOVERED_ACTION, RECOVERY_ACTOR } from '../src/domain/roundHistory.ts';
import { AutoDrawHeartbeats, HEARTBEAT_GRACE_MS } from '../src/services/autoDrawHeartbeats.ts';
import { AutoDrawScheduler, fencedDrawer, type SchedulerLogEntry, type SchedulerTimers } from '../src/services/autoDrawScheduler.ts';
import { DRAW_NUMBER_ACTION, DrawService, DrawStaleError } from '../src/services/drawService.ts';
import { RECOVERY_REASON, ROUND_AUDIT_ACTION, RoundService, type ApprovedCommissionSource } from '../src/services/roundService.ts';
import { RecoveryDamageError, RecoveryService } from '../src/services/recoveryService.ts';
import { SettingsService } from '../src/services/settingsService.ts';
import { PATTERNS_SET_ACTION } from '../src/services/patternService.ts';
import { TestDb, pgConfigured, pgTest, type FreshSchema } from './helpers/pgTestDb.ts';
import { useGameFixture } from './helpers/gameFixture.ts';
import { selectingBeforeStart } from './helpers/patternFixture.ts';
import { withTriggersDisabled } from './helpers/damage.ts';

const SECRET = randomBytes(36).toString('base64url');
const FP_A = 'a'.repeat(64);
// The rounds' draw interval: world() approves it as the setting, so these tests do not depend on the default (2000 since 0010).
const INTERVAL = 4000;
let db: TestDb;

const fresh = async (max = 6): Promise<FreshSchema> => {
  const f = await db.fresh({ poolMax: max });
  await useGameFixture(f, { auditSecret: SECRET });
  return f;
};
const uow = (pool: SqlPool) => new UnitOfWork({ pool, auditSecret: SECRET });
const approved: ApprovedCommissionSource = { approvedOperatorBp: async () => 1500 };
const roundSvc = (pool: SqlPool) => selectingBeforeStart(new RoundService({ entitlement: ENTITLED, uow: uow(pool), db: pool, sales: { countActiveSales: async () => 1 }, commission: approved }), pool, SECRET);
const n = async (p: SqlPool, sql: string, v: unknown[] = []) => Number((await p.query(sql, v)).rows[0]?.['n']);
const drawRows = (p: SqlPool, id: string) => n(p, 'SELECT count(*)::int AS n FROM physical_draws WHERE round_id = $1', [id]);
const audits = (p: SqlPool, action: string, actor?: string) =>
  actor === undefined
    ? n(p, 'SELECT count(*)::int AS n FROM physical_audit WHERE action = $1', [action])
    : n(p, 'SELECT count(*)::int AS n FROM physical_audit WHERE action = $1 AND actor_id = $2', [action, actor]);
const allAudits = (p: SqlPool) => n(p, 'SELECT count(*)::int AS n FROM physical_audit');
const stateOf = async (p: SqlPool, id: string) => (await p.query('SELECT state FROM physical_rounds WHERE id = $1', [id])).rows[0]?.['state'];
// The automatic pauses of a round: transition reason (the cause), actor, and the audit payload cause of the same transaction.
const autoPauses = async (p: SqlPool, id: string) =>
  (await p.query(
    `SELECT t.reason, a.payload::jsonb->>'cause' AS cause FROM physical_round_transitions t
       JOIN physical_audit a ON a.xmin = t.tx_id::xid AND a.round_id = t.round_id AND a.action = 'round.paused'
      WHERE t.round_id = $1 AND t.actor_id = $2 ORDER BY t.id`,
    [id, AUTO_DRAW_ACTOR],
  )).rows.map((r) => ({ reason: r['reason'] as string, cause: r['cause'] as string }));
// Audit sequence numbers of a round, in chain order: [action, actor] pairs.
const auditTrail = async (p: SqlPool, id: string) =>
  (await p.query('SELECT action, actor_id FROM physical_audit WHERE round_id = $1 ORDER BY seq', [id])).rows.map((r) => `${String(r['action'])}|${String(r['actor_id'])}`);
const validate = (p: SqlPool) => readSnapshot(p, (q) => validateAllRounds(q));
const openTransactions = (p: SqlPool) =>
  n(p, `SELECT count(*)::int AS n FROM pg_stat_activity WHERE datname = current_database() AND state LIKE 'idle in transaction%'`);
const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
async function waitForLockWaits(p: SqlPool, count: number): Promise<void> {
  for (let i = 0; i < 400; i += 1) {
    if ((await n(p, `SELECT count(*)::int AS n FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock'`)) >= count) return;
    await sleep(25);
  }
  throw new Error(`fewer than ${count} sessions are waiting for a lock`);
}

// The scheduler's clock and timers (see the header).
class Driver implements SchedulerTimers {
  mono = 0;
  readonly due = new Map<number, { at: number; fn: () => void }>();
  readonly busy = new Set<Promise<unknown>>();
  readonly pauses = new Set<Promise<unknown>>();
  #next = 1;
  set(fn: () => void, ms: number): unknown {
    const h = this.#next++;
    this.due.set(h, { at: this.mono + ms, fn });
    return h;
  }
  clear(h: unknown): void {
    this.due.delete(h as number);
  }
  track<T>(p: Promise<T>, pause = false): Promise<T> {
    this.busy.add(p);
    if (pause) this.pauses.add(p);
    const done = () => {
      this.busy.delete(p);
      this.pauses.delete(p);
    };
    p.then(done, done);
    return p;
  }
  async quiet(): Promise<void> {
    for (let i = 0; i < 1000; i += 1) {
      await new Promise((r) => setImmediate(r));
      if (this.busy.size === 0) {
        await new Promise((r) => setImmediate(r));
        if (this.busy.size === 0) return;
        continue;
      }
      await Promise.allSettled([...this.busy]);
    }
    throw new Error('the scheduler did not settle');
  }
  // Waits for the pauses only (used inside a draw, whose own promise cannot settle yet).
  async pausesSettled(): Promise<void> {
    for (let i = 0; i < 100; i += 1) {
      await new Promise((r) => setImmediate(r));
      if (this.pauses.size === 0) return;
      await Promise.allSettled([...this.pauses]);
    }
  }
  #earliest(target: number): [number, { at: number; fn: () => void }] | undefined {
    return [...this.due.entries()].filter(([, t]) => t.at <= target).sort((a, b) => a[1].at - b[1].at || a[0] - b[0])[0];
  }
  jumpTo(target: number): void {
    for (let next = this.#earliest(target); next !== undefined; next = this.#earliest(target)) {
      this.due.delete(next[0]);
      this.mono = Math.max(this.mono, next[1].at);
      next[1].fn();
    }
    this.mono = Math.max(this.mono, target);
  }
  async advanceTo(target: number): Promise<void> {
    await this.quiet();
    for (let next = this.#earliest(target); next !== undefined; next = this.#earliest(target)) {
      this.due.delete(next[0]);
      this.mono = Math.max(this.mono, next[1].at);
      next[1].fn();
      await this.quiet();
    }
    this.mono = Math.max(this.mono, target);
    await this.quiet();
  }
}

// Hooks into the drawer's connections: before a connection is taken, and before and after each statement of a draw transaction.
interface Hooks {
  connect?: (() => Promise<void>) | undefined;
  before?: ((text: string, c: SqlClient) => Promise<void>) | undefined;
  after?: ((text: string, c: SqlClient) => Promise<void>) | undefined;
}
function hooked(inner: SqlPool, hooks: Hooks): SqlPool {
  return {
    query: (t, v) => inner.query(t, v),
    async connect(): Promise<SqlClient> {
      if (hooks.connect) await hooks.connect();
      const c = await inner.connect();
      return {
        query: async (text: string, values?: unknown[]): Promise<SqlResult> => {
          if (hooks.before) await hooks.before(text.trim(), c);
          const res = await c.query(text, values);
          if (hooks.after) await hooks.after(text.trim(), c);
          return res;
        },
        release: (d) => c.release(d),
      };
    },
    end: () => inner.end(),
  };
}
const isDrawInsert = (t: string) => t.startsWith('INSERT INTO physical_draws');
const isRoundLock = (t: string) => t.includes('FROM physical_rounds WHERE id = $1 FOR UPDATE');

interface WorldOptions {
  readonly interval?: number; // the approved auto_draw_interval_ms, set before the round is created (default INTERVAL)
  readonly drawPool?: SqlPool; // the drawer's pool (default f.pool)
  readonly wall?: () => Date;
}

async function world(f: FreshSchema, opts: WorldOptions = {}) {
  // A second world() on the same schema is a restart (AP10 + AP11): the setting is already approved and stays as it was.
  const settings = new SettingsService({ uow: uow(f.pool), db: f.pool });
  if (!(await settings.get('auto_draw_interval_ms')).approved) {
    await settings.update({ actorId: 'admin-1', key: 'auto_draw_interval_ms', value: opts.interval ?? INTERVAL, expectedVersion: 0 });
  }
  const drv = new Driver();
  const hb = new AutoDrawHeartbeats();
  const gate = { open: true };
  const hooks: Hooks = {};
  const logs: SchedulerLogEntry[] = [];
  const hub = { wakes: 0, wake() { this.wakes += 1; } };
  const rs = roundSvc(f.pool);
  const ds = new DrawService({ uow: uow(f.pool), db: f.pool });
  const build = () => new AutoDrawScheduler({
    heartbeats: hb,
    drawer: (writesAllowed) => {
      const d = fencedDrawer({ pool: hooked(opts.drawPool ?? f.pool, hooks), auditSecret: SECRET, db: f.pool })(writesAllowed);
      return { drawNext: (c) => drv.track(d.drawNext(c)) };
    },
    rounds: { pauseAuto: (c) => drv.track(rs.pauseAuto(c), true) },
    writesAllowed: () => gate.open,
    hub,
    monotonic: () => drv.mono,
    timers: drv,
    log: (e) => void logs.push(e),
    ...(opts.wall ? { wall: opts.wall } : {}),
  });
  const sch = build();
  // A committed start of a new auto round, then what the route does after the commit: arm, and the start counts as a heartbeat.
  const startAuto = async () => {
    const r = await rs.create({ actorId: 'op-1', drawMode: 'auto' });
    const s = await rs.start({ roundId: r.id, actorId: 'op-1' });
    sch.arm(s.id, s.drawIntervalMs!, 0);
    assert.equal(hb.touch(s.id, FP_A, drv.mono), true);
    return s;
  };
  const beat = (id: string, fp = FP_A) => hb.record(id, fp, drv.mono);
  // Moves the clock to `to` in steps of `every` ms, with one heartbeat after each step.
  const drive = async (id: string, to: number, every = 5000) => {
    while (drv.mono < to) {
      await drv.advanceTo(Math.min(to, drv.mono + every));
      beat(id);
    }
  };
  const msgs = () => logs.map((e) => e.msg);
  return { f, drv, hb, gate, hooks, logs, msgs, hub, rs, ds, sch, build, startAuto, beat, drive };
}

describe('P5-E automatic drawing against a real PostgreSQL test database (AP)', () => {
  before(async () => {
    if (pgConfigured) db = await TestDb.open();
  });
  after(async () => {
    await db?.close();
  });

  pgTest('AP1: an armed auto round with heartbeats draws 5 balls; 5 draw.number audits by system:autodraw; the history validates', async () => {
    const w = await world(await fresh());
    const r = await w.startAuto();
    assert.equal(r.drawIntervalMs, INTERVAL);
    await w.drive(r.id, 5 * INTERVAL, 1000);
    assert.equal(await drawRows(w.f.pool, r.id), 5);
    assert.equal(await audits(w.f.pool, DRAW_NUMBER_ACTION, AUTO_DRAW_ACTOR), 5);
    assert.equal(await audits(w.f.pool, DRAW_NUMBER_ACTION), 5);
    assert.equal(await n(w.f.pool, `SELECT count(*)::int AS n FROM physical_draws WHERE round_id = $1 AND drawn_by = $2 AND source = 'server'`, [r.id, AUTO_DRAW_ACTOR]), 5);
    assert.equal(w.hub.wakes, 5);
    assert.deepEqual(w.sch.status(r.id), { state: 'running', reason: null });
    assert.deepEqual(await validate(w.f.pool), { roundsChecked: 1, damaged: null });
    w.sch.stop();
  });

  pgTest('AP2: the automatic balls follow the committed ball order, sequence 1 to n', async () => {
    const w = await world(await fresh());
    const r = await w.startAuto();
    await w.drive(r.id, 6 * INTERVAL, 1000);
    const order = (await w.f.pool.query('SELECT ball_order FROM physical_rounds WHERE id = $1', [r.id])).rows[0]?.['ball_order'] as number[];
    const drawn = (await w.f.pool.query('SELECT seq, ball FROM physical_draws WHERE round_id = $1 ORDER BY seq', [r.id])).rows;
    assert.equal(drawn.length, 6);
    drawn.forEach((d, i) => {
      assert.equal(Number(d['seq']), i + 1);
      assert.equal(Number(d['ball']), order[i], `ball ${i + 1} follows the order`); // compared, never printed
    });
    w.sch.stop();
  });

  pgTest('AP3: no heartbeat after the start: still drawing at 29 999 ms, paused auto_heartbeat_lost at exactly 30 000 ms; no draw after', async () => {
    const w = await world(await fresh());
    const r = await w.startAuto();
    await w.drv.advanceTo(HEARTBEAT_GRACE_MS - 1);
    assert.equal(await stateOf(w.f.pool, r.id), 'drawing');
    const balls = await drawRows(w.f.pool, r.id);
    assert.equal(balls, 7, 'balls at 4 000 to 28 000 ms');
    await w.drv.advanceTo(HEARTBEAT_GRACE_MS);
    assert.equal(await stateOf(w.f.pool, r.id), 'paused');
    assert.deepEqual(await autoPauses(w.f.pool, r.id), [{ reason: 'auto_heartbeat_lost', cause: 'auto_heartbeat_lost' }]);
    assert.equal(await audits(w.f.pool, 'round.paused', AUTO_DRAW_ACTOR), 1);
    await w.drv.advanceTo(10 * 60_000);
    assert.equal(await drawRows(w.f.pool, r.id), balls);
    assert.equal(w.drv.due.size, 0, 'no timer left');
    assert.deepEqual(w.sch.status(r.id), { state: 'idle', reason: null });
    assert.deepEqual(await validate(w.f.pool), { roundsChecked: 1, damaged: null });
  });

  pgTest('AP4: a wake more than 2 000 ms late pauses auto_late_tick and draws no ball', async () => {
    const w = await world(await fresh());
    const r = await w.startAuto();
    w.drv.mono = INTERVAL + 2001; // the process was suspended: the wake set for INTERVAL runs 2 001 ms late
    w.beat(r.id);
    await w.drv.advanceTo(w.drv.mono);
    assert.equal(await drawRows(w.f.pool, r.id), 0);
    assert.deepEqual(await autoPauses(w.f.pool, r.id), [{ reason: 'auto_late_tick', cause: 'auto_late_tick' }]);
    assert.ok(!w.msgs().includes('auto_draw_failed'));
    assert.deepEqual(await validate(w.f.pool), { roundsChecked: 1, damaged: null });
  });

  pgTest('AP5: a draw that takes more than 5 000 ms inside its transaction commits one ball, then pauses auto_slow_draw', async () => {
    const w = await world(await fresh());
    const r = await w.startAuto();
    w.hooks.after = async (t) => {
      if (!isDrawInsert(t)) return;
      w.hooks.after = undefined;
      w.drv.mono += 6000; // slow, but the heartbeat stays valid (age 10 000 ms)
    };
    await w.drv.advanceTo(INTERVAL);
    assert.equal(await drawRows(w.f.pool, r.id), 1, 'the ball stands');
    assert.deepEqual(await autoPauses(w.f.pool, r.id), [{ reason: 'auto_slow_draw', cause: 'auto_slow_draw' }]);
    assert.deepEqual(await auditTrail(w.f.pool, r.id).then((a) => a.slice(-2)), [`${DRAW_NUMBER_ACTION}|${AUTO_DRAW_ACTOR}`, `round.paused|${AUTO_DRAW_ACTOR}`]);
    assert.deepEqual(await validate(w.f.pool), { roundsChecked: 1, damaged: null });
  });

  pgTest('AP6: an operator pause against a wake, both orders: never a ball after the pause commit; the stale wake is refused', async () => {
    // Order A: the pause commits first (the route disarms only after its commit), then the wake: refused as not drawing, no ball.
    {
      const w = await world(await fresh());
      const r = await w.startAuto();
      await w.rs.pause({ roundId: r.id, actorId: 'op-1' });
      await w.drv.advanceTo(INTERVAL);
      assert.equal(await drawRows(w.f.pool, r.id), 0);
      assert.deepEqual(w.sch.status(r.id), { state: 'idle', reason: null });
      w.sch.disarm(r.id);
      assert.deepEqual(await autoPauses(w.f.pool, r.id), []);
      assert.ok(!w.msgs().includes('auto_draw_failed'));
      assert.deepEqual(await validate(w.f.pool), { roundsChecked: 1, damaged: null });
    }
    // Order B: the draw holds the round lock; the pause waits behind it and commits after the ball. Then the route disarms.
    {
      const w = await world(await fresh());
      const r = await w.startAuto();
      let pausing: Promise<unknown> | null = null;
      w.hooks.after = async (t) => {
        if (!isDrawInsert(t)) return;
        w.hooks.after = undefined;
        pausing = w.rs.pause({ roundId: r.id, actorId: 'op-1' });
        await waitForLockWaits(w.f.pool, 1);
      };
      await w.drv.advanceTo(INTERVAL);
      await pausing;
      w.sch.disarm(r.id);
      assert.equal(await drawRows(w.f.pool, r.id), 1);
      assert.deepEqual(await auditTrail(w.f.pool, r.id).then((a) => a.slice(-2)), [`${DRAW_NUMBER_ACTION}|${AUTO_DRAW_ACTOR}`, 'round.paused|op-1']);
      await w.drv.advanceTo(10 * 60_000); // whatever was set before the disarm is stale
      assert.equal(await drawRows(w.f.pool, r.id), 1, 'no ball after the pause commit');
      assert.deepEqual(await autoPauses(w.f.pool, r.id), []);
      assert.deepEqual(await validate(w.f.pool), { roundsChecked: 1, damaged: null });
    }
  });

  pgTest('AP7: a main-admin cancel against a wake, both orders: never a ball after the cancel commit', async () => {
    const cancel = (w: Awaited<ReturnType<typeof world>>, id: string) => w.rs.cancel({ roundId: id, actorId: 'admin-1', role: 'main_admin', reason: 'test' });
    {
      const w = await world(await fresh());
      const r = await w.startAuto();
      await cancel(w, r.id);
      await w.drv.advanceTo(INTERVAL);
      assert.equal(await drawRows(w.f.pool, r.id), 0);
      w.sch.disarm(r.id);
      assert.equal(await stateOf(w.f.pool, r.id), 'cancelled');
      assert.deepEqual(await validate(w.f.pool), { roundsChecked: 1, damaged: null });
    }
    {
      const w = await world(await fresh());
      const r = await w.startAuto();
      let cancelling: Promise<unknown> | null = null;
      w.hooks.after = async (t) => {
        if (!isDrawInsert(t)) return;
        w.hooks.after = undefined;
        cancelling = cancel(w, r.id);
        await waitForLockWaits(w.f.pool, 1);
      };
      await w.drv.advanceTo(INTERVAL);
      await cancelling;
      w.sch.disarm(r.id);
      assert.equal(await drawRows(w.f.pool, r.id), 1);
      assert.deepEqual(await auditTrail(w.f.pool, r.id).then((a) => a.slice(-2)), [`${DRAW_NUMBER_ACTION}|${AUTO_DRAW_ACTOR}`, 'round.cancelled|admin-1']);
      await w.drv.advanceTo(10 * 60_000);
      assert.equal(await drawRows(w.f.pool, r.id), 1);
      assert.deepEqual(await validate(w.f.pool), { roundsChecked: 1, damaged: null });
    }
  });

  pgTest('AP8: two draws forced at one count: one commits, the other is refused stale; the draw sequence stays unique', async () => {
    const w = await world(await fresh());
    const r = await w.startAuto();
    w.sch.stop(); // the scheduler never runs two draws: the two system drawers below stand in for two wakes
    const d1 = fencedDrawer({ pool: w.f.pool, auditSecret: SECRET, db: w.f.pool })(() => true);
    const d2 = fencedDrawer({ pool: w.f.pool, auditSecret: SECRET, db: w.f.pool })(() => true);
    const res = await Promise.allSettled([
      d1.drawNext({ roundId: r.id, actorId: AUTO_DRAW_ACTOR, expectedDrawCount: 0 }),
      d2.drawNext({ roundId: r.id, actorId: AUTO_DRAW_ACTOR, expectedDrawCount: 0 }),
    ]);
    assert.equal(res.filter((x) => x.status === 'fulfilled').length, 1);
    const lost = res.find((x) => x.status === 'rejected') as PromiseRejectedResult;
    assert.ok(lost.reason instanceof DrawStaleError);
    assert.equal(await drawRows(w.f.pool, r.id), 1);
    assert.equal(await n(w.f.pool, 'SELECT count(DISTINCT seq)::int AS n FROM physical_draws WHERE round_id = $1', [r.id]), 1);
    assert.equal(await audits(w.f.pool, DRAW_NUMBER_ACTION), 1);
    assert.deepEqual(await validate(w.f.pool), { roundsChecked: 1, damaged: null });
  });

  pgTest('AP9: all 75 balls: the round stays drawing, the timer stops (all_balls_drawn), no pause row', async () => {
    const w = await world(await fresh());
    const r = await w.startAuto();
    await w.drive(r.id, 76 * INTERVAL, INTERVAL);
    assert.equal(await drawRows(w.f.pool, r.id), 75);
    assert.equal(await stateOf(w.f.pool, r.id), 'drawing');
    assert.deepEqual(w.sch.status(r.id), { state: 'all_balls_drawn', reason: null });
    assert.equal(w.drv.due.size, 0);
    assert.equal(await audits(w.f.pool, 'round.paused'), 0);
    assert.deepEqual(await validate(w.f.pool), { roundsChecked: 1, damaged: null });
  });

  pgTest('AP10 + AP11: a restart: recovery pauses the round (round.recovered); the new scheduler is empty and draws nothing; a manual resume draws the first ball exactly one interval later', async () => {
    const w = await world(await fresh());
    const r = await w.startAuto();
    await w.drive(r.id, 2 * INTERVAL, 1000);
    assert.equal(await drawRows(w.f.pool, r.id), 2);
    w.sch.stop(); // the process ends
    const report = await new RecoveryService({ pool: w.f.pool, rounds: w.rs, logger: { info: () => {}, warn: () => {} } }).run();
    assert.deepEqual(report.recovered, [r.id]);
    assert.equal(await stateOf(w.f.pool, r.id), 'paused');
    assert.equal(await audits(w.f.pool, RECOVERED_ACTION, RECOVERY_ACTOR), 1);
    const last = (await w.f.pool.query('SELECT actor_id, reason FROM physical_round_transitions WHERE round_id = $1 ORDER BY id DESC LIMIT 1', [r.id])).rows[0];
    assert.deepEqual({ actor: last?.['actor_id'], reason: last?.['reason'] }, { actor: RECOVERY_ACTOR, reason: RECOVERY_REASON });

    // The new process: a new store and scheduler, nothing armed.
    const w2 = await world(w.f);
    assert.deepEqual(w2.hb.size(), { rounds: 0, sessions: 0, limiter: 0 });
    assert.deepEqual(w2.sch.status(r.id), { state: 'idle', reason: null });
    await w2.drv.advanceTo(10 * 60_000);
    assert.equal(await drawRows(w.f.pool, r.id), 2, 'no ball before a resume');

    // AP11: the operator resumes; the route arms with the drawn count. No catch-up for the time the round was paused.
    const resumed = await w2.rs.resume({ roundId: r.id, actorId: 'op-1' });
    const t0 = w2.drv.mono;
    w2.sch.arm(r.id, resumed.drawIntervalMs!, await w2.ds.count(r.id));
    w2.hb.touch(r.id, FP_A, t0);
    await w2.drv.advanceTo(t0 + INTERVAL - 1);
    assert.equal(await drawRows(w.f.pool, r.id), 2);
    await w2.drv.advanceTo(t0 + INTERVAL);
    assert.equal(await drawRows(w.f.pool, r.id), 3);
    assert.deepEqual(await validate(w.f.pool), { roundsChecked: 1, damaged: null });
    w2.sch.stop();
  });

  pgTest('AP12: the write gate closes mid-run: no row after it; status stopped (pause_failed); no pause is tried', async () => {
    const w = await world(await fresh());
    const r = await w.startAuto();
    await w.drive(r.id, INTERVAL, 1000);
    assert.equal(await drawRows(w.f.pool, r.id), 1);
    const before = await allAudits(w.f.pool);
    w.gate.open = false;
    await w.drive(r.id, 3 * INTERVAL, 1000);
    assert.equal(await drawRows(w.f.pool, r.id), 1);
    assert.equal(await allAudits(w.f.pool), before);
    assert.deepEqual(w.sch.status(r.id), { state: 'stopped', reason: 'pause_failed' });
    assert.equal(await stateOf(w.f.pool, r.id), 'drawing', 'the next start recovers it');
    assert.ok(w.msgs().includes('auto_draw_write_refused'));
    assert.ok(!w.msgs().includes('auto_draw_failed'));
    assert.equal(w.drv.due.size, 0);
  });

  pgTest('AP13: boot recovery accepts automatic pauses; one edited to an operator actor is refused as audit_mismatch', async () => {
    const f = await fresh();
    const w = await world(f);
    const r = await w.startAuto();
    await w.drv.advanceTo(HEARTBEAT_GRACE_MS); // paused auto_heartbeat_lost
    await w.rs.resume({ roundId: r.id, actorId: 'op-1' });
    w.sch.arm(r.id, INTERVAL, await w.ds.count(r.id));
    w.hb.touch(r.id, FP_A, w.drv.mono);
    await w.drive(r.id, w.drv.mono + INTERVAL, 1000);
    w.sch.stop();
    assert.equal((await autoPauses(f.pool, r.id)).length, 1);
    const report = await new RecoveryService({ pool: f.pool, rounds: w.rs, logger: { info: () => {}, warn: () => {} } }).run();
    assert.equal(report.roundsValidated, 1);
    assert.deepEqual(report.recovered, [r.id]);

    await withTriggersDisabled(f, [['physical_round_transitions', 'physical_round_transitions_no_change']], async (c) => {
      await c.query(`UPDATE physical_round_transitions SET actor_id = 'op-1' WHERE round_id = $1 AND actor_id = $2`, [r.id, AUTO_DRAW_ACTOR]);
    });
    let refused: unknown = null;
    try {
      await new RecoveryService({ pool: f.pool, rounds: w.rs, logger: { info: () => {}, warn: () => {} } }).run();
    } catch (err) {
      refused = err;
    }
    assert.ok(refused instanceof RecoveryDamageError);
    assert.equal(refused.code, 'audit_mismatch');
  });

  pgTest('AP14: exact audit counts per action after a full scenario; heartbeats write no row', async () => {
    const f = await fresh();
    const w = await world(f);
    const base = await allAudits(f.pool);
    const r = await w.startAuto();
    await w.drive(r.id, 3 * INTERVAL, 1000); // 3 balls, 12 heartbeats
    await w.drv.advanceTo(w.drv.mono + HEARTBEAT_GRACE_MS); // no heartbeat for 30 s: more balls, then the automatic pause
    const balls1 = await drawRows(f.pool, r.id);
    await w.rs.resume({ roundId: r.id, actorId: 'op-1' });
    w.sch.arm(r.id, INTERVAL, balls1);
    w.hb.touch(r.id, FP_A, w.drv.mono);
    await w.drive(r.id, w.drv.mono + 2 * INTERVAL, 1000);
    await w.rs.pause({ roundId: r.id, actorId: 'op-1' });
    w.sch.disarm(r.id);
    const balls = await drawRows(f.pool, r.id);
    assert.equal(balls, balls1 + 2);
    const rows = (await f.pool.query('SELECT action, count(*)::int AS n FROM physical_audit WHERE round_id = $1 GROUP BY action ORDER BY action', [r.id])).rows;
    const got = Object.fromEntries(rows.map((x) => [x['action'], Number(x['n'])]));
    assert.deepEqual(got, {
      [DRAW_NUMBER_ACTION]: balls,
      [PATTERNS_SET_ACTION]: 1,
      [ROUND_AUDIT_ACTION.create]: 1,
      [ROUND_AUDIT_ACTION.pause]: 2, // the automatic pause and the operator pause
      [ROUND_AUDIT_ACTION.resume]: 1,
      [ROUND_AUDIT_ACTION.start]: 1,
    });
    assert.equal(await allAudits(f.pool), base + balls + 6);
    assert.deepEqual(await validate(f.pool), { roundsChecked: 1, damaged: null });
  });

  pgTest('AP15: the interval comes from the round row: a later setting change does not change a started round', async () => {
    const f = await fresh();
    const w = await world(f, { interval: 3000 }); // neither INTERVAL nor the 2000 default
    const r = await w.startAuto();
    assert.equal(r.drawIntervalMs, 3000);
    await new SettingsService({ uow: uow(f.pool), db: f.pool }).update({ actorId: 'admin-1', key: 'auto_draw_interval_ms', value: 9000, expectedVersion: 1 });
    assert.equal((await w.rs.get(r.id))?.drawIntervalMs, 3000);
    await w.drive(r.id, 6000, 1000);
    assert.equal(await drawRows(f.pool, r.id), 2, 'balls at 3 000 and 6 000 ms');
    w.sch.stop();
  });

  pgTest('AP16: a draw refused at the fence rolls back: exact row counts, and no open transaction after stop()', async () => {
    const f = await fresh();
    const w = await world(f);
    const r = await w.startAuto();
    await w.drive(r.id, INTERVAL, 1000);
    const balls = await drawRows(f.pool, r.id);
    const before = await allAudits(f.pool);
    w.hooks.after = async (t) => {
      if (!isDrawInsert(t)) return;
      w.hooks.after = undefined;
      w.sch.stop(); // generation + 1 while the row is written: the fence refuses the COMMIT
    };
    await w.drv.advanceTo(2 * INTERVAL);
    assert.equal(await drawRows(f.pool, r.id), balls);
    assert.equal(await n(f.pool, 'SELECT count(*)::int AS n FROM physical_draws'), balls);
    assert.equal(await allAudits(f.pool), before);
    assert.equal(await openTransactions(f.pool), 0);
    const refusal = w.logs.find((e) => e.msg === 'auto_draw_write_refused');
    assert.deepEqual({ reason: refusal?.fields['fenceReason'], cls: refusal?.fields['classification'] }, { reason: 'generation', cls: 'generation_changed' });
    assert.equal(await stateOf(f.pool, r.id), 'drawing');
  });

  pgTest('AP17: the pool connection is delayed past the expiry: no draw row; one round.paused auto_heartbeat_lost; the history validates', async () => {
    const f = await fresh();
    const w = await world(f);
    const r = await w.startAuto();
    w.hooks.connect = async () => { // the first draw, at 4 000 ms, waits for a connection until after the expiry
      w.hooks.connect = undefined;
      w.drv.jumpTo(HEARTBEAT_GRACE_MS); // the watch fires: the expiry decision; its pause commits first
      await w.drv.pausesSettled();
    };
    await w.drv.advanceTo(INTERVAL);
    assert.equal(await drawRows(f.pool, r.id), 0);
    assert.deepEqual(await autoPauses(f.pool, r.id), [{ reason: 'auto_heartbeat_lost', cause: 'auto_heartbeat_lost' }]);
    assert.ok(!w.msgs().includes('auto_draw_failed'));
    assert.deepEqual(await validate(f.pool), { roundsChecked: 1, damaged: null });
  });

  pgTest('AP18: the expiry while the draw holds the lock after its insert: the draw rolls back at the fence; the pause commits after', async () => {
    const f = await fresh();
    const w = await world(f);
    const r = await w.startAuto();
    w.hooks.after = async (t) => {
      if (!isDrawInsert(t)) return;
      w.hooks.after = undefined;
      w.drv.jumpTo(HEARTBEAT_GRACE_MS); // the watch decides the expiry; its pause waits for the round lock
    };
    await w.drv.advanceTo(INTERVAL);
    assert.equal(await drawRows(f.pool, r.id), 0);
    assert.equal(await audits(f.pool, DRAW_NUMBER_ACTION), 0);
    assert.deepEqual(await autoPauses(f.pool, r.id), [{ reason: 'auto_heartbeat_lost', cause: 'auto_heartbeat_lost' }]);
    assert.equal(await audits(f.pool, 'round.paused'), 1);
    const refusal = w.logs.find((e) => e.msg === 'auto_draw_write_refused');
    assert.deepEqual({ reason: refusal?.fields['fenceReason'], cls: refusal?.fields['classification'] }, { reason: 'generation', cls: 'generation_changed' });
    assert.deepEqual(await validate(f.pool), { roundsChecked: 1, damaged: null });
  });

  pgTest('AP19: a transaction holds the round FOR UPDATE across the expiry: the draw waits, then rolls back; the pause commits after the release', async () => {
    const f = await fresh(8);
    const w = await world(f);
    const r = await w.startAuto();
    const holder = await f.pool.connect();
    try {
      await holder.query('BEGIN');
      await holder.query('SELECT id FROM physical_rounds WHERE id = $1 FOR UPDATE', [r.id]);
      w.drv.jumpTo(INTERVAL); // the wake: the draw blocks on the lock
      await waitForLockWaits(f.pool, 1);
      w.drv.jumpTo(HEARTBEAT_GRACE_MS); // the watch: the expiry decision, its pause queues behind the draw
      await waitForLockWaits(f.pool, 2);
      await holder.query('ROLLBACK');
    } finally {
      holder.release();
    }
    await w.drv.quiet();
    assert.equal(await drawRows(f.pool, r.id), 0);
    assert.deepEqual(await autoPauses(f.pool, r.id), [{ reason: 'auto_heartbeat_lost', cause: 'auto_heartbeat_lost' }]);
    assert.equal(await stateOf(f.pool, r.id), 'paused');
    assert.deepEqual(await validate(f.pool), { roundsChecked: 1, damaged: null });
  });

  pgTest('AP20: a draw due exactly at the expiry: the expiry wins; no ball, one pause', async () => {
    const f = await fresh();
    const w = await world(f, { interval: 10_000 });
    const r = await w.startAuto();
    let connects = 0;
    w.hooks.connect = async () => {
      connects += 1;
    };
    await w.drv.advanceTo(HEARTBEAT_GRACE_MS - 1);
    assert.equal(await drawRows(f.pool, r.id), 2, 'balls at 10 000 and 20 000 ms');
    await w.drv.advanceTo(HEARTBEAT_GRACE_MS);
    assert.equal(await drawRows(f.pool, r.id), 2, 'the third draw, due at 30 000 ms, never starts');
    assert.equal(connects, 2);
    assert.deepEqual(await autoPauses(f.pool, r.id), [{ reason: 'auto_heartbeat_lost', cause: 'auto_heartbeat_lost' }]);
    assert.deepEqual(await validate(f.pool), { roundsChecked: 1, damaged: null });
  });

  pgTest('AP21: the COMMIT acknowledgement arrives after the expiry: the ball stands, the late ack is logged, then one auto_heartbeat_lost', async () => {
    const f = await fresh();
    const w = await world(f);
    const r = await w.startAuto();
    let authorized = false;
    w.hooks.after = async (t) => {
      if (t !== 'COMMIT') return;
      w.hooks.after = undefined;
      authorized = true; // the fence passed (it runs right before COMMIT); what PostgreSQL does with the COMMIT is not asserted here
      w.drv.jumpTo(HEARTBEAT_GRACE_MS); // the acknowledgement is late: the watch decides the expiry first
      await w.drv.pausesSettled();
    };
    await w.drv.advanceTo(INTERVAL);
    assert.equal(authorized, true);
    assert.equal(await drawRows(f.pool, r.id), 1, 'the authorized ball stands');
    const late = w.logs.find((e) => e.msg === 'auto_draw_commit_ack_late');
    assert.ok(late !== undefined);
    assert.equal(late.fields['seq'], 1);
    assert.deepEqual(await autoPauses(f.pool, r.id), [{ reason: 'auto_heartbeat_lost', cause: 'auto_heartbeat_lost' }]);
    assert.deepEqual(await auditTrail(f.pool, r.id).then((a) => a.slice(-2)), [`${DRAW_NUMBER_ACTION}|${AUTO_DRAW_ACTOR}`, `round.paused|${AUTO_DRAW_ACTOR}`]);
    assert.deepEqual(await validate(f.pool), { roundsChecked: 1, damaged: null });
  });

  pgTest('AP22: a database error after the expiry decision: the draw rolls back; one pause; no auto_draw_failed', async () => {
    const f = await fresh();
    const w = await world(f);
    const r = await w.startAuto();
    w.hooks.before = async (t) => {
      if (!isDrawInsert(t)) return;
      w.hooks.before = undefined;
      w.drv.jumpTo(HEARTBEAT_GRACE_MS);
      throw Object.assign(new Error('simulated database error'), { code: '57014' });
    };
    await w.drv.advanceTo(INTERVAL);
    assert.equal(await drawRows(f.pool, r.id), 0);
    assert.deepEqual(await autoPauses(f.pool, r.id), [{ reason: 'auto_heartbeat_lost', cause: 'auto_heartbeat_lost' }]);
    assert.ok(!w.msgs().includes('auto_draw_failed'));
    assert.equal(await openTransactions(f.pool), 0);
    assert.deepEqual(await validate(f.pool), { roundsChecked: 1, damaged: null });
  });

  pgTest('AP23: the process ends with a draw transaction open (its connection terminated before COMMIT): no draw row; recovery pauses', async () => {
    const f = await fresh();
    const drawPool = f.makePool(2);
    const w = await world(f, { drawPool });
    const r = await w.startAuto();
    w.hooks.before = async (t, c) => {
      if (t !== 'COMMIT') return;
      w.hooks.before = undefined;
      w.sch.stop(); // the process is going down
      const pid = Number((await c.query('SELECT pg_backend_pid() AS p')).rows[0]?.['p']);
      await f.pool.query('SELECT pg_terminate_backend($1)', [pid]);
      for (let i = 0; i < 200 && (await n(f.pool, 'SELECT count(*)::int AS n FROM pg_stat_activity WHERE pid = $1', [pid])) > 0; i += 1) await sleep(25);
    };
    await w.drv.advanceTo(INTERVAL);
    assert.equal(await drawRows(f.pool, r.id), 0);
    assert.equal(await audits(f.pool, DRAW_NUMBER_ACTION), 0);
    assert.equal(await stateOf(f.pool, r.id), 'drawing');
    const report = await new RecoveryService({ pool: f.pool, rounds: w.rs, logger: { info: () => {}, warn: () => {} } }).run();
    assert.deepEqual(report.recovered, [r.id]);
    assert.equal(await drawRows(f.pool, r.id), 0);
    assert.deepEqual(await autoPauses(f.pool, r.id), []);
    assert.deepEqual(await validate(f.pool), { roundsChecked: 1, damaged: null });
  });

  pgTest('AP24: an operator pause commits while the draw waits for the round lock: the draw is refused (not drawing); nothing written; no auto_draw_failed', async () => {
    const f = await fresh();
    const w = await world(f);
    const r = await w.startAuto();
    w.hooks.before = async (t) => {
      if (!isRoundLock(t)) return;
      w.hooks.before = undefined;
      await w.rs.pause({ roundId: r.id, actorId: 'op-1' });
    };
    const before = await allAudits(f.pool);
    await w.drv.advanceTo(INTERVAL);
    assert.equal(await drawRows(f.pool, r.id), 0);
    assert.equal(await allAudits(f.pool), before + 1, 'the operator pause only');
    assert.deepEqual(await autoPauses(f.pool, r.id), []);
    assert.ok(!w.msgs().includes('auto_draw_failed'));
    assert.deepEqual(w.sch.status(r.id), { state: 'idle', reason: null });
    assert.deepEqual(await validate(f.pool), { roundsChecked: 1, damaged: null });
  });

  pgTest('AP25: the wall clock moves +1 h then -1 h: no pause, the draws follow the monotonic schedule; heartbeats stop: paused at exactly 30 000 ms', async () => {
    const f = await fresh();
    const wall = { at: Date.now() };
    const w = await world(f, { wall: () => new Date(wall.at) });
    const startedAt = Date.now();
    const r = await w.startAuto();
    await w.drive(r.id, 20_000, 5000);
    wall.at += 3_600_000;
    await w.drive(r.id, 40_000, 5000);
    wall.at -= 3_600_000;
    await w.drive(r.id, 60_000, 5000);
    assert.equal(await drawRows(f.pool, r.id), 15, 'one ball every 4 000 ms of monotonic time');
    assert.deepEqual(await autoPauses(f.pool, r.id), []);
    const stamps = (await f.pool.query('SELECT at FROM physical_audit WHERE round_id = $1 AND action = $2', [r.id, DRAW_NUMBER_ACTION])).rows.map((x) => Date.parse(String(x['at'])));
    const endedAt = Date.now();
    assert.ok(stamps.every((t) => t >= startedAt - 1000 && t <= endedAt + 1000), 'audit times are the real wall time');
    const lastBeat = w.drv.mono;
    await w.drv.advanceTo(lastBeat + HEARTBEAT_GRACE_MS - 1);
    assert.deepEqual(await autoPauses(f.pool, r.id), []);
    await w.drv.advanceTo(lastBeat + HEARTBEAT_GRACE_MS);
    assert.deepEqual(await autoPauses(f.pool, r.id), [{ reason: 'auto_heartbeat_lost', cause: 'auto_heartbeat_lost' }]);
    assert.deepEqual(await validate(f.pool), { roundsChecked: 1, damaged: null });
  });
});
