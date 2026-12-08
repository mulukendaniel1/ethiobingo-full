// @ts-check
// Operator subscriptions (the Subscriptions tab), the only module that calls GET /subscriptions, GET /subscriptions/history and
// the five changes: PATCH /subscriptions/plans/:planCode, POST /subscriptions/payments/:paymentId/approve and /reject,
// POST /subscriptions/operators/:userId/suspend and /reinstate (the backend: main admin only, the fresh online check every
// time, the PIN for every change; routes/subscriptions.ts). Its slot in the store (store.js):
//   subscriptions  { overview, history }  as the backend last answered them. Never a PIN.
// A change:
//   - one at a time, behind one lock (SUBSCRIPTION_BUSY) released only by the latest store ticket; a reset (sign-out, expiry,
//     another account) makes every answer stale.
//   - it carries the version shown (expectedVersion): a change made meanwhile is refused (version_conflict) and never
//     overwritten; the tab is loaded again.
//   - the PIN reaches this module only as an argument and goes straight into api.js, which puts it in the request body only.
//   - nothing is ever sent again by itself. An answer that never arrived (timeout, lost connection, unreadable answer, a 5xx)
//     is said to be unconfirmed: the tab is loaded once (read only) and the user checks it; the wording never claims either way.
//   - an approval is one transaction on the backend: the payment approved AND the subscription extended, or neither.
//   - (B2) the gate: PATCH /subscriptions/gate { enabled, expectedVersion, pin }, only when gateChoice says 'change' (the session
//     offers subscription.gate.change). After every answer the tab is loaded again, so the status shown is always the backend's.
//   - there is no payment verification here: a Telebirr payment is approved by a person who checked it (automatic receipts: P3).

import { outcomeUnknown } from './pinActions.js';
import { LIMIT_TEXT, lockText } from './pinRules.js';
import { HISTORY_LIMIT, PRICE_PROBLEM, REASON_PROBLEM, checkReason, gateChoice, parseEtb, sendable, subscriptionChoice } from './subscriptionRules.js';
import { withBusy } from './store.js';

/** @typedef {import('./subscriptionRules.js').SubscriptionOverview} SubscriptionOverview */
/** @typedef {import('./subscriptionRules.js').HistoryRecord} HistoryRecord */
/** @typedef {{ kind: 'done' } | { kind: 'failed' } | { kind: 'refused' } | { kind: 'uncertain' } | { kind: 'invalid' } | { kind: 'busy' } | { kind: 'stale' }} SubscriptionOutcome */

export const SUBSCRIPTIONS_BUSY = 'subscriptions';
export const SUBSCRIPTION_BUSY = 'subscription-change';

const QUIET = new Set(['stale_session', 'cancelled', 'session_ended', 'no_session']);
/** @param {SubscriptionOutcome['kind']} kind @returns {SubscriptionOutcome} */
const outcome = (kind) => /** @type {SubscriptionOutcome} */ (Object.freeze({ kind }));
const STALE = outcome('stale');

/** @param {unknown} err */
const codeOf = (err) => (typeof err === 'object' && err !== null && typeof /** @type {{ code?: unknown }} */ (err).code === 'string' ? /** @type {{ code: string }} */ (err).code : 'unknown');
/** @param {unknown} err */
const statusOf = (err) => (typeof err === 'object' && err !== null && typeof /** @type {{ status?: unknown }} */ (err).status === 'number' ? /** @type {{ status: number }} */ (err).status : 0);
/** @param {unknown} err */
const textOf = (err) => (err instanceof Error && err.message !== '' ? err.message : 'Something went wrong.');
/** @param {unknown} err */
const retryOf = (err) => (typeof err === 'object' && err !== null ? /** @type {{ retryAfterMs?: unknown }} */ (err).retryAfterMs : undefined);

/** @typedef {'plan' | 'approve' | 'reject' | 'suspend' | 'reinstate' | 'gate'} Change */
/** @type {Readonly<Record<Change, string>>} */
const NOT_DONE = Object.freeze({ plan: 'Plan not changed', approve: 'Not approved', reject: 'Not rejected', suspend: 'Not suspended', reinstate: 'Not reinstated', gate: 'Subscription enforcement not changed' });
/** @type {Readonly<Record<Change, string>>} */
const DONE_VERB = Object.freeze({ plan: 'changed', approve: 'approved', reject: 'rejected', suspend: 'suspended', reinstate: 'reinstated', gate: 'changed' });

/**
 * The words for a definite refusal: nothing was changed by this request. Never holds a PIN (the backend never echoes one).
 * @param {unknown} err @param {Change} what @param {number} nowMs @param {unknown} timeZone
 */
