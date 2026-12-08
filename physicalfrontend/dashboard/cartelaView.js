// @ts-check
// The Cartelas tab (Stage S3d-2a): the registered cartelas as GET /cartelas last returned them, each with its status in the live
// round (cartelaRules.js, from the sold numbers of GET /rounds/:id/sales and the round state of GET /dashboard), a search, four
// filters, and registration by number list. Built once and updated in place, so the search and list inputs keep their text and
// focus (a container is refilled only when the elements it should hold change). Text only (dom.js). It sends nothing itself:
// the buttons call handlers and cartelaActions.js does the work.
// Shown only with cartela.view; registering only with cartela.register (GET /session actions). Registering asks first, with the
// exact list that will be sent. Search, filter and the question are forgotten when the session changes. Nothing here offers
// unregistering or deleting a cartela, and nothing names who registered one (an internal account id).
// Card decks (P5-B1): the active deck is always named (cartelas are registered into it). The deck panel (create a deck, activate the
// pending one) is shown only with card.deck.manage and when the page gives its two handlers. It asks for the PIN each time; the
// PIN field is emptied after every attempt and the PIN is never kept here.

import { el, setChildren } from './dom.js';
import { setStatusLine } from './components.js';
import { CARTELA_MAX, FILTERS, cartelaRows, checkList, compactRanges, statusText } from './cartelaRules.js';
import { CARTELAS_BUSY, DECK_BUSY, REGISTER_BUSY, SOLD_BUSY, cartelaStateOf } from './cartelaActions.js';
import { PIN_LENGTH } from './pinRules.js';
import { stateLabel } from './overviewView.js';
import { liveRoundOf } from './roundActions.js';

/** @typedef {import('./store.js').DashboardState} DashboardState */

/**
 * @typedef {object} CartelaHandlers
 * @property {() => unknown} onReload
 * @property {(list: string) => Promise<boolean>} onRegister  true when the registration was confirmed by the cartela list
 * @property {() => unknown} onCheckAgain
 * @property {() => unknown} onSendAgain
 * @property {() => unknown} onSetAside
 * @property {(pin: string) => unknown} [onCreateDeck]  main admin: a new pending deck
 * @property {(deckId: number, pin: string) => unknown} [onActivateDeck]  main admin: activate the pending deck
 */

/** @param {Document} doc @param {Element} parent @param {readonly (Node | null)[]} nodes */
function place(doc, parent, nodes) {
  const want = /** @type {Node[]} */ (nodes.filter((n) => n !== null));
  const now = parent.childNodes;
  if (want.length === now.length && want.every((n, i) => now[i] === n)) return; // unchanged: a focused input keeps its focus
  setChildren(doc, parent, want);
}

/**
 * @param {Document} doc @param {string} text @param {string} role @param {() => void} onClick @param {string} [cls]
 * @returns {HTMLButtonElement}
 */
function button(doc, text, role, onClick, cls) {
  const b = /** @type {HTMLButtonElement} */ (el(doc, 'button', { attrs: { type: 'button', 'data-role': role, ...(cls ? { class: cls } : {}) } }, text));
  b.addEventListener('click', () => {
    if (!b.disabled) onClick();
  });
  return b;
}

const plural = (/** @type {number} */ n) => `${n} cartela${n === 1 ? '' : 's'}`;

/**
 * @param {Document} doc
 * @param {CartelaHandlers} h
 * @returns {{ element: HTMLElement, update: (s: DashboardState) => void }}
 */
