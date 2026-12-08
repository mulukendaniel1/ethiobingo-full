// @ts-check
// The Money tab (P5-H). Built once and updated in place. Text only (dom.js). It sends nothing itself: its forms call a handler and
// moneyActions.js does the work.
//   who      moneyRules.js: the main admin (payment.record) sees the figures; an operator sees a hint and no figures.
//   figures  settlement totals (pool, operator share, winners' pool), payouts and refunds pending and paid, and what is still owed.
//   pending  every pending payout and refund, each with "Record paid…"; pending refunds of cancelled rounds stay listed until paid
//            (they do not block the next round).
//   close    a won round with every payout paid offers "Close round N…" (round.close); while a payout is pending it says so.
//   confirm  two steps: the button opens one form, bound to that record or round, naming the amount; the form sends with the PIN.
//            The form closes when its record is no longer pending (or its round no longer waiting) and whenever clear() runs.
//   PIN      a password field this page never fills in. On submit it is read and emptied at once; never kept, shown or put into a
//            message.
//   recent   the newest paid records, with when they were paid (never who paid).
//   clear()  closes the form and empties the PIN; dashboard.js calls it on every session change and when the tab is left.
// Nothing is sent again by itself.

import { el, setChildren } from './dom.js';
import { PIN_LENGTH, PIN_PROBLEM, checkPinFormat } from './pinRules.js';
import { MONEY_BUSY, MONEY_WRITE_BUSY, moneyStateOf } from './moneyActions.js';
import { causeText, mayCloseRounds, mayRecordPayments, paidOf, pendingOf, recordLabel, roundsToClose } from './moneyRules.js';
import { formatEtb } from './rules.js';

/** @typedef {import('./store.js').DashboardState} DashboardState */
/** @typedef {import('./moneyRules.js').PaymentRecord} PaymentRecord */
/** @typedef {import('./moneyActions.js').MoneyOutcome} MoneyOutcome */

/**
 * @typedef {object} MoneyHandlers
 * @property {() => Promise<unknown>} onReload
 * @property {(record: PaymentRecord, pin: string) => Promise<MoneyOutcome>} onPay
 * @property {(roundId: string, roundNumber: number, pin: string) => Promise<MoneyOutcome>} onClose
 */

/** @typedef {{ kind: 'pay', record: PaymentRecord } | { kind: 'close', roundId: string, roundNumber: number }} Bound */

/**
 * @param {Document} doc
 * @param {MoneyHandlers} h
 * @returns {{ element: HTMLElement, update: (s: DashboardState) => void, clear: () => void }}
 */