export function subscriptionRefusalMessage(err, what, nowMs, timeZone) {
  const code = codeOf(err);
  const not = NOT_DONE[what];
  if (code === 'pin_rejected') return `${not}: the PIN is wrong. ${LIMIT_TEXT}`;
  if (code === 'pin_locked') return `${not}: too many wrong PINs. ${lockText(retryOf(err), nowMs, timeZone)}`;
  if (code === 'pin_not_set') return `${not}: this account has no PIN. Set one on the Account tab first.`;
  if (code === 'pin_required') return `${not}: enter your PIN.`;
  if (code === 'pin_check_unavailable') return `${not}: PIN checks are unavailable right now. Try again shortly.`;
  if (what === 'gate' && (code === 'main_admin_required' || code === 'not_authorized')) return `${not}: only the main admin may turn subscription enforcement on or off.`;
  if (code === 'main_admin_required' || code === 'not_authorized') return `${not}: only a main admin may manage subscriptions.`;
  if (what === 'gate' && code === 'invalid_input' && /** @type {{ details?: { reason?: unknown } }} */ (err).details?.reason === 'unchanged') {
    return `${not}: it already has that setting. The tab was loaded again.`;
  }
  if (code === 'version_conflict') return `${not}: it was changed meanwhile. The tab was loaded again: check it and try again.`;
  if (code === 'payment_final') return `${not}: this payment was already decided. The tab was loaded again.`;
  if (code === 'payment_overdue') return `${not}: this payment waited past its window. It can only be rejected.`;
  if (code === 'transaction_required') return `${not}: a Telebirr payment without a transaction id cannot be approved.`;
  if (code === 'subscription_not_found') return `${not}: this operator has no subscription (never paid).`;
  if (code === 'already_suspended') return `${not}: the subscription is already suspended. The tab was loaded again.`;
  if (code === 'not_suspended') return `${not}: the subscription is not suspended. The tab was loaded again.`;
  if (code === 'payment_not_found' || code === 'plan_not_found') return `${not}: it does not exist (any more). The tab was loaded again.`;
  if (code === 'invalid_input' || code === 'invalid_parameter') {
    const field = /** @type {{ details?: { field?: unknown } }} */ (err).details?.field;
    return `${not}: the server refused the value${typeof field === 'string' ? ` of ${field}` : ''}.`;
  }
  return `${not}: the server refused the request (${code}).`;
}
// Refusals after which what the tab shows is out of date.
const RELOAD_AFTER = new Set(['version_conflict', 'payment_final', 'already_suspended', 'not_suspended', 'payment_not_found', 'plan_not_found', 'subscription_not_found']);

/**
 * @param {{
 *   api: ReturnType<typeof import('./api.js').createApi>,
 *   store: ReturnType<typeof import('./store.js').createStore>,
 *   say: (kind: 'info' | 'success' | 'error', text: string) => void,
 *   notAllowed: () => void,
 *   now?: () => number,
 * }} deps
 */
