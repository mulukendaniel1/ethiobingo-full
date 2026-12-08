// Stage S3e-3: round cancel end to end: startDashboard on the fake DOM, the fake backend with the cancel route of
// test/fakeCancelBackend.js (the real route handler and its order of checks, access checks with the fresh online check,
// PinService, attempt limiter, RoundService with the permission decided again on the locked row, body check and errors). An
// operator cancels a selling round; the audit record and the transition hold the trimmed reason and never the PIN; the page is
// reloaded once, from one source (the event while the stream is live, else the dashboard); an operator gets no card once
// drawing has started and the backend refuses a request sent anyway; a main admin cancels a paused round; a repeat is refused;
// a start between the route's check and the row lock is refused on the locked row; a wrong PIN reloads nothing and keeps the
// reason; the fresh online check down and a lost answer read the round once; nothing is ever sent again; the PIN and the
// reason are emptied on submit (the PIN), tab exit, pagehide, logout, expiry and for another account; a cancel held until
// after a sign-out and another sign-in cancels nothing and says nothing.
import { afterEach, describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { createTvStream } from '../../tv/tvStream.js';
import { startDashboard } from '../dashboard.js';
import { validateConfig } from '../config.js';
import { ROUND_BUSY } from '../roundActions.js';
import { byRole, fakeDocument, fakeWindow, settle, texts } from './fakeDom.js';
import { MAIN_ADMIN_ACTIONS, fakeBackend, json, sessionInfo } from './fakeBackend.js';
import { withCancel } from './fakeCancelBackend.js';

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
async function waitFor(cond, what = 'condition', ms = 4000) {
  const end = Date.now() + ms;
  while (!cond()) {
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await pause(5);
  }
}
const PIN = '271828'; // fakeAccessBackend's seeded PIN
const WRONG = '482915';
const REASON = 'the price was set wrong';
const CANCEL = 'POST /rounds/:id/cancel';
const ADMIN = (o = {}) => sessionInfo({ userId: 'u_admin', role: 'main_admin', isMainAdmin: true, actions: [...MAIN_ADMIN_ACTIONS], ...o });

/** A round of the fake backend in the state asked for, made through its own routes before the page starts. */
async function seed(be, state) {
  const post = (path) => be.fetchImpl(`http://localhost:4100${path}`, { method: 'POST', headers: {}, body: JSON.stringify(path === '/rounds' ? { drawMode: 'manual-server' } : {}) });
  await post('/rounds');
  if (state === 'selling') return;
  be.sell(3);
  await post('/rounds/r_1/start');
  if (state === 'paused') await post('/rounds/r_1/pause');
}

async function boot(o = {}) {
  const { doc, app } = fakeDocument();
  const made = []; // every element built, shown or not: the fields of a form that is not shown are checked too
  const create = doc.createElement.bind(doc);
  doc.createElement = (tag) => { const e = create(tag); made.push(e); return e; };
  const be = fakeBackend({ session: o.session ?? sessionInfo() });
  const cb = await withCancel(be, { pinSetFor: o.pinSetFor ?? ['u1', 'u_admin'] });
  await seed(be, o.state ?? 'selling');
  be.calls.length = 0;
  const win = fakeWindow();
  const live = o.live
    ? { streamOptions: { watchdogMs: 5000, baseBackoffMs: 5, maxBackoffMs: 20, tokenPollMs: 20, random: () => 0 }, createStream: (opts) => { const s = createTvStream(opts); STREAMS.add(s); return s; } }
    : undefined;
  const handle = startDashboard({ doc, win, config: LOCAL, fetchImpl: be.fetchImpl, setTimer: () => 1, clearTimer: () => undefined, ...(live ? { live } : {}) });
  HANDLES.add(handle);
  const role = (r) => byRole(app, r);
  const field = (r) => made.find((e) => e.getAttribute('data-role') === r);
  const text = (r) => role(r)?.textContent ?? null;
  const click = (r) => {
    const e = role(r);
    assert.ok(e, `${r} is shown`);
    e.dispatch('click');
  };
  const messages = () => text('messages') ?? '';
  const values = () => [field('cancel-reason').value, field('cancel-pin').value];
  const idle = () => waitFor(() => handle.store.get().busy[ROUND_BUSY] !== true, 'the cancel to end');
  const count = (key) => be.calls.filter((c) => c.key === key).length;
  /** No PIN anywhere but the cancel bodies: not in the store, the page, a URL, another request, a transition or an audit record. */
  const noPin = () => {
    const seen = JSON.stringify(handle.store.get()) + texts(app).join(' ') + be.calls.map((c) => c.url).join()
      + JSON.stringify(be.calls.filter((c) => c.key !== CANCEL && c.key !== 'POST /api/admin/login').map((c) => c.body)) + JSON.stringify(cb.audit) + JSON.stringify(cb.roundAudit) + JSON.stringify(cb.transitions);
    for (const p of [PIN, WRONG]) assert.equal(seen.includes(p), false, `${p} is kept or shown`);
    assert.equal((JSON.stringify(handle.store.get()) + messages()).includes('price was set'), false, 'the typed reason is not kept or said');
  };
  return { doc, app, be, cb, win, handle, role, field, text, click, messages, values, idle, count, noPin, s: () => handle.store.get() };
}
async function signIn(b) {
  byRole(b.app, 'login-email').value = 'operator@physical-local.invalid';
  byRole(b.app, 'login-password').value = 'pw-123';
  byRole(b.app, 'login-form').dispatch('submit');
  await settle();
  await waitFor(() => b.s().overview !== null, 'the overview');
}
async function onRound(o = {}) {
  const b = await boot(o);
  await signIn(b);
  b.click('tab-round');
  await waitFor(() => b.role('cancel-card') !== null, 'the cancel card');
  if (o.live) await waitFor(() => b.s().connection === 'live', 'the live stream');
  return b;
}
const type = (b, reason = REASON, pin = PIN) => {
  b.field('cancel-reason').value = reason;
  b.field('cancel-pin').value = pin;
};
const cancel = (b, reason = REASON, pin = PIN) => {
  if (b.role('cancel-form') === null) b.click('cancel-open');
  type(b, reason, pin);
  b.role('cancel-form').dispatch('submit');
};
const noLiveRound = (b) => waitFor(() => b.s().overview?.overview.liveRound === null, 'no live round');

describe('Round tab: cancelling the live round', () => {
  test('an operator cancels a selling round: the exact body, the trimmed reason recorded once, one reload, the card gone', async () => {
    const b = await onRound();
    assert.equal(b.text('cancel-open'), 'Cancel round 1…');
    const before = b.count('GET /dashboard');
    cancel(b, `   ${REASON}  `);
    assert.deepEqual(b.values(), [`   ${REASON}  `, ''], 'the PIN is emptied at once');
    await waitFor(() => /Round 1 cancelled\./.test(b.messages()), 'the cancel');
    await noLiveRound(b);
    assert.deepEqual(b.be.calls.filter((c) => c.key === CANCEL).map((c) => c.body), [{ reason: REASON, pin: PIN }]);
    assert.equal(b.be.state.rounds.get('r_1').state, 'cancelled');
    assert.equal(b.be.state.rounds.get('r_1').cancelReason, REASON);
    assert.deepEqual(b.cb.transitions.map((x) => [x.fromState, x.toState, x.command, x.actorId, x.reason]), [['selling', 'cancelled', 'cancel', 'u1', REASON]]);
    assert.deepEqual(b.cb.roundAudit.map((a) => [a.action, a.actorId, a.payload]), [['round.cancelled', 'u1', { command: 'cancel', from: 'selling', to: 'cancelled', version: 2, reason: REASON }]]);
    await settle(30);
    assert.equal(b.count('GET /dashboard') - before, 1, 'one reload: the stream is not live');
    assert.equal(b.role('cancel-card'), null);
    assert.equal(b.count(CANCEL), 1, 'never sent again');
    assert.deepEqual(b.values(), ['', '']);
    b.noPin();
  });

  test('while the stream is live: the round.cancelled event reloads the page, the dashboard does not reload it again', async () => {
    const b = await onRound({ live: true });
    await settle(30);
    const before = b.count('GET /dashboard');
    cancel(b);
    await waitFor(() => /Round 1 cancelled\./.test(b.messages()), 'the cancel');
    await noLiveRound(b);
    await settle(40);
    await pause(30);
    assert.equal(b.count('GET /dashboard') - before, 1, 'one reload, from the event');
    b.noPin();
  });

  test('an operator once drawing has started: the hint, no form; a request sent anyway is refused by the backend and changes nothing', async () => {
    const b = await onRound({ state: 'drawing' });
    assert.equal(b.text('cancel-hint'), 'Once drawing has started, only a main admin may cancel.');
    assert.equal(b.role('cancel-open'), null);
    await assert.rejects(b.handle.api.cancelRound('r_1', REASON, PIN, {}), (e) => e.status === 403 && e.code === 'main_admin_required');
    assert.equal(b.be.state.rounds.get('r_1').state, 'drawing');
    assert.deepEqual(b.cb.transitions, []);
    assert.deepEqual(b.cb.roundAudit, []);
  });

  test('a main admin cancels a paused round; a second cancel is refused (403 not_authorized)', async () => {
    const b = await onRound({ session: ADMIN(), state: 'paused' });
    cancel(b, 'the ball machine broke');
    await waitFor(() => /Round 1 cancelled\./.test(b.messages()), 'the cancel');
    assert.deepEqual(b.cb.roundAudit.map((a) => [a.actorId, a.payload.from, a.payload.reason]), [['u_admin', 'paused', 'the ball machine broke']]);
    await assert.rejects(b.handle.api.cancelRound('r_1', 'again', PIN, {}), (e) => e.status === 403 && e.code === 'not_authorized');
    assert.equal(b.cb.transitions.length, 1);
  });

  test('another operator starts the round between the route check and the row lock: refused on the locked row, reloaded once, the hint', async () => {
    const b = await onRound();
    b.cb.control.onLock = (id) => b.cb.startElsewhere(id);
    const before = b.count('GET /dashboard');
    cancel(b);
    await waitFor(() => /Not cancelled: drawing has started, so only a main admin may cancel now\./.test(b.messages()), 'the refusal');
    await waitFor(() => b.text('cancel-hint') !== null, 'the hint');
    assert.equal(b.be.state.rounds.get('r_1').state, 'drawing');
    assert.deepEqual(b.cb.transitions, []);
    await settle(30);
    assert.equal(b.count('GET /dashboard') - before, 1);
    assert.equal(b.count(CANCEL), 1);
    b.noPin();
  });

  test('a wrong PIN: not cancelled, no reload, the reason kept for review and the PIN emptied; then the right PIN cancels', async () => {
    const b = await onRound();
    const before = b.count('GET /dashboard');
    cancel(b, REASON, WRONG);
    await waitFor(() => /Not cancelled: the PIN is wrong\./.test(b.messages()), 'the refusal');
    await b.idle();
    await settle(30);
    assert.equal(b.count('GET /dashboard'), before, 'no reload');
    assert.ok(b.role('cancel-form'));
    assert.deepEqual(b.values(), [REASON, '']);
    assert.equal(b.be.state.rounds.get('r_1').state, 'selling');
    b.field('cancel-pin').value = PIN;
    b.role('cancel-form').dispatch('submit');
    await waitFor(() => /Round 1 cancelled\./.test(b.messages()), 'the cancel');
    assert.equal(b.count(CANCEL), 2);
    b.noPin();
  });

  test('no PIN set: not cancelled, the page says to set one; nothing reloaded', async () => {
    const b = await onRound({ pinSetFor: [] });
    const before = b.count('GET /dashboard');
    cancel(b);
    await waitFor(() => /Not cancelled: this account has no PIN\. Set one on the Account tab first\./.test(b.messages()), 'the refusal');
    await settle(30);
    assert.equal(b.count('GET /dashboard'), before);
  });

  test('the fresh online check down (503 without a code): the round read once, still selling, not cancelled; never sent again', async () => {
    const b = await onRound();
    b.cb.control.freshDown = true;
    cancel(b);
    await waitFor(() => /Round 1 is still selling cartelas as of this check\. Nothing was sent again/.test(b.messages()), 'the check');
    await b.idle();
    await settle(30);
    assert.equal(b.count(CANCEL), 1);
    assert.equal(b.count('GET /rounds/:id'), 1);
    assert.equal(b.be.state.rounds.get('r_1').state, 'selling');
    b.noPin();
  });

  test('a lost answer: the cancel was made; the round read once: neutral words; never sent again', async () => {
    const b = await onRound();
    b.be.loseAnswer(CANCEL);
    cancel(b, ` ${REASON} `);
    await waitFor(() => /Round 1 is now cancelled with the reason you submitted\./.test(b.messages()), 'the check');
    assert.doesNotMatch(b.messages(), /Round 1 cancelled\./);
    await noLiveRound(b);
    await settle(30);
    assert.equal(b.count(CANCEL), 1);
    assert.equal(b.count('GET /rounds/:id'), 1);
    assert.equal(b.role('cancel-card'), null);
    b.noPin();
  });
});

describe('the Round tab stays in place', () => {
  test('updates do not re-attach the tab: a typed reason keeps its text and its focus across a reload', async () => {
    const b = await onRound();
    b.click('cancel-open');
    const main = b.role('main');
    const tab = b.role('round-tab');
    let detached = 0;
    const original = main.removeChild.bind(main);
    main.removeChild = (n) => { if (n === tab) detached += 1; return original(n); };
    const reason = b.field('cancel-reason');
    reason.value = REASON;
    reason.focus();
    await waitFor(() => b.role('round-reload').disabled === false, 'the board loaded');
    b.click('round-reload');
    await waitFor(() => b.s().busy.draws === undefined && b.s().busy.overview === undefined, 'reloaded');
    assert.equal(detached, 0, 'the tab stays in place while the page updates');
    assert.equal(b.doc.activeElement === reason && reason.value === REASON, true);
    assert.ok(b.role('cancel-form'));
  });
});

describe('the PIN and the reason are emptied', () => {
  test('when the tab is left', async () => {
    const b = await onRound();
    b.click('cancel-open');
    type(b);
    b.click('tab-overview');
    assert.deepEqual(b.values(), ['', '']);
    b.click('tab-round');
    await waitFor(() => b.role('cancel-open') !== null, 'the card, closed');
    assert.equal(b.role('cancel-form'), null);
  });

  test('on pagehide', async () => {
    const b = await onRound();
    b.click('cancel-open');
    type(b);
    b.win.fire('pagehide', { persisted: true });
    assert.deepEqual(b.values(), ['', '']);
  });

  test('on logout, and the next account starts with nothing typed and no form', async () => {
    const b = await onRound();
    b.click('cancel-open');
    type(b);
    b.click('logout');
    await waitFor(() => b.s().sessionStatus === 'signed_out', 'the sign-out');
    assert.deepEqual(b.values(), ['', '']);
    b.be.state.session = ADMIN();
    await signIn(b);
    b.click('tab-round');
    await waitFor(() => b.role('cancel-open') !== null, 'account B: the card, closed');
    assert.equal(b.role('cancel-form'), null);
    assert.deepEqual(b.values(), ['', '']);
  });

  test('on expiry', async () => {
    const b = await onRound();
    b.click('cancel-open');
    type(b);
    b.be.over['GET /dashboard'] = () => json(401, { error: 'Session expired' });
    await waitFor(() => b.role('round-reload').disabled === false, 'the board loaded'); // Reload the board waits for running loads
    b.click('round-reload');
    await waitFor(() => b.s().sessionStatus === 'signed_out', 'the expiry');
    assert.deepEqual(b.values(), ['', '']);
    assert.match(b.messages(), /Signed out: Session expired/);
  });

  test('a cancel held until after a sign-out and another sign-in: nothing cancelled, nothing said to account B', async () => {
    const b = await onRound();
    const gate = b.be.hold(CANCEL);
    cancel(b);
    await waitFor(() => b.s().busy[ROUND_BUSY] === true, 'the cancel to be sent');
    b.click('logout');
    await waitFor(() => b.s().sessionStatus === 'signed_out', 'the sign-out');
    b.be.state.session = ADMIN();
    await signIn(b);
    b.click('tab-round');
    await waitFor(() => b.role('cancel-open') !== null, 'account B');
    const said = b.messages();
    gate.release();
    await settle(30);
    await pause(20);
    assert.equal(b.messages(), said, 'nothing said to account B');
    assert.equal(b.be.state.rounds.get('r_1').state, 'selling', 'nothing cancelled');
    assert.deepEqual(b.cb.roundAudit, []);
    assert.equal(b.s().busy[ROUND_BUSY], undefined);
    b.noPin();
  });
});
