// @ts-check
// An operator's own subscription and payment requests (the Subscriptions tab of an operator). Pure functions; the backend decides
// every request again (routes/subscriptions.ts subscription.pay, subscriptionService.ts submitPayment, migration 0011).
//   who        an operator whose session offers subscription.pay (subscriptionRules.js subscriptionChoice 'pay'). The operator is
//              never named in a request: the backend takes them from the session.
//   plans      only the plans the backend offers (active, with a price): 7, 15 or 30 days at the main admin's price. The price is
//              shown, never typed; it is sent back as the price shown, so a price changed meanwhile is refused (price_changed).
//   method     Telebirr, with its transaction id (required: 6 to 32 letters and digits, trimmed and upper-cased, as the backend's
//              normalizeTransactionId), or cash, with no reference: the main admin confirms cash by hand. Nothing here checks a
//              Telebirr payment: a person does, before approving it.
//   open       one request at a time. A pending or flagged request blocks a new one, except a pending one past its window (the
//              backend's overdue: its now() >= expiresAt, 24 hours after the request): the next request marks it expired.
//   status     Pending, Approved, Rejected or Expired, with the reason the main admin wrote; the subscription only starts when the
//              main admin approves (with their PIN).

import { formatEtb } from './rules.js';
import { badgeCell } from './components.js';
import { formatTimestamp } from './timeFormat.js';
import { PAYMENT_STATUS_TONE, STATUS_TONE } from './subscriptionRules.js';

/** @typedef {{ code: '7d' | '15d' | '30d', days: number, priceSantim: number }} MyPlan */
/**
 * @typedef {{ id: string, planCode: string, days: number, priceSantim: number, provider: 'telebirr' | 'cash', transactionId: string | null,
 *   status: 'pending' | 'flagged' | 'approved' | 'rejected' | 'expired', decisionReason: string | null, createdAt: string, expiresAt: string,
 *   decidedAt: string | null, overdue: boolean }} MyPayment
 */
/**
 * @typedef {{ now: string, userId: string, status: 'none' | 'active' | 'expired' | 'suspended',
 *   subscription: { endsAt: string, suspendedAt: string | null, suspendReason: string | null } | null, plans: MyPlan[], payments: MyPayment[] }} Mine
 */
/** @typedef {import('./components.js').Cell} Cell */
/** @typedef {readonly (readonly [string, Cell])[]} Stats label and value pairs, shown as a definition list (statuses as badges, redesign UI-3) */

export const MY_PAYMENT_LIMIT = 20; // what the backend sends (subscriptionService.ts MY_PAYMENT_LIMIT)
const TRANSACTION_ID = /^[A-Z0-9]{6,32}$/;

export const PROVIDERS = Object.freeze([
  Object.freeze({ id: /** @type {'telebirr'} */ ('telebirr'), label: 'Telebirr' }),
  Object.freeze({ id: /** @type {'cash'} */ ('cash'), label: 'Cash' }),
]);

export const TRANSACTION_PROBLEM = Object.freeze({
  empty: 'Enter the Telebirr transaction id from your payment SMS.',
  invalid: 'A Telebirr transaction id is 6 to 32 letters and digits, for example CHK1234567.',
});
export const PAY_NOT_OFFERED = 'Paying for a subscription is not available from this backend yet: it is running a version started before this feature was added. Nothing is requested from it. Once the backend runs the current version, sign out and in again.';
export const CASH_NOTE = 'Pay the cash to the main admin. They confirm it by hand; your subscription starts when they approve it.';
export const TELEBIRR_NOTE = 'Pay with Telebirr first, then enter the transaction id from your payment SMS. The main admin checks it; your subscription starts when they approve it.';

/** A typed Telebirr transaction id, trimmed and upper-cased. @param {unknown} text @returns {{ ok: true, id: string } | { ok: false, code: 'empty' | 'invalid' }} */
export function checkTransactionId(text) {
  const id = typeof text === 'string' ? text.trim().toUpperCase() : '';
  if (id === '') return { ok: false, code: 'empty' };
  return TRANSACTION_ID.test(id) ? { ok: true, id } : { ok: false, code: 'invalid' };
}

