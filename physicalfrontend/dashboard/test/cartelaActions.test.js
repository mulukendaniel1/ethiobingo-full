// Stage S3d-2a: cartelaActions.js against a controllable fake api and the real store. What is kept (numbers and codes; sold
// numbers without labels; never who registered or sold); registration one at a time, success only after a cartela list loaded
// after the answer shows every number; an answer that never arrived stays pending in memory and is never sent again by itself;
// a definite refusal ends the attempt; a reset drops every late answer.
// P5-B1: the decks are loaded with the cartelas and again when the live round changes; create and activate pass the PIN through,
// get a new request id per attempt, and reuse it only after an attempt whose outcome is not known.
import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { createStore } from '../store.js';
import { CARTELAS_BUSY, DECKS_BUSY, DECK_BUSY, REGISTER_BUSY, SOLD_BUSY, cartelaStateOf, deckMessage, makeCartelaActions, outcomeUnknown, registrationMessage } from '../cartelaActions.js';

const settle = async (n = 10) => { for (let i = 0; i < n; i += 1) await new Promise((r) => setImmediate(r)); };
const err = (code, status, message = `server says ${code}`, details = {}) => Object.assign(new Error(message), { code, status, details });

const ROUND = (o = {}) => ({ id: 'r_1', roundNumber: 1, state: 'selling', drawMode: 'manual-server', priceSantim: 1000, winnersBp: 8000, operatorBp: 1000, playerLimit: 100, orderCommitment: null, createdAt: 'x', createdBy: 'u1', startedAt: null, endedAt: null, cancelReason: null, version: 1, ...o });
const overview = (round) => ({
  overview: {
    generatedAt: 'x', day: { date: 'd', timeZone: 'Africa/Addis_Ababa', from: 'a', to: 'b' }, cartelas: { registered: 1, max: 400 },
    liveRound: round === null ? null : { round, drawCount: 0, remaining: 75, lastDraw: null, saleCount: 2, playerCount: 2, poolSantim: 2000 },
    today: { roundsCreated: 1, roundsStarted: 0, roundsCancelled: 0, saleCount: 2, salesSantim: 2000, cancelledSaleCount: 0, cancelledSalesSantim: 0 },
  },
  lastFive: [],
});
const CODE = (n) => `PB-${String(n).padStart(3, '0')}-0`;
const cartelasAnswer = (nums) => ({ count: nums.length, cartelas: nums.map((n) => ({ number: n, code: CODE(n), registeredAt: '2026-11-20T10:00:00.000Z', registeredBy: 'u_internal_42' })) });
const salesAnswer = (roundId, nums) => ({ roundId, saleCount: nums.length, playerCount: nums.length, sales: nums.map((n, i) => ({ id: `s${i}`, cartelaNumber: n, cartelaCode: CODE(n), playerLabel: `Player Secret ${i}`, priceSantim: 1000, clientRequestId: `req_00000${i}`, soldBy: 'u_internal_7', soldAt: 'x' })) });

/** Every api call stays pending until the test answers it. */
function fakeApi() {
  const pending = [];
  const sent = [];
  const api = {};
  for (const m of ['cartelas', 'sales', 'registerCartelas', 'decks', 'createDeck', 'activateDeck']) {
    api[m] = (...args) => new Promise((resolve, reject) => {
      pending.push({ m, args: args.slice(0, -1), resolve, reject });
      sent.push({ m, args: args.slice(0, -1) });
    });
  }
  const take = (m) => {
    const i = pending.findIndex((p) => p.m === m);
    assert.ok(i >= 0, `a pending ${m} call`);
    return pending.splice(i, 1)[0];
  };
  return { api, pending, sent, take, count: (m) => sent.filter((p) => p.m === m).length };
}

function setup(o = {}) {
  const f = fakeApi();
  const store = createStore();
  store.set({ sessionStatus: 'signed_in', overview: o.overview === undefined ? overview(ROUND()) : o.overview });
  const said = [];
  let notAllowed = 0;
  let reloads = 0;
  let ids = 0;
  const actions = makeCartelaActions({ api: f.api, store, say: (kind, text) => said.push({ kind, text }), notAllowed: () => { notAllowed += 1; }, reloadOverview: async () => { reloads += 1; }, newRequestId: () => `req-deck-${(ids += 1)}` });
  return { ...f, store, actions, said, c: () => cartelaStateOf(store.get()), busy: (k) => store.get().busy[k] === true, notAllowedCount: () => notAllowed, reloadCount: () => reloads };
}

