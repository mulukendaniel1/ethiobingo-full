// Stage S3c-2: the live event stream wired into the dashboard (dashboard.js with env.live), on the fake DOM, with a fake backend
// that serves REST and GET /events. The stream is the real frozen tvStream.js; events are built by the backend's own code. The
// stream starts only after GET /session succeeded; events reload REST data, merged and bounded, and nothing from an event is
// shown; 401 and 403 on the stream are checked through GET /session; replacements are limited; logout, expiry, another account
// and pagehide stop the stream; stopped instances cannot reach the page; the token is only ever in the Authorization header.
import { afterEach, describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createTvStream } from '../../tv/tvStream.js';
import { readOperatorToken } from '../../tv/tvSession.js';
import { startDashboard } from '../dashboard.js';
import { validateConfig } from '../config.js';
import { NOTICE_STREAM_FORBIDDEN, NOTICE_STREAM_UNAVAILABLE } from '../events.js';
import { byRole, fakeDocument, fakeWindow, settle, texts } from './fakeDom.js';

const BACKEND = new URL('../../../physicalbackend/src/', import.meta.url);
const { buildSnapshot, formatSseEvent } = await import(new URL('realtime/events.ts', BACKEND).href);
const { mapAuditRow } = await import(new URL('realtime/auditEvents.ts', BACKEND).href);
const { formatSnapshot } = await import(new URL('realtime/sseStream.ts', BACKEND).href);
// S3d-0: refusals as the backend sends them, built by its own helper (src/http/errors.ts), with the codes src/http/access.ts uses.
const { forbidden } = await import(new URL('http/errors.ts', BACKEND).href);
const NOT_OPERATOR = () => forbidden('not_operator', 'This account is not a physical bingo operator');
const EMPTY_403 = () => json(403, { error: 'Forbidden' }); // no code: api.js names it 'forbidden'

// ---- cleanup: every dashboard stream and every real tvStream instance stops after each test, also after a failed assertion --

const HANDLES = new Set();
const STREAMS = new Set();
afterEach(() => {
  for (const h of HANDLES) h.live?.stop();
  for (const s of STREAMS) s.stop();
  HANDLES.clear();
  STREAMS.clear();
});

// ---- fixtures (as in views.test.js) --------------------------------------------------------------------------------------

const RID = '7f0c2a4e-1b2c-4d5e-8f90-123456789abc';
const ROUND = { id: RID, roundNumber: 4, state: 'drawing', drawMode: 'manual-server', priceSantim: 1000, winnersBp: 8000, operatorBp: 2000, playerLimit: 20, orderCommitment: 'c', createdAt: 'a', createdBy: 'u1', startedAt: 'b', endedAt: null, cancelReason: null, version: 3 };
const OVERVIEW = (ball = 61) => ({
  generatedAt: '2026-11-19T09:00:00.000Z',
  day: { date: '2026-11-19', timeZone: 'Africa/Addis_Ababa', from: 'f', to: 't' },
  cartelas: { registered: 12, max: 400 },
  liveRound: { round: ROUND, drawCount: 7, remaining: 68, lastDraw: { sequence: 7, ball, source: 'server', drawnBy: 'u1', drawnAt: 'x' }, saleCount: 3, playerCount: 2, poolSantim: 3000 },
  today: { roundsCreated: 2, roundsStarted: 1, roundsCancelled: 1, saleCount: 5, salesSantim: 5000, cancelledSaleCount: 2, cancelledSalesSantim: 2000 },
});
const DRAWS = (last = 61) => ({ roundId: RID, drawCount: 7, draws: [5, 18, 33, 47, 52, 70, last].map((ball, i) => ({ sequence: i + 1, ball, source: 'server', drawnBy: 'u1', drawnAt: 'x' })) });
const SESSION_INFO = { userId: 'u1', isMainAdmin: false, role: 'operator', actions: ['dashboard.view', 'draw.history.view'], pinSet: true };
const TOKEN_A = 'eyJhbGciOiJIUzI1NiJ9.eyJ1c2VySWQiOiJ1MSJ9.c2ln';
const TOKEN_B = 'eyJhbGciOiJIUzI1NiJ9.eyJ1c2VySWQiOiJ1MiJ9.c2lnMg';
const LOCAL = validateConfig({ apiBase: 'http://localhost:4100', adminLogin: 'http://127.0.0.1:4599/api/admin/login', csp: 'connect-src http://localhost:4100 http://127.0.0.1:4599', pageOrigin: 'http://localhost:5173' });
const EVENTS_URL = 'http://localhost:4100/events';
const XSS = '<img src=x onerror=alert(1)><script>alert(2)</script>';
const AT = '2026-11-19T10:00:00.000Z';