/** What a failed load of the operator's page means. @param {{ status: number, code: string, message: string }} e */
export function myLoadErrorText(e) {
  if (e.status === 404) return 'The backend does not have the payment routes: it is running a version started before they were added.';
  if (e.code === 'not_authorized' || e.code === 'main_admin_required') return 'Only an operator pays for a subscription here.';
  if (e.code === 'internal_error' || e.code === 'database_unavailable' || e.code === 'database_busy' || e.status >= 500) {
    return `The backend could not read your subscription (${e.code}). Use Reload to try again.`;
  }
  if (e.code === 'timeout' || e.code === 'network_error' || e.status === 0) return `The backend could not be reached (${e.code}). Use Reload to try again.`;
  return `Could not load your subscription: ${e.message}`;
}

/** Whole days left from the backend's now to the end, rounded up; 0 once it has ended. @param {string} endsAt @param {string} now */
export function daysLeft(endsAt, now) {
  const ms = Date.parse(endsAt) - Date.parse(now);
  if (!Number.isFinite(ms)) return null;
  return ms <= 0 ? 0 : Math.ceil(ms / 86_400_000);
}

/** The one timestamp format (Addis Ababa, timeFormat.js). @param {string | null} iso @param {unknown} _timeZone */
const at = (iso, _timeZone) => formatTimestamp(iso);

const STATUS_TEXT = Object.freeze({ none: 'No subscription yet', active: 'Active', expired: 'Expired', suspended: 'Suspended' });
const PAYMENT_STATUS_TEXT = Object.freeze({ pending: 'Pending', flagged: 'Pending (under review)', approved: 'Approved', rejected: 'Rejected', expired: 'Expired' });

/** The operator's own subscription, as label and value rows. @param {Mine} m @param {unknown} timeZone @returns {Stats} */
export function mySubscriptionStats(m, timeZone) {
  const s = m.subscription;
  const left = s === null ? null : daysLeft(s.endsAt, m.now);
  /** @type {[string, Cell][]} */
  const stats = [
    ['Status', badgeCell(STATUS_TONE[m.status] ?? 'muted', STATUS_TEXT[m.status])],
    ['Expires', s === null ? 'Never paid' : at(s.endsAt, timeZone)],
    ['Days left', left === null ? '—' : String(left)],
  ];
  if (s !== null && s.suspendedAt !== null) stats.push(['Suspended', `${at(s.suspendedAt, timeZone)}${s.suspendReason === null ? '' : `: ${s.suspendReason}`}`]);
  return stats;
}

/**
 * The subscription in one line, for the top of the page (redesign UI-4): the badge tone, a headline and what it means.
 * @param {Mine} m @returns {{ tone: import('./components.js').Tone, headline: string, detail: string }}
 */
export function subscriptionHeadline(m) {
  const s = m.subscription;
  const left = s === null ? null : daysLeft(s.endsAt, m.now);
  if (m.status === 'suspended') return { tone: 'warn', headline: 'Your subscription is suspended', detail: 'The main admin suspended it. A new payment does not lift a suspension: ask the main admin to reinstate it.' };
  if (m.status === 'active' && s !== null) return { tone: 'ok', headline: `Active until ${formatTimestamp(s.endsAt)}`, detail: left === 1 ? '1 day left.' : `${left ?? '—'} days left.` };
  if (m.status === 'expired' && s !== null) return { tone: 'bad', headline: `Expired on ${formatTimestamp(s.endsAt)}`, detail: 'Renew it below: choose a plan and send a payment request.' };
  return { tone: 'muted', headline: 'No subscription yet', detail: 'Choose a plan below and send a payment request to start one.' };
}

/** When the newest approved payment was approved (that approval started or extended the subscription), or null. @param {Mine} m */
export function lastApprovedAt(m) {
  const p = m.payments.filter((x) => x.status === 'approved' && x.decidedAt !== null)
    .sort((a, b) => Date.parse(/** @type {string} */ (b.decidedAt)) - Date.parse(/** @type {string} */ (a.decidedAt)))[0];
  return p === undefined ? null : /** @type {string} */ (p.decidedAt);
}

/** The steps to start or renew a subscription; the rules that come with it. Every sentence is what the backend does. */
export const RENEWAL_STEPS = Object.freeze([
  'Choose a 7-, 15- or 30-day plan below.',
  'Pay with Telebirr and enter the transaction id from your payment SMS, or pay the cash to the main admin.',
  'Send the payment request.',
  'The main admin checks the payment and approves it. Your subscription starts only then: a request alone never activates it.',
]);
export const RENEWAL_RULES = Object.freeze([
  'An approved payment adds its days from the later of now and your current end date.',
  'When the main admin turns the subscription gate on, an operator without an active subscription cannot create rounds or sell cartelas; a round already running may finish.',
  'Your payment requests and this page stay available after your subscription expires.',
]);

