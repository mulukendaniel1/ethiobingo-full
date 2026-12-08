// @ts-check
// Operator subscription rules (the Subscriptions tab). Pure functions; the backend decides every request again
// (routes/subscriptions.ts, permissions.ts subscription.manage, subscriptionService.ts and migration 0011).
//   who       'manage': the session's role is main_admin and its actions include subscription.manage.
//             'unavailable': a main admin whose backend did not offer subscription.manage in this session (a backend started
//             before the subscription routes existed): the tab says so and sends nothing.
//             'pay': an operator whose actions include subscription.pay: their own payment requests (myPaymentView.js), and
//             nothing of this module's cards.
//             'pay_unavailable': an operator whose backend does not offer subscription.pay yet: a note, nothing sent.
//             'none': anyone else (signed out): a note, and no subscription request.
//   load      a failed load is shown on the tab with what it means: 404 (the routes are not on this backend), a database or
//             internal error (the subscription tables may be missing: migration 0011), 403 (not allowed), or the server's words.
//   plans     the three plans of 0011 (7, 15 and 30 days) only: none is created or deleted. A price is typed in ETB (at most two
//             decimals) and sent in santim, 100 to 100,000,000 (1 to 1,000,000 ETB), as subscription.ts parsePriceSantim takes it.
//   status    none (never paid), active, expired or suspended, as the backend measured it at its own time (now). Days left are
//             counted from that time, never from this computer's clock. 0011 stores no start date and no name: the user id is shown.
//   payments  pending and flagged are open: approve or reject. An overdue one can only be rejected; a Telebirr payment without a
//             transaction id cannot be approved (0011). An id the page cannot send in a path gets no buttons.
//   reason    every decision, suspension and reinstatement: 1 to 500 characters after trimming, counted in code points, as the
//             backend's parseReason counts them.
//   history   the audit records of the subscription tables, in the backend's words: action, who, when, and the payload's
//             plain fields (plan, user, payment, days, price, reason). Nothing secret is ever in them.
//   gate      (B2) whether subscriptions are enforced. gateChoice: 'change' only for 'manage' whose actions also include
//             subscription.gate.change (its own action, never implied by subscription.manage); otherwise 'read' (shown, no control).
//             An operator never sees it. Turned on or off only by the main admin, with a confirmation and the PIN.
//   refusals  (B1) newBusinessText: the operator's words for account_disabled, subscription_suspended and subscription_inactive,
//             which the backend answers (403) to a new round or a new sale; roundActions.js and saleActions.js use them.
//   cells     (redesign UI-3) the rows are components.js cells: user, payment and actor ids as ids (shortened, copied whole),
//             statuses as badges, every time in the one timestamp format (timeFormat.js).

import { formatEtb } from './rules.js';
import { badgeCell, idRef } from './components.js';
import { formatTimestamp } from './timeFormat.js';

/** @typedef {import('./store.js').DashboardState} DashboardState */
/** @typedef {{ code: string, days: number, priceSantim: number | null, active: boolean, version: number, updatedBy: string, updatedAt: string }} Plan */
/** @typedef {{ userId: string, endsAt: string, suspendedAt: string | null, suspendedBy: string | null, suspendReason: string | null, version: number, updatedBy: string, updatedAt: string }} Subscription */
/** @typedef {{ userId: string, onAllowlist: boolean, status: 'none' | 'active' | 'expired' | 'suspended', subscription: Subscription | null, lastPlanCode: string | null, lastPaidAt: string | null }} OperatorSubscription */
/**
 * @typedef {{ id: string, userId: string, planCode: string, days: number, priceSantim: number, provider: 'telebirr' | 'cash', transactionId: string | null,
 *   receiptId: number | null, status: 'pending' | 'flagged' | 'approved' | 'rejected' | 'expired', flagCodes: string[], review: 'auto' | 'manual' | null,
 *   decisionReason: string | null, createdBy: string, createdAt: string, expiresAt: string, decidedBy: string | null, decidedAt: string | null,
 *   version: number, overdue: boolean }} Payment
 */
/** @typedef {{ enabled: boolean, version: number, updatedBy?: string, updatedAt?: string }} Gate */
/** @typedef {{ now: string, gate: Gate, plans: Plan[], operators: OperatorSubscription[], payments: Payment[] }} SubscriptionOverview */
/** @typedef {{ seq: number, at: string, actorId: string, action: string, payload: Record<string, unknown> }} HistoryRecord */
/** @typedef {{ status: number, code: string, message: string }} LoadError */
/** @typedef {import('./components.js').Cell} Cell */
/** @typedef {readonly (readonly [string, Cell])[]} Stats label and value pairs, shown as a definition list */