describe('what is kept', () => {
  test('the cartela list: number and code only, ascending; who registered it is never kept', async () => {
    const t = setup();
    const p = t.actions.loadCartelas();
    assert.equal(t.busy(CARTELAS_BUSY), true);
    t.take('cartelas').resolve(cartelasAnswer([9, 2, 5]));
    assert.equal(await p, true);
    assert.deepEqual(t.c().list, [{ number: 2, code: CODE(2) }, { number: 5, code: CODE(5) }, { number: 9, code: CODE(9) }]);
    assert.equal(JSON.stringify(t.store.get()).includes('u_internal_42'), false);
    assert.equal(t.busy(CARTELAS_BUSY), false);
  });

  test('the sold cartelas of the live round: the numbers only; player labels and sellers never reach the store', async () => {
    const t = setup();
    const p = t.actions.loadSold();
    const call = t.take('sales');
    assert.deepEqual(call.args, ['r_1']);
    call.resolve(salesAnswer('r_1', [4, 8]));
    assert.equal(await p, true);
    assert.deepEqual(t.c().sold, { roundId: 'r_1', numbers: [4, 8] });
    const all = JSON.stringify(t.store.get());
    for (const secret of ['Player Secret', 'u_internal_7', 'req_0000']) assert.equal(all.includes(secret), false, secret);
  });

  test('no live round: no sold cartelas and no request; an older load cannot overwrite the newer answer nor keep the busy flag', async () => {
    const t = setup();
    const old = t.actions.loadSold();
    assert.equal(t.busy(SOLD_BUSY), true);
    t.store.set({ overview: overview(null) });
    assert.equal(await t.actions.loadSold(), true);
    assert.equal(t.c().sold, null);
    assert.equal(t.busy(SOLD_BUSY), false);
    t.take('sales').resolve(salesAnswer('r_1', [4]));
    assert.equal(await old, false);
    assert.equal(t.c().sold, null);
    assert.equal(t.count('sales'), 1);

    const u = setup();
    const p = u.actions.loadSold();
    u.take('sales').resolve(salesAnswer('r_1', [4]));
    await p;
    assert.deepEqual(u.c().sold, { roundId: 'r_1', numbers: [4] });
    u.store.set({ overview: overview(null) });
    await u.actions.loadSold();
    assert.equal(u.c().sold, null, 'the round ended: its sold numbers are dropped');
  });

  test('loads: not_operator signs out; quiet codes say nothing; other failures say so', async () => {
    const t = setup();
    let p = t.actions.loadCartelas();
    t.take('cartelas').reject(err('not_operator', 403));
    await p;
    assert.equal(t.notAllowedCount(), 1);
    p = t.actions.loadCartelas();
    t.take('cartelas').reject(err('stale_session', 0));
    await p;
    assert.equal(t.said.length, 0);
    p = t.actions.loadCartelas();
    t.take('cartelas').reject(err('network', 0, 'The server cannot be reached.'));
    await p;
    assert.deepEqual(t.said, [{ kind: 'error', text: 'Cartelas: The server cannot be reached.' }]);
  });
});