export function buildMoneyPanel(doc, h) {
  /** @type {DashboardState | null} */ let last = null;
  /** @type {Bound | null} */ let bound = null;
  const again = () => {
    if (last !== null) update(last);
  };

  const hint = el(doc, 'p', { attrs: { class: 'note', 'data-role': 'money-hint' } });
  const loadError = el(doc, 'p', { attrs: { class: 'note', 'aria-live': 'polite', 'data-role': 'money-load-error' } });
  const reload = /** @type {HTMLButtonElement} */ (el(doc, 'button', { attrs: { type: 'button', class: 'secondary', 'data-role': 'money-reload' }, on: { click: () => void h.onReload() } }, 'Reload'));
  const totals = el(doc, 'dl', { attrs: { class: 'money-totals', 'data-role': 'money-totals' } });
  const pendingList = el(doc, 'ul', { attrs: { class: 'money-list', 'data-role': 'money-pending' } });
  const closeList = el(doc, 'ul', { attrs: { class: 'money-list', 'data-role': 'money-close' } });
  const paidList = el(doc, 'ul', { attrs: { class: 'money-list', 'data-role': 'money-paid' } });

  const question = el(doc, 'p', { attrs: { 'data-role': 'money-question' } });
  const formError = el(doc, 'p', { attrs: { class: 'note', 'aria-live': 'polite', 'data-role': 'money-form-error' } });
  const pinField = /** @type {HTMLInputElement} */ (el(doc, 'input', {
    attrs: { id: 'money-pin', name: 'money-pin', type: 'password', inputmode: 'numeric', autocomplete: 'current-password', spellcheck: 'false', maxlength: String(PIN_LENGTH), 'data-role': 'money-pin' },
  }));
  const submit = /** @type {HTMLButtonElement} */ (el(doc, 'button', { attrs: { type: 'submit', 'data-role': 'money-submit' } }));
  const back = /** @type {HTMLButtonElement} */ (el(doc, 'button', {
    attrs: { type: 'button', class: 'secondary', 'data-role': 'money-back' },
    on: { click: () => { closeForm(); again(); } },
  }, 'Back'));
  const form = /** @type {HTMLFormElement} */ (el(doc, 'form', {
    attrs: { class: 'money-form', 'data-role': 'money-form', novalidate: '' },
    on: {
      submit: (e) => {
        e.preventDefault();
        const pin = pinField.value;
        pinField.value = '';
        void send(pin);
      },
    },
  }, question, el(doc, 'label', { attrs: { for: 'money-pin' } }, 'Your PIN'), pinField, formError, el(doc, 'div', { attrs: { class: 'actions' } }, submit, back)));

  const figures = el(doc, 'div', { attrs: { 'data-role': 'money-figures' } },
    el(doc, 'h3', {}, 'Totals'), totals,
    el(doc, 'h3', {}, 'Waiting to be paid'), pendingList,
    el(doc, 'h3', {}, 'Won rounds to close'), closeList,
    el(doc, 'h3', {}, 'Recently paid'), paidList);
  const element = el(doc, 'section', { attrs: { class: 'panel', 'data-role': 'money-tab', 'aria-label': 'Money' } },
    el(doc, 'h2', {}, 'Money'), hint, loadError, reload, form, figures);

  function closeForm() {
    bound = null;
    pinField.value = '';
    formError.textContent = '';
  }

  /** @param {string} pin */
  async function send(pin) {
    if (bound === null || last === null) return;
    const f = checkPinFormat(pin);
    if (!f.ok) {
      formError.textContent = `The PIN ${PIN_PROBLEM[f.reason]}.`;
      return;
    }
    const b = bound;
    formError.textContent = '';
    again();
    const out = b.kind === 'pay' ? await h.onPay(b.record, pin) : await h.onClose(b.roundId, b.roundNumber, pin);
    if (out.kind === 'done') closeForm();
    again();
  }

  /** @param {string} text @param {string} role @param {() => void} onClick @param {boolean} disabled */
  const button = (text, role, onClick, disabled) => {
    const b = /** @type {HTMLButtonElement} */ (el(doc, 'button', { attrs: { type: 'button', class: 'secondary', 'data-role': role }, on: { click: () => { if (!b.disabled) onClick(); } } }, text));
    b.disabled = disabled;
    return b;
  };

  /** @param {string} term @param {string} value */
  const pair = (term, value) => [el(doc, 'dt', {}, term), el(doc, 'dd', {}, value)];

  /** @param {DashboardState} s */
  function update(s) {
    last = s;
    const allowed = s.sessionStatus === 'signed_in' && mayRecordPayments(s);
    const m = moneyStateOf(s);
    const busy = s.busy[MONEY_WRITE_BUSY] === true;
    hint.textContent = allowed ? '' : 'Only the main admin records payouts and refunds and closes won rounds.';
    loadError.textContent = allowed && m.loadError !== null ? `The Money tab could not be loaded: ${m.loadError}` : '';
    reload.disabled = !allowed || s.busy[MONEY_BUSY] === true;
    reload.hidden = !allowed;
    const o = allowed ? m.overview : null;
    figures.hidden = o === null;
    if (o === null) {
      closeForm();
      form.hidden = true;
      setChildren(doc, totals);
      setChildren(doc, pendingList);
      setChildren(doc, closeList);
      setChildren(doc, paidList);
      return;
    }

    setChildren(doc, totals, [
      ...pair('Still owed', formatEtb(o.outstandingSantim)),
      ...pair('Payouts waiting', `${o.payouts.pendingCount}, ${formatEtb(o.payouts.pendingSantim)}`),
      ...pair('Payouts paid', `${o.payouts.paidCount}, ${formatEtb(o.payouts.paidSantim)}`),
      ...pair('Refunds waiting', `${o.refunds.pendingCount}, ${formatEtb(o.refunds.pendingSantim)}`),
      ...pair('Refunds paid', `${o.refunds.paidCount}, ${formatEtb(o.refunds.paidSantim)}`),
      ...pair('Won rounds', String(o.settlements.rounds)),
      ...pair('Sales of won rounds', formatEtb(o.settlements.poolSantim)),
      ...pair("Winners' share", formatEtb(o.settlements.winnersPoolSantim)),
      ...pair('Operator share', formatEtb(o.settlements.operatorFinalSantim)),
    ]);

    const pending = pendingOf(o);
    const all = [...pending.payouts, ...pending.refunds];
    setChildren(doc, pendingList, all.length === 0
      ? [el(doc, 'li', { attrs: { class: 'note' } }, 'Nothing is waiting to be paid.')]
      : all.map((r) => el(doc, 'li', { attrs: { 'data-role': `money-pending-${r.kind}` } },
        el(doc, 'span', {}, `${recordLabel(r)} (${causeText(r)})`),
        button('Record paid…', `money-pay-${r.kind}`, () => { bound = { kind: 'pay', record: r }; formError.textContent = ''; again(); }, busy || bound !== null))));

    const toClose = roundsToClose(o);
    const mayClose = mayCloseRounds(s);
    setChildren(doc, closeList, toClose.length === 0
      ? [el(doc, 'li', { attrs: { class: 'note' } }, 'No won round is waiting to be closed.')]
      : toClose.map((r) => el(doc, 'li', { attrs: { 'data-role': 'money-close-round' } },
        el(doc, 'span', {}, r.closable ? `Round ${r.roundNumber}: every payout is paid.` : `Round ${r.roundNumber}: ${r.pendingPayouts} payout${r.pendingPayouts === 1 ? '' : 's'} still to pay.`),
        button(`Close round ${r.roundNumber}…`, 'money-close-open', () => { bound = { kind: 'close', roundId: r.roundId, roundNumber: r.roundNumber }; formError.textContent = ''; again(); }, busy || bound !== null || !r.closable || !mayClose))));

    const paid = paidOf(o);
    setChildren(doc, paidList, paid.length === 0
      ? [el(doc, 'li', { attrs: { class: 'note' } }, 'Nothing paid yet.')]
      : paid.map((r) => el(doc, 'li', { attrs: { 'data-role': `money-paid-${r.kind}` } }, `${recordLabel(r)} (${causeText(r)}), paid ${r.paidAt ?? ''}`)));

    // The form belongs to its record or round: closed once that is no longer waiting.
    if (bound !== null) {
      const b = bound;
      const still = b.kind === 'pay'
        ? all.some((r) => r.kind === b.record.kind && r.id === b.record.id)
        : toClose.some((r) => r.roundId === b.roundId && r.closable) && mayClose;
      if (!still) closeForm();
    }
    form.hidden = bound === null;
    if (bound !== null) {
      question.textContent = bound.kind === 'pay'
        ? `Record as paid: ${recordLabel(bound.record)}. Pay the player first; the amount cannot be changed.`
        : `Close round ${bound.roundNumber}: every payout is paid. The round becomes settled and the next round can be created.`;
      submit.textContent = bound.kind === 'pay' ? 'Record paid' : `Close round ${bound.roundNumber}`;
    }
    submit.disabled = busy;
    back.disabled = busy;
    pinField.disabled = busy;
  }

  return {
    element,
    update,
    clear() {
      closeForm();
      again();
    },
  };
}