export const PRICE_MIN_SANTIM = 100;
export const PRICE_MAX_SANTIM = 100_000_000;
export const REASON_MAX = 500;
export const HISTORY_LIMIT = 100;
const ID = /^[A-Za-z0-9_-]{1,64}$/; // what api.js sends in a path

export const PAYMENT_FILTERS = Object.freeze([
  Object.freeze({ id: 'open', label: 'Pending' }),
  Object.freeze({ id: 'approved', label: 'Approved' }),
  Object.freeze({ id: 'rejected', label: 'Rejected' }),
  Object.freeze({ id: 'all', label: 'All' }),
]);

export const PRICE_PROBLEM = Object.freeze({
  empty: 'Enter the price in ETB.',
  invalid: 'A price is a number of ETB with at most two decimals, for example 350 or 350.50.',
  range: 'A price is from 1 ETB to 1,000,000 ETB.',
});
export const REASON_PROBLEM = Object.freeze({
  empty: 'Enter the reason.',
  long: `A reason is at most ${REASON_MAX} characters.`,
});

export const NOT_MAIN_ADMIN = 'Only the main admin manages operator subscriptions.';
export const NOT_OFFERED = 'Subscription management is not available from this backend yet. This account is the main admin, but the backend did not offer subscription management when you signed in: it is running a version started before the subscription feature was added. Nothing is requested from it. Once the backend runs the current version (with the subscription tables of migration 0011), sign out and in again.';

/**
 * 'manage' for the main admin, 'unavailable' for a main admin whose backend does not offer it; 'pay' for an operator,
 * 'pay_unavailable' for an operator whose backend does not offer it; else 'none'.
 * @param {DashboardState} s @returns {'manage' | 'unavailable' | 'pay' | 'pay_unavailable' | 'none'}
 */
export function subscriptionChoice(s) {
  const info = s.sessionInfo;
  if (s.sessionStatus !== 'signed_in' || info === null) return 'none';
  if (info.role === 'main_admin') return info.actions.includes('subscription.manage') ? 'manage' : 'unavailable';
  if (info.role === 'operator') return info.actions.includes('subscription.pay') ? 'pay' : 'pay_unavailable';
  return 'none';
}

/** B2: 'change' when this session may turn the gate on or off, else 'read'. @param {DashboardState} s @returns {'change' | 'read'} */
export function gateChoice(s) {
  return subscriptionChoice(s) === 'manage' && /** @type {NonNullable<DashboardState['sessionInfo']>} */ (s.sessionInfo).actions.includes('subscription.gate.change') ? 'change' : 'read';
}

export const GATE_TEXT = Object.freeze({
  on: 'Operators without an active approved subscription cannot create rounds or sell cartelas.',
  off: 'Subscriptions are recorded, but an expired or missing subscription does not block rounds or sales.',
  always: 'Either way, a suspended subscription blocks new rounds and sales, a round already running can always be finished, and operators can always open their subscription page and send a payment request.',
  readOnly: 'Your session does not offer changing enforcement (the backend did not offer subscription.gate.change when you signed in).',
});

/** The confirmation question for turning the gate to `enabled`. @param {boolean} enabled */
export function gateQuestion(enabled) {
  return enabled
    ? 'Turn subscription enforcement on? From the next request, operators without an active approved subscription are refused new rounds and sales. Rounds already running are not affected.'
    : 'Turn subscription enforcement off? Expired or missing subscriptions stop blocking new rounds and sales. Suspended subscriptions still block.';
}

/** B1: an operator's words for a refused new round or sale; null for any other code. @param {string} code */
export function newBusinessText(code) {
  if (code === 'account_disabled') return 'this operator account is disabled, so it cannot create rounds or sell cartelas. Ask the main admin.';
  if (code === 'subscription_suspended') return 'your subscription is suspended. New rounds and sales are blocked until the main admin reinstates it; a round already running can still be finished.';
  if (code === 'subscription_inactive') return 'your subscription is not active. New rounds and sales need a subscription approved by the main admin: send a payment request on the Subscriptions tab. A round already running can still be finished.';
  return null;
}

