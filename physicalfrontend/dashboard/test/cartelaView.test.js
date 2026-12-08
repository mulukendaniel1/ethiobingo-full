// Stage S3d-2a: the Cartelas tab (cartelaView.js) on the fake DOM. Shown only with cartela.view, registering only with
// cartela.register; the status words of the backend rule for each round state; search and filters; the search and list inputs
// survive updates; registering asks first with the exact list; a registration that is not confirmed offers check, send again
// and set aside, and nothing else; text only; no unregister, delete, void or refund; no account id shown.
// P5-B1: the active deck label, and the deck panel only with card.deck.manage and both deck handlers.
import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { initialState } from '../store.js';
import { CARTELAS_BUSY, DECK_BUSY, REGISTER_BUSY } from '../cartelaActions.js';
import { buildCartelaPanel } from '../cartelaView.js';
import { all, byRole, fakeDocument, settle, tags, texts } from './fakeDom.js';

const BACKEND = new URL('../../../physicalbackend/src/', import.meta.url);
const { actionsFor } = await import(new URL('domain/permissions.ts', BACKEND).href);
const { formatCartelaCode } = await import(new URL('domain/cartela.ts', BACKEND).href);
const OPERATOR = [...actionsFor('operator')];
const HOSTILE = '<img src=x onerror=alert(1)><script>alert(2)</script>';

const ROUND = (o = {}) => ({ id: 'r_1', roundNumber: 4, state: 'selling', drawMode: 'manual-server', priceSantim: 1000, winnersBp: 8000, operatorBp: 1000, playerLimit: 100, orderCommitment: null, createdAt: 'x', createdBy: 'u1', startedAt: null, endedAt: null, cancelReason: null, version: 1, ...o });
const OV = (round) => ({
  overview: {
    generatedAt: 'x', day: { date: 'd', timeZone: 'Africa/Addis_Ababa', from: 'a', to: 'b' }, cartelas: { registered: 3, max: 400 },
    liveRound: round === null ? null : { round, drawCount: 0, remaining: 75, lastDraw: null, saleCount: 1, playerCount: 1, poolSantim: 1000 },
    today: { roundsCreated: 1, roundsStarted: 0, roundsCancelled: 0, saleCount: 1, salesSantim: 1000, cancelledSaleCount: 0, cancelledSalesSantim: 0 },
  },
  lastFive: [],
});
const LIST = (nums) => nums.map((n) => ({ number: n, code: formatCartelaCode(n) }));
const INFO = (actions = OPERATOR) => ({ userId: 'u1', isMainAdmin: false, role: 'operator', actions, pinSet: true });
const SESSION = INFO();
const state = (o = {}) => ({
  ...initialState(), sessionStatus: 'signed_in', sessionInfo: SESSION, overview: OV(ROUND()),
  cartelas: { list: LIST([1, 2, 7]), sold: { roundId: 'r_1', numbers: [2] }, pending: null, ...(o.cartelas ?? {}) },
  ...Object.fromEntries(Object.entries(o).filter(([k]) => k !== 'cartelas')),
});

function panel() {
  const { doc } = fakeDocument();
  const got = { reload: 0, register: [], check: 0, send: 0, aside: 0 };
  let answer = true;
  const p = buildCartelaPanel(doc, {
    onReload: () => { got.reload += 1; },
    onRegister: async (l) => { got.register.push(l); return answer; },
    onCheckAgain: () => { got.check += 1; },
    onSendAgain: () => { got.send += 1; },
    onSetAside: () => { got.aside += 1; },
  });
  doc.body.appendChild(p.element);
  return { doc, p, got, el: p.element, role: (r) => byRole(p.element, r), setAnswer: (v) => { answer = v; } };
}
const shown = (t, r) => t.role(r) !== null;
const rows = (t) => t.role('cartela-list').childNodes.map((li) => li.textContent);
const type = (input, v) => { input.value = v; input.dispatch('input'); };