export function makeSubscriptionActions(deps) {
  const { api, store, say } = deps;
  const now = deps.now ?? Date.now;
  const signedIn = () => store.get().sessionStatus === 'signed_in';
  const timeZone = () => /** @type {{ overview?: { day?: { timeZone?: unknown } } } | null} */ (store.get().overview)?.overview?.day?.timeZone;
  const allowed = () => signedIn() && subscriptionChoice(store.get()) === 'manage';

  /** 403 not_operator signs out (S3d-0); the quiet codes say nothing. @param {unknown} err @returns {boolean} true when handled */
  const handled = (err) => {
    const code = codeOf(err);
    if (code === 'not_operator' && statusOf(err) === 403) {
      deps.notAllowed();
      return true;
    }
    return QUIET.has(code);
  };

  /**
   * GET /subscriptions and GET /subscriptions/history?limit=. Read only. A failure is kept in the slot (error: status, code and
   * the server's safe message), next to what was loaded before, and the tab says what it means; it is said nowhere else.
   * @returns {Promise<SubscriptionOutcome>}
   */
  async function load() {
    if (!allowed()) return STALE;
    const t = store.begin(SUBSCRIPTIONS_BUSY);
    store.update((s) => withBusy(s, SUBSCRIPTIONS_BUSY, true));
    try {
      const [overview, history] = await Promise.all([api.subscriptions({}), api.subscriptionHistory(HISTORY_LIMIT, {})]);
      if (!store.isLatest(t)) return STALE;
      store.update((s) => ({ ...s, subscriptions: { overview, history, error: null } }));
      return outcome('done');
    } catch (err) {
      if (!store.isLatest(t)) return STALE;
      if (handled(err)) return outcome('failed');
      const error = { status: statusOf(err), code: codeOf(err), message: textOf(err) };
      store.update((s) => ({ ...s, subscriptions: { ...(typeof s.subscriptions === 'object' && s.subscriptions !== null ? s.subscriptions : {}), error } }));
      return outcome('failed');
    } finally {
      if (store.isLatest(t)) store.update((s) => withBusy(s, SUBSCRIPTIONS_BUSY, false));
    }
  }

  /** The Subscriptions tab opened: the main admin's view is loaded; any other account sends nothing. */
  async function open() {
    if (allowed()) await load();
  }

  /**
   * One change behind the lock. @param {Change} what @param {string} subject what the messages name
   * @param {() => Promise<unknown>} send @param {string} [doneText] the success message, when not the usual one
   * @returns {Promise<SubscriptionOutcome>}
   */
  async function change(what, subject, send, doneText = '') {
    if (!allowed()) return STALE;
    if (store.get().busy[SUBSCRIPTION_BUSY] === true) return outcome('busy');
    const t = store.begin(SUBSCRIPTION_BUSY);
    store.update((s) => withBusy(s, SUBSCRIPTION_BUSY, true));
    try {
      await send();
      if (!store.isLatest(t)) return STALE;
      say('success', doneText !== '' ? doneText : what === 'approve' ? `${subject} approved: the subscription was extended by the plan's days.` : `${subject} ${DONE_VERB[what]}.`);
      void load();
      return outcome('done');
    } catch (err) {
      if (!store.isLatest(t)) return STALE;
      if (handled(err)) return STALE;
      if (outcomeUnknown(err)) {
        say('error', `${subject}: the answer did not arrive, so it may or may not have been ${DONE_VERB[what]}. Nothing is sent again. The tab is loaded again: check it before trying again.`);
        void load();
        return outcome('uncertain');
      }
      say('error', subscriptionRefusalMessage(err, what, now(), timeZone()));
      if (RELOAD_AFTER.has(codeOf(err)) || what === 'gate') void load();
      return outcome('refused');
    } finally {
      if (store.isLatest(t)) store.update((s) => withBusy(s, SUBSCRIPTION_BUSY, false));
    }
  }

  /** @param {string} problem @returns {SubscriptionOutcome} */
  const invalid = (problem) => {
    say('error', problem);
    return outcome('invalid');
  };

  /**
   * PATCH /subscriptions/plans/:planCode. priceText in ETB as typed.
   * @param {string} code @param {string} priceText @param {boolean} active @param {number} expectedVersion @param {string} pin
   */
  async function changePlan(code, priceText, active, expectedVersion, pin) {
    const p = parseEtb(priceText);
    if (!p.ok) return invalid(PRICE_PROBLEM[p.code]);
    return change('plan', `The ${code} plan`, () => api.changePlan(code, { priceSantim: p.santim, active, expectedVersion }, pin, {}));
  }

  /**
   * POST /subscriptions/payments/:paymentId/approve or /reject.
   * @param {'approve' | 'reject'} verb @param {string} id @param {string} reasonText @param {number} expectedVersion @param {string} pin
   */
  async function decide(verb, id, reasonText, expectedVersion, pin) {
    if (!sendable(id)) return invalid('This payment id cannot be sent from the dashboard.');
    const r = checkReason(reasonText);
    if (!r.ok) return invalid(REASON_PROBLEM[r.code]);
    return change(verb, `Payment ${id}`, () => (verb === 'approve' ? api.approvePayment(id, r.reason, expectedVersion, pin, {}) : api.rejectPayment(id, r.reason, expectedVersion, pin, {})));
  }

  /**
   * POST /subscriptions/operators/:userId/suspend or /reinstate.
   * @param {'suspend' | 'reinstate'} verb @param {string} userId @param {string} reasonText @param {number} expectedVersion @param {string} pin
   */
  async function suspension(verb, userId, reasonText, expectedVersion, pin) {
    if (!sendable(userId)) return invalid('This user id cannot be sent from the dashboard.');
    const r = checkReason(reasonText);
    if (!r.ok) return invalid(REASON_PROBLEM[r.code]);
    return change(verb, `The subscription of ${userId}`, () =>
      (verb === 'suspend' ? api.suspendSubscription(userId, r.reason, expectedVersion, pin, {}) : api.reinstateSubscription(userId, r.reason, expectedVersion, pin, {})));
  }

  /**
   * B2: PATCH /subscriptions/gate. Only when this session offers subscription.gate.change; the backend decides again.
   * @param {boolean} enabled @param {number} expectedVersion @param {string} pin
   */
  async function setGate(enabled, expectedVersion, pin) {
    if (typeof enabled !== 'boolean') return invalid('Choose on or off.');
    if (gateChoice(store.get()) !== 'change') return STALE;
    return change('gate', 'Subscription enforcement', () => api.setSubscriptionGate(enabled, expectedVersion, pin, {}),
      `Subscription enforcement is now ${enabled ? 'on' : 'off'}.`);
  }

  return { open, load, changePlan, decide, suspension, setGate };
}
