// Automatic drawing (P5-E, plan §3, §5 and §6): the only timer that draws a ball. One scheduler per process, at most one armed round.
//
// Public API: arm, disarm, stop, status. Routes call arm (and AutoDrawHeartbeats.touch) after a committed start or resume, and disarm
// after a committed pause or cancel. Nothing else reaches the scheduler: a route never sees its pauses or its errors (E-10).
//
// One timer, two deadlines. A single chained timer (never an interval) wakes at min(drawDue, newest heartbeat + HEARTBEAT_GRACE_MS).
// Heartbeats never touch it. The next timer is set only after the current wake has finished, so wakes never overlap; a wake that
// fires while a draw is still in flight waits for it. While a draw is in flight a second timer, the expiry watch, waits for
// newest + HEARTBEAT_GRACE_MS and can decide the expiry during the draw.
//
// Wake order (each failure ends the wake):
//   1. stale generation: return
//   2. late by more than LATE_TOLERANCE_MS: disarm, pauseAuto('auto_late_tick'), no ball
//   3. heartbeat age >= HEARTBEAT_GRACE_MS: disarm, pauseAuto('auto_heartbeat_lost'), no ball (expiry wins over an equal draw due time)
//   4. draw not yet due: set the next wake
//   5. drawNext as AUTO_DRAW_ACTOR with expectedDrawCount, on the fenced unit of work:
//        accepted          hub.wake(); more than LATE_TOLERANCE_MS + DRAW_BUDGET_MS late at commit: disarm, pauseAuto('auto_slow_draw')
//                          (the ball stands); 75 drawn: all_balls_drawn; otherwise next due = end of this draw + interval
//        not drawing / not found   disarm, idle
//        all balls drawn           disarm, all_balls_drawn
//        write refusal     logged first (auto_draw_write_refused), then classified generation first: generation changed: nothing
//                          more; write gate closed: stopped (pause_failed), no pause attempted; otherwise one auto_draw_failed
//        anything else     generation unchanged: disarm, one pauseAuto('auto_draw_failed'), no retry; changed: nothing more
//   6. a pause that fails, or cannot be tried because the write gate is closed: stopped (pause_failed). The round stays drawing with
//      no timer, so nothing draws; an operator pause or the next start's recovery pauses it. A pause refused because the round is no
//      longer drawing is not a failure.
//
// The draw fence (§5.1, E-14). The draws run on a unit of work of their own whose writesAllowed is the write gate AND fenceOpen().
// The frozen UnitOfWork asks it twice per draw: before a connection is taken, and inside the transaction, holding the round lock,
// right before COMMIT. fenceOpen() is synchronous and checks, in order: the draw is in flight (between its start and its commit
// authorization), its generation is current, its round is armed, the monotonic heartbeat age is below HEARTBEAT_GRACE_MS. The first
// failed condition is recorded for the draw. A failed age check IS the expiry decision: in the same step it disarms and queues one
// pauseAuto('auto_heartbeat_lost'). A draw is therefore AUTHORIZED to commit only while the heartbeat is valid; PostgreSQL may still
// complete a COMMIT already sent after the boundary (Option B, §5.2): such a ball stands, and a late acknowledgement is logged.
//
// Generation. Every arm, disarm (the expiry decision included) and stop adds one. A wake, a watch and a fence check compare the value
// they captured with the current one before each step and after each await, so an older decision is never applied, and a stale
// wake's transaction cannot pass the fence either.
//
// Clocks. Every age, deadline, lateness and delay is monotonic (performance.now() by default; decisions B-2 and I14). The wall clock
// is read only for the time stamp of a log line, never by a decision. Log lines carry the round id, causes, reasons and monotonic
// numbers only: never a token, a fingerprint or a secret.
//
// Context. Every timer callback runs in an AsyncResource captured when the scheduler is built at boot, so a wake never inherits the
// session context of the HTTP request that armed it: the draw and the pause run on system units of work (no session).
import { AsyncResource } from 'node:async_hooks';
import { performance } from 'node:perf_hooks';
import { BALL_COUNT } from '../domain/draw.ts';
import { AUTO_DRAW_ACTOR, type AutoPauseCause } from '../domain/roundHistory.ts';
import { SETTING_RULES } from '../domain/settings.ts';
import type { SqlPool, SqlQueryable } from '../db/pgTypes.ts';
import { UnitOfWork, WritesStoppedError, commitRejectionKeepsConnection } from '../db/unitOfWork.ts';
import { log as defaultLog, type LogLevel } from '../lib/log.ts';
import { HEARTBEAT_GRACE_MS, type AutoDrawHeartbeats } from './autoDrawHeartbeats.ts';
import { DrawRefusedError, DrawService, DrawServiceError, type DrawResult } from './drawService.ts';
import { RoundNotFoundError, RoundTransitionError, type RoundService } from './roundService.ts';

