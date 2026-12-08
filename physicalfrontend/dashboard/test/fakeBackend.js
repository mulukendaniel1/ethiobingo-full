// Stage S3d-1: a fake physicalbackend for the round tests (the S3c-2 tests keep their own). It keeps one venue's rounds and draws
// in memory and decides with the backend's own code, imported read-only: the state machine (nextState), the draw rules
// (checkExpectedDrawCount, validateKeyedNumber, createBallOrder), the operator's actions (actionsFor), and its errors: the real
// service error classes turned into responses by src/http/errors.ts, so every status, code, reason and message is the backend's.
// Every change is sent on the open event streams as the backend would send it (mapAuditRow + formatSseEvent).
// Test controls: over (replace a route), hold (a route waits until released), loseAnswer (the change is made, then the
// connection fails, as when an answer is lost), sell (a sale made elsewhere, until the sale views exist).
// P5-D: the keyed route takes the ball twice (ball, ballConfirm), as the backend does: a mismatch on a drawing keyed round with a
// fresh count records a rejection in state.rejections ({ roundId, expectedDrawCount }, an audit seq but never an event) and answers
// 422 keyed_mismatch.
// P5-E: automatic drawing as the backend runs it, on a driven clock (state.now, milliseconds; advance(ms) moves it). A start or
// resume of an auto round arms it: the interval is fixed at start (opts.autoIntervalMs, default 4000) and the start counts as a
// heartbeat. Each tick draws the next ball of the server order (draw.number). POST /rounds/:id/auto/heartbeat takes no body,
// refuses a manual round (409 wrong_draw_mode) and a round that is not drawing or not armed (409 round_not_drawing), limits one
// session (its Authorization) to one accepted heartbeat per HEARTBEAT_MIN_GAP_MS (429 too_many_heartbeats) and answers the autoDraw
// block. B-1: a round is expired, and paused with the cause auto_heartbeat_lost, when the last heartbeat is HEARTBEAT_GRACE_MS old
// or older (the backend's own constants). POST /draws and /draws/keyed refuse an auto round (409 wrong_draw_mode). GET /rounds/:id
// answers the round with drawIntervalMs and the autoDraw block (the cause only while paused). restart() pauses every armed round
// as the boot recovery does (cause restart); network(false) fails every request and closes the open streams until network(true).

const BACKEND = new URL('../../../physicalbackend/src/', import.meta.url);
const load = (p) => import(new URL(p, BACKEND).href);
const { nextState } = await load('domain/roundStateMachine.ts');
const { BALL_COUNT, checkExpectedDrawCount, createBallOrder, drawSourceFor, hasServerBallOrder, parseDrawMode, validateKeyedNumber } = await load('domain/draw.ts');
const { actionsFor } = await load('domain/permissions.ts');
const { errorResponse } = await load('http/errors.ts');
const { RoundAlreadyLiveError, RoundCommissionError, RoundInputError, RoundNotFoundError, RoundTransitionError } = await load('services/roundService.ts');
const { DrawAlreadyDrawnError, DrawExhaustedError, DrawInputError, DrawKeyedMismatchError, DrawModeError, DrawRoundNotDrawingError, DrawStaleError } = await load('services/drawService.ts');
const { mapAuditRow } = await load('realtime/auditEvents.ts');
const { formatSseEvent } = await load('realtime/events.ts');
const { HEARTBEAT_GRACE_MS, HEARTBEAT_MIN_GAP_MS } = await load('services/autoDrawHeartbeats.ts');

export const TOKEN_A = 'eyJhbGciOiJIUzI1NiJ9.eyJ1c2VySWQiOiJ1MSJ9.c2ln';
export const TOKEN_B = 'eyJhbGciOiJIUzI1NiJ9.eyJ1c2VySWQiOiJ1MiJ9.c2lnMg';
export const AT = '2026-11-20T10:00:00.000Z';
export const OPERATOR_ACTIONS = Object.freeze([...actionsFor('operator')]);
export const MAIN_ADMIN_ACTIONS = Object.freeze([...actionsFor('main_admin')]);
export const sessionInfo = (o = {}) => ({ userId: 'u1', isMainAdmin: false, role: 'operator', actions: [...OPERATOR_ACTIONS], pinSet: true, ...o });

