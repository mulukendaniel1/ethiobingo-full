// P5-E: automatic drawing end to end: startDashboard on the fake DOM, the fake backend (test/fakeBackend.js: the backend's own
// rules, errors, grace and rate limit, on a driven clock) and fake heartbeat workers (test/fakeWorker.js); where events matter,
// the live stream through the real frozen tvStream.js. The worker's beats are delivered by the test, at the times it chooses, as
// a worker would deliver them; real background-tab timing is manual test M1.
import { afterEach, describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { createTvStream } from '../../tv/tvStream.js';
import { startDashboard } from '../dashboard.js';
import { validateConfig } from '../config.js';
import { byRole, fakeDocument, fakeWindow, settle } from './fakeDom.js';
import { TOKEN_A, TOKEN_B, fakeBackend } from './fakeBackend.js';
import { fakeWorkers } from './fakeWorker.js';

const HANDLES = new Set();
const STREAMS = new Set();
afterEach(() => {
  for (const h of HANDLES) h.live?.stop();
  for (const s of STREAMS) s.stop();
  HANDLES.clear();
  STREAMS.clear();
});

const LOCAL = validateConfig({ apiBase: 'http://localhost:4100', adminLogin: 'http://127.0.0.1:4599/api/admin/login', csp: 'connect-src http://localhost:4100 http://127.0.0.1:4599', pageOrigin: 'http://localhost:5173' });
const pause = (ms) => new Promise((r) => setTimeout(r, ms));
async function waitFor(cond, what = 'condition', ms = 3000) {
  const end = Date.now() + ms;
  while (!cond()) {
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await pause(5);
  }
}
const LOST = 'Connection lost: the round pauses 30 s after the last heartbeat';

function boot(o = {}) {
  const { doc, app } = fakeDocument();
  const be = o.be ?? fakeBackend({ autoIntervalMs: o.intervalMs ?? 4000 });
  const win = fakeWindow();
  const workers = fakeWorkers();
  const live = o.live
    ? { streamOptions: { watchdogMs: 5000, baseBackoffMs: 5, maxBackoffMs: 20, tokenPollMs: 20, random: () => 0 }, createStream: (opts) => { const s = createTvStream(opts); STREAMS.add(s); return s; } }
    : undefined;
  const handle = startDashboard({ doc, win, config: LOCAL, fetchImpl: be.fetchImpl, setTimer: () => 1, clearTimer: () => undefined, createWorker: workers.createWorker, ...(live ? { live } : {}) });
  HANDLES.add(handle);
  const role = (r) => byRole(app, r);
  const text = (r) => role(r)?.textContent ?? null;
  const click = (r) => {
    const e = role(r);
    assert.ok(e, `${r} is shown`);
    e.dispatch('click');
  };
  const live_ = () => handle.store.get().overview?.overview.liveRound ?? null;
  return { doc, app, be, win, workers, handle, role, text, click, s: () => handle.store.get(), live: live_, messages: () => text('messages') ?? '' };
}
async function signIn(b) {
  byRole(b.app, 'login-email').value = 'operator@physical-local.invalid';
  byRole(b.app, 'login-password').value = 'pw-123';
  byRole(b.app, 'login-form').dispatch('submit');
  await settle();
  await waitFor(() => b.s().overview !== null, 'the overview');
}
const elsewhere = async (be, method, path, body) => be.fetchImpl(`http://localhost:4100${path}`, { method, headers: { Authorization: 'Bearer other' }, ...(body ? { body: JSON.stringify(body) } : {}) });
const mine = (be, key) => be.calls.filter((c) => c.key === key && c.auth !== 'Bearer other');
const heartbeats = (be) => mine(be, 'POST /rounds/:id/auto/heartbeat');

/** One beat of the running worker, and its answer. */
async function beat(b) {
  const before = heartbeats(b.be).length;
  b.workers.beat();
  await settle();
  return heartbeats(b.be).length - before;
}

/** Signed in on the Round tab; an auto round created and started from this dashboard (the start counts as its heartbeat). */
async function autoRound(o = {}) {
  const b = boot(o);
  await signIn(b);
  b.click('tab-round');
  await waitFor(() => b.role('create-auto') !== null, 'create');
  b.click('create-auto');
  await waitFor(() => b.live() !== null, 'the new round');
  b.be.sell(1);
  b.click('round-reload');
  await waitFor(() => b.live()?.saleCount === 1 && b.role('round-start')?.disabled === false, 'start enabled');
  b.click('round-start');
  b.click('round-start-confirm');
  await waitFor(() => b.live()?.round.state === 'drawing' && b.workers.running().length === 1, 'drawing, one worker');
  await waitFor(() => b.text('auto-interval') !== 'Reading the interval…', 'the interval');
  return b;
}

describe('automatic drawing on the operator dashboard', () => {
  test('AF1: an automatic round is created from the Round tab; selling, it has no worker and says when drawing starts', async () => {
    const b = boot();
    await signIn(b);
    b.click('tab-round');
    await waitFor(() => b.role('create-auto') !== null, 'create');
    assert.equal(b.text('create-auto'), 'Create round: Automatic: the server draws while an operator dashboard is connected');
    b.click('create-auto');
    await waitFor(() => b.live() !== null, 'the new round');
    assert.deepEqual(mine(b.be, 'POST /rounds').map((c) => c.body), [{ drawMode: 'auto' }]);
    assert.match(b.messages(), /Round 1 created \(Automatic: the server draws while an operator dashboard is connected\)/);
    assert.equal(b.text('auto-status'), 'The server starts drawing when the round is started.');
    assert.equal(b.text('auto-interval'), 'The interval is fixed when the round starts.');
    assert.equal(b.workers.made.length, 0);
    assert.equal(heartbeats(b.be).length, 0);
  });

  test('AF2: started: one worker, the interval every N s, Connecting until the first heartbeat answer, then Connected', async () => {
    const b = await autoRound();
    assert.equal(b.workers.made.length, 1);
    assert.equal(mine(b.be, 'GET /rounds/:id').length, 1, 'the round read once for its interval');
    assert.equal(b.text('rc-mode'), 'Automatic: the server draws every 4 s while an operator dashboard is connected');
    assert.equal(b.text('auto-interval'), 'The server draws a ball every 4 s.');
    assert.equal(b.text('auto-connection'), 'Connecting…');
    assert.equal(await beat(b), 1);
    await waitFor(() => b.text('auto-connection') === 'Connected', 'Connected');
    assert.equal(b.text('auto-status'), 'The server is drawing the balls.');
    const hb = heartbeats(b.be)[0];
    assert.equal(hb.auth, `Bearer ${TOKEN_A}`);
    assert.equal(hb.path, '/rounds/r_1/auto/heartbeat');
    assert.equal(hb.body, null, 'no body');
  });

  test('AF3: no Draw next and no keyed entry; the dashboard sends no draw, and the server refuses one anyway', async () => {
    const b = await autoRound();
    assert.equal(b.role('draw-next'), null);
    assert.equal(b.role('keyed-first-form'), null);
    assert.equal(b.role('draw-keyed-form'), null);
    assert.ok(b.role('auto-panel'));
    const r = await elsewhere(b.be, 'POST', '/rounds/r_1/draws', { expectedDrawCount: 0 });
    assert.equal(r.status, 409);
    assert.equal((await r.json()).code, 'wrong_draw_mode');
    assert.equal(mine(b.be, 'POST /rounds/:id/draws').length + mine(b.be, 'POST /rounds/:id/draws/keyed').length, 0);
  });

  test('AF4: a tick of the server draws a ball, and the board shows it through the live stream', async () => {
    const b = await autoRound({ live: true });
    await waitFor(() => b.s().connection === 'live', 'live');
    b.be.advance(4000);
    const first = b.be.order[0];
    await waitFor(() => b.s().draws?.drawCount === 1 && b.role('draw-list')?.childNodes.length === 1, 'the first ball');
    assert.match(b.role('draw-list').childNodes[0].textContent, new RegExp(`^1\\. [BINGO] ${first}$`));
    await waitFor(() => b.live()?.drawCount === 1, 'the overview');
    assert.match(b.text('rc-last'), new RegExp(` ${first}$`));
  });

  test('AF5: a page hidden for ten minutes: the worker keeps beating, the round never pauses', async () => {
    const b = await autoRound({ intervalMs: 20_000 });
    for (const f of b.doc.listeners.visibilitychange ?? []) f({ type: 'visibilitychange' }); // hidden: the worker is not slowed
    for (let i = 0; i < 120; i += 1) {
      b.be.advance(5000);
      assert.equal(await beat(b), 1, `beat ${i + 1}`);
    }
    assert.equal(b.be.now(), 600_000);
    assert.equal(b.be.autoOf('r_1').state, 'running');
    assert.equal(b.be.state.rounds.get('r_1').state, 'drawing');
    assert.equal(b.be.drawsOf('r_1').length, 30, 'one ball every 20 s for ten minutes');
    assert.equal(b.workers.made.length, 1);
    assert.equal(b.text('auto-connection'), 'Connected');
  });

  test('AF6: a 25 s drop: Connection lost while beats fail, then Connected again; the balls drawn meanwhile are replayed', async () => {
    const b = await autoRound({ live: true });
    await waitFor(() => b.s().connection === 'live', 'live');
    b.be.advance(5000);
    assert.equal(await beat(b), 1);
    await waitFor(() => b.text('auto-connection') === 'Connected', 'Connected');
    b.be.network(false);
    for (let i = 0; i < 4; i += 1) {
      b.be.advance(5000);
      b.workers.beat();
      await settle();
    }
    await waitFor(() => b.text('auto-connection') === LOST, 'Connection lost');
    assert.equal(b.workers.running().length, 1, 'the beats go on');
    b.be.advance(5000); // 25 s after the last accepted heartbeat: under the grace
    b.be.network(true);
    assert.equal(await beat(b), 1);
    await waitFor(() => b.text('auto-connection') === 'Connected', 'Connected again');
    assert.equal(b.be.state.rounds.get('r_1').state, 'drawing', 'no pause');
    const drawn = b.be.drawsOf('r_1').length;
    assert.equal(drawn, 7, 'a ball every 4 s for 30 s');
    await waitFor(() => b.s().connection === 'live' && b.s().draws?.drawCount === drawn && b.s().draws.confirmed, 'the missed balls on the board');
  });

  test('AF7: no heartbeat for 30 s: the server pauses the round; the next heartbeat is refused, the worker stops and the cause is shown', async () => {
    const b = await autoRound();
    b.be.network(false);
    for (let i = 0; i < 6; i += 1) {
      b.be.advance(5000);
      b.workers.beat();
      await settle();
    }
    assert.equal(b.be.state.rounds.get('r_1').state, 'paused');
    assert.equal(b.be.autoOf('r_1').cause, 'auto_heartbeat_lost');
    const reads = mine(b.be, 'GET /rounds/:id').length;
    b.be.network(true);
    b.workers.beat();
    await waitFor(() => b.workers.running().length === 0, 'the worker stopped');
    await waitFor(() => b.live()?.round.state === 'paused', 'the board reloaded');
    await waitFor(() => b.text('auto-status') === 'Paused automatically: no operator dashboard was connected for 30 seconds.', 'the cause');
    assert.equal(mine(b.be, 'GET /rounds/:id').length, reads + 1, 'the round read once');
    assert.equal(b.text('rc-state'), 'Paused');
    assert.equal(b.role('round-resume').disabled, false);
    const sent = heartbeats(b.be).length;
    b.workers.made[0].beat(); // a late beat of the terminated worker
    await settle();
    assert.equal(heartbeats(b.be).length, sent, 'nothing after the refusal');
  });

  test('AF8: B-1 on the page: 29.999 s after the last heartbeat the round draws; at exactly 30 s it is paused', async () => {
    const b = await autoRound({ intervalMs: 60_000 });
    b.be.advance(29_999);
    assert.equal(b.be.state.rounds.get('r_1').state, 'drawing');
    assert.equal(await beat(b), 1);
    await waitFor(() => b.text('auto-connection') === 'Connected', 'accepted at 29.999 s');
    b.be.advance(29_999);
    assert.equal(b.be.state.rounds.get('r_1').state, 'drawing');
    b.be.advance(1);
    assert.equal(b.be.state.rounds.get('r_1').state, 'paused', 'expired at exactly 30 000 ms');
    b.click('round-reload');
    await waitFor(() => b.text('auto-status') === 'Paused automatically: no operator dashboard was connected for 30 seconds.', 'the cause after a reload');
    await waitFor(() => b.workers.running().length === 0, 'paused: no worker');
  });

  test('AF9: a manual resume starts a new worker and the server draws again', async () => {
    const b = await autoRound();
    b.be.advance(30_000);
    b.click('round-reload');
    await waitFor(() => b.live()?.round.state === 'paused' && b.workers.running().length === 0, 'paused');
    b.click('round-resume');
    await waitFor(() => b.live()?.round.state === 'drawing' && b.workers.running().length === 1, 'resumed with a worker');
    assert.equal(b.workers.made.length, 2);
    assert.equal(await beat(b), 1);
    await waitFor(() => b.text('auto-connection') === 'Connected', 'Connected');
    const before = b.be.drawsOf('r_1').length;
    b.be.advance(4000);
    assert.equal(b.be.drawsOf('r_1').length, before + 1);
  });

  test('AF10: sign-out stops the worker before POST /logout; signed in again within 20 s, the round never pauses', async () => {
    const b = await autoRound();
    b.be.advance(5000);
    assert.equal(await beat(b), 1);
    let runningAtLogout = null;
    b.be.over['POST /logout'] = () => {
      runningAtLogout = b.workers.running().length;
      return new Response(null, { status: 204 });
    };
    b.click('logout');
    await waitFor(() => b.s().sessionStatus === 'signed_out', 'signed out');
    assert.equal(runningAtLogout, 0, 'terminated before the sign-out request');
    b.be.advance(15_000); // 20 s after the last heartbeat
    await signIn(b);
    await waitFor(() => b.workers.running().length === 1, 'a new worker for the new session');
    b.be.advance(5000); // 25 s after the last heartbeat
    assert.equal(await beat(b), 1);
    assert.equal(heartbeats(b.be).at(-1).auth, `Bearer ${TOKEN_B}`);
    assert.equal(b.be.state.rounds.get('r_1').state, 'drawing');
    for (let i = 0; i < 12; i += 1) {
      b.be.advance(5000);
      assert.equal(await beat(b), 1);
    }
    assert.equal(b.be.state.rounds.get('r_1').state, 'drawing', 'one minute later: still drawing');
  });

  test('AF11: a server restart pauses the round; the dashboard shows "Paused: the server restarted."', async () => {
    const b = await autoRound();
    assert.equal(await beat(b), 1);
    b.be.restart();
    b.workers.beat();
    await waitFor(() => b.workers.running().length === 0, 'the worker stopped');
    await waitFor(() => b.text('auto-status') === 'Paused: the server restarted.', 'the cause');
    b.win.fire('pagehide');
    assert.equal(b.workers.running().length, 0);
  });

  test('AF12: the TV is unaffected: an automatic ball reaches the event stream as the same draw.number a manual ball sends', async () => {
    const b = await autoRound();
    const ctrl = new AbortController();
    const res = await b.be.fetchImpl('http://localhost:4100/events', { method: 'GET', headers: { Authorization: 'Bearer tv' }, signal: ctrl.signal });
    const reader = res.body.getReader();
    b.be.advance(4000);
    let wire = '';
    while (!wire.includes('draw.number')) wire += new TextDecoder().decode((await reader.read()).value);
    ctrl.abort();
    assert.match(wire, /event: draw\.number/);
    assert.match(wire, new RegExp(`"number":${b.be.order[0]},`));
    assert.doesNotMatch(wire, /heartbeat|auto_|Bearer/i, 'nothing of the heartbeat on the stream');
    b.win.fire('pagehide');
    assert.equal(b.workers.running().length, 0, 'pagehide: no worker');
  });

  test('AF13: a manual server-drawn round is unchanged: Draw next, no worker, no heartbeat', async () => {
    const b = boot();
    await signIn(b);
    b.click('tab-round');
    await waitFor(() => b.role('create-manual-server') !== null, 'create');
    b.click('create-manual-server');
    await waitFor(() => b.live() !== null, 'the round');
    b.be.sell(1);
    await elsewhere(b.be, 'POST', '/rounds/r_1/start');
    b.click('round-reload');
    await waitFor(() => b.role('draw-next')?.disabled === false, 'Draw next');
    b.click('draw-next');
    await waitFor(() => b.s().draws?.drawCount === 1 && b.s().draws.confirmed, 'one ball by hand');
    assert.equal(b.role('auto-panel'), null);
    assert.equal(b.workers.made.length, 0);
    assert.equal(heartbeats(b.be).length, 0);
  });

  test('AF14: a keyed round is unchanged: the two-step entry, no auto panel, no worker (KF11 and KF12 run in keyed.flow.test.js)', async () => {
    const b = boot();
    await signIn(b);
    b.click('tab-round');
    await elsewhere(b.be, 'POST', '/rounds', { drawMode: 'manual-keyed' });
    b.be.sell(1);
    await elsewhere(b.be, 'POST', '/rounds/r_1/start');
    b.click('round-reload');
    await waitFor(() => b.role('keyed-next')?.disabled === false, 'keyed entry');
    b.role('keyed-ball').value = '12';
    b.role('keyed-first-form').dispatch('submit');
    b.role('keyed-confirm').value = '12';
    b.role('draw-keyed-form').dispatch('submit');
    await waitFor(() => b.s().draws?.drawCount === 1 && b.s().draws.confirmed, 'the keyed ball');
    assert.deepEqual(mine(b.be, 'POST /rounds/:id/draws/keyed').map((c) => c.body), [{ expectedDrawCount: 0, ball: 12, ballConfirm: 12 }]);
    assert.equal(b.role('auto-panel'), null);
    assert.equal(b.workers.made.length, 0);
    assert.equal(heartbeats(b.be).length, 0);
  });
});