export const LATE_TOLERANCE_MS = 2_000;
export const DRAW_BUDGET_MS = 3_000;
export const AUTO_INTERVAL_MIN_MS = SETTING_RULES.auto_draw_interval_ms.min; // 1 000, copied at start by migration 0009
export const AUTO_INTERVAL_MAX_MS = SETTING_RULES.auto_draw_interval_ms.max; // 60 000

export type AutoDrawState = 'running' | 'stopped' | 'all_balls_drawn' | 'idle';
export type AutoDrawStopReason = 'pause_failed';
export interface AutoDrawStatus {
  readonly state: AutoDrawState;
  readonly reason: AutoDrawStopReason | null;
}
export type FenceReason = 'not_in_flight' | 'generation' | 'not_armed' | 'expired';
export type WriteRefusalClass = 'generation_changed' | 'gate_closed' | 'unexplained';

// The draw the scheduler makes: DrawService.drawNext on the fenced unit of work.
export interface AutoDrawer {
  drawNext(cmd: { readonly roundId: string; readonly actorId: string; readonly expectedDrawCount: number }): Promise<DrawResult>;
}
// Builds the drawer on a unit of work whose writesAllowed is the one given (the write gate and the fence). Called once.
export type AutoDrawerFactory = (writesAllowed: () => boolean) => AutoDrawer;

// The production drawer (§5.1, mechanism 3): a separate system UnitOfWork on the same pool and audit secret, with no session, used
// for scheduler draws only. The scheduler's pauses stay on the plain system unit of work, so the fence can never refuse a pause.
export function fencedDrawer(opts: { readonly pool: SqlPool; readonly auditSecret: string; readonly db: SqlQueryable }): AutoDrawerFactory {
  return (writesAllowed) => new DrawService({ uow: new UnitOfWork({ pool: opts.pool, auditSecret: opts.auditSecret, writesAllowed }), db: opts.db });
}

export interface SchedulerTimers {
  set(fn: () => void, ms: number): unknown;
  clear(handle: unknown): void;
}

export interface SchedulerLogEntry {
  readonly level: LogLevel;
  readonly msg: string;
  readonly fields: Readonly<Record<string, unknown>>;
  readonly at: Date; // wall clock, for people only
}

export interface AutoDrawSchedulerOptions {
  readonly heartbeats: AutoDrawHeartbeats;
  readonly drawer: AutoDrawerFactory;
  readonly rounds: Pick<RoundService, 'pauseAuto'>; // RoundService on the plain system unit of work (pg.uow)
  readonly writesAllowed: () => boolean; // the write gate (pg.writesAllowed): false once the instance lock is lost
  readonly hub: { wake(): void };
  readonly monotonic?: () => number; // default performance.now()
  readonly wall?: () => Date; // log time stamps only; default new Date()
  readonly timers?: SchedulerTimers; // default setTimeout / clearTimeout
  readonly log?: (entry: SchedulerLogEntry) => void; // default src/lib/log.ts (its own time stamp)
}

export type AutoDrawSchedulerErrorCode = 'invalid_arm' | 'stopped';

