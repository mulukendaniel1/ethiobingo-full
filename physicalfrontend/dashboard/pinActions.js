// @ts-check
// The Account tab's requests (Stage S3e-1), the only module that calls GET /pin, POST /pin and POST /pin/change.
// No slot in the store: the PIN status is kept by accountView.js itself (GET /pin is the authority, sessionInfo is never
// replaced), and a PIN never enters the store, a message or the page. A PIN reaches this module only as an argument and goes
// straight into api.js, which puts it in the request body and nowhere else.
//   - one PIN request at a time, behind one lock (PIN_BUSY) released only by the latest store ticket; the status load has its
//     own (PIN_STATUS_BUSY). A reset (sign-out, expiry, another account) makes every answer stale: a stale answer changes nothing
//     and says nothing, and api.js drops an answer of an older session anyway (stale_session).
//   - nothing is ever sent again by itself. An answer that never arrived (timeout, lost connection, unreadable answer, a 5xx)
//     leaves the outcome unknown: for a first PIN, GET /pin settles it when the operator asks (Check PIN status); for a change it
//     cannot be checked without spending an attempt, and the message says so.
//   - 503 pin_check_unavailable is a definite refusal: the backend refuses before it compares or changes anything.
//   - the backend does not say how many attempts are left, so nothing here does.

import { LIMIT_TEXT, PIN_PROBLEM, lockText } from './pinRules.js';
import { withBusy } from './store.js';

/** @typedef {import('./store.js').DashboardState} DashboardState */
/**
 * What a PIN request came to. set: the PIN status it shows (undefined: it shows nothing new).
 * @typedef {{ kind: 'done', set: boolean }
 *   | { kind: 'refused', set?: boolean }
 *   | { kind: 'uncertain' }
 *   | { kind: 'failed' }
 *   | { kind: 'busy' }
 *   | { kind: 'stale' }} PinOutcome
 */

export const PIN_STATUS_BUSY = 'pin-status';
export const PIN_BUSY = 'pin';

const QUIET = new Set(['stale_session', 'cancelled', 'session_ended', 'no_session']); // already handled, or no longer relevant
const UNKNOWN_OUTCOME = new Set(['timeout', 'network', 'bad_response']); // the request may have been recorded
/** @type {PinOutcome} */ const STALE = Object.freeze({ kind: 'stale' });

/** @param {unknown} err */
const codeOf = (err) => (typeof err === 'object' && err !== null && typeof /** @type {{ code?: unknown }} */ (err).code === 'string' ? /** @type {{ code: string }} */ (err).code : 'unknown');
/** @param {unknown} err */
const statusOf = (err) => (typeof err === 'object' && err !== null && typeof /** @type {{ status?: unknown }} */ (err).status === 'number' ? /** @type {{ status: number }} */ (err).status : 0);
/** @param {unknown} err */
const textOf = (err) => (err instanceof Error && err.message !== '' ? err.message : 'Something went wrong.');
/** @param {unknown} err */
const detailsOf = (err) => /** @type {Record<string, unknown>} */ ((typeof err === 'object' && err !== null && /** @type {{ details?: unknown }} */ (err).details) || {});
/** @param {unknown} err */
const retryOf = (err) => (typeof err === 'object' && err !== null ? /** @type {{ retryAfterMs?: unknown }} */ (err).retryAfterMs : undefined);

/** A request whose outcome is not known: the backend may have recorded it. pin_check_unavailable is refused before any work. @param {unknown} err */
export function outcomeUnknown(err) {
  if (codeOf(err) === 'pin_check_unavailable') return false;
  return UNKNOWN_OUTCOME.has(codeOf(err)) || statusOf(err) >= 500;
}

/**
 * The words for a definite refusal. Never holds a PIN: the backend never echoes one, and only safe details are read.
 * @param {unknown} err @param {string} label @param {number} nowMs @param {unknown} timeZone
 */
export function refusalMessage(err, label, nowMs, timeZone) {
  const code = codeOf(err);
  if (code === 'invalid_pin') {
    const reason = detailsOf(err)['reason'];
    const why = typeof reason === 'string' && Object.hasOwn(PIN_PROBLEM, reason) ? PIN_PROBLEM[/** @type {keyof typeof PIN_PROBLEM} */ (reason)] : 'is not valid';
    return `${label}: nothing was saved. The new PIN ${why}.`;
  }
  if (code === 'pin_already_set') return 'A PIN is already set for this account. Use Change your PIN.';
  if (code === 'pin_not_set') return 'No PIN is set for this account (a main admin may have reset it). Set a new one.';
  if (code === 'pin_rejected') return `The current PIN is wrong. Nothing was changed. ${LIMIT_TEXT}`;
  if (code === 'pin_locked') return `Too many wrong PINs. ${lockText(retryOf(err), nowMs, timeZone)} Nothing was changed.`;
  if (code === 'pin_check_unavailable') return 'PIN checks are unavailable right now. Nothing was changed. Try again shortly.';
  if (code === 'pin_changed_concurrently') return 'Your PIN was changed or reset meanwhile. Nothing was changed.';
  return `${label}: ${textOf(err)}`;
}

