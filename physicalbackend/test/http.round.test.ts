// Stage 4H without a database: the round and draw response DTOs, the ?limit= parser, and the round routes through the full app
// (app.handle) for session failures and a database that cannot answer. The pool here never reaches PostgreSQL: it counts calls and
// fails the way a real one does. The PostgreSQL side is test/pg.http.round.test.ts.
// P5-E, RT1-RT24: the heartbeat route, arming after start and resume, disarming after pause and cancel, the auto refusal of manual
// draws and the autoDraw block. The real guard, round routes, scheduler and heartbeat store; fake services that count their unit of
// work calls; a driven monotonic clock and driven timers. No database.
import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { Elysia } from 'elysia';
import { createAdminAuthenticator } from '../src/auth/authenticator.ts';
import { tokenFingerprint } from '../src/auth/bearer.ts';
import type { DrawView } from '../src/db/drawRepository.ts';
import type { SqlPool } from '../src/db/pgTypes.ts';
import type { RoundTransitionView, RoundView } from '../src/db/roundRepository.ts';
import type { AutoPauseCause } from '../src/domain/roundHistory.ts';
import type { DrawMode } from '../src/domain/draw.ts';
import type { RoundState } from '../src/domain/roundStateMachine.ts';
import { roundRoutes } from '../src/http/roundRoutes.ts';
import { limitParam, RequestInputError } from '../src/http/request.ts';
import { PhysicalRedis } from '../src/lib/redis.ts';
import { drawDto, pauseCauseOf, roundDto, roundResponseDto, type RoundRouteDeps } from '../src/routes/rounds.ts';
import { AutoDrawHeartbeats } from '../src/services/autoDrawHeartbeats.ts';
import { AutoDrawScheduler, type SchedulerTimers } from '../src/services/autoDrawScheduler.ts';
import { DrawKeyedMismatchError, DrawStaleError, type DrawResult } from '../src/services/drawService.ts';
import { RoundTransitionError } from '../src/services/roundService.ts';
import { jsonResp, makeToken, makeUser, recordingFetch, type MeUser } from './helpers/authFixtures.ts';
import { ROUND_ROUTES, buildAccessApp } from './helpers/httpAccess.ts';
import { MemoryRedis } from './helpers/memoryRedis.ts';

const ROUND_FIELDS = ['id', 'roundNumber', 'state', 'drawMode', 'priceSantim', 'winnersBp', 'operatorBp', 'playerLimit', 'orderCommitment',
  'createdAt', 'createdBy', 'startedAt', 'endedAt', 'cancelReason', 'version', 'deckId']; // deckId: P5-B1
const DRAW_FIELDS = ['sequence', 'ball', 'source', 'drawnBy', 'drawnAt'];

function failingPool(err: () => unknown): SqlPool & { calls: number } {
  const p = {
    calls: 0,
    async query() {
      p.calls += 1;
      throw err();
    },
    async connect(): Promise<never> {
      p.calls += 1;
      throw err();
    },
    async end() {},
  };
  return p as SqlPool & { calls: number };
}
const unavailable = () => Object.assign(new Error('terminating connection due to administrator command'), {
  code: '57P01', severity: 'FATAL', detail: 'Key (order_salt)=(c2VjcmV0) ball order 17,4,60', query: 'SELECT ball_order FROM physical_rounds',
});

describe('round and draw DTOs: named fields only', () => {
  const view: RoundView = {
    id: 'r-1', roundNumber: 3, state: 'drawing', drawMode: 'auto', priceSantim: 1000, winnersBp: 8500, operatorBp: 1500, playerLimit: 20,
    orderCommitment: 'a'.repeat(64), createdAt: '2026-11-18T10:00:00.000Z', createdBy: 'op-1', startedAt: '2026-11-18T10:05:00.000Z',
    endedAt: null, cancelReason: null, version: 2, deckId: 1,
  };
  test('roundDto returns exactly the public round fields, including the public commitment', () => {
    assert.deepEqual(Object.keys(roundDto(view)), ROUND_FIELDS);
    assert.equal(roundDto(view).orderCommitment, 'a'.repeat(64));
  });
  test('a hidden field on the view (as if a repository returned one by mistake) is never copied', () => {
    const leaky = { ...view, ballOrder: [17, 4, 60], orderSalt: 'c2VjcmV0', order_salt: 'x', ball_order: [1] } as RoundView;
    const out = JSON.stringify(roundDto(leaky));
    assert.deepEqual(Object.keys(roundDto(leaky)), ROUND_FIELDS);
    assert.doesNotMatch(out, /salt|ballOrder|ball_order|c2VjcmV0/);
  });
  test('P5-C: the round routes answer roundDto plus drawIntervalMs; roundDto itself (also the dashboard overview) is unchanged', () => {
    assert.deepEqual(Object.keys(roundResponseDto(view)), [...ROUND_FIELDS, 'drawIntervalMs']);
    assert.equal(roundResponseDto(view).drawIntervalMs, null, 'absent on the view: null');
    assert.equal(roundResponseDto({ ...view, drawIntervalMs: 4000 }).drawIntervalMs, 4000);
    assert.equal('drawIntervalMs' in roundDto({ ...view, drawIntervalMs: 4000 }), false);
    const leaky = { ...view, ballOrder: [17, 4, 60], orderSalt: 'c2VjcmV0' } as RoundView;
    assert.doesNotMatch(JSON.stringify(roundResponseDto(leaky)), /salt|ballOrder|c2VjcmV0/);
  });
  test('drawDto returns exactly the drawn ball fields, and nothing internal (no row id, no round id)', () => {
    const d = { id: 'd-1', roundId: 'r-1', sequence: 1, ball: 42, source: 'server', drawnBy: 'op-2', drawnAt: '2026-11-18T10:06:00.000Z', internal: 1 } as unknown as DrawView;
    assert.deepEqual(Object.keys(drawDto(d)), DRAW_FIELDS);
    assert.deepEqual(drawDto(d), { sequence: 1, ball: 42, source: 'server', drawnBy: 'op-2', drawnAt: '2026-11-18T10:06:00.000Z' });
  });
});

