// @ts-check
// An operator's own subscription (the Subscriptions tab of an operator), the only module that calls GET /subscriptions/mine and
// POST /subscriptions/payments (the backend: operators only, the fresh online check every time, no PIN; routes/subscriptions.ts).
// Its slot in the store (store.js):
//   mySubscription  { mine, error }  as the backend last answered: the operator's subscription, the plans offered and their last
//                   20 requests. A failed load is kept next to what was loaded before, and the tab says what it means.
// A request:
//   - one at a time, behind one lock (MY_PAYMENT_BUSY) released only by the latest store ticket; a reset (sign-out, expiry,
//     another account) makes every answer stale.
//   - it names no operator: the backend takes the operator from the session. It carries the plan, the method, the Telebirr
//     transaction id (checked here first) and the price shown, so a price changed meanwhile is refused (price_changed).
//   - nothing is ever sent again by itself. An answer that never arrived is said to be unconfirmed: the tab is loaded once (read
//     only) and the operator checks it before trying again.
//   - nothing subscribes: the request waits for the main admin, whose approval (with their PIN) starts or extends the subscription.

import { outcomeUnknown } from './pinActions.js';
import { TRANSACTION_PROBLEM, checkTransactionId, submitRefusalMessage } from './myPaymentRules.js';
import { subscriptionChoice } from './subscriptionRules.js';
import { withBusy } from './store.js';

/** @typedef {{ kind: 'done' } | { kind: 'failed' } | { kind: 'refused' } | { kind: 'uncertain' } | { kind: 'invalid' } | { kind: 'busy' } | { kind: 'stale' }} MyPaymentOutcome */

export const MY_SUBSCRIPTION_BUSY = 'my-subscription';
export const MY_PAYMENT_BUSY = 'my-payment';

const QUIET = new Set(['stale_session', 'cancelled', 'session_ended', 'no_session']);
/** @param {MyPaymentOutcome['kind']} kind @returns {MyPaymentOutcome} */
const outcome = (kind) => /** @type {MyPaymentOutcome} */ (Object.freeze({ kind }));
const STALE = outcome('stale');

/** @param {unknown} err */
const codeOf = (err) => (typeof err === 'object' && err !== null && typeof /** @type {{ code?: unknown }} */ (err).code === 'string' ? /** @type {{ code: string }} */ (err).code : 'unknown');
/** @param {unknown} err */
const statusOf = (err) => (typeof err === 'object' && err !== null && typeof /** @type {{ status?: unknown }} */ (err).status === 'number' ? /** @type {{ status: number }} */ (err).status : 0);
/** @param {unknown} err */
const textOf = (err) => (err instanceof Error && err.message !== '' ? err.message : 'Something went wrong.');

// Refusals after which what the tab shows is out of date.
const RELOAD_AFTER = new Set(['payment_open', 'price_changed', 'plan_not_offered', 'transaction_in_use']);

/**
 * @param {{
 *   api: ReturnType<typeof import('./api.js').createApi>,
 *   store: ReturnType<typeof import('./store.js').createStore>,
 *   say: (kind: 'info' | 'success' | 'error', text: string) => void,
 *   notAllowed: () => void,
 * }} deps
 */
export function makeMyPaymentActions(deps) {
  const { api, store, say } = deps;
  const allowed = () => store.get().sessionStatus === 'signed_in' && subscriptionChoice(store.get()) === 'pay';

  /** 403 not_operator signs out (S3d-0); the quiet codes say nothing. @param {unknown} err @returns {boolean} true when handled */
  const handled = (err) => {
    const code = codeOf(err);
    if (code === 'not_operator' && statusOf(err) === 403) {
      deps.notAllowed();
      return true;
    }
    return QUIET.has(code);
  };

  /** GET /subscriptions/mine. Read only. @returns {Promise<MyPaymentOutcome>} */
  async function load() {
    if (!allowed()) return STALE;
    const t = store.begin(MY_SUBSCRIPTION_BUSY);
    store.update((s) => withBusy(s, MY_SUBSCRIPTION_BUSY, true));
    try {
      const mine = await api.mySubscription({});
      if (!store.isLatest(t)) return STALE;
      store.update((s) => ({ ...s, mySubscription: { mine, error: null } }));
      return outcome('done');
    } catch (err) {
      if (!store.isLatest(t)) return STALE;
      if (handled(err)) return outcome('failed');
      const error = { status: statusOf(err), code: codeOf(err), message: textOf(err) };
      store.update((s) => ({ ...s, mySubscription: { ...(typeof s.mySubscription === 'object' && s.mySubscription !== null ? s.mySubscription : {}), error } }));
      return outcome('failed');
    } finally {
      if (store.isLatest(t)) store.update((s) => withBusy(s, MY_SUBSCRIPTION_BUSY, false));
    }
  }

  /** The Subscriptions tab opened: an operator's own page is loaded; any other account sends nothing. */
  async function open() {
    if (allowed()) await load();
  }

  /**
   * POST /subscriptions/payments for the caller's own account.
   * @param {string} plan @param {'telebirr' | 'cash'} provider @param {string} transactionText as typed (Telebirr only)
   * @param {number} priceSantim the price shown @returns {Promise<MyPaymentOutcome>}
   */
  async function submit(plan, provider, transactionText, priceSantim) {
    if (!allowed()) return STALE;
    if (store.get().busy[MY_PAYMENT_BUSY] === true) return outcome('busy');
    /** @type {string | null} */ let transactionId = null;
    if (provider === 'telebirr') {
      const c = checkTransactionId(transactionText);
      if (!c.ok) {
        say('error', TRANSACTION_PROBLEM[c.code]);
        return outcome('invalid');
      }
      transactionId = c.id;
    }
    const t = store.begin(MY_PAYMENT_BUSY);
    store.update((s) => withBusy(s, MY_PAYMENT_BUSY, true));
    try {
      const r = await api.submitPayment({ plan, provider, transactionId, priceSantim }, {});
      if (!store.isLatest(t)) return STALE;
      say('success', `Payment request sent: ${r.payment.days} days, waiting for the main admin.${r.expired === null ? '' : ' Your earlier request had waited past its window and is now marked expired.'}`);
      void load();
      return outcome('done');
    } catch (err) {
      if (!store.isLatest(t)) return STALE;
      if (handled(err)) return STALE;
      if (outcomeUnknown(err)) {
        say('error', 'The answer did not arrive, so the request may or may not have been sent. Nothing is sent again. The tab is loaded again: check your requests before trying again.');
        void load();
        return outcome('uncertain');
      }
      say('error', submitRefusalMessage(err));
      if (RELOAD_AFTER.has(codeOf(err))) void load();
      return outcome('refused');
    } finally {
      if (store.isLatest(t)) store.update((s) => withBusy(s, MY_PAYMENT_BUSY, false));
    }
  }

  return { open, load, submit };
}
