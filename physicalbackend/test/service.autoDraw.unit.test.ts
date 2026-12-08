// P5-E unit tests: the automatic drawing scheduler (src/services/autoDrawScheduler.ts), AS1-AS71. No PostgreSQL needed.
// Time is driven: a fake monotonic clock and a fake wall clock moved independently, and fake timers fired in time order. The fake
// drawer asks the fence where the frozen UnitOfWork does (before the connection, then right before COMMIT). AS50, AS51, AS57 and AS70
// use the real UnitOfWork and DrawService on a scripted pool with injectable delays; AS69 wires the real lifecycle.
import { ENTITLED } from './helpers/entitlement.ts';
import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { canonicalJson, type AuditRecord } from '../src/lib/audit.ts';
import { current as currentSession, run as sessionRun } from '../src/lib/sessionContext.ts';
import { createLifecycle } from '../src/lifecycle.ts';
import type { SqlClient, SqlPool, SqlResult } from '../src/db/pgTypes.ts';
import { UnitOfWork, WritesStoppedError } from '../src/db/unitOfWork.ts';
import type { RoundStore, RoundView } from '../src/db/roundRepository.ts';
import type { DrawView } from '../src/db/drawRepository.ts';
import { AUTO_DRAW_ACTOR, type AutoPauseCause } from '../src/domain/roundHistory.ts';
import type { RoundState } from '../src/domain/roundStateMachine.ts';
import { AutoDrawHeartbeats } from '../src/services/autoDrawHeartbeats.ts';
import {
  AUTO_INTERVAL_MAX_MS,
  AUTO_INTERVAL_MIN_MS,
  AutoDrawScheduler,
  AutoDrawSchedulerError,
  DRAW_BUDGET_MS,
  LATE_TOLERANCE_MS,
  fencedDrawer,
  type AutoDrawer,
  type AutoDrawerFactory,
  type SchedulerLogEntry,
  type SchedulerTimers,
} from '../src/services/autoDrawScheduler.ts';
import {
  DrawExhaustedError,
  DrawModeError,
  DrawRefusedError,
  DrawRoundNotDrawingError,
  DrawRoundNotFoundError,
  DrawService,
  DrawStaleError,
  type DrawResult,
} from '../src/services/drawService.ts';
import { RoundService } from '../src/services/roundService.ts';

const R = 'round-1';
const R2 = 'round-2';
const fp = (n: number) => n.toString(16).padStart(64, '0');
const A = fp(0xa);
const FP_HTTP = fp(0xfeed);
const flush = () => new Promise<void>((r) => setImmediate(r));
const settle = async () => {
  for (let i = 0; i < 8; i += 1) await flush();
};
const gate = () => {
  let open!: () => void;
  const p = new Promise<void>((r) => {
    open = r;
  });
  return { p, open };
};

// ---------------------------------------------------------------- driven clocks and timers

class Clock {
  mono = 0;
  wall = Date.UTC(2026, 10, 30, 9, 0, 0);
  wallReads = 0;
}

interface FakeTimer {
  readonly id: number;
  readonly at: number;
  readonly fn: () => void;
}

class FakeTimers implements SchedulerTimers {
  readonly pending = new Map<number, FakeTimer>();
  readonly sets: FakeTimer[] = [];
  #next = 1;
  readonly clock: Clock;
  constructor(clock: Clock) {
    this.clock = clock;
  }
  set(fn: () => void, ms: number): unknown {
    const t = { id: this.#next++, at: this.clock.mono + ms, fn };
    this.pending.set(t.id, t);
    this.sets.push(t);
    return t.id;
  }
  clear(h: unknown): void {
    this.pending.delete(h as number);
  }
  ats(): number[] {
    return [...this.pending.values()].map((t) => t.at).sort((a, b) => a - b);
  }
  next(): FakeTimer | undefined {
    return [...this.pending.values()].sort((a, b) => a.at - b.at || a.id - b.id)[0];
  }
  async advanceTo(target: number): Promise<void> {
    for (;;) {
      const t = this.next();
      if (t === undefined || t.at > target) break;
      this.pending.delete(t.id);
      this.clock.mono = Math.max(this.clock.mono, t.at);
      t.fn();
      await settle();
    }
    this.clock.mono = Math.max(this.clock.mono, target);
    await settle();
  }
  // Fires the next timer `late` ms after its time (an event-loop stall or a frozen process): nothing in between fires.
  async fireLate(late: number): Promise<void> {
    const t = this.next();
    assert.ok(t, 'a timer is pending');
    this.pending.delete(t.id);
    this.clock.mono = t.at + late;
    t.fn();
    await settle();
  }
}

// ---------------------------------------------------------------- fakes

const drawResult = (roundId: string, n: number): DrawResult => ({
  draw: { id: `d-${n}`, roundId, sequence: n, ball: n, source: 'server', drawnBy: AUTO_DRAW_ACTOR, drawnAt: '2026-11-30T09:00:00.000Z' },
  drawCount: n,
  remaining: 75 - n,
  auditSeq: n,
  win: null,
});

type Hook = (n: number) => void | Promise<void>;

// drawNext as DrawService on the fenced UnitOfWork: the first fence check runs synchronously inside the call (before a connection),
// the second right before COMMIT, after the statements. A refused check throws WritesStoppedError, as UnitOfWork does.
class FakeDrawer implements AutoDrawer {
  wa: () => boolean = () => true;
  drawn = 0;
  readonly calls: Array<{ roundId: string; actorId: string; expectedDrawCount: number; at: number; session: string | undefined }> = [];
  readonly committedAt: number[] = [];
  readonly checks: boolean[] = [];
  wallReadsInChecks = 0;
  inTx: Hook | null = null; // the transaction's statements (the round lock, the insert, the audit)
  afterCommitCheck: Hook | null = null; // COMMIT sent: its acknowledgement
  afterRefusal: Hook | null = null; // the fence refused: the rollback
  fail: ((n: number) => unknown) | null = null; // an error inside the transaction, before the commit fence
  commitFail: ((n: number) => unknown) | null = null; // COMMIT itself fails
  winOn: number | null = null; // W1c: the draw count whose ball completes a sold card (the round is then win_pending)
  readonly clock: Clock;
  constructor(clock: Clock) {
    this.clock = clock;
  }
  #check(): boolean {
    const w = this.clock.wallReads;
    const ok = this.wa();
    this.wallReadsInChecks += this.clock.wallReads - w;
    this.checks.push(ok);
    return ok;
  }
  drawNext(cmd: { readonly roundId: string; readonly actorId: string; readonly expectedDrawCount: number }): Promise<DrawResult> {
    const n = this.calls.push({ ...cmd, at: this.clock.mono, session: currentSession()?.fp });
    if (!this.#check()) return Promise.reject(new WritesStoppedError());
    return (async () => {
      await this.inTx?.(n);
      const f = this.fail?.(n);
      if (f) throw f;
      if (cmd.expectedDrawCount !== this.drawn) throw new DrawStaleError(cmd.expectedDrawCount, this.drawn);
      if (!this.#check()) {
        await this.afterRefusal?.(n);
        throw new WritesStoppedError();
      }
      await this.afterCommitCheck?.(n);
      const cf = this.commitFail?.(n);
      if (cf) throw cf;
      this.drawn += 1;
      this.committedAt.push(this.clock.mono);
      return { ...drawResult(cmd.roundId, this.drawn), win: this.drawn === this.winOn ? { cartelas: [1] } : null };
    })();
  }
}

class FakeRounds {
  readonly pauses: Array<{ roundId: string; cause: AutoPauseCause; session: string | undefined }> = [];
  hold: Promise<void> | null = null;
  fail: unknown = null;
  pauseAuto = async (cmd: { readonly roundId: string; readonly cause: AutoPauseCause }): Promise<RoundView> => {
    this.pauses.push({ ...cmd, session: currentSession()?.fp });
    if (this.hold) await this.hold;
    if (this.fail) throw this.fail;
    return {} as RoundView;
  };
}

interface SetupOptions {
  readonly drawer?: AutoDrawerFactory;
  readonly rounds?: { pauseAuto: RoundService['pauseAuto'] };
}

function setup(o: SetupOptions = {}) {
  const clock = new Clock();
  const timers = new FakeTimers(clock);
  const hb = new AutoDrawHeartbeats();
  const drawer = new FakeDrawer(clock);
  const rounds = new FakeRounds();
  const hub = { wakes: 0 };
  const logs: SchedulerLogEntry[] = [];
  const writeGate = { open: true };
  const s = new AutoDrawScheduler({
    heartbeats: hb,
    drawer: o.drawer ?? ((wa) => {
      drawer.wa = wa;
      return drawer;
    }),
    rounds: o.rounds ?? rounds,
    writesAllowed: () => writeGate.open,
    hub: { wake: () => { hub.wakes += 1; } },
    monotonic: () => clock.mono,
    wall: () => {
      clock.wallReads += 1;
      return new Date(clock.wall);
    },
    timers,
    log: (e) => { logs.push(e); },
  });
  return {
    clock, timers, hb, drawer, rounds, hub, logs, writeGate, s,
    beat: (session = A, round = R) => hb.record(round, session, clock.mono),
    // A committed start or resume, as the route does it: arm, then touch for the caller's session.
    start: (interval = 4000, count = 0, round = R) => {
      s.arm(round, interval, count);
      hb.touch(round, A, clock.mono);
    },
    to: (ms: number) => timers.advanceTo(ms),
    // Advances to `until`, with a heartbeat of round R every `every` ms on the way.
    beatsTo: async (until: number, every = 5000) => {
      let next = (Math.floor(clock.mono / every) + 1) * every;
      while (next <= until) {
        await timers.advanceTo(next);
        hb.record(R, A, clock.mono);
        next += every;
      }
      await timers.advanceTo(until);
    },
    causes: () => rounds.pauses.map((p) => p.cause),
    msgs: (msg: string) => logs.filter((l) => l.msg === msg),
  };
}
type T = ReturnType<typeof setup>;
const refusedLog = (t: T) => t.msgs('auto_draw_write_refused').map((l) => l.fields);

// ---------------------------------------------------------------- a scripted PostgreSQL for the real UnitOfWork

const SECRET = randomBytes(36).toString('base64url');
const res = (rows: Array<Record<string, unknown>> = []): SqlResult => ({ rows, rowCount: rows.length });
const toRow = (r: AuditRecord): Record<string, unknown> => ({
  seq: String(r.seq), at: r.at, actor_id: r.actorId, action: r.action, session_id: r.sessionId, round_id: r.roundId, payload: canonicalJson(r.payload), prev_hash: r.prevHash, hash: r.hash,
});

interface Conn {
  readonly id: number;
  audits: AuditRecord[];
  draws: number[];
  transitions: string[];
}

// Each connection has its own open transaction; COMMIT publishes it, ROLLBACK drops it. Holds delay a step once (a slow connection,
// a waited-for round lock) until the test releases them.
class FakePg implements SqlPool {
  readonly log: string[] = [];
  readonly released: boolean[] = [];
  connections = 0;
  audits: AuditRecord[] = [];
  draws: number[] = [];
  transitions: string[] = [];
  connectHold: Promise<void> | null = null;
  readonly holds: Array<{ re: RegExp; p: Promise<void> }> = [];