describe('registering', () => {
  test('success is said only after a cartela list loaded after the answer shows every number', async () => {
    const t = setup();
    const p = t.actions.register('35, 1-3');
    const post = t.take('registerCartelas');
    assert.deepEqual(post.args, ['1-3, 35'], 'the checked list, as compact ranges');
    assert.equal(t.c().pending?.state, 'sending');
    assert.equal(t.busy(REGISTER_BUSY), true);
    post.resolve({ numbers: [1, 2, 3, 35], codes: [] });
    await settle();
    assert.equal(t.said.length, 0, 'not yet: the list has not confirmed it');
    assert.equal(t.c().pending?.state, 'checking');
    t.take('cartelas').resolve(cartelasAnswer([1, 2, 3, 35]));
    assert.equal(await p, true);
    assert.deepEqual(t.said, [{ kind: 'success', text: 'Registered 4 cartelas: 1-3, 35.' }]);
    assert.equal(t.c().pending, null);
    assert.equal(t.busy(REGISTER_BUSY), false);
    assert.equal(t.count('registerCartelas'), 1);
  });

  test('a 201 the list does not confirm, or a list that cannot load: not confirmed, kept pending, never sent again', async () => {
    for (const listAnswer of ['missing', 'fails']) {
      const t = setup();
      const p = t.actions.register('1-3');
      t.take('registerCartelas').resolve({ numbers: [1, 2, 3], codes: [] });
      await settle();
      if (listAnswer === 'missing') t.take('cartelas').resolve(cartelasAnswer([1, 2]));
      else t.take('cartelas').reject(err('network', 0, 'The server cannot be reached.'));
      assert.equal(await p, false);
      assert.equal(t.c().pending?.state, 'unconfirmed');
      assert.equal(t.said.some((x) => x.kind === 'success'), false);
      assert.match(t.said.at(-1).text, listAnswer === 'missing' ? /accepted 1-3, but the cartela list does not show all of it yet/ : /could not be loaded to confirm the registration of 1-3/);
      await settle();
      assert.equal(t.count('registerCartelas'), 1, 'nothing sent again');
      assert.equal(t.busy(REGISTER_BUSY), false);
    }
  });

  test('an answer that never arrived (timeout, lost connection, unreadable, 5xx): checked against the list; never sent again', async () => {
    for (const e of [err('timeout', 0), err('network', 0), err('bad_response', 201), err('database_unavailable', 503), err('internal_error', 500)]) {
      const t = setup();
      const p = t.actions.register('1-3');
      t.take('registerCartelas').reject(e);
      await settle();
      assert.match(t.said[0].text, /may or may not have been recorded/);
      t.take('cartelas').resolve(cartelasAnswer([]));
      assert.equal(await p, false);
      assert.equal(t.c().pending?.state, 'unconfirmed', e.code);
      assert.deepEqual(t.c().pending?.numbers, [1, 2, 3]);
      await settle();
      assert.equal(t.count('registerCartelas'), 1, `${e.code}: no automatic resend`);
    }
    const t = setup();
    const p = t.actions.register('7');
    t.take('registerCartelas').reject(err('timeout', 0));
    await settle();
    t.take('cartelas').resolve(cartelasAnswer([7]));
    assert.equal(await p, true);
    assert.equal(t.said.at(-1).text, 'All 1 cartela of 7 are registered, as the cartela list now shows.');
    assert.equal(t.c().pending, null);
  });

  test('a pending registration: check again (no POST), send the same list again (on click only), or set it aside', async () => {
    const t = setup();
    const p = t.actions.register('1-3');
    t.take('registerCartelas').reject(err('timeout', 0));
    await settle();
    t.take('cartelas').resolve(cartelasAnswer([]));
    await p;
    assert.equal(await t.actions.register('9'), false, 'no new registration while one is pending');
    let q = t.actions.checkAgain();
    t.take('cartelas').resolve(cartelasAnswer([1]));
    assert.equal(await q, false);
    assert.equal(t.count('registerCartelas'), 1, 'checking sends no registration');
    q = t.actions.sendAgain();
    const again = t.take('registerCartelas');
    assert.deepEqual(again.args, ['1-3'], 'the same list');
    again.reject(err('already_registered', 409, 'already registered: 1, 2, 3. Nothing was registered.', { numbers: [1, 2, 3] }));
    await settle();
    t.take('cartelas').resolve(cartelasAnswer([1, 2, 3]));
    assert.equal(await q, true, 'refused because registered: the list confirms it');
    assert.equal(t.said.at(-1).text, 'All 3 cartelas of 1-3 are registered, as the cartela list now shows.');
    assert.equal(t.c().pending, null);

    const u = setup();
    const r = u.actions.register('5');
    u.take('registerCartelas').reject(err('network', 0));
    await settle();
    u.take('cartelas').resolve(cartelasAnswer([]));
    await r;
    assert.equal(u.actions.setAside(), true);
    assert.equal(u.c().pending, null);
    assert.match(u.said.at(-1).text, /^Set aside: 5\./);
    assert.equal(u.count('registerCartelas'), 1);
    assert.equal(u.pending.length, 0, 'setting aside sends nothing');
  });

  test('a definite refusal ends the attempt: nothing registered, the reason shown; only already_registered reloads the list', async () => {
    const cases = [
      [err('already_registered', 409, 'already registered: 2, 3. Nothing was registered.', { numbers: [3, 2] }), 'Already registered: 2-3. Nothing was registered.', true],
      [err('invalid_input', 400, '1 invalid cartela input(s): nothing was registered', { invalid: [{ index: null, reason: 'list_piece' }] }), 'Nothing was registered: a piece of the list is not a cartela number or range from 1 to 400.', false],
      [err('too_large', 413, 'the body must be at most 8192 bytes'), 'The list is too long to send. Nothing was registered: register it in parts.', false],
      [err('permission_denied', 403, 'not allowed (not_authorized)'), 'Register: not allowed (not_authorized)', false],
      [err('rate_limited', 429, 'slow down'), 'Register: slow down', false],
    ];
    for (const [e, text, reloads] of cases) {
      const t = setup();
      const p = t.actions.register('1-3');
      t.take('registerCartelas').reject(e);
      assert.equal(await p, false);
      assert.deepEqual(t.said, [{ kind: 'error', text }], e.code);
      assert.equal(t.c().pending, null);
      assert.equal(t.count('cartelas'), reloads ? 1 : 0, `${e.code}: reload`);
      assert.equal(t.busy(REGISTER_BUSY), false);
    }
    const t = setup();
    const p = t.actions.register('1');
    t.take('registerCartelas').reject(err('not_operator', 403));
    await p;
    assert.equal(t.notAllowedCount(), 1);
    assert.equal(t.c().pending, null);
  });

  test('one at a time; a bad list sends nothing; signed out sends nothing', async () => {
    const t = setup();
    const p = t.actions.register('1-3');
    assert.equal(await t.actions.register('4'), false);
    assert.equal(await t.actions.sendAgain(), false);
    assert.equal(await t.actions.checkAgain(), false);
    assert.equal(t.actions.setAside(), false, 'nothing to set aside while it is being sent');
    assert.equal(t.count('registerCartelas'), 1);
    t.take('registerCartelas').resolve({ numbers: [1, 2, 3], codes: [] });
    await settle();
    t.take('cartelas').resolve(cartelasAnswer([1, 2, 3]));
    await p;
    assert.equal(await t.actions.register('0, 5-1'), false);
    assert.match(t.said.at(-1).text, /Not a cartela number or range from 1 to 400: "0", "5-1"/);
    assert.equal(t.count('registerCartelas'), 1);
    t.store.set({ sessionStatus: 'signed_out' });
    assert.equal(await t.actions.register('9'), false);
    assert.equal(await t.actions.loadCartelas(), false);
    assert.equal(t.count('registerCartelas'), 1);
  });

  test('a reset while registering: the late answer shows nothing and starts nothing; the next session registers normally', async () => {
    for (const late of ['resolve', 'reject']) {
      const t = setup();
      const p = t.actions.register('1-3');
      const post = t.take('registerCartelas');
      t.store.reset();
      t.store.set({ sessionStatus: 'signed_in', overview: overview(ROUND()) });
      if (late === 'resolve') post.resolve({ numbers: [1, 2, 3], codes: [] });
      else post.reject(err('timeout', 0));
      assert.equal(await p, false);
      await settle();
      assert.equal(t.said.length, 0, late);
      assert.equal(t.count('cartelas'), 0, 'no reconciliation for the old session');
      assert.equal(t.c().pending, null);
      assert.equal(t.busy(REGISTER_BUSY), false);
      const q = t.actions.register('9');
      assert.equal(t.count('registerCartelas'), 2);
      t.take('registerCartelas').resolve({ numbers: [9], codes: [] });
      await settle();
      t.take('cartelas').resolve(cartelasAnswer([9]));
      assert.equal(await q, true);
    }
  });

  test('a late answer from the old session does not release the lock of a registration in the new one', async () => {
    const t = setup();
    const old = t.actions.register('1');
    const oldPost = t.take('registerCartelas');
    t.store.reset();
    t.store.set({ sessionStatus: 'signed_in', overview: overview(ROUND()) });
    const now = t.actions.register('2');
    const nowPost = t.take('registerCartelas');
    assert.equal(t.busy(REGISTER_BUSY), true);
    oldPost.reject(err('timeout', 0));
    assert.equal(await old, false);
    assert.equal(t.busy(REGISTER_BUSY), true, 'still held by the new registration');
    assert.equal(await t.actions.register('3'), false, 'one at a time');
    assert.equal(t.count('registerCartelas'), 2);
    nowPost.resolve({ numbers: [2], codes: [] });
    await settle();
    t.take('cartelas').resolve(cartelasAnswer([2]));
    assert.equal(await now, true);
    assert.equal(t.busy(REGISTER_BUSY), false);
  });

  test('a reset while checking the list: the old check confirms nothing', async () => {
    const t = setup();
    const p = t.actions.register('1');
    t.take('registerCartelas').resolve({ numbers: [1], codes: [] });
    await settle();
    const list = t.take('cartelas');
    t.store.reset();
    t.store.set({ sessionStatus: 'signed_in' });
    list.resolve(cartelasAnswer([1]));
    assert.equal(await p, false);
    assert.equal(t.said.length, 0);
    assert.equal(t.c().list, null);
  });
});