/** What a failed load means, in plain words. @param {LoadError} e */
export function loadErrorText(e) {
  if (e.status === 404) return 'The backend does not have the subscription routes: it is running a version started before they were added. It needs to run the current version (it is not restarted from here).';
  if (e.code === 'main_admin_required' || e.code === 'not_authorized') return NOT_MAIN_ADMIN;
  if (e.code === 'internal_error' || e.code === 'database_unavailable' || e.code === 'database_busy' || e.status >= 500) {
    return `The backend could not read the subscription data (${e.code}). If it is the current version, the subscription tables of migration 0011 may not be applied to its database. Use Reload subscriptions to try again.`;
  }
  if (e.code === 'timeout' || e.code === 'network_error' || e.status === 0) return `The backend could not be reached (${e.code}). Use Reload subscriptions to try again.`;
  return `Could not load subscriptions: ${e.message}`;
}

/** Whether the page can send this id in a path (api.js idSegment). @param {unknown} id */
export function sendable(id) {
  return typeof id === 'string' && ID.test(id);
}

/** A price typed in ETB -> santim. @param {unknown} text @returns {{ ok: true, santim: number } | { ok: false, code: 'empty' | 'invalid' | 'range' }} */
export function parseEtb(text) {
  if (typeof text !== 'string' || text.trim() === '') return { ok: false, code: 'empty' };
  const m = /^([0-9]{1,9})(?:\.([0-9]{1,2}))?$/.exec(text.trim().replace(/,/g, ''));
  if (!m) return { ok: false, code: 'invalid' };
  const santim = Number(m[1]) * 100 + Number((m[2] ?? '').padEnd(2, '0') || '0');
  if (santim < PRICE_MIN_SANTIM || santim > PRICE_MAX_SANTIM) return { ok: false, code: 'range' };
  return { ok: true, santim };
}

/** santim -> the text a price field starts with ("350.00"). @param {number | null} santim */
export function etbFieldText(santim) {
  if (santim === null || !Number.isSafeInteger(santim)) return '';
  return `${Math.floor(santim / 100)}.${String(santim % 100).padStart(2, '0')}`;
}

/** A reason, trimmed and checked as the backend checks it. @param {unknown} text @returns {{ ok: true, reason: string } | { ok: false, code: 'empty' | 'long' }} */
export function checkReason(text) {
  const r = typeof text === 'string' ? text.trim() : '';
  if (r === '') return { ok: false, code: 'empty' };
  if ([...r].length > REASON_MAX) return { ok: false, code: 'long' };
  return { ok: true, reason: r };
}

/** Whole days left from the backend's now to the end, rounded up; 0 once it has ended. @param {string} endsAt @param {string} now */
export function daysLeft(endsAt, now) {
  const ms = Date.parse(endsAt) - Date.parse(now);
  if (!Number.isFinite(ms)) return null;
  return ms <= 0 ? 0 : Math.ceil(ms / 86_400_000);
}

/** The one timestamp format (Addis Ababa); the business time zone is Africa/Addis_Ababa. @param {string | null} iso @param {unknown} _timeZone */
const at = (iso, _timeZone) => formatTimestamp(iso);
/** @param {string | null} code */
const planName = (code) => (code === null ? '—' : `${code.replace(/d$/, '')}-day plan`);

const STATUS_TEXT = Object.freeze({ none: 'No subscription', active: 'Active', expired: 'Expired', suspended: 'Suspended' });
const PAYMENT_STATUS_TEXT = Object.freeze({ pending: 'Pending', flagged: 'Pending (flagged)', approved: 'Approved', rejected: 'Rejected', expired: 'Expired' });
/** @type {Readonly<Record<string, import('./components.js').Tone>>} the badge colour of each status (the words say it too) */
export const STATUS_TONE = Object.freeze({ none: 'muted', active: 'ok', expired: 'bad', suspended: 'warn' });
/** @type {Readonly<Record<string, import('./components.js').Tone>>} */
export const PAYMENT_STATUS_TONE = Object.freeze({ pending: 'warn', flagged: 'warn', approved: 'ok', rejected: 'bad', expired: 'muted' });
/** An id, or a dash. @param {string | null} id */
const who = (id) => (id === null ? '—' : idRef(id));