  async query(): Promise<SqlResult> {
    throw new Error('the pool itself runs no query in these tests');
  }
  async connect(): Promise<SqlClient> {
    this.connections += 1;
    const conn: Conn = { id: this.connections, audits: [], draws: [], transitions: [] };
    this.log.push(`connect ${conn.id}`);
    const hold = this.connectHold;
    this.connectHold = null;
    if (hold) await hold;
    return {
      query: (text, values) => this.#exec(conn, text, values),
      release: (d) => {
        this.released.push(Boolean(d));
        this.log.push(`release ${conn.id}`);
      },
    };
  }
  async end(): Promise<void> {}

  async #exec(c: Conn, text: string, values?: unknown[]): Promise<SqlResult> {
    const t = text.trim();
    this.log.push(`${c.id}: ${t.split(' ').slice(0, 2).join(' ')}`);
    const i = this.holds.findIndex((h) => h.re.test(t));
    if (i >= 0) await this.holds.splice(i, 1)[0]!.p;
    if (t.startsWith('BEGIN')) return res();
    if (t === 'COMMIT') {
      this.audits.push(...c.audits);
      this.draws.push(...c.draws);
      this.transitions.push(...c.transitions);
      c.audits = [];
      c.draws = [];
      c.transitions = [];
      return res();
    }
    if (t === 'ROLLBACK') {
      c.audits = [];
      c.draws = [];
      c.transitions = [];
      return res();
    }
    if (t.startsWith('SELECT pg_advisory_xact_lock')) return res([{ pg_advisory_xact_lock: '' }]);
    if (t.includes('FROM physical_audit WHERE chain_id') && t.includes('ORDER BY seq DESC')) {
      const last = [...this.audits, ...c.audits].at(-1);
      return res(last ? [toRow(last)] : []);
    }
    if (t.startsWith('INSERT INTO physical_audit')) {
      const v = values as string[];
      c.audits.push({
        seq: Number(v[1]), at: v[2]!, actorId: v[3]!, action: v[4]!, sessionId: (v[5] as string | null) ?? null, roundId: (v[6] as string | null) ?? null,
        payload: JSON.parse(v[7]!), prevHash: v[8]!, hash: v[9]!,
      });
      return res();
    }
    if (t.startsWith('SELECT count(*)::int AS n FROM physical_audit WHERE xmin')) return res([{ n: c.audits.length }]);
    if (t.startsWith('INSERT INTO physical_draws')) c.draws.push(Number((values as unknown[])[1]));
    if (t.startsWith('INSERT INTO physical_round_transitions')) c.transitions.push(String((values as unknown[])[0]));
    return res();
  }
}

const roundView = (id: string, state: RoundState = 'drawing'): RoundView => ({
  id, roundNumber: 1, state, drawMode: 'auto', priceSantim: 1000, winnersBp: 8500, operatorBp: 1500, playerLimit: 20, orderCommitment: 'c'.repeat(64),
  createdAt: '2026-11-30T08:00:00.000Z', createdBy: 'op-1', startedAt: '2026-11-30T08:05:00.000Z', endedAt: null, cancelReason: null, version: 2, deckId: 1,
  drawIntervalMs: 25000,
});
const drawView = (seq: number): DrawView => ({ id: `d-${seq}`, roundId: R, sequence: seq, ball: seq, source: 'server', drawnBy: AUTO_DRAW_ACTOR, drawnAt: '2026-11-30T09:00:00.000Z' });

// The real DrawService on the real UnitOfWork, with repositories that send their statements through tx (so the pool's holds apply).
// `wrap` can run code at each fence check, as the frozen UnitOfWork calls writesAllowed.
function realDrawer(pg: FakePg, wrap?: (wa: () => boolean) => () => boolean): AutoDrawerFactory {
  return (wa) => new DrawService({
    uow: new UnitOfWork({ pool: pg, auditSecret: SECRET, writesAllowed: wrap ? wrap(wa) : wa }),
    db: pg,
    rounds: (tx) => ({
      lockById: async (id: string) => {
        await tx.query('SELECT id FROM physical_rounds WHERE id = $1 FOR UPDATE', [id]);
        return roundView(id);
      },
    }),
    draws: (tx) => ({
      listDraws: async () => {
        await tx.query('SELECT seq FROM physical_draws WHERE round_id = $1', [R]);
        return pg.draws.map(drawView);
      },
      insertDraw: async (d) => {
        await tx.query('INSERT INTO physical_draws (id, seq) VALUES ($1, $2)', [d.id, d.sequence]);
        return drawView(d.sequence);
      },
      countDraws: async () => pg.draws.length,
    }),
    orders: () => ({ readCommittedOrder: async () => ({ commitment: 'c'.repeat(64), matches: () => true, ballAfter: (n: number) => (n < 75 ? n + 1 : null) }) as never }),
    // W1c: the detection reads the sales through tx too (so the holds apply); nothing is sold here.
    wins: (tx) => ({
      soldCards: async () => {
        await tx.query('SELECT cartela_number FROM physical_sales WHERE round_id = $1', [R]);
        return [];
      },
      selection: async () => null,
      insertCandidates: async () => { throw new Error('nothing is sold'); },
    }),
  });
}