const json = (status, body) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
const row = (action, payload, o = {}) => ({ seq: 10, at: AT, action, roundId: 'r_1', payload: JSON.stringify(payload), drawMode: 'manual-server', drawnCount: 0, soldCount: 1, ...o });
const wire = (r) => {
  const m = mapAuditRow(r);
  assert.equal(m.ok, true, JSON.stringify(m));
  return formatSseEvent(m.event);
};
const sale = (seq) => wire(row('sale.created', {}, { seq, soldCount: 2 }));
const draw = (seq, n) => wire(row('draw.number', { ball: n, seq: n, source: 'server' }, { seq, drawnCount: n }));

const pause = (ms) => new Promise((r) => setTimeout(r, ms));
async function waitFor(cond, what = 'condition', ms = 3000) {
  const end = Date.now() + ms;
  while (!cond()) {
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await pause(5);
  }
}
const deferred = () => {
  let resolve = () => {};
  const promise = new Promise((a) => {
    resolve = a;
  });
  return { promise, resolve };
};

// ---- a fake backend: REST routes plus GET /events ----------------------------------------------------------------------------

/**
 * routes: 'METHOD path' -> (call) => Response | Promise<Response>. GET /events takes the next of `streamPlans`, or else an open
 * event stream that the test writes to (`streams`).
 */
function backend(over = {}) {
  const calls = [];
  const streamPlans = [];
  const streams = [];
  const enc = new TextEncoder();
  let logins = 0;
  const routes = {
    'POST /api/admin/login': () => json(200, { token: logins++ === 0 ? TOKEN_A : TOKEN_B, user: { id: 'u1' } }),
    'GET /session': () => json(200, SESSION_INFO),
    'GET /dashboard': () => json(200, OVERVIEW()),
    [`GET /rounds/${RID}/draws`]: () => json(200, DRAWS()),
    'POST /logout': () => new Response(null, { status: 204 }),
    ...over,
  };
  const openStream = (signal) => {
    /** @type {ReadableStreamDefaultController<Uint8Array>} */ let ctrl;
    const body = new ReadableStream({
      start(c) {
        ctrl = c;
      },
    });
    const s = {
      aborted: false,
      push: (text) => {
        try {
          ctrl.enqueue(enc.encode(text));
        } catch {
          /* closed */
        }
      },
      end: () => {
        try {
          ctrl.close();
        } catch {
          /* closed */
        }
      },
    };
    signal?.addEventListener(
      'abort',
      () => {
        s.aborted = true;
        try {
          ctrl.error(new Error('aborted'));
        } catch {
          /* closed */
        }
      },
      { once: true },
    );
    streams.push(s);
    s.push('retry: 10\n\n');
    return new Response(body, { status: 200, headers: { 'content-type': 'text/event-stream' } });
  };
  const fetchImpl = async (url, init) => {
    const u = new URL(url);
    const key = `${init.method} ${u.pathname}`;
    const headers = { ...(init.headers ?? {}) };
    const call = { key, url: String(url), auth: headers.Authorization ?? null, lastEventId: headers['Last-Event-ID'], accept: headers.Accept, credentials: init.credentials, body: init.body };
    calls.push(call);
    if (key === 'GET /events') {
      const plan = streamPlans.shift();
      if (plan) return plan(call, init.signal);
      return openStream(init.signal);
    }
    const h = routes[key];
    if (!h) return json(404, { error: 'no route', code: 'not_found' });
    return h(call);
  };
  const count = (key) => calls.filter((c) => c.key === key).length;
  return { calls, routes, streamPlans, streams, fetchImpl, count };
}