describe('what the tab shows', () => {
  test('without cartela.view only a notice; with it the count, the round and the list', () => {
    const t = panel();
    t.p.update(state({ sessionInfo: INFO(OPERATOR.filter((a) => a !== 'cartela.view')) }));
    assert.equal(t.role('cartelas-denied').textContent, 'This account cannot view cartelas.');
    for (const r of ['cartela-list', 'cartela-search', 'register-form']) assert.equal(shown(t, r), false, r);
    t.p.update(state());
    assert.equal(shown(t, 'cartelas-denied'), false);
    assert.equal(t.role('cartelas-summary').textContent, '3 of 400 cartelas registered.');
    assert.equal(t.role('cartelas-round').textContent, 'Sale status is for round 4 (Selling cartelas): 1 cartela sold.');
    assert.deepEqual(rows(t), [`${formatCartelaCode(1)} (number 1): Not sold in this round`, `${formatCartelaCode(2)} (number 2): Sold in this round`, `${formatCartelaCode(7)} (number 7): Not sold in this round`]);
    assert.equal(t.role('cartela-list-info').textContent, 'Showing 3 of 3.');
  });

  test('the status words follow the backend rule for each round state; no live round: registered; sold numbers loading', () => {
    const t = panel();
    for (const st of ['drawing', 'paused', 'won']) {
      t.p.update(state({ overview: OV(ROUND({ state: st })) }));
      assert.equal(rows(t)[1], `${formatCartelaCode(2)} (number 2): Sold, in play`, st);
    }
    t.p.update(state({ overview: OV(null), cartelas: { sold: null } }));
    assert.equal(t.role('cartelas-round').textContent, 'No live round: no cartela is sold now.');
    assert.deepEqual(rows(t).map((r) => r.split(': ')[1]), ['Registered', 'Registered', 'Registered']);
    t.p.update(state({ cartelas: { sold: null } }));
    assert.equal(t.role('cartelas-round').textContent, 'Round 4 (Selling cartelas): loading which cartelas are sold…');
    assert.deepEqual(rows(t).map((r) => r.split(': ')[1]), ['sale status loading…', 'sale status loading…', 'sale status loading…']);
    t.p.update(state({ cartelas: { sold: { roundId: 'r_0', numbers: [1, 7] } } }));
    assert.equal(rows(t)[0].endsWith('sale status loading…'), true, 'the sold numbers of another round are not used');
    t.p.update(state({ cartelas: { list: null, sold: null } }));
    assert.equal(t.role('cartelas-summary').textContent, 'Loading the cartelas…');
    assert.equal(t.role('cartela-list').childNodes.length, 0);
  });

  test('filters: one shown at a time; not registered gives ranges; sold and not sold wait for the sold numbers', () => {
    const t = panel();
    t.p.update(state());
    assert.equal(t.role('filter-all').textContent, 'All registered (shown)');
    assert.equal(t.role('filter-all').disabled, true);
    t.role('filter-sold').dispatch('click');
    assert.equal(t.role('filter-sold').textContent, 'Sold in this round (shown)');
    assert.equal(t.role('filter-all').disabled, false);
    assert.deepEqual(rows(t), [`${formatCartelaCode(2)} (number 2): Sold in this round`]);
    t.role('filter-available').dispatch('click');
    assert.deepEqual(rows(t).map((r) => r.split(' ')[0]), [formatCartelaCode(1), formatCartelaCode(7)]);
    t.p.update(state({ cartelas: { sold: null } }));
    assert.equal(rows(t).length, 0);
    assert.equal(t.role('cartela-list-info').textContent, 'Loading which cartelas are sold in this round…');
    t.role('filter-unregistered').dispatch('click');
    assert.equal(t.role('unregistered-list').textContent, '3-6, 8-400');
    assert.equal(shown(t, 'cartela-list'), false);
    assert.equal(t.role('cartela-list-info').textContent, '397 cartelas not registered.');
    t.p.update(state({ cartelas: { list: LIST(Array.from({ length: 400 }, (_, i) => i + 1)) } }));
    assert.equal(t.role('unregistered-list').textContent, 'None.');
  });

  test('search by number or code; the input keeps its text and focus while the page updates', () => {
    const t = panel();
    t.p.update(state());
    const input = t.role('search-never') ?? t.role('cartela-search');
    const box = input.parentNode;
    let removed = 0;
    const original = box.removeChild.bind(box);
    box.removeChild = (n) => { if (n === input) removed += 1; return original(n); };
    input.focus();
    type(input, '7');
    assert.deepEqual(rows(t), [`${formatCartelaCode(7)} (number 7): Not sold in this round`]);
    assert.equal(t.role('cartela-list-info').textContent, 'Showing 1 of 3.');
    type(input, formatCartelaCode(2).toLowerCase());
    assert.deepEqual(rows(t).map((r) => r.split(' ')[0]), [formatCartelaCode(2)]);
    type(input, 'pb-00');
    assert.equal(rows(t).length, 3);
    for (const s of [state({ busy: { [CARTELAS_BUSY]: true } }), state({ messages: [{ kind: 'info', text: 'x' }] }), state({ cartelas: { list: LIST([1, 2, 7, 9]) } })]) t.p.update(s);
    assert.equal(removed, 0);
    assert.equal(t.role('cartela-search') === input, true);
    assert.equal(t.doc.activeElement === input, true);
    assert.equal(input.value, 'pb-00');
    // the containers above the inputs are not refilled either while what they hold is unchanged
    const grid = t.role('cartela-browse').parentNode;
    const regBox = t.role('register-form').parentNode;
    let refilled = 0;
    for (const box of [grid, regBox]) {
      const own = box.removeChild.bind(box);
      box.removeChild = (n) => { refilled += 1; return own(n); };
    }
    for (const s of [state(), state({ busy: { [CARTELAS_BUSY]: true } }), state()]) t.p.update(s);
    assert.equal(refilled, 0);
    type(input, 'zz');
    assert.equal(rows(t).length, 0);
  });

  test('text only; nothing names who registered a cartela; no unregister, delete, void or refund control', () => {
    const t = panel();
    const list = [{ number: 1, code: HOSTILE, registeredBy: 'u_internal_42' }];
    for (const s of [state({ cartelas: { list, pending: { list: HOSTILE, numbers: [1], state: 'unconfirmed' } } }), state(), state({ overview: OV(null) })]) {
      t.p.update(s);
      assert.equal(tags(t.el).has('IMG') || tags(t.el).has('SCRIPT'), false);
      for (const x of texts(t.el)) assert.doesNotMatch(x, /u_internal_42|registeredBy/);
      for (const b of all(t.el).filter((e) => e.tagName === 'BUTTON')) assert.doesNotMatch(b.textContent, /unregister|delete|remove|void|refund/i, b.textContent);
    }
    t.p.update(state({ cartelas: { list, pending: { list: HOSTILE, numbers: [1], state: 'unconfirmed' } } }));
    assert.match(t.role('register-pending-text').textContent, /Not confirmed: <img src=x/);
    assert.equal(t.role('cartela-list').childNodes[0].textContent, `${formatCartelaCode(1)} (number 1): Not sold in this round`, 'the code is the backend rule for the number');
    assert.ok(texts(t.el).includes('Unregistering or deleting a cartela is not available.'));
  });

  test('Reload the board; disabled while a load runs', () => {
    const t = panel();
    t.p.update(state());
    t.role('cartelas-reload').dispatch('click');
    assert.equal(t.got.reload, 1);
    t.p.update(state({ busy: { [CARTELAS_BUSY]: true } }));
    assert.equal(t.role('cartelas-reload').disabled, true);
  });
});

