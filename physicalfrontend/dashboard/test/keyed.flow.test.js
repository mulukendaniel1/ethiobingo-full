// P5-D: the keyed double entry end to end, KF1-KF10 of P5D-TEST-PLAN.md (KF11-KF12: the P5-D fix, tab exit and pagehide): startDashboard on the fake DOM against the fake backend
// (test/fakeBackend.js, which compares the pair as the backend does and records a rejection without an event). The ball is typed
// twice; only an accepted pair is drawn and sent on the event streams; the held first entry never outlives its round, its draw
// count or the page.
import { afterEach, describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { createTvStream } from '../../tv/tvStream.js';
import { startDashboard } from '../dashboard.js';
import { validateConfig } from '../config.js';
import { byRole, fakeDocument, fakeWindow, settle } from './fakeDom.js';
import { MAIN_ADMIN_ACTIONS, fakeBackend, sessionInfo } from './fakeBackend.js';

const HANDLES = new Set();
const STREAMS = new Set();
afterEach(() => {
  for (const h of HANDLES) h.live?.stop();
  for (const s of STREAMS) s.stop();
  HANDLES.clear();
  STREAMS.clear();
});

const LOCAL = validateConfig({ apiBase: 'http://localhost:4100', adminLogin: 'http://127.0.0.1:4599/api/admin/login', csp: 'connect-src http://localhost:4100 http://127.0.0.1:4599', pageOrigin: 'http://localhost:5173' });
const KEYED = 'POST /rounds/:id/draws/keyed';
const DROPPED = 'Another ball was recorded or the round changed, so the first entry was cleared. Enter the ball again.';
const MISMATCH = 'The two entries were different, so nothing was recorded. Read the ball again and enter it twice.';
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
  const be = o.be ?? fakeBackend(o.backend);
  const win = fakeWindow();
  const live = o.live
    ? { streamOptions: { watchdogMs: 5000, baseBackoffMs: 5, maxBackoffMs: 20, tokenPollMs: 20, random: () => 0 }, createStream: (opts) => { const s = createTvStream(opts); STREAMS.add(s); return s; } }
    : undefined;
  const handle = startDashboard({ doc, win, config: LOCAL, fetchImpl: be.fetchImpl, setTimer: () => 1, clearTimer: () => undefined, ...(live ? { live } : {}) });
  HANDLES.add(handle);
  const role = (r) => byRole(app, r);
  const text = (r) => role(r)?.textContent ?? null;
  const click = (r) => {
    const e = role(r);
    assert.ok(e, `${r} is shown`);
    e.dispatch('click');
  };
  const messages = () => text('messages') ?? '';
  const holdFirst = (v) => {
    role('keyed-ball').value = v;
    role('keyed-first-form').dispatch('submit');
  };
  const second = (v) => {
    role('keyed-confirm').value = v;
    role('draw-keyed-form').dispatch('submit');
  };
  const pair = (a, c) => {
    holdFirst(a);
    assert.ok(role('keyed-confirm'), `'${a}' was held`);
    second(c);
  };
  /** No entry is shown or held: step 1 with an empty field. */
  const empty = () => role('keyed-confirm') === null && (role('keyed-ball') === null || role('keyed-ball').value === '');
  return { doc, app, be, win, handle, role, text, click, messages, holdFirst, second, pair, empty, s: () => handle.store.get() };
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
/** Every event the backend writes to its streams, as the TV and the dashboards receive them. */
const tap = (be) => {
  const wires = [];
  be.streams.push({ aborted: false, push: (t) => wires.push(t) });
  return { draws: () => wires.filter((w) => /^event: draw\.number$/m.test(w)), all: () => wires };
};
const ready = (b, n) => waitFor(() => b.s().draws?.drawCount === n && b.s().draws.confirmed && b.role('keyed-next')?.disabled === false, `ready at ${n}`);

/** Signed in on the Round tab with a keyed round in drawing state and one sale. */
async function keyedRound(o = {}) {
  const b = boot(o);
  await signIn(b);
  b.click('tab-round');
  await elsewhere(b.be, 'POST', '/rounds', { drawMode: 'manual-keyed' });
  b.be.sell(1);
  await elsewhere(b.be, 'POST', '/rounds/r_1/start');
  b.click('round-reload');
  await waitFor(() => b.s().draws?.roundId === 'r_1' && b.s().draws.confirmed && b.s().overview.overview.liveRound?.round.state === 'drawing', 'the drawing round');
  await ready(b, 0);
  return b;
}

describe('P5-D keyed double entry: outcomes', () => {
  test('KF1: a matching pair is drawn and listed; one draw.number on the streams; both fields empty', async () => {
    const b = await keyedRound();
    const ev = tap(b.be);
    b.pair('7', '7');
    assert.equal(b.empty(), true, 'cleared at once');
    await waitFor(() => b.s().draws?.drawCount === 1, 'ball 7');
    assert.equal(b.text('draw-list'), '1. B 7 (keyed)');
    assert.match(b.messages(), /Ball B 7 drawn \(1 of 75\)\./);
    assert.equal(ev.draws().length, 1);
    assert.match(ev.draws()[0], /"number":7,"order":1/);
    assert.deepEqual(dashboardCalls(b.be, KEYED).map((c) => c.body), [{ expectedDrawCount: 0, ball: 7, ballConfirm: 7 }]);
    assert.deepEqual(b.be.state.rejections, []);
    assert.equal(b.empty(), true);
  });

  test('KF2: a mismatched pair: nothing listed or sent on the streams; the fixed message; a fresh pair is needed and then succeeds', async () => {
    const b = await keyedRound();
    const ev = tap(b.be);
    b.pair('7', '1');
    await waitFor(() => b.messages().includes(MISMATCH), 'the mismatch message');
    assert.deepEqual(b.be.state.rejections, [{ roundId: 'r_1', expectedDrawCount: 0 }], 'one rejection, recorded by the backend');
    assert.deepEqual(b.be.drawsOf('r_1'), []);
    assert.equal(ev.all().length, 0, 'no event at all');
    assert.doesNotMatch(b.messages(), /\b7\b|\b1\b(?! of)/, 'the message names neither entry');
    await ready(b, 0);
    assert.equal(b.empty(), true, 'a fresh pair is needed');
    assert.equal(b.text('draw-list'), '');
    b.pair('7', '7');
    await waitFor(() => b.s().draws?.drawCount === 1, 'ball 7');
    assert.deepEqual(dashboardCalls(b.be, KEYED).map((c) => c.body), [{ expectedDrawCount: 0, ball: 7, ballConfirm: 1 }, { expectedDrawCount: 0, ball: 7, ballConfirm: 7 }]);
    assert.equal(ev.draws().length, 1);
  });

  test('KF3: invalid entries in either step give a hint and send nothing', async () => {
    const b = await keyedRound();
    for (const bad of ['0', '76', 'ab', '']) {
      b.holdFirst(bad);
      assert.equal(b.role('keyed-confirm'), null, `'${bad}' not held`);
      assert.match(b.text('keyed-note'), /1 to 75/);
    }
    b.holdFirst('7');
    for (const bad of ['0', '76', 'ab', '']) {
      b.second(bad);
      assert.ok(b.role('keyed-confirm'), 'the first entry stays held');
      assert.equal(b.role('keyed-confirm').value, '');
      assert.match(b.text('keyed-note'), /1 to 75/);
    }
    await settle();
    assert.equal(dashboardCalls(b.be, KEYED).length, 0);
  });

  test('KF4: a ball already drawn: already_drawn is shown; the list is unchanged; no rejection', async () => {
    const b = await keyedRound();
    b.pair('7', '7');
    await ready(b, 1);
    b.pair('7', '7');
    await waitFor(() => /Draw: ball 7 has already been drawn in this round/.test(b.messages()), 'already drawn');
    await ready(b, 1);
    assert.equal(b.text('draw-list'), '1. B 7 (keyed)');
    assert.deepEqual(b.be.state.rejections, []);
    assert.equal(b.empty(), true);
  });

  test('KF5: a lost answer: "may or may not", then a reload; no second request; both fields empty', async () => {
    const b = await keyedRound();
    b.be.loseAnswer(KEYED);
    b.pair('9', '9');
    await waitFor(() => /The draw may or may not have been recorded/.test(b.messages()), 'uncertain');
    await ready(b, 1);
    assert.equal(b.text('draw-list'), '1. B 9 (keyed)', 'the reload shows what the backend recorded');
    await pause(50);
    assert.equal(dashboardCalls(b.be, KEYED).length, 1, 'never retried');
    assert.equal(b.empty(), true);
  });
});

describe('P5-D keyed double entry: the held first entry', () => {
  test('KF6: a page refresh between the entries: the new page shows empty fields, nothing was sent, nothing in storage', async () => {
    const a = await keyedRound();
    a.holdFirst('7');
    assert.ok(a.role('keyed-confirm'));
    a.handle.live?.stop();
    const b = boot({ be: a.be }); // the same backend, a new page instance
    await signIn(b);
    b.click('tab-round');
    await ready(b, 0);
    assert.equal(b.empty(), true);
    assert.equal(b.role('keyed-ball').value, '');
    assert.equal(dashboardCalls(a.be, KEYED).length, 0);
    for (const w of [a.win, b.win]) for (const k of ['localStorage', 'sessionStorage', 'indexedDB']) assert.equal(k in w, false, k);
    for (const d of [a.doc, b.doc]) assert.equal('cookie' in d, false);
    assert.equal(a.be.calls.some((c) => /[?&#]/.test(c.url) || JSON.stringify(c.body ?? {}).includes('ballConfirm') && c.key !== KEYED), false, 'nothing in a URL or another body');
  });

  test('KF7: the round comes back paused (as after a backend restart): the form is disabled, the held entry dropped; after the resume a new pair is needed', async () => {
    const b = await keyedRound();
    b.holdFirst('7');
    await elsewhere(b.be, 'POST', '/rounds/r_1/pause'); // what recovery leaves: the round paused
    b.click('round-reload');
    await waitFor(() => b.s().overview.overview.liveRound?.round.state === 'paused' && b.s().draws?.confirmed, 'paused');
    assert.equal(b.role('keyed-confirm'), null, 'dropped');
    assert.equal(b.role('keyed-next').disabled, true, 'disabled while paused');
    assert.equal(b.text('keyed-note'), DROPPED);
    await elsewhere(b.be, 'POST', '/rounds/r_1/resume');
    b.click('round-reload');
    await ready(b, 0);
    assert.equal(b.empty(), true, 'not back after the resume');
    b.pair('7', '7');
    await waitFor(() => b.s().draws?.drawCount === 1, 'a new pair');
    assert.deepEqual(dashboardCalls(b.be, KEYED).map((c) => c.body), [{ expectedDrawCount: 0, ball: 7, ballConfirm: 7 }]);
  });

  test('KF8: two dashboards: A holds a first entry, B records a ball; A drops its held entry with the note', async () => {
    const a = await keyedRound({ live: true });
    await waitFor(() => a.s().connection === 'live', 'A live');
    const b = boot({ be: a.be });
    await signIn(b);
    b.click('tab-round');
    await ready(b, 0);
    a.holdFirst('7');
    b.pair('12', '12');
    await waitFor(() => a.s().draws?.drawCount === 1 && a.s().draws.confirmed, 'A sees the new ball');
    assert.equal(a.role('keyed-confirm'), null, 'dropped');
    assert.equal(a.text('keyed-note'), DROPPED);
    assert.equal(a.role('keyed-ball').value, '');
    assert.equal(dashboardCalls(a.be, KEYED).length, 1, 'only B sent');
  });

  test('KF9: the round is cancelled while an entry is held: the form disappears and the held entry is dropped', async () => {
    const b = await keyedRound();
    b.holdFirst('7');
    const r = b.be.state.rounds.get('r_1');
    b.be.state.rounds.set('r_1', { ...r, state: 'cancelled', cancelReason: 'test', version: r.version + 1 });
    b.click('round-reload');
    await waitFor(() => b.role('round-none') !== null, 'no live round');
    assert.equal(b.role('keyed-first-form'), null);
    assert.equal(b.role('draw-keyed-form'), null);
    assert.equal(dashboardCalls(b.be, KEYED).length, 0);
  });

  test('KF10: an operator and a main admin can both enter pairs; after signing out nothing can be sent', async () => {
    const admin = await keyedRound({ backend: { session: sessionInfo({ isMainAdmin: true, role: 'main_admin', actions: [...MAIN_ADMIN_ACTIONS] }) } });
    admin.pair('5', '5');
    await waitFor(() => admin.s().draws?.drawCount === 1, 'the main admin drew');
    const op = await keyedRound();
    op.pair('5', '5');
    await waitFor(() => op.s().draws?.drawCount === 1, 'the operator drew');
    await ready(op, 1);
    op.holdFirst('6');
    op.click('logout');
    await waitFor(() => op.s().sessionStatus !== 'signed_in', 'signed out');
    assert.equal(op.role('keyed-first-form'), null);
    assert.equal(op.role('draw-keyed-form'), null);
    assert.equal(dashboardCalls(op.be, KEYED).length, 1);
  });
});

describe('P5-D fix: the held entry does not outlive the tab or the page', () => {
  test('KF11: leaving the Round tab drops the held entry and both fields; back on the tab: step 1, empty; nothing was sent; a new pair draws', async () => {
    const b = await keyedRound();
    b.holdFirst('7');
    b.role('keyed-confirm').value = '7';
    b.click('tab-overview');
    b.click('tab-round');
    await ready(b, 0);
    assert.equal(b.empty(), true, 'step 1, empty');
    assert.equal(b.text('keyed-note'), '');
    assert.equal(dashboardCalls(b.be, KEYED).length, 0);
    assert.equal(b.role('draw-keyed-form'), null, 'no second step: nothing can be sent from the old pair');
    b.pair('9', '9');
    await waitFor(() => b.s().draws?.drawCount === 1, 'ball 9');
    assert.equal(b.be.state.draws.get('r_1').length, 1);
    assert.equal(dashboardCalls(b.be, KEYED).length, 1);
  });

  test('KF12: pagehide (back/forward cache) drops the held entry and both fields; after pageshow the page is at step 1; nothing was sent', async () => {
    const b = await keyedRound();
    b.holdFirst('7');
    b.role('keyed-confirm').value = '7';
    b.win.fire('pagehide', { persisted: true });
    assert.equal(b.empty(), true, 'dropped on pagehide');
    assert.equal(b.text('keyed-note'), '');
    b.win.fire('pageshow', { persisted: true });
    await settle();
    assert.equal(b.empty(), true, 'still step 1 after the page is restored');
    assert.equal(dashboardCalls(b.be, KEYED).length, 0);
    b.pair('9', '9');
    await waitFor(() => b.s().draws?.drawCount === 1, 'ball 9');
    assert.equal(dashboardCalls(b.be, KEYED).length, 1);
  });
});