function boot(o = {}) {
  const { doc, app } = fakeDocument();
  const be = o.be ?? backend(o.routes);
  const win = fakeWindow();
  const timers = { set: 0, cleared: [], fns: [] };
  const made = [];
  const live = o.noLive
    ? undefined
    : {
        streamOptions: { watchdogMs: 5000, baseBackoffMs: 5, maxBackoffMs: 20, tokenPollMs: 20, random: () => 0 },
        createStream: (opts) => {
          made.push(opts);
          const s = createTvStream(opts);
          STREAMS.add(s);
          return s;
        },
      };
  const handle = startDashboard({
    doc,
    win,
    config: LOCAL,
    fetchImpl: be.fetchImpl,
    setTimer: (fn) => {
      timers.fns.push(fn); // the TV window watch: a test runs one tick by calling it
      return (timers.set += 1);
    },
    clearTimer: (id) => timers.cleared.push(id),
    ...(live ? { live } : {}),
  });
  HANDLES.add(handle);
  const connections = [];
  handle.store.subscribe((s) => {
    if (connections[connections.length - 1] !== s.connection) connections.push(s.connection);
  });
  const text = (role) => byRole(app, role)?.textContent ?? null;
  return { doc, app, be, win, timers, made, handle, connections, text, tvReads: () => readOperatorToken({ opener: win }) };
}
async function signIn(b) {
  byRole(b.app, 'login-email').value = 'operator@physical-local.invalid';
  byRole(b.app, 'login-password').value = 'pw-123';
  byRole(b.app, 'login-form').dispatch('submit');
  await settle();
}
/** Signed in with the stream live. */
async function liveBoot(o = {}) {
  const b = boot(o);
  await signIn(b);
  await waitFor(() => b.be.streams.length === 1 && b.handle.store.get().connection === 'live', 'live');
  await settle();
  return b;
}

// =====================================================================================================================

describe('when the stream starts', () => {
  test('not before sign-in; only after GET /session succeeded; one stream per session', async () => {
    const b = boot();
    await pause(40);
    assert.equal(b.be.count('GET /events'), 0, 'signed out: no stream');
    await signIn(b);
    await waitFor(() => b.be.count('GET /events') === 1, 'the stream');
    const keys = b.be.calls.map((c) => c.key);
    assert.ok(keys.indexOf('GET /events') > keys.indexOf('GET /session'));
    await pause(40);
    assert.equal(b.be.count('GET /events'), 1);
    assert.equal(b.handle.live.start(), false, 'the same session: no second stream');
  });

  test('no stream when GET /session refuses the account (403) or fails', async () => {
    for (const answer of [NOT_OPERATOR, EMPTY_403, () => json(500, { error: 'boom' })]) {
      const b = boot({ routes: { 'GET /session': answer } });
      await signIn(b);
      await pause(40);
      assert.equal(b.be.count('GET /events'), 0);
      assert.ok(byRole(b.app, 'login-form'));
    }
  });

  test('S3d-0: an account off the allowlist (403 not_operator, as the backend sends it, or a 403 without a code) is signed out with the allowlist message', async () => {
    const access = readFileSync(new URL('http/access.ts', BACKEND), 'utf8');
    assert.equal(access.split("forbidden('not_operator',").length - 1, 2, 'the backend still refuses non-allowlisted accounts with not_operator');
    for (const answer of [NOT_OPERATOR, EMPTY_403]) {
      const b = boot({ routes: { 'GET /session': answer } });
      await signIn(b);
      await waitFor(() => /not on the operator allowlist/.test(b.text('messages')), 'the allowlist message');
      assert.doesNotMatch(b.text('messages'), /Could not load the operator session/);
      assert.equal(b.be.count('POST /logout'), 1);
      assert.ok(byRole(b.app, 'login-form'));
      await pause(40);
      assert.equal(b.be.count('GET /events'), 0);
      assert.equal(b.tvReads(), null);
    }
  });

  test('without env.live (the S3b page as tested in views.test.js) nothing streams', async () => {
    const b = boot({ noLive: true });
    await signIn(b);
    await pause(40);
    assert.deepEqual(b.be.calls.map((c) => c.key), ['POST /api/admin/login', 'GET /session', 'GET /dashboard', `GET /rounds/${RID}/draws`]);
    assert.equal(b.handle.live, null);
  });

  test('the stream request: the configured address, the token only in Authorization, no resume point; no token in the page or its state', async () => {
    const b = await liveBoot();
    const c = b.be.calls.find((x) => x.key === 'GET /events');
    assert.equal(c.url, EVENTS_URL);
    assert.equal(c.auth, `Bearer ${TOKEN_A}`);
    assert.equal(c.accept, 'text/event-stream');
    assert.equal(c.credentials, 'omit');
    assert.equal(c.lastEventId, undefined);
    assert.equal(c.body, undefined);
    for (const x of b.be.calls) assert.equal(x.url.includes(TOKEN_A), false, x.key);
    assert.equal(JSON.stringify(b.handle.store.get()).includes(TOKEN_A), false);
    assert.equal(texts(b.app).join(' ').includes(TOKEN_A), false);
    assert.equal(JSON.stringify(b.made.map((o) => ({ ...o }))).includes(TOKEN_A), false, 'the stream gets a getter, not the token');
    assert.equal('cookie' in b.doc, false);
    assert.equal(Object.keys(b.win).some((k) => /storage|cookie/i.test(k)), false);
  });
});