describe('limitParam', () => {
  const req = (q: string) => new Request(`http://localhost/rounds${q}`);
  test('absent: null; a plain whole number: that number (the service checks the range)', () => {
    assert.equal(limitParam(req('')), null);
    assert.equal(limitParam(req('?limit=50')), 50);
    assert.equal(limitParam(req('?limit=0')), 0);
    assert.equal(limitParam(req('?other=1')), null);
  });
  test('anything else is a 400 invalid_parameter naming the field, without quoting the input', () => {
    for (const q of ['?limit=', '?limit=-1', '?limit=1.5', '?limit=abc', '?limit=1e3', '?limit=12345', '?limit=%2010', '?limit=0x10']) {
      assert.throws(() => limitParam(req(q)), (e: unknown) => e instanceof RequestInputError && e.status === 400 && e.code === 'invalid_parameter'
        && e.field === 'limit' && !e.message.includes(q.slice(7) || '\u0000'), q);
    }
  });
});

describe('round routes through the full app, no database', () => {
  test('every round route without a session: 401, and the database is never touched', async () => {
    const pool = failingPool(unavailable);
    const t = buildAccessApp(pool);
    for (const [m, p, b] of ROUND_ROUTES) {
      const r = await t.send(m, p, null, b);
      assert.equal(r.status, 401, `${m} ${p}`);
    }
    for (const [m, p, b] of ROUND_ROUTES) assert.equal((await t.send(m, p, 'not-a-jwt', b)).status, 401, `${m} ${p}`);
    assert.equal(pool.calls, 0);
  });

  test('database down: every round route answers 503 database_unavailable with a constant body; nothing hidden leaks', async () => {
    const pool = failingPool(unavailable);
    const t = buildAccessApp(pool);
    const op = t.account({ isMainAdmin: false });
    for (const [m, p, b] of ROUND_ROUTES) {
      const r = await t.send(m, p, op, b);
      assert.equal(r.status, 503, `${m} ${p}`);
      assert.deepEqual(r.json, { error: 'Database unavailable', code: 'database_unavailable' });
      assert.equal(r.headers.get('retry-after'), '5');
    }
    for (const text of [...t.responses, ...t.logs]) assert.doesNotMatch(text, /salt|ball order|ball_order|c2VjcmV0|SELECT/, text);
  });

  test('recovery, winner, settlement, reveal and display paths do not exist: 404, database never touched', async () => {
    const pool = failingPool(unavailable);
    const t = buildAccessApp(pool);
    const boss = t.account({ isMainAdmin: true });
    for (const [m, p] of [
      ['POST', '/rounds/r-1/recover'], ['POST', '/rounds/r-1/recover-pause'], ['POST', '/rounds/r-1/declare-win'], ['POST', '/rounds/r-1/declare_win'],
      ['POST', '/rounds/r-1/win'], ['POST', '/rounds/r-1/settle'], ['GET', '/rounds/r-1/order'], ['GET', '/rounds/r-1/reveal'],
      ['GET', '/rounds/r-1/salt'], ['GET', '/rounds/r-1/transitions'], ['DELETE', '/rounds/r-1'], ['PATCH', '/rounds/r-1'], ['GET', '/display/r-1'],
    ] as const) {
      assert.equal((await t.send(m, p, boss)).status, 404, `${m} ${p}`);
    }
    assert.equal(pool.calls, 0);
  });
});

