// P5-E automatic drawing through HTTP against a real PostgreSQL test database (AR1 to AR25): the real app (buildAccessApp, the same
// route plugins as src/server.ts) with the heartbeat route, and a real AutoDrawScheduler wired as startServer wires it: its draws on
// a fenced system unit of work (fencedDrawer), its pauses on a plain system unit of work, the app's event hub woken after each ball.
//
// The driver (Driver below) is the scheduler's monotonic clock and its timers, and the heartbeat route's clock (autoDraw.monotonic).
// It moves only when a test moves it; advanceTo() fires every due timer in time order and waits for the scheduler's draws and pauses.
// A restart (AR10) is what startServer does at boot on the same schema: the old scheduler stops, RecoveryService pauses the round,
// and a new app with a new store and scheduler serves the next requests.
import { ENTITLED } from './helpers/entitlement.ts';
import { describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { UnitOfWork } from '../src/db/unitOfWork.ts';
import type { SqlPool } from '../src/db/pgTypes.ts';
import { revoke, RevocationRepository } from '../src/db/revocationRepository.ts';
import { readSnapshot } from '../src/db/readSnapshot.ts';
import { validateAllRounds } from '../src/db/historyReader.ts';
import { tokenFingerprint } from '../src/auth/bearer.ts';
import { AUTO_DRAW_ACTOR } from '../src/domain/roundHistory.ts';
import { AutoDrawHeartbeats, HEARTBEAT_GRACE_MS } from '../src/services/autoDrawHeartbeats.ts';
import { AutoDrawScheduler, fencedDrawer, type SchedulerLogEntry, type SchedulerTimers } from '../src/services/autoDrawScheduler.ts';
import { RecoveryService } from '../src/services/recoveryService.ts';
import { RoundService } from '../src/services/roundService.ts';
import { TestDb, pgConfigured, pgTest, type FreshSchema } from './helpers/pgTestDb.ts';
import { useGameFixture } from './helpers/gameFixture.ts';
import { selectPatterns } from './helpers/patternFixture.ts';
import { buildAccessApp, type Account } from './helpers/httpAccess.ts';
import { SseReader } from './helpers/sseRead.ts';

let db: TestDb;
const PIN = '482916';
const OP_PIN = '590341';
const INTERVAL = 4000; // approved by the fixture, so these tests do not depend on the default (2000 since migration 0010)
const SOLD = { countActiveSales: async () => 1 };

const n = async (p: SqlPool, sql: string, v: unknown[] = []) => Number((await p.query(sql, v)).rows[0]?.['n']);
const drawRows = (p: SqlPool, id: string) => n(p, 'SELECT count(*)::int AS n FROM physical_draws WHERE round_id = $1', [id]);
const allAudits = (p: SqlPool) => n(p, 'SELECT count(*)::int AS n FROM physical_audit');
const transitions = (p: SqlPool, id: string) => n(p, 'SELECT count(*)::int AS n FROM physical_round_transitions WHERE round_id = $1', [id]);
const autoPauseReasons = async (p: SqlPool, id: string) =>
  (await p.query('SELECT reason FROM physical_round_transitions WHERE round_id = $1 AND actor_id = $2 ORDER BY id', [id, AUTO_DRAW_ACTOR])).rows.map((r) => r['reason']);
const stateOf = async (p: SqlPool, id: string) => (await p.query('SELECT state FROM physical_rounds WHERE id = $1', [id])).rows[0]?.['state'];
// Every row of every physical table, summed: a heartbeat must change none of them.
const allRows = (p: SqlPool) =>
  n(p, `SELECT (SELECT count(*) FROM physical_audit) + (SELECT count(*) FROM physical_rounds) + (SELECT count(*) FROM physical_round_transitions)
             + (SELECT count(*) FROM physical_draws) + (SELECT count(*) FROM physical_settings) + (SELECT count(*) FROM physical_session_revocations) AS n`);
const validate = (p: SqlPool) => readSnapshot(p, (q) => validateAllRounds(q));
const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

// The scheduler's clock and timers, and the route's heartbeat clock (see the header).
class Driver implements SchedulerTimers {
  mono = 0;
  readonly due = new Map<number, { at: number; fn: () => void }>();
  readonly busy = new Set<Promise<unknown>>();
  #next = 1;
  set(fn: () => void, ms: number): unknown {
    const h = this.#next++;
    this.due.set(h, { at: this.mono + ms, fn });
    return h;
  }
  clear(h: unknown): void {
    this.due.delete(h as number);
  }
  track<T>(p: Promise<T>): Promise<T> {
    this.busy.add(p);
    const done = () => void this.busy.delete(p);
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
  async advanceTo(target: number): Promise<void> {
    await this.quiet();
    for (;;) {
      const next = [...this.due.entries()].filter(([, t]) => t.at <= target).sort((a, b) => a[1].at - b[1].at || a[0] - b[0])[0];
      if (next === undefined) break;
      this.due.delete(next[0]);
      this.mono = Math.max(this.mono, next[1].at);
      next[1].fn();
      await this.quiet();
    }
    this.mono = Math.max(this.mono, target);
    await this.quiet();
  }
}

describe('P5-E automatic drawing through HTTP against a real PostgreSQL test database (AR)', () => {
  before(async () => {
    if (pgConfigured) db = await TestDb.open();
  });
  after(async () => {
    await db?.close();
  });

  // A main admin and an allowlisted operator, both with a PIN; an approved commission; the scheduler wired as in startServer.
  async function world(f: FreshSchema, opts: { fixture?: boolean; drv?: Driver } = {}) {
    const drv = opts.drv ?? new Driver();
    const hb = new AutoDrawHeartbeats();
    const logs: SchedulerLogEntry[] = [];
    let sch: AutoDrawScheduler | null = null;
    const scheduler = {
      arm: (id: string, interval: number, count: number) => sch!.arm(id, interval, count),
      disarm: (id: string) => sch!.disarm(id),
      status: (id: string) => sch!.status(id),
    };
    const t = buildAccessApp(f.pool, { sales: SOLD, revocations: new RevocationRepository(f.pool), autoDraw: { heartbeats: hb, scheduler, monotonic: () => drv.mono } });
    if (opts.fixture !== false) await useGameFixture(f, { auditSecret: t.cfg.auditSecret }); // P5-B1: an active deck in this app's chain
    const systemUow = new UnitOfWork({ pool: f.pool, auditSecret: t.cfg.auditSecret });
    const systemRounds = new RoundService({ entitlement: ENTITLED, uow: systemUow, db: f.pool, commission: t.settings.commissionSource() });
    const real = new AutoDrawScheduler({
      heartbeats: hb,
      drawer: (writesAllowed) => {
        const d = fencedDrawer({ pool: f.pool, auditSecret: t.cfg.auditSecret, db: f.pool })(writesAllowed);
        return { drawNext: (c) => drv.track(d.drawNext(c)) };
      },
      rounds: { pauseAuto: (c) => drv.track(systemRounds.pauseAuto(c)) },
      writesAllowed: () => true,
      hub: t.hub,
      monotonic: () => drv.mono,
      timers: drv,
      log: (e) => void logs.push(e),
    });
    sch = real;
    const boss = t.account({ isMainAdmin: true });
    const op = t.account({ isMainAdmin: false });
    if (opts.fixture !== false) {
      assert.equal((await t.send('POST', '/pin', boss, { newPin: PIN })).status, 201);
      assert.equal((await t.send('POST', '/operators', boss, { userId: op.user.id, pin: PIN })).status, 201);
      assert.equal((await t.send('POST', '/pin', op, { newPin: OP_PIN })).status, 201);
      assert.equal((await t.send('PATCH', '/settings/operator_commission_bp', boss, { value: 1500, expectedVersion: 0, pin: PIN })).status, 200);
      assert.equal((await t.send('PATCH', '/settings/auto_draw_interval_ms', boss, { value: INTERVAL, expectedVersion: 0, pin: PIN })).status, 200);
    }
    const create = async (who: Account = op, drawMode = 'auto') => {
      const r = await t.send('POST', '/rounds', who, { drawMode });
      assert.equal(r.status, 201, r.text);
      const id = (r.json['round'] as { id: string }).id;
      await selectPatterns(f, { auditSecret: t.cfg.auditSecret, roundId: id }); // P5-C: so it can start
      return id;
    };
    const started = async (who: Account = op, drawMode = 'auto') => {
      const id = await create(who, drawMode);
      const r = await t.send('POST', `/rounds/${id}/start`, who);
      assert.equal(r.status, 200, r.text);
      return id;
    };
    const beat = (id: string, who: Account | string | null = op) => t.send('POST', `/rounds/${id}/auto/heartbeat`, who);
    // Moves the clock to `to` in steps of `every` ms; after each step one heartbeat from `who` (none when null), which must succeed.
    const drive = async (id: string, to: number, every = 5000, who: Account | null = op) => {
      while (drv.mono < to) {
        await drv.advanceTo(Math.min(to, drv.mono + every));
        if (who !== null) {
          const r = await beat(id, who);
          assert.equal(r.status, 200, r.text);
        }
      }
    };
    const view = async (id: string) => (await t.send('GET', `/rounds/${id}`, op)).json as { round: { state: string }; autoDraw: Record<string, unknown> | null };
    const msgs = () => logs.map((e) => e.msg);
    return { t, f, drv, hb, sch: real, logs, msgs, boss, op, create, started, beat, drive, view, systemUow };
  }
  type World = Awaited<ReturnType<typeof world>>;

  // Another device's logout of the same session: a revocation row written outside this request (B3), as another instance writes it.
  const revokeElsewhere = (w: World, who: Account) =>
    w.systemUow.run(async (tx) => {
      await revoke(tx, { fp: tokenFingerprint(who.token), userId: who.user.id, expiresAt: new Date(Date.now() + 3_600_000) });
      await tx.audit.append({ actorId: who.user.id, action: 'session.revoked', payload: {} });
    });

  pgTest('AR1: create auto, set patterns, start: balls arrive; GET /rounds/:id shows autoDraw running with the round interval', async () => {
    const w = await world(await db.fresh());
    const id = await w.started();
    const v = await w.view(id);
    assert.deepEqual(v.autoDraw, { state: 'running', reason: null, pauseCause: null, intervalMs: INTERVAL, graceMs: HEARTBEAT_GRACE_MS });
    await w.drive(id, 3 * INTERVAL, 1000);
    const draws = await w.t.send('GET', `/rounds/${id}/draws`, w.op);
    assert.equal(draws.status, 200);
    assert.equal((draws.json['draws'] as unknown[]).length, 3);
    assert.equal(await drawRows(w.f.pool, id), 3);
    w.sch.stop();
  });

  pgTest('AR2: heartbeats every 5 s for 120 ticks: never a pause; all 75 balls, then the timer ends', async () => {
    const w = await world(await db.fresh(), {});
    const id = await w.started();
    await w.drive(id, 120 * 5000, 5000);
    assert.deepEqual(await autoPauseReasons(w.f.pool, id), []);
    assert.equal(await stateOf(w.f.pool, id), 'drawing');
    assert.equal(await drawRows(w.f.pool, id), 75);
    assert.equal((await w.view(id)).autoDraw?.['state'], 'all_balls_drawn');
    assert.equal(w.drv.due.size, 0);
  });

  pgTest('AR3: a 25 s heartbeat gap with an SSE reconnect: balls go on; Last-Event-ID replays exactly the missed events; no pause', async () => {
    const w = await world(await db.fresh());
    const id = await w.started();
    const open = async (last?: string) => {
      const res = await w.t.app.handle(new Request('http://localhost/events', { headers: { Authorization: `Bearer ${w.op.token}`, ...(last ? { 'Last-Event-ID': last } : {}) } }));
      assert.equal(res.status, 200);
      return new SseReader(res.body!);
    };
    const drawSeqs = async () => (await w.f.pool.query(`SELECT seq FROM physical_audit WHERE round_id = $1 AND action = 'draw.number' ORDER BY seq`, [id])).rows.map((r) => Number(r['seq']));
    const s1 = await open();
    await w.drive(id, 2 * INTERVAL, 1000);
    const seen = await drawSeqs();
    assert.equal(seen.length, 2);
    assert.ok(await s1.read((x) => x.events.some((m) => m.id === seen.at(-1))));
    await s1.cancel(); // the dashboard loses its connection and its heartbeats
    const lastSeen = seen.at(-1)!;
    const gapStart = w.drv.mono;
    await w.drv.advanceTo(gapStart + 25_000);
    assert.equal((await w.beat(id)).status, 200);
    const all = await drawSeqs();
    assert.equal(all.length, 2 + 6, 'balls at 12 000 to 32 000 ms');
    const s2 = await open(String(lastSeen));
    assert.ok(await s2.read((x) => x.events.some((m) => m.id === all.at(-1))));
    assert.deepEqual(s2.events.map((m) => m.id), all.filter((x) => x > lastSeen));
    await s2.cancel();
    assert.deepEqual(await autoPauseReasons(w.f.pool, id), []);
    w.sch.stop();
  });

  pgTest('AR4 + AR5: no heartbeat for 30 000 ms: paused auto_heartbeat_lost, GET shows the cause; no ball after, no catch-up after 5 minutes', async () => {
    const w = await world(await db.fresh());
    const id = await w.started();
    await w.drv.advanceTo(HEARTBEAT_GRACE_MS - 1);
    assert.equal(await stateOf(w.f.pool, id), 'drawing');
    await w.drv.advanceTo(HEARTBEAT_GRACE_MS);
    assert.deepEqual(await autoPauseReasons(w.f.pool, id), ['auto_heartbeat_lost']);
    const v = await w.view(id);
    assert.equal(v.round.state, 'paused');
    assert.deepEqual(v.autoDraw, { state: 'idle', reason: null, pauseCause: 'auto_heartbeat_lost', intervalMs: INTERVAL, graceMs: HEARTBEAT_GRACE_MS });
    const balls = await drawRows(w.f.pool, id);
    await w.drv.advanceTo(HEARTBEAT_GRACE_MS + 5 * 60_000);
    assert.equal(await drawRows(w.f.pool, id), balls);
    assert.equal(await stateOf(w.f.pool, id), 'paused');
    assert.deepEqual(await validate(w.f.pool), { roundsChecked: 1, damaged: null });
  });

  pgTest('AR6: a heartbeat never resumes (409); a manual resume draws the first ball exactly one interval later', async () => {
    const w = await world(await db.fresh());
    const id = await w.started();
    await w.drv.advanceTo(HEARTBEAT_GRACE_MS);
    const balls = await drawRows(w.f.pool, id);
    const hbr = await w.beat(id);
    assert.equal(hbr.status, 409);
    assert.equal(hbr.json['code'], 'round_not_drawing');
    await w.drv.advanceTo(w.drv.mono + 60_000);
    assert.equal(await stateOf(w.f.pool, id), 'paused');
    const r = await w.t.send('POST', `/rounds/${id}/resume`, w.op);
    assert.equal(r.status, 200, r.text);
    const t0 = w.drv.mono;
    await w.drv.advanceTo(t0 + INTERVAL - 1);
    assert.equal(await drawRows(w.f.pool, id), balls);
    await w.drv.advanceTo(t0 + INTERVAL);
    assert.equal(await drawRows(w.f.pool, id), balls + 1);
    w.sch.stop();
  });

  pgTest('AR7: after logout every heartbeat is 401 and not recorded: paused 30 000 ms after the last accepted one', async () => {
    const w = await world(await db.fresh());
    const id = await w.started();
    await w.drive(id, 10_000, 5000);
    const last = w.drv.mono;
    assert.equal((await w.t.send('POST', '/logout', w.op)).status, 204);
    await w.drv.advanceTo(last + 5000);
    assert.equal((await w.beat(id)).status, 401);
    await w.drv.advanceTo(last + 20_000);
    assert.equal((await w.beat(id)).status, 401);
    await w.drv.advanceTo(last + HEARTBEAT_GRACE_MS - 1);
    assert.equal(await stateOf(w.f.pool, id), 'drawing');
    await w.drv.advanceTo(last + HEARTBEAT_GRACE_MS);
    assert.deepEqual(await autoPauseReasons(w.f.pool, id), ['auto_heartbeat_lost']);
  });

  pgTest('AR8 + AR9: a shift change between operators, then to a main admin: no pause', async () => {
    const w = await world(await db.fresh());
    const op2 = w.t.account({ isMainAdmin: false });
    assert.equal((await w.t.send('POST', '/operators', w.boss, { userId: op2.user.id, pin: PIN })).status, 201);
    const id = await w.started();
    await w.drive(id, 20_000, 5000, w.op);
    assert.equal((await w.beat(id, op2)).status, 200); // the next operator's dashboard takes over
    assert.equal((await w.t.send('POST', '/logout', w.op)).status, 204);
    await w.drive(id, 60_000, 5000, op2);
    assert.equal((await w.beat(id, w.boss)).status, 200); // AR9: the main admin takes over
    assert.equal((await w.t.send('POST', '/logout', op2)).status, 204);
    await w.drive(id, 100_000, 5000, w.boss);
    assert.deepEqual(await autoPauseReasons(w.f.pool, id), []);
    assert.equal(await drawRows(w.f.pool, id), 25);
    w.sch.stop();
  });

  pgTest('AR10: a restart on the same schema: paused restart (GET shows it); heartbeat 409; resume arms again', async () => {
    const f = await db.fresh();
    const w = await world(f);
    const id = await w.started();
    await w.drive(id, 2 * INTERVAL, 1000);
    w.sch.stop(); // the old process ends; its round stays drawing
    const systemRounds = new RoundService({ entitlement: ENTITLED, uow: w.systemUow, db: f.pool, commission: w.t.settings.commissionSource() });
    const report = await new RecoveryService({ pool: f.pool, rounds: systemRounds, logger: { info: () => {}, warn: () => {} } }).run();
    assert.deepEqual(report.recovered, [id]);

    const w2 = await world(f, { fixture: false });
    // The new app has its own sessions and audit secret; the operator and main admin are the same people, already set up.
    const op = w2.t.account({ ...w.op.user });
    const v = (await w2.t.send('GET', `/rounds/${id}`, op)).json as { round: { state: string }; autoDraw: Record<string, unknown> };
    assert.equal(v.round.state, 'paused');
    assert.equal(v.autoDraw['pauseCause'], 'restart');
    const hbr = await w2.beat(id, op);
    assert.equal(hbr.status, 409);
    assert.equal(hbr.json['code'], 'round_not_drawing');
    assert.equal(w2.hb.size().sessions, 0, 'nothing recorded');
    const r = await w2.t.send('POST', `/rounds/${id}/resume`, op);
    assert.equal(r.status, 200, r.text);
    assert.deepEqual(w2.sch.status(id), { state: 'running', reason: null });
    await w2.drv.advanceTo(w2.drv.mono + INTERVAL);
    assert.equal(await drawRows(f.pool, id), 3);
    w2.sch.stop();
  });

  pgTest('AR11 + AR12: manual draws and wrong-state commands on a running auto round get their 409s; the timer is unaffected', async () => {
    const w = await world(await db.fresh());
    const id = await w.started();
    const audits = await allAudits(w.f.pool);
    const tr = await transitions(w.f.pool, id);
    for (const [path, body] of [[`/rounds/${id}/draws`, { expectedDrawCount: 0 }], [`/rounds/${id}/draws/keyed`, { expectedDrawCount: 0, ball: 7, ballConfirm: 7 }]] as const) {
      const r = await w.t.send('POST', path, w.op, body);
      assert.equal(r.status, 409, path);
      assert.equal(r.json['code'], 'wrong_draw_mode');
    }
    for (const cmd of ['start', 'resume']) {
      const r = await w.t.send('POST', `/rounds/${id}/${cmd}`, w.op);
      assert.equal(r.status, 409, cmd);
      assert.equal(r.json['code'], 'transition_refused');
    }
    assert.equal(await allAudits(w.f.pool), audits);
    assert.equal(await transitions(w.f.pool, id), tr);
    assert.deepEqual(w.sch.status(id), { state: 'running', reason: null });
    await w.drive(id, INTERVAL, 1000);
    assert.equal(await drawRows(w.f.pool, id), 1, 'the first ball on schedule');
    w.sch.stop();
  });

  pgTest('AR13 + AR14: a TV stream never keeps a round alive: dropped TV with dashboard heartbeats: no pause; TV alone: paused at 30 000 ms', async () => {
    const w = await world(await db.fresh());
    const tv = async () => {
      const res = await w.t.app.handle(new Request('http://localhost/tv/events', { headers: { Authorization: `Bearer ${w.op.token}` } }));
      assert.equal(res.status, 200);
      return new SseReader(res.body!);
    };
    const a = await w.started();
    const s1 = await tv();
    await w.drive(a, 10_000, 5000);
    await s1.cancel(); // AR13: the TV drops; the dashboard goes on
    await w.drive(a, 60_000, 5000);
    assert.deepEqual(await autoPauseReasons(w.f.pool, a), []);
    assert.equal((await w.t.send('POST', `/rounds/${a}/pause`, w.op)).status, 200);
    assert.equal((await w.t.send('POST', `/rounds/${a}/cancel`, w.boss, { reason: 'next test', pin: PIN })).status, 200);

    const b = await w.started(); // AR14: only a TV is watching
    const t0 = w.drv.mono;
    const s2 = await tv();
    await w.drv.advanceTo(t0 + HEARTBEAT_GRACE_MS - 1);
    assert.equal(await stateOf(w.f.pool, b), 'drawing');
    await w.drv.advanceTo(t0 + HEARTBEAT_GRACE_MS);
    assert.deepEqual(await autoPauseReasons(w.f.pool, b), ['auto_heartbeat_lost']);
    await s2.cancel();
  });

  pgTest('AR15: no token 401, a non-allowlisted account 403: nothing recorded; the round pauses on schedule', async () => {
    const w = await world(await db.fresh());
    const id = await w.started();
    const stranger = w.t.account({ isMainAdmin: false });
    const newest = w.hb.newest(id); // the start's own heartbeat
    for (let i = 1; i <= 5; i += 1) {
      await w.drv.advanceTo(i * 5000);
      assert.equal((await w.beat(id, null)).status, 401);
      const r = await w.beat(id, stranger);
      assert.equal(r.status, 403);
      assert.equal(r.json['code'], 'not_operator');
    }
    assert.equal(w.hb.newest(id), newest);
    assert.equal(w.hb.size().sessions, 1, 'only the starting session');
    await w.drv.advanceTo(HEARTBEAT_GRACE_MS);
    assert.deepEqual(await autoPauseReasons(w.f.pool, id), ['auto_heartbeat_lost']);
  });

  pgTest('AR16: an expired session gets 401 and is not recorded', async () => {
    const w = await world(await db.fresh());
    const id = await w.started();
    await w.drv.advanceTo(5000);
    const short = w.t.account({ ...w.op.user }, { expMs: Date.now() + 2000 }); // the token's exp is real time
    assert.equal((await w.beat(id, short)).status, 200);
    const newest = w.hb.newest(id);
    await sleep(2100);
    await w.drv.advanceTo(10_000);
    assert.equal((await w.beat(id, short)).status, 401);
    assert.equal(w.hb.newest(id), newest);
    await w.drv.advanceTo(5000 + HEARTBEAT_GRACE_MS);
    assert.deepEqual(await autoPauseReasons(w.f.pool, id), ['auto_heartbeat_lost']);
  });

  pgTest('AR17: a session revoked by another device gets 401: paused 30 000 ms after its last accepted heartbeat', async () => {
    const w = await world(await db.fresh());
    const id = await w.started();
    await w.drive(id, 15_000, 5000);
    const last = w.drv.mono;
    await revokeElsewhere(w, w.op);
    await w.drv.advanceTo(last + 5000);
    assert.equal((await w.beat(id)).status, 401);
    await w.drv.advanceTo(last + HEARTBEAT_GRACE_MS - 1);
    assert.equal(await stateOf(w.f.pool, id), 'drawing');
    await w.drv.advanceTo(last + HEARTBEAT_GRACE_MS);
    assert.deepEqual(await autoPauseReasons(w.f.pool, id), ['auto_heartbeat_lost']);
  });

  pgTest('AR18: a logout racing a heartbeat: the heartbeat may be accepted; the round still pauses within 30 000 ms of it', async () => {
    const w = await world(await db.fresh());
    const id = await w.started();
    await w.drive(id, 10_000, 5000);
    await w.drv.advanceTo(15_000);
    const [h, out] = await Promise.all([w.beat(id), w.t.send('POST', '/logout', w.op)]);
    assert.equal(out.status, 204);
    assert.ok(h.status === 200 || h.status === 401, String(h.status));
    assert.equal((await w.beat(id)).status, 401, 'after the logout');
    await w.drv.advanceTo(15_000 + HEARTBEAT_GRACE_MS);
    assert.deepEqual(await autoPauseReasons(w.f.pool, id), ['auto_heartbeat_lost']);
  });

  pgTest('AR19: heartbeats write no row; 429 within 1 000 ms per session; two sessions of one user are limited separately', async () => {
    const w = await world(await db.fresh());
    const second = w.t.account({ ...w.op.user }); // the same person on a second device
    const id = await w.started();
    const rows = await allRows(w.f.pool);
    await w.drv.advanceTo(1000);
    assert.equal((await w.beat(id)).status, 200);
    const limited = await w.beat(id);
    assert.equal(limited.status, 429);
    assert.equal(limited.json['code'], 'too_many_heartbeats');
    assert.equal((await w.beat(id, second)).status, 200, 'the other session has its own limit');
    await w.drv.advanceTo(1999);
    assert.equal((await w.beat(id)).status, 429);
    await w.drv.advanceTo(2000);
    assert.equal((await w.beat(id)).status, 200);
    assert.equal(await allRows(w.f.pool), rows);
    assert.equal(await drawRows(w.f.pool, id), 0);
    w.sch.stop();
  });

  pgTest('AR20: one live round, one timer; nothing ticks after stop()', async () => {
    const w = await world(await db.fresh());
    const id = await w.started();
    for (let i = 1; i <= 3; i += 1) {
      await w.drive(id, i * INTERVAL, 1000);
      assert.equal(w.drv.due.size, 1, 'one timer between draws');
    }
    w.sch.stop();
    assert.equal(w.drv.due.size, 0);
    const balls = await drawRows(w.f.pool, id);
    await w.drv.advanceTo(w.drv.mono + 10 * 60_000);
    assert.equal(await drawRows(w.f.pool, id), balls);
    assert.equal(await stateOf(w.f.pool, id), 'drawing', 'the next start recovers it');
  });

  pgTest('AR21: a 29 999 ms heartbeat gap: no pause; a 30 000 ms gap in a second round: paused', async () => {
    const w = await world(await db.fresh());
    const a = await w.started();
    await w.drv.advanceTo(HEARTBEAT_GRACE_MS - 1);
    assert.equal((await w.beat(a)).status, 200);
    await w.drv.advanceTo(2 * HEARTBEAT_GRACE_MS - 2);
    assert.deepEqual(await autoPauseReasons(w.f.pool, a), []);
    assert.equal((await w.t.send('POST', `/rounds/${a}/pause`, w.op)).status, 200);
    assert.equal((await w.t.send('POST', `/rounds/${a}/cancel`, w.boss, { reason: 'next test', pin: PIN })).status, 200);
    const b = await w.started();
    const t0 = w.drv.mono;
    await w.drv.advanceTo(t0 + HEARTBEAT_GRACE_MS);
    assert.deepEqual(await autoPauseReasons(w.f.pool, b), ['auto_heartbeat_lost']);
  });

  pgTest('AR22: manual draws with a fresh and a stale count on an auto round: 409; still armed; the next ball on schedule; nothing written', async () => {
    const w = await world(await db.fresh());
    const id = await w.started();
    await w.drive(id, INTERVAL, 1000);
    const audits = await allAudits(w.f.pool);
    const tr = await transitions(w.f.pool, id);
    for (const expectedDrawCount of [1, 0]) {
      const r = await w.t.send('POST', `/rounds/${id}/draws`, w.op, { expectedDrawCount });
      assert.equal(r.status, 409);
      assert.equal(r.json['code'], 'wrong_draw_mode');
    }
    assert.equal(await allAudits(w.f.pool), audits);
    assert.equal(await transitions(w.f.pool, id), tr);
    assert.deepEqual(w.sch.status(id), { state: 'running', reason: null });
    await w.drive(id, 2 * INTERVAL, 1000);
    assert.equal(await drawRows(w.f.pool, id), 2);
    assert.deepEqual(await autoPauseReasons(w.f.pool, id), []);
    w.sch.stop();
  });

  pgTest('AR23: an old dashboard session (revoked token; stale data): 401, 404, 409; no pause, transition or audit row; the timer is unchanged', async () => {
    const w = await world(await db.fresh());
    const old = w.t.account({ ...w.op.user });
    const id = await w.started();
    await revokeElsewhere(w, old);
    const audits = await allAudits(w.f.pool);
    const tr = await transitions(w.f.pool, id);
    for (let i = 1; i <= 3; i += 1) {
      await w.drv.advanceTo(i * 5000);
      assert.equal((await w.beat(id)).status, 200);
      assert.equal((await w.beat(id, old)).status, 401);
      assert.equal((await w.t.send('POST', `/rounds/${id}/pause`, old)).status, 401);
      assert.equal((await w.t.send('POST', '/rounds/no-such-round/auto/heartbeat', w.op)).status, 404);
      const stale = await w.t.send('POST', `/rounds/${id}/start`, w.op);
      assert.equal(stale.status, 409);
    }
    assert.deepEqual(await autoPauseReasons(w.f.pool, id), []);
    assert.equal(await transitions(w.f.pool, id), tr);
    assert.equal(await allAudits(w.f.pool), audits + 3, 'the three automatic balls only');
    assert.equal(await drawRows(w.f.pool, id), 3);
    assert.deepEqual(w.sch.status(id), { state: 'running', reason: null });
    w.sch.stop();
  });

  pgTest('AR24: a manual-server round is unchanged: draw 201, stale 409; the scheduler is never armed; heartbeat 409 wrong_draw_mode', async () => {
    const w = await world(await db.fresh());
    const id = await w.started(w.op, 'manual-server');
    assert.equal((await w.view(id)).autoDraw, null);
    assert.equal((await w.t.send('POST', `/rounds/${id}/draws`, w.op, { expectedDrawCount: 0 })).status, 201);
    const stale = await w.t.send('POST', `/rounds/${id}/draws`, w.op, { expectedDrawCount: 0 });
    assert.equal(stale.status, 409);
    assert.equal(stale.json['code'], 'stale');
    const hbr = await w.beat(id);
    assert.equal(hbr.status, 409);
    assert.equal(hbr.json['code'], 'wrong_draw_mode');
    assert.deepEqual(w.sch.status(id), { state: 'idle', reason: null });
    assert.equal(w.drv.due.size, 0);
    await w.drv.advanceTo(10 * 60_000);
    assert.equal(await drawRows(w.f.pool, id), 1);
    assert.equal(await stateOf(w.f.pool, id), 'drawing');
  });

  pgTest('AR25: a manual-keyed round is unchanged: match 201; mismatch 422 with one draw.keyed_rejected; stale 409; never armed', async () => {
    const w = await world(await db.fresh());
    const id = await w.started(w.op, 'manual-keyed');
    assert.equal((await w.view(id)).autoDraw, null);
    assert.equal((await w.t.send('POST', `/rounds/${id}/draws/keyed`, w.op, { expectedDrawCount: 0, ball: 7, ballConfirm: 7 })).status, 201);
    const mismatch = await w.t.send('POST', `/rounds/${id}/draws/keyed`, w.op, { expectedDrawCount: 1, ball: 8, ballConfirm: 9 });
    assert.equal(mismatch.status, 422);
    assert.equal(mismatch.json['code'], 'keyed_mismatch');
    assert.equal(await n(w.f.pool, `SELECT count(*)::int AS n FROM physical_audit WHERE action = 'draw.keyed_rejected'`), 1);
    const stale = await w.t.send('POST', `/rounds/${id}/draws/keyed`, w.op, { expectedDrawCount: 0, ball: 8, ballConfirm: 8 });
    assert.equal(stale.status, 409);
    assert.equal(stale.json['code'], 'stale');
    assert.deepEqual(w.sch.status(id), { state: 'idle', reason: null });
    assert.equal(w.drv.due.size, 0);
    await w.drv.advanceTo(10 * 60_000);
    assert.equal(await drawRows(w.f.pool, id), 1);
  });
});