describe('header and messages', () => {
  test('the header shows this dashboard stream in shellView wording; the TV status stays the window state', async () => {
    const b = boot();
    await signIn(b);
    await waitFor(() => b.handle.store.get().connection === 'live', 'live');
    assert.deepEqual(b.connections.filter((c) => c !== 'no_session'), ['connecting', 'live']);
    assert.equal(b.text('connection'), 'Live updates: connected');
    assert.equal(b.text('tv-status'), 'TV window: not opened', 'a live stream says nothing about the TV screen');
  });

  test('503 with Retry-After and network errors: the frozen backoff only (reconnecting), no session check', async () => {
    const be = backend();
    be.streamPlans.push(
      () => {
        throw new TypeError('Failed to fetch');
      },
      () => json(503, { error: 'Too many live streams: try again', code: 'stream_limit' }),
    );
    const b = boot({ be });
    await signIn(b);
    await waitFor(() => b.handle.store.get().connection === 'live', 'live');
    assert.deepEqual(b.connections.filter((c) => c !== 'no_session'), ['connecting', 'reconnecting', 'connecting', 'reconnecting', 'connecting', 'live']);
    assert.equal(be.count('GET /events'), 3);
    assert.equal(be.count('GET /session'), 1, 'no session check for 503 or a network error');
    assert.equal(b.text('messages'), '');
  });
});