export function buildCartelaPanel(doc, h) {
  /** @type {DashboardState | null} */ let last = null;
  /** @type {unknown} */ let sessionKey = null;
  let query = '';
  let filter = 'all';
  /** @type {{ list: string, count: number } | null} */ let question = null;
  let listKey = '';
  const again = () => {
    if (last !== null) update(last);
  };

  const reload = button(doc, 'Reload the board', 'cartelas-reload', () => h.onReload(), 'secondary');
  const summary = el(doc, 'p', { attrs: { 'data-role': 'cartelas-summary' } });
  const roundLine = el(doc, 'p', { attrs: { class: 'muted', 'data-role': 'cartelas-round' } });
  const deckLine = el(doc, 'p', { attrs: { 'data-role': 'cartelas-deck' } });

  // the deck panel (main admin)
  const deckPin = /** @type {HTMLInputElement} */ (el(doc, 'input', {
    attrs: { id: 'deck-pin', name: 'deck-pin', type: 'password', inputmode: 'numeric', autocomplete: 'off', maxlength: String(PIN_LENGTH), 'data-role': 'deck-pin' },
  }));
  const takePin = () => {
    const pin = deckPin.value;
    deckPin.value = '';
    return pin;
  };
  const deckList = el(doc, 'ul', { attrs: { 'data-role': 'deck-list' } });
  const deckStatus = el(doc, 'p', { attrs: { class: 'note', 'aria-live': 'polite', 'data-role': 'deck-status' } });
  const createDeck = button(doc, 'Create a new deck', 'deck-create', () => { if (h.onCreateDeck) void h.onCreateDeck(takePin()); });
  /** @type {number | null} */ let pendingDeckId = null;
  const activateDeck = button(doc, 'Activate the new deck', 'deck-activate', () => {
    if (h.onActivateDeck && pendingDeckId !== null) void h.onActivateDeck(pendingDeckId, takePin());
  });
  const deckCard = el(doc, 'article', { attrs: { class: 'card', 'data-role': 'deck-card' } },
    el(doc, 'h3', {}, 'Card decks'),
    el(doc, 'p', { attrs: { class: 'note' } }, 'A deck is 400 cards. A new deck waits until it is activated; activating it retires the deck in use and is possible only while no round is live. Cartelas are then registered into the new deck.'),
    deckList,
    el(doc, 'label', { attrs: { for: 'deck-pin' } }, 'Your PIN'), deckPin,
    el(doc, 'div', { attrs: { class: 'header-controls' } }, createDeck, activateDeck),
    deckStatus);
  const denied = el(doc, 'p', { attrs: { 'data-role': 'cartelas-denied' } }, 'This account cannot view cartelas.');

  // search and filters
  const search = /** @type {HTMLInputElement} */ (el(doc, 'input', {
    attrs: { id: 'cartela-search', name: 'cartela-search', type: 'text', autocomplete: 'off', spellcheck: 'false', maxlength: '12', 'data-role': 'cartela-search' },
    on: { input: () => { query = search.value; again(); } },
  }));
  const filterButtons = FILTERS.map((f) => ({ f, b: button(doc, f.label, `filter-${f.id}`, () => { filter = f.id; again(); }, 'secondary') }));
  const listInfo = el(doc, 'p', { attrs: { class: 'muted', 'aria-live': 'polite', 'data-role': 'cartela-list-info' } });
  const list = el(doc, 'ul', { attrs: { 'data-role': 'cartela-list' } });
  const missing = el(doc, 'p', { attrs: { 'data-role': 'unregistered-list' } });
  const listBox = el(doc, 'div', { attrs: { 'data-role': 'cartela-list-box' } });
  const browse = el(doc, 'article', { attrs: { class: 'card', 'data-role': 'cartela-browse' } },
    el(doc, 'h3', {}, 'Registered cartelas'),
    el(doc, 'label', { attrs: { for: 'cartela-search' } }, 'Search by number or printed code'), search,
    el(doc, 'div', { attrs: { class: 'header-controls', role: 'group', 'aria-label': 'Show', 'data-role': 'cartela-filters' } }, filterButtons.map((x) => x.b)),
    listInfo, listBox);

  // registration
  const listInput = /** @type {HTMLInputElement} */ (el(doc, 'input', {
    attrs: { id: 'register-list', name: 'register-list', type: 'text', autocomplete: 'off', spellcheck: 'false', maxlength: '4096', 'data-role': 'register-list' },
    on: { input: () => { if (question !== null) { question = null; again(); } } },
  }));
  const checkButton = /** @type {HTMLButtonElement} */ (el(doc, 'button', { attrs: { type: 'submit', 'data-role': 'register-check' } }, 'Check the list'));
  const formError = el(doc, 'p', { attrs: { class: 'note', 'aria-live': 'polite', 'data-role': 'register-error' } });
  const form = el(doc, 'form', {
    attrs: { novalidate: true, 'aria-label': 'Register cartelas', 'data-role': 'register-form' },
    on: {
      submit: (e) => {
        e.preventDefault();
        if (checkButton.disabled) return;
        const c = checkList(listInput.value);
        formError.textContent = c.ok ? '' : c.message;
        question = c.ok ? { list: c.list, count: c.numbers.length } : null;
        again();
      },
    },
  }, el(doc, 'label', { attrs: { for: 'register-list' } }, 'Cartela numbers to register: numbers and ranges, such as 1-20, 35'), listInput, checkButton);
  const questionText = el(doc, 'p', { attrs: { 'data-role': 'register-question' } });
  const confirm = button(doc, 'Register', 'register-confirm', () => {
    if (question === null) return;
    const sent = question.list;
    const typed = listInput.value; // the exact text that was submitted
    question = null;
    again();
    void h.onRegister(sent).then((ok) => {
      // cleared only when confirmed and still the submitted text: a newer list typed meanwhile is kept, and so is the list
      // after a refusal or while not confirmed, so the operator can correct it
      if (ok && listInput.value === typed) listInput.value = '';
    });
  });
  const cancel = button(doc, 'Change the list', 'register-cancel', () => { question = null; again(); }, 'secondary');
  const pendingText = el(doc, 'p', { attrs: { 'aria-live': 'polite', 'data-role': 'register-pending-text' } });
  const checkAgain = button(doc, 'Check the list again', 'register-check-again', () => h.onCheckAgain());
  const sendAgain = button(doc, 'Send the same list again', 'register-send-again', () => h.onSendAgain(), 'secondary');
  const setAside = button(doc, 'Set it aside', 'register-set-aside', () => h.onSetAside(), 'secondary');
  const registerBox = el(doc, 'div', { attrs: { 'data-role': 'register-box' } });
  const registerCard = el(doc, 'article', { attrs: { class: 'card', 'data-role': 'register-card' } },
    el(doc, 'h3', {}, 'Register cartelas'),
    el(doc, 'p', { attrs: { class: 'note' } }, `All or nothing: if any number in the list is already registered, none are. Numbers 1 to ${CARTELA_MAX}.`),
    registerBox);

  const notes = el(doc, 'article', { attrs: { class: 'card', 'data-role': 'cartelas-notes' } },
    el(doc, 'h3', {}, 'Not in this version'),
    el(doc, 'ul', { attrs: { class: 'notes' } },
      el(doc, 'li', {}, 'Unregistering or deleting a cartela is not available.'),
      el(doc, 'li', {}, 'Cartelas registered by another operator appear after Reload the board.'),
      el(doc, 'li', {}, 'Printed codes cannot be registered here: register by number.')));

  const grid = el(doc, 'div', { attrs: { class: 'grid' } });
  const element = el(doc, 'section', { attrs: { class: 'overview', 'data-role': 'cartelas-panel' } },
    el(doc, 'div', { attrs: { class: 'overview-head' } }, el(doc, 'h2', {}, 'Cartelas'), reload), summary, deckLine, roundLine, grid);

  /** @param {DashboardState} s */
  function update(s) {
    last = s;
    if (s.sessionInfo !== sessionKey) { // another session: nothing typed or chosen in the last one stays
      sessionKey = s.sessionInfo;
      query = '';
      filter = 'all';
      question = null;
      search.value = '';
      listInput.value = '';
      formError.textContent = '';
      deckPin.value = '';
      listKey = '';
    }
    const actions = s.sessionInfo?.actions ?? [];
    const has = (/** @type {string} */ a) => actions.includes(a);
    const c = cartelaStateOf(s);
    const live = liveRoundOf(s);
    const loading = s.busy[CARTELAS_BUSY] === true || s.busy[SOLD_BUSY] === true;
    element.setAttribute('aria-busy', loading ? 'true' : 'false');
    reload.disabled = loading;

    if (!has('cartela.view')) {
      setChildren(doc, summary);
      roundLine.textContent = '';
      deckLine.textContent = '';
      place(doc, grid, [denied]);
      return;
    }
    const manage = has('card.deck.manage') && h.onCreateDeck !== undefined && h.onActivateDeck !== undefined;
    place(doc, grid, [manage ? deckCard : null, browse, has('cartela.register') ? registerCard : null, notes]);

    // decks
    const d = c.decks ?? null;
    const active = d === null ? null : d.decks.find((x) => x.id === d.activeDeckId) ?? null;
    // redesign UI-3: a line that says there is nothing to show is drawn as an empty state (the same words)
    setStatusLine(doc, deckLine, d === null
      ? 'Loading the decks…'
      : active === null
        ? 'No deck is active: cartelas cannot be registered and no round can be created until the main admin activates a deck.'
        : `Active deck: ${active.label} (${active.cardCount} cards). Cartelas are registered into it.`, d !== null && active === null);
    if (manage) {
      const pendingDeck = d === null ? null : d.decks.find((x) => x.status === 'pending') ?? null;
      pendingDeckId = pendingDeck === null ? null : pendingDeck.id;
      const deckKey = JSON.stringify(d === null ? null : d.decks.map((x) => [x.id, x.status]));
      if (deckList.getAttribute('data-key') !== deckKey) {
        deckList.setAttribute('data-key', deckKey);
        const word = { pending: 'waiting to be activated', active: 'active', retired: 'retired' };
        setChildren(doc, deckList, (d?.decks ?? []).map((x) => el(doc, 'li', {}, `${x.label}: ${word[x.status]}, ${x.cardCount} cards`)));
      }
      const deckWorking = s.busy[DECK_BUSY] === true;
      const op = c.deckOp ?? null;
      // a creation whose outcome is not known may be repeated (same request id: the backend replays it) even if its deck now shows
      const repeatCreate = op !== null && op.state === 'unknown' && op.kind === 'create';
      createDeck.disabled = deckWorking || d === null || (pendingDeck !== null && !repeatCreate);
      activateDeck.disabled = deckWorking || pendingDeck === null || live !== null;
      activateDeck.textContent = pendingDeck === null ? 'Activate the new deck' : `Activate ${pendingDeck.label}`;
      deckPin.disabled = deckWorking;
      const activeNow = op !== null && op.kind === 'activate' && d !== null && d.activeDeckId === op.deckId; // it went through
      deckStatus.textContent = op !== null && op.state === 'sending'
        ? 'Sending…'
        : op !== null && op.state === 'unknown' && activeNow
          ? `${active?.label ?? 'The deck'} is the active deck now.`
          : op !== null && op.state === 'unknown'
          ? `The outcome of the last ${op.kind === 'create' ? 'creation' : 'activation'} is not known. Do it again: the same request is sent, so it cannot happen twice.`
          : pendingDeck !== null && live !== null
            ? `${pendingDeck.label} can be activated once no round is live.`
            : '';
    }

    setStatusLine(doc, summary, c.list === null ? 'Loading the cartelas…' : `${c.list.length} of ${CARTELA_MAX} cartelas registered.`, c.list !== null && c.list.length === 0);
    const sold = live !== null && c.sold !== null && c.sold.roundId === live.round.id ? c.sold.numbers : null;
    setStatusLine(doc, roundLine, live === null
      ? 'No live round: no cartela is sold now.'
      : sold === null
        ? `Round ${live.round.roundNumber} (${stateLabel(live.round.state)}): loading which cartelas are sold…`
        : `Sale status is for round ${live.round.roundNumber} (${stateLabel(live.round.state)}): ${plural(sold.length)} sold.`, live === null);

    for (const { f, b } of filterButtons) {
      const here = f.id === filter;
      b.disabled = here;
      b.textContent = here ? `${f.label} (shown)` : f.label;
    }

    // the list, rebuilt only when what it shows changed
    const key = JSON.stringify([c.list === null ? null : c.list.map((x) => x.number), live?.round.id ?? null, live?.round.state ?? null, sold, filter, query]);
    if (key !== listKey) {
      listKey = key;
      if (c.list === null) {
        setChildren(doc, list);
        place(doc, listBox, [list]);
        setStatusLine(doc, listInfo, 'Loading the cartelas…', false);
      } else {
        const r = cartelaRows({ registered: c.list.map((x) => x.number), sold, roundState: live === null ? null : live.round.state, filter, query });
        if (r.kind === 'unregistered') {
          missing.textContent = r.numbers.length === 0 ? 'None.' : compactRanges(r.numbers);
          place(doc, listBox, [missing]);
          setStatusLine(doc, listInfo, `${plural(r.numbers.length)} not registered${query.trim() === '' ? '' : ' match the search'}.`, false);
        } else {
          setChildren(doc, list, r.rows.map((x) => el(doc, 'li', {}, `${x.code} (number ${x.number}): ${x.known ? statusText(x.status, live !== null) : 'sale status loading…'}`)));
          place(doc, listBox, [list]);
          const waiting = live !== null && sold === null && (filter === 'available' || filter === 'sold');
          // redesign UI-3: no cartela registered is the empty state, not "Showing 0 of 0."
          setStatusLine(doc, listInfo, waiting ? 'Loading which cartelas are sold in this round…' : c.list.length === 0 ? 'No cartelas registered yet.' : `Showing ${r.rows.length} of ${c.list.length}.`, !waiting && c.list.length === 0);
        }
      }
    }

    // registration: the form, the question, or the registration that is not confirmed yet
    const working = s.busy[REGISTER_BUSY] === true;
    const p = c.pending;
    listInput.disabled = working || p !== null;
    checkButton.disabled = working || p !== null;
    confirm.disabled = working || p !== null;
    checkAgain.disabled = working;
    sendAgain.disabled = working;
    setAside.disabled = working;
    if (p !== null) {
      question = null;
      pendingText.textContent = p.state === 'sending'
        ? `Registering ${plural(p.numbers.length)}: ${p.list}…`
        : p.state === 'checking'
          ? `Checking the cartela list for ${p.list}…`
          : `Not confirmed: ${p.list} (${plural(p.numbers.length)}). Nothing is sent again by itself.`;
      place(doc, registerBox, [form, pendingText, ...(p.state === 'unconfirmed' ? [checkAgain, sendAgain, setAside] : [])]);
    } else if (question !== null) {
      questionText.textContent = `Register ${plural(question.count)}: ${question.list}?`;
      confirm.textContent = `Register ${plural(question.count)}`;
      place(doc, registerBox, [form, questionText, confirm, cancel]);
    } else {
      place(doc, registerBox, [form, formError]);
    }
  }

  return { element, update };
}
