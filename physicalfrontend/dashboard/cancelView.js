// @ts-check
// The round cancel card (Stage S3e-3), below the round panel on the Round tab (roundView.js, frozen, is not changed). Built once
// and updated in place. Text only (dom.js). It sends nothing itself: the form calls a handler and cancelActions.js does the work.
//   who      cancelRules.js cancelChoice: the live round, when this account may cancel it in its state (any role while selling,
//            only a main admin while drawing or paused); an operator on a round that has started sees a hint instead.
//   confirm  two steps: "Cancel round N…" opens the form, which names the round and what cancelling does; "Cancel round N" sends.
//            The form belongs to the round it was opened for: when the live round's id or state changes, or cancelling it is no
//            longer offered, the form closes and both fields are emptied.
//   reason   checked here as the backend checks it (cancelRules.js), counted in code points; no maxlength attribute, which a
//            browser counts in UTF-16 units. A local mistake sends nothing.
//   PIN      a password field that this page never fills in. On submit both values are read and the PIN field is emptied at
//            once, before any check; the PIN is never kept here, never shown and never put into a message. The reason stays for
//            review after a refusal; it is emptied when the round is cancelled and whenever the form closes.
//   busy     while a round action or a cancel runs (ROUND_BUSY) every control is disabled, and each one checks it again.
//   clear()  closes the form and empties both fields; dashboard.js calls it on every session change (sign-in, sign-out, expiry,
//            another account), when the Round tab is left and on pagehide. A new session also empties them here on the next update.
// Nothing is sent again by itself.

import { el, setChildren } from './dom.js';
import { PIN_LENGTH, PIN_PROBLEM, checkPinFormat } from './pinRules.js';
import { CANCEL_REASON_MAX, REASON_PROBLEM, cancelChoice, cancelQuestion, checkCancelReason, reasonLength } from './cancelRules.js';
import { ROUND_BUSY } from './roundActions.js';

/** @typedef {import('./store.js').DashboardState} DashboardState */
/** @typedef {import('./cancelActions.js').CancelOutcome} CancelOutcome */

/**
 * @typedef {object} CancelHandlers
 * @property {(roundId: string, roundNumber: number, reason: string, pin: string) => Promise<CancelOutcome>} onCancel  POST /rounds/:id/cancel
 */

/** @param {Document} doc @param {Element} parent @param {readonly (Node | null)[]} nodes */
function place(doc, parent, nodes) {
  const want = /** @type {Node[]} */ (nodes.filter((n) => n !== null));
  const now = parent.childNodes;
  if (want.length === now.length && want.every((n, i) => now[i] === n)) return; // unchanged: a focused input keeps its focus
  setChildren(doc, parent, want);
}

/**
 * @param {Document} doc
 * @param {CancelHandlers} h
 * @returns {{ element: HTMLElement, update: (s: DashboardState) => void, clear: () => void }}
 */