describe('events reload REST data', () => {
  test('a valid event reloads the overview through REST; the page shows the REST answer, never the event', async () => {
    const b = await liveBoot();
    const before = b.be.count('GET /dashboard');
    b.be.routes['GET /dashboard'] = () => json(200, OVERVIEW(9));
    b.be.routes[`GET /rounds/${RID}/draws`] = () => json(200, DRAWS(9));
    b.be.streams[0].push(draw(20, 44)); // 44 is in no REST answer
    await waitFor(() => b.text('current-ball') === '9', 'the REST answer');
    assert.equal(b.be.count('GET /dashboard'), before + 1);
    assert.equal(texts(b.app).some((t) => /\b44\b/.test(t)), false, 'the ball in the event is not shown');
  });

  test('invalid, unknown and XSS events change nothing and reload nothing', async () => {
    const b = await liveBoot();
    const before = b.be.count('GET /dashboard');
    const s = b.be.streams[0];
    s.push(`id: 30\nevent: sales.changed\ndata: ${JSON.stringify({ type: 'sales.changed', at: AT, data: { roundId: XSS, soldCount: 1 } })}\n\n`);
    s.push(`id: 31\nevent: round.won\ndata: ${JSON.stringify({ type: 'round.won', at: AT, data: { label: XSS } })}\n\n`);
    s.push('id: 32\nevent: draw.number\ndata: {not json\n\n');
    await waitFor(() => b.handle.live.stats().invalid === 1 && b.handle.live.stats().unknown === 1, 'the checks');
    await pause(30);
    assert.equal(b.be.count('GET /dashboard'), before);
    assert.equal(texts(b.app).join(' ').includes('<img'), false);
    assert.equal(b.text('messages'), '');
    assert.equal(b.text('connection'), 'Live updates: connected');
  });

  test('200 events while a reload runs: at most one more overview load; replayed duplicates cost nothing', async () => {
    const b = await liveBoot();
    const before = b.be.count('GET /dashboard');
    let gate = deferred();
    b.be.routes['GET /dashboard'] = () => gate.promise.then(() => json(200, OVERVIEW()));
    let chunk = '';
    for (let i = 0; i < 200; i++) chunk += draw(100 + i, (i % 75) + 1);
    b.be.streams[0].push(chunk);
    await waitFor(() => b.handle.live.stats().accepted === 200, '200 events');
    await settle();
    assert.equal(b.be.count('GET /dashboard'), before + 1, 'one load running');
    const first = gate;
    gate = deferred();
    first.resolve();
    await waitFor(() => b.be.count('GET /dashboard') === before + 2, 'the one queued load');
    gate.resolve();
    await settle();
    await pause(30);
    assert.equal(b.be.count('GET /dashboard'), before + 2, 'two loads for 200 events');
    b.be.streams[0].push(chunk);
    await waitFor(() => b.handle.live.stats().duplicates === 200, 'duplicates');
    await pause(30);
    assert.equal(b.be.count('GET /dashboard'), before + 2);
  });

  test('reconnect: tvStream.js resumes with Last-Event-ID, then everything reloads once from REST', async () => {
    const b = await liveBoot();
    b.be.streams[0].push(sale(12));
    await waitFor(() => b.handle.live.lastEventId === '12', 'id 12');
    await settle();
    const before = b.be.count('GET /dashboard');
    b.be.streams[0].end();
    await waitFor(() => b.be.streams.length === 2 && b.handle.store.get().connection === 'live', 'reconnected');
    const resumed = b.be.calls.filter((c) => c.key === 'GET /events')[1];
    assert.equal(resumed.lastEventId, '12');
    assert.equal(resumed.auth, `Bearer ${TOKEN_A}`);
    await waitFor(() => b.be.count('GET /dashboard') === before + 1, 'the recovery reload');
    assert.equal(b.handle.live.stats().recoveries, 1);
    assert.ok(b.connections.includes('reconnecting'));
    assert.equal(b.be.count('GET /session'), 1);
  });
});

