// @ts-check
// The Subscriptions tab (the main admin's operator subscriptions). Built once and updated in place. Text only (dom.js). It sends
// nothing itself: its forms call handlers and subscriptionActions.js does the work. It uses only the existing dashboard.css
// classes (grid, card, stat, note, status, secondary, header-controls), so it follows the dashboard's layout at every width:
// the plan cards are a grid of four columns, two below 1280 px and one below 768 px; every record is a list of label and value
// rows. The stylesheet keeps its frozen bytes.
//   who        subscriptionRules.js subscriptionChoice: 'manage' (the main admin) gets the cards; 'unavailable' (a main admin whose
//              backend does not offer subscriptions) and 'none' (signed out) get a note saying which, and no request is made; an
//              operator ('pay', 'pay_unavailable') gets nothing here: their own page is myPaymentView.js, on the same tab.
//   states     loading ("Loading subscriptions…"), a failed load (what it means, from loadErrorText, kept next to the data loaded
//              before), not loaded yet, and an empty state in each list.
//   plans      the three plans: price, active or not, version, last change. Edit… opens the plan form for that one plan: the price
//              in ETB, Active, and the PIN.
//   gate       (B2) the Subscription enforcement card: on or off as a badge with what it means, its version and last change.
//              Only when gateChoice says 'change' (the session offers subscription.gate.change) and onGate is given: Turn
//              enforcement on… or off… opens the gate form (what will happen, the PIN, Confirm and Keep), bound to the version
//              shown; it closes when the gate changes. Otherwise the status is shown read only. After any answer the tab is
//              loaded again, so what is shown is the backend's. An operator never gets this card (their page is myPaymentView.js).
//   operators  every operator by user id (0011 stores no name): plan last paid for, status, expiry, days left (from the backend's
//              time), suspension. Suspend… or Reinstate… opens the confirm form (a reason and the PIN).
//   payments   filtered (Pending, Approved, Rejected, All, each with its count): operator, plan, amount, method, reference,
//              status, times, the decision and its reason. Approve… and Reject… open the confirm form; a payment that cannot be
//              approved says why.
//   history    the audit records of the subscription tables, newest first, as the backend answered them.
//   confirm    one form at a time, bound to the payment or operator and the version it was opened for; it closes when that
//              entry changes or leaves the list, and its PIN is emptied.
//   PIN        password fields that this page never fills in. On submit the PIN is read and its field emptied at once, before any
//              check; it is never kept here, never shown and never put into a message.
//   clear()    closes both forms and empties every field; dashboard.js calls it on every session change, when the tab is left and
//              on pagehide.
//   UI-3       (redesign) ids shortened with the full id in the tooltip and a copy button (onCopy), statuses as badges, every
//              time in the one timestamp format, the empty lists as empty states, a failed load with Retry (the same reload).
//   UI-4       (redesign) the figures at the top (payments to review, operators by status), the payment requests first, then
//              the operators, the plans and the history; every record with its status badge; the plans as plan cards.
// Nothing is sent again by itself.

import { el, setChildren } from './dom.js';
import { badgeCell, emptyState, renderCell, sectionError, setEmptyText } from './components.js';
import { formatTimestamp } from './timeFormat.js';
import { PIN_LENGTH, PIN_PROBLEM, checkPinFormat } from './pinRules.js';
import {
  GATE_TEXT, NOT_MAIN_ADMIN, NOT_OFFERED, PAYMENT_FILTERS, adminSummary, gateChoice, gateQuestion, PRICE_PROBLEM, REASON_MAX, REASON_PROBLEM, checkReason, etbFieldText, historyLine, loadErrorText,
  operatorSubscriptionRow, parseEtb, paymentCounts, paymentRow, paymentShown, planRow, subscriptionChoice,
} from './subscriptionRules.js';
import { SUBSCRIPTIONS_BUSY, SUBSCRIPTION_BUSY } from './subscriptionActions.js';

/** @typedef {import('./store.js').DashboardState} DashboardState */
/** @typedef {import('./subscriptionActions.js').SubscriptionOutcome} SubscriptionOutcome */
/** @typedef {import('./subscriptionRules.js').SubscriptionOverview} SubscriptionOverview */
/** @typedef {import('./subscriptionRules.js').HistoryRecord} HistoryRecord */
/** @typedef {import('./subscriptionRules.js').LoadError} LoadError */
/** @typedef {import('./subscriptionRules.js').Stats} Stats */

