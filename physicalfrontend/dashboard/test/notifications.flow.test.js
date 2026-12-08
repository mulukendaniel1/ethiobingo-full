// Redesign UI-2: the notification system end to end: startDashboard on the fake DOM with the fake backend, controlled timers and a
// fake session storage. notify (and say, the same function every existing caller uses) shows a toast and records it in the
// history. A success closes after five seconds and stays in the history; errors, warnings and information stay until closed;
// a fourth pushes the oldest out of view into the history; a toast's close button; the bell's unread count; the history survives a
// refresh and ends with the session; the three existing timers are untouched; nothing but the three record fields is stored;
// an operator id and a cartela code are shown in the toast and masked in the history and its stored copy.
import { afterEach, describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { startDashboard } from '../dashboard.js';
import { validateConfig } from '../config.js';
import { STORAGE_KEY } from '../notifications.js';
import { all, byRole, fakeDocument, fakeWindow, settle } from './fakeDom.js';
import { MAIN_ADMIN_ACTIONS, fakeBackend, sessionInfo } from './fakeBackend.js';
import { withOperators } from './fakeOperatorBackend.js';

const LOCAL = validateConfig({ apiBase: 'http://localhost:4100', adminLogin: 'http://127.0.0.1:4599/api/admin/login', csp: 'connect-src http://localhost:4100 http://127.0.0.1:4599', pageOrigin: 'http://localhost:5173' });
const T0 = Date.UTC(2026, 11, 3, 7, 59, 30);
const HANDLES = new Set();
afterEach(() => { for (const h of HANDLES) h.live?.stop(); HANDLES.clear(); });
const pause = (ms) => new Promise((r) => setTimeout(r, ms));
async function waitFor(cond, what, ms = 4000) {
  const end = Date.now() + ms;
  while (!cond()) { if (Date.now() > end) throw new Error(`timed out waiting for ${what}`); await pause(5); }
}

function fakeStorage() {
  const m = new Map();
  return { m, getItem: (k) => (m.has(k) ? m.get(k) : null), setItem: (k, v) => { m.set(k, String(v)); }, removeItem: (k) => { m.delete(k); } };
}
function fakeTimers() {
  let n = 0;
  const pending = new Map();
  return {
    pending,
    set: (fn, ms) => { n += 1; pending.set(n, { fn, ms }); return n; },
    clear: (id) => { pending.delete(id); },
    elapse(ms) { for (const [id, t] of [...pending]) if (t.ms <= ms) { pending.delete(id); t.fn(); } },
  };
}

/** One page: a refresh is a second boot with the same window storage. */
function boot(storage = fakeStorage(), be = fakeBackend({ session: sessionInfo() })) {
  const { doc, app } = fakeDocument();
  const win = fakeWindow();
  win.sessionStorage = storage;
  const notice = fakeTimers();
  const tvTimers = [];
  const handle = startDashboard({
    doc, win, config: LOCAL, fetchImpl: be.fetchImpl,
    setTimer: (fn, ms) => { tvTimers.push(ms); return 1; }, clearTimer: () => undefined,
    setNoticeTimer: notice.set, clearNoticeTimer: notice.clear, now: () => T0,
  });
  HANDLES.add(handle);
  const role = (r) => byRole(app, r);
  const toasts = () => all(role('messages')).filter((e) => e.getAttribute('data-role') === 'toast');
  const shown = () => toasts().map((t) => all(t).find((e) => e.getAttribute('data-role') === 'toast-text')?.textContent ?? ''); // the message (redesign UI-3: the section and Retry beside it)
  return { doc, app, win, be, handle, role, toasts, shown, notice, tvTimers, storage, history: () => handle.notices.list().map((r) => r.message) };
}
async function signIn(b) {
  b.role('login-email').value = 'operator@physical-local.invalid';
  b.role('login-password').value = 'pw-123';
  b.role('login-form').dispatch('submit');
  await settle();
  await waitFor(() => b.handle.store.get().overview !== null, 'the overview');
}

describe('notifications end to end', () => {
  test('success: shown, then closed after five seconds by the one timer; it stays in the history', async () => {
    const b = boot();
    await signIn(b);
    b.handle.notify('success', 'Sold cartela 7.');
    assert.deepEqual(b.shown(), ['Sold cartela 7.']);
    assert.deepEqual([...b.notice.pending.values()].map((t) => t.ms), [5000]);
    b.notice.elapse(4999);
    assert.deepEqual(b.shown(), ['Sold cartela 7.'], 'not before five seconds');
    b.notice.elapse(5000);
    assert.deepEqual(b.shown(), []);
    assert.deepEqual(b.history(), ['Sold cartela 7.']);
  });

  test('error, warning and information: no timer; they stay until closed by hand', async () => {
    const b = boot();
    await signIn(b);
    b.handle.notify('error', 'Overview: boom');
    b.handle.notify('warning', 'Check the round.');
    b.handle.notify('info', 'Set aside.');
    assert.equal(b.notice.pending.size, 0, 'only a success starts a timer');
    b.notice.elapse(60 * 60 * 1000);
    assert.deepEqual(b.shown(), ['Overview: boom', 'Check the round.', 'Set aside.']);
    assert.deepEqual(b.toasts().map((t) => t.getAttribute('data-kind')), ['error', 'warning', 'info']);
    const close = byRole(b.toasts()[0], 'toast-close');
    assert.equal(close.getAttribute('aria-label'), 'Dismiss notification');
    close.dispatch('click');
    assert.deepEqual(b.shown(), ['Check the round.', 'Set aside.']);
    assert.deepEqual(b.history(), ['Set aside.', 'Check the round.', 'Overview: boom'], 'closing a toast keeps its record');
  });

  test('a fourth pushes the oldest out of view into the history; at most three are shown', async () => {
    const b = boot();
    await signIn(b);
    for (const m of ['one', 'two', 'three', 'four']) b.handle.notify('info', m);
    assert.deepEqual(b.shown(), ['two', 'three', 'four']);
    assert.deepEqual(b.history(), ['four', 'three', 'two', 'one']);
    b.handle.notify('error', 'five');
    assert.equal(b.toasts().length, 3);
    assert.deepEqual(b.shown(), ['three', 'four', 'five']);
  });

  test('a toast is kept in place by later updates (its close button keeps focus); closing it moves focus to the next, then the bell', async () => {
    const b = boot();
    await signIn(b);
    b.handle.notify('error', 'first');
    b.handle.notify('error', 'second');
    const [t1, t2] = b.toasts();
    const c1 = byRole(t1, 'toast-close');
    c1.focus();
    b.handle.store.set({ connection: 'reconnecting' }); // an unrelated update
    b.handle.notify('info', 'third');
    assert.equal(b.toasts()[0], t1, 'the same element, not rebuilt');
    assert.equal(b.doc.activeElement, c1);
    c1.dispatch('click');
    assert.equal(b.doc.activeElement, byRole(t2, 'toast-close'));
    for (const t of b.toasts()) {
      const c = byRole(t, 'toast-close');
      c.focus();
      c.dispatch('click');
    }
    assert.equal(b.doc.activeElement, b.role('notice-bell'));
  });

  test('the bell counts what arrived while the panel was closed; opening it shows the history and reads it', async () => {
    const b = boot();
    await signIn(b);
    b.handle.notify('success', 'a');
    b.handle.notify('error', 'b');
    const bell = b.role('notice-bell');
    assert.equal(bell.getAttribute('aria-label'), 'Notifications, 2 unread');
    assert.equal(b.role('notice-unread').textContent, '2');
    bell.dispatch('click');
    assert.equal(bell.getAttribute('aria-expanded'), 'true');
    assert.equal(b.role('notice-panel').hidden, false);
    assert.equal(b.role('notice-unread').textContent, '');
    assert.equal(all(b.role('notice-list')).filter((e) => e.getAttribute('data-role') === 'notice-item').length, 2);
    b.role('notice-clear').dispatch('click');
    assert.deepEqual(b.history(), []);
    assert.ok(b.role('notice-empty'));
  });

  test('a refresh keeps the history (same tab storage); the stored copy is only type, message and time', async () => {
    const storage = fakeStorage();
    const a = boot(storage);
    await signIn(a);
    a.handle.notify('success', 'Sold cartela 7.');
    a.handle.notify('error', 'Overview: boom');
    assert.deepEqual([...storage.m.keys()], [STORAGE_KEY]);
    const stored = JSON.parse(storage.m.get(STORAGE_KEY));
    assert.deepEqual(stored, [{ type: 'error', message: 'Overview: boom', time: T0 }, { type: 'success', message: 'Sold cartela 7.', time: T0 }]);
    assert.equal(/pw-123|Bearer|token/i.test(storage.m.get(STORAGE_KEY)), false, 'no password or token');
    const b = boot(storage); // the page after a refresh
    await signIn(b);
    assert.deepEqual(b.history(), ['Overview: boom', 'Sold cartela 7.']);
    assert.deepEqual(b.shown(), [], 'a refresh shows no toast again');
    assert.equal(b.role('notice-unread').textContent, '');
  });

  test('a session that ends takes its history with it; the sign-out message (an existing say caller) is the one record left', async () => {
    const storage = fakeStorage();
    const b = boot(storage);
    await signIn(b);
    b.handle.notify('success', 'Sold cartela 7.');
    b.role('notice-bell').dispatch('click');
    b.role('logout').dispatch('click');
    await waitFor(() => b.handle.store.get().sessionStatus === 'signed_out', 'signed out');
    await settle();
    assert.deepEqual(b.history(), ['Signed out.']);
    assert.deepEqual(b.shown(), ['Signed out.']);
    assert.equal(b.role('notice-panel').hidden, true, 'the panel is closed for the next person');
    assert.equal(b.notice.pending.size, 0, 'no success timer of the old session is left');
    assert.deepEqual(JSON.parse(storage.m.get(STORAGE_KEY)).map((r) => r.message), ['Signed out.']);
  });

  test('existing callers: an overview error (say) is a toast and a record, as before', async () => {
    const b = boot();
    b.be.over['GET /dashboard'] = () => ({ status: 500, body: { error: 'boom' } });
    b.role('login-email').value = 'operator@physical-local.invalid';
    b.role('login-password').value = 'pw-123';
    b.role('login-form').dispatch('submit');
    await waitFor(() => b.shown().some((m) => m.startsWith('Overview:')), 'the overview error');
    assert.equal(b.toasts().find((t) => t.textContent.startsWith('Overview:')).getAttribute('data-kind'), 'error');
    assert.ok(b.history().some((m) => m.startsWith('Overview:')));
    assert.equal(b.role('messages').getAttribute('aria-live'), 'polite', 'announced as before');
    assert.equal(b.role('messages').getAttribute('role'), 'status');
  });

  test('an operator added and removed: the toast names the operator; the history and its stored copy do not', async () => {
    const storage = fakeStorage();
    const be = fakeBackend({ session: sessionInfo({ userId: 'u_admin', role: 'main_admin', isMainAdmin: true, actions: [...MAIN_ADMIN_ACTIONS] }) });
    await withOperators(be, { pinSetFor: ['u1', 'u_admin'], operators: ['u1'] });
    const b = boot(storage, be);
    await signIn(b);
    b.role('tab-settings').dispatch('click');
    await waitFor(() => b.handle.store.get().operators !== null && b.handle.store.get().busy.operators === undefined, 'the operator list');
    const field = (r) => all(b.app).find((e) => e.getAttribute('data-role') === r);
    field('operator-add-id').value = 'u_new7';
    field('operator-add-pin').value = '271828';
    b.role('operator-add-form').dispatch('submit');
    await waitFor(() => b.shown().includes('u_new7 added as an operator.'), 'the add toast');
    assert.ok(b.history().includes('[operator id] added as an operator.'));
    await waitFor(() => all(b.app).some((e) => e.getAttribute('aria-label') === 'Remove u1') && b.handle.store.get().busy.operator !== true, 'remove offered');
    all(b.app).find((e) => e.getAttribute('data-role') === 'operator-remove' && e.getAttribute('aria-label') === 'Remove u1').dispatch('click');
    field('operator-confirm-pin').value = '271828';
    b.role('operator-confirm-form').dispatch('submit');
    await waitFor(() => b.shown().some((m) => m.startsWith('u1 removed.')), 'the remove toast');
    assert.ok(b.history().includes('[operator id] removed. They can no longer use the physical bingo dashboard.'));
    const raw = storage.m.get(STORAGE_KEY);
    for (const v of ['u_new7', 'u1', '271828']) assert.equal(new RegExp(`(?<![A-Za-z0-9_-])${v}(?![A-Za-z0-9_-])`).test(raw), false, `${v} is stored`);
  });

  test('a cartela code: shown in the toast, masked in the history; payment day counts stay', async () => {
    const storage = fakeStorage();
    const b = boot(storage);
    await signIn(b);
    b.handle.notify('success', 'Sold cartela PB-012-4 (number 12) in round 3.');
    b.handle.notify('success', 'Payment request sent: 30 days, waiting for the main admin.');
    assert.deepEqual(b.shown(), ['Sold cartela PB-012-4 (number 12) in round 3.', 'Payment request sent: 30 days, waiting for the main admin.']);
    assert.deepEqual(b.history().slice(0, 2), ['Payment request sent: 30 days, waiting for the main admin.', 'Sold cartela [cartela code] (number 12) in round 3.']);
    assert.equal(storage.m.get(STORAGE_KEY).includes('PB-012-4'), false);
  });

  test('the TV window watch keeps its own timer; notifications never use it', async () => {
    const b = boot();
    await signIn(b);
    const before = b.tvTimers.length;
    b.handle.notify('success', 'x');
    assert.equal(b.tvTimers.length, before);
    assert.equal(b.notice.pending.size, 1);
  });
});