export class AutoDrawSchedulerError extends Error {
  readonly code: AutoDrawSchedulerErrorCode;
  constructor(code: AutoDrawSchedulerErrorCode, message: string) {
    super(message);
    this.name = 'AutoDrawSchedulerError';
    this.code = code;
  }
}

interface Armed {
  readonly roundId: string;
  readonly intervalMs: number;
  readonly armedAt: number;
  expected: number; // expectedDrawCount of the next draw
  drawDue: number; // monotonic
  wakeAt: number; // monotonic: the instant the current timer was set for
}

interface Flight {
  readonly gen: number;
  readonly roundId: string;
  checks: number; // fence checks so far: 1 before the connection, 2 right before COMMIT
  reason: FenceReason | null; // the first failed condition
  expiryAt: number | null; // newest + HEARTBEAT_GRACE_MS when the commit was authorized
  watch: unknown;
}

const IDLE: AutoDrawStatus = Object.freeze({ state: 'idle', reason: null });
const RUNNING: AutoDrawStatus = Object.freeze({ state: 'running', reason: null });
const ROUND_ID_RE = /^[A-Za-z0-9_.:-]{1,64}$/;

const defaultTimers: SchedulerTimers = {
  set: (fn, ms) => setTimeout(fn, ms),
  clear: (h) => clearTimeout(h as ReturnType<typeof setTimeout>),
};

const errorName = (err: unknown): string => (err instanceof DrawServiceError ? err.code : err instanceof Error ? err.name : 'unknown');

// After the commit was authorized the only step left is COMMIT. Its failure leaves the outcome unknown unless PostgreSQL answered
// with a rejection (the same rule that decides whether UnitOfWork keeps the connection).
function commitOutcomeUnknown(err: unknown): boolean {
  if (err instanceof DrawRefusedError) return !commitRejectionKeepsConnection({ code: err.sqlState });
  return !(err instanceof DrawServiceError);
}

export class AutoDrawScheduler {
  readonly #hb: AutoDrawHeartbeats;
  readonly #drawer: AutoDrawer;
  readonly #rounds: Pick<RoundService, 'pauseAuto'>;
  readonly #gate: () => boolean;
  readonly #hub: { wake(): void };
  readonly #now: () => number;
  readonly #wall: () => Date;
  readonly #timers: SchedulerTimers;
  readonly #log: (entry: SchedulerLogEntry) => void;
  readonly #scope: AsyncResource;
  #gen = 0;
  #stopped = false;
  #armed: Armed | null = null;
  #timer: unknown = null;
  #flight: Flight | null = null;
  #deferred: number | null = null; // the generation of a wake that fired while a draw was in flight
  #ended: { readonly roundId: string; readonly status: AutoDrawStatus } | null = null;

  constructor(opts: AutoDrawSchedulerOptions) {
    this.#hb = opts.heartbeats;
    this.#rounds = opts.rounds;
    this.#gate = opts.writesAllowed;
    this.#hub = opts.hub;
    this.#now = opts.monotonic ?? (() => performance.now());
    this.#wall = opts.wall ?? (() => new Date());
    this.#timers = opts.timers ?? defaultTimers;
    this.#log = opts.log ?? ((e) => defaultLog[e.level](e.msg, { ...e.fields }));
    this.#scope = new AsyncResource('AutoDrawScheduler'); // built at boot: no session context
    // The gate first: once it is closed the fence is not asked, so it records nothing (I16).
    this.#drawer = opts.drawer(() => this.#gate() && this.#fenceOpen());
  }

