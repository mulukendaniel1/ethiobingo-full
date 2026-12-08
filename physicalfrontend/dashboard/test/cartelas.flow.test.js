// Stage S3d-2a: the Cartelas tab end to end: startDashboard on the fake DOM, the fake backend with the cartela routes of
// test/fakeCartelaBackend.js (the backend's own parser, rules, errors and answers) and, where events matter, the live stream
// through the real frozen tvStream.js. The tab loads the list and the live round's sold numbers; search and filters;
// registration asks first, sends the checked list once and says success only after the cartela list shows it; refusals are
// all or nothing; an answer that never arrived stays pending and is never sent again by itself; sales events reload the sold
// numbers on this tab only; a sign-out drops late answers; no account id or player label reaches the store or the page.
// P5-B1: the tab loads GET /decks and names the active deck; with no active deck a registration is refused (no_active_deck). A main
// admin creates a deck and activates it between rounds from the deck panel (dashboard.js gives it its two handlers); an operator
// never sees the panel. Each attempt sends a new clientRequestId; an answer that never arrived is repeated with the same id.
import { afterEach, describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { createTvStream } from '../../tv/tvStream.js';
import { startDashboard } from '../dashboard.js';
import { validateConfig } from '../config.js';
import { REGISTER_BUSY } from '../cartelaActions.js';
import { all, byRole, fakeDocument, fakeWindow, settle, tags, texts } from './fakeDom.js';
import { MAIN_ADMIN_ACTIONS, TOKEN_A, fakeBackend, sessionInfo } from './fakeBackend.js';
import { DECK_PIN, withCartelas } from './fakeCartelaBackend.js';

const BACKEND = new URL('../../../physicalbackend/src/', import.meta.url);
const { CartelaValidationError } = await import(new URL('services/cartelaService.ts', BACKEND).href);
const { formatCartelaCode } = await import(new URL('domain/cartela.ts', BACKEND).href);
const { forbidden } = await import(new URL('http/errors.ts', BACKEND).href);
const { registrationError } = await import(new URL('routes/cartelas.ts', BACKEND).href);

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
const SECRET_LABEL = `Almaz Secret ${HOSTILE}`;

function boot(o = {}) {
  const { doc, app } = fakeDocument();
  const be = fakeBackend(o.session ? { session: o.session } : {});
  const cb = withCartelas(be, { registered: o.registered ?? [1, 2, 3, 10], registeredBy: 'u_internal_admin_9', ...(o.decks === false ? { decks: false } : {}) });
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
  const rows = () => role('cartela-list')?.childNodes.map((li) => li.textContent) ?? [];
  return { doc, app, be, cb, win, handle, role, text, click, messages, rows, s: () => handle.store.get() };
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

/** Signed in on the Cartelas tab, with a selling round and its sales made elsewhere. */
async function onTab(o = {}) {
  const b = boot(o);
  if (o.round !== false) { // before signing in, so the first overview shows the round
    await elsewhere(b.be, 'POST', '/rounds', { drawMode: 'manual-server' });
    for (const n of o.sold ?? [2]) b.cb.sellElsewhere(n, SECRET_LABEL);
  }
  await signIn(b);
  b.click('tab-cartelas');
  await waitFor(() => b.s().cartelas?.list != null && b.rows().length > 0 && !/loading/.test(b.rows().join()), 'the cartela list');
  return b;
}
async function register(b, list) {
  const input = b.role('register-list');
  input.value = list;
  input.dispatch('input');
  b.role('register-form').dispatch('submit');
  assert.ok(b.role('register-question'), 'asked first');
  b.click('register-confirm');
  await settle();
}
const noSecrets = (b) => {
  const store = JSON.stringify(b.s());
  for (const x of ['u_internal_admin_9', 'u_other_operator', 'Almaz Secret', 'req_r_', 'soldBy', 'registeredBy', 'playerLabel']) assert.equal(store.includes(x), false, `store: ${x}`);
  for (const t of texts(b.app)) assert.doesNotMatch(t, /u_internal_admin_9|u_other_operator|Almaz Secret|onerror/, 'page');
  assert.equal(tags(b.app).has('IMG'), false);
};

describe('the Cartelas tab', () => {
  test('opening it loads the list and the live round sold numbers: the exact requests, the token only in the header', async () => {
    const b = await onTab();
    assert.deepEqual([b.text('tab-cartelas'), b.role('tab-cartelas')?.getAttribute('aria-current')], ['Cartelas', 'page']);
    assert.equal(b.role('overview') === null, true);
    assert.equal(b.text('cartelas-summary'), '4 of 400 cartelas registered.');
    await waitFor(() => /1 cartela sold/.test(b.text('cartelas-round') ?? ''), 'sold numbers');
    assert.equal(b.text('cartelas-round'), 'Sale status is for round 1 (Selling cartelas): 1 cartela sold.');
    assert.deepEqual(b.rows(), [1, 2, 3, 10].map((n) => `${formatCartelaCode(n)} (number ${n}): ${n === 2 ? 'Sold in this round' : 'Not sold in this round'}`));
    const lists = mine(b.be, 'GET /cartelas');
    const sales = mine(b.be, 'GET /rounds/:id/sales');
    assert.equal(lists.length, 1);
    assert.equal(sales.length, 1);
    assert.equal(sales[0].path, '/rounds/r_1/sales');
    for (const c of [...lists, ...sales]) {
      assert.equal(c.auth, `Bearer ${TOKEN_A}`);
      assert.equal(c.url.includes(TOKEN_A), false);
    }
    assert.equal(mine(b.be, 'POST /cartelas').length, 0, 'opening registers nothing');
    noSecrets(b);
  });

  test('search and filters on the real list; no live round: nothing is sold and no sales request', async () => {
    const b = await onTab({ sold: [2, 10] });
    await waitFor(() => /2 cartelas sold/.test(b.text('cartelas-round') ?? ''), 'sold numbers');
    b.click('filter-sold');
    assert.deepEqual(b.rows().map((r) => r.split(' ')[0]), [formatCartelaCode(2), formatCartelaCode(10)]);
    b.click('filter-available');
    assert.deepEqual(b.rows().map((r) => r.split(' ')[0]), [formatCartelaCode(1), formatCartelaCode(3)]);
    b.click('filter-unregistered');
    assert.equal(b.text('unregistered-list'), '4-9, 11-400');
    b.click('filter-all');
    const s = b.role('cartela-search');
    s.value = formatCartelaCode(10).toLowerCase();
    s.dispatch('input');
    assert.deepEqual(b.rows(), [`${formatCartelaCode(10)} (number 10): Sold in this round`]);

    const c = await onTab({ round: false });
    assert.equal(c.text('cartelas-round'), 'No live round: no cartela is sold now.');
    assert.deepEqual(c.rows().map((r) => r.split(': ')[1]), ['Registered', 'Registered', 'Registered', 'Registered']);
    assert.equal(mine(c.be, 'GET /rounds/:id/sales').length, 0);
  });

  test('without cartela.view the tab says so and requests nothing it cannot show', async () => {
    const b = boot();
    b.be.state.session = { ...b.be.state.session, actions: b.be.state.session.actions.filter((a) => a !== 'cartela.view' && a !== 'cartela.register') };
    await signIn(b);
    b.click('tab-cartelas');
    await settle();
    assert.equal(b.text('cartelas-denied'), 'This account cannot view cartelas.');
    assert.equal(b.role('register-form'), null);
  });
});

describe('registering', () => {
  test('asked first; the checked list sent once in the list form; success only after the reloaded list shows it', async () => {
    const b = await onTab();
    const gate = b.be.hold('GET /cartelas');
    await register(b, '35, 20-22');
    await waitFor(() => mine(b.be, 'POST /cartelas').length === 1, 'the POST');
    const post = mine(b.be, 'POST /cartelas')[0];
    assert.deepEqual(post.body, { list: '20-22, 35' });
    assert.equal(post.auth, `Bearer ${TOKEN_A}`);
    await waitFor(() => b.s().cartelas.pending?.state === 'checking', 'checking the list');
    assert.doesNotMatch(b.messages(), /Registered/, 'no success before the list confirms it');
    assert.equal(b.text('register-pending-text'), 'Checking the cartela list for 20-22, 35…');
    gate.release();
    await waitFor(() => /Registered 4 cartelas: 20-22, 35\./.test(b.messages()), 'success');
    assert.equal(b.s().cartelas.pending, null);
    assert.equal(b.text('cartelas-summary'), '8 of 400 cartelas registered.');
    assert.equal(b.role('register-list').value, '');
    assert.deepEqual([...b.cb.cartelas.keys()].sort((x, y) => x - y), [1, 2, 3, 10, 20, 21, 22, 35]);
    assert.equal(mine(b.be, 'POST /cartelas').length, 1);
    noSecrets(b);
  });

  test('409: all or nothing, the refused numbers named, the list reloaded; nothing registered', async () => {
    const b = await onTab();
    b.cb.registerElsewhere([30]);
    await register(b, '29-31');
    await waitFor(() => /Already registered: 30\. Nothing was registered\./.test(b.messages()), 'refused');
    assert.equal(b.cb.cartelas.has(29), false);
    assert.equal(b.cb.cartelas.has(31), false);
    await waitFor(() => b.text('cartelas-summary') === '5 of 400 cartelas registered.', 'the list reloaded');
    assert.equal(b.s().cartelas.pending, null);
    assert.equal(b.role('register-list').value, '29-31', 'kept to correct it');
    assert.equal(mine(b.be, 'POST /cartelas').length, 1);
  });

  test('400 from the backend: its message, nothing registered, no reload; a bad list is refused before anything is sent', async () => {
    const b = await onTab();
    b.be.over['POST /cartelas'] = () => registrationError(new CartelaValidationError([{ index: null, input: 'x', reason: 'list_piece' }]));
    await register(b, '50');
    // api.js (frozen) keeps refused items only with a numeric index; the list form's are index null, so the backend's own
    // message is shown (it says nothing was registered)
    await waitFor(() => /Register: 1 invalid cartela input\(s\): nothing was registered/.test(b.messages()), '400');
    assert.equal(b.cb.cartelas.has(50), false);
    const lists = mine(b.be, 'GET /cartelas').length;
    await pause(20);
    assert.equal(mine(b.be, 'GET /cartelas').length, lists);
    const input = b.role('register-list');
    input.value = '0, 3-1';
    input.dispatch('input');
    b.role('register-form').dispatch('submit');
    assert.match(b.text('register-error'), /Not a cartela number or range from 1 to 400: "0", "3-1"/);
    assert.equal(b.role('register-question'), null);
    assert.equal(mine(b.be, 'POST /cartelas').length, 1);
  });

  test('the answer is lost after the backend registered: may or may not, then confirmed by the list; sent once', async () => {
    const b = await onTab();
    b.be.loseAnswer('POST /cartelas');
    await register(b, '40-41');
    await waitFor(() => /All 2 cartelas of 40-41 are registered, as the cartela list now shows\./.test(b.messages()), 'confirmed');
    assert.match(b.messages(), /may or may not have been recorded/);
    assert.equal(mine(b.be, 'POST /cartelas').length, 1);
    assert.equal(b.s().cartelas.pending, null);
  });

  test('a 5xx that registered nothing: kept pending, never sent again by itself; check again, then send again on click', async () => {
    const b = await onTab();
    const real = b.be.over['POST /cartelas'];
    b.be.over['POST /cartelas'] = () => { throw new Error('database went away'); };
    await register(b, '60');
    await waitFor(() => b.s().cartelas.pending?.state === 'unconfirmed', 'unconfirmed');
    assert.match(b.messages(), /may or may not have been recorded/);
    assert.match(b.messages(), /does not show 60: it may not have been registered/);
    assert.equal(b.text('register-pending-text'), 'Not confirmed: 60 (1 cartela). Nothing is sent again by itself.');
    assert.equal(b.role('register-list').disabled, true, 'no new registration while one is pending');
    await pause(50);
    assert.equal(mine(b.be, 'POST /cartelas').length, 1, 'no automatic resubmit');
    const lists = mine(b.be, 'GET /cartelas').length;
    b.click('register-check-again');
    await waitFor(() => mine(b.be, 'GET /cartelas').length === lists + 1 && b.s().busy[REGISTER_BUSY] !== true, 'checked');
    assert.equal(mine(b.be, 'POST /cartelas').length, 1, 'checking sends nothing');
    assert.equal(b.s().cartelas.pending?.state, 'unconfirmed');
    b.be.over['POST /cartelas'] = real;
    b.click('register-send-again');
    await waitFor(() => /Registered 1 cartela: 60\./.test(b.messages()), 'registered on the second click');
    assert.deepEqual(mine(b.be, 'POST /cartelas').map((c) => c.body), [{ list: '60' }, { list: '60' }]);
    assert.equal(b.cb.cartelas.has(60), true);
  });

  test('lost answer and an unreadable list: send again gets 409 for the same list, which the list then confirms; or set aside', async () => {
    const b = await onTab();
    b.be.loseAnswer('POST /cartelas');
    b.be.loseAnswer('GET /cartelas');
    await register(b, '70');
    await waitFor(() => b.s().cartelas.pending?.state === 'unconfirmed', 'unconfirmed');
    assert.match(b.messages(), /could not be loaded to confirm the registration of 70/);
    b.click('register-send-again');
    await waitFor(() => /All 1 cartela of 70 are registered/.test(b.messages()), 'confirmed by the list');
    assert.equal(mine(b.be, 'POST /cartelas').length, 2);
    assert.equal(b.cb.cartelas.size, 5);

    const c = await onTab();
    c.be.over['POST /cartelas'] = () => { throw new Error('down'); };
    await register(c, '80');
    await waitFor(() => c.s().cartelas.pending?.state === 'unconfirmed', 'unconfirmed');
    c.click('register-set-aside');
    assert.equal(c.s().cartelas.pending, null);
    assert.match(c.messages(), /Set aside: 80\./);
    assert.equal(c.role('register-list').disabled, false);
    await pause(30);
    assert.equal(mine(c.be, 'POST /cartelas').length, 1);
  });

  test('signed out while registering: the late answer shows nothing and checks nothing; the next session has no pending registration', async () => {
    const b = await onTab();
    const gate = b.be.hold('POST /cartelas');
    await register(b, '90');
    b.click('logout');
    await waitFor(() => b.role('login-form') !== null, 'signed out');
    await signIn(b);
    const lists = b.be.count('GET /cartelas');
    gate.release();
    await pause(40);
    assert.doesNotMatch(b.messages(), /Registered|may or may not|90/);
    assert.equal(b.be.count('GET /cartelas'), lists, 'no check for the old session');
    assert.equal(b.s().cartelas, null);
    b.click('tab-cartelas');
    await waitFor(() => b.s().cartelas?.list != null && b.s().busy.cartelas !== true, 'the list');
    assert.equal(b.s().cartelas.list.some((x) => x.number === 90), b.cb.cartelas.has(90), 'the list shows what the backend did');
    assert.equal(b.s().cartelas.pending, null);
    assert.equal(b.role('register-list').value, '');
    assert.equal(b.role('register-list').disabled, false);
  });

  test('403 not_operator on a registration: signed out with the allowlist message (S3d-0)', async () => {
    const b = await onTab();
    b.be.over['POST /cartelas'] = () => forbidden('not_operator', 'This account is not a physical bingo operator');
    await register(b, '95');
    await waitFor(() => /not on the operator allowlist/.test(b.messages()), 'the allowlist message');
    assert.ok(b.role('login-form'));
  });
});

describe('live updates', () => {
  test('a sale elsewhere reloads the sold numbers on the Cartelas tab only; labels never reach the page', async () => {
    const b = await onTab({ live: true });
    await waitFor(() => b.s().connection === 'live', 'live');
    await waitFor(() => /1 cartela sold/.test(b.text('cartelas-round') ?? ''), 'sold numbers');
    b.cb.sellElsewhere(3, SECRET_LABEL);
    await waitFor(() => b.rows()[2] === `${formatCartelaCode(3)} (number 3): Sold in this round`, 'reloaded by the event');
    noSecrets(b);
    b.click('tab-overview');
    await settle();
    const before = mine(b.be, 'GET /rounds/:id/sales').length;
    b.cb.sellElsewhere(10, SECRET_LABEL);
    await waitFor(() => b.s().overview.overview.liveRound.saleCount === 3, 'the overview reloaded');
    await pause(40);
    assert.equal(mine(b.be, 'GET /rounds/:id/sales').length, before, 'not loaded off the Cartelas tab');
    b.click('tab-cartelas');
    await waitFor(() => b.rows()[3] === `${formatCartelaCode(10)} (number 10): Sold in this round`, 'opening the tab loads it');
    noSecrets(b);
  });

  test('a round created elsewhere while the tab is open: the sold numbers follow the new round; registering sends no event', async () => {
    const b = await onTab({ live: true, round: false });
    await waitFor(() => b.s().connection === 'live', 'live');
    await elsewhere(b.be, 'POST', '/rounds', { drawMode: 'manual-server' });
    await waitFor(() => b.s().cartelas.sold?.roundId === 'r_1', 'the new round sold numbers');
    assert.equal(b.text('cartelas-round'), 'Sale status is for round 1 (Selling cartelas): 0 cartelas sold.');
    assert.equal(mine(b.be, 'GET /rounds/:id/sales')[0].path, '/rounds/r_1/sales');
    await elsewhere(b.be, 'POST', '/cartelas', { list: '200' });
    await pause(40);
    assert.equal(b.text('cartelas-summary'), '4 of 400 cartelas registered.', 'another operator registration appears after a reload');
    b.click('cartelas-reload');
    await waitFor(() => b.text('cartelas-summary') === '5 of 400 cartelas registered.', 'after Reload the board');
  });

  test('every button on the tab is text; none offers to unregister, delete, void, refund or sell', async () => {
    const b = await onTab();
    for (const btn of all(b.app).filter((e) => e.tagName === 'BUTTON')) assert.doesNotMatch(btn.textContent, /unregister|delete|void|refund|\bsell\b/i, btn.textContent);
  });
});

describe('the Cartelas tab with card decks (P5-B1)', () => {
  test('opening it loads GET /decks once and names the active deck; the token only in the header', async () => {
    const b = await onTab();
    await waitFor(() => /^Active deck/.test(b.text('cartelas-deck') ?? ''), 'the deck label');
    assert.equal(b.text('cartelas-deck'), 'Active deck: D1 (400 cards). Cartelas are registered into it.');
    const calls = mine(b.be, 'GET /decks');
    assert.equal(calls.length, 1);
    assert.equal(calls[0].auth, `Bearer ${TOKEN_A}`);
    assert.equal(calls[0].url.includes(TOKEN_A), false);
  });

  test('no active deck: the tab says so, and a registration is refused with no_active_deck; nothing is registered', async () => {
    const b = boot({ decks: false });
    await signIn(b);
    b.click('tab-cartelas');
    await waitFor(() => /^No deck is active/.test(b.text('cartelas-deck') ?? '') && b.s().cartelas?.list != null, 'the no-deck label');
    assert.equal(b.text('cartelas-summary'), '0 of 400 cartelas registered.');
    await register(b, '5');
    await waitFor(() => /No deck is active: the main admin must activate a deck/.test(b.messages()), 'the refusal');
    assert.equal(b.cb.cartelas.has(5), false);
    assert.equal(b.s().cartelas.pending, null);
  });

  test('an operator never sees the deck panel and sends no deck command', async () => {
    const b = await onTab();
    await waitFor(() => /^Active deck/.test(b.text('cartelas-deck') ?? ''), 'the deck label');
    for (const r of ['deck-card', 'deck-create', 'deck-activate', 'deck-pin']) assert.equal(b.role(r), null, r);
    assert.equal(mine(b.be, 'POST /decks').length, 0);
  });

  const MAIN = () => sessionInfo({ isMainAdmin: true, role: 'main_admin', actions: [...MAIN_ADMIN_ACTIONS] });
  const typePin = (b, pin) => { b.role('deck-pin').value = pin; };

  test('a main admin creates D2 and activates it with no live round: new ids, the PIN in the body only, D1 retired, cartelas of D2', async () => {
    assert.equal(MAIN_ADMIN_ACTIONS.includes('card.deck.manage'), true);
    const b = await onTab({ session: MAIN(), round: false });
    await waitFor(() => b.role('deck-card') !== null && /^Active deck: D1/.test(b.text('cartelas-deck') ?? ''), 'the deck panel');
    assert.equal(b.role('deck-activate').disabled, true, 'no deck waits to be activated');
    typePin(b, DECK_PIN);
    b.click('deck-create');
    await waitFor(() => /Deck D2 of 400 cards created/.test(b.messages()), 'created');
    assert.equal(b.role('deck-pin').value, '', 'the PIN field is emptied');
    await waitFor(() => b.role('deck-list').childNodes.length === 2, 'the deck list');
    assert.deepEqual(b.role('deck-list').childNodes.map((li) => li.textContent), ['D2: waiting to be activated, 400 cards', 'D1: active, 400 cards']);
    assert.equal(b.role('deck-create').disabled, true, 'one pending deck at a time');
    assert.equal(b.text('deck-activate'), 'Activate D2');
    typePin(b, DECK_PIN);
    b.click('deck-activate');
    await waitFor(() => /Deck D2 is active/.test(b.messages()), 'activated');
    await waitFor(() => /^Active deck: D2/.test(b.text('cartelas-deck') ?? '') && b.text('cartelas-summary') === '0 of 400 cartelas registered.', 'the cartelas of D2');
    const creates = mine(b.be, 'POST /decks');
    const activations = mine(b.be, 'POST /decks/2/activate');
    assert.deepEqual([creates.length, activations.length], [1, 1]);
    assert.deepEqual(Object.keys(creates[0].body), ['clientRequestId', 'pin']);
    assert.match(creates[0].body.clientRequestId, /^[0-9a-f]{32}$/);
    assert.notEqual(creates[0].body.clientRequestId, activations[0].body.clientRequestId);
    assert.equal(creates[0].auth, `Bearer ${TOKEN_A}`);
    assert.equal(JSON.stringify(b.s()).includes(DECK_PIN), false, 'the PIN is never kept');
    for (const t of texts(b.app)) assert.equal(t.includes(DECK_PIN), false, 'the PIN is never shown');
    assert.deepEqual(b.cb.decks.list.map((d) => [d.id, d.status]), [[1, 'retired'], [2, 'active']]);
    await register(b, '1-3');
    await waitFor(() => /Registered 3 cartelas: 1-3/.test(b.messages()), 'registered into D2');
    noSecrets(b);
  });

  test('a wrong PIN: refused with its words, nothing created; while a round is live the activation is not offered', async () => {
    const b = await onTab({ session: MAIN() });
    await waitFor(() => b.role('deck-card') !== null, 'the deck panel');
    typePin(b, '000001');
    b.click('deck-create');
    await waitFor(() => /Create a deck: Wrong PIN\. Nothing changed\./.test(b.messages()), 'refused');
    assert.equal(b.cb.decks.list.length, 1);
    typePin(b, DECK_PIN);
    b.click('deck-create');
    await waitFor(() => b.cb.decks.list.length === 2 && b.text('deck-activate') === 'Activate D2', 'created');
    assert.equal(b.role('deck-activate').disabled, true, 'a round is live');
    assert.equal(b.text('deck-status'), 'D2 can be activated once no round is live.');
    assert.equal(mine(b.be, 'POST /decks/2/activate').length, 0);
  });

  test('an answer that never arrived: the next click repeats the same request id and the backend replays it; one deck', async () => {
    const b = await onTab({ session: MAIN(), round: false });
    await waitFor(() => b.role('deck-card') !== null, 'the deck panel');
    b.be.loseAnswer('POST /decks');
    typePin(b, DECK_PIN);
    b.click('deck-create');
    await waitFor(() => /the outcome is not known/.test(b.messages()), 'outcome unknown');
    await waitFor(() => /^The outcome of the last creation is not known/.test(b.text('deck-status') ?? ''), 'the panel says so');
    assert.equal(b.cb.decks.list.length, 2, 'the backend made the deck');
    typePin(b, DECK_PIN);
    b.click('deck-create');
    await waitFor(() => /Deck D2 of 400 cards created/.test(b.messages()), 'replayed');
    const creates = mine(b.be, 'POST /decks');
    assert.equal(creates.length, 2);
    assert.equal(creates[1].body.clientRequestId, creates[0].body.clientRequestId, 'the same request id');
    assert.equal(b.cb.decks.list.length, 2, 'no second deck');
  });

  test('an activation whose answer never arrived: the deck list shows it active, so it is reported as done and "do it again" is never shown', async () => {
    const b = await onTab({ session: MAIN(), round: false });
    await waitFor(() => b.role('deck-card') !== null, 'the deck panel');
    typePin(b, DECK_PIN);
    b.click('deck-create');
    await waitFor(() => b.text('deck-activate') === 'Activate D2' && b.role('deck-activate').disabled === false, 'created');
    b.be.loseAnswer('POST /decks/2/activate');
    typePin(b, DECK_PIN);
    b.click('deck-activate');
    await waitFor(() => /Deck D2 is the active deck now, as the deck list shows/.test(b.messages()), 'reported as done');
    assert.doesNotMatch(b.messages(), /Do it again|not known/);
    assert.doesNotMatch(b.text('deck-status') ?? '', /Do it again|not known/);
    assert.equal(mine(b.be, 'POST /decks/2/activate').length, 1, 'nothing sent again');
    assert.equal(b.cb.decks.activeDeckId, 2);
    noSecrets(b);
  });

  test('a live round that ends reloads the decks and the cartelas (a deck may be activated between rounds)', async () => {
    const b = await onTab();
    await waitFor(() => mine(b.be, 'GET /decks').length === 1, 'the first deck load');
    const lists = mine(b.be, 'GET /cartelas').length;
    b.be.state.rounds.get(b.be.state.live).state = 'cancelled'; // the round ends elsewhere (fakeBackend has no cancel route)
    b.be.state.live = null;
    b.click('cartelas-reload');
    await waitFor(() => /No live round/.test(b.text('cartelas-round') ?? ''), 'the round ended');
    await waitFor(() => mine(b.be, 'GET /decks').length >= 3, 'decks reloaded by Reload and by the round change');
    assert.ok(mine(b.be, 'GET /cartelas').length >= lists + 2);
    noSecrets(b);
  });
});