describe('the stream stops with the session', () => {
  test('logout during a live stream: the request is aborted, then no stream, the header says not signed in', async () => {
    const b = await liveBoot();
    byRole(b.app, 'logout').dispatch('click');
    await settle();
    assert.equal(b.be.streams[0].aborted, true);
    assert.equal(b.made[0].readToken(), null, 'the stopped instance can read no token');
    await pause(60);
    assert.equal(b.be.count('GET /events'), 1);
    assert.equal(b.text('connection'), 'Live updates: not signed in');
    assert.ok(byRole(b.app, 'login-form'));
  });

  test('expiry on a REST reload (401): the stream stops, the page resets with the reason', async () => {
    const b = await liveBoot();
    b.be.routes['GET /dashboard'] = () => json(401, { error: 'Session expired' });
    b.be.streams[0].push(sale(15));
    await waitFor(() => byRole(b.app, 'login-form') !== null, 'signed out');
    assert.equal(b.be.streams[0].aborted, true);
    assert.equal(b.text('toast-text'), 'Signed out: Session expired'); // redesign UI-3: the toast also names its section
    assert.equal(b.text('toast-section'), 'Session');
    await pause(60);
    assert.equal(b.be.count('GET /events'), 1);
    assert.equal(b.tvReads(), null);
  });

  test('logout while an event reload is pending: the late answer is never shown, the queued reload never runs', async () => {
    const b = await liveBoot();
    const gate = deferred();
    b.be.routes['GET /dashboard'] = () => gate.promise.then(() => json(200, OVERVIEW(9)));
    const before = b.be.count('GET /dashboard');
    b.be.streams[0].push(sale(16));
    b.be.streams[0].push(sale(17));
    await waitFor(() => b.be.count('GET /dashboard') === before + 1 && b.handle.live.stats().accepted === 2, 'one reload running, one queued');
    await settle();
    byRole(b.app, 'logout').dispatch('click');
    await settle();
    const after = b.be.count('GET /dashboard');
    gate.resolve();
    await pause(60);
    assert.equal(b.be.count('GET /dashboard'), after, 'no queued reload after logout');
    assert.equal(b.handle.store.get().overview, null);
    assert.ok(byRole(b.app, 'login-form'));
  });

  test('another account signs in while the stream runs: the old one is aborted and stale; the new one has only the new token and no resume point', async () => {
    const b = await liveBoot();
    b.be.streams[0].push(sale(40));
    await waitFor(() => b.handle.live.lastEventId === '40', 'id 40');
    const old = b.made[0];
    const r = await b.handle.session.login('second@physical-local.invalid', 'pw-456');
    assert.equal(r.ok, true);
    await waitFor(() => b.be.count('GET /events') === 2 && b.handle.store.get().connection === 'live', 'the new stream');
    assert.equal(b.be.streams[0].aborted, true);
    const second = b.be.calls.filter((c) => c.key === 'GET /events')[1];
    assert.equal(second.auth, `Bearer ${TOKEN_B}`);
    assert.equal(second.lastEventId, undefined, 'no resume point carried to another account');
    assert.equal(old.readToken(), null, 'never the new token');
    const dash = b.be.count('GET /dashboard');
    old.onStatus('reconnecting');
    old.onMessage({ id: 99, type: 'sales.changed', data: { roundId: 'r_1', soldCount: 1 } });
    await pause(30);
    assert.equal(b.handle.store.get().connection, 'live', 'a stale status does not reach the header');
    assert.equal(b.be.count('GET /dashboard'), dash, 'a stale event reloads nothing');
    await pause(40);
    assert.equal(b.be.count('GET /events'), 2, 'never two streams');
  });

  test('a full pagehide / persisted pageshow cycle: one new stream, old callbacks blocked, events reload, no duplicate listeners, the TV watch carries on', async () => {
    const b = await liveBoot();
    const listeners = () => ({
      pagehide: b.win.listeners.pagehide?.length ?? 0,
      pageshow: b.win.listeners.pageshow?.length ?? 0,
      focus: b.win.listeners.focus?.length ?? 0,
      visibilitychange: b.doc.listeners.visibilitychange?.length ?? 0,
    });
    const ONE_EACH = { pagehide: 1, pageshow: 1, focus: 1, visibilitychange: 1 };
    assert.deepEqual(listeners(), ONE_EACH);
    byRole(b.app, 'open-tv').dispatch('click');
    assert.equal(b.timers.set, 1, 'the TV window watch');
    assert.equal(b.text('tv-status'), 'TV window: open');
    b.be.streams[0].push(sale(50));
    await waitFor(() => b.handle.live.lastEventId === '50', 'id 50');

    // leave the page
    b.win.fire('pagehide', { persisted: true });
    assert.equal(b.be.streams[0].aborted, true);
    assert.equal(b.text('connection'), 'Live updates: not connected. Use Refresh.');
    assert.deepEqual(b.timers.cleared, [], 'the TV window watch is left running');
    await pause(60);
    assert.equal(b.be.count('GET /events'), 1);
    b.win.fire('pageshow', { persisted: false });
    await pause(30);
    assert.equal(b.be.count('GET /events'), 1, 'a normal page show starts nothing');

    // restored from the back/forward cache: exactly one new stream, a new instance with no resume point
    b.win.fire('pageshow', { persisted: true });
    await waitFor(() => b.be.count('GET /events') === 2 && b.handle.store.get().connection === 'live', 'restored');
    const again = b.be.calls.filter((c) => c.key === 'GET /events')[1];
    assert.equal(again.lastEventId, undefined, 'a new instance: the server starts with a snapshot');
    assert.equal(again.auth, `Bearer ${TOKEN_A}`);
    b.win.fire('pageshow', { persisted: true });
    await pause(60);
    assert.equal(b.be.count('GET /events'), 2, 'a second restore without a pagehide adds no stream');
    assert.equal(b.made.length, 2);
    assert.equal(b.be.streams[0].aborted, true);
    assert.equal(b.be.streams[1].aborted, false);

    // the first instance cannot reach the page
    const dash = b.be.count('GET /dashboard');
    b.made[0].onStatus('reconnecting');
    b.made[0].onMessage({ id: 51, type: 'sales.changed', data: { roundId: 'r_1', soldCount: 1 } });
    await pause(30);
    assert.equal(b.handle.store.get().connection, 'live');
    assert.equal(b.be.count('GET /dashboard'), dash);

    // events on the new stream reload the overview
    b.be.streams[1].push(sale(60));
    await waitFor(() => b.be.count('GET /dashboard') === dash + 1, 'a reload from the new stream');

    // the TV window watch carries on: closing the TV window is seen on the next tick
    assert.equal(b.text('tv-status'), 'TV window: open');
    b.win.opens[0].w.closed = true;
    b.timers.fns[0]();
    assert.equal(b.text('tv-status'), 'TV window: closed');

    // listeners are added once, at start: not again by the cycle, nor by signing out and in
    assert.deepEqual(listeners(), ONE_EACH);
    byRole(b.app, 'logout').dispatch('click');
    await settle();
    await signIn(b);
    await waitFor(() => b.be.count('GET /events') === 3 && b.handle.store.get().connection === 'live', 'the next session');
    assert.deepEqual(listeners(), ONE_EACH);
  });

  test('pagehide when signed out, or a restored page that is signed out, starts nothing', async () => {
    const b = boot();
    b.win.fire('pagehide', { persisted: true });
    b.win.fire('pageshow', { persisted: true });
    await pause(40);
    assert.equal(b.be.count('GET /events'), 0);
  });
});