// The real RoundService on the plain system UnitOfWork (pg.uow in server.ts): no fence.
function realRounds(pg: FakePg): RoundService {
  const store = (q: { query: (text: string, values?: unknown[]) => Promise<SqlResult> }) => ({
    lockById: async (id: string) => {
      await q.query('SELECT id FROM physical_rounds WHERE id = $1 FOR UPDATE', [id]);
      return roundView(id);
    },
    applyChange: async () => {
      await q.query('UPDATE physical_rounds SET state = $1 WHERE id = $2', ['paused', R]);
    },
    insertTransition: async (t: { readonly reason: string | null }) => {
      await q.query('INSERT INTO physical_round_transitions (reason) VALUES ($1)', [t.reason]);
    },
    findById: async (id: string) => roundView(id, 'paused'),
  }) as unknown as RoundStore;
  return new RoundService({ entitlement: ENTITLED, uow: new UnitOfWork({ pool: pg, auditSecret: SECRET }), db: pg, commission: { approvedOperatorBp: async () => 1500 }, store });
}

// ================================================================ tests

describe('AutoDrawScheduler: constants', () => {
  test('late tolerance 2 000 ms, draw budget 3 000 ms, interval 1 000 to 60 000 ms (pinned)', () => {
    assert.deepEqual([LATE_TOLERANCE_MS, DRAW_BUDGET_MS, AUTO_INTERVAL_MIN_MS, AUTO_INTERVAL_MAX_MS], [2000, 3000, 1000, 60000]);
  });
});

describe('AutoDrawScheduler: arming and the single timer', () => {
  test('AS1: arm sets one timer at min(interval, 30 000)', () => {
    const t = setup();
    t.start(4000);
    assert.deepEqual(t.timers.ats(), [4000]);
    const u = setup();
    u.start(60000);
    assert.deepEqual(u.timers.ats(), [30000]);
  });

  test('AS2: arming another round disarms the first', () => {
    const t = setup();
    t.start(4000, 0, R);
    t.start(5000, 0, R2);
    assert.deepEqual(t.timers.ats(), [5000]);
    assert.equal(t.hb.isArmed(R), false, 'the first round no longer takes heartbeats');
    assert.deepEqual(t.s.status(R), { state: 'idle', reason: null });
    assert.deepEqual(t.s.status(R2), { state: 'running', reason: null });
  });

  test('AS3: re-arming the same round leaves one timer', () => {
    const t = setup();
    t.start(4000);
    t.start(4000);
    assert.equal(t.timers.pending.size, 1);
  });

  test('AS4: an interval outside 1000-60000, or a count outside 0-75, is refused; nothing is armed', () => {
    const t = setup();
    for (const [interval, count] of [[999, 0], [60001, 0], [1500.5, 0], [4000, 76], [4000, -1], [4000, 1.5]] as const) {
      assert.throws(() => t.s.arm(R, interval, count), (e: unknown) => e instanceof AutoDrawSchedulerError && e.code === 'invalid_arm', `${interval} ${count}`);
    }
    assert.throws(() => t.s.arm('bad id!', 4000, 0), (e: unknown) => e instanceof AutoDrawSchedulerError && e.code === 'invalid_arm');
    assert.equal(t.timers.pending.size, 0);
    assert.equal(t.hb.isArmed(R), false);
    for (const [interval, count] of [[1000, 0], [60000, 75]] as const) t.s.arm(R, interval, count);
    assert.equal(t.timers.pending.size, 1, 'the bounds themselves are accepted');
  });

  test('AS5: after stop, arm is refused', () => {
    const t = setup();
    t.s.stop();
    assert.throws(() => t.s.arm(R, 4000, 0), (e: unknown) => e instanceof AutoDrawSchedulerError && e.code === 'stopped');
    assert.equal(t.timers.pending.size, 0);
  });

  test('AS6: disarm clears the timer; a stray callback does nothing (generation)', async () => {
    const t = setup();
    t.start(4000);
    const stray = t.timers.sets[0]!.fn;
    t.s.disarm(R);
    assert.equal(t.timers.pending.size, 0);
    t.clock.mono = 4000;
    stray();
    await settle();
    assert.equal(t.drawer.calls.length, 0);
    assert.deepEqual(t.rounds.pauses, []);
  });

  test('AS7: the next timer is set only after a slow drawNext resolves (no overlap)', async () => {
    const t = setup();
    const g = gate();
    t.drawer.inTx = (n) => (n === 1 ? g.p : undefined);
    t.start(4000);
    await t.beatsTo(7000);
    assert.equal(t.drawer.calls.length, 1);
    assert.deepEqual(t.timers.ats(), [30000], 'only the expiry watch is pending while the draw is in flight');
    g.open();
    await settle();
    assert.deepEqual(t.timers.ats(), [11000], 'the next wake: end of the draw (7 000) + interval');
    await t.beatsTo(11000);
    assert.deepEqual(t.drawer.calls.map((c) => c.at), [4000, 11000]);
  });

  test('AS8: the next draw is due at the end of the draw + interval, not on a grid', async () => {
    const t = setup();
    t.drawer.afterCommitCheck = (n) => { if (n === 1) t.clock.mono += 1500; };
    t.start(4000);
    await t.beatsTo(9500);
    assert.deepEqual(t.drawer.calls.map((c) => c.at), [4000, 9500]);
  });
});

describe('AutoDrawScheduler: normal drawing', () => {
  test('AS9: a due wake draws with expectedDrawCount and actor system:autodraw', async () => {
    const t = setup();
    t.start(4000);
    await t.beatsTo(8000);
    assert.deepEqual(t.drawer.calls.map((c) => [c.roundId, c.actorId, c.expectedDrawCount]), [[R, 'system:autodraw', 0], [R, 'system:autodraw', 1]]);
    const u = setup();
    u.drawer.drawn = 5;
    u.start(4000, 5); // a resume after 5 balls
    await u.beatsTo(4000);
    assert.deepEqual(u.drawer.calls.map((c) => c.expectedDrawCount), [5]);
  });

  test('AS10: hub.wake() after each commit, never after a refusal', async () => {
    const t = setup();
    t.start(4000);
    await t.beatsTo(8000);
    assert.equal(t.hub.wakes, 2);
    t.drawer.fail = () => new DrawRoundNotDrawingError(R, 'paused');
    await t.beatsTo(12000);
    assert.equal(t.drawer.calls.length, 3);
    assert.equal(t.hub.wakes, 2);
  });

  test('AS11: the 75th ball: all_balls_drawn, no timer, no pause', async () => {
    const t = setup();
    t.drawer.drawn = 74;
    t.start(4000, 74);
    await t.beatsTo(4000);
    assert.equal(t.drawer.drawn, 75);
    assert.deepEqual(t.s.status(R), { state: 'all_balls_drawn', reason: null });
    assert.deepEqual(t.timers.ats(), []);
    assert.deepEqual(t.rounds.pauses, []);
  });
});