/** @param {Plan} p @param {unknown} timeZone */
export function planRow(p, timeZone) {
  return {
    code: p.code,
    title: `${p.days}-day plan`,
    /** @type {Stats} */ stats: [
      ['Price', p.priceSantim === null ? 'No price set' : formatEtb(p.priceSantim)],
      ['Status', p.active ? 'Active (offered)' : 'Inactive'],
      ['Version', String(p.version)],
      ['Last changed', [at(p.updatedAt, timeZone), ' by ', idRef(p.updatedBy)]],
    ],
  };
}

/**
 * What the Operator subscriptions list shows of one operator, and which change it offers.
 * @param {OperatorSubscription} o @param {string} now the backend's time @param {unknown} timeZone
 */
export function operatorSubscriptionRow(o, now, timeZone) {
  const s = o.subscription;
  const left = s === null ? null : daysLeft(s.endsAt, now);
  return {
    userId: o.userId,
    /** @type {Cell} */ title: ['Operator ', idRef(o.userId), o.onAllowlist ? '' : ' (no longer an operator)'],
    /** @type {Stats} */ stats: [
      ['Plan', o.lastPlanCode === null ? '—' : `${planName(o.lastPlanCode)} (last paid ${at(o.lastPaidAt, timeZone)})`],
      ['Status', badgeCell(STATUS_TONE[o.status] ?? 'muted', STATUS_TEXT[o.status])],
      ['Expires', s === null ? 'Never paid' : at(s.endsAt, timeZone)],
      ['Days left', left === null ? '—' : String(left)],
      ['Suspension', s === null || s.suspendedAt === null ? 'Not suspended' : ['Suspended ', at(s.suspendedAt, timeZone), ' by ', who(s.suspendedBy), `: ${s.suspendReason ?? ''}`]],
    ],
    /** @type {'suspend' | 'reinstate' | null} */ action: s === null || !sendable(o.userId) ? null : s.suspendedAt === null ? 'suspend' : 'reinstate',
    version: s === null ? null : s.version,
  };
}

/** @param {Payment} p @param {string} filter one of PAYMENT_FILTERS */
export function paymentShown(p, filter) {
  if (filter === 'open') return p.status === 'pending' || p.status === 'flagged';
  if (filter === 'all') return true;
  return p.status === filter;
}

/**
 * What the Payment requests list shows of one payment, and which decisions it offers.
 * @param {Payment} p @param {unknown} timeZone
 */
export function paymentRow(p, timeZone) {
  const open = p.status === 'pending' || p.status === 'flagged';
  const ok = open && sendable(p.id);
  let blocked = '';
  if (open && !sendable(p.id)) blocked = 'This payment id cannot be sent from the dashboard: it cannot be decided here.';
  else if (open && p.overdue) blocked = 'It waited past its window: it can only be rejected.';
  else if (open && p.provider === 'telebirr' && p.transactionId === null) blocked = 'A Telebirr payment without a transaction id cannot be approved.';
  /** @type {[string, Cell][]} */
  const stats = [
    ['Operator', idRef(p.userId)],
    ['Plan', planName(p.planCode)],
    ['Amount', formatEtb(p.priceSantim)],
    ['Method', p.provider === 'cash' ? 'Cash' : 'Telebirr'],
    ['Reference', p.transactionId === null ? (p.provider === 'cash' ? 'None (cash)' : 'No transaction id') : `Transaction ${p.transactionId}${p.receiptId === null ? '' : `, receipt ${p.receiptId}`}`],
    ['Status', badgeCell(PAYMENT_STATUS_TONE[p.status] ?? 'muted', PAYMENT_STATUS_TEXT[p.status] + (p.flagCodes.length > 0 ? ` (${p.flagCodes.join(', ')})` : ''))],
    ['Requested', at(p.createdAt, timeZone)],
  ];
  if (open) stats.push(['Open until', at(p.expiresAt, timeZone)]);
  else {
    stats.push(['Decided', [at(p.decidedAt, timeZone), ' by ', who(p.decidedBy), p.review === null ? '' : ` (${p.review === 'manual' ? 'by hand' : 'automatic'})`]]);
    if (p.decisionReason !== null) stats.push(['Reason', p.decisionReason]);
  }
  return {
    id: p.id,
    /** @type {Cell} */ title: ['Payment ', idRef(p.id)],
    /** @type {Stats} */ stats,
    blocked,
    canApprove: ok && !p.overdue && !(p.provider === 'telebirr' && p.transactionId === null),
    canReject: ok,
    version: p.version,
  };
}