export const json = (status, body, headers = {}) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json', ...headers } });
const QUIET_LOG = { error() {} };
const LIVE = ['selling', 'drawing', 'paused', 'won'];
const DONE = { start: 'round.started', pause: 'round.paused', resume: 'round.resumed' };

/** The route pattern of a request: 'POST /rounds/:id/draws' and so on. */
function routeKey(method, path) {
  const m = /^\/rounds\/([^/]+)(\/.*)?$/.exec(path);
  if (m && m[1] !== 'live') return { key: `${method} /rounds/:id${m[2] ?? ''}`, id: decodeURIComponent(m[1]) };
  return { key: `${method} ${path}`, id: null };
}

export function fakeBackend(opts = {}) {
  const calls = [];
  const over = {};
  const holds = {};
  const lose = {};
  const streams = [];
  const enc = new TextEncoder();
  const order = [...(opts.order ?? createBallOrder())];
  const state = { n: 0, rounds: new Map(), draws: new Map(), live: null, soldCount: 0, commission: opts.commission ?? true, seq: 100, logins: 0, session: opts.session ?? sessionInfo(), rejections: [], now: 0, auto: new Map(), netDown: false, autoIntervalMs: opts.autoIntervalMs ?? 4000 };

  const roundDto = (r) => ({ ...r });
  const liveRound = () => (state.live !== null && LIVE.includes(state.rounds.get(state.live).state) ? state.rounds.get(state.live) : null);
  const drawsOf = (id) => state.draws.get(id) ?? [];
  const bump = (r, patch) => {
    const next = { ...r, ...patch, version: r.version + 1 };
    state.rounds.set(r.id, next);
    return next;
  };

  // ---- events, as the backend writes them to its streams
  const emit = (action, payload, r) => {
    state.seq += 1;
    const m = mapAuditRow({ seq: state.seq, at: AT, action, roundId: r.id, payload: JSON.stringify(payload), drawMode: r.drawMode, drawnCount: drawsOf(r.id).length, soldCount: state.soldCount });
    if (!m.ok) throw new Error(`fake backend: event not mapped: ${m.why}`);
    const wire = formatSseEvent(m.event);
    for (const s of streams) s.push(wire);
  };

  const overview = () => {
    const r = liveRound();
    const d = r === null ? [] : drawsOf(r.id);
    return {
      generatedAt: AT,
      day: { date: '2026-11-20', timeZone: 'Africa/Addis_Ababa', from: '2026-11-19T21:00:00.000Z', to: '2026-11-20T21:00:00.000Z' },
      cartelas: { registered: 40, max: 400 },
      liveRound: r === null ? null : {
        round: roundDto(r), drawCount: d.length, remaining: BALL_COUNT - d.length, lastDraw: d.length === 0 ? null : d[d.length - 1],
        saleCount: state.soldCount, playerCount: state.soldCount, poolSantim: state.soldCount * r.priceSantim,
      },
      today: { roundsCreated: state.n, roundsStarted: 0, roundsCancelled: 0, saleCount: state.soldCount, salesSantim: state.soldCount * 1000, cancelledSaleCount: 0, cancelledSalesSantim: 0 },
    };
  };

  // ---- automatic drawing (P5-E)
  const autoDto = (r) => {
    const a = state.auto.get(r.id);
    return { state: a?.state ?? 'idle', reason: null, pauseCause: r.state === 'paused' ? a?.cause ?? null : null, intervalMs: a?.intervalMs ?? null, graceMs: HEARTBEAT_GRACE_MS };
  };
  /** A committed start or resume of an auto round: armed, and the start counts as a heartbeat. */
  const arm = (r) => {
    const old = state.auto.get(r.id);
    const intervalMs = old?.intervalMs ?? state.autoIntervalMs; // fixed at start
    state.auto.set(r.id, { state: 'running', intervalMs, lastBeat: state.now, nextTick: state.now + intervalMs, cause: null, accepted: old?.accepted ?? new Map() });
  };
  const autoPause = (id, cause) => {
    const r = state.rounds.get(id);
    const a = state.auto.get(id);
    a.state = 'idle';
    a.cause = cause;
    const next = bump(r, { state: 'paused' });
    if (cause === 'restart') emit('round.recovered', { from: 'drawing', to: 'paused' }, next);
    else emit('round.paused', { command: 'pause', from: 'drawing', to: 'paused', version: next.version, cause }, next);
  };
  const autoTick = (id) => {
    const r = state.rounds.get(id);
    const a = state.auto.get(id);
    const drawn = drawsOf(id);
    const d = { sequence: drawn.length + 1, ball: order[drawn.length], source: drawSourceFor(r.drawMode), drawnBy: 'system:auto-draw', drawnAt: AT };
    state.draws.set(id, [...drawn, d]);
    emit('draw.number', { ball: d.ball, seq: d.sequence, source: d.source }, r);
    a.nextTick += a.intervalMs;
    if (d.sequence >= BALL_COUNT) a.state = 'all_balls_drawn';
  };
  /** Moves the clock by ms: every tick and every expiry due on the way happens in time order (an expiry first at a tie). */
  const advance = (ms) => {
    const end = state.now + ms;
    for (;;) {
      let next = null;
      for (const [id, a] of state.auto) {
        if (a.state !== 'running') continue;
        const expiry = a.lastBeat + HEARTBEAT_GRACE_MS; // B-1: expired at an age of exactly the grace
        const t = Math.min(expiry, a.nextTick);
        if (t <= end && (next === null || t < next.t)) next = { t, id, expire: expiry <= a.nextTick };
      }
      if (next === null) break;
      state.now = next.t;
      if (next.expire) autoPause(next.id, 'auto_heartbeat_lost');
      else autoTick(next.id);
    }
    state.now = end;
  };
  function heartbeat(c) {
    if (c.raw !== undefined) return json(400, { error: 'the heartbeat takes no body', code: 'invalid_body' });
    const r = state.rounds.get(c.id);
    if (r === undefined) throw new RoundNotFoundError(c.id);
    if (r.drawMode !== 'auto') throw new DrawModeError(r.id, r.drawMode);
    if (r.state !== 'drawing') throw new DrawRoundNotDrawingError(r.id, r.state);
    const a = state.auto.get(r.id);
    if (a.state === 'stopped' || a.state === 'all_balls_drawn') return json(200, { autoDraw: autoDto(r) }); // not recorded
    if (a.state !== 'running') throw new DrawRoundNotDrawingError(r.id, r.state);
    const last = a.accepted.get(c.auth);
    if (last !== undefined && state.now - last < HEARTBEAT_MIN_GAP_MS) return json(429, { error: 'One heartbeat per second per session', code: 'too_many_heartbeats' });
    a.accepted.set(c.auth, state.now);
    a.lastBeat = state.now;
    return json(200, { autoDraw: autoDto(r) });
  }

  const onlyFields = (body, fields) => {
    for (const k of Object.keys(body)) if (!fields.includes(k)) return json(400, { error: `unknown field ${k}`, code: 'unknown_field', field: k });
    return null;
  };

  // ---- the routes, each deciding with the backend's rules
  const handlers = {
    'POST /api/admin/login': () => json(200, { token: state.logins++ === 0 ? TOKEN_A : TOKEN_B, user: { id: 'u1' } }),
    'GET /session': () => json(200, state.session),
    'POST /logout': () => new Response(null, { status: 204 }),
    'GET /dashboard': () => json(200, overview()),
    'GET /rounds/:id/draws': (c) => {
      if (!state.rounds.has(c.id)) throw new RoundNotFoundError(c.id);
      const d = drawsOf(c.id);
      return json(200, { roundId: c.id, drawCount: d.length, draws: d });
    },
    'POST /rounds': (c) => {
      const extra = onlyFields(c.body, ['drawMode']);
      if (extra) return extra;
      const mode = parseDrawMode(c.body.drawMode);
      if (mode === null) throw new RoundInputError('drawMode', 'invalid', 'drawMode must be one of: auto, manual-server, manual-keyed');
      if (!state.commission) throw new RoundCommissionError('missing');
      const live = liveRound();
      if (live !== null) throw new RoundAlreadyLiveError(live.id);
      state.n += 1;
      const r = {
        id: `r_${state.n}`, roundNumber: state.n, state: 'selling', drawMode: mode, priceSantim: 1000, winnersBp: 8000, operatorBp: 1000, playerLimit: 100,
        orderCommitment: null, createdAt: AT, createdBy: 'u1', startedAt: null, endedAt: null, cancelReason: null, version: 1,
      };
      state.rounds.set(r.id, r);
      state.draws.set(r.id, []);
      state.live = r.id;
      state.soldCount = 0;
      emit('round.created', {}, r);
      return json(201, { round: roundDto(r) });
    },
    'POST /rounds/:id/start': (c) => command(c, 'start'),
    'POST /rounds/:id/pause': (c) => command(c, 'pause'),
    'POST /rounds/:id/resume': (c) => command(c, 'resume'),
    'POST /rounds/:id/draws': (c) => drawBall(c, false),
    'POST /rounds/:id/draws/keyed': (c) => drawBall(c, true),
    'POST /rounds/:id/auto/heartbeat': (c) => heartbeat(c),
    'GET /rounds/:id': (c) => {
      const r = state.rounds.get(c.id);
      if (r === undefined) throw new RoundNotFoundError(c.id);
      return json(200, { round: { ...roundDto(r), drawIntervalMs: state.auto.get(r.id)?.intervalMs ?? null }, autoDraw: r.drawMode === 'auto' ? autoDto(r) : null });
    },
  };

  function command(c, name) {
    if (c.body !== null && Object.keys(c.body).length > 0) return onlyFields(c.body, []);
    const r = state.rounds.get(c.id);
    if (r === undefined) throw new RoundNotFoundError(c.id);
    const t = nextState(r.state, name, { soldCount: state.soldCount });
    if (!t.ok) throw new RoundTransitionError(t.code, t.from, name, t.message);
    const next = bump(r, { state: t.to, ...(name === 'start' ? { startedAt: AT, orderCommitment: hasServerBallOrder(r.drawMode) ? 'a'.repeat(64) : null } : {}) });
    emit(DONE[name], { from: r.state, to: t.to }, next);
    if (next.drawMode === 'auto' && next.state === 'drawing') arm(next);
    if (next.drawMode === 'auto' && name === 'pause') Object.assign(state.auto.get(next.id), { state: 'idle', cause: 'operator' });
    return json(200, { round: roundDto(next) });
  }

  function drawBall(c, keyed) {
    const extra = onlyFields(c.body, keyed ? ['expectedDrawCount', 'ball', 'ballConfirm'] : ['expectedDrawCount']);
    if (extra) return extra;
    const ar = state.rounds.get(c.id);
    if (ar?.drawMode === 'auto') throw new DrawModeError(ar.id, ar.drawMode); // P5-E: refused before any transaction
    const expected = c.body.expectedDrawCount;
    if (!Number.isInteger(expected) || expected < 0 || expected > BALL_COUNT) throw new DrawInputError('expectedDrawCount', 'invalid', `expectedDrawCount must be a whole number from 0 to ${BALL_COUNT}`);
    if (keyed) {
      const first = validateKeyedNumber(c.body.ball, []);
      if (!first.ok) throw new DrawInputError('ball', first.code, 'the ball must be a whole number from 1 to 75');
      if (c.body.ballConfirm === undefined || c.body.ballConfirm === null) throw new DrawInputError('ballConfirm', 'missing', 'ballConfirm is required: the ball entered a second time');
      const second = validateKeyedNumber(c.body.ballConfirm, []);
      if (!second.ok) throw new DrawInputError('ballConfirm', second.code, 'the second entry (ballConfirm) must be a whole number from 1 to 75');
    }
    const r = state.rounds.get(c.id);
    if (r === undefined) throw new RoundNotFoundError(c.id);
    if (r.state !== 'drawing') throw new DrawRoundNotDrawingError(r.id, r.state);
    if (hasServerBallOrder(r.drawMode) === keyed) throw new DrawModeError(r.id, r.drawMode);
    const drawn = drawsOf(r.id);
    if (!checkExpectedDrawCount(expected, drawn.length).ok) throw new DrawStaleError(expected, drawn.length);
    if (drawn.length >= BALL_COUNT) throw new DrawExhaustedError(r.id);
    if (keyed && c.body.ball !== c.body.ballConfirm) {
      state.seq += 1; // the backend's draw.keyed_rejected audit record: a seq, never an event
      state.rejections.push({ roundId: r.id, expectedDrawCount: expected });
      throw new DrawKeyedMismatchError();
    }
    let ball;
    if (keyed) {
      const v = validateKeyedNumber(c.body.ball, drawn.map((d) => d.ball));
      if (!v.ok) throw v.code === 'already_drawn' ? new DrawAlreadyDrawnError(c.body.ball) : new DrawInputError('ball', v.code, 'the ball must be a whole number from 1 to 75');
      ball = v.number;
    } else {
      ball = order[drawn.length];
    }
    const d = { sequence: drawn.length + 1, ball, source: drawSourceFor(r.drawMode), drawnBy: 'u1', drawnAt: AT };
    state.draws.set(r.id, [...drawn, d]);
    emit('draw.number', { ball, seq: d.sequence, source: d.source }, r);
    return json(201, { draw: d, drawCount: d.sequence, remaining: BALL_COUNT - d.sequence });
  }

  // ---- GET /events: an open stream the backend writes its events to
  const openStream = (signal) => {
    let ctrl;
    const body = new ReadableStream({ start(cc) { ctrl = cc; } });
    const s = {
      aborted: false,
      push: (text) => { try { ctrl.enqueue(enc.encode(text)); } catch { /* closed */ } },
      close: () => { try { ctrl.error(new Error('network down')); } catch { /* closed */ } },
    };
    signal?.addEventListener('abort', () => {
      s.aborted = true;
      const i = streams.indexOf(s);
      if (i >= 0) streams.splice(i, 1);
      try { ctrl.error(new Error('aborted')); } catch { /* closed */ }
    }, { once: true });
    streams.push(s);
    s.push('retry: 10\n\n');
    return new Response(body, { status: 200, headers: { 'content-type': 'text/event-stream' } });
  };

  const fetchImpl = async (url, init) => {
    const u = new URL(url);
    const { key, id } = routeKey(init.method, u.pathname);
    const headers = { ...(init.headers ?? {}) };
    let body = null;
    if (typeof init.body === 'string') body = JSON.parse(init.body);
    const call = { key, id, url: String(url), path: u.pathname, auth: headers.Authorization ?? null, body, lastEventId: headers['Last-Event-ID'] };
    calls.push(call);
    if (state.netDown) throw new TypeError('fetch failed'); // P5-E: the network is down
    if (key === 'GET /events') return openStream(init.signal);
    const gate = holds[key]?.shift();
    if (gate) await gate.promise;
    if (init.signal?.aborted) throw new DOMException('aborted', 'AbortError');
    const h = over[key] ?? handlers[key];
    if (!h) return json(404, { error: 'no route', code: 'not_found' });
    let res;
    try {
      res = await h({ ...call, body: body ?? {}, raw: init.body });
    } catch (err) {
      res = errorResponse(err, QUIET_LOG);
    }
    if (lose[key] > 0) {
      lose[key] -= 1;
      throw new TypeError('fetch failed'); // the change (if any) was made; the answer never arrives
    }
    return res;
  };

  return {
    calls,
    state,
    streams,
    fetchImpl,
    order,
    over,
    count: (key) => calls.filter((c) => c.key === key).length,
    /** The next call of this route waits until release() is called. */
    hold(key) {
      let release = () => {};
      const promise = new Promise((r) => { release = r; });
      (holds[key] ??= []).push({ promise });
      return { release };
    },
    /** The next n answers of this route are lost after the backend made the change. */
    loseAnswer(key, n = 1) {
      lose[key] = (lose[key] ?? 0) + n;
    },
    /** Sales made elsewhere (the sale views come in S3d-2). */
    sell(n = 1) {
      const r = liveRound();
      state.soldCount += n;
      if (r !== null) emit('sale.created', {}, r);
    },
    /** The backend's own next ball for a server drawn round. */
    nextServerBall: (id) => order[drawsOf(id).length],
    drawsOf,
    // P5-E
    advance,
    now: () => state.now,
    autoOf: (id) => state.auto.get(id),
    /** The boot recovery after a restart: every armed auto round is paused (cause restart) and the heartbeats are forgotten. */
    restart() {
      for (const [id, a] of state.auto) if (a.state === 'running') autoPause(id, 'restart');
      for (const a of state.auto.values()) a.accepted = new Map();
    },
    /** network(false): every request fails and the open streams close; network(true): back. */
    network(up) {
      state.netDown = !up;
      if (!up) for (const st of [...streams]) { streams.splice(streams.indexOf(st), 1); st.close(); }
    },
  };
}