describe('AutoDrawScheduler: late wake (monotonic only, decision I14)', () => {
  test('AS12: the wall clock 2 001 ms late with the monotonic clock on time: no pause, one ball', async () => {
    const t = setup();
    t.start(4000);
    t.clock.wall += 2001;
    await t.to(4000);
    assert.equal(t.drawer.drawn, 1);
    assert.deepEqual(t.rounds.pauses, []);
  });

  test('AS13: monotonic 2 001 ms late: paused auto_late_tick, no ball', async () => {
    const t = setup();
    t.start(4000);
    await t.timers.fireLate(2001);
    assert.deepEqual(t.causes(), ['auto_late_tick']);
    assert.equal(t.drawer.calls.length, 0);
  });

  test('AS14: exactly 2 000 ms late: draws', async () => {
    const t = setup();
    t.start(4000);
    await t.timers.fireLate(2000);
    assert.equal(t.drawer.drawn, 1);
    assert.deepEqual(t.rounds.pauses, []);
  });

  test('AS15: a backward wall jump: no pause, one ball', async () => {
    const t = setup();
    t.start(4000);
    t.clock.wall -= 3_600_000;
    await t.to(4000);
    assert.equal(t.drawer.drawn, 1);
    assert.deepEqual(t.rounds.pauses, []);
  });

  test('AS16: a 10-minute sleep counted by the monotonic clock pauses with no ball; a wall-only 10-minute jump gives no pause and no burst', async () => {
    const t = setup();
    t.start(4000);
    t.clock.wall += 600_000;
    await t.timers.fireLate(600_000);
    assert.deepEqual(t.causes(), ['auto_late_tick']);
    assert.equal(t.drawer.calls.length, 0);
    const u = setup();
    u.start(4000);
    u.clock.wall += 600_000;
    await u.beatsTo(12000);
    assert.deepEqual(u.drawer.committedAt, [4000, 8000, 12000], 'one ball per interval on the monotonic schedule');
    assert.deepEqual(u.rounds.pauses, []);
  });
});

describe('AutoDrawScheduler: heartbeats and the 30 s boundary', () => {
  test('AS17: heartbeats every 5 s for 10 minutes: no pause; draws on schedule', async () => {
    const t = setup();
    t.start(10000);
    await t.beatsTo(600_000);
    assert.deepEqual(t.rounds.pauses, []);
    assert.equal(t.drawer.drawn, 60);
    assert.ok(t.drawer.committedAt.every((at, i) => at === (i + 1) * 10000));
  });

  test('AS18: heartbeats stop for 25 s, then resume: no pause; the draws continued during the gap', async () => {
    const t = setup();
    t.start(4000);
    await t.beatsTo(10000);
    await t.to(35000); // no heartbeat from 10 000 to 35 000
    assert.deepEqual(t.drawer.committedAt.filter((at) => at > 10000 && at <= 35000), [12000, 16000, 20000, 24000, 28000, 32000]);
    t.beat();
    await t.beatsTo(60000);
    assert.deepEqual(t.rounds.pauses, []);
    assert.equal(t.drawer.drawn, 15);
  });

  test('AS19: boundary: age 29 999 ms at a check is healthy and draws', async () => {
    const t = setup();
    t.start(29999);
    await t.to(29999);
    assert.equal(t.drawer.drawn, 1);
    assert.deepEqual(t.rounds.pauses, []);
  });

  test('AS20: boundary: age exactly 30 000 ms is expired: auto_heartbeat_lost, no ball after', async () => {
    const t = setup();
    t.start(60000);
    await t.to(30000);
    assert.deepEqual(t.causes(), ['auto_heartbeat_lost']);
    await t.to(120_000);
    assert.equal(t.drawer.calls.length, 0);
    assert.deepEqual(t.s.status(R), { state: 'idle', reason: null });
  });

  test('AS21: interval 60 s: the deadline wake at newest + 30 000 fires independently of the draw due time and pauses', async () => {
    const t = setup();
    t.start(60000);
    await t.to(10000);
    t.beat();
    await t.to(30000);
    assert.deepEqual(t.rounds.pauses, []);
    assert.deepEqual(t.timers.ats(), [40000]);
    await t.to(40000);
    assert.deepEqual(t.causes(), ['auto_heartbeat_lost']);
    assert.equal(t.drawer.calls.length, 0);
  });

  test('AS22: simultaneous: a draw due at the instant of expiry: pause, no ball', async () => {
    const t = setup();
    t.start(30000);
    await t.to(30000);
    assert.deepEqual(t.causes(), ['auto_heartbeat_lost']);
    assert.equal(t.drawer.calls.length, 0);
  });

  test('AS23: a draw due 1 ms before expiry: that ball is drawn, then the pause at expiry', async () => {
    const t = setup();
    t.start(29999);
    await t.to(30000);
    assert.deepEqual(t.drawer.committedAt, [29999]);
    assert.deepEqual(t.causes(), ['auto_heartbeat_lost']);
  });

  test('AS24: a heartbeat handled before the expiry wake in the same millisecond keeps it healthy; next wake = newest + 30 000', async () => {
    const t = setup();
    t.start(60000);
    await t.to(29999);
    t.clock.mono = 30000;
    assert.equal(t.beat(), 'accepted');
    await t.to(30000);
    assert.deepEqual(t.rounds.pauses, []);
    assert.deepEqual(t.timers.ats(), [60000]);
  });

  test('AS25: a heartbeat after the expiry decision (pauseAuto pending) is not recorded; the pause commits', async () => {
    const t = setup();
    const g = gate();
    t.rounds.hold = g.p;
    t.start(60000);
    await t.to(30000);
    assert.equal(t.rounds.pauses.length, 1);
    assert.equal(t.beat(), 'not_armed');
    assert.equal(t.hb.newest(R), undefined);
    g.open();
    await settle();
    assert.equal(t.msgs('auto_draw_paused').length, 1);
    assert.deepEqual(t.timers.ats(), []);
  });

  test('AS26: a deadline wake that finds a newer heartbeat: no draw; re-armed at min(drawDue, newest + 30 000); no zero-length re-arm', async () => {
    const t = setup();
    t.start(60000);
    await t.to(20000);
    t.beat();
    const sets = t.timers.sets.length;
    await t.to(30000);
    assert.equal(t.drawer.calls.length, 0);
    assert.deepEqual(t.timers.ats(), [50000]);
    assert.equal(t.timers.sets.length, sets + 1, 'one new timer, 20 000 ms long');
    await t.to(49999);
    assert.equal(t.timers.sets.length, sets + 1);
  });

  test('AS27: a heartbeat flood never adds timers', async () => {
    const t = setup();
    t.start(4000);
    const sets = t.timers.sets.length;
    for (let i = 0; i < 300; i += 1) {
      t.clock.mono += 10;
      t.beat(fp(i + 1));
      t.beat(A);
    }
    assert.equal(t.timers.sets.length, sets);
    assert.equal(t.timers.pending.size, 1);
  });

  test('AS28: resume after a heartbeat pause: touch; the first ball exactly one interval later', async () => {
    const t = setup();
    t.start(60000);
    await t.to(30000);
    assert.deepEqual(t.causes(), ['auto_heartbeat_lost']);
    await t.to(45000);
    t.start(4000, 0); // the operator's resume
    await t.beatsTo(49000);
    assert.deepEqual(t.drawer.calls.map((c) => c.at), [49000]);
  });

  test('AS29: a deadline wake fired 2 001 ms late: auto_late_tick (the late check runs first); no ball', async () => {
    const t = setup();
    t.start(60000);
    await t.timers.fireLate(2001);
    assert.deepEqual(t.causes(), ['auto_late_tick']);
    assert.equal(t.drawer.calls.length, 0);
  });
});