/** The PIN status a refusal shows. @param {string} code @returns {boolean | undefined} */
function statusAfter(code) {
  if (code === 'pin_already_set' || code === 'pin_rejected' || code === 'pin_locked') return true;
  if (code === 'pin_not_set') return false;
  return undefined;
}

/**
 * @param {{
 *   api: ReturnType<typeof import('./api.js').createApi>,
 *   store: ReturnType<typeof import('./store.js').createStore>,
 *   say: (kind: 'info' | 'success' | 'error', text: string, mask?: readonly string[], extra?: { retry?: () => void }) => void, // extra.retry: a failed load offers Retry (redesign UI-3)
 *   notAllowed: () => void,
 *   now?: () => number,
 * }} deps
 */
export function makePinActions(deps) {
  const { api, store, say } = deps;
  const now = deps.now ?? Date.now;
  const signedIn = () => store.get().sessionStatus === 'signed_in';
  const busy = (/** @type {string} */ key) => store.get().busy[key] === true;
  const timeZone = () => /** @type {{ overview?: { day?: { timeZone?: unknown } } } | null} */ (store.get().overview)?.overview?.day?.timeZone;

  /** not_operator signs out (S3d-0); the quiet codes say nothing. @param {unknown} err @returns {boolean} true when handled */
  const handled = (err) => {
    const code = codeOf(err);
    if (code === 'not_operator') {
      deps.notAllowed();
      return true;
    }
    return QUIET.has(code);
  };

  /** GET /pin: the authoritative status. Read only: no PIN is sent and no attempt is spent. @returns {Promise<PinOutcome>} */
  async function loadStatus() {
    if (!signedIn()) return STALE;
    const t = store.begin(PIN_STATUS_BUSY);
    store.update((s) => withBusy(s, PIN_STATUS_BUSY, true));
    try {
      const r = await api.pinStatus({});
      if (!store.isLatest(t)) return STALE;
      return { kind: 'done', set: r.set };
    } catch (err) {
      if (!store.isLatest(t)) return STALE;
      if (!handled(err)) say('error', `PIN status: ${textOf(err)}`, [], { retry: () => void loadStatus() }); // a load: Retry (redesign UI-3)
      return { kind: 'failed' };
    } finally {
      if (store.isLatest(t)) store.update((s) => withBusy(s, PIN_STATUS_BUSY, false));
    }
  }

  /**
   * One PIN request under the lock. send makes the call; label names it in messages.
   * @param {string} label @param {() => Promise<true>} send @param {string} done @param {string} unknown
   * @returns {Promise<PinOutcome>}
   */
  async function pinRequest(label, send, done, unknown) {
    if (!signedIn()) return STALE;
    if (busy(PIN_BUSY)) return { kind: 'busy' }; // one at a time: the form is disabled meanwhile
    const t = store.begin(PIN_BUSY);
    store.update((s) => withBusy(s, PIN_BUSY, true));
    try {
      await send();
      if (!store.isLatest(t)) return STALE;
      say('success', done);
      return { kind: 'done', set: true };
    } catch (err) {
      if (!store.isLatest(t)) return STALE;
      if (handled(err)) return STALE;
      if (outcomeUnknown(err)) {
        say('error', unknown);
        return { kind: 'uncertain' };
      }
      const code = codeOf(err);
      say('error', refusalMessage(err, label, now(), timeZone()));
      if (code === 'pin_changed_concurrently') {
        const st = await loadStatus(); // the PIN moved on: its status again (read only)
        if (!store.isLatest(t)) return STALE;
        return st.kind === 'done' ? { kind: 'refused', set: st.set } : { kind: 'refused' };
      }
      const set = statusAfter(code);
      return set === undefined ? { kind: 'refused' } : { kind: 'refused', set };
    } finally {
      if (store.isLatest(t)) store.update((s) => withBusy(s, PIN_BUSY, false));
    }
  }

  return {
    loadStatus,
    /** POST /pin {newPin}: the first PIN of this account. @param {string} newPin */
    setPin: (newPin) => pinRequest('Set PIN', () => api.setPin(newPin, {}), 'Your PIN is set.',
      'Your PIN may or may not have been saved: the answer did not arrive. Nothing is sent again. Use Check PIN status to find out.'),
    /** POST /pin/change {currentPin, newPin}. @param {string} currentPin @param {string} newPin */
    changePin: (currentPin, newPin) => pinRequest('Change PIN', () => api.changePin(currentPin, newPin, {}), 'Your PIN is changed.',
      `Your PIN may or may not have been changed: the answer did not arrive. Nothing is sent again. Use the new PIN next time; if it is refused, the old one may still be valid. ${LIMIT_TEXT}`),
  };
}