export function buildCancelCard(doc, h) {
  /** @type {DashboardState | null} */ let last = null;
  /** @type {unknown} */ let sessionKey = null;
  /** @type {{ roundId: string, roundNumber: number, state: string } | null} */ let bound = null; // the round the open form is for
  let notice = ''; // what the last cancel left to say on the card
  const again = () => {
    if (last !== null) update(last);
  };

  const hint = el(doc, 'p', { attrs: { class: 'note', 'data-role': 'cancel-hint' } });
  const openButton = /** @type {HTMLButtonElement} */ (el(doc, 'button', {
    attrs: { type: 'button', class: 'secondary', 'data-role': 'cancel-open' },
    on: {
      click: () => {
        if (openButton.disabled || last === null) return;
        const c = cancelChoice(last);
        if (c.kind !== 'offer') return;
        bound = { roundId: c.roundId, roundNumber: c.roundNumber, state: c.state };
        formError.textContent = '';
        notice = '';
        again();
      },
    },
  }));
  const question = el(doc, 'p', { attrs: { 'data-role': 'cancel-question' } });
  const count = el(doc, 'p', { attrs: { class: 'note', 'aria-live': 'polite', 'data-role': 'cancel-count' } });
  const formError = el(doc, 'p', { attrs: { class: 'note', 'aria-live': 'polite', 'data-role': 'cancel-form-error' } });
  const noticeLine = el(doc, 'p', { attrs: { class: 'note', 'aria-live': 'polite', 'data-role': 'cancel-notice' } });
  const reasonField = /** @type {HTMLInputElement} */ (el(doc, 'input', {
    attrs: { id: 'cancel-reason', name: 'cancel-reason', type: 'text', autocomplete: 'off', 'data-role': 'cancel-reason' },
    on: { input: () => showCount() },
  }));
  const pinField = /** @type {HTMLInputElement} */ (el(doc, 'input', {
    attrs: { id: 'cancel-pin', name: 'cancel-pin', type: 'password', inputmode: 'numeric', autocomplete: 'current-password', spellcheck: 'false', maxlength: String(PIN_LENGTH), 'data-role': 'cancel-pin' },
  }));
  const submit = /** @type {HTMLButtonElement} */ (el(doc, 'button', { attrs: { type: 'submit', 'data-role': 'cancel-submit' } }));
  const keep = /** @type {HTMLButtonElement} */ (el(doc, 'button', {
    attrs: { type: 'button', class: 'secondary', 'data-role': 'cancel-keep' },
    on: {
      click: () => {
        if (keep.disabled) return;
        close();
        again();
      },
    },
  }, 'Keep the round'));
  const form = el(doc, 'form', {
    attrs: { novalidate: true, 'aria-label': 'Cancel the live round', 'data-role': 'cancel-form' },
    on: {
      submit: (e) => {
        e.preventDefault();
        if (submit.disabled) return;
        const reason = reasonField.value;
        const pin = pinField.value;
        pinField.value = ''; // at once, before anything else
        formError.textContent = '';
        if (bound === null) return;
        const r = checkCancelReason(reason);
        if (!r.ok) {
          formError.textContent = REASON_PROBLEM[r.code];
          return;
        }
        if (pin === '') {
          formError.textContent = 'Enter your PIN to cancel the round.';
          return;
        }
        const f = checkPinFormat(pin);
        if (!f.ok) {
          formError.textContent = `The PIN ${PIN_PROBLEM[f.reason]}.`;
          return;
        }
        notice = '';
        void h.onCancel(bound.roundId, bound.roundNumber, reason, f.pin).then(apply);
      },
    },
  },
  question,
  el(doc, 'label', { attrs: { for: 'cancel-reason' } }, 'Reason for cancelling'), reasonField, count,
  el(doc, 'label', { attrs: { for: 'cancel-pin' } }, 'Your PIN'), pinField,
  el(doc, 'div', { attrs: { class: 'header-controls' } }, submit, keep));

  const box = el(doc, 'div', { attrs: { 'data-role': 'cancel-box' } });
  const card = el(doc, 'article', { attrs: { class: 'card', 'data-role': 'cancel-card' } }, el(doc, 'h3', {}, 'Cancel the round'), box, noticeLine, formError);
  const element = el(doc, 'div', { attrs: { 'data-role': 'cancel-panel' } });

  /** The reason's length as the backend counts it. Holds no PIN. */
  function showCount() {
    const n = reasonLength(reasonField.value); // a number only
    count.textContent = `${n} of ${CANCEL_REASON_MAX} characters`;
  }

  /** Closes the form: both fields emptied. */
  function close() {
    bound = null;
    pinField.value = '';
    reasonField.value = '';
    formError.textContent = '';
    showCount();
  }

  /** Closes the form, empties both fields and what the card said. */
  function clear() {
    close();
    notice = '';
    noticeLine.textContent = '';
  }

  /** What a cancel came to. A stale or busy one changes nothing; a refusal keeps the reason for review. @param {CancelOutcome} o */
  function apply(o) {
    if (o.kind === 'cancelled' || o.kind === 'matches' || o.kind === 'other_reason' || o.kind === 'gone') close();
    else if (o.kind === 'uncertain') notice = 'The last cancel could not be confirmed. Nothing is sent again by itself: use Reload the board to check.';
    again();
  }

  /** @param {DashboardState} s */
  function update(s) {
    last = s;
    if (s.sessionInfo !== sessionKey) { // another session: nothing of the last one stays
      sessionKey = s.sessionInfo;
      clear();
    }
    const c = cancelChoice(s);
    if (bound !== null && (c.kind !== 'offer' || c.roundId !== bound.roundId || c.state !== bound.state)) close(); // another round or state
    const busy = s.busy[ROUND_BUSY] === true;
    element.setAttribute('aria-busy', busy ? 'true' : 'false');
    openButton.disabled = busy;
    reasonField.disabled = busy;
    pinField.disabled = busy;
    submit.disabled = busy;
    keep.disabled = busy;
    noticeLine.textContent = notice;
    if (c.kind === 'none') {
      place(doc, element, []);
      return;
    }
    if (c.kind === 'hint') {
      hint.textContent = c.text;
      place(doc, box, [hint]);
    } else if (bound === null) {
      openButton.textContent = `Cancel round ${c.roundNumber}…`;
      place(doc, box, [openButton]);
    } else {
      question.textContent = cancelQuestion(bound.roundNumber, bound.state);
      submit.textContent = busy ? 'Cancelling…' : `Cancel round ${bound.roundNumber}`;
      place(doc, box, [form]);
    }
    place(doc, element, [card]);
  }

  showCount();
  return { element, update, clear };
}