describe('registering', () => {
  test('hidden without cartela.register', () => {
    const t = panel();
    t.p.update(state({ sessionInfo: INFO(OPERATOR.filter((a) => a !== 'cartela.register')) }));
    assert.equal(shown(t, 'register-card'), false);
    assert.equal(shown(t, 'cartela-list'), true);
  });

  test('Check the list: a bad list is explained and nothing is asked; a good one asks with the exact list; confirm registers it once', async () => {
    const t = panel();
    t.p.update(state());
    const input = t.role('register-list');
    assert.equal(input.getAttribute('maxlength'), '4096');
    type(input, '1-5, 0, x');
    t.role('register-form').dispatch('submit');
    assert.match(t.role('register-error').textContent, /Not a cartela number or range from 1 to 400: "0", "x"/);
    assert.equal(shown(t, 'register-question'), false);
    type(input, '35 1-20 5');
    t.role('register-form').dispatch('submit');
    assert.equal(t.role('register-question').textContent, 'Register 21 cartelas: 1-20, 35?');
    assert.equal(t.role('register-confirm').textContent, 'Register 21 cartelas');
    assert.equal(shown(t, 'register-error'), false);
    type(input, '35 1-20 6');
    assert.equal(shown(t, 'register-question'), false, 'a changed list is asked again');
    t.role('register-form').dispatch('submit');
    t.role('register-cancel').dispatch('click');
    assert.equal(shown(t, 'register-question'), false);
    assert.deepEqual(t.got.register, []);
    t.role('register-form').dispatch('submit');
    t.setAnswer(false);
    t.role('register-confirm').dispatch('click');
    await settle();
    assert.deepEqual(t.got.register, ['1-20, 35'], 'the checked list');
    assert.equal(input.value, '35 1-20 6', 'kept when not confirmed');
    assert.equal(shown(t, 'register-question'), false);
    t.setAnswer(true);
    t.role('register-form').dispatch('submit');
    t.role('register-confirm').dispatch('click');
    await settle();
    assert.equal(input.value, '', 'cleared once confirmed');
  });

  test('a newer list typed while a registration is processing is kept when that registration succeeds', async () => {
    const { doc } = fakeDocument();
    const sent = [];
    /** @type {(ok: boolean) => void} */ let finish = () => undefined;
    const p = buildCartelaPanel(doc, {
      onReload: () => undefined,
      onRegister: (l) => { sent.push(l); return new Promise((r) => { finish = r; }); },
      onCheckAgain: () => undefined,
      onSendAgain: () => undefined,
      onSetAside: () => undefined,
    });
    doc.body.appendChild(p.element);
    const role = (r) => byRole(p.element, r);
    p.update(state());
    const input = role('register-list');
    type(input, '35 1-20 5');
    role('register-form').dispatch('submit');
    role('register-confirm').dispatch('click');
    assert.deepEqual(sent, ['1-20, 35'], 'the checked list, once');
    type(input, '40-45');
    finish(true);
    await settle();
    assert.equal(input.value, '40-45', 'the newer list is unchanged');
    assert.deepEqual(sent, ['1-20, 35'], 'nothing sent again');
    assert.equal(role('register-question'), null, 'the original result asks nothing');
    role('register-form').dispatch('submit');
    assert.equal(role('register-question').textContent, 'Register 6 cartelas: 40-45?', 'the newer list is checked on its own');
    assert.deepEqual(sent, ['1-20, 35']);
  });

  test('while a registration runs nothing can be checked or confirmed', () => {
    const t = panel();
    t.p.update(state());
    type(t.role('register-list'), '3');
    t.role('register-form').dispatch('submit');
    t.p.update(state({ busy: { [REGISTER_BUSY]: true } }));
    assert.equal(t.role('register-confirm').disabled, true);
    t.role('register-confirm').dispatch('click');
    assert.equal(t.role('register-check').disabled, true);
    t.role('register-form').dispatch('submit');
    assert.deepEqual(t.got.register, []);
  });

  test('a registration being sent, being checked, or not confirmed: its words, and only check, send again, set aside', () => {
    const t = panel();
    const pend = (st) => state({ cartelas: { pending: { list: '1-3', numbers: [1, 2, 3], state: st } }, busy: st === 'unconfirmed' ? {} : { [REGISTER_BUSY]: true } });
    t.p.update(pend('sending'));
    assert.equal(t.role('register-pending-text').textContent, 'Registering 3 cartelas: 1-3…');
    assert.equal(t.role('register-list').disabled, true);
    for (const r of ['register-check-again', 'register-send-again', 'register-set-aside', 'register-question']) assert.equal(shown(t, r), false, r);
    t.p.update(pend('checking'));
    assert.equal(t.role('register-pending-text').textContent, 'Checking the cartela list for 1-3…');
    t.p.update(pend('unconfirmed'));
    assert.equal(t.role('register-pending-text').textContent, 'Not confirmed: 1-3 (3 cartelas). Nothing is sent again by itself.');
    assert.equal(t.role('register-list').disabled, true);
    assert.equal(t.role('register-check').disabled, true);
    t.role('register-check-again').dispatch('click');
    t.role('register-send-again').dispatch('click');
    t.role('register-set-aside').dispatch('click');
    assert.deepEqual([t.got.check, t.got.send, t.got.aside], [1, 1, 1]);
    assert.deepEqual(t.got.register, []);
    t.p.update({ ...pend('unconfirmed'), busy: { [REGISTER_BUSY]: true } });
    t.role('register-send-again').dispatch('click');
    assert.equal(t.got.send, 1, 'disabled while working');
  });

  test('another session: search, filter, the question and both inputs are forgotten', () => {
    const t = panel();
    t.p.update(state());
    type(t.role('cartela-search'), '7');
    t.role('filter-sold').dispatch('click');
    type(t.role('register-list'), '9');
    t.role('register-form').dispatch('submit');
    assert.equal(shown(t, 'register-question'), true);
    t.p.update(state({ sessionInfo: INFO() }));
    assert.equal(t.role('cartela-search').value, '');
    assert.equal(t.role('register-list').value, '');
    assert.equal(t.role('filter-all').disabled, true);
    assert.equal(shown(t, 'register-question'), false);
    assert.equal(rows(t).length, 3);
  });
});

