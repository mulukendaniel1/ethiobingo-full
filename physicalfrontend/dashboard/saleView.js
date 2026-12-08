// @ts-check
// The Sales tab (Stage S3d-2b): the sales of one round as GET /rounds/:id/sales last returned them (cartela, player label, price,
// seller, time), the sale and player counts and the total; a search and a seller filter; the round picker with "Back to the live
// round"; the sell form, which asks first; and the sale that is not settled, with its check, send-again and set-aside buttons.
// Built once and updated in place, so the inputs keep their text and focus (a container is refilled only when the elements it
// should hold change). Text only (dom.js): player labels are shown with text nodes, never as markup. It sends nothing itself:
// the buttons call handlers and saleActions.js does the work.
// Shown only with cartela.view; the form only with cartela.sell, for the live selling round (sellState says why not). Older
// rounds are read-only. Sellers are "You", "Another operator" or "Operator", never an account. Search, filter, the question and
// both inputs are forgotten when the session changes. Nothing here voids, refunds or deletes a sale.

import { el, setChildren } from './dom.js';
import { setStatusLine } from './components.js';
import { SELLER_FILTERS, checkSaleInput, saleRows, saleTime, salesTotal, sellerText } from './saleRules.js';
import { LIST_BUSY, ROUNDS_BUSY, SALE_BUSY, saleStateOf, sellState, shownRound, shownRoundId } from './saleActions.js';
import { stateLabel } from './overviewView.js';
import { liveRoundOf } from './roundActions.js';
import { formatEtb } from './rules.js';

/** @typedef {import('./store.js').DashboardState} DashboardState */

/**
 * @typedef {object} SaleHandlers
 * @property {() => unknown} onReload
 * @property {(roundId: string) => unknown} onSelectRound
 * @property {() => unknown} onFollowLive
 * @property {(cartela: string, playerLabel: string) => Promise<boolean>} onSubmitSale  true when the sale is recorded
 * @property {() => unknown} onCheck
 * @property {() => unknown} onRetry
 * @property {() => unknown} onSetAside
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

/**
 * @param {Document} doc
 * @param {SaleHandlers} h
 * @returns {{ element: HTMLElement, update: (s: DashboardState) => void }}
 */
