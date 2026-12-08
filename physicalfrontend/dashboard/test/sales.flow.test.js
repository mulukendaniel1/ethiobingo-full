// Stage S3d-2b: the Sales tab end to end: startDashboard on the fake DOM, the fake backend with the cartela routes
// (fakeCartelaBackend.js) and the sale routes of fakeSalesBackend.js (the backend's own SaleService, errors and answers) and,
// where events matter, the live stream through the real frozen tvStream.js. Selling asks first and sends the exact body once;
// a refusal by the backend ends the attempt; an answer that never arrived is never sent again by itself and is settled by a
// check or a send again with the same request id (the backend's replay); older rounds are read-only and stay picked; a sale set
// aside that the backend records later is announced once by a background check, from whatever round or tab is shown, without
// changing it; no account id reaches the page and no player label reaches a message.
import { afterEach, describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { createTvStream } from '../../tv/tvStream.js';
import { startDashboard } from '../dashboard.js';
import { validateConfig } from '../config.js';
import { saleStateOf } from '../saleActions.js';
import { byRole, fakeDocument, fakeWindow, settle, tags } from './fakeDom.js';
import { fakeBackend, json } from './fakeBackend.js';
import { withCartelas } from './fakeCartelaBackend.js';
import { OTHER_OPERATOR, withSales } from './fakeSalesBackend.js';

const BACKEND = new URL('../../../physicalbackend/src/', import.meta.url);
const { formatCartelaCode } = await import(new URL('domain/cartela.ts', BACKEND).href);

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
const HOSTILE = '<img src=x onerror=alert(1)>';
const SALE_KEY = 'POST /rounds/:id/sales';
const LIST_KEY = 'GET /rounds/:id/sales';
const LATE = /^A sale you set aside was recorded after all/;

function boot(o = {}) {
  const { doc, app } = fakeDocument();
  const be = fakeBackend();
  const cb = withCartelas(be, { registered: o.registered ?? [1, 2, 3, 7, 9, 12], registeredBy: 'u_internal_admin_9' });
  const fs = withSales(be, cb);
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
  const rows = () => role('sale-list')?.childNodes.map((li) => li.textContent) ?? [];
  const said = () => handle.store.get().messages.map((m) => m.text);
  return { doc, app, be, cb, fs, win, handle, role, text, click, messages, rows, said, s: () => handle.store.get(), c: () => saleStateOf(handle.store.get()) };
}
async function signIn(b) {
  byRole(b.app, 'login-email').value = 'operator@physical-local.invalid';
  byRole(b.app, 'login-password').value = 'pw-123';
  byRole(b.app, 'login-form').dispatch('submit');
  await settle();
  await waitFor(() => b.s().overview !== null, 'the overview');
}
const elsewhere = async (be, method, path, body) => be.fetchImpl(`http://localhost:4100${path}`, { method, headers: { Authorization: 'Bearer other' }, ...(body ? { body: JSON.stringify(body) } : {}) });
const newRound = (be) => elsewhere(be, 'POST', '/rounds', { drawMode: 'manual-server' });
const mine = (be, key, id) => be.calls.filter((c) => c.key === key && c.auth !== 'Bearer other' && (id === undefined || c.id === id));
const listShows = (b, roundId) => b.c().list?.roundId === roundId && !b.s().busy['sales-list'];

/** Signed in on the Sales tab with round `rounds` selling (the earlier ones cancelled), and its sales made by another operator. */
async function onTab(o = {}) {
  const b = boot(o);
  const rounds = o.rounds ?? 1;
  for (let i = 1; i <= rounds; i += 1) {
    await newRound(b.be);
    if (i < rounds) b.fs.closeRound(`r_${i}`);
  }
  for (const n of o.sold ?? [9]) await b.fs.sellElsewhere(n, 'Almaz');
  await signIn(b);
  b.click('tab-sales');
  await waitFor(() => listShows(b, `r_${rounds}`) && b.c().rounds !== null, 'the sales list');
  return b;
}
async function sell(b, cartela, label) {
  const c = b.role('sell-cartela');
  const l = b.role('sell-label');
  c.value = cartela;
  c.dispatch('input');
  l.value = label;
  l.dispatch('input');
  b.role('sell-form').dispatch('submit');
  b.click('sell-confirm');
  await settle();
}

describe('the tab', () => {
  test('the live round, its sales with sellers in words, the summary; a sale asks first, sends once and lists it', async () => {
    const b = await onTab();
    assert.deepEqual([b.text('tab-sales'), b.role('tab-sales')?.getAttribute('aria-current')], ['Sales', 'page']);
    assert.equal(b.text('sales-round'), 'Round 1 (Selling cartelas), 10.00 ETB a cartela, the live round.');
    assert.deepEqual(b.rows(), [`${formatCartelaCode(9)} (number 9): Almaz, 10.00 ETB, sold by Another operator at 13:01:00`]);
    await sell(b, '7', `  Abebe   Kebede `);
    await waitFor(() => b.rows().length === 2, 'the new sale listed');
    const posts = mine(b.be, SALE_KEY);
    assert.equal(posts.length, 1);
    assert.deepEqual(Object.keys(posts[0].body), ['cartela', 'playerLabel', 'clientRequestId']);
    assert.deepEqual({ ...posts[0].body, clientRequestId: 'x' }, { cartela: 7, playerLabel: '  Abebe   Kebede ', clientRequestId: 'x' });
    assert.match(posts[0].body.clientRequestId, /^[0-9a-f]{32}$/);
    assert.match(b.rows()[1], /^PB-007-\d \(number 7\): Abebe Kebede, 10\.00 ETB, sold by You at /);
    assert.equal(b.text('sales-summary'), '2 sales, 2 players of 100, 20.00 ETB in all.');
    assert.ok(b.said().includes(`Sold cartela ${formatCartelaCode(7)} (number 7) in round 1.`));
    const page = b.app.textContent;
    const store = JSON.stringify(b.s());
    assert.equal(page.includes(OTHER_OPERATOR) || store.includes(OTHER_OPERATOR), false, 'no account id of a seller');
    assert.equal(store.includes(posts[0].body.clientRequestId), false, 'a settled attempt leaves no request id');
    for (const m of b.said()) assert.equal(/Abebe|Almaz/.test(m), false, m);
  });

  test('a label is shown as text only', async () => {
    const b = await onTab({ sold: [] });
    b.cb.sales.set('r_1', [{ id: 'x1', roundId: 'r_1', cartelaNumber: 3, cartelaCode: formatCartelaCode(3), playerLabel: HOSTILE, priceSantim: 1000, clientRequestId: 'req_hostile_1', soldBy: OTHER_OPERATOR, soldAt: '2026-11-20T10:00:00.000Z' }]);
    b.click('sales-reload');
    await waitFor(() => b.rows().length === 1, 'the list');
    assert.equal(tags(b.app).has('IMG'), false);
    assert.ok(b.rows()[0].includes(HOSTILE));
  });

  test('refusals of the backend end the attempt: already sold (and the list reloads), a label the backend refuses', async () => {
    const b = await onTab();
    await b.fs.sellElsewhere(7, 'Almaz'); // after the list loaded, with no event (no live stream)
    await sell(b, '7', 'Abebe');
    await waitFor(() => b.c().attempt === null && b.rows().length === 2, 'the refusal and the reload');
    assert.ok(b.said().includes(`Not sold: cartela ${formatCartelaCode(7)} (number 7) in round 1 is already sold.`));
    b.be.over[SALE_KEY] = () => json(409, { error: 'round r_1 is not selling', code: 'round_not_selling' });
    await sell(b, '12', 'Abebe');
    await waitFor(() => b.c().attempt === null, 'the refusal');
    assert.ok(b.said().includes('Not sold: round 1 is no longer selling cartelas.'));
    assert.equal(mine(b.be, SALE_KEY).length, 2);
  });

  test('an older round: picked from the list, read-only, kept when the live round changes; Back returns to the live round', async () => {
    const b = await onTab({ rounds: 2, live: true });
    await waitFor(() => b.s().connection === 'live', 'the live stream');
    b.click('round-pick-r_1');
    await waitFor(() => listShows(b, 'r_1'), 'round 1');
    assert.equal(b.text('sales-read-only'), 'An older round is shown: it is read-only.');
    assert.equal(b.role('sell-form'), null);
    b.fs.closeRound('r_2');
    await newRound(b.be);
    await waitFor(() => b.s().overview.overview.liveRound?.round.id === 'r_3', 'round 3 live');
    await settle();
    assert.equal(b.c().list.roundId, 'r_1', 'the picked round stays');
    assert.equal(b.text('sales-live-hint'), 'Round 3 is live.');
    await waitFor(() => b.role('round-pick-r_3') !== null, 'round 3 in the picker (the round list reloads on round events)');
    b.click('sales-back-to-live');
    await waitFor(() => listShows(b, 'r_3'), 'round 3');
    assert.ok(b.role('sell-form'));
  });
});

describe('an answer that never arrived', () => {
  test('lost after the backend recorded it: never sent again by itself; the check finds it by its own request id', async () => {
    const b = await onTab();
    b.be.loseAnswer(SALE_KEY);
    await sell(b, '7', 'Abebe');
    await waitFor(() => b.c().attempt?.state === 'uncertain', 'the uncertain attempt');
    assert.match(b.text('sale-pending-text'), /^Not known whether cartela/);
    assert.equal(b.role('sell-check').disabled, true, 'no second sale while one is unsettled');
    await settle();
    assert.equal(mine(b.be, SALE_KEY).length, 1);
    b.click('sale-check');
    await waitFor(() => b.c().attempt === null, 'settled');
    assert.ok(b.said().includes(`Sold cartela ${formatCartelaCode(7)} (number 7) in round 1: found in the round's sales.`));
    assert.equal(mine(b.be, SALE_KEY).length, 1);
  });

  test('send again: the same body and request id; the backend answers with its replay', async () => {
    const b = await onTab();
    b.be.loseAnswer(SALE_KEY);
    await sell(b, '7', 'Abebe');
    await waitFor(() => b.c().attempt?.state === 'uncertain', 'the uncertain attempt');
    b.click('sale-retry');
    await waitFor(() => b.c().attempt === null, 'settled');
    const [first, again] = mine(b.be, SALE_KEY);
    assert.deepEqual(again.body, first.body);
    assert.equal(again.id, 'r_1');
    assert.ok(b.said().includes(`Already recorded: cartela ${formatCartelaCode(7)} (number 7) in round 1.`));
    assert.equal(b.cb.sales.get('r_1').filter((x) => x.cartelaNumber === 7).length, 1, 'sold once');
  });
});

describe('a sale set aside and recorded later', () => {
  /** In round 4, still selling: the own sale's answer is a 503 with nothing recorded; checked; set aside (and reloaded at once). */
  async function setAsideInRound4(o = {}) {
    const b = await onTab({ rounds: 4, live: true, sold: [3], ...o });
    await waitFor(() => b.s().connection === 'live', 'the live stream');
    const real = b.be.over[SALE_KEY];
    b.be.over[SALE_KEY] = () => json(503, { error: 'The database is busy.', code: 'database_busy' }); // nothing recorded
    await sell(b, '12', 'Abebe Kebede');
    await waitFor(() => b.c().attempt?.state === 'uncertain', 'the uncertain attempt');
    b.be.over[SALE_KEY] = real;
    b.click('sale-check');
    await waitFor(() => b.c().attempt?.state === 'not_found', 'checked: not there');
    await waitFor(() => !b.s().busy['sales-list'], 'the reload after the check');
    const before = mine(b.be, LIST_KEY, 'r_4').length;
    b.click('sale-set-aside');
    assert.equal(b.c().discarded.length, 1, 'kept before its load');
    await waitFor(() => mine(b.be, LIST_KEY, 'r_4').length === before + 1 && !b.s().busy['sales-list'], 'the immediate reload');
    assert.equal(b.said().some((m) => LATE.test(m)), false, 'nothing recorded yet');
    return { b, body: mine(b.be, SALE_KEY)[0].body };
  }

  test('committed while round 4 still sells; round 4 closes; round 7 shown; the delayed sales.changed: one background load of round 4, one notice, round 7 unchanged', async () => {
    const { b, body } = await setAsideInRound4();
    // the backend records the same request now, while round 4 is still selling; its event is held back
    assert.equal(b.be.state.rounds.get('r_4').state, 'selling');
    b.fs.holdEvents = true;
    const r = await b.fs.commitAs(b.be.state.session.userId, 'r_4', body);
    assert.equal(r.replayed, false);
    b.fs.holdEvents = false;
    // round 4 closes; rounds 5 and 6 come and go; round 7 is live and shown
    b.fs.closeRound('r_4');
    for (const n of [5, 6]) {
      await newRound(b.be);
      b.fs.closeRound(`r_${n}`);
    }
    await newRound(b.be);
    await waitFor(() => listShows(b, 'r_7') && b.s().overview.overview.liveRound?.round.id === 'r_7', 'round 7 shown');
    await settle();
    assert.equal(b.said().some((m) => LATE.test(m)), false, 'no notice before the event');
    const shown = { selection: b.c().selection, list: b.c().list, line: b.text('sales-round'), summary: b.text('sales-summary'), rows: b.rows() };
    const r4 = mine(b.be, LIST_KEY, 'r_4').length;
    // the delayed sales.changed of round 4
    b.fs.deliverHeld();
    await waitFor(() => b.said().some((m) => LATE.test(m)), 'the notice');
    await settle();
    assert.equal(mine(b.be, LIST_KEY, 'r_4').length, r4 + 1, 'one background load of round 4');
    assert.deepEqual(b.said().filter((m) => LATE.test(m)), [`A sale you set aside was recorded after all: cartela ${formatCartelaCode(12)} (number 12) in round 4.`]);
    assert.deepEqual({ selection: b.c().selection, list: b.c().list, line: b.text('sales-round'), summary: b.text('sales-summary'), rows: b.rows() }, shown, 'round 7 as it was');
    // a later sale in round 7 and its event: round 7 reloads; nothing more is loaded for round 4, nothing more is said
    await b.fs.sellElsewhere(9, 'Almaz');
    await waitFor(() => b.rows().length === 1, 'the round 7 reload');
    await settle();
    assert.equal(mine(b.be, LIST_KEY, 'r_4').length, r4 + 1);
    assert.equal(b.said().filter((m) => LATE.test(m)).length, 1);
    for (const m of b.said()) assert.equal(/Abebe|u1\b/.test(m), false, m);
  });

  test('on another tab too: the background check runs from the Cartelas tab', async () => {
    const { b, body } = await setAsideInRound4();
    b.fs.holdEvents = true;
    await b.fs.commitAs(b.be.state.session.userId, 'r_4', body);
    b.fs.holdEvents = false;
    b.click('tab-cartelas');
    await settle();
    b.fs.deliverHeld();
    await waitFor(() => b.said().some((m) => LATE.test(m)), 'the notice');
    assert.equal(b.said().filter((m) => LATE.test(m)).length, 1);
  });

  test('a sign-out forgets the sales set aside: nothing is checked or said for the next session', async () => {
    const { b, body } = await setAsideInRound4();
    b.click('logout');
    await waitFor(() => b.s().sessionStatus !== 'signed_in', 'signed out');
    assert.equal(b.c().discarded.length, 0);
    await b.fs.commitAs(b.be.state.session.userId, 'r_4', body);
    await signIn(b);
    await waitFor(() => b.s().connection === 'live', 'the live stream');
    const r4 = mine(b.be, LIST_KEY, 'r_4').length;
    b.fs.pushSalesChanged('r_4');
    await pause(50);
    assert.equal(mine(b.be, LIST_KEY, 'r_4').length, r4);
    assert.equal(b.said().some((m) => LATE.test(m)), false);
  });
});
