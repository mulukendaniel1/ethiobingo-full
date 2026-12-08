// Redesign UI-3 end to end: startDashboard on the fake DOM with the fake backend. A failed load offers Retry on its toast: a click
// closes the toast and runs the same read only load once; nothing runs by itself. Each module's toast names its section; an error's
// history record starts with the section. A copy button writes the full id to the clipboard on a click and says so without the id;
// a browser that refuses says how to copy by hand. Operator accounts (create, password reset, their audit) are pending
// implementation: a disabled button and words, no form, no password field, nothing sent. The completion pass: every section's
// nothing-to-show line in the shared empty-state design, Retry for a failed load of the drawn balls (never for a change), and the
// Session section on the session messages.
import { afterEach, describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { startDashboard } from '../dashboard.js';
import { validateConfig } from '../config.js';
import { all, byRole, fakeDocument, fakeWindow, settle } from './fakeDom.js';
import { MAIN_ADMIN_ACTIONS, fakeBackend, json, sessionInfo } from './fakeBackend.js';
import { withOperators } from './fakeOperatorBackend.js';
import { withCartelas } from './fakeCartelaBackend.js';
import { createStore } from '../store.js';
import { makeRoundActions } from '../roundActions.js';

const LOCAL = validateConfig({ apiBase: 'http://localhost:4100', adminLogin: 'http://127.0.0.1:4599/api/admin/login', csp: 'connect-src http://localhost:4100 http://127.0.0.1:4599', pageOrigin: 'http://localhost:5173' });
const LONG = 'u_operator_7f3a9c2d';
const HANDLES = new Set();
afterEach(() => { for (const h of HANDLES) h.live?.stop(); HANDLES.clear(); });
const pause = (ms) => new Promise((r) => setTimeout(r, ms));
async function waitFor(cond, what, ms = 4000) {
  const end = Date.now() + ms;
  while (!cond()) { if (Date.now() > end) throw new Error(`timed out waiting for ${what}`); await pause(5); }
}

function boot(be = fakeBackend({ session: sessionInfo() }), clipboard = undefined) {
  const { doc, app } = fakeDocument();
  const win = fakeWindow();
  if (clipboard !== undefined) win.navigator = { clipboard };
  const handle = startDashboard({
    doc, win, config: LOCAL, fetchImpl: be.fetchImpl,
    setTimer: () => 1, clearTimer: () => undefined, setNoticeTimer: () => 1, clearNoticeTimer: () => undefined,
  });
  HANDLES.add(handle);
  const role = (r) => byRole(app, r);
  const toasts = () => all(role('messages')).filter((e) => e.getAttribute('data-role') === 'toast');
  const part = (t, r) => all(t).find((e) => e.getAttribute('data-role') === r) ?? null;
  return { doc, app, win, be, handle, role, toasts, part, history: () => handle.notices.list().map((r) => r.message) };
}
async function signIn(b) {
  b.role('login-email').value = 'operator@physical-local.invalid';
  b.role('login-password').value = 'pw-123';
  b.role('login-form').dispatch('submit');
  await settle();
}
async function onOperators(clipboard) {
  const be = fakeBackend({ session: sessionInfo({ userId: 'u_admin', role: 'main_admin', isMainAdmin: true, actions: [...MAIN_ADMIN_ACTIONS] }) });
  await withOperators(be, { pinSetFor: [LONG, 'u_admin'], operators: [LONG] });
  const b = boot(be, clipboard);
  await signIn(b);
  await waitFor(() => b.handle.store.get().overview !== null, 'the overview');
  b.role('tab-settings').dispatch('click');
  await waitFor(() => b.handle.store.get().operators !== null && b.handle.store.get().busy.operators === undefined, 'the operator list');
  return b;
}

describe('Retry on a failed load', () => {
  test('the overview: the toast offers Retry; nothing is sent again until the click; the click closes it and loads once', async () => {
    const b = boot();
    b.be.over['GET /dashboard'] = () => json(500, { error: 'Internal error', code: 'internal_error' });
    await signIn(b);
    await waitFor(() => b.toasts().length === 1, 'the error toast');
    const t = b.toasts()[0];
    assert.equal(t.getAttribute('data-kind'), 'error');
    assert.match(b.part(t, 'toast-text').textContent, /^Overview: Internal error/);
    assert.equal(b.part(t, 'toast-section'), null, 'named once: the message starts with its section');
    assert.ok(b.history().some((m) => m.startsWith('Overview: ')));
    const before = b.be.count('GET /dashboard');
    await settle(30);
    assert.equal(b.be.count('GET /dashboard'), before, 'never sent again by itself');
    delete b.be.over['GET /dashboard'];
    b.part(t, 'toast-retry').dispatch('click');
    assert.equal(b.toasts().length, 0, 'the toast closes');
    await waitFor(() => b.handle.store.get().overview !== null, 'the overview, loaded');
    assert.equal(b.be.count('GET /dashboard'), before + 1, 'one load');
  });

  test('a failed change offers no Retry; a success has none', async () => {
    const b = boot();
    await signIn(b);
    b.handle.notify('error', 'Sell: refused.');
    b.handle.notify('success', 'Sold.');
    assert.deepEqual(b.toasts().map((t) => b.part(t, 'toast-retry')), [null, null]);
  });

  test('the operator list (Settings): the section error toast with Retry; one GET /operators per click', async () => {
    const b = await onOperators();
    b.be.over['GET /operators'] = () => json(500, { error: 'Internal error', code: 'internal_error' });
    b.role('operators-reload').dispatch('click');
    await waitFor(() => b.toasts().some((t) => /^Operators: Internal error/.test(b.part(t, 'toast-text').textContent)), 'the operators error');
    const t = b.toasts().find((x) => /^Operators: /.test(b.part(x, 'toast-text').textContent));
    const before = b.be.count('GET /operators');
    delete b.be.over['GET /operators'];
    b.part(t, 'toast-retry').dispatch('click');
    await waitFor(() => b.handle.store.get().busy.operators === undefined && b.be.count('GET /operators') === before + 1, 'one reload');
    await settle(30);
    assert.equal(b.be.count('GET /operators'), before + 1);
  });
});

describe('sections, ids and copy', () => {
  test('a toast names its section; a success keeps its history text as before', async () => {
    const b = await onOperators();
    b.handle.notify('info', 'plain, no section');
    const plain = b.toasts().at(-1);
    assert.equal(b.part(plain, 'toast-section'), null);
    all(b.app).find((e) => e.getAttribute('data-role') === 'operator-add-id').value = 'u_new7';
    all(b.app).find((e) => e.getAttribute('data-role') === 'operator-add-pin').value = '271828';
    b.role('operator-add-form').dispatch('submit');
    await waitFor(() => b.toasts().some((t) => b.part(t, 'toast-text').textContent === 'u_new7 added as an operator.'), 'the add toast');
    const added = b.toasts().find((t) => b.part(t, 'toast-text').textContent === 'u_new7 added as an operator.');
    assert.equal(b.part(added, 'toast-section').textContent, 'Operators');
    assert.ok(b.history().includes('[operator id] added as an operator.'), 'masked as in UI-2; a success gets no section prefix');
  });

  test('a long operator id: shortened, the full id as tooltip; Copy writes the full id on a click and says so without the id', async () => {
    const written = [];
    const b = await onOperators({ writeText: async (t) => { written.push(t); } });
    const id = b.role('operator-id');
    assert.equal(id.textContent, 'u_oper…9c2d');
    assert.equal(id.getAttribute('title'), LONG);
    assert.deepEqual(written, [], 'nothing copied before a click');
    const copy = all(b.role('operators-list')).find((e) => e.getAttribute('aria-label') === `Copy ID ${LONG}`);
    copy.dispatch('click');
    await waitFor(() => b.toasts().some((t) => b.part(t, 'toast-text').textContent === 'ID copied.'), 'the copy toast');
    assert.deepEqual(written, [LONG]);
    assert.equal(b.history().some((m) => m.includes(LONG)), false, 'the id is never in a message');
  });

  test('a browser without the clipboard: an error says how to copy by hand', async () => {
    const b = await onOperators();
    all(b.role('operators-list')).find((e) => e.getAttribute('aria-label') === `Copy ID ${LONG}`).dispatch('click');
    await waitFor(() => b.toasts().some((t) => /^Copy: the browser did not allow copying\./.test(b.part(t, 'toast-text').textContent)), 'the refusal');
  });
});

describe('operator accounts (B3d: no longer pending)', () => {
  test('the pending placeholder is gone; the Operator accounts section follows the Operators section; its only masked fields are PINs', async () => {
    const b = await onOperators();
    for (const r of ['operator-accounts', 'operator-accounts-pending', 'operator-create', 'operator-create-pending', 'operator-pending-list']) assert.equal(b.role(r), null, r);
    assert.equal(/Pending implementation/.test(b.role('settings-tab').textContent), false);
    const roles = all(b.role('settings-tab')).map((e) => e.getAttribute('data-role'));
    assert.ok(roles.indexOf('operators-card') >= 0 && roles.indexOf('accounts-card') > roles.indexOf('operators-card'), 'below the Operators section');
    // the masked fields on the tab are PIN fields only: no account password is ever typed or shown in a field here
    assert.deepEqual(all(b.role('settings-tab')).filter((e) => e.tagName === 'INPUT' && e.getAttribute('type') === 'password').map((e) => e.getAttribute('data-role')).filter((r) => !/pin/.test(r)), []);
    assert.deepEqual(b.handle.store.get().operators?.list?.map((o) => o.userId) ?? [LONG], [LONG], 'the operators are unchanged');
  });
});

describe('UI-3 completion: empty states in every section', () => {
  test('no live round: Overview, Round, Cartelas and Sales say so in the shared empty-state design; the words are unchanged', async () => {
    const b = boot();
    await signIn(b);
    await waitFor(() => b.handle.store.get().overview !== null, 'the overview');
    const overviewNone = all(b.role('overview')).find((e) => e.getAttribute('data-role') === 'round-none');
    assert.equal(overviewNone.getAttribute('class'), 'empty-state');
    assert.equal(overviewNone.textContent, 'No live round.');
    const lastFive = all(b.role('overview')).find((e) => e.getAttribute('data-role') === 'last-five-none');
    assert.equal(lastFive.getAttribute('class'), 'empty-state');
    b.role('tab-round').dispatch('click');
    await settle(20);
    assert.equal(b.role('round-none').getAttribute('class'), 'empty-state');
    assert.equal(b.role('draw-list-info').getAttribute('data-state'), 'empty');
    assert.equal(b.role('draw-list-info').textContent, 'No live round.');
    b.role('tab-cartelas').dispatch('click');
    await waitFor(() => b.role('cartelas-round') !== null, 'the cartelas tab');
    assert.equal(b.role('cartelas-round').getAttribute('data-state'), 'empty');
    assert.equal(b.role('cartelas-round').textContent, 'No live round: no cartela is sold now.');
    b.role('tab-sales').dispatch('click');
    await waitFor(() => b.role('sales-round') !== null, 'the sales tab');
    assert.equal(b.role('sales-round').getAttribute('data-state'), 'empty');
    assert.equal(b.role('sales-round').textContent, 'No live round: nothing is being sold.');
  });

  test('no cartela registered: the list line is the empty state, never "Showing 0 of 0."', async () => {
    const be = fakeBackend({ session: sessionInfo() });
    withCartelas(be, { registered: [] });
    const b = boot(be);
    await signIn(b);
    await waitFor(() => b.handle.store.get().overview !== null, 'the overview');
    b.role('tab-cartelas').dispatch('click');
    await waitFor(() => b.handle.store.get().cartelas?.list != null && b.role('cartela-list-info') !== null, 'the cartela list');
    await settle(20);
    assert.equal(b.role('cartela-list-info').textContent, 'No cartelas registered yet.');
    assert.equal(b.role('cartela-list-info').getAttribute('data-state'), 'empty');
  });

  test('the notification history: the shared empty state with the same words', async () => {
    const b = boot();
    await signIn(b);
    b.handle.notify('info', 'one record');
    b.role('notice-bell').dispatch('click');
    await settle();
    assert.equal(b.role('notice-empty'), null, 'a history with items shows no empty state');
    b.role('notice-clear').dispatch('click');
    await settle();
    const empty = b.role('notice-empty');
    assert.equal(empty.getAttribute('class'), 'empty-state');
    assert.match(empty.textContent, /^No notifications yet\./);
  });
});

describe('UI-3 completion: Retry for the drawn balls; never for a change', () => {
  const ROUND = { id: 'r_1', roundNumber: 1, state: 'drawing', drawMode: 'manual-server', priceSantim: 1000, winnersBp: 8000, operatorBp: 1000, playerLimit: 100, orderCommitment: null, createdAt: 'x', createdBy: 'u1', startedAt: null, endedAt: null, cancelReason: null, version: 1 };
  const OVERVIEW = { overview: { generatedAt: 'x', day: { date: 'd', timeZone: 'Africa/Addis_Ababa', from: 'a', to: 'b' }, cartelas: { registered: 1, max: 400 }, liveRound: { round: ROUND, drawCount: 0, remaining: 75, lastDraw: null, saleCount: 1, playerCount: 1, poolSantim: 1000 }, today: { roundsCreated: 1, roundsStarted: 1, roundsCancelled: 0, saleCount: 1, salesSantim: 1000, cancelledSaleCount: 0, cancelledSalesSantim: 0 } }, lastFive: [] };
  const failure = (code) => Object.assign(new Error('Internal error'), { code, status: 500, details: {} });

  test('a failed load of the drawn balls offers Retry; nothing is sent again until it is called; Retry is one GET of the draws', async () => {
    const store = createStore();
    store.set({ sessionStatus: 'signed_in', overview: OVERVIEW, draws: null });
    let reads = 0;
    let fail = true;
    const api = { draws: async () => { reads += 1; if (fail) throw failure('internal_error'); return { roundId: 'r_1', drawCount: 0, draws: [] }; } };
    const said = [];
    const actions = makeRoundActions({ api, store, say: (kind, text, mask, extra) => said.push({ kind, text, extra }), notAllowed: () => undefined, reloadOverview: async () => undefined });
    await actions.loadDraws();
    assert.equal(said.length, 1);
    assert.equal(said[0].kind, 'error');
    assert.equal(typeof said[0].extra?.retry, 'function');
    await settle(20);
    assert.equal(reads, 1, 'never sent again by itself');
    fail = false;
    said[0].extra.retry();
    await settle(20);
    assert.equal(reads, 2, 'one read');
    assert.deepEqual(store.get().draws?.draws, []);
  });

  test('a failed draw (a change) offers no Retry and is never repeated', async () => {
    const store = createStore();
    store.set({ sessionStatus: 'signed_in', overview: OVERVIEW, draws: { roundId: 'r_1', drawCount: 0, draws: [], confirmed: true } });
    let drawCalls = 0;
    const api = { draws: async () => ({ roundId: 'r_1', drawCount: 0, draws: [] }), drawNext: async () => { drawCalls += 1; throw failure('internal_error'); } };
    const said = [];
    const actions = makeRoundActions({ api, store, say: (kind, text, mask, extra) => said.push({ kind, text, extra }), notAllowed: () => undefined, reloadOverview: async () => undefined });
    await actions.nextBall();
    await settle(20);
    assert.equal(drawCalls, 1);
    assert.equal(said.some((m) => m.extra?.retry !== undefined), false);
  });
});

describe('UI-3 completion: the section of session messages', () => {
  test('a session that cannot be loaded: the toast names Session; the history record starts with it', async () => {
    const be = fakeBackend({ session: sessionInfo() });
    be.over['GET /session'] = () => json(500, { error: 'Internal error', code: 'internal_error' });
    const b = boot(be);
    await signIn(b);
    await waitFor(() => b.toasts().some((t) => /^Could not load the operator session/.test(b.part(t, 'toast-text').textContent)), 'the session error');
    const t = b.toasts().find((x) => /^Could not load the operator session/.test(b.part(x, 'toast-text').textContent));
    assert.equal(b.part(t, 'toast-section').textContent, 'Session');
    assert.equal(b.part(t, 'toast-retry'), null, 'a sign-out is never retried');
    assert.ok(b.history().some((m) => m.startsWith('Session: Could not load the operator session')));
  });
});