  // A committed start or resume of an auto round. Arming disarms whatever was armed (another round, or this one). The first ball is
  // due one full interval later. Refused after stop(), and for an interval outside 1 000 to 60 000 ms or a draw count outside 0 to 75.
  arm(roundId: string, intervalMs: number, drawnCount: number): void {
    if (this.#stopped) throw new AutoDrawSchedulerError('stopped', 'automatic drawing has stopped: the server is shutting down');
    if (typeof roundId !== 'string' || !ROUND_ID_RE.test(roundId)) throw new AutoDrawSchedulerError('invalid_arm', 'round id must be 1 to 64 characters: letters, digits, _ . : -');
    if (!Number.isInteger(intervalMs) || intervalMs < AUTO_INTERVAL_MIN_MS || intervalMs > AUTO_INTERVAL_MAX_MS) {
      throw new AutoDrawSchedulerError('invalid_arm', `the draw interval must be a whole number from ${AUTO_INTERVAL_MIN_MS} to ${AUTO_INTERVAL_MAX_MS} ms`);
    }
    if (!Number.isInteger(drawnCount) || drawnCount < 0 || drawnCount > BALL_COUNT) {
      throw new AutoDrawSchedulerError('invalid_arm', `the draw count must be a whole number from 0 to ${BALL_COUNT}`);
    }
    this.#disarm();
    const now = this.#now();
    this.#hb.open(roundId);
    this.#ended = null;
    this.#armed = { roundId, intervalMs, armedAt: now, expected: drawnCount, drawDue: now + intervalMs, wakeAt: now };
    this.#schedule();
  }

  // A committed operator pause or cancel. Only the round that is armed is disarmed; the heartbeats of the round are dropped anyway.
  disarm(roundId: string): void {
    if (this.#armed !== null && this.#armed.roundId === roundId) this.#disarm();
    else this.#hb.clear(roundId);
    if (this.#ended !== null && this.#ended.roundId === roundId) this.#ended = null;
  }

  // Shutdown (the first stop step, also on instance-lock loss). Synchronous and idempotent. The round stays drawing; the next start's
  // recovery pauses it. Nothing is armed again in this process.
  stop(): void {
    if (this.#stopped) return;
    this.#stopped = true;
    this.#disarm();
    this.#deferred = null;
  }

  status(roundId: string): AutoDrawStatus {
    if (this.#armed !== null && this.#armed.roundId === roundId) return RUNNING;
    if (this.#ended !== null && this.#ended.roundId === roundId) return this.#ended.status;
    return IDLE;
  }

  // ---------------------------------------------------------------- internals

  // generation + 1, no timer, no watch, the armed round's heartbeats dropped. Every caller decides the status itself.
  #disarm(): void {
    this.#gen += 1;
    if (this.#timer !== null) this.#timers.clear(this.#timer);
    this.#timer = null;
    if (this.#flight !== null) this.#clearWatch(this.#flight);
    if (this.#armed !== null) this.#hb.clear(this.#armed.roundId);
    this.#armed = null;
  }

  #schedule(): void {
    const a = this.#armed;
    if (a === null) return;
    const now = this.#now();
    const deadline = (this.#hb.newest(a.roundId) ?? a.armedAt) + HEARTBEAT_GRACE_MS;
    a.wakeAt = Math.min(a.drawDue, deadline);
    const gen = this.#gen;
    this.#timer = this.#timers.set(this.#scope.bind(() => {
      this.#timer = null;
      void this.#wake(gen);
    }), Math.max(0, Math.ceil(a.wakeAt - now)));
  }

  #expired(roundId: string, now: number): boolean {
    const newest = this.#hb.newest(roundId);
    return newest === undefined || now - newest >= HEARTBEAT_GRACE_MS;
  }

  async #wake(gen: number): Promise<void> {
    if (gen !== this.#gen || this.#armed === null) return; // 1.
    if (this.#flight !== null) { // one wake at a time: this one runs when the draw in flight has settled
      this.#deferred = gen;
      return;
    }
    const a = this.#armed;
    const now = this.#now();
    this.#hb.prune(now);
    if (now - a.wakeAt > LATE_TOLERANCE_MS) return this.#decidePause(a.roundId, 'auto_late_tick'); // 2.
    if (this.#expired(a.roundId, now)) return this.#decidePause(a.roundId, 'auto_heartbeat_lost'); // 3.
    if (now < a.drawDue) return this.#schedule(); // 4.
    try {
      await this.#draw(a, gen); // 5.
    } catch (err) {
      this.#emit('error', 'auto_draw_wake_error', { roundId: a.roundId, error: errorName(err) });
      if (gen === this.#gen) this.#decidePause(a.roundId, 'auto_draw_failed');
    }
  }

  async #draw(a: Armed, gen: number): Promise<void> {
    const flight: Flight = { gen, roundId: a.roundId, checks: 0, reason: null, expiryAt: null, watch: null };
    this.#flight = flight;
    this.#setWatch(flight);
    let result: DrawResult | null = null;
    let failure: unknown = null;
    try {
      result = await this.#drawer.drawNext({ roundId: a.roundId, actorId: AUTO_DRAW_ACTOR, expectedDrawCount: a.expected });
    } catch (err) {
      failure = err;
    }
    // From here to the first decision nothing awaits: the outcome is read and logged in the step the draw settled in.
    this.#flight = null;
    this.#clearWatch(flight);
    const ackAt = this.#now();
    try {
      if (result !== null) this.#drawn(a, gen, flight, result, ackAt);
      else this.#refused(a, gen, flight, failure);
    } finally {
      this.#runDeferred();
    }
  }

  #drawn(a: Armed, gen: number, flight: Flight, result: DrawResult, ackAt: number): void {
    this.#hub.wake(); // the ball is committed: wake the event hub, whatever happens next
    if (flight.expiryAt !== null) {
      const newest = this.#hb.newest(a.roundId);
      const expiryAt = Math.max(flight.expiryAt, newest === undefined ? Number.NEGATIVE_INFINITY : newest + HEARTBEAT_GRACE_MS);
      if (ackAt >= expiryAt) this.#emit('warn', 'auto_draw_commit_ack_late', { roundId: a.roundId, seq: result.draw.sequence, delayMs: Math.round(ackAt - expiryAt) });
    }
    if (gen !== this.#gen) return; // a newer decision owns the round
    a.expected = result.drawCount;
    if (result.win !== null) return this.#end(a.roundId, IDLE); // W1c: this ball completed sold cards, the round is win_pending: no pause, no next draw
    if (ackAt - a.drawDue > LATE_TOLERANCE_MS + DRAW_BUDGET_MS) return this.#decidePause(a.roundId, 'auto_slow_draw'); // the ball stands
    if (result.drawCount >= BALL_COUNT) return this.#end(a.roundId, { state: 'all_balls_drawn', reason: null });
    a.drawDue = ackAt + a.intervalMs; // from the end of this draw, never a grid: no catch-up
    this.#schedule();
  }

  #refused(a: Armed, gen: number, flight: Flight, err: unknown): void {
    if (err instanceof WritesStoppedError) {
      const classification: WriteRefusalClass = gen !== this.#gen ? 'generation_changed' : !this.#gate() ? 'gate_closed' : 'unexplained';
      this.#emit('warn', 'auto_draw_write_refused', { roundId: a.roundId, fenceReason: flight.reason ?? 'none', classification });
      if (classification === 'generation_changed') return; // the expiry, operator, arming or stop decision owns the outcome
      if (classification === 'gate_closed') return this.#end(a.roundId, { state: 'stopped', reason: 'pause_failed' }); // no pause can commit
      this.#emit('error', 'auto_draw_refusal_unexplained', { roundId: a.roundId });
      return this.#decidePause(a.roundId, 'auto_draw_failed');
    }
    if (flight.expiryAt !== null && commitOutcomeUnknown(err)) this.#emit('error', 'auto_draw_commit_unknown', { roundId: a.roundId });
    if (gen !== this.#gen) return;
    const code = err instanceof DrawServiceError ? err.code : null;
    if (code === 'round_not_drawing' || code === 'round_not_found') return this.#end(a.roundId, IDLE);
    if (code === 'all_balls_drawn') return this.#end(a.roundId, { state: 'all_balls_drawn', reason: null });
    this.#emit('error', 'auto_draw_failed', { roundId: a.roundId, error: errorName(err) });
    this.#decidePause(a.roundId, 'auto_draw_failed'); // stale count, wrong mode, a database error: once, no retry
  }

  #end(roundId: string, status: AutoDrawStatus): void {
    this.#disarm();
    this.#ended = status.state === 'idle' ? null : { roundId, status };
  }

  #runDeferred(): void {
    const gen = this.#deferred;
    this.#deferred = null;
    if (gen !== null && gen === this.#gen) void this.#wake(gen);
  }

  // A pause decision, synchronous: disarm first (so a later heartbeat is not recorded and the fence is closed), then one pauseAuto,
  // started outside the current step.
  #decidePause(roundId: string, cause: AutoPauseCause): void {
    this.#disarm();
    const gen = this.#gen;
    queueMicrotask(this.#scope.bind(() => void this.#pause(roundId, cause, gen)));
  }

  async #pause(roundId: string, cause: AutoPauseCause, gen: number): Promise<void> {
    if (!this.#gate()) { // 6. it could not commit: do not try
      this.#emit('error', 'auto_draw_pause_failed', { roundId, cause, error: 'writes_stopped' });
      return this.#pauseFailed(roundId, gen);
    }
    try {
      await this.#rounds.pauseAuto({ roundId, cause });
      this.#emit('info', 'auto_draw_paused', { roundId, cause });
    } catch (err) {
      if (err instanceof RoundTransitionError || err instanceof RoundNotFoundError) { // no longer drawing: nothing to pause
        this.#emit('info', 'auto_draw_pause_not_needed', { roundId, cause });
        return;
      }
      this.#emit('error', 'auto_draw_pause_failed', { roundId, cause, error: errorName(err) });
      this.#pauseFailed(roundId, gen);
    }
  }

  #pauseFailed(roundId: string, gen: number): void {
    if (gen === this.#gen && this.#armed === null) this.#ended = { roundId, status: { state: 'stopped', reason: 'pause_failed' } };
  }

  // ---------------------------------------------------------------- the draw fence and the expiry watch

  #fenceOpen(): boolean {
    const f = this.#flight;
    if (f === null) return false; // no draw of this scheduler is running: nothing to authorize
    f.checks += 1;
    let reason: FenceReason;
    if (f.checks > 2) reason = 'not_in_flight'; // past its commit authorization: no longer a draw awaiting a check
    else if (f.gen !== this.#gen) reason = 'generation';
    else if (this.#armed === null || this.#armed.roundId !== f.roundId) reason = 'not_armed';
    else {
      const now = this.#now();
      const newest = this.#hb.newest(f.roundId);
      if (newest !== undefined && now - newest < HEARTBEAT_GRACE_MS) {
        if (f.checks === 2) f.expiryAt = newest + HEARTBEAT_GRACE_MS; // the commit is authorized
        return true;
      }
      f.reason ??= 'expired';
      this.#decidePause(f.roundId, 'auto_heartbeat_lost'); // this check is the expiry decision
      return false;
    }
    f.reason ??= reason;
    return false;
  }

  #setWatch(f: Flight): void {
    const newest = this.#hb.newest(f.roundId);
    const at = (newest ?? Number.NEGATIVE_INFINITY) + HEARTBEAT_GRACE_MS;
    f.watch = this.#timers.set(this.#scope.bind(() => {
      f.watch = null;
      this.#watchFired(f);
    }), Math.max(0, Math.ceil(at - this.#now())));
  }

  #watchFired(f: Flight): void {
    if (this.#flight !== f || f.gen !== this.#gen || this.#armed === null) return;
    if (this.#expired(f.roundId, this.#now())) return this.#decidePause(f.roundId, 'auto_heartbeat_lost');
    this.#setWatch(f); // a heartbeat moved the deadline
  }

  #clearWatch(f: Flight): void {
    if (f.watch !== null) this.#timers.clear(f.watch);
    f.watch = null;
  }

  #emit(level: LogLevel, msg: string, fields: Record<string, unknown>): void {
    this.#log({ level, msg, fields, at: this.#wall() });
  }
}
