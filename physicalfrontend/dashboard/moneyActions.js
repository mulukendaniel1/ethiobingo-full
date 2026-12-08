// @ts-check
// The Money tab (P5-H): the only dashboard module that calls GET /money, POST /payouts/:id/paid, POST /refunds/:id/paid
// { clientRequestId, pin } (payment.record) and POST /rounds/:id/close { pin } (round.close). Main admin only, fresh check and PIN;
// the backend decides again. Its slot in the store:
//   money  { overview, loadError }
//     overview   the totals, every pending payout and refund, the newest paid ones and the newest settlements, as the backend
//                answered them (numbers only, D9), or null.
//   load      when the Money tab opens, on win.determined, win.rejected, round.cancelled and round.closed while it is open, after a
//             reconnect, and after every recording or close.
//   pay       one at a time. Each record gets a clientRequestId; an attempt whose outcome is not known keeps it, so recording the
//             same record again repeats exactly that request and the backend answers with the original record (a replay) instead
//             of refusing it. The PIN goes straight into api.js.
//   close     one at a time; a repeat of a close answers the closed round.
//   no retry  nothing is ever sent again by itself.

import { outcomeUnknown } from './pinActions.js';
import { moneyRefusalMessage, mayRecordPayments } from './moneyRules.js';
import { formatEtb, newClientRequestId } from './rules.js';
import { withBusy } from './store.js';

/** @typedef {import('./store.js').DashboardState} DashboardState */
/** @typedef {import('./moneyRules.js').MoneyOverview} MoneyOverview */
/** @typedef {import('./moneyRules.js').PaymentRecord} PaymentRecord */
/** @typedef {{ overview: MoneyOverview | null, loadError: string | null }} MoneyState */
/** @typedef {{ kind: 'done' } | { kind: 'refused' } | { kind: 'unknown' } | { kind: 'busy' } | { kind: 'stale' }} MoneyOutcome */

export const MONEY_BUSY = 'money';
export const MONEY_WRITE_BUSY = 'money-write';

const QUIET = new Set(['stale_session', 'cancelled', 'session_ended', 'no_session']);

/** @type {MoneyState} */
const EMPTY = Object.freeze({ overview: null, loadError: null });

/** The slot in the store (store.js keeps no field of its own for it; a reset drops it with everything else). @param {DashboardState} s @returns {MoneyState} */
export function moneyStateOf(s) {
  return /** @type {{ money?: MoneyState }} */ (/** @type {unknown} */ (s)).money ?? EMPTY;
}

/** @param {unknown} err */
const codeOf = (err) => (typeof err === 'object' && err !== null && typeof /** @type {{ code?: unknown }} */ (err).code === 'string' ? /** @type {{ code: string }} */ (err).code : 'unknown');
/** @param {unknown} err */
const textOf = (err) => (err instanceof Error && err.message !== '' ? err.message : 'Something went wrong.');

/**
 * @param {{
 *   api: ReturnType<typeof import('./api.js').createApi>,
 *   store: ReturnType<typeof import('./store.js').createStore>,
 *   say: (kind: 'info' | 'success' | 'error', text: string) => void,
 *   notAllowed: () => void,
 *   newRequestId?: () => string,
 *   reloadOverview?: () => Promise<unknown>,
 * }} deps
 */
