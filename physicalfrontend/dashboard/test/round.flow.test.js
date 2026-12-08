// Stage S3d-1: round control end to end: startDashboard on the fake DOM, the fake backend (test/fakeBackend.js, which decides
// with the backend's own rules and errors) and, where events matter, the live stream through the real frozen tvStream.js.
// Create, start, draw, pause, resume; one request per click; stale and lost answers are never retried and drawing waits for a
// draw list loaded after them; late answers after a sign-out are dropped; events reload the draw list on the Round tab only.
// P5-D: a keyed ball is entered twice (the full double-entry flows are in keyed.flow.test.js). P5-E: every boot has a fake worker
// factory, and manual rounds never start a heartbeat worker (the automatic flows are in auto.flow.test.js).
import { afterEach, describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { createTvStream } from '../../tv/tvStream.js';
import { startDashboard } from '../dashboard.js';
import { validateConfig } from '../config.js';
import { ROUND_BUSY } from '../roundActions.js';
import { byRole, fakeDocument, fakeWindow, settle } from './fakeDom.js';
import { TOKEN_A, fakeBackend } from './fakeBackend.js';
import { fakeWorkers } from './fakeWorker.js';

const BACKEND = new URL('../../../physicalbackend/src/', import.meta.url);
const { forbidden } = await import(new URL('http/errors.ts', BACKEND).href);
const { RoundPermissionError } = await import(new URL('services/roundService.ts', BACKEND).href);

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

function boot(o = {}) {
  const { doc, app } = fakeDocument();
  const be = o.be ?? fakeBackend();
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
  const messages = () => text('messages') ?? '';
  return { doc, app, be, win, handle, workers, role, text, click, messages, s: () => handle.store.get() };
}
async function signIn(b) {
  byRole(b.app, 'login-email').value = 'operator@physical-local.invalid';
  byRole(b.app, 'login-password').value = 'pw-123';
  byRole(b.app, 'login-form').dispatch('submit');
  await settle();
  await waitFor(() => b.s().overview !== null, 'the overview');
}
/** The backend acting for another operator, with its own request. */
const elsewhere = async (be, method, path, body) => be.fetchImpl(`http://localhost:4100${path}`, { method, headers: { Authorization: 'Bearer other' }, ...(body ? { body: JSON.stringify(body) } : {}) });
const dashboardCalls = (be, key) => be.calls.filter((c) => c.key === key && c.auth !== 'Bearer other');

/** Signed in on the Round tab with a round of this mode in drawing state and one sale. */
async function drawingRound(o = {}) {
  const b = boot(o);
  await signIn(b);
  b.click('tab-round');
  await elsewhere(b.be, 'POST', '/rounds', { drawMode: o.mode ?? 'manual-server' });
  b.be.sell(1);
  await elsewhere(b.be, 'POST', '/rounds/r_1/start');
  b.click('round-reload');
  await waitFor(() => b.s().draws?.roundId === 'r_1' && b.s().draws.confirmed && b.s().overview.overview.liveRound?.round.state === 'drawing', 'the drawing round');
  return b;
}

describe('a round from creation to drawing', () => {
  test('tabs, create, start (asked first; refused without a sale), draw, pause, resume: the exact requests, the token only in the header', async () => {
    const b = boot();
    await signIn(b);
    assert.deepEqual([b.text('tab-overview'), b.role('tab-overview')?.getAttribute('aria-current')], ['Overview', 'page']);
    assert.ok(b.role('overview'), 'the overview first');
    b.click('tab-round');
    assert.deepEqual([b.text('tab-round'), b.role('tab-round')?.getAttribute('aria-current')], ['Round', 'page']);
    assert.equal(b.role('overview') === null, true);
    await waitFor(() => b.role('create-manual-server') !== null, 'create');

    b.click('create-manual-server');
    await waitFor(() => b.s().overview.overview.liveRound !== null, 'the new round');
    assert.deepEqual(dashboardCalls(b.be, 'POST /rounds').map((c) => c.body), [{ drawMode: 'manual-server' }]);
    assert.match(b.messages(), /Round 1 created \(Manual \(server draws\)\)/);
    await waitFor(() => b.s().draws?.roundId === 'r_1', 'the new round\'s draw list');

    // no sale yet: Start is disabled and says why; a click neither asks nor sends
    assert.equal(b.role('round-start').disabled, true);
    assert.equal(b.text('round-hint'), 'Start needs at least 1 sold cartela.');
    b.click('round-start');
    assert.equal(b.role('round-start-question') === null, true);
    assert.equal(b.be.count('POST /rounds/:id/start'), 0);

    b.be.sell(1);
    b.click('round-reload');
    await waitFor(() => b.s().overview.overview.liveRound.saleCount === 1 && b.role('round-start')?.disabled === false, 'start enabled');
    b.click('round-start');
    assert.equal(b.be.count('POST /rounds/:id/start'), 0, 'Start asks first');
    assert.equal(b.role('round-start') === null, true, 'the question replaces the button');
    b.click('round-start-confirm');
    await waitFor(() => b.s().overview.overview.liveRound.round.state === 'drawing' && b.s().draws?.confirmed && b.role('draw-next')?.disabled === false, 'drawing');
    assert.match(b.messages(), /Round 1 started\./);

    const first = b.be.order[0];
    b.click('draw-next');
    await waitFor(() => b.s().draws?.drawCount === 1 && b.s().draws.confirmed, 'one ball');
    assert.match(b.messages(), new RegExp(`Ball [BINGO] ${first} drawn \\(1 of 75\\)\\.`));
    assert.equal(b.role('draw-list').childNodes.length, 1);
    await waitFor(() => b.role('draw-next').disabled === false, 'drawing again');
    b.click('draw-next');
    await waitFor(() => b.s().draws?.drawCount === 2 && b.s().draws.confirmed, 'two balls');
    assert.deepEqual(dashboardCalls(b.be, 'POST /rounds/:id/draws').map((c) => c.body), [{ expectedDrawCount: 0 }, { expectedDrawCount: 1 }]);

    b.click('round-pause');
    await waitFor(() => b.s().overview.overview.liveRound.round.state === 'paused', 'paused');
    assert.equal(b.role('draw-next').disabled, true);
    assert.equal(b.text('draw-hint'), 'Paused: resume the round to draw.');
    b.click('round-resume');
    await waitFor(() => b.s().overview.overview.liveRound.round.state === 'drawing' && b.role('draw-next').disabled === false, 'resumed');
    b.click('draw-next');
    await waitFor(() => b.s().draws?.drawCount === 3 && b.s().draws.confirmed, 'three balls');
    assert.deepEqual(dashboardCalls(b.be, 'POST /rounds/:id/draws').map((c) => c.body.expectedDrawCount), [0, 1, 2]);

    for (const c of b.be.calls.slice(1)) {
      assert.equal(c.auth, `Bearer ${TOKEN_A}`, c.key);
      assert.equal(c.url.includes(TOKEN_A), false);
    }
    for (const c of dashboardCalls(b.be, 'POST /rounds/:id/start').concat(dashboardCalls(b.be, 'POST /rounds/:id/pause'), dashboardCalls(b.be, 'POST /rounds/:id/resume'))) assert.equal(c.body, null, 'commands have no body');
    assert.equal(JSON.stringify(b.s()).includes(TOKEN_A), false);
  });

  test('a keyed round: the ball is entered twice and both go with the count; a drawn ball clears the form; already drawn needs a new pair; a bad number sends nothing', async () => {
    const b = await drawingRound({ mode: 'manual-keyed' });
    const input = b.role('keyed-ball');
    const main = b.role('main');
    const panel = b.role('round-panel');
    let detached = 0;
    const original = main.removeChild.bind(main);
    main.removeChild = (n) => { if (n === panel) detached += 1; return original(n); };
    input.value = '1';
    input.focus();
    b.click('round-reload');
    await waitFor(() => b.s().busy.draws === undefined && b.s().busy.overview === undefined, 'reloaded');
    assert.equal(detached, 0, 'the panel stays in place while the page updates (the input keeps its focus)');
    assert.equal(b.doc.activeElement === input && input.value === '1', true);
    const pair = (first, second) => {
      b.role('keyed-ball').value = first;
      b.role('keyed-first-form').dispatch('submit');
      b.role('keyed-confirm').value = second;
      b.role('draw-keyed-form').dispatch('submit');
    };
    pair('7', '7');
    await waitFor(() => b.s().draws?.drawCount === 1 && b.s().draws.confirmed, 'ball 7');
    assert.equal(b.role('keyed-ball').value, '');
    assert.deepEqual(b.text('draw-list'), '1. B 7 (keyed)');
    await waitFor(() => b.role('keyed-next').disabled === false, 'enabled');
    pair('7', '7');
    await waitFor(() => /Draw: ball 7 has already been drawn in this round/.test(b.messages()), 'already drawn');
    assert.equal(b.role('keyed-confirm'), null, 'a new pair is needed');
    assert.equal(b.role('keyed-ball').value, '');
    await waitFor(() => b.role('keyed-next').disabled === false, 'enabled again');
    b.role('keyed-ball').value = '80';
    b.role('keyed-first-form').dispatch('submit');
    await settle();
    assert.match(b.text('keyed-note'), /The ball number must be from 1 to 75\./);
    assert.deepEqual(dashboardCalls(b.be, 'POST /rounds/:id/draws/keyed').map((c) => c.body), [{ expectedDrawCount: 0, ball: 7, ballConfirm: 7 }, { expectedDrawCount: 1, ball: 7, ballConfirm: 7 }]);
  });
});

describe('one request per click, never a retry', () => {
  test('two clicks on Draw, and Pause while a draw runs: one request', async () => {
    const b = await drawingRound();
    const gate = b.be.hold('POST /rounds/:id/draws');
    b.click('draw-next');
    b.click('draw-next');
    b.click('round-pause');
    await settle();
    assert.equal(b.s().busy[ROUND_BUSY], true);
    assert.equal(b.role('round-pause').disabled, true);
    assert.equal(dashboardCalls(b.be, 'POST /rounds/:id/draws').length, 1);
    assert.equal(b.be.count('POST /rounds/:id/pause'), 0);
    gate.release();
    await waitFor(() => b.s().busy[ROUND_BUSY] === undefined && b.s().draws.confirmed, 'done');
    assert.equal(dashboardCalls(b.be, 'POST /rounds/:id/draws').length, 1);
  });

  test('stale: another operator drew first; nothing drawn, no retry; drawing waits for the reloaded list; then the fresh count', async () => {
    const b = await drawingRound();
    await elsewhere(b.be, 'POST', '/rounds/r_1/draws', { expectedDrawCount: 0 }); // the board here still says 0
    const gate = b.be.hold('GET /rounds/:id/draws');
    b.click('draw-next');
    await waitFor(() => /Another draw was recorded first, so nothing was drawn/.test(b.messages()), 'stale');
    assert.equal(b.role('draw-next').disabled, true, 'drawing waits for the reload');
    assert.equal(b.text('draw-hint'), 'Waiting for the drawn balls to reload before the next draw. If this does not clear, use Reload the board.');
    await pause(50);
    assert.equal(dashboardCalls(b.be, 'POST /rounds/:id/draws').length, 1, 'no retry');
    gate.release();
    await waitFor(() => b.s().draws.confirmed && b.s().draws.drawCount === 1 && b.role('draw-next').disabled === false, 'reloaded');
    b.click('draw-next');
    await waitFor(() => b.be.drawsOf('r_1').length === 2, 'drawn');
    assert.deepEqual(dashboardCalls(b.be, 'POST /rounds/:id/draws').map((c) => c.body.expectedDrawCount), [0, 1]);
  });

  test('a lost answer: the ball was drawn; no retry; the reloaded list shows it; the backend refuses the old count; a manual draw takes the next ball', async () => {
    const b = await drawingRound();
    b.be.loseAnswer('POST /rounds/:id/draws');
    const gate = b.be.hold('GET /rounds/:id/draws');
    b.click('draw-next');
    await waitFor(() => /The draw may or may not have been recorded: The server cannot be reached\./.test(b.messages()), 'uncertain');
    assert.equal(b.be.drawsOf('r_1').length, 1, 'the backend did draw');
    assert.equal(b.role('draw-next').disabled, true);
    await pause(50);
    assert.equal(dashboardCalls(b.be, 'POST /rounds/:id/draws').length, 1, 'no retry');
    const again = await elsewhere(b.be, 'POST', '/rounds/r_1/draws', { expectedDrawCount: 0 });
    assert.equal(again.status, 409);
    assert.equal((await again.json()).code, 'stale', 'the old count is refused');
    gate.release();
    await waitFor(() => b.s().draws.confirmed && b.s().draws.drawCount === 1 && b.role('draw-next').disabled === false, 'reloaded');
    assert.equal(b.role('draw-list').childNodes.length, 1);
    b.click('draw-next');
    await waitFor(() => b.be.drawsOf('r_1').length === 2, 'the next ball');
    assert.deepEqual(dashboardCalls(b.be, 'POST /rounds/:id/draws').map((c) => c.body.expectedDrawCount), [0, 1]);
    assert.deepEqual(b.be.drawsOf('r_1').map((d) => d.ball), b.be.order.slice(0, 2));
  });

  test('nothing draws by itself: a drawing round left alone sends no draw', async () => {
    const b = await drawingRound();
    await pause(250);
    assert.equal(dashboardCalls(b.be, 'POST /rounds/:id/draws').length, 0);
    assert.equal(dashboardCalls(b.be, 'POST /rounds/:id/draws/keyed').length, 0);
  });
});

describe('refusals from an out-of-date board: one request, no retry, then the board shows the backend state', () => {
  test('stale sales: the board shows a sale the backend no longer counts; Start is refused with no_sales; Start then says why', async () => {
    const b = boot();
    await signIn(b);
    b.click('tab-round');
    await waitFor(() => b.role('create-manual-server') !== null, 'create');
    b.click('create-manual-server');
    await waitFor(() => b.s().draws?.roundId === 'r_1' && b.s().busy[ROUND_BUSY] === undefined, 'the new round');
    b.be.sell(1);
    b.click('round-reload');
    await waitFor(() => b.s().overview.overview.liveRound.saleCount === 1 && b.role('round-start')?.disabled === false, 'start enabled');
    b.be.state.soldCount = 0; // the backend no longer counts the sale; with no stream, the board still shows 1
    const loads = b.be.count('GET /dashboard');
    b.click('round-start');
    b.click('round-start-confirm');
    await waitFor(() => /Sell at least one cartela before starting the round\./.test(b.messages()), 'no_sales');
    await waitFor(() => b.s().busy[ROUND_BUSY] === undefined && b.s().overview.overview.liveRound.saleCount === 0, 'the board reloaded');
    await pause(50);
    assert.equal(b.be.count('POST /rounds/:id/start'), 1, 'one request, no retry');
    assert.equal(b.be.count('GET /dashboard') > loads, true, 'the overview was reloaded');
    assert.equal(b.be.state.rounds.get('r_1').state, 'selling', 'the backend did not start it');
    assert.equal(b.text('rc-state'), 'Selling cartelas');
    assert.equal(b.text('rc-sold'), '0');
    assert.equal(b.role('round-start').disabled, true);
    assert.equal(b.text('round-hint'), 'Start needs at least 1 sold cartela.');
    assert.doesNotMatch(b.messages(), /Round 1 started/);
    b.click('round-start');
    await pause(20);
    assert.equal(b.role('round-start-question') === null, true);
    assert.equal(b.be.count('POST /rounds/:id/start'), 1);
  });

  test('paused elsewhere: the board still shows drawing; Draw is refused with round_not_drawing; the board reloads to paused', async () => {
    const b = await drawingRound();
    await elsewhere(b.be, 'POST', '/rounds/r_1/pause'); // with no stream, the board still says drawing
    assert.equal(b.be.state.rounds.get('r_1').state, 'paused');
    assert.equal(b.text('rc-state'), 'Drawing');
    assert.equal(b.role('draw-next').disabled, false);
    b.click('draw-next');
    await waitFor(() => /Draw: round r_1 is paused: balls are drawn only while it is drawing/.test(b.messages()), 'round_not_drawing');
    await waitFor(() => b.s().busy[ROUND_BUSY] === undefined && b.s().overview.overview.liveRound.round.state === 'paused' && b.s().draws.confirmed, 'the board reloaded');
    await pause(50);
    assert.deepEqual(dashboardCalls(b.be, 'POST /rounds/:id/draws').map((c) => c.body), [{ expectedDrawCount: 0 }], 'one request, no retry');
    assert.equal(b.be.drawsOf('r_1').length, 0, 'nothing drawn');
    assert.equal(b.text('rc-state'), 'Paused');
    assert.equal(b.text('rc-drawn'), '0 of 75');
    assert.equal(b.role('draw-next').disabled, true);
    assert.equal(b.text('draw-hint'), 'Paused: resume the round to draw.');
    assert.equal(b.role('round-resume').disabled, false);
    assert.equal(b.role('round-pause').disabled, true);
    b.click('draw-next');
    await pause(20);
    assert.equal(dashboardCalls(b.be, 'POST /rounds/:id/draws').length, 1);
  });
});

describe('sessions', () => {
  test('signed out while a draw runs: the late answer shows nothing; the next session starts on the overview with no lock held', async () => {
    const b = await drawingRound();
    const gate = b.be.hold('POST /rounds/:id/draws');
    b.click('draw-next');
    await settle();
    b.click('logout');
    await waitFor(() => b.role('login-form') !== null, 'signed out');
    await signIn(b);
    assert.deepEqual([b.text('tab-overview'), b.role('tab-overview')?.getAttribute('aria-current')], ['Overview', 'page'], 'every session starts on the overview');
    assert.equal(b.s().busy[ROUND_BUSY], undefined);
    gate.release();
    await pause(30);
    assert.doesNotMatch(b.messages(), /drawn|may or may not/);
    assert.equal(b.s().busy[ROUND_BUSY], undefined);
    b.click('tab-round');
    await waitFor(() => b.s().draws?.confirmed === true && b.role('draw-next')?.disabled === false, 'drawing in the new session');
  });

  test('403 not_operator on a draw: signed out with the allowlist message (S3d-0)', async () => {
    const b = await drawingRound();
    b.be.over['POST /rounds/:id/draws'] = () => forbidden('not_operator', 'This account is not a physical bingo operator');
    b.click('draw-next');
    await waitFor(() => /not on the operator allowlist/.test(b.messages()), 'the allowlist message');
    assert.ok(b.role('login-form'));
    assert.equal(b.be.count('POST /logout'), 1);
  });

  test('403 permission_denied on an action: still signed in, the refusal shown, one request; the same action with not_operator signs out', async () => {
    const b = await drawingRound();
    b.be.over['POST /rounds/:id/pause'] = () => { throw new RoundPermissionError('not_authorized', 'drawing'); }; // the backend's own error, through errorResponse
    const loads = b.be.count('GET /dashboard');
    b.click('round-pause');
    await waitFor(() => /Pause: not allowed while the round is drawing \(not_authorized\)/.test(b.messages()), 'permission_denied');
    await waitFor(() => b.s().busy[ROUND_BUSY] === undefined && b.be.count('GET /dashboard') > loads && b.s().busy.overview === undefined, 'the board reloaded');
    await pause(50);
    assert.equal(b.be.count('POST /rounds/:id/pause'), 1, 'one request, no retry');
    assert.equal(b.s().sessionStatus, 'signed_in');
    assert.equal(b.be.count('POST /logout'), 0);
    assert.equal(b.role('login-form') === null, true);
    assert.doesNotMatch(b.messages(), /allowlist/);
    assert.equal(b.text('rc-state'), 'Drawing');
    assert.equal(b.role('round-pause').disabled, false, 'the dashboard keeps working');
    assert.equal(b.role('draw-next').disabled, false);

    b.be.over['POST /rounds/:id/pause'] = () => forbidden('not_operator', 'This account is not a physical bingo operator');
    b.click('round-pause');
    await waitFor(() => /not on the operator allowlist/.test(b.messages()), 'the allowlist message');
    assert.equal(b.be.count('POST /rounds/:id/pause'), 2);
    assert.equal(b.be.count('POST /logout'), 1);
    assert.ok(b.role('login-form'));
  });
});

describe('live events', () => {
  test('a draw elsewhere: on the Round tab the draw list reloads from REST; on the Overview tab it does not', async () => {
    const b = await drawingRound({ live: true });
    await waitFor(() => b.s().connection === 'live', 'live');
    await elsewhere(b.be, 'POST', '/rounds/r_1/draws', { expectedDrawCount: 0 });
    await waitFor(() => b.s().draws.drawCount === 1 && b.s().draws.confirmed, 'reloaded by the event');
    b.click('tab-overview');
    await settle();
    const before = b.s().draws;
    await elsewhere(b.be, 'POST', '/rounds/r_1/draws', { expectedDrawCount: 1 });
    await waitFor(() => b.s().overview.overview.liveRound.drawCount === 2, 'the overview reloaded');
    await pause(40);
    assert.equal(b.s().draws, before, 'the draw list is not loaded off the Round tab');
    b.click('tab-round');
    await waitFor(() => b.s().draws.drawCount === 2, 'opening the tab loads it');
  });

  test('a round event loads the overview once: liveRound is not wired next to it', async () => {
    const b = await drawingRound({ live: true });
    await waitFor(() => b.s().connection === 'live', 'live');
    await pause(60);
    const before = b.be.count('GET /dashboard');
    await elsewhere(b.be, 'POST', '/rounds/r_1/pause');
    await waitFor(() => b.s().overview.overview.liveRound.round.state === 'paused', 'paused');
    await pause(80);
    assert.equal(b.be.count('GET /dashboard'), before + 1);
  });

  test('a round created elsewhere while the Round tab is open: the panel follows it and loads its draw list', async () => {
    const b = boot({ live: true });
    await signIn(b);
    await waitFor(() => b.s().connection === 'live', 'live');
    b.click('tab-round');
    await waitFor(() => b.role('round-none') !== null, 'no round');
    await elsewhere(b.be, 'POST', '/rounds', { drawMode: 'manual-keyed' });
    await waitFor(() => b.s().draws?.roundId === 'r_1' && b.text('rc-mode') === 'Manual (ball machine, keyed)', 'the new round');
    assert.equal(b.role('keyed-next').disabled, true, 'selling: no draw yet');
    assert.equal(b.text('draw-hint'), 'Drawing begins after the round is started.');
    assert.equal(dashboardCalls(b.be, 'POST /rounds').length, 0);
  });

  test('P5-E: manual rounds are unchanged: no heartbeat worker, no heartbeat and no round status read, whatever happens', async () => {
    for (const mode of ['manual-server', 'manual-keyed']) {
      const b = await drawingRound({ mode });
      b.click('round-pause');
      await waitFor(() => b.s().overview.overview.liveRound.round.state === 'paused', 'paused');
      b.click('round-resume');
      await waitFor(() => b.s().overview.overview.liveRound.round.state === 'drawing', 'resumed');
      assert.equal(b.workers.made.length, 0, `${mode}: no worker`);
      assert.equal(b.be.count('POST /rounds/:id/auto/heartbeat'), 0);
      assert.equal(b.be.count('GET /rounds/:id'), 0);
      assert.equal(b.role('auto-panel'), null);
      assert.ok(b.role(mode === 'manual-keyed' ? 'keyed-first-form' : 'draw-next'), 'the draw control is there');
    }
  });
});