// P5-B1: the active deck is always named; the deck panel only with card.deck.manage and both handlers.
const MAIN = [...actionsFor('main_admin')];
const DECKS = (activeDeckId, list) => ({ activeDeckId, decks: list.map(([id, status]) => ({ id, label: `D${id}`, status, cardCount: 400 })) });
function deckPanel(o = {}) {
  const { doc } = fakeDocument();
  const got = { create: [], activate: [] };
  const p = buildCartelaPanel(doc, {
    onReload: () => undefined, onRegister: async () => true, onCheckAgain: () => undefined, onSendAgain: () => undefined, onSetAside: () => undefined,
    ...(o.handlers === false ? {} : { onCreateDeck: (pin) => { got.create.push(pin); }, onActivateDeck: (id, pin) => { got.activate.push([id, pin]); } }),
  });
  doc.body.appendChild(p.element);
  return { p, got, role: (r) => byRole(p.element, r) };
}

describe('card decks (P5-B1)', () => {
  test('the active deck is named; no active deck says what that blocks; decks not loaded yet: loading', () => {
    const t = deckPanel();
    t.p.update(state({ cartelas: { decks: DECKS(1, [[1, 'active']]) } }));
    assert.equal(t.role('cartelas-deck').textContent, 'Active deck: D1 (400 cards). Cartelas are registered into it.');
    t.p.update(state({ cartelas: { decks: DECKS(null, []) } }));
    assert.match(t.role('cartelas-deck').textContent, /^No deck is active: cartelas cannot be registered and no round can be created/);
    t.p.update(state());
    assert.equal(t.role('cartelas-deck').textContent, 'Loading the decks…');
  });

  test('the deck panel: not for an operator, not without the handlers (the page gives none yet), shown for the main admin', () => {
    const t = deckPanel();
    t.p.update(state({ cartelas: { decks: DECKS(1, [[1, 'active']]) } }));
    assert.equal(t.role('deck-card'), null, 'operator');
    const main = state({ sessionInfo: INFO(MAIN), cartelas: { decks: DECKS(1, [[1, 'active']]) } });
    const u = deckPanel({ handlers: false });
    u.p.update(main);
    assert.equal(u.role('deck-card'), null, 'no handlers');
    assert.equal(u.role('cartelas-deck').textContent.startsWith('Active deck: D1'), true, 'the label is still shown');
    t.p.update(main);
    assert.notEqual(t.role('deck-card'), null);
    const pin = t.role('deck-pin');
    assert.deepEqual([pin.getAttribute('type'), pin.getAttribute('inputmode'), pin.getAttribute('maxlength'), pin.getAttribute('autocomplete')], ['password', 'numeric', '6', 'off']);
  });

  test('create: one click sends the typed PIN and empties the field; disabled while a deck waits to be activated', () => {
    const t = deckPanel();
    t.p.update(state({ sessionInfo: INFO(MAIN), cartelas: { decks: DECKS(1, [[1, 'active']]) } }));
    assert.equal(t.role('deck-activate').disabled, true, 'nothing to activate');
    t.role('deck-pin').value = '482916';
    t.role('deck-create').dispatch('click');
    assert.deepEqual(t.got.create, ['482916']);
    assert.equal(t.role('deck-pin').value, '');
    t.p.update(state({ sessionInfo: INFO(MAIN), cartelas: { decks: DECKS(1, [[2, 'pending'], [1, 'active']]) } }));
    assert.equal(t.role('deck-create').disabled, true);
    assert.deepEqual(t.role('deck-list').childNodes.map((li) => li.textContent), ['D2: waiting to be activated, 400 cards', 'D1: active, 400 cards']);
  });

  test('activate: only with no live round; sends the pending deck id and the PIN', () => {
    const t = deckPanel();
    t.p.update(state({ sessionInfo: INFO(MAIN), cartelas: { decks: DECKS(1, [[2, 'pending'], [1, 'active']]) } }));
    assert.equal(t.role('deck-activate').disabled, true, 'a round is live');
    assert.equal(t.role('deck-status').textContent, 'D2 can be activated once no round is live.');
    t.p.update(state({ sessionInfo: INFO(MAIN), overview: OV(null), cartelas: { decks: DECKS(1, [[2, 'pending'], [1, 'active']]) } }));
    assert.equal(t.role('deck-activate').disabled, false);
    assert.equal(t.role('deck-activate').textContent, 'Activate D2');
    t.role('deck-pin').value = '482916';
    t.role('deck-activate').dispatch('click');
    assert.deepEqual(t.got.activate, [[2, '482916']]);
    assert.equal(t.role('deck-pin').value, '');
  });

  test('busy and an outcome not known: buttons off while sending; the words say the same request is sent again', () => {
    const t = deckPanel();
    const base = { sessionInfo: INFO(MAIN), overview: OV(null) };
    t.p.update(state({ ...base, busy: { [DECK_BUSY]: true }, cartelas: { decks: DECKS(1, [[1, 'active']]), deckOp: { kind: 'create', deckId: null, requestId: 'r', state: 'sending' } } }));
    assert.deepEqual([t.role('deck-create').disabled, t.role('deck-pin').disabled, t.role('deck-status').textContent], [true, true, 'Sending…']);
    t.p.update(state({ ...base, cartelas: { decks: DECKS(1, [[1, 'active']]), deckOp: { kind: 'create', deckId: null, requestId: 'r', state: 'unknown' } } }));
    assert.equal(t.role('deck-create').disabled, false);
    assert.match(t.role('deck-status').textContent, /^The outcome of the last creation is not known\. .*the same request is sent/);
    // its deck may already show as pending: the repeat stays possible (same request id), any other creation does not
    t.p.update(state({ ...base, cartelas: { decks: DECKS(1, [[2, 'pending'], [1, 'active']]), deckOp: { kind: 'create', deckId: null, requestId: 'r', state: 'unknown' } } }));
    assert.equal(t.role('deck-create').disabled, false);
    t.p.update(state({ ...base, cartelas: { decks: DECKS(1, [[2, 'pending'], [1, 'active']]), deckOp: { kind: 'activate', deckId: 2, requestId: 'r', state: 'unknown' } } }));
    assert.equal(t.role('deck-create').disabled, true);
  });

  test('an activation outcome not known while the deck list shows that deck active: the current state, never "do it again"', () => {
    const t = deckPanel();
    const base = { sessionInfo: INFO(MAIN), overview: OV(null) };
    t.p.update(state({ ...base, cartelas: { decks: DECKS(2, [[2, 'active'], [1, 'retired']]), deckOp: { kind: 'activate', deckId: 2, requestId: 'r', state: 'unknown' } } }));
    assert.equal(t.role('deck-status').textContent, 'D2 is the active deck now.');
    assert.equal(t.role('deck-activate').disabled, true);
    t.p.update(state({ ...base, cartelas: { decks: DECKS(1, [[2, 'pending'], [1, 'active']]), deckOp: { kind: 'activate', deckId: 2, requestId: 'r', state: 'unknown' } } }));
    assert.match(t.role('deck-status').textContent, /not known\. .*the same request is sent/, 'not active yet: the repeat stays');
  });

  test('a new session empties the PIN field; nothing hostile is markup', () => {
    const t = deckPanel();
    t.p.update(state({ sessionInfo: INFO(MAIN), cartelas: { decks: { activeDeckId: 1, decks: [{ id: 1, label: HOSTILE, status: 'active', cardCount: 400 }] } } }));
    assert.equal(all(t.p.element).some((n) => ['img', 'script'].includes(n.tagName?.toLowerCase())), false);
    t.role('deck-pin').value = '48';
    t.p.update(state({ sessionInfo: { ...INFO(MAIN), userId: 'u2' }, cartelas: { decks: DECKS(1, [[1, 'active']]) } }));
    assert.equal(t.role('deck-pin').value, '');
  });
});