export function makeMoneyActions(deps) {
  const { api, store, say } = deps;
  const newRequestId = deps.newRequestId ?? (() => newClientRequestId());
  const signedIn = () => store.get().sessionStatus === 'signed_in';
  /** @type {Map<string, string>} the request of a recording whose outcome is not known, by `kind:id` */
  const unknownRequests = new Map();
  /** @param {Partial<MoneyState>} fields */
  const patch = (fields) => store.update((s) => /** @type {DashboardState} */ (/** @type {unknown} */ ({ ...s, money: { ...moneyStateOf(s), ...fields } })));

  /** not_operator signs out; the quiet codes say nothing. @param {unknown} err @returns {boolean} true when handled */
  const handled = (err) => {
    const code = codeOf(err);
    if (code === 'not_operator') {
      deps.notAllowed();
      return true;
    }
    return QUIET.has(code);
  };

  /** GET /money. true when this load's answer is now on the page. */
  async function load() {
    if (!signedIn()) return false;
    if (!mayRecordPayments(store.get())) {
      patch({ overview: null, loadError: null });
      return true;
    }
    const t = store.begin(MONEY_BUSY);
    store.update((s) => withBusy(s, MONEY_BUSY, true));
    try {
      const overview = await api.money({});
      if (!store.isLatest(t)) return false;
      patch({ overview, loadError: null });
      return true;
    } catch (err) {
      if (store.isLatest(t) && !handled(err)) patch({ loadError: textOf(err) });
      return false;
    } finally {
      if (store.isLatest(t)) store.update((s) => withBusy(s, MONEY_BUSY, false));
    }
  }

  /**
   * One write at a time; after every answer the tab (and, without a live stream, the overview) is reloaded.
   * @param {string} label  what the messages name
   * @param {() => Promise<{ replay: boolean }>} send
   * @param {string} done  the success words
   * @param {() => void} [onUnknown]
   * @param {() => void} [onAnswer]
   * @returns {Promise<MoneyOutcome>}
   */
  async function write(label, send, done, onUnknown, onAnswer) {
    if (!signedIn()) return { kind: 'stale' };
    if (store.get().busy[MONEY_WRITE_BUSY] === true) return { kind: 'busy' };
    const t = store.begin(MONEY_WRITE_BUSY);
    store.update((s) => withBusy(s, MONEY_WRITE_BUSY, true));
    const after = () => {
      void load();
      if (store.get().connection !== 'live') void deps.reloadOverview?.();
    };
    try {
      const r = await send();
      onAnswer?.();
      if (!store.isLatest(t)) return { kind: 'stale' };
      say('success', r.replay ? `${done} (It had already been recorded.)` : done);
      after();
      return { kind: 'done' };
    } catch (err) {
      if (!store.isLatest(t)) return { kind: 'stale' };
      if (handled(err)) return { kind: 'stale' };
      if (outcomeUnknown(err)) {
        onUnknown?.();
        say('error', `${label}: the outcome is not known (${textOf(err)}). Nothing is sent again by itself: the tab is reloaded to show what was recorded.`);
        after();
        return { kind: 'unknown' };
      }
      onAnswer?.();
      say('error', `${label}: ${moneyRefusalMessage(err)}`);
      after();
      return { kind: 'refused' };
    } finally {
      if (store.isLatest(t)) store.update((s) => withBusy(s, MONEY_WRITE_BUSY, false));
    }
  }

  /**
   * POST /payouts/:id/paid or /refunds/:id/paid. The amount is the stored one: the request carries only the clientRequestId and PIN.
   * @param {PaymentRecord} record @param {string} pin
   */
  function pay(record, pin) {
    const key = `${record.kind}:${record.id}`;
    const requestId = unknownRequests.get(key) ?? newRequestId();
    const label = `Round ${record.roundNumber}, cartela ${record.cartelaNumber}`;
    const what = record.kind === 'payout' ? 'payout' : 'refund';
    return write(
      label,
      () => (record.kind === 'payout' ? api.payPayout(record.id, requestId, pin, {}) : api.payRefund(record.id, requestId, pin, {})),
      `${label}: the ${what} of ${formatEtb(record.amountSantim)} is recorded as paid.`,
      () => unknownRequests.set(key, requestId),
      () => unknownRequests.delete(key),
    );
  }

  /** POST /rounds/:id/close. @param {string} roundId @param {number} roundNumber @param {string} pin */
  function close(roundId, roundNumber, pin) {
    return write(`Round ${roundNumber}`, () => api.closeRound(roundId, pin, {}), `Round ${roundNumber} is closed. The next round can be created.`);
  }

  return { load, pay, close };
}
