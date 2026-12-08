// @ts-check
// An operator's own subscription on the Subscriptions tab: their subscription, the plans offered, a payment request form and their
// last 20 requests. Built once and updated in place. Text only (dom.js). It sends nothing itself: its buttons and form call handlers
// and myPaymentActions.js does the work. Only the existing dashboard.css classes (grid, card, stat, note, status, secondary,
// header-controls): the plan cards are a grid of four columns, two below 1280 px and one below 768 px.
//   who        subscriptionRules.js subscriptionChoice: 'pay' (an operator) gets the page; 'pay_unavailable' (an operator whose
//              backend does not offer it) gets a note and nothing is sent; anyone else gets nothing here (subscriptionView.js).
//   states     loading, a failed load (what it means, kept next to the data loaded before), not loaded yet, and empty lists.
//   plans      days and the main admin's price. Choose… opens the form for that plan; the price is shown, never typed.
//   form       Telebirr (the transaction id from the payment SMS, required) or Cash (no reference: the main admin confirms it by
//              hand). There is no PIN: the main admin's approval, with their PIN, is what starts the subscription.
//   open       while a request waits for the main admin, it is shown instead of the form; once it has waited past its window,
//              the form comes back and says that sending a new request marks the old one expired.
//   requests   newest first: plan, amount, method, reference, status, dates, and the main admin's reason.
//   clear()    closes the form and empties its field; dashboard.js calls it on every session change, when the tab is left and on
//              pagehide.
//   UI-4       (redesign) the subscription at the top (a badge, a headline, what it means, the last approval), the steps to start
//              or renew and the rules that come with them, the plans as plan cards, each payment request with its status badge.
// Nothing is sent again by itself.

import { el, setChildren } from './dom.js';
import { emptyState, renderCell, sectionError, statusBadge } from './components.js';
import { formatTimestamp } from './timeFormat.js';
import {
  CASH_NOTE, PAY_NOT_OFFERED, PROVIDERS, RENEWAL_RULES, RENEWAL_STEPS, TELEBIRR_NOTE, canRequest, lastApprovedAt, myLoadErrorText, myPaymentRow,
  myPlanCard, mySubscriptionStats, openPayment, renewalTitle, subscriptionHeadline,
} from './myPaymentRules.js';
import { MY_PAYMENT_BUSY, MY_SUBSCRIPTION_BUSY } from './myPaymentActions.js';
import { PAYMENT_STATUS_TONE, subscriptionChoice } from './subscriptionRules.js';

/** @typedef {import('./store.js').DashboardState} DashboardState */
/** @typedef {import('./myPaymentActions.js').MyPaymentOutcome} MyPaymentOutcome */
/** @typedef {import('./myPaymentRules.js').Mine} Mine */
/** @typedef {import('./myPaymentRules.js').Stats} Stats */

/**
 * @typedef {object} MyPaymentHandlers
 * @property {() => Promise<unknown>} onReload  GET /subscriptions/mine
 * @property {(plan: string, provider: 'telebirr' | 'cash', transactionText: string, priceSantim: number) => Promise<MyPaymentOutcome>} onSubmit
 */

/** @param {Document} doc @param {Element} parent @param {readonly (Node | null)[]} nodes */
function place(doc, parent, nodes) {
  const want = /** @type {Node[]} */ (nodes.filter((n) => n !== null));
  const now = parent.childNodes;
  if (want.length === now.length && want.every((n, i) => now[i] === n)) return; // unchanged: a focused input keeps its focus
  setChildren(doc, parent, want);
}

/** @param {unknown} v @returns {{ mine: Mine | null, error: { status: number, code: string, message: string } | null }} */
const slotOf = (v) => {
  const d = /** @type {{ mine?: unknown, error?: unknown } | null} */ (typeof v === 'object' ? v : null);
  if (d === null) return { mine: null, error: null };
  const mine = typeof d.mine === 'object' && d.mine !== null ? /** @type {Mine} */ (d.mine) : null;
  const error = typeof d.error === 'object' && d.error !== null ? /** @type {{ status: number, code: string, message: string }} */ (d.error) : null;
  return { mine, error };
};

/** Label and value rows; statuses as badges (redesign UI-3). @param {Document} doc @param {Stats} stats */
const statList = (doc, stats) => el(doc, 'dl', {}, stats.map(([label, value]) => el(doc, 'div', { attrs: { class: 'stat' } }, el(doc, 'dt', {}, label), el(doc, 'dd', {}, renderCell(doc, value)))));