describe('AutoDrawScheduler: commit-late (monotonic, E-7)', () => {
  test('AS30: drawNext resolves 5 001 ms after due: the ball is kept, auto_slow_draw, no further timer', async () => {
    const t = setup();
    t.drawer.afterCommitCheck = () => { t.clock.mono += 5001; };
    t.start(4000);
    await t.to(4000);
    assert.equal(t.drawer.drawn, 1);
    assert.deepEqual(t.causes(), ['auto_slow_draw']);
    assert.deepEqual(t.timers.ats(), []);
  });

  test('AS31: 4 999 ms: no pause; next = end + interval; a series of slow commits gives no burst', async () => {
    const t = setup();
    t.drawer.afterCommitCheck = () => { t.clock.mono += 4999; };
    t.start(4000);
    await t.beatsTo(40000);
    assert.deepEqual(t.drawer.calls.map((c) => c.at), [4000, 12999, 21998, 30997, 39996]);
    assert.deepEqual(t.rounds.pauses, []);
  });

  test('AS65: exact commit-late boundary: 4 999 and 5 000 ms keep drawing, 5 001 ms pauses once after the ball', async () => {
    for (const [delay, causes, next] of [[4999, [], [12999]], [5000, [], [13000]], [5001, ['auto_slow_draw'], []]] as const) {
      const t = setup();
      t.drawer.afterCommitCheck = () => { t.clock.mono += delay; };
      t.start(4000);
      await t.to(4000);
      assert.equal(t.drawer.drawn, 1, String(delay));
      assert.deepEqual(t.causes(), causes, String(delay));
      assert.deepEqual(t.timers.ats(), next, String(delay));
    }
  });
});

describe('AutoDrawScheduler: W1c winner detection', () => {
  test('AS-W1: the draw that detects a win ends the automatic drawing at once: no pause, even when it committed late; no further timer', async () => {
    for (const delay of [0, 5001]) {
      const t = setup();
      t.drawer.winOn = 2;
      t.drawer.afterCommitCheck = (n) => { if (n === 2) t.clock.mono += delay; };
      t.start(4000);
      await t.beatsTo(40000);
      assert.equal(t.drawer.drawn, 2, String(delay));
      assert.deepEqual(t.causes(), [], `${delay}: never auto_slow_draw: the round is win_pending, not drawing`);
      assert.deepEqual(t.rounds.pauses, [], String(delay));
      assert.deepEqual(t.timers.ats(), [], String(delay));
    }
  });
});

describe('AutoDrawScheduler: refusals and faults', () => {
  const refusedOnce = async (err: () => unknown) => {
    const t = setup();
    t.drawer.fail = err;
    t.start(4000);
    await t.beatsTo(4000);
    await t.beatsTo(30000);
    assert.equal(t.drawer.calls.length, 1, 'no retry');
    assert.deepEqual(t.timers.ats(), []);
    return t;
  };

  test('AS32: "not drawing": idle, no pause', async () => {
    const t = await refusedOnce(() => new DrawRoundNotDrawingError(R, 'paused'));
    assert.deepEqual(t.s.status(R), { state: 'idle', reason: null });
    assert.deepEqual(t.rounds.pauses, []);
  });

  test('AS33: "not found": idle, no pause', async () => {
    const t = await refusedOnce(() => new DrawRoundNotFoundError(R));
    assert.deepEqual(t.s.status(R), { state: 'idle', reason: null });
    assert.deepEqual(t.rounds.pauses, []);
  });

  test('AS34: a stale count in the scheduler\'s own call: auto_draw_failed, no retry', async () => {
    const t = setup();
    t.drawer.drawn = 3; // the scheduler expects 0
    t.start(4000, 0);
    await t.beatsTo(30000);
    assert.deepEqual(t.causes(), ['auto_draw_failed']);
    assert.equal(t.drawer.calls.length, 1);
  });

  test('AS35: a wrong mode in the scheduler\'s own call: auto_draw_failed', async () => {
    const t = await refusedOnce(() => new DrawModeError(R, 'manual-keyed'));
    assert.deepEqual(t.causes(), ['auto_draw_failed']);
  });

  test('AS36: "all balls drawn": all_balls_drawn, no pause', async () => {
    const t = await refusedOnce(() => new DrawExhaustedError(R));
    assert.deepEqual(t.s.status(R), { state: 'all_balls_drawn', reason: null });
    assert.deepEqual(t.rounds.pauses, []);
  });

  test('AS37: a database error: one auto_draw_failed, no retry', async () => {
    const t = await refusedOnce(() => new DrawRefusedError('XX000', null));
    assert.deepEqual(t.causes(), ['auto_draw_failed']);
    assert.equal(t.msgs('auto_draw_commit_unknown').length, 0, 'the commit was never authorized');
  });

  test('AS38: the write gate closed, generation unchanged, (a) before a wake and (b) during a draw: stopped / pause_failed, nothing else', async () => {
    for (const run of ['a', 'b'] as const) {
      const t = setup();
      t.start(4000);
      if (run === 'a') t.writeGate.open = false;
      else t.drawer.inTx = () => { t.writeGate.open = false; };
      await t.to(4000);
      assert.deepEqual(t.drawer.checks, run === 'a' ? [false] : [true, false], run);
      assert.deepEqual(t.s.status(R), { state: 'stopped', reason: 'pause_failed' }, run);
      assert.deepEqual(t.rounds.pauses, [], `${run}: no pauseAuto call`);
      assert.deepEqual(t.timers.ats(), [], run);
      assert.deepEqual([t.drawer.drawn, t.hub.wakes], [0, 0], run);
      assert.deepEqual(refusedLog(t), [{ roundId: R, fenceReason: 'none', classification: 'gate_closed' }], run);
      assert.equal(t.msgs('auto_draw_failed').length, 0, run);
    }
  });
});

describe('AutoDrawScheduler: concurrency', () => {
  test('AS39: disarm while drawNext is pending: the fence closes, rolled back unless COMMIT was already sent; no next timer', async () => {
    const t = setup();
    t.drawer.inTx = () => t.s.disarm(R);
    t.start(4000);
    await t.to(4000);
    assert.equal(t.drawer.drawn, 0, 'rolled back at the fence');
    assert.deepEqual(refusedLog(t), [{ roundId: R, fenceReason: 'generation', classification: 'generation_changed' }]);
    assert.deepEqual([t.timers.ats(), t.rounds.pauses], [[], []]);
    const u = setup();
    u.drawer.afterCommitCheck = () => u.s.disarm(R); // the COMMIT was already sent
    u.start(4000);
    await u.to(4000);
    assert.deepEqual([u.drawer.drawn, u.hub.wakes], [1, 1], 'the authorized ball stands');
    assert.deepEqual([u.timers.ats(), u.rounds.pauses], [[], []]);
  });

  test('AS40: disarm while pauseAuto is pending: no timer', async () => {
    const t = setup();
    const g = gate();
    t.rounds.hold = g.p;
    t.start(60000);
    await t.to(30000);
    t.s.disarm(R);
    g.open();
    await settle();
    assert.deepEqual(t.timers.ats(), []);
    assert.deepEqual(t.s.status(R), { state: 'idle', reason: null });
  });

  test('AS41: arming another round during an in-flight wake: the old wake sets no timer', async () => {
    const t = setup();
    t.drawer.inTx = (n) => { if (n === 1) t.start(4000, 0, R2); };
    t.start(4000, 0, R);
    await t.to(4000);
    assert.equal(t.drawer.drawn, 0, 'the old round\'s draw is refused by the generation at the fence');
    assert.deepEqual(t.timers.ats(), [8000], 'only the new round\'s timer');
    assert.deepEqual(t.s.status(R2), { state: 'running', reason: null });
    assert.deepEqual(t.rounds.pauses, []);
  });
});

