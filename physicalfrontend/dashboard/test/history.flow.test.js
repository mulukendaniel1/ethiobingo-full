// Stage S3e-5: round history end to end: startDashboard on the fake DOM, the fake backend with the history routes of
// test/fakeHistoryBackend.js (the real route handlers, requireAccess, RoundService and DrawService with their real repositories
// and SQL, and errors.ts). On the Round tab below the cancel card; nothing is requested before Show round history; the exact
// requests; the rounds newest first with the version left out; the filters over the loaded rounds, sending nothing; the
// details with the drawn balls in order; a backend failure said and not sent again; 403 not_operator signs out; only SELECT
// statements reach the database and no request is a change; Reload while loading sends nothing; a held answer after a
// sign-out and another sign-in reaches nothing; the next account starts with the history hidden and the filters empty.
import { afterEach, describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { startDashboard } from '../dashboard.js';
import { validateConfig } from '../config.js';
import { HISTORY_BUSY } from '../historyActions.js';
import { all, byRole, fakeDocument, fakeWindow, settle, texts } from './fakeDom.js';
import { MAIN_ADMIN_ACTIONS, fakeBackend, json, sessionInfo } from './fakeBackend.js';
import { withHistory } from './fakeHistoryBackend.js';

const HANDLES = new Set();
afterEach(() => {
  for (const h of HANDLES) h.live?.stop();
  HANDLES.clear();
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
const LIST = 'GET /rounds';
const DRAWS = 'GET /rounds/:id/draws';
const ADMIN = (o = {}) => sessionInfo({ userId: 'u_admin', role: 'main_admin', isMainAdmin: true, actions: [...MAIN_ADMIN_ACTIONS], ...o });

async function boot(o = {}) {
  const { doc, app } = fakeDocument();
  const be = fakeBackend({ session: o.session ?? sessionInfo() });
  const hb = withHistory(be);
  hb.addRound({ n: 1, state: 'cancelled', createdAt: '2026-11-19T08:00:00.000Z', endedAt: '2026-11-19T08:40:00.000Z', cancelReason: 'power cut', createdBy: 'u_admin' });
  hb.addRound({ n: 2, state: 'cancelled', createdAt: '2026-11-20T08:00:00.000Z', startedAt: '2026-11-20T08:05:00.000Z', endedAt: '2026-11-20T09:00:00.000Z', cancelReason: 'no players', orderCommitment: 'c'.repeat(64), balls: [7, 18, 75] });
  for (const extra of o.extra ?? []) hb.addRound(extra);
  be.calls.length = 0;
  const win = fakeWindow();
  const handle = startDashboard({ doc, win, config: LOCAL, fetchImpl: be.fetchImpl, setTimer: () => 1, clearTimer: () => undefined });
  HANDLES.add(handle);
  const role = (r) => byRole(app, r);
  const text = (r) => role(r)?.textContent ?? null;
  const click = (r) => {
    const e = role(r);
    assert.ok(e, `${r} is shown`);
    e.dispatch('click');
  };
  const count = (key) => be.calls.filter((c) => c.key === key).length;
  const titles = () => all(app).filter((e) => e.getAttribute('data-role') === 'history-row').map((r) => byRole(r, 'history-row-title').textContent);
  const type = (r, v) => {
    role(r).value = v;
    role(r).dispatch('input');
  };
  return { doc, app, be, hb, win, handle, role, text, click, count, titles, type, s: () => handle.store.get(), messages: () => text('messages') ?? '' };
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
  await waitFor(() => b.role('history-section') !== null, 'the history section');
  return b;
}
async function shown(o = {}) {
  const b = await onRound(o);
  b.click('history-show');
  await waitFor(() => b.titles().length > 0, 'the rounds');
  return b;
}
/** Only reads: every request a GET, and only SELECT statements on the database. */
function onlyReads(b) {
  assert.deepEqual([...new Set(b.be.calls.filter((c) => c.key !== 'POST /api/admin/login').map((c) => c.key.split(' ')[0]))], ['GET']);
  assert.equal(b.hb.statements.every((s) => s.startsWith('SELECT ')), true, b.hb.statements.join('\n'));
}

describe('Round tab: the round history', () => {
  test('below the cancel card; nothing requested before Show round history', async () => {
    const b = await onRound();
    const tab = b.role('round-tab');
    const kids = tab.childNodes.map((c) => c.getAttribute('data-role'));
    assert.equal(kids[kids.length - 1], 'history', 'the last section of the Round tab');
    assert.equal(b.count(LIST), 0);
    assert.equal(b.count(DRAWS) <= 1, true, 'at most the live round draws of the round panel');
    assert.deepEqual(b.hb.statements.filter((s) => s.includes('ORDER BY round_number')), []);
  });

  test('Show: one GET /rounds?limit=50 answered by the real route; newest first; the version never on the page or in the store', async () => {
    const b = await shown();
    assert.deepEqual(b.be.calls.filter((c) => c.key === LIST).map((c) => new URL(c.url).search), ['?limit=50']);
    assert.deepEqual(b.titles(), ['Round 2: Cancelled', 'Round 1: Cancelled']);
    assert.equal(b.text('history-load'), 'All 2 rounds.');
    assert.equal(JSON.stringify(b.s().history).includes('version'), false);
    assert.equal(all(b.role('history')).some((e) => e.getAttribute('data-role') === 'history-row-created' && e.textContent === 'Created 19 Nov 2026, 11:00 by u_admin.'), true);
    onlyReads(b);
  });

  test('Details: the round and its drawn balls in the order drawn, from the real draws route', async () => {
    const b = await shown();
    const rows = all(b.app).filter((e) => e.getAttribute('data-role') === 'history-row');
    byRole(rows[0], 'history-details').dispatch('click');
    await waitFor(() => /drawn, in order/.test(b.text('history-balls') ?? ''), 'the drawn balls');
    assert.equal(b.text('history-balls'), '3 drawn, in order: B-7, I-18, O-75.');
    assert.equal(b.text('history-detail-reason'), 'no players');
    assert.equal(b.text('history-detail-commitment'), 'c'.repeat(64));
    assert.equal(b.text('history-detail-started'), '20 Nov 2026, 11:05');
    assert.deepEqual(b.be.calls.filter((c) => c.key === DRAWS).map((c) => c.id).slice(-1), ['r_2']);
    assert.equal(JSON.stringify(b.s().historyDetail).includes('drawnBy'), false, 'who drew is not kept');
    b.click('history-close');
    await waitFor(() => b.role('history-detail') === null, 'the details closed');
    assert.deepEqual(b.titles(), ['Round 2: Cancelled', 'Round 1: Cancelled'], 'the list stays');
    assert.equal(b.role('history-hide') !== null, true, 'the history stays shown');
    assert.equal(b.s().history?.shown, true);
    onlyReads(b);
  });

  test('the filters work on the loaded rounds and send nothing', async () => {
    const b = await shown({ extra: [{ n: 3, state: 'selling', createdAt: '2026-11-21T08:00:00.000Z', endedAt: null, cancelReason: null }] });
    const sent = b.be.calls.length;
    b.click('history-status-selling');
    assert.deepEqual(b.titles(), ['Round 3: Selling cartelas']);
    b.click('history-status-all');
    b.type('history-from', '2026-11-20');
    assert.deepEqual(b.titles(), ['Round 3: Selling cartelas', 'Round 2: Cancelled']);
    b.type('history-search', '1');
    assert.equal(b.text('history-result'), 'No round matches these filters.');
    b.click('history-clear');
    assert.equal(b.titles().length, 3);
    await settle();
    assert.equal(b.be.calls.length, sent, 'no request');
  });

  test('Reload while loading sends nothing; leaving and opening the Round tab again loads once more', async () => {
    const b = await shown();
    const gate = b.be.hold(LIST);
    b.click('history-reload');
    await waitFor(() => b.s().busy[HISTORY_BUSY] === true, 'the reload');
    assert.equal(b.role('history-reload').disabled, true);
    b.role('history-reload').dispatch('click');
    b.click('tab-overview');
    b.click('tab-round');
    gate.release();
    await waitFor(() => b.s().busy[HISTORY_BUSY] !== true, 'the reload to end');
    assert.equal(b.count(LIST), 2, 'Show and Reload: nothing more while it ran');
    b.click('tab-overview');
    b.click('tab-round');
    await waitFor(() => b.count(LIST) === 3, 'loaded again on the Round tab');
  });

  test('a backend failure is said and not sent again', async () => {
    const b = await onRound();
    b.be.over[LIST] = () => json(500, { error: 'Internal error' });
    b.click('history-show');
    await waitFor(() => /could not be loaded/.test(b.text('history-error-text') ?? ''), 'the failure');
    assert.ok(b.role('history-error-retry'), 'said in the section with Retry (redesign UI-3); nothing sent by itself');
    await settle(30);
    assert.equal(b.count(LIST), 1);
    assert.equal(b.s().sessionStatus, 'signed_in');
  });

  test('the real 400 for a limit over 200 would be said: the backend still decides the limit', async () => {
    const b = await boot();
    await signIn(b);
    const res = await b.be.fetchImpl('http://localhost:4100/rounds?limit=201', { method: 'GET', headers: { Authorization: 'Bearer t' } });
    assert.equal(res.status, 400);
    const ok = await b.be.fetchImpl('http://localhost:4100/rounds?limit=50', { method: 'GET', headers: { Authorization: 'Bearer t' } });
    assert.equal(ok.status, 200);
  });

  test('403 not_operator from the real requireAccess: this account signs out', async () => {
    const b = await onRound();
    b.hb.control.notOperator = true;
    b.click('history-show');
    await waitFor(() => b.s().sessionStatus === 'signed_out', 'the sign-out');
    assert.equal(b.count(LIST), 1);
  });

  test('the main admin sees the same history', async () => {
    const b = await shown({ session: ADMIN() });
    assert.deepEqual(b.titles(), ['Round 2: Cancelled', 'Round 1: Cancelled']);
    assert.equal(all(b.role('history')).some((e) => e.getAttribute('data-role') === 'history-row-created' && e.textContent === 'Created 19 Nov 2026, 11:00 by You.'), true);
  });

  test('a held answer after a sign-out and another sign-in reaches nothing; account B starts hidden, with empty filters', async () => {
    const b = await shown();
    b.type('history-search', '2');
    const gate = b.be.hold(LIST);
    b.click('history-reload');
    await waitFor(() => b.s().busy[HISTORY_BUSY] === true, 'the reload');
    b.click('logout');
    await waitFor(() => b.s().sessionStatus === 'signed_out', 'the sign-out');
    b.be.state.session = ADMIN();
    await signIn(b);
    b.click('tab-round');
    await waitFor(() => b.role('history-show') !== null, 'account B: the history hidden');
    gate.release();
    await settle(30);
    await pause(20);
    assert.equal(b.s().history, null, 'nothing of account A');
    assert.equal(b.role('history-list'), null);
    b.click('history-show');
    await waitFor(() => b.titles().length === 2, 'account B: the rounds');
    assert.equal(b.role('history-search').value, '');
  });
});