// ---------------------------------------------------------------- P5-E: the heartbeat route and the round routes' scheduler calls

const SETTLE = async () => {
  for (let i = 0; i < 8; i += 1) await new Promise<void>((r) => setImmediate(r));
};

class DrivenTimers implements SchedulerTimers {
  readonly pending = new Map<number, { at: number; fn: () => void }>();
  sets = 0;
  #next = 1;
  readonly clock: { mono: number };
  constructor(clock: { mono: number }) {
    this.clock = clock;
  }
  set(fn: () => void, ms: number): unknown {
    this.sets += 1;
    this.pending.set(this.#next, { at: this.clock.mono + ms, fn });
    return this.#next++;
  }
  clear(h: unknown): void {
    this.pending.delete(h as number);
  }
  async advanceTo(target: number): Promise<void> {
    for (;;) {
      const due = [...this.pending.entries()].filter(([, t]) => t.at <= target).sort((a, b) => a[1].at - b[1].at)[0];
      if (due === undefined) break;
      this.pending.delete(due[0]);
      this.clock.mono = Math.max(this.clock.mono, due[1].at);
      due[1].fn();
      await SETTLE();
    }
    this.clock.mono = Math.max(this.clock.mono, target);
    await SETTLE();
  }
}

const rv = (id: string, state: RoundState, drawMode: DrawMode = 'auto', drawIntervalMs: number | null = 4000): RoundView => ({
  id, roundNumber: 1, state, drawMode, priceSantim: 1000, winnersBp: 8500, operatorBp: 1500, playerLimit: 20, orderCommitment: null,
  createdAt: '2026-11-30T08:00:00.000Z', createdBy: 'op-1', startedAt: null, endedAt: null, cancelReason: null, version: 1, deckId: 1, drawIntervalMs,
});

// Fake services. Every command or draw is one unit-of-work call (uow); reads are not.
function rtHarness() {
  const clock = { mono: 0 };
  const timers = new DrivenTimers(clock);
  const tokens = new Map<string, MeUser>();
  const allowlist = new Set<string>();
  const revoked = new Set<string>();
  const { fetchImpl } = recordingFetch((call) => {
    const user = tokens.get((call.headers['authorization'] ?? '').replace(/^Bearer /, ''));
    return user ? jsonResp(200, { user }) : jsonResp(401, { error: 'Duplicate session detected' }); // an unknown session, as in helpers/httpAccess.ts
  });
  const auth = createAdminAuthenticator({
    adminApiUrl: 'http://admin.test/api/admin', redis: new PhysicalRedis(new MemoryRedis()), fetchImpl, timeoutMs: 100, logger: { warn() {} },
    revocations: { isRevoked: async (fp) => revoked.has(fp) },
  });
  const operators = { roleFor: async (i: { userId: string; isMainAdmin: boolean }) => (i.isMainAdmin ? 'main_admin' : allowlist.has(i.userId) ? 'operator' : null) };
  const pins = { verify: async () => undefined };
  const store = new Map<string, RoundView>();
  const transitions = new Map<string, RoundTransitionView[]>();
  const uow: string[] = [];
  const events: string[] = [];
  const hold: { get: Promise<void> | null } = { get: null };
  const fail: { command: string | null } = { command: null };
  let drawCount = 0;
  const move = (command: 'start' | 'pause' | 'resume' | 'cancel', from: RoundState[], to: RoundState) => async (cmd: { roundId: string; actorId: string }) => {
    uow.push(command);
    const cur = store.get(cmd.roundId);
    if (!cur) throw new RoundTransitionError('invalid_transition', 'selling', command, 'no such round');
    if (fail.command === command || !from.includes(cur.state)) throw new RoundTransitionError('invalid_transition', cur.state, command, `cannot ${command} a ${cur.state} round`);
    const next = { ...cur, state: to, version: cur.version + 1 };
    store.set(cmd.roundId, next);
    const list = transitions.get(cmd.roundId) ?? [];
    list.push({ id: list.length + 1, roundId: cmd.roundId, fromState: cur.state, toState: to, command, actorId: cmd.actorId, at: '2026-11-30T09:00:00.000Z', reason: null });
    transitions.set(cmd.roundId, list);
    events.push(`commit ${command}`);
    return next;
  };
  const rounds = {
    get: async (id: string) => {
      if (hold.get) await hold.get;
      return store.get(id) ?? null;
    },
    history: async (id: string) => transitions.get(id) ?? [],
    list: async () => [...store.values()],
    live: async () => null,
    start: move('start', ['selling'], 'drawing'),
    pause: move('pause', ['drawing'], 'paused'),
    resume: move('resume', ['paused'], 'drawing'),
    cancel: move('cancel', ['selling', 'drawing', 'paused'], 'cancelled'),
  };
  const drawResult = (roundId: string): DrawResult => ({
    draw: { id: 'd', roundId, sequence: drawCount, ball: drawCount, source: 'server', drawnBy: 'op', drawnAt: '2026-11-30T09:00:00.000Z' }, drawCount, remaining: 75 - drawCount, auditSeq: 1, win: null,
  });
  const draws = {
    drawNext: async (cmd: { roundId: string; expectedDrawCount: unknown }) => {
      uow.push('drawNext');
      if (cmd.expectedDrawCount !== drawCount) throw new DrawStaleError(cmd.expectedDrawCount as number, drawCount);
      drawCount += 1;
      return drawResult(cmd.roundId);
    },
    drawKeyed: async (cmd: { roundId: string; ball: unknown; ballConfirm: unknown }) => {
      uow.push('drawKeyed');
      if (cmd.ball !== cmd.ballConfirm) throw new DrawKeyedMismatchError();
      drawCount += 1;
      return drawResult(cmd.roundId);
    },
    count: async () => drawCount,
    history: async () => [],
  };
  // The real scheduler and store. Its drawer and pauses are spies; the timers are driven, so nothing draws unless a test advances them.
  const heartbeats = new AutoDrawHeartbeats();
  const pauses: Array<{ roundId: string; cause: AutoPauseCause }> = [];
  const pauseFail: { err: unknown } = { err: null };
  const schedulerDraws: number[] = [];
  const scheduler = new AutoDrawScheduler({
    heartbeats,
    drawer: (wa) => ({
      drawNext: async (cmd) => {
        if (!wa()) throw new Error('fence closed');
        schedulerDraws.push(cmd.expectedDrawCount);
        drawCount += 1;
        return drawResult(cmd.roundId);
      },
    }),
    rounds: {
      pauseAuto: async (cmd) => {
        pauses.push(cmd);
        if (pauseFail.err) throw pauseFail.err;
        return store.get(cmd.roundId)!;
      },
    },
    writesAllowed: () => true,
    hub: { wake() {} },
    monotonic: () => clock.mono,
    timers,
    log: () => {},
  });
  const spy = {
    arm: (id: string, interval: number, count: number) => {
      events.push(`arm ${id} ${interval} ${count}`);
      scheduler.arm(id, interval, count);
    },
    disarm: (id: string) => {
      events.push(`disarm ${id}`);
      scheduler.disarm(id);
    },
    status: (id: string) => scheduler.status(id),
  };
  const deps = { auth, operators, pins, rounds, draws, logger: { error() {} }, autoDraw: { heartbeats, scheduler: spy, monotonic: () => clock.mono } } as unknown as RoundRouteDeps;
  const app = new Elysia().use(roundRoutes(deps));
  const account = (over: Partial<MeUser> = {}, opts: { expMs?: number } = {}) => {
    const user = makeUser(over);
    const token = makeToken(opts.expMs === undefined ? {} : { expMs: opts.expMs });
    tokens.set(token, user);
    if (!user.isMainAdmin) allowlist.add(user.id);
    return { user, token, fp: tokenFingerprint(token) };
  };
  const send = async (method: string, path: string, token: string | null, body?: string, headers: Record<string, string> = {}) => {
    const h: Record<string, string> = { ...headers };
    if (token !== null) h['Authorization'] = `Bearer ${token}`;
    const res = await app.handle(new Request(`http://localhost${path}`, { method, headers: h, ...(body === undefined ? {} : { body }) }));
    const text = await res.text();
    let json: Record<string, unknown> = {};
    try {
      json = JSON.parse(text);
    } catch {
      /* not JSON */
    }
    return { status: res.status, json };
  };
  const beat = (id: string, token: string | null, body?: string) => send('POST', `/rounds/${id}/auto/heartbeat`, token, body);
  // An auto round drawing and armed, through the real start route: armed at clock.mono, touched for `who`.
  const startAuto = async (id: string, who: { token: string }, interval = 4000) => {
    store.set(id, rv(id, 'selling', 'auto', interval));
    const r = await send('POST', `/rounds/${id}/start`, who.token);
    assert.equal(r.status, 200);
  };
  const setDrawCount = (n: number) => {
    drawCount = n;
  };
  return { clock, timers, store, transitions, uow, events, hold, fail, heartbeats, scheduler, pauses, pauseFail, schedulerDraws, account, allowlist, revoked, send, beat, startAuto, setDrawCount };
}

const RUNNING = { state: 'running', reason: null, pauseCause: null, intervalMs: 4000, graceMs: 30000 };
const CT = { 'Content-Type': 'application/json' };

describe('P5-E heartbeat route: answers', () => {
  test('RT1: 200 with the status block; recorded for the caller\'s session at the monotonic time it was accepted', async () => {
    const t = rtHarness();
    const op = t.account();
    await t.startAuto('r-1', op);
    t.clock.mono = 1500;
    const r = await t.beat('r-1', op.token);
    assert.equal(r.status, 200);
    assert.deepEqual(r.json, { autoDraw: RUNNING });
    assert.equal(t.heartbeats.newest('r-1'), 1500);
  });

  test('RT2: no such round: 404 round_not_found', async () => {
    const t = rtHarness();
    const r = await t.beat('r-404', t.account().token);
    assert.deepEqual([r.status, r.json['code']], [404, 'round_not_found']);
  });

  test('RT3: a paused, selling or ended auto round: 409 round_not_drawing; not recorded; never resumes', async () => {
    const t = rtHarness();
    const op = t.account();
    for (const state of ['paused', 'selling', 'won', 'settled', 'cancelled'] as const) {
      t.store.set(`r-${state}`, rv(`r-${state}`, state));
      const r = await t.beat(`r-${state}`, op.token);
      assert.deepEqual([r.status, r.json['code']], [409, 'round_not_drawing'], state);
      assert.equal(t.store.get(`r-${state}`)!.state, state);
      assert.equal(t.heartbeats.newest(`r-${state}`), undefined);
    }
    assert.deepEqual(t.uow, [], 'no resume, no write of any kind');
  });

  test('RT4: a manual round: 409 wrong_draw_mode', async () => {
    const t = rtHarness();
    const op = t.account();
    for (const mode of ['manual-server', 'manual-keyed'] as const) {
      t.store.set(`r-${mode}`, rv(`r-${mode}`, 'drawing', mode, null));
      const r = await t.beat(`r-${mode}`, op.token);
      assert.deepEqual([r.status, r.json['code']], [409, 'wrong_draw_mode'], mode);
    }
  });

  test('RT5: POST /draws on an auto round: 409 wrong_draw_mode, nothing written; manual-server unchanged (201)', async () => {
    const t = rtHarness();
    const op = t.account();
    t.store.set('r-auto', rv('r-auto', 'drawing'));
    t.store.set('r-man', rv('r-man', 'drawing', 'manual-server', null));
    const body = JSON.stringify({ expectedDrawCount: 0 });
    const auto = await t.send('POST', '/rounds/r-auto/draws', op.token, body, CT);
    assert.deepEqual([auto.status, auto.json['code']], [409, 'wrong_draw_mode']);
    assert.deepEqual(t.uow, [], 'no draw transaction');
    const manual = await t.send('POST', '/rounds/r-man/draws', op.token, body, CT);
    assert.equal(manual.status, 201);
    assert.deepEqual(t.uow, ['drawNext']);
  });

  test('RT6: 429 too_many_heartbeats at 999 ms from the session\'s last accepted heartbeat; accepted at 1 000 ms', async () => {
    const t = rtHarness();
    const op = t.account();
    await t.startAuto('r-1', op);
    t.clock.mono = 2000;
    assert.equal((await t.beat('r-1', op.token)).status, 200);
    t.clock.mono = 2999;
    const limited = await t.beat('r-1', op.token);
    assert.deepEqual([limited.status, limited.json], [429, { error: 'One heartbeat per second per session', code: 'too_many_heartbeats' }]);
    assert.equal(t.heartbeats.newest('r-1'), 2000);
    t.clock.mono = 3000;
    assert.equal((await t.beat('r-1', op.token)).status, 200);
    assert.equal(t.heartbeats.newest('r-1'), 3000);
  });

  test('RT7: a drawing round whose timer stopped (pause_failed) or drew all 75 balls: 200 with that state; not recorded', async () => {
    const t = rtHarness();
    const op = t.account();
    await t.startAuto('r-1', op, 60000);
    t.pauseFail.err = new Error('the database is down');
    await t.timers.advanceTo(30000); // no heartbeat: expiry; the pause fails
    assert.equal(t.store.get('r-1')!.state, 'drawing');
    const r = await t.beat('r-1', op.token);
    assert.deepEqual([r.status, r.json], [200, { autoDraw: { ...RUNNING, intervalMs: 60000, state: 'stopped', reason: 'pause_failed' } }]);
    assert.equal(t.heartbeats.newest('r-1'), undefined);
    const u = rtHarness();
    const op2 = u.account();
    u.setDrawCount(74);
    u.store.set('r-2', rv('r-2', 'paused'));
    assert.equal((await u.send('POST', '/rounds/r-2/resume', op2.token)).status, 200);
    await u.timers.advanceTo(4000);
    const all = await u.beat('r-2', op2.token);
    assert.deepEqual([all.status, (all.json['autoDraw'] as Record<string, unknown>)['state']], [200, 'all_balls_drawn']);
    assert.equal(u.heartbeats.newest('r-2'), undefined);
  });
});

describe('P5-E heartbeat route: authentication and authorization', () => {
  const armed = async () => {
    const t = rtHarness();
    const op = t.account();
    await t.startAuto('r-1', op);
    t.clock.mono = 10_000;
    return { t, op, before: t.heartbeats.newest('r-1') };
  };

  test('RT8: no Authorization header: 401; not recorded', async () => {
    const { t, before } = await armed();
    assert.equal((await t.beat('r-1', null)).status, 401);
    assert.equal(t.heartbeats.newest('r-1'), before);
  });

  test('RT9: a malformed or unknown token: 401', async () => {
    const { t, before } = await armed();
    assert.equal((await t.beat('r-1', 'not-a-jwt')).status, 401);
    assert.equal((await t.beat('r-1', makeToken())).status, 401, 'well formed, unknown to the admin API');
    assert.equal(t.heartbeats.newest('r-1'), before);
  });

  test('RT10: an expired session: 401 (the guard)', async () => {
    const { t, before } = await armed();
    const old = t.account({}, { expMs: Date.now() - 60_000 });
    assert.equal((await t.beat('r-1', old.token)).status, 401);
    assert.equal(t.heartbeats.newest('r-1'), before);
  });

  test('RT11: a revoked token: 401', async () => {
    const { t, before } = await armed();
    const gone = t.account();
    t.revoked.add(gone.fp);
    assert.equal((await t.beat('r-1', gone.token)).status, 401);
    assert.equal(t.heartbeats.newest('r-1'), before);
  });

  test('RT12: authenticated but not allowlisted and not a main admin: 403', async () => {
    const { t, before } = await armed();
    const stranger = t.account();
    t.allowlist.delete(stranger.user.id);
    assert.equal((await t.beat('r-1', stranger.token)).status, 403);
    assert.equal(t.heartbeats.newest('r-1'), before);
  });

  test('RT13: an allowlisted operator keeps the round healthy (U-3)', async () => {
    const { t } = await armed();
    const other = t.account();
    assert.equal((await t.beat('r-1', other.token)).status, 200);
    assert.equal(t.heartbeats.newest('r-1'), 10_000);
  });

  test('RT14: a main admin keeps the round healthy (U-3)', async () => {
    const { t } = await armed();
    const boss = t.account({ isMainAdmin: true });
    assert.equal((await t.beat('r-1', boss.token)).status, 200);
    assert.equal(t.heartbeats.newest('r-1'), 10_000);
  });

  test('RT15: an operator removed from the allowlist: the next heartbeat is 403 (the allowlist is read on every request)', async () => {
    const { t, op } = await armed();
    assert.equal((await t.beat('r-1', op.token)).status, 200);
    t.allowlist.delete(op.user.id);
    t.clock.mono = 12_000;
    assert.equal((await t.beat('r-1', op.token)).status, 403);
    assert.equal(t.heartbeats.newest('r-1'), 10_000);
  });
});

describe('P5-E round routes: other rules', () => {
  test('RT16: a non-empty body is refused (400 invalid_body); not recorded', async () => {
    const t = rtHarness();
    const op = t.account();
    await t.startAuto('r-1', op);
    t.clock.mono = 5000;
    for (const body of ['{}', ' ', 'x']) {
      const r = await t.beat('r-1', op.token, body);
      assert.deepEqual([r.status, r.json['code']], [400, 'invalid_body'], JSON.stringify(body));
    }
    assert.equal(t.heartbeats.newest('r-1'), 0);
    assert.equal((await t.beat('r-1', op.token, '')).status, 200, 'an empty body is the heartbeat');
  });

  test('RT17: the heartbeat makes no unit-of-work call', async () => {
    const t = rtHarness();
    const op = t.account();
    await t.startAuto('r-1', op);
    const before = [...t.uow];
    for (let i = 1; i <= 5; i += 1) {
      t.clock.mono = i * 5000;
      assert.equal((await t.beat('r-1', op.token)).status, 200);
    }
    assert.deepEqual(t.uow, before);
  });

  test('RT18: start auto: arm (interval, 0) and touch after the commit; resume: arm with the drawn count and touch; a manual start: no arm', async () => {
    const t = rtHarness();
    const op = t.account();
    t.clock.mono = 700;
    await t.startAuto('r-1', op, 5000);
    assert.deepEqual(t.events, ['commit start', 'arm r-1 5000 0']);
    assert.equal(t.heartbeats.newest('r-1'), 700, 'the start counts as the caller\'s heartbeat');
    assert.equal((await t.send('POST', '/rounds/r-1/pause', op.token)).status, 200);
    t.setDrawCount(6);
    t.clock.mono = 9000;
    assert.equal((await t.send('POST', '/rounds/r-1/resume', op.token)).status, 200);
    assert.deepEqual(t.events.slice(-2), ['commit resume', 'arm r-1 5000 6']);
    assert.equal(t.heartbeats.newest('r-1'), 9000, 'the resume counts too, even within 1 s of nothing');
    await t.timers.advanceTo(14_000);
    assert.deepEqual(t.schedulerDraws, [6], 'the first ball one interval after the resume, at the resumed count');
    const u = rtHarness();
    const op2 = u.account();
    u.store.set('r-m', rv('r-m', 'selling', 'manual-server', null));
    assert.equal((await u.send('POST', '/rounds/r-m/start', op2.token)).status, 200);
    assert.deepEqual(u.events, ['commit start']);
    assert.equal(u.timers.pending.size, 0);
  });

  test('RT19: pause and cancel disarm after the commit; a failed pause does not disarm', async () => {
    const t = rtHarness();
    const op = t.account();
    const boss = t.account({ isMainAdmin: true });
    await t.startAuto('r-1', op);
    t.fail.command = 'pause';
    assert.equal((await t.send('POST', '/rounds/r-1/pause', op.token)).status, 409);
    assert.deepEqual(t.scheduler.status('r-1'), { state: 'running', reason: null });
    assert.ok(!t.events.some((e) => e.startsWith('disarm')));
    t.fail.command = null;
    assert.equal((await t.send('POST', '/rounds/r-1/pause', op.token)).status, 200);
    assert.deepEqual(t.events.slice(-2), ['commit pause', 'disarm r-1']);
    assert.equal(t.timers.pending.size, 0);
    assert.equal((await t.send('POST', '/rounds/r-1/resume', op.token)).status, 200);
    const cancel = await t.send('POST', '/rounds/r-1/cancel', boss.token, JSON.stringify({ reason: 'test', pin: '482916' }), CT);
    assert.equal(cancel.status, 200);
    assert.deepEqual(t.events.slice(-2), ['commit cancel', 'disarm r-1']);
    assert.equal(t.heartbeats.isArmed('r-1'), false);
  });

  test('RT20: GET /rounds/:id: the autoDraw block for each state and pause cause; null for manual rounds; the round key set unchanged', async () => {
    const t = rtHarness();
    const op = t.account();
    await t.startAuto('r-1', op);
    const get = async (id: string) => (await t.send('GET', `/rounds/${id}`, op.token)).json;
    const running = await get('r-1');
    assert.deepEqual(Object.keys(running), ['round', 'autoDraw']);
    assert.deepEqual(Object.keys(running['round'] as object), Object.keys(roundResponseDto(rv('x', 'drawing'))));
    assert.deepEqual(running['autoDraw'], RUNNING);
    t.store.set('r-m', rv('r-m', 'drawing', 'manual-keyed', null));
    assert.equal((await get('r-m'))['autoDraw'], null);
    t.store.set('r-i', rv('r-i', 'drawing'));
    assert.deepEqual((await get('r-i'))['autoDraw'], { ...RUNNING, state: 'idle' }, 'drawing but not armed');
    const tr = (actorId: string, reason: string | null): RoundTransitionView => ({ id: 2, roundId: 'r-p', fromState: 'drawing', toState: 'paused', command: 'pause', actorId, at: 'x', reason });
    t.store.set('r-p', rv('r-p', 'paused'));
    for (const [actor, reason, cause] of [
      ['system:autodraw', 'auto_heartbeat_lost', 'auto_heartbeat_lost'], ['system:autodraw', 'auto_late_tick', 'auto_late_tick'],
      ['system:autodraw', 'auto_slow_draw', 'auto_slow_draw'], ['system:autodraw', 'auto_draw_failed', 'auto_draw_failed'],
      ['system', 'recovered after a server restart', 'restart'], ['op-1', null, 'operator'],
    ] as const) {
      t.transitions.set('r-p', [tr(actor, reason)]);
      assert.deepEqual((await get('r-p'))['autoDraw'], { ...RUNNING, state: 'idle', pauseCause: cause }, cause);
    }
    assert.equal(pauseCauseOf([]), null);
    assert.equal(pauseCauseOf([{ ...tr('op-1', null), toState: 'drawing' }]), null, 'not paused: no cause');
    const all = rtHarness();
    const op3 = all.account();
    all.setDrawCount(74);
    all.store.set('r-a', rv('r-a', 'paused'));
    await all.send('POST', '/rounds/r-a/resume', op3.token);
    await all.timers.advanceTo(4000);
    assert.deepEqual((await all.send('GET', '/rounds/r-a', op3.token)).json['autoDraw'], { ...RUNNING, state: 'all_balls_drawn' });
    const stopped = rtHarness();
    const op4 = stopped.account();
    await stopped.startAuto('r-s', op4);
    stopped.pauseFail.err = new Error('down');
    await stopped.timers.advanceTo(30_000);
    assert.deepEqual((await stopped.send('GET', '/rounds/r-s', op4.token)).json['autoDraw'], { ...RUNNING, state: 'stopped', reason: 'pause_failed' });
  });

  test('RT21: serialization: a heartbeat whose round read finishes after an expiry decision is refused at record(): 409, not recorded; the pause commits', async () => {
    const t = rtHarness();
    const op = t.account();
    await t.startAuto('r-1', op, 60000);
    let release!: () => void;
    t.hold.get = new Promise<void>((r) => {
      release = r;
    });
    t.clock.mono = 29_999;
    const pending = t.beat('r-1', op.token); // authenticated, waiting on the round read
    await SETTLE();
    await t.timers.advanceTo(30_000); // the expiry decision: disarm, pauseAuto
    assert.deepEqual(t.pauses, [{ roundId: 'r-1', cause: 'auto_heartbeat_lost' }]);
    t.hold.get = null;
    release();
    const r = await pending;
    assert.deepEqual([r.status, r.json['code']], [409, 'round_not_drawing']);
    assert.equal(t.heartbeats.newest('r-1'), undefined);
    assert.equal(t.pauses.length, 1);
  });
});

describe('P5-E external refusals never reach the scheduler (E-10)', () => {
  const healthy = async () => {
    const t = rtHarness();
    const op = t.account();
    await t.startAuto('r-1', op);
    const marks = { events: t.events.length, sets: t.timers.sets, pending: [...t.timers.pending.keys()] };
    const untouched = () => {
      assert.equal(t.events.length, marks.events, 'no arm, no disarm');
      assert.equal(t.timers.sets, marks.sets, 'no timer set: the generation is unchanged');
      assert.deepEqual([...t.timers.pending.keys()], marks.pending);
      assert.deepEqual(t.pauses, []);
      assert.deepEqual(t.scheduler.status('r-1'), { state: 'running', reason: null });
    };
    return { t, op, untouched };
  };

  test('RT22: POST /draws on an auto round with a fresh and a stale expectedDrawCount: 409 wrong_draw_mode both times; no unit of work; scheduler untouched', async () => {
    const { t, op, untouched } = await healthy();
    for (const n of [0, 5]) {
      const r = await t.send('POST', '/rounds/r-1/draws', op.token, JSON.stringify({ expectedDrawCount: n }), CT);
      assert.deepEqual([r.status, r.json['code']], [409, 'wrong_draw_mode'], String(n));
    }
    assert.deepEqual(t.uow, ['start']);
    untouched();
  });

  test('RT23: POST /draws/keyed on an auto round (matching and mismatching entries): 409 wrong_draw_mode; no unit of work, so no draw.keyed_rejected', async () => {
    const { t, op, untouched } = await healthy();
    for (const [ball, ballConfirm] of [[7, 7], [7, 8]]) {
      const r = await t.send('POST', '/rounds/r-1/draws/keyed', op.token, JSON.stringify({ expectedDrawCount: 0, ball, ballConfirm }), CT);
      assert.deepEqual([r.status, r.json['code']], [409, 'wrong_draw_mode']);
    }
    assert.deepEqual(t.uow, ['start']);
    untouched();
  });

  test('RT24: every heartbeat refusal (401, 403, 404, 409, 429) and every failed operator command: no pauseAuto, no disarm; the other sessions\' entries stay', async () => {
    const { t, op, untouched } = await healthy();
    const other = t.account();
    t.clock.mono = 3000;
    assert.equal((await t.beat('r-1', other.token)).status, 200);
    const marks = t.events.length;
    const stranger = t.account();
    t.allowlist.delete(stranger.user.id);
    t.store.set('r-p', rv('r-p', 'paused'));
    t.clock.mono = 3500;
    const statuses = [
      (await t.beat('r-1', null)).status,
      (await t.beat('r-1', stranger.token)).status,
      (await t.beat('r-404', op.token)).status,
      (await t.beat('r-p', op.token)).status,
      (await t.beat('r-1', other.token)).status,
    ];
    assert.deepEqual(statuses, [401, 403, 404, 409, 429]);
    for (const path of ['/rounds/r-1/start', '/rounds/r-1/resume', '/rounds/r-p/pause']) {
      assert.equal((await t.send('POST', path, op.token)).status, 409, path);
    }
    assert.equal(t.events.length, marks, 'no arm, no disarm');
    assert.equal(t.heartbeats.newest('r-1'), 3000, 'session B\'s entry is kept');
    untouched();
  });
});