/** The guide's title for this subscription: renewing when it ended, starting when there is none. @param {Mine} m */
export function renewalTitle(m) {
  if (m.status === 'expired') return 'Your subscription has expired: how to renew';
  if (m.status === 'none') return 'How to start your subscription';
  if (m.status === 'suspended') return 'How payments work';
  return 'How to renew';
}

/** A plan as the operator sees it. @param {MyPlan} p */
export function myPlanCard(p) {
  return { code: p.code, title: `${p.days}-day plan`, priceText: formatEtb(p.priceSantim), days: p.days, priceSantim: p.priceSantim };
}

/** The open request (pending or flagged), or null. @param {readonly MyPayment[]} payments */
export function openPayment(payments) {
  return payments.find((p) => p.status === 'pending' || p.status === 'flagged') ?? null;
}

/** Whether a new request can be made now: no open one, or a pending one past its window (it will be expired). @param {readonly MyPayment[]} payments */
export function canRequest(payments) {
  const open = openPayment(payments);
  return open === null || (open.status === 'pending' && open.overdue);
}

/** One payment request, as label and value rows. @param {MyPayment} p @param {unknown} timeZone */
export function myPaymentRow(p, timeZone) {
  const open = p.status === 'pending' || p.status === 'flagged';
  /** @type {[string, Cell][]} */
  const stats = [
    ['Plan', `${p.days}-day plan`],
    ['Amount', formatEtb(p.priceSantim)],
    ['Method', p.provider === 'cash' ? 'Cash' : 'Telebirr'],
    ['Reference', p.transactionId === null ? (p.provider === 'cash' ? 'None (cash)' : 'No transaction id') : `Transaction ${p.transactionId}`],
    ['Status', badgeCell(PAYMENT_STATUS_TONE[p.status] ?? 'muted', PAYMENT_STATUS_TEXT[p.status])],
    ['Requested', at(p.createdAt, timeZone)],
  ];
  if (open) stats.push([p.overdue ? 'Window ended' : 'Waiting until', at(p.expiresAt, timeZone)]);
  else stats.push([p.status === 'expired' ? 'Expired' : 'Decided', at(p.decidedAt, timeZone)]);
  if (p.decisionReason !== null) stats.push([p.status === 'rejected' ? 'Reason for rejection' : 'Main admin note', p.decisionReason]);
  return { id: p.id, title: `${p.days}-day plan, ${formatEtb(p.priceSantim)}`, stats };
}

/** The words for a refused request: nothing was created by it. @param {unknown} err */
export function submitRefusalMessage(err) {
  const code = typeof err === 'object' && err !== null && typeof /** @type {{ code?: unknown }} */ (err).code === 'string' ? /** @type {{ code: string }} */ (err).code : 'unknown';
  const not = 'Payment request not sent';
  if (code === 'payment_open') return `${not}: you already have a request waiting for the main admin. Wait for their decision.`;
  if (code === 'transaction_in_use') return `${not}: this Telebirr transaction id is already used by another request. Check the id in your SMS.`;
  if (code === 'price_changed') return `${not}: the price of this plan changed. The tab was loaded again: check the new price.`;
  if (code === 'plan_not_offered') return `${not}: this plan is not offered any more. The tab was loaded again.`;
  if (code === 'not_authorized' || code === 'main_admin_required') return `${not}: only an operator pays for a subscription here.`;
  if (code === 'invalid_input' || code === 'invalid_parameter') {
    const details = /** @type {{ details?: { field?: unknown, reason?: unknown } }} */ (err).details;
    const field = details?.field;
    if (field === 'transactionId') { // subscriptionService.ts paymentRequestOf: reason missing, invalid or not_allowed
      if (details?.reason === 'missing') return `${not}: a Telebirr payment needs its transaction id. ${TRANSACTION_PROBLEM.empty}`;
      if (details?.reason === 'invalid') return `${not}: the Telebirr transaction id is not valid. ${TRANSACTION_PROBLEM.invalid}`;
      if (details?.reason === 'not_allowed') return `${not}: a cash payment has no transaction id. Choose Telebirr to send one, or send the cash request without it.`;
    }
    return `${not}: the server refused the value${typeof field === 'string' ? ` of ${field}` : ''}.`;
  }
  return `${not}: the server refused the request (${code}).`;
}