const DECK = (id, status) => ({ id, label: `D${id}`, status, cardCount: 400, deckHash: 'a'.repeat(64), createdAt: 'x', createdBy: 'u_internal_admin', activatedAt: null, retiredAt: null });
const decksAnswer = (activeDeckId, list) => ({ activeDeckId, decks: list });

describe('card decks (P5-B1)', () => {
  test('loadDecks keeps id, label, status and card count only; who created a deck is never kept', async () => {
    const t = setup();
    const p = t.actions.loadDecks();
    assert.equal(t.busy(DECKS_BUSY), true);
    t.take('decks').resolve(decksAnswer(1, [DECK(2, 'pending'), DECK(1, 'active')]));
    assert.equal(await p, true);
    assert.deepEqual(t.c().decks, { activeDeckId: 1, decks: [{ id: 2, label: 'D2', status: 'pending', cardCount: 400 }, { id: 1, label: 'D1', status: 'active', cardCount: 400 }] });
    assert.equal(JSON.stringify(t.store.get()).includes('u_internal_admin'), false);
    assert.equal(t.busy(DECKS_BUSY), false);
  });

  test('open and reload load the decks with the cartelas', () => {
    const t = setup();
    t.actions.open();
    assert.deepEqual([t.count('decks'), t.count('cartelas'), t.count('sales')], [1, 1, 1]);
    t.actions.reload();
    assert.deepEqual([t.count('decks'), t.count('cartelas'), t.reloadCount()], [2, 2, 1]);
  });

  test('a change of the live round reloads the decks and the cartelas; the same round does not', async () => {
    const t = setup();
    void t.actions.loadSold(); // first sight of r_1: nothing more
    assert.deepEqual([t.count('decks'), t.count('cartelas')], [0, 0]);
    void t.actions.loadSold(); // still r_1
    assert.deepEqual([t.count('decks'), t.count('cartelas')], [0, 0]);
    t.store.set({ overview: overview(null) }); // the round ended: a deck may now be activated
    void t.actions.loadSold();
    assert.deepEqual([t.count('decks'), t.count('cartelas')], [1, 1]);
    t.store.set({ overview: overview(ROUND({ id: 'r_2', roundNumber: 2 })) });
    void t.actions.loadSold();
    assert.deepEqual([t.count('decks'), t.count('cartelas')], [2, 2]);
  });

  test('create: the PIN and a new request id are sent; success reloads the decks; the PIN is never kept', async () => {
    const t = setup();
    const p = t.actions.createDeck('482916');
    assert.equal(t.busy(DECK_BUSY), true);
    const call = t.take('createDeck');
    assert.deepEqual(call.args, ['req-deck-1', '482916']);
    call.resolve({ replayed: false, deck: DECK(2, 'pending') });
    await settle();
    t.take('decks').resolve(decksAnswer(1, [DECK(2, 'pending'), DECK(1, 'active')]));
    assert.equal(await p, true);
    assert.equal(t.c().deckOp, null);
    assert.deepEqual(t.said, [{ kind: 'success', text: 'Deck D2 of 400 cards created. Activate it between rounds.' }]);
    assert.equal(JSON.stringify(t.store.get()).includes('482916'), false);
    assert.equal(t.busy(DECK_BUSY), false);
  });

  test('activate: the deck id, PIN and request id; success reloads the decks and the cartelas of the new deck', async () => {
    const t = setup({ overview: overview(null) });
    const p = t.actions.activateDeck(2, '482916');
    const call = t.take('activateDeck');
    assert.deepEqual(call.args, [2, 'req-deck-1', '482916']);
    call.resolve({ replayed: false, deck: DECK(2, 'active'), previousDeckId: 1 });
    await settle();
    t.take('decks').resolve(decksAnswer(2, [DECK(2, 'active'), DECK(1, 'retired')]));
    assert.equal(await p, true);
    assert.equal(t.count('cartelas'), 1);
    assert.equal(t.said[0].text, 'Deck D2 is active. Register the cartelas into it.');
  });

  test('an outcome not known keeps the request id: the next attempt of the same command sends it again; then a new one', async () => {
    const t = setup();
    const p1 = t.actions.createDeck('482916');
    t.take('createDeck').reject(err('timeout', 0, 'The server did not answer in time.'));
    await settle();
    t.take('decks').resolve(decksAnswer(1, [DECK(1, 'active')]));
    assert.equal(await p1, false);
    assert.deepEqual(t.c().deckOp, { kind: 'create', deckId: null, requestId: 'req-deck-1', state: 'unknown' });
    assert.match(t.said[0].text, /the outcome is not known .*the same request is sent/);
    const p2 = t.actions.createDeck('482916');
    const again = t.take('createDeck');
    assert.deepEqual(again.args, ['req-deck-1', '482916'], 'the same request id');
    again.resolve({ replayed: true, deck: DECK(2, 'pending') });
    await settle();
    t.take('decks').resolve(decksAnswer(1, [DECK(2, 'pending'), DECK(1, 'active')]));
    assert.equal(await p2, true);
    const p3 = t.actions.activateDeck(2, '482916');
    assert.deepEqual(t.take('activateDeck').args, [2, 'req-deck-2', '482916'], 'another command: a new id');
    void p3;
  });

  test('an activation whose answer never arrived, while the reloaded deck list shows it active: reported as done, no "do it again"', async () => {
    const t = setup({ overview: overview(null) });
    const p = t.actions.activateDeck(2, '482916');
    t.take('activateDeck').reject(err('timeout', 0, 'The server did not answer in time.'));
    await settle();
    t.take('decks').resolve(decksAnswer(2, [DECK(2, 'active'), DECK(1, 'retired')]));
    assert.equal(await p, true);
    assert.equal(t.c().deckOp, null, 'nothing left to repeat');
    assert.deepEqual(t.said.map((m) => [m.kind, m.text]), [['success', 'Deck D2 is the active deck now, as the deck list shows. Register the cartelas into it.']]);
    assert.doesNotMatch(t.said.map((m) => m.text).join(' '), /Do it again|not known/);
    assert.equal(t.count('cartelas'), 1, 'the cartelas of the new deck');
  });

  test('an activation whose answer never arrived and is not shown active (or the list did not load): "do it again", the same request id next', async () => {
    for (const reload of ['not active', 'failed']) {
      const t = setup({ overview: overview(null) });
      const p = t.actions.activateDeck(2, '482916');
      t.take('activateDeck').reject(err('timeout', 0, 'The server did not answer in time.'));
      await settle();
      if (reload === 'failed') t.take('decks').reject(err('timeout', 0, 'The server did not answer in time.'));
      else t.take('decks').resolve(decksAnswer(1, [DECK(2, 'pending'), DECK(1, 'active')]));
      assert.equal(await p, false, reload);
      assert.deepEqual(t.c().deckOp, { kind: 'activate', deckId: 2, requestId: 'req-deck-1', state: 'unknown' }, reload);
      assert.ok(t.said.some((m) => m.kind === 'error' && /^Activate the deck: the outcome is not known .*Do it again: the same request is sent/.test(m.text)), reload);
      const again = t.actions.activateDeck(2, '482916');
      assert.deepEqual(t.take('activateDeck').args, [2, 'req-deck-1', '482916'], `${reload}: the same request id`);
      void again;
    }
  });

  test('a definite refusal ends the attempt with its words; the next attempt gets a new request id', async () => {
    const t = setup();
    const p = t.actions.createDeck('000001');
    t.take('createDeck').reject(err('pin_rejected', 403, 'wrong PIN'));
    await settle();
    t.take('decks').resolve(decksAnswer(1, [DECK(1, 'active')]));
    assert.equal(await p, false);
    assert.equal(t.c().deckOp, null);
    assert.deepEqual(t.said, [{ kind: 'error', text: 'Create a deck: Wrong PIN. Nothing changed.' }]);
    void t.actions.createDeck('482916');
    assert.deepEqual(t.take('createDeck').args, ['req-deck-2', '482916']);
  });

  test('no PIN: nothing is sent; one command at a time; signed out: nothing is sent', async () => {
    const t = setup();
    assert.equal(await t.actions.createDeck(''), false);
    assert.equal(await t.actions.activateDeck(2, undefined), false);
    assert.equal(t.count('createDeck') + t.count('activateDeck'), 0);
    void t.actions.createDeck('482916');
    assert.equal(await t.actions.activateDeck(2, '482916'), false, 'busy');
    assert.equal(t.count('activateDeck'), 0);
    const u = setup();
    u.store.set({ sessionStatus: 'signed_out' });
    assert.equal(await u.actions.createDeck('482916'), false);
    assert.equal(u.count('createDeck'), 0);
  });

  test('not on the allowlist any more: notAllowed, no words; a reset drops a late answer', async () => {
    const t = setup();
    const p = t.actions.createDeck('482916');
    t.take('createDeck').reject(err('not_operator', 403));
    await settle();
    t.take('decks').reject(err('not_operator', 403));
    await p;
    assert.equal(t.notAllowedCount() >= 1, true);
    assert.equal(t.said.length, 0);
    const u = setup();
    const q = u.actions.activateDeck(2, '482916');
    const call = u.take('activateDeck');
    u.store.reset();
    u.store.set({ sessionStatus: 'signed_in' });
    call.resolve({ replayed: false, deck: DECK(2, 'active'), previousDeckId: 1 });
    assert.equal(await q, false);
    assert.equal(u.said.length, 0);
    assert.equal(u.count('decks'), 0);
  });
});