/**
 * @param {Document} doc
 * @param {MyPaymentHandlers} h
 * @returns {{ element: HTMLElement, update: (s: DashboardState) => void, clear: () => void }}
 */
export function buildMyPaymentPanel(doc, h) {
  /** @type {DashboardState | null} */ let last = null;
  /** @type {string | null} */ let chosen = null; // the plan code the form is open for
  /** @type {'telebirr' | 'cash'} */ let method = 'telebirr';
  let shown = ''; // the data the lists were built from
  /** @type {HTMLButtonElement[]} */ let planButtons = [];
  const again = () => {
    if (last !== null) update(last);
  };
  const button = (/** @type {string} */ role, /** @type {string} */ text, /** @type {() => void} */ onClick, secondary = true) => {
    const b = /** @type {HTMLButtonElement} */ (el(doc, 'button', {
      attrs: { type: 'button', ...(secondary ? { class: 'secondary' } : {}), 'data-role': role },
      on: { click: () => { if (!b.disabled) onClick(); } },
    }, text));
    return b;
  };

  const note = el(doc, 'p', { attrs: { class: 'note', 'data-role': 'my-subscription-note' } }, PAY_NOT_OFFERED);
  const noteCard = el(doc, 'article', { attrs: { class: 'card' } }, el(doc, 'h3', {}, 'Your subscription'), note);
  const reloadButton = button('my-subscription-reload', 'Reload', () => void h.onReload());
  const loadLine = el(doc, 'p', { attrs: { class: 'status', 'aria-live': 'polite', 'data-role': 'my-subscription-load' } });
  const loadError = sectionError(doc, 'my-subscription-error', 'Your subscription', () => void h.onReload()); // redesign UI-3: with Retry

  const subscriptionBox = el(doc, 'div', { attrs: { 'data-role': 'my-subscription-stats' } });
  const heroBox = el(doc, 'div', { attrs: { class: 'sub-hero-head', 'data-role': 'my-subscription-hero' } }); // redesign UI-4
  const subscriptionCard = el(doc, 'article', { attrs: { class: 'card sub-hero', 'data-role': 'my-subscription-card' } }, el(doc, 'h3', {}, 'Your subscription'), heroBox, subscriptionBox);
  const renewalTitleLine = el(doc, 'h3', { attrs: { 'data-role': 'my-renewal-title' } });
  const renewalCard = el(doc, 'article', { attrs: { class: 'card renewal', 'data-role': 'my-renewal' } }, renewalTitleLine,
    el(doc, 'ol', { attrs: { class: 'renewal-steps', 'data-role': 'my-renewal-steps' } }, RENEWAL_STEPS.map((t) => el(doc, 'li', {}, t))),
    el(doc, 'ul', { attrs: { class: 'notes', 'data-role': 'my-renewal-rules' } }, RENEWAL_RULES.map((t) => el(doc, 'li', {}, t))));
  const planGrid = el(doc, 'div', { attrs: { class: 'grid', 'data-role': 'my-plans-list' } });
  const plansEmpty = emptyState(doc, 'my-plans-empty', 'No plan is offered at the moment. The main admin sets the plans and their prices.');
  const plansBox = el(doc, 'div', { attrs: { 'data-role': 'my-plans-box' } });

  // ---- the form
  const formTitle = el(doc, 'h3', { attrs: { 'data-role': 'my-payment-form-title' } });
  const formError = el(doc, 'p', { attrs: { class: 'note', 'aria-live': 'polite', 'data-role': 'my-payment-error' } });
  const methodNote = el(doc, 'p', { attrs: { class: 'note', 'data-role': 'my-payment-method-note' } });
  const overdueNote = el(doc, 'p', { attrs: { class: 'note', 'data-role': 'my-payment-overdue-note' } });
  const methodButtons = PROVIDERS.map((p) => ({ p, b: button(`my-payment-method-${p.id}`, p.label, () => { method = p.id; formError.textContent = ''; again(); }) }));
  const txField = /** @type {HTMLInputElement} */ (el(doc, 'input', {
    attrs: { id: 'my-payment-transaction', name: 'my-payment-transaction', type: 'text', autocomplete: 'off', spellcheck: 'false', maxlength: '40', 'data-role': 'my-payment-transaction' },
  }));
  const txLabel = el(doc, 'label', { attrs: { for: 'my-payment-transaction' } }, 'Telebirr transaction id (from your payment SMS)');
  const txBox = el(doc, 'div', { attrs: { 'data-role': 'my-payment-transaction-box' } });
  const submitButton = /** @type {HTMLButtonElement} */ (el(doc, 'button', { attrs: { type: 'submit', 'data-role': 'my-payment-submit' } }, 'Send payment request'));
  const cancelButton = button('my-payment-cancel', 'Cancel', () => {
    closeForm();
    again();
  });
  const amountLine = el(doc, 'p', { attrs: { 'data-role': 'my-payment-amount' } });
  const form = el(doc, 'form', {
    attrs: { novalidate: true, 'aria-label': 'Request a subscription payment', 'data-role': 'my-payment-form' },
    on: {
      submit: (e) => {
        e.preventDefault();
        if (submitButton.disabled || chosen === null || last === null) return;
        formError.textContent = '';
        const { mine } = slotOf(last.mySubscription);
        const plan = mine?.plans.find((p) => p.code === chosen) ?? null;
        if (plan === null) {
          formError.textContent = 'This plan is not offered any more.';
          return;
        }
        const code = chosen;
        void h.onSubmit(code, method, method === 'telebirr' ? txField.value : '', plan.priceSantim).then((o) => {
          if (o.kind === 'done' && chosen === code) closeForm();
          again();
        });
      },
    },
  },
  amountLine,
  el(doc, 'div', { attrs: { class: 'header-controls', 'aria-label': 'Payment method' } }, methodButtons.map((x) => x.b)),
  methodNote, txBox, overdueNote,
  el(doc, 'div', { attrs: { class: 'header-controls' } }, submitButton, cancelButton), formError);
  const formHint = el(doc, 'p', { attrs: { class: 'note', 'data-role': 'my-payment-hint' } }, 'Choose a plan to request a payment. Your subscription starts only when the main admin approves the payment.');
  const openBox = el(doc, 'div', { attrs: { 'data-role': 'my-payment-open' } });
  const formBox = el(doc, 'div', { attrs: { 'data-role': 'my-payment-box' } });
  const formCard = el(doc, 'article', { attrs: { class: 'card', 'data-role': 'my-payment-form-card' } }, formTitle, formBox);

  const paymentList = el(doc, 'ul', { attrs: { class: 'records', 'data-role': 'my-payments-list' } });
  const paymentsEmpty = emptyState(doc, 'my-payments-empty', 'You have not requested a payment yet.');
  const paymentsBox = el(doc, 'div', { attrs: { 'data-role': 'my-payments-box' } });

  const sections = el(doc, 'div', { attrs: { 'data-role': 'my-subscription-sections' } },
    el(doc, 'div', { attrs: { class: 'sub-top' } }, subscriptionCard, renewalCard),
    el(doc, 'h3', {}, 'Plans'), plansBox, formCard,
    el(doc, 'article', { attrs: { class: 'card', 'data-role': 'my-payments-card' } }, el(doc, 'h3', {}, 'Payment history (last 20)'), paymentsBox));
  const dataBox = el(doc, 'div', { attrs: { 'data-role': 'my-subscription-data' } });
  const page = el(doc, 'div', { attrs: { 'data-role': 'my-subscription-page' } },
    el(doc, 'div', { attrs: { class: 'header-controls' } }, reloadButton), loadLine, loadError.element, dataBox);
  const element = el(doc, 'div', { attrs: { 'data-role': 'my-subscription-panel' } });

  function closeForm() {
    chosen = null;
    method = 'telebirr';
    txField.value = '';
    formError.textContent = '';
  }
  /** Closes the form and empties its field. */
  function clear() {
    closeForm();
  }
  /** @param {string} code */
  function choose(code) {
    if (last === null || last.busy[MY_PAYMENT_BUSY] === true) return;
    if (chosen !== code) closeForm();
    chosen = code;
    again();
  }

  /** The lists, built again only when the data changed. @param {Mine} m @param {unknown} tz */
  function buildLists(m, tz) {
    planButtons = [];
    const head = subscriptionHeadline(m);
    const approved = lastApprovedAt(m);
    subscriptionCard.setAttribute('data-state', head.tone);
    setChildren(doc, heroBox, [
      el(doc, 'p', { attrs: { class: 'sub-headline', 'data-role': 'my-subscription-headline' } }, head.headline),
      el(doc, 'p', { attrs: { class: 'muted', 'data-role': 'my-subscription-detail' } }, head.detail),
      approved === null ? null : el(doc, 'p', { attrs: { class: 'muted', 'data-role': 'my-subscription-approved' } }, `Last payment approved ${formatTimestamp(approved)}.`),
    ]);
    renewalTitleLine.textContent = renewalTitle(m);
    setChildren(doc, subscriptionBox, [statList(doc, mySubscriptionStats(m, tz))]);
    setChildren(doc, planGrid, m.plans.map((p) => {
      const c = myPlanCard(p);
      const b = button(`my-plan-choose-${p.code}`, 'Choose…', () => choose(p.code), false);
      planButtons.push(b);
      return el(doc, 'article', { attrs: { class: 'card plan-card', 'data-role': `my-plan-${p.code}` } },
        el(doc, 'h3', {}, c.title), statList(doc, [['Price', c.priceText], ['Days', String(c.days)]]), el(doc, 'div', { attrs: { class: 'header-controls' } }, b));
    }));
    setChildren(doc, paymentList, m.payments.map((p) => {
      const r = myPaymentRow(p, tz);
      const word = p.status === 'flagged' ? 'Pending' : `${p.status.charAt(0).toUpperCase()}${p.status.slice(1)}`;
      return el(doc, 'li', { attrs: { class: 'record', 'data-state': p.status, 'data-role': `my-payment-${p.id}` } },
        el(doc, 'div', { attrs: { class: 'record-head' } }, el(doc, 'strong', {}, r.title), statusBadge(doc, PAYMENT_STATUS_TONE[p.status] ?? 'muted', word)), statList(doc, r.stats));
    }));
  }

  /** @param {DashboardState} s */
  function update(s) {
    if (last !== null && last.sessionInfo !== s.sessionInfo) clear(); // another session: nothing typed stays
    last = s;
    const choice = subscriptionChoice(s);
    if (choice !== 'pay') {
      clear();
      place(doc, element, [choice === 'pay_unavailable' ? noteCard : null]);
      return;
    }
    place(doc, element, [page]);
    const loading = s.busy[MY_SUBSCRIPTION_BUSY] === true;
    const busy = s.busy[MY_PAYMENT_BUSY] === true;
    reloadButton.disabled = loading;
    const tz = /** @type {{ overview?: { day?: { timeZone?: unknown } } } | null} */ (s.overview)?.overview?.day?.timeZone;
    const { mine: m, error } = slotOf(s.mySubscription);
    loadError.show(error === null || loading ? '' : myLoadErrorText(error), loading);
    loadLine.textContent = loading
      ? 'Loading your subscription…'
      : m === null
        ? (error === null ? 'Not loaded yet. Use Reload.' : '')
        : `As of ${formatTimestamp(m.now)}${error === null ? '' : ' (the last load failed: this is older data)'}.`;
    if (m === null) {
      place(doc, dataBox, []);
      return;
    }
    place(doc, dataBox, [sections]);
    const key = JSON.stringify(m);
    if (key !== shown) {
      shown = key;
      buildLists(m, tz);
    }
    place(doc, plansBox, [m.plans.length === 0 ? plansEmpty : planGrid]);
    place(doc, paymentsBox, [m.payments.length === 0 ? paymentsEmpty : paymentList]);

    // The form: closed when its plan is no longer offered; replaced by the open request while one waits.
    const open = openPayment(m.payments);
    const allowedNow = canRequest(m.payments);
    if (chosen !== null && (!allowedNow || !m.plans.some((p) => p.code === chosen))) closeForm();
    for (const b of planButtons) b.disabled = busy || !allowedNow;
    if (!allowedNow && open !== null) {
      const r = myPaymentRow(open, tz);
      setChildren(doc, openBox, [el(doc, 'p', {}, `Your request for the ${r.title} is waiting for the main admin. You can send another one once it is decided, or once it has waited past its window.`)]);
      formTitle.textContent = 'Request waiting';
      place(doc, formBox, [openBox]);
      return;
    }
    const plan = chosen === null ? null : m.plans.find((p) => p.code === chosen) ?? null;
    if (plan === null) {
      formTitle.textContent = 'Request a payment';
      place(doc, formBox, [formHint]);
      return;
    }
    const c = myPlanCard(plan);
    formTitle.textContent = `Request the ${c.title}`;
    amountLine.textContent = `Amount: ${c.priceText} (the plan price; it is not typed).`;
    for (const { p, b } of methodButtons) {
      b.disabled = busy || p.id === method;
      b.textContent = p.id === method ? `${p.label} (chosen)` : p.label;
    }
    methodNote.textContent = method === 'cash' ? CASH_NOTE : TELEBIRR_NOTE;
    place(doc, txBox, method === 'telebirr' ? [txLabel, txField] : []);
    overdueNote.textContent = open !== null ? 'Your earlier request waited past its window without a decision: sending this one marks it expired.' : '';
    submitButton.disabled = busy;
    cancelButton.disabled = busy;
    place(doc, formBox, [form]);
  }

  return { element, update, clear };
}