describe('401 and 403 on the stream', () => {
  test('401 with a session that is still valid: two replacement instances, then a message and no more stream requests', async () => {
    const be = backend();
    for (let i = 0; i < 3; i++) be.streamPlans.push(() => new Response('', { status: 401 }));
    const b = boot({ be });
    await signIn(b);
    await waitFor(() => b.text('messages').includes(NOTICE_STREAM_UNAVAILABLE), 'the message');
    assert.equal(be.count('GET /events'), 3);
    for (const c of be.calls.filter((x) => x.key === 'GET /events')) {
      assert.equal(c.auth, `Bearer ${TOKEN_A}`);
      assert.equal(c.lastEventId, undefined);
    }
    assert.equal(be.count('GET /session'), 4, 'sign-in, then one check per refusal');
    await pause(120);
    assert.equal(be.count('GET /events'), 3, 'no retry loop');
    assert.equal(b.text('connection'), 'Live updates: not connected. Use Refresh.');
    assert.equal(b.handle.store.get().sessionStatus, 'signed_in', 'the dashboard keeps working');
    assert.equal(b.handle.live.running, false);
  });

  test('401 on the stream and on GET /session: signed out with the server reason, the stream stopped', async () => {
    const be = backend();
    be.streamPlans.push(() => new Response('', { status: 401 }));
    let n = 0;
    be.routes['GET /session'] = () => (n++ === 0 ? json(200, SESSION_INFO) : json(401, { error: 'Session expired' }));
    const b = boot({ be });
    await signIn(b);
    await waitFor(() => byRole(b.app, 'login-form') !== null, 'signed out');
    assert.equal(b.text('toast-text'), 'Signed out: Session expired'); // redesign UI-3
    await pause(80);
    assert.equal(be.count('GET /events'), 1);
    assert.equal(b.handle.live.running, false);
    assert.equal(b.tvReads(), null);
  });

  test('403 on the stream with a valid session: a message, no retry, and the dashboard keeps working', async () => {
    const be = backend();
    be.streamPlans.push(() => new Response('', { status: 403 }));
    const b = boot({ be });
    await signIn(b);
    await waitFor(() => b.text('messages').includes(NOTICE_STREAM_FORBIDDEN), 'the message');
    await pause(120);
    assert.equal(be.count('GET /events'), 1);
    assert.equal(be.count('GET /session'), 2);
    assert.equal(b.text('connection'), 'Live updates: not connected. Use Refresh.');
    const before = be.count('GET /dashboard');
    byRole(b.app, 'overview-refresh').dispatch('click');
    await waitFor(() => be.count('GET /dashboard') === before + 1, 'Refresh still works');
  });

  test('403 on the stream and a 403 without a code on GET /session: signed out (POST /logout) with the allowlist message', async () => {
    const be = backend();
    be.streamPlans.push(() => new Response('', { status: 403 }));
    let n = 0;
    be.routes['GET /session'] = () => (n++ === 0 ? json(200, SESSION_INFO) : EMPTY_403());
    const b = boot({ be });
    await signIn(b);
    await waitFor(() => /not on the operator allowlist/.test(b.text('messages')), 'the allowlist message');
    assert.equal(be.count('POST /logout'), 1);
    assert.equal(be.calls.find((c) => c.key === 'POST /logout').auth, `Bearer ${TOKEN_A}`);
    assert.ok(byRole(b.app, 'login-form'));
    await pause(80);
    assert.equal(be.count('GET /events'), 1);
    assert.equal(b.tvReads(), null);
  });

  test('S3d-0: 401 or 403 on the stream, then 403 not_operator on GET /session: signed out (POST /logout) with the allowlist message', async () => {
    for (const status of [401, 403]) {
      const be = backend();
      be.streamPlans.push(() => new Response('', { status }));
      let n = 0;
      be.routes['GET /session'] = () => (n++ === 0 ? json(200, SESSION_INFO) : NOT_OPERATOR());
      const b = boot({ be });
      await signIn(b);
      await waitFor(() => /not on the operator allowlist/.test(b.text('messages')), `the allowlist message (stream ${status})`);
      assert.equal(be.count('POST /logout'), 1);
      assert.equal(be.calls.find((c) => c.key === 'POST /logout').auth, `Bearer ${TOKEN_A}`);
      assert.ok(byRole(b.app, 'login-form'));
      await pause(80);
      assert.equal(be.count('GET /events'), 1, 'no replacement stream');
      assert.equal(b.handle.live.running, false);
      assert.equal(b.tvReads(), null);
    }
  });

  test('S3d-0: another 403 code on the session check is not read as "off the allowlist": the stream stops with its message, the operator stays signed in', async () => {
    const be = backend();
    be.streamPlans.push(() => new Response('', { status: 403 }));
    let n = 0;
    be.routes['GET /session'] = () => (n++ === 0 ? json(200, SESSION_INFO) : forbidden('main_admin_required', 'Only a main admin may do this'));
    const b = boot({ be });
    await signIn(b);
    await waitFor(() => b.text('messages').includes(NOTICE_STREAM_FORBIDDEN), 'the stream message');
    await pause(80);
    assert.equal(be.count('POST /logout'), 0);
    assert.doesNotMatch(b.text('messages'), /not on the operator allowlist/);
    assert.equal(b.handle.store.get().sessionStatus, 'signed_in');
    assert.equal(be.count('GET /events'), 1);
  });
});