describe('words', () => {
  test('outcomeUnknown: no answer, an unreadable one or a 5xx; never a 4xx', () => {
    for (const e of [err('timeout', 0), err('network', 0), err('bad_response', 201), err('server_error', 502), err('database_busy', 503), err('writes_stopped', 503)]) assert.equal(outcomeUnknown(e), true, e.code);
    for (const e of [err('invalid_input', 400), err('already_registered', 409), err('forbidden', 403), err('too_large', 413), err('rate_limited', 429), err('stale_session', 0)]) assert.equal(outcomeUnknown(e), false, e.code);
  });

  test('registrationMessage for every backend reason', () => {
    for (const reason of ['empty', 'list_piece', 'too_long', 'too_many', 'duplicate', 'format', 'range', 'check']) {
      assert.match(registrationMessage(err('invalid_input', 400, 'x', { invalid: [{ index: null, reason }] })), /^Nothing was registered: [a-z]/, reason);
    }
    assert.equal(registrationMessage(err('invalid_input', 400, 'x', { invalid: [{ index: null, reason: 'list_piece' }, { index: null, reason: 'list_piece' }, { index: 0, reason: 'other' }] })), 'Nothing was registered: a piece of the list is not a cartela number or range from 1 to 400; an entry is not valid.');
    assert.equal(registrationMessage(err('already_registered', 409, 'already registered: 7. Nothing was registered.')), 'already registered: 7. Nothing was registered.');
    assert.match(registrationMessage(err('no_active_deck', 409)), /^No deck is active: .*Nothing was registered\.$/);
  });

  test('deckMessage for every backend refusal; anything else keeps the backend words', () => {
    for (const code of ['pin_required', 'pin_rejected', 'pin_not_set', 'pin_locked', 'main_admin_required', 'deck_pending_activation', 'deck_round_live', 'deck_already_active', 'deck_retired', 'deck_not_found']) {
      assert.match(deckMessage(err(code, 403, 'raw words'), 'Create a deck'), /^Create a deck: [A-Z].* Nothing changed\.$/, code);
      assert.equal(deckMessage(err(code, 403, 'raw words'), 'X').includes('raw words'), false, code);
    }
    assert.equal(deckMessage(err('invalid_input', 422, 'clientRequestId must be 8 to 64'), 'X'), 'X: clientRequestId must be 8 to 64 Nothing changed.');
  });
});