/**
 * @typedef {object} SubscriptionHandlers
 * @property {() => Promise<unknown>} onReload  GET /subscriptions and its history
 * @property {(code: string, priceText: string, active: boolean, expectedVersion: number, pin: string) => Promise<SubscriptionOutcome>} onPlan
 * @property {(verb: 'approve' | 'reject', id: string, reason: string, expectedVersion: number, pin: string) => Promise<SubscriptionOutcome>} onDecide
 * @property {(verb: 'suspend' | 'reinstate', userId: string, reason: string, expectedVersion: number, pin: string) => Promise<SubscriptionOutcome>} onSuspension
 * @property {(id: string) => void} [onCopy]  a copy button of an id was clicked (redesign UI-3)
 * @property {(enabled: boolean, expectedVersion: number, pin: string) => Promise<SubscriptionOutcome>} [onGate]  B2: PATCH /subscriptions/gate
 */

/** @typedef {{ verb: 'approve' | 'reject' | 'suspend' | 'reinstate', id: string, version: number }} Target */

/** @param {Document} doc @param {Element} parent @param {readonly (Node | null)[]} nodes */
function place(doc, parent, nodes) {
  const want = /** @type {Node[]} */ (nodes.filter((n) => n !== null));
  const now = parent.childNodes;
  if (want.length === now.length && want.every((n, i) => now[i] === n)) return; // unchanged: a focused input keeps its focus
  setChildren(doc, parent, want);
}

/** @param {unknown} v @returns {{ data: { overview: SubscriptionOverview, history: HistoryRecord[] } | null, error: LoadError | null }} */
const slotOf = (v) => {
  const d = /** @type {{ overview?: unknown, history?: unknown, error?: unknown } | null} */ (typeof v === 'object' ? v : null);
  if (d === null) return { data: null, error: null };
  const data = d.overview !== undefined && Array.isArray(d.history) ? /** @type {{ overview: SubscriptionOverview, history: HistoryRecord[] }} */ (d) : null;
  const error = typeof d.error === 'object' && d.error !== null ? /** @type {LoadError} */ (d.error) : null;
  return { data, error };
};

/** Label and value rows. @param {Document} doc @param {Stats} stats @param {((id: string) => void) | undefined} onCopy */
const statList = (doc, stats, onCopy) => el(doc, 'dl', {}, stats.map(([label, value]) => el(doc, 'div', { attrs: { class: 'stat' } }, el(doc, 'dt', {}, label), el(doc, 'dd', {}, renderCell(doc, value, onCopy)))));

const QUESTION = Object.freeze({
  approve: (/** @type {string} */ id) => `Approve payment ${id}? The operator's subscription is extended by the plan's days, in the same step. Approve only a payment you have checked was received.`,
  reject: (/** @type {string} */ id) => `Reject payment ${id}? The operator's subscription does not change.`,
  suspend: (/** @type {string} */ id) => `Suspend the subscription of ${id}? Their expiry date stays where it is; the days keep running while suspended.`,
  reinstate: (/** @type {string} */ id) => `Reinstate the subscription of ${id}? Their expiry date stays where it is.`,
});
const SUBMIT = Object.freeze({ approve: 'Approve payment', reject: 'Reject payment', suspend: 'Suspend subscription', reinstate: 'Reinstate subscription' });

/**
 * @param {Document} doc
 * @param {SubscriptionHandlers} h
 * @returns {{ element: HTMLElement, update: (s: DashboardState) => void, clear: () => void }}
 */