export function buildSalePanel(doc, h) {
  /** @type {DashboardState | null} */ let last = null;
  /** @type {unknown} */ let sessionKey = null;
  let query = '';
  let seller = 'all';
  /** @type {{ cartela: string, label: string, text: string } | null} */ let question = null;
  let listKey = '';
  let roundsKey = '';
  const again = () => {
    if (last !== null) update(last);
  };

  const reload = button(doc, 'Reload sales', 'sales-reload', () => h.onReload(), 'secondary');
  const roundLine = el(doc, 'p', { attrs: { 'data-role': 'sales-round' } });
  const summary = el(doc, 'p', { attrs: { 'data-role': 'sales-summary' } });
  const liveHint = el(doc, 'p', { attrs: { class: 'note', 'data-role': 'sales-live-hint' } });
  const backToLive = button(doc, 'Back to the live round', 'sales-back-to-live', () => h.onFollowLive());
  const denied = el(doc, 'p', { attrs: { 'data-role': 'sales-denied' } }, 'This account cannot view sales.');

  // the round picker
  const roundList = el(doc, 'div', { attrs: { class: 'header-controls', role: 'group', 'aria-label': 'Round', 'data-role': 'sales-round-list' } });
  const roundCard = el(doc, 'article', { attrs: { class: 'card', 'data-role': 'sales-rounds' } }, el(doc, 'h3', {}, 'Round'), roundList);

  // search, filter, list
  const search = /** @type {HTMLInputElement} */ (el(doc, 'input', {
    attrs: { id: 'sale-search', name: 'sale-search', type: 'text', autocomplete: 'off', spellcheck: 'false', maxlength: '40', 'data-role': 'sale-search' },
    on: { input: () => { query = search.value; again(); } },
  }));
  const sellerButtons = SELLER_FILTERS.map((f) => ({ f, b: button(doc, f.label, `seller-${f.id}`, () => { seller = f.id; again(); }, 'secondary') }));
  const sellerGroup = el(doc, 'div', { attrs: { class: 'header-controls', role: 'group', 'aria-label': 'Seller', 'data-role': 'sale-sellers' } }, sellerButtons.map((x) => x.b));
  const filterBox = el(doc, 'div', { attrs: { 'data-role': 'sale-filter-box' } });
  const listInfo = el(doc, 'p', { attrs: { class: 'muted', 'aria-live': 'polite', 'data-role': 'sale-list-info' } });
  const list = el(doc, 'ul', { attrs: { 'data-role': 'sale-list' } });
  const listCard = el(doc, 'article', { attrs: { class: 'card', 'data-role': 'sale-browse' } },
    el(doc, 'h3', {}, 'Sales'),
    el(doc, 'label', { attrs: { for: 'sale-search' } }, 'Search by cartela number, printed code or player label'), search,
    filterBox, listInfo, list);

  // the sell form
  const cartelaInput = /** @type {HTMLInputElement} */ (el(doc, 'input', {
    attrs: { id: 'sell-cartela', name: 'sell-cartela', type: 'text', autocomplete: 'off', spellcheck: 'false', maxlength: '12', 'data-role': 'sell-cartela' },
    on: { input: () => { if (question !== null) { question = null; again(); } } },
  }));
  const labelInput = /** @type {HTMLInputElement} */ (el(doc, 'input', {
    attrs: { id: 'sell-label', name: 'sell-label', type: 'text', autocomplete: 'off', spellcheck: 'false', maxlength: '200', 'data-role': 'sell-label' },
    on: { input: () => { if (question !== null) { question = null; again(); } } },
  }));
  const checkButton = /** @type {HTMLButtonElement} */ (el(doc, 'button', { attrs: { type: 'submit', 'data-role': 'sell-check' } }, 'Check the sale'));
  const formError = el(doc, 'p', { attrs: { class: 'note', 'aria-live': 'polite', 'data-role': 'sell-error' } });
  const blocked = el(doc, 'p', { attrs: { class: 'muted', 'data-role': 'sell-blocked' } });
  const price = el(doc, 'p', { attrs: { 'data-role': 'sell-price' } });
  const form = el(doc, 'form', {
    attrs: { novalidate: true, 'aria-label': 'Sell a cartela', 'data-role': 'sell-form' },
    on: {
      submit: (e) => {
        e.preventDefault();
        if (checkButton.disabled) return;
        const c = checkSaleInput(cartelaInput.value, labelInput.value);
        formError.textContent = c.ok ? '' : c.message;
        question = c.ok ? { cartela: cartelaInput.value, label: labelInput.value, text: `cartela ${c.cartelaCode} (number ${c.cartelaNumber})` } : null;
        again();
      },
    },
  },
  el(doc, 'label', { attrs: { for: 'sell-cartela' } }, 'Cartela number or printed code'), cartelaInput,
  el(doc, 'label', { attrs: { for: 'sell-label' } }, 'Player label (a name or phone number)'), labelInput,
  checkButton);
  const questionText = el(doc, 'p', { attrs: { 'data-role': 'sell-question' } });
  const confirm = button(doc, 'Sell', 'sell-confirm', () => {
    if (question === null) return;
    const typed = question;
    question = null;
    again();
    void h.onSubmitSale(typed.cartela, typed.label).then((ok) => {
      // cleared only when recorded and still what was submitted: a newer entry is kept, and so is the entry after a refusal
      if (ok && cartelaInput.value === typed.cartela && labelInput.value === typed.label) {
        cartelaInput.value = '';
        labelInput.value = '';
      }
    });
  });
  const cancel = button(doc, 'Change the sale', 'sell-cancel', () => { question = null; again(); }, 'secondary');
  const sellBox = el(doc, 'div', { attrs: { 'data-role': 'sell-box' } });
  const sellCard = el(doc, 'article', { attrs: { class: 'card', 'data-role': 'sell-card' } }, el(doc, 'h3', {}, 'Sell a cartela'), price, sellBox);
  const readOnly = el(doc, 'p', { attrs: { class: 'note', 'data-role': 'sales-read-only' } }, 'An older round is shown: it is read-only.');

  // the sale that is not settled
  const pendingText = el(doc, 'p', { attrs: { 'aria-live': 'polite', 'data-role': 'sale-pending-text' } });
  const pendingLabel = el(doc, 'p', { attrs: { class: 'muted', 'data-role': 'sale-pending-label' } });
  const checkSale = button(doc, "Check the round's sales", 'sale-check', () => h.onCheck());
  const retry = button(doc, 'Send the same sale again', 'sale-retry', () => h.onRetry(), 'secondary');
  const setAside = button(doc, 'Set it aside', 'sale-set-aside', () => h.onSetAside(), 'secondary');
  const pendingBox = el(doc, 'div', { attrs: { 'data-role': 'sale-pending-box' } });
  const pendingCard = el(doc, 'article', { attrs: { class: 'card', 'data-role': 'sale-pending' } }, el(doc, 'h3', {}, 'Sale not settled'), pendingBox);

  const notes = el(doc, 'article', { attrs: { class: 'card', 'data-role': 'sales-notes' } },
    el(doc, 'h3', {}, 'Not in this version'),
    el(doc, 'ul', { attrs: { class: 'notes' } },
      el(doc, 'li', {}, 'Voiding or refunding a sale is not available.'),
      el(doc, 'li', {}, 'Sellers are shown as you or another operator, never by account.'),
      el(doc, 'li', {}, 'The player limit is checked by the server when a sale is sent.')));

  const grid = el(doc, 'div', { attrs: { class: 'grid' } });
  const element = el(doc, 'section', { attrs: { class: 'overview', 'data-role': 'sales-panel' } },
    el(doc, 'div', { attrs: { class: 'overview-head' } }, el(doc, 'h2', {}, 'Sales'), reload), roundLine, summary, liveHint, grid);

  /** @param {DashboardState} s */
  function update(s) {
    last = s;
    if (s.sessionInfo !== sessionKey) { // another session: nothing typed or chosen in the last one stays
      sessionKey = s.sessionInfo;
      query = '';
      seller = 'all';
      question = null;
      search.value = '';
      cartelaInput.value = '';
      labelInput.value = '';
      formError.textContent = '';
      listKey = '';
      roundsKey = '';
    }
    const actions = s.sessionInfo?.actions ?? [];
    const c = saleStateOf(s);
    const live = liveRoundOf(s);
    const shownId = shownRoundId(s);
    const round = shownRound(s);
    const loading = s.busy[LIST_BUSY] === true || s.busy[ROUNDS_BUSY] === true;
    element.setAttribute('aria-busy', loading ? 'true' : 'false');
    reload.disabled = loading;

    if (!actions.includes('cartela.view')) {
      roundLine.textContent = '';
      summary.textContent = '';
      liveHint.textContent = '';
      place(doc, grid, [denied]);
      return;
    }

    // the round line, the summary and the live hint
    const following = c.selection.followLiveRound;
    // redesign UI-3: a line that says there is nothing to show is drawn as an empty state (the same words)
    setStatusLine(doc, roundLine, shownId === null
      ? 'No live round: nothing is being sold.'
      : round === null
        ? 'Loading the round…'
        : `Round ${round.roundNumber} (${stateLabel(round.state)}), ${formatEtb(round.priceSantim)} a cartela${following ? ', the live round' : ''}.`, shownId === null);
    const shownList = c.list !== null && c.list.roundId === shownId ? c.list : null;
    summary.textContent = shownId === null
      ? ''
      : shownList === null
        ? 'Loading the sales…'
        : `${shownList.saleCount} sale${shownList.saleCount === 1 ? '' : 's'}, ${shownList.playerCount} player${shownList.playerCount === 1 ? '' : 's'}${round !== null ? ` of ${round.playerLimit}` : ''}, ${salesTotal(shownList.sales)} in all.`;
    liveHint.textContent = !following && live !== null && live.round.id !== shownId ? `Round ${live.round.roundNumber} is live.` : '';

    // the round picker, rebuilt only when the rounds or the shown one change
    const rounds = c.rounds ?? [];
    const rKey = JSON.stringify([rounds.map((r) => [r.id, r.state]), shownId, following, live?.round.id ?? null]);
    if (rKey !== roundsKey) {
      roundsKey = rKey;
      const picks = rounds.map((r) => {
        const here = r.id === shownId;
        const b = button(doc, `Round ${r.roundNumber} (${stateLabel(r.state)})${r.id === (live?.round.id ?? null) ? ', live' : ''}${here ? ' (shown)' : ''}`, `round-pick-${r.id}`, () => h.onSelectRound(r.id), 'secondary');
        b.disabled = here;
        return b;
      });
      setChildren(doc, roundList, following ? picks : [backToLive, ...picks]);
    }

    // the list, rebuilt only when what it shows changed
    const known = shownList !== null && shownList.sales.every((x) => x.byMe !== null);
    if (!known) seller = 'all';
    for (const { f, b } of sellerButtons) {
      const here = f.id === seller;
      b.disabled = here;
      b.textContent = here ? `${f.label} (shown)` : f.label;
    }
    place(doc, filterBox, known ? [sellerGroup] : []);
    const timeZone = /** @type {{ overview?: { day?: { timeZone?: unknown } } } | null} */ (s.overview)?.overview?.day?.timeZone;
    const key = JSON.stringify([shownId, shownList, query, seller, timeZone ?? null]);
    if (key !== listKey) {
      listKey = key;
      if (shownList === null) {
        setChildren(doc, list);
        setStatusLine(doc, listInfo, shownId === null ? '' : 'Loading the sales…', false);
      } else {
        const rows = saleRows({ sales: shownList.sales, query, seller });
        setChildren(doc, list, rows.map((x) => el(doc, 'li', {},
          `${x.cartelaCode} (number ${x.cartelaNumber}): `, x.playerLabel,
          `, ${formatEtb(x.priceSantim)}, sold by ${sellerText(x.byMe)} at ${saleTime(x.soldAt, timeZone)}`)));
        setStatusLine(doc, listInfo, shownList.sales.length === 0 ? 'No sales in this round yet.' : `Showing ${rows.length} of ${shownList.sales.length}.`, shownList.sales.length === 0);
      }
    }

    // the sell form, the question, or the read-only note
    const canView = actions.includes('cartela.sell');
    const isOlder = !following && shownId !== (live?.round.id ?? null);
    const st = sellState(s);
    const a = c.attempt;
    const working = s.busy[SALE_BUSY] === true;
    cartelaInput.disabled = a !== null;
    labelInput.disabled = a !== null;
    checkButton.disabled = !st.allowed;
    confirm.disabled = !st.allowed;
    blocked.textContent = st.allowed ? '' : st.reason;
    price.textContent = live !== null ? `Price: ${formatEtb(live.round.priceSantim)} a cartela (round ${live.round.roundNumber}).` : 'No live round.';
    if (!st.allowed) question = null;
    if (question !== null) {
      setChildren(doc, questionText, `Sell ${question.text} for ${live !== null ? formatEtb(live.round.priceSantim) : '—'} to this player: `, question.label.trim(), '?');
      place(doc, sellBox, [form, questionText, confirm, cancel]);
    } else {
      place(doc, sellBox, [form, st.allowed ? formError : blocked]);
    }

    // the sale that is not settled
    if (a !== null) {
      pendingText.textContent = a.state === 'sending'
        ? `Sending the sale of cartela ${a.cartelaCode} (number ${a.cartelaNumber}) in round ${a.roundNumber}…`
        : a.state === 'checking'
          ? `Checking the sales of round ${a.roundNumber} for cartela ${a.cartelaCode}…`
          : a.state === 'uncertain'
            ? `Not known whether cartela ${a.cartelaCode} (number ${a.cartelaNumber}) was sold in round ${a.roundNumber}. Nothing is sent again by itself.`
            : `Cartela ${a.cartelaCode} (number ${a.cartelaNumber}) is not in the sales of round ${a.roundNumber} yet. Nothing is sent again by itself.`;
      setChildren(doc, pendingLabel, 'Player label of this sale: ', a.body.playerLabel);
      checkSale.disabled = working;
      retry.disabled = working;
      setAside.disabled = working;
      const settled = a.state === 'uncertain' || a.state === 'not_found';
      place(doc, pendingBox, [pendingText, pendingLabel, ...(settled ? [checkSale, retry] : []), ...(a.state === 'not_found' ? [setAside] : [])]);
    }

    place(doc, grid, [roundCard, listCard, a !== null ? pendingCard : null, canView ? (isOlder ? readOnly : sellCard) : null, notes]);
  }

  return { element, update };
}