/**
 * The figures at the top of the tab (redesign UI-4), counted from the loaded overview: the payments waiting for a decision and the
 * operators in each subscription status.
 * @param {SubscriptionOverview} o
 * @returns {{ id: string, label: string, value: number, tone: import('./components.js').Tone }[]}
 */
export function adminSummary(o) {
  const n = (/** @type {string} */ status) => o.operators.filter((x) => x.status === status).length;
  return [
    { id: 'to-review', label: 'Payments to review', value: o.payments.filter((p) => p.status === 'pending' || p.status === 'flagged').length, tone: 'warn' },
    { id: 'active', label: 'Active', value: n('active'), tone: 'ok' },
    { id: 'expired', label: 'Expired', value: n('expired'), tone: 'bad' },
    { id: 'suspended', label: 'Suspended', value: n('suspended'), tone: 'warn' },
    { id: 'none', label: 'No subscription', value: n('none'), tone: 'muted' },
  ];
}

/** How many payments each filter shows. @param {readonly Payment[]} payments @returns {Record<string, number>} */
export function paymentCounts(payments) {
  /** @type {Record<string, number>} */ const n = {};
  for (const f of PAYMENT_FILTERS) n[f.id] = payments.filter((p) => paymentShown(p, f.id)).length;
  return n;
}

const ACTION_TEXT = Object.freeze({
  'subscription.plan.changed': 'Plan changed',
  'subscription.gate.changed': 'Subscription gate changed',
  'payment.receipt.recorded': 'Receipt recorded',
  'payment.created': 'Payment requested',
  'payment.updated': 'Payment updated',
  'payment.flagged': 'Payment flagged',
  'payment.approved': 'Payment approved',
  'payment.rejected': 'Payment rejected',
  'payment.expired': 'Payment expired',
  'subscription.extended': 'Subscription extended',
  'subscription.corrected': 'Subscription corrected',
  'subscription.suspended': 'Subscription suspended',
  'subscription.reinstated': 'Subscription reinstated',
});

/** @param {Record<string, unknown>} v @param {string} k */
const word = (v, k) => (typeof v[k] === 'string' || Number.isSafeInteger(v[k]) ? String(v[k]) : null);

/** One history line in plain words; the ids as ids. @param {HistoryRecord} r @param {unknown} timeZone @returns {Cell} */
export function historyLine(r, timeZone) {
  const p = r.payload;
  /** @type {import('./components.js').CellList[number][]} */
  const parts = [];
  const plan = word(p, 'plan');
  if (plan !== null) parts.push(`plan ${plan}`);
  const user = word(p, 'userId');
  if (user !== null) parts.push(['operator ', idRef(user)]);
  const pay = word(p, 'paymentId');
  if (pay !== null) parts.push(['payment ', idRef(pay)]);
  const days = word(p, 'days');
  if (days !== null && r.action !== 'subscription.plan.changed') parts.push(`${days} days`);
  const to = typeof p['to'] === 'object' && p['to'] !== null ? /** @type {Record<string, unknown>} */ (p['to']) : null;
  if (r.action === 'subscription.plan.changed' && to !== null) {
    parts.push(`${Number.isSafeInteger(to['priceSantim']) ? formatEtb(to['priceSantim']) : 'no price'}, ${to['active'] === true ? 'offered' : 'not offered'}`);
  } else if (Number.isSafeInteger(p['priceSantim'])) parts.push(formatEtb(p['priceSantim']));
  if (r.action === 'subscription.extended' && typeof p['to'] === 'string') parts.push(`now ends ${at(p['to'], timeZone)}`);
  if (r.action === 'subscription.gate.changed' && typeof p['enabled'] === 'boolean') parts.push(p['enabled'] ? 'turned on' : 'turned off');
  const reason = word(p, 'reason');
  if (reason !== null) parts.push(`reason: ${reason}`);
  const what = /** @type {Record<string, string>} */ (ACTION_TEXT)[r.action] ?? r.action;
  /** @type {(string | import('./components.js').IdCell | import('./components.js').BadgeCell)[]} */
  const joined = [];
  parts.forEach((x, i) => { if (i > 0) joined.push('; '); if (Array.isArray(x)) joined.push(...x); else joined.push(/** @type {string} */ (x)); });
  return [`${at(r.at, timeZone)}  ${what}`, ...(parts.length > 0 ? [' (', ...joined, ')'] : []), ', by ', idRef(r.actorId)];
}