export function buildSubscriptionPanel(doc, h) {
  /** @type {DashboardState | null} */ let last = null;
  /** @type {string | null} */ let editing = null; // the plan code the plan form is open for
  /** @type {number} */ let editingVersion = 0;
  /** @type {Target | null} */ let bound = null; // the entry the confirm form is open for
  let filter = 'open';
  let shown = ''; // the data the lists were built from
  /** @type {HTMLButtonElement[]} */ let rowButtons = [];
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

  const note = el(doc, 'p', { attrs: { class: 'note', 'data-role': 'subscriptions-note' } });
  const noteCard = el(doc, 'article', { attrs: { class: 'card', 'data-role': 'subscriptions-note-card' } }, el(doc, 'h3', {}, 'Subscriptions'), note);
  const loadLine = el(doc, 'p', { attrs: { class: 'status', 'aria-live': 'polite', 'data-role': 'subscriptions-load' } });
  const loadError = sectionError(doc, 'subscriptions-error', 'Subscriptions', () => void h.onReload());
  const reloadButton = button('subscriptions-reload', 'Reload subscriptions', () => void h.onReload());
  const gateLine = el(doc, 'p', { attrs: { class: 'note', 'data-role': 'subscriptions-gate' } });

  // ---- gate (B2): the Subscription enforcement card and its form
  /** @type {{ enabled: boolean, version: number } | null} */ let gateTarget = null; // the change the gate form is open for
  const gateBadge = el(doc, 'p', { attrs: { 'data-role': 'gate-status' } });
  const gateAlways = el(doc, 'p', { attrs: { class: 'note', 'data-role': 'gate-always' } }, GATE_TEXT.always);
  const gateChanged = el(doc, 'p', { attrs: { class: 'note', 'data-role': 'gate-changed' } });
  const gateReadOnly = el(doc, 'p', { attrs: { class: 'note', 'data-role': 'gate-read-only' } }, GATE_TEXT.readOnly);
  const gateOpen = button('gate-open', '', () => {
    const o = slotOf(last?.subscriptions).data?.overview;
    if (o !== undefined) openGate({ enabled: !o.gate.enabled, version: o.gate.version });
  }, false);
  const gateOpenRow = el(doc, 'div', { attrs: { class: 'header-controls' } }, gateOpen);
  const gateQuestionLine = el(doc, 'p', { attrs: { 'data-role': 'gate-question' } });
  const gateError = el(doc, 'p', { attrs: { class: 'note', 'aria-live': 'polite', 'data-role': 'gate-error' } });
  const gatePinField = /** @type {HTMLInputElement} */ (el(doc, 'input', {
    attrs: { id: 'gate-pin', name: 'gate-pin', type: 'password', inputmode: 'numeric', autocomplete: 'current-password', spellcheck: 'false', maxlength: String(PIN_LENGTH), 'data-role': 'gate-pin' },
  }));
  const gateSubmit = /** @type {HTMLButtonElement} */ (el(doc, 'button', { attrs: { type: 'submit', 'data-role': 'gate-submit' } }));
  const gateKeep = button('gate-keep', 'Keep', () => {
    closeGate();
    again();
  });
  const gateForm = el(doc, 'form', {
    attrs: { novalidate: true, 'aria-label': 'Confirm the subscription enforcement change', 'data-role': 'gate-form' },
    on: {
      submit: (e) => {
        e.preventDefault();
        if (gateSubmit.disabled) return;
        const pin = gatePinField.value;
        gatePinField.value = ''; // at once, before anything else
        gateError.textContent = '';
        if (gateTarget === null || h.onGate === undefined) return;
        const t = gateTarget;
        const f = pinChecked(pin, gateError, `turn subscription enforcement ${t.enabled ? 'on' : 'off'}`);
        if (f === null) return;
        void h.onGate(t.enabled, t.version, f).then((o) => {
          if (o.kind !== 'invalid' && o.kind !== 'busy' && gateTarget === t) closeGate();
          again();
        });
      },
    },
  },
  gateQuestionLine,
  el(doc, 'label', { attrs: { for: 'gate-pin' } }, 'Your PIN (required to change enforcement)'), gatePinField,
  el(doc, 'div', { attrs: { class: 'header-controls' } }, gateSubmit, gateKeep), gateError);
  const gateBox = el(doc, 'div', { attrs: { 'data-role': 'gate-box' } });
  const gateCard = el(doc, 'article', { attrs: { class: 'card', 'data-role': 'subscription-gate-card' } },
    el(doc, 'h3', {}, 'Subscription enforcement'), gateBadge, gateLine, gateAlways, gateChanged, gateBox);
  const gateSlot = el(doc, 'div', { attrs: { 'data-role': 'subscription-gate-slot' } });

  // ---- plans: a grid of plan cards, then the plan form (or how to open it)
  const planGrid = el(doc, 'div', { attrs: { class: 'grid', 'data-role': 'plans-list' } });
  const planTitle = el(doc, 'h3', { attrs: { 'data-role': 'plan-form-title' } });
  const planError = el(doc, 'p', { attrs: { class: 'note', 'aria-live': 'polite', 'data-role': 'plan-error' } });
  const priceField = /** @type {HTMLInputElement} */ (el(doc, 'input', {
    attrs: { id: 'plan-price', name: 'plan-price', type: 'text', inputmode: 'decimal', autocomplete: 'off', spellcheck: 'false', 'data-role': 'plan-price' },
  }));
  const activeField = /** @type {HTMLInputElement} */ (el(doc, 'input', { attrs: { id: 'plan-active', name: 'plan-active', type: 'checkbox', 'data-role': 'plan-active' } }));
  const planPinField = /** @type {HTMLInputElement} */ (el(doc, 'input', {
    attrs: { id: 'plan-pin', name: 'plan-pin', type: 'password', inputmode: 'numeric', autocomplete: 'current-password', spellcheck: 'false', maxlength: String(PIN_LENGTH), 'data-role': 'plan-pin' },
  }));
  const planSubmit = /** @type {HTMLButtonElement} */ (el(doc, 'button', { attrs: { type: 'submit', 'data-role': 'plan-submit' } }, 'Save plan'));
  const planKeep = button('plan-keep', 'Keep', () => {
    closePlan();
    again();
  });
  const planForm = el(doc, 'form', {
    attrs: { novalidate: true, 'aria-label': 'Change a plan', 'data-role': 'plan-form' },
    on: {
      submit: (e) => {
        e.preventDefault();
        if (planSubmit.disabled) return;
        const pin = planPinField.value;
        planPinField.value = ''; // at once, before anything else
        planError.textContent = '';
        if (editing === null) return;
        const p = parseEtb(priceField.value);
        if (!p.ok) {
          planError.textContent = PRICE_PROBLEM[p.code];
          return;
        }
        const f = pinChecked(pin, planError, 'change a plan');
        if (f === null) return;
        const code = editing;
        void h.onPlan(code, priceField.value, activeField.checked === true, editingVersion, f).then((o) => {
          if (o.kind === 'done' && editing === code) closePlan();
          again();
        });
      },
    },
  },
  el(doc, 'label', { attrs: { for: 'plan-price' } }, 'Price (ETB)'), priceField,
  el(doc, 'label', { attrs: { for: 'plan-active' } }, 'Active (offered to operators)'), activeField,
  el(doc, 'label', { attrs: { for: 'plan-pin' } }, 'Your PIN (required for any plan change)'), planPinField,
  el(doc, 'div', { attrs: { class: 'header-controls' } }, planSubmit, planKeep), planError);
  const planHint = el(doc, 'p', { attrs: { class: 'note', 'data-role': 'plan-hint' } }, 'Choose Edit… on a plan to change its price or whether it is active. Every change needs your PIN and is recorded in the history.');
  const planBox = el(doc, 'div', { attrs: { 'data-role': 'plan-box' } });
  const planCard = el(doc, 'article', { attrs: { class: 'card', 'data-role': 'plan-form-card' } }, planTitle, planBox);

  // ---- operators, payments, history
  const summaryBox = el(doc, 'div', { attrs: { class: 'sub-summary', 'data-role': 'subscriptions-summary' } }); // redesign UI-4
  const operatorList = el(doc, 'ul', { attrs: { class: 'records', 'data-role': 'operator-subscriptions-list' } });
  const operatorEmpty = emptyState(doc, 'operator-subscriptions-empty', 'No operators and no subscriptions yet. Operators are added on the Settings tab; a subscription starts with its first approved payment.');
  const filterButtons = PAYMENT_FILTERS.map((f) => ({ f, b: button(`payments-filter-${f.id}`, f.label, () => { filter = f.id; shown = ''; again(); }) }));
  const paymentList = el(doc, 'ul', { attrs: { class: 'records', 'data-role': 'payments-list' } });
  const paymentEmpty = emptyState(doc, 'payments-empty', '');
  const historyList = el(doc, 'ul', { attrs: { 'data-role': 'subscription-history-list' } });
  const historyEmpty = emptyState(doc, 'subscription-history-empty', 'No subscription or payment decisions recorded yet.');

  // ---- confirm (approve, reject, suspend, reinstate), for one entry
  const question = el(doc, 'p', { attrs: { 'data-role': 'subscription-confirm-question' } });
  const confirmError = el(doc, 'p', { attrs: { class: 'note', 'aria-live': 'polite', 'data-role': 'subscription-confirm-error' } });
  const reasonField = /** @type {HTMLInputElement} */ (el(doc, 'input', {
    attrs: { id: 'subscription-reason', name: 'subscription-reason', type: 'text', autocomplete: 'off', maxlength: String(REASON_MAX * 2), 'data-role': 'subscription-reason' },
  }));
  const confirmPinField = /** @type {HTMLInputElement} */ (el(doc, 'input', {
    attrs: { id: 'subscription-pin', name: 'subscription-pin', type: 'password', inputmode: 'numeric', autocomplete: 'current-password', spellcheck: 'false', maxlength: String(PIN_LENGTH), 'data-role': 'subscription-pin' },
  }));
  const confirmSubmit = /** @type {HTMLButtonElement} */ (el(doc, 'button', { attrs: { type: 'submit', 'data-role': 'subscription-confirm-submit' } }));
  const confirmKeep = button('subscription-confirm-keep', 'Keep', () => {
    closeConfirm();
    again();
  });
  const confirmForm = el(doc, 'form', {
    attrs: { novalidate: true, 'aria-label': 'Confirm the subscription change', 'data-role': 'subscription-confirm-form' },
    on: {
      submit: (e) => {
        e.preventDefault();
        if (confirmSubmit.disabled) return;
        const pin = confirmPinField.value;
        confirmPinField.value = ''; // at once, before anything else
        confirmError.textContent = '';
        if (bound === null) return;
        const r = checkReason(reasonField.value);
        if (!r.ok) {
          confirmError.textContent = REASON_PROBLEM[r.code];
          return;
        }
        const f = pinChecked(pin, confirmError, SUBMIT[bound.verb].toLowerCase());
        if (f === null) return;
        const t = bound;
        const sent = t.verb === 'approve' || t.verb === 'reject' ? h.onDecide(t.verb, t.id, r.reason, t.version, f) : h.onSuspension(t.verb, t.id, r.reason, t.version, f);
        void sent.then((o) => {
          if ((o.kind === 'done' || o.kind === 'uncertain') && bound === t) closeConfirm();
          again();
        });
      },
    },
  },
  question,
  el(doc, 'label', { attrs: { for: 'subscription-reason' } }, `Reason (1 to ${REASON_MAX} characters, recorded with the decision)`), reasonField,
  el(doc, 'label', { attrs: { for: 'subscription-pin' } }, 'Your PIN'), confirmPinField,
  el(doc, 'div', { attrs: { class: 'header-controls' } }, confirmSubmit, confirmKeep), confirmError);

  const operatorBox = el(doc, 'div', { attrs: { 'data-role': 'operator-subscriptions-box' } });
  const paymentBox = el(doc, 'div', { attrs: { 'data-role': 'payments-box' } });
  const historyBox = el(doc, 'div', { attrs: { 'data-role': 'subscription-history-box' } });
  const confirmBox = el(doc, 'div', { attrs: { 'data-role': 'subscription-confirm-box' } });
  const confirmCard = el(doc, 'article', { attrs: { class: 'card', 'data-role': 'subscription-confirm-card' } }, el(doc, 'h3', {}, 'Confirm'), confirmForm);
  const dataBox = el(doc, 'div', { attrs: { 'data-role': 'subscriptions-data' } });
  // redesign UI-4: the figures, then what needs a decision (the confirm form and the payment requests), the operators, the plans
  const sections = el(doc, 'div', { attrs: { 'data-role': 'subscriptions-sections' } },
    summaryBox,
    confirmBox,
    el(doc, 'article', { attrs: { class: 'card', 'data-role': 'payments-card' } }, el(doc, 'h3', {}, 'Payment requests'),
      el(doc, 'p', { attrs: { class: 'note' } }, 'A subscription starts or is extended only when you approve a payment; a request alone never does. Payments are checked by hand here: approve only money you have seen arrive. Automatic Telebirr receipt checks are not part of the dashboard yet.'),
      el(doc, 'div', { attrs: { class: 'header-controls', 'aria-label': 'Payment filter' } }, filterButtons.map((x) => x.b)), paymentBox),
    el(doc, 'article', { attrs: { class: 'card', 'data-role': 'operator-subscriptions-card' } }, el(doc, 'h3', {}, 'Operator subscriptions'), operatorBox),
    el(doc, 'h3', { attrs: { 'data-role': 'plans-card' } }, 'Subscription plans'),
    planGrid,
    el(doc, 'article', { attrs: { class: 'card', 'data-role': 'subscription-history-card' } }, el(doc, 'h3', {}, 'Subscription history'), historyBox));
  const cards = el(doc, 'div', { attrs: { 'data-role': 'subscriptions-cards' } },
    el(doc, 'div', { attrs: { class: 'header-controls' } }, reloadButton), loadLine, loadError.element, gateSlot, dataBox);
  const element = el(doc, 'div', { attrs: { 'data-role': 'subscriptions-panel' } });

  /** The PIN format, or null with the problem said on the form. @param {string} pin @param {Element} line @param {string} what */
  function pinChecked(pin, line, what) {
    if (pin === '') {
      line.textContent = `Enter your PIN to ${what}.`;
      return null;
    }
    const f = checkPinFormat(pin);
    if (!f.ok) {
      line.textContent = `The PIN ${PIN_PROBLEM[f.reason]}.`;
      return null;
    }
    return f.pin;
  }

  function closePlan() {
    editing = null;
    priceField.value = '';
    activeField.checked = false;
    planPinField.value = '';
    planError.textContent = '';
  }
  function closeGate() {
    gateTarget = null;
    gatePinField.value = '';
    gateError.textContent = '';
  }
  function closeConfirm() {
    bound = null;
    reasonField.value = '';
    confirmPinField.value = '';
    confirmError.textContent = '';
  }
  /** Closes both forms and empties every field. */
  function clear() {
    closePlan();
    closeConfirm();
    closeGate();
  }

  /** @param {import('./subscriptionRules.js').Plan} p */
  function openPlan(p) {
    if (last === null || last.busy[SUBSCRIPTION_BUSY] === true) return;
    closeConfirm();
    closeGate();
    editing = p.code;
    editingVersion = p.version;
    priceField.value = etbFieldText(p.priceSantim);
    activeField.checked = p.active;
    planPinField.value = '';
    planError.textContent = '';
    again();
  }
  /** @param {Target} t */
  function openConfirm(t) {
    if (last === null || last.busy[SUBSCRIPTION_BUSY] === true) return;
    closePlan();
    closeGate();
    bound = t;
    reasonField.value = '';
    confirmPinField.value = '';
    confirmError.textContent = '';
    again();
  }

  /** @param {{ enabled: boolean, version: number }} t */
  function openGate(t) {
    if (last === null || last.busy[SUBSCRIPTION_BUSY] === true || gateChoice(last) !== 'change' || h.onGate === undefined) return;
    closePlan();
    closeConfirm();
    gateTarget = t;
    gatePinField.value = '';
    gateError.textContent = '';
    again();
  }

  /** The lists, built again only when the data or the filter changed. @param {SubscriptionOverview} o @param {HistoryRecord[]} history @param {unknown} tz */
  function buildLists(o, history, tz) {
    rowButtons = [];
    const keep = (/** @type {HTMLButtonElement} */ b) => {
      rowButtons.push(b);
      return b;
    };
    setChildren(doc, planGrid, [...o.plans.map((p) => {
      const r = planRow(p, tz);
      return el(doc, 'article', { attrs: { class: 'card plan-card', 'data-state': p.active ? 'active' : 'inactive', 'data-role': `plan-${p.code}` } },
        el(doc, 'h3', {}, r.title), statList(doc, r.stats, h.onCopy),
        el(doc, 'div', { attrs: { class: 'header-controls' } }, keep(button(`plan-edit-${p.code}`, 'Edit…', () => openPlan(p)))));
    }), planCard]); // the plan form card is the grid's last cell
    setChildren(doc, operatorList, o.operators.map((x) => {
      const r = operatorSubscriptionRow(x, o.now, tz);
      const act = r.action;
      const version = r.version;
      return el(doc, 'li', { attrs: { class: 'record', 'data-state': x.status, 'data-role': `operator-subscription-${x.userId}` } },
        el(doc, 'div', { attrs: { class: 'record-head' } }, el(doc, 'strong', {}, renderCell(doc, r.title, h.onCopy))), statList(doc, r.stats, h.onCopy),
        act === null || version === null ? null : el(doc, 'div', { attrs: { class: 'header-controls' } },
          keep(button(`subscription-${act}-${x.userId}`, act === 'suspend' ? 'Suspend…' : 'Reinstate…', () => openConfirm({ verb: act, id: x.userId, version })))));
    }));
    setChildren(doc, summaryBox, adminSummary(o).map((x) => el(doc, 'div', { attrs: { class: 'sub-tile', 'data-state': x.tone, 'data-role': `summary-${x.id}` } },
      el(doc, 'p', { attrs: { class: 'sub-tile-value' } }, String(x.value)), el(doc, 'p', { attrs: { class: 'sub-tile-label' } }, x.label))));
    const counts = paymentCounts(o.payments);
    for (const { f, b } of filterButtons) b.textContent = `${f.label} (${counts[f.id] ?? 0})`;
    setChildren(doc, paymentList, o.payments.filter((p) => paymentShown(p, filter)).map((p) => {
      const r = paymentRow(p, tz);
      return el(doc, 'li', { attrs: { class: 'record', 'data-state': p.status, 'data-role': `payment-${p.id}` } },
        el(doc, 'div', { attrs: { class: 'record-head' } }, el(doc, 'strong', {}, renderCell(doc, r.title, h.onCopy))), statList(doc, r.stats, h.onCopy),
        r.blocked === '' ? null : el(doc, 'p', { attrs: { class: 'note' } }, r.blocked),
        r.canApprove || r.canReject ? el(doc, 'div', { attrs: { class: 'header-controls' } },
          r.canApprove ? keep(button(`payment-approve-${p.id}`, 'Approve…', () => openConfirm({ verb: 'approve', id: p.id, version: r.version }), false)) : null,
          r.canReject ? keep(button(`payment-reject-${p.id}`, 'Reject…', () => openConfirm({ verb: 'reject', id: p.id, version: r.version }))) : null) : null);
    }));
    setEmptyText(paymentEmpty, o.payments.length === 0
      ? 'No payment requests yet. Operators send them; none has been made.'
      : `No ${filter === 'open' ? 'pending' : filter === 'all' ? '' : filter} payments.`.replace('  ', ' '));
    setChildren(doc, historyList, history.map((rec) => el(doc, 'li', { attrs: { 'data-role': `subscription-history-${rec.seq}` } }, renderCell(doc, historyLine(rec, tz), h.onCopy))));
  }

  /** @param {DashboardState} s */
  function update(s) {
    if (last !== null && last.sessionInfo !== s.sessionInfo) clear(); // another session: nothing typed stays
    last = s;
    const choice = subscriptionChoice(s);
    if (choice === 'pay' || choice === 'pay_unavailable') { // an operator: their own page is myPaymentView.js
      clear();
      place(doc, element, []);
      return;
    }
    if (choice !== 'manage') {
      clear();
      note.textContent = choice === 'unavailable' ? NOT_OFFERED : NOT_MAIN_ADMIN;
      place(doc, element, [noteCard]);
      return;
    }
    place(doc, element, [cards]);
    const busy = s.busy[SUBSCRIPTION_BUSY] === true;
    const loading = s.busy[SUBSCRIPTIONS_BUSY] === true;
    reloadButton.disabled = loading;
    const tz = /** @type {{ overview?: { day?: { timeZone?: unknown } } } | null} */ (s.overview)?.overview?.day?.timeZone;
    const { data: d, error } = slotOf(s.subscriptions);
    loadError.show(error === null || loading ? '' : loadErrorText(error), loading);
    loadLine.textContent = loading
      ? 'Loading subscriptions…'
      : d === null
        ? (error === null ? 'Not loaded yet. Use Reload subscriptions.' : '')
        : `As of ${formatTimestamp(d.overview.now)}${error === null ? '' : ' (the last load failed: this is older data)'}.`;
    if (d === null) {
      closeGate();
      place(doc, gateSlot, []);
      place(doc, dataBox, []);
      return;
    }
    place(doc, dataBox, [sections]);
    const o = d.overview;
    renderGate(o, busy);
    const key = JSON.stringify([o, d.history.map((r) => r.seq), filter]);
    if (key !== shown) {
      shown = key;
      buildLists(o, d.history, tz);
    }
    // A form bound to an entry that changed or left closes (its PIN emptied).
    if (editing !== null && !o.plans.some((p) => p.code === editing && p.version === editingVersion)) closePlan();
    if (bound !== null) {
      const t = bound;
      const still = t.verb === 'approve' || t.verb === 'reject'
        ? o.payments.some((p) => p.id === t.id && p.version === t.version && (p.status === 'pending' || p.status === 'flagged'))
        : o.operators.some((x) => x.userId === t.id && x.subscription !== null && x.subscription.version === t.version);
      if (!still) closeConfirm();
    }
    for (const b of rowButtons) b.disabled = busy;
    for (const { f, b } of filterButtons) b.disabled = f.id === filter;
    planSubmit.disabled = busy;
    planKeep.disabled = busy;
    confirmSubmit.disabled = busy;
    confirmKeep.disabled = busy;
    planTitle.textContent = editing === null ? 'Change a plan' : `Change the ${editing} plan`;
    place(doc, planBox, [editing === null ? planHint : planForm]);
    place(doc, operatorBox, [o.operators.length === 0 ? operatorEmpty : operatorList]);
    place(doc, paymentBox, [o.payments.some((p) => paymentShown(p, filter)) ? paymentList : paymentEmpty]);
    place(doc, historyBox, [d.history.length === 0 ? historyEmpty : historyList]);
    if (bound !== null) {
      question.textContent = QUESTION[bound.verb](bound.id);
      confirmSubmit.textContent = SUBMIT[bound.verb];
    }
    place(doc, confirmBox, [bound === null ? null : confirmCard]);
  }

  /** The Subscription enforcement card, always from the backend's answer. @param {SubscriptionOverview} o @param {boolean} busy */
  function renderGate(o, busy) {
    const on = o.gate.enabled;
    setChildren(doc, gateBadge, renderCell(doc, badgeCell(on ? 'ok' : 'muted', on ? 'On' : 'Off')));
    gateLine.textContent = `Subscription gate: ${on ? 'on' : 'off'}. ${on ? GATE_TEXT.on : GATE_TEXT.off}`;
    gateChanged.textContent = typeof o.gate.updatedBy === 'string' && typeof o.gate.updatedAt === 'string'
      ? `Version ${o.gate.version}; last changed ${formatTimestamp(o.gate.updatedAt)} by ${o.gate.updatedBy}.`
      : `Version ${o.gate.version}.`;
    if (gateTarget !== null && gateTarget.version !== o.gate.version) closeGate(); // changed meanwhile: the form closes
    const may = last !== null && gateChoice(last) === 'change' && h.onGate !== undefined;
    if (!may) closeGate();
    gateOpen.textContent = on ? 'Turn enforcement off…' : 'Turn enforcement on…';
    gateOpen.disabled = busy;
    gateSubmit.disabled = busy;
    gateKeep.disabled = busy;
    if (gateTarget !== null) {
      gateQuestionLine.textContent = gateQuestion(gateTarget.enabled);
      gateSubmit.textContent = gateTarget.enabled ? 'Turn enforcement on' : 'Turn enforcement off';
    }
    place(doc, gateBox, [!may ? gateReadOnly : gateTarget === null ? gateOpenRow : gateForm]);
    place(doc, gateSlot, [gateCard]);
  }

  return { element, update, clear };
}