describe('AutoDrawScheduler: context, stop, status', () => {
  test('AS42: arm() inside a session context: the wake, the draw and the pause run with no session', async () => {
    const t = setup();
    await sessionRun(FP_HTTP, async () => {
      assert.equal(currentSession()?.fp, FP_HTTP);
      t.start(4000);
      await t.to(4000);
      await t.to(40000);
    });
    assert.deepEqual(t.drawer.calls.map((c) => c.session), Array(7).fill(undefined), 'seven draws (4 000 to 28 000), none in the session');
    assert.deepEqual(t.rounds.pauses.map((p) => [p.cause, p.session]), [['auto_heartbeat_lost', undefined]]);
  });

  test('AS43: stop() is synchronous and idempotent', () => {
    const t = setup();
    t.start(4000);
    assert.equal(t.s.stop(), undefined);
    assert.doesNotThrow(() => t.s.stop());
    assert.deepEqual(t.timers.ats(), []);
    assert.deepEqual(t.s.status(R), { state: 'idle', reason: null });
  });

  test('AS44: a wake in flight at stop sets no timer', async () => {
    const t = setup();
    t.drawer.inTx = () => t.s.stop();
    t.start(4000);
    await t.to(4000);
    assert.deepEqual([t.drawer.drawn, t.hub.wakes], [0, 0]);
    assert.deepEqual([t.timers.ats(), t.rounds.pauses], [[], []]);
  });

  test('AS45: status values: running, stopped (pause_failed), all_balls_drawn, idle; an unknown round is idle', async () => {
    const t = setup();
    t.start(4000);
    assert.deepEqual(t.s.status(R), { state: 'running', reason: null });
    assert.deepEqual(t.s.status('round-x'), { state: 'idle', reason: null });
    t.s.disarm(R);
    assert.deepEqual(t.s.status(R), { state: 'idle', reason: null });
    const stopped = setup();
    stopped.rounds.fail = new Error('the database is down');
    stopped.start(60000);
    await stopped.to(30000);
    assert.deepEqual(stopped.s.status(R), { state: 'stopped', reason: 'pause_failed' });
    stopped.s.disarm(R); // the operator pauses the round
    assert.deepEqual(stopped.s.status(R), { state: 'idle', reason: null });
    const all = setup();
    all.drawer.drawn = 74;
    all.start(4000, 74);
    await all.to(4000);
    assert.deepEqual(all.s.status(R), { state: 'all_balls_drawn', reason: null });
    assert.deepEqual(Object.keys(all.s.status(R)).sort(), ['reason', 'state']);
  });

  test('AS46: the public API is exactly arm, disarm, stop, status', () => {
    assert.deepEqual(Object.getOwnPropertyNames(AutoDrawScheduler.prototype).sort(), ['arm', 'constructor', 'disarm', 'status', 'stop']);
    const t = setup();
    assert.deepEqual(Object.keys(t.s), []);
  });

  test('AS47: no hub subscriber is needed: a wake() stub and no SSE client', async () => {
    const t = setup();
    t.start(4000);
    await t.beatsTo(8000);
    assert.deepEqual([t.drawer.drawn, t.hub.wakes], [2, 2]);
    const src = readFileSync(new URL('../src/services/autoDrawScheduler.ts', import.meta.url), 'utf8');
    assert.ok(!/realtime\//.test(src), 'the scheduler imports nothing from the event hub');
  });

  test('AS48: log fields hold no token or secret', async () => {
    const scenarios: T[] = [];
    for (const make of [
      (t: T) => { t.drawer.fail = () => new WritesStoppedError(); },
      (t: T) => { t.drawer.inTx = () => { t.clock.mono = 30000; }; },
      (t: T) => { t.drawer.commitFail = () => new Error('Connection terminated unexpectedly'); },
      (t: T) => { t.rounds.fail = new Error('password authentication failed for user x'); t.drawer.fail = () => new DrawModeError(R, 'manual-keyed'); },
    ]) {
      const t = setup();
      make(t);
      t.start(25000);
      await t.to(40000);
      scenarios.push(t);
    }
    const ALLOWED = new Set(['roundId', 'cause', 'error', 'fenceReason', 'classification', 'seq', 'delayMs']);
    let count = 0;
    for (const t of scenarios) {
      for (const e of t.logs) {
        count += 1;
        for (const k of Object.keys(e.fields)) assert.ok(ALLOWED.has(k), `${e.msg} has field ${k}`);
        const text = JSON.stringify(e.fields);
        assert.ok(!text.includes(A) && !/Bearer|eyJ|password|secret/i.test(text), `${e.msg}: ${text}`);
      }
    }
    assert.ok(count >= 8, 'every scenario logged');
  });
});

describe('AutoDrawScheduler: boundary (B-1)', () => {
  test('AS49: boundary: age 30 001 ms is expired: auto_heartbeat_lost, no ball after', async () => {
    const t = setup();
    t.start(60000);
    await t.timers.fireLate(1);
    assert.deepEqual(t.causes(), ['auto_heartbeat_lost']);
    await t.to(120_000);
    assert.equal(t.drawer.calls.length, 0);
  });
});

describe('AutoDrawScheduler: draw versus expiry (E-14)', () => {
  test('AS50: the pool connection is delayed past the expiry: the draw runs, the fence refuses before COMMIT; no ball; one auto_heartbeat_lost', async () => {
    const pg = new FakePg();
    const g = gate();
    pg.connectHold = g.p;
    const t = setup({ drawer: realDrawer(pg) });
    t.start(25000);
    await t.to(25000);
    await t.to(30000); // the watch decides the expiry while the draw waits for its connection
    assert.deepEqual(t.causes(), ['auto_heartbeat_lost']);
    g.open();
    await settle();
    assert.deepEqual(pg.draws, []);
    assert.ok(pg.log.includes('1: ROLLBACK') && !pg.log.includes('1: COMMIT'), 'rolled back, never committed');
    assert.ok(pg.log.includes('1: INSERT INTO'), 'the draw did run its statements');
    assert.deepEqual(refusedLog(t), [{ roundId: R, fenceReason: 'generation', classification: 'generation_changed' }]);
    assert.deepEqual(t.causes(), ['auto_heartbeat_lost']);
  });

  test('AS51: the round lock is delayed past the expiry: the same', async () => {
    const pg = new FakePg();
    const g = gate();
    pg.holds.push({ re: /FOR UPDATE/, p: g.p });
    const t = setup({ drawer: realDrawer(pg) });
    t.start(25000);
    await t.to(30000);
    assert.deepEqual(t.causes(), ['auto_heartbeat_lost']);
    g.open();
    await settle();
    assert.deepEqual(pg.draws, []);
    assert.ok(pg.log.includes('1: ROLLBACK') && !pg.log.includes('1: COMMIT'));
    assert.deepEqual(pg.released, [false], 'the connection went back to the pool');
    assert.equal(t.msgs('auto_draw_failed').length, 0);
  });

  test('AS52: the expiry watch fires during an in-flight draw: disarm and pauseAuto at once; the fence fails; one pause, never auto_draw_failed', async () => {
    const t = setup();
    const g = gate();
    t.drawer.inTx = () => g.p;
    t.start(25000);
    await t.to(30000);
    assert.deepEqual(t.causes(), ['auto_heartbeat_lost'], 'the pause started while the draw is still in flight');
    assert.equal(t.hb.isArmed(R), false);
    g.open();
    await settle();
    assert.equal(t.drawer.drawn, 0);
    assert.deepEqual(t.causes(), ['auto_heartbeat_lost']);
    assert.equal(t.msgs('auto_draw_failed').length, 0);
  });

  test('AS53: the watch is delayed and the fence sees age >= 30 000 first: the fence makes the expiry decision; one refusal log; one pause', async () => {
    const t = setup();
    t.drawer.inTx = () => { t.clock.mono = 30000; }; // an event-loop stall: the watch has not fired
    t.start(25000);
    await t.to(25000);
    assert.equal(t.drawer.drawn, 0);
    assert.deepEqual(refusedLog(t), [{ roundId: R, fenceReason: 'expired', classification: 'generation_changed' }]);
    assert.deepEqual(t.causes(), ['auto_heartbeat_lost']);
    await t.to(60000);
    assert.deepEqual(t.causes(), ['auto_heartbeat_lost'], 'the delayed watch does nothing');
    assert.equal(t.drawer.calls.length, 1);
  });

  test('AS54: a heartbeat accepted during the in-flight draw: the fence stays open, the ball commits, the watch moves', async () => {
    const t = setup();
    const g = gate();
    t.drawer.inTx = () => g.p;
    t.start(27000);
    await t.to(28000);
    t.beat();
    await t.to(30000);
    assert.deepEqual(t.rounds.pauses, []);
    assert.deepEqual(t.timers.ats(), [58000], 'the watch was set again for newest + 30 000');
    await t.to(31000);
    g.open(); // 4 000 ms after due: within the commit-late limit
    await settle();
    assert.equal(t.drawer.drawn, 1);
    assert.deepEqual(t.rounds.pauses, []);
    assert.deepEqual(t.timers.ats(), [58000], 'next wake: min(31 000 + 27 000, 28 000 + 30 000)');
  });

  test('AS55: a write refusal is classified by cause, generation first', async () => {
    const gen = setup();
    gen.drawer.inTx = () => gen.s.disarm(R);
    gen.start(4000);
    await gen.to(4000);
    assert.equal(refusedLog(gen)[0]?.['classification'], 'generation_changed');
    assert.deepEqual([gen.rounds.pauses, gen.msgs('auto_draw_failed')], [[], []], 'generation changed: nothing more');
    const closed = setup();
    closed.drawer.inTx = () => { closed.writeGate.open = false; };
    closed.start(4000);
    await closed.to(4000);
    assert.equal(refusedLog(closed)[0]?.['classification'], 'gate_closed');
    assert.deepEqual(closed.s.status(R), { state: 'stopped', reason: 'pause_failed' });
    assert.deepEqual(closed.rounds.pauses, [], 'no auto_heartbeat_lost, no pause attempted');
    const odd = setup();
    odd.drawer.fail = () => new WritesStoppedError();
    odd.start(4000);
    await odd.to(4000);
    assert.equal(refusedLog(odd)[0]?.['classification'], 'unexplained');
    assert.deepEqual(odd.causes(), ['auto_draw_failed']);
  });

  test('AS56: a stale wake\'s transaction (disarm and re-arm of the same round during its draw) is rolled back; the new timer is unaffected', async () => {
    const t = setup();
    t.drawer.inTx = (n) => {
      if (n !== 1) return;
      t.s.disarm(R);
      t.start(4000);
    };
    t.start(4000);
    await t.to(4000);
    assert.equal(t.drawer.drawn, 0);
    assert.deepEqual(refusedLog(t), [{ roundId: R, fenceReason: 'generation', classification: 'generation_changed' }]);
    assert.deepEqual(t.timers.ats(), [8000]);
    await t.beatsTo(8000);
    assert.equal(t.drawer.drawn, 1, 'the new generation draws with expectedDrawCount 0');
    assert.deepEqual(t.rounds.pauses, []);
  });

  test('AS57: wiring: the scheduler\'s DrawService uses the fenced unit of work and pauseAuto the plain one; a closed fence never refuses a pause', async () => {
    const solo = new FakePg();
    const factory = fencedDrawer({ pool: solo, auditSecret: SECRET, db: solo });
    await assert.rejects(factory(() => false).drawNext({ roundId: R, actorId: AUTO_DRAW_ACTOR, expectedDrawCount: 0 }), WritesStoppedError);
    assert.equal(solo.connections, 0, 'the fenced unit of work asks the given gate before taking a connection');
    await assert.rejects(factory(() => true).drawNext({ roundId: R, actorId: AUTO_DRAW_ACTOR, expectedDrawCount: 0 }), DrawRoundNotFoundError);
    assert.equal(solo.connections, 1, 'with the gate open it runs (the scripted pool has no round)');

    const pg = new FakePg();
    const g = gate();
    pg.holds.push({ re: /FOR UPDATE/, p: g.p }); // the draw holds the round lock
    const t = setup({ drawer: realDrawer(pg), rounds: realRounds(pg) });
    t.start(25000);
    await t.to(30000);
    g.open();
    await settle();
    assert.deepEqual(pg.draws, [], 'the draw was refused at its fence');
    assert.deepEqual(pg.transitions, ['auto_heartbeat_lost'], 'the pause committed on the plain unit of work');
    assert.deepEqual(pg.audits.map((a) => [a.action, a.actorId, (a.payload as Record<string, unknown>)['cause']]), [['round.paused', AUTO_DRAW_ACTOR, 'auto_heartbeat_lost']]);
    assert.equal(t.msgs('auto_draw_paused').length, 1);
  });

  test('AS58: the draw fails with a database error after the expiry decision: no auto_draw_failed; the heartbeat pause is the only pause', async () => {
    const t = setup();
    const g = gate();
    t.drawer.inTx = () => g.p;
    t.start(25000);
    await t.to(30000);
    t.drawer.fail = () => new DrawRefusedError('XX000', null);
    g.open();
    await settle();
    assert.deepEqual(t.causes(), ['auto_heartbeat_lost']);
    assert.equal(t.msgs('auto_draw_failed').length, 0);
  });

  test('AS59: the pause fails after a fenced rollback: stopped / pause_failed; the fence stays closed; no later ball', async () => {
    const t = setup();
    const g = gate();
    t.drawer.inTx = () => g.p;
    t.rounds.fail = new Error('the database is down');
    t.start(25000);
    await t.to(30000);
    g.open();
    await settle();
    assert.deepEqual(t.s.status(R), { state: 'stopped', reason: 'pause_failed' });
    assert.equal(t.drawer.drawn, 0);
    await t.to(120_000);
    assert.equal(t.drawer.calls.length, 1);
    assert.deepEqual(t.timers.ats(), []);
  });

  test('AS60: a commit acknowledged after the expiry instant is logged; a broken connection during COMMIT is logged as unknown', async () => {
    const t = setup();
    t.drawer.afterCommitCheck = () => { t.clock.mono = 30500; }; // authorized at 26 000 (age 26 000), acknowledged at 30 500
    t.start(26000);
    await t.to(30500);
    assert.equal(t.drawer.drawn, 1, 'the authorized ball stands');
    assert.deepEqual(t.msgs('auto_draw_commit_ack_late').map((l) => l.fields), [{ roundId: R, seq: 1, delayMs: 500 }]);
    assert.deepEqual(t.causes(), ['auto_heartbeat_lost'], 'the pause follows the ball');
    for (const [err, unknown] of [
      [() => new Error('Connection terminated unexpectedly'), true],
      [() => new DrawRefusedError('08006', null), true],
      [() => new DrawRefusedError('23514', 'physical_draws_audit_ck'), false],
    ] as const) {
      const u = setup();
      u.drawer.commitFail = err;
      u.start(4000);
      await u.to(4000);
      assert.deepEqual(u.msgs('auto_draw_commit_unknown').map((l) => l.fields), unknown ? [{ roundId: R }] : [], String(err()));
      assert.deepEqual(u.causes(), ['auto_draw_failed'], 'no result assumed: the pause reads the true state under the lock');
    }
  });
});

describe('AutoDrawScheduler: wall-clock jumps (B-2, I14)', () => {
  test('AS61: a forward wall jump of +10 min, heartbeats continuing: no pause of any cause; draws on the monotonic schedule', async () => {
    const t = setup();
    t.start(10000);
    await t.beatsTo(20000);
    t.clock.wall += 600_000;
    await t.beatsTo(120_000);
    assert.deepEqual(t.rounds.pauses, []);
    assert.equal(t.drawer.drawn, 12);
    assert.ok(t.drawer.committedAt.every((at, i) => at === (i + 1) * 10000));
  });

  test('AS62: a backward wall jump of -10 min after the last heartbeat: expired at exactly monotonic 30 000; 29 999 still healthy', async () => {
    const t = setup();
    t.start(60000);
    t.clock.wall -= 600_000;
    await t.to(29999);
    assert.deepEqual([t.rounds.pauses, t.s.status(R)], [[], { state: 'running', reason: null }]);
    await t.to(30000);
    assert.deepEqual(t.causes(), ['auto_heartbeat_lost']);
  });

  test('AS63: wall jumps during an in-flight draw: the fence depends only on the monotonic age', async () => {
    for (const jump of [600_000, -600_000]) {
      const ok = setup();
      ok.drawer.inTx = () => { ok.clock.wall += jump; ok.clock.mono += 1000; };
      ok.start(25000);
      await ok.to(25000);
      assert.equal(ok.drawer.drawn, 1, `${jump}: healthy, committed`);
      assert.deepEqual(ok.rounds.pauses, [], `${jump}: never auto_slow_draw`);
      const late = setup();
      late.drawer.inTx = () => { late.clock.wall += jump; late.clock.mono = 30000; };
      late.start(25000);
      await late.to(25000);
      assert.equal(late.drawer.drawn, 0, `${jump}: rolled back`);
      assert.deepEqual(late.causes(), ['auto_heartbeat_lost'], String(jump));
    }
  });

  test('AS64: log lines carry the wall-clock time stamp; every age, deadline and delay in them is monotonic; no decision reads the wall clock', async () => {
    const t = setup();
    t.drawer.afterCommitCheck = () => {
      t.clock.mono = 30500;
      t.clock.wall += 3_600_000; // the wall jumps an hour during the COMMIT
    };
    t.start(26000);
    await t.to(30500);
    const late = t.msgs('auto_draw_commit_ack_late')[0]!;
    assert.equal(late.fields['delayMs'], 500, 'monotonic delay, not the hour');
    assert.equal(late.at.getTime(), t.clock.wall);
    assert.ok(t.logs.every((l) => l.at instanceof Date));
    assert.equal(t.drawer.wallReadsInChecks, 0, 'the fence never read the wall clock');
    const u = setup();
    u.drawer.inTx = () => { u.clock.mono = 30000; }; // the fence makes the expiry decision
    u.start(25000);
    await u.to(25000);
    assert.equal(u.drawer.wallReadsInChecks, 0, 'the expiry decision never read the wall clock');
    assert.equal(u.clock.wallReads, u.logs.length, 'the wall clock is read once per log line and nowhere else');
  });
});

describe('AutoDrawScheduler: write refusals (I16)', () => {
  test('AS66: a fence refusal by expiry, then a heartbeat before the wake continues: 409-style not_armed; one refusal log; one pause; no ball', async () => {
    const t = setup();
    const records: string[] = [];
    t.drawer.inTx = () => { t.clock.mono = 30000; };
    t.drawer.afterRefusal = () => { records.push(t.beat()); };
    t.start(25000);
    await t.to(25000);
    assert.deepEqual(records, ['not_armed'], 'the heartbeat route answers 409 round_not_drawing and records nothing');
    assert.equal(t.hb.newest(R), undefined);
    assert.deepEqual(refusedLog(t), [{ roundId: R, fenceReason: 'expired', classification: 'generation_changed' }]);
    assert.deepEqual(t.causes(), ['auto_heartbeat_lost']);
    assert.equal(t.drawer.drawn, 0);
  });

  test('AS67: stop() (shutdown) during an in-flight draw: refused by generation, no ball, no pause; the round stays drawing', async () => {
    const t = setup();
    t.drawer.inTx = () => t.s.stop();
    t.start(4000);
    await t.to(4000);
    assert.equal(t.drawer.drawn, 0);
    assert.deepEqual(refusedLog(t), [{ roundId: R, fenceReason: 'generation', classification: 'generation_changed' }]);
    assert.deepEqual(t.rounds.pauses, [], 'no pauseAuto: recovery at the next start pauses the round');
    assert.equal(t.msgs('auto_draw_failed').length, 0);
  });

  test('AS68: an unexplained write refusal: one refusal log (none, unexplained), then disarm, one auto_draw_failed and one unexplained log', async () => {
    const t = setup();
    t.drawer.fail = () => new WritesStoppedError(); // gate open, generation current, armed, healthy: no fence reason recorded
    t.start(4000);
    await t.beatsTo(4000);
    assert.deepEqual(refusedLog(t), [{ roundId: R, fenceReason: 'none', classification: 'unexplained' }]);
    assert.deepEqual(t.causes(), ['auto_draw_failed']);
    assert.deepEqual(t.msgs('auto_draw_refusal_unexplained').map((l) => l.fields), [{ roundId: R }]);
    assert.equal(t.hb.isArmed(R), false);
    const first = t.logs.findIndex((l) => l.msg === 'auto_draw_write_refused');
    assert.ok(first < t.logs.findIndex((l) => l.msg === 'auto_draw_refusal_unexplained'), 'the refusal is logged first');
  });

  test('AS69: instance-lock loss with the lifecycle wired as in startServer: stop runs first; the draw is refused; nothing more', async () => {
    const t = setup();
    const exits: number[] = [];
    const lifecycle = createLifecycle({ exit: (c) => { exits.push(c); }, logger: { info: () => {}, error: () => {} } });
    const stopped: string[] = [];
    lifecycle.add('postgres', async () => { stopped.push('postgres'); });
    lifecycle.add('automatic drawing', async () => { t.s.stop(); stopped.push('automatic drawing'); }); // registered last: runs first
    const onLost = () => {
      t.writeGate.open = false; // the instance lock's write gate closes
      void lifecycle.shutdown('instance lock lost', 1);
    };
    t.drawer.inTx = () => {
      onLost();
      assert.deepEqual(stopped, ['automatic drawing'], 'scheduler.stop() ran synchronously, before any other step');
    };
    t.start(4000);
    await t.to(4000);
    assert.deepEqual(t.drawer.checks, [true, false], 'refused at the commit fence');
    assert.equal(t.drawer.drawn, 0);
    assert.deepEqual(refusedLog(t), [{ roundId: R, fenceReason: 'none', classification: 'generation_changed' }]);
    assert.deepEqual([t.rounds.pauses, t.timers.ats()], [[], []]);
    assert.deepEqual(t.s.status(R), { state: 'idle', reason: null }, 'no status set after stop()');
    await settle();
    assert.deepEqual([stopped, exits], [['automatic drawing', 'postgres'], [1]]);
  });

  test('AS70: the age reaches 30 000 ms after the wake\'s check, (a) before the first fence check, (b) after the connection was taken', async () => {
    for (const run of ['a', 'b'] as const) {
      const pg = new FakePg();
      let calls = 0;
      let t: T | null = null;
      const stallAt = run === 'a' ? 1 : 2;
      t = setup({ drawer: realDrawer(pg, (wa) => () => {
        calls += 1;
        if (calls === stallAt) t!.clock.mono = 30000;
        return wa();
      }) });
      t.start(25000);
      await t.to(25000);
      if (run === 'a') assert.equal(pg.connections, 0, 'a: WritesStoppedError before pool.connect()');
      else {
        assert.ok(pg.log.includes('1: ROLLBACK') && !pg.log.includes('1: COMMIT'), 'b: rolled back before COMMIT');
        assert.deepEqual(pg.released, [false], 'b: the connection was released');
      }
      assert.deepEqual(pg.draws, [], run);
      assert.deepEqual(refusedLog(t), [{ roundId: R, fenceReason: 'expired', classification: 'generation_changed' }], run);
      assert.deepEqual(t.causes(), ['auto_heartbeat_lost'], run);
    }
  });

  test('AS71: an unexplained refusal (not_in_flight) whose wake resumes after an operator pause: one log, written first; nothing more from the wake', async () => {
    const t = setup();
    const g = gate();
    t.drawer.inTx = () => { t.drawer.wa(); }; // an extra fence check: the draw's own commit check then finds it past authorization
    t.drawer.afterRefusal = () => g.p;
    t.start(4000);
    await t.to(4000);
    assert.equal(t.msgs('auto_draw_write_refused').length, 0, 'the wake has not resumed yet');
    t.s.disarm(R); // the operator's pause committed
    g.open();
    await settle();
    assert.deepEqual(refusedLog(t), [{ roundId: R, fenceReason: 'not_in_flight', classification: 'generation_changed' }]);
    assert.equal(t.logs.length, 1, 'nothing else was logged');
    assert.deepEqual([t.rounds.pauses, t.timers.ats(), t.s.status(R)], [[], [], { state: 'idle', reason: null }]);
    assert.ok(!JSON.stringify(t.logs).includes(A));
  });
});
