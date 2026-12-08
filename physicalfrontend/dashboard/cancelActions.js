// @ts-check
// Round cancel (Stage S3e-3): the only dashboard module that calls POST /rounds/:id/cancel { reason, pin } (the backend: any
// operator while selling, only a main admin while drawing or paused; the fresh online check and the PIN every time; the
// permission decided again on the locked round row). It keeps nothing in the store: the round is the overview's.
//   one lock     a cancel and the round actions (roundActions.js, frozen) never run together: a cancel starts only while the
//                round lock ROUND_BUSY is free and holds it until it ends. Its store ticket has its own key (CANCEL_BUSY), so it
//                never takes the place of a round action's ticket; the lock is released only while that ticket is the latest,
//                so an answer after a sign-out, an expiry or another sign-in (store reset) says nothing and frees no newer lock.
//                api.js drops an answer of an older session anyway (stale_session).
//   the PIN      reaches this module only as an argument and goes straight into api.js, which puts it in the request body only.
//   no retry     nothing is ever sent again by itself.
//   reconcile    the page is brought up to date once, from one source: while the event stream is live, the round.cancelled
//                event (or the event of whatever changed the round) reloads the overview (events.js, frozen), and a stream that
//                breaks reloads every part when it is live again; otherwise this module reloads the overview once. Used after a
//                success, after a refusal that means the round or the right to cancel it may have changed, and after an
//                uncertain outcome. Never after a PIN refusal or a local mistake.
//   uncertain    an answer that never arrived (timeout, lost connection, unreadable answer, a 5xx other than
//                pin_check_unavailable, pinActions.js outcomeUnknown): the round is read once (GET /rounds/:id) and compared
//                with what was sent. The wording never claims that this request cancelled it: another account may have.

import { stateLabel } from './overviewView.js';
import { outcomeUnknown } from './pinActions.js';
import { LIMIT_TEXT, lockText } from './pinRules.js';
import { checkCancelReason, REASON_PROBLEM } from './cancelRules.js';
import { ROUND_BUSY, liveRoundOf } from './roundActions.js';
import { withBusy } from './store.js';

/**
 * What a cancel came to.
 * @typedef {{ kind: 'cancelled' }
 *   | { kind: 'refused' }
 *   | { kind: 'changed' }
 *   | { kind: 'matches' }
 *   | { kind: 'other_reason' }
 *   | { kind: 'not_cancelled' }
 *   | { kind: 'uncertain' }
 *   | { kind: 'invalid' }
 *   | { kind: 'gone' }
 *   | { kind: 'busy' }
 *   | { kind: 'stale' }} CancelOutcome
 */

export const CANCEL_BUSY = 'round-cancel';

const QUIET = new Set(['stale_session', 'cancelled', 'session_ended', 'no_session']); // already handled, or no longer relevant
// Definite refusals after which the round, or the right to cancel it, may have changed: the page is brought up to date.
const MAY_HAVE_CHANGED = new Set(['main_admin_required', 'not_authorized', 'permission_denied', 'round_not_found', 'transition_refused']);
/** @param {CancelOutcome['kind']} kind @returns {CancelOutcome} */
const outcome = (kind) => Object.freeze({ kind });
const STALE = outcome('stale');

/** @param {unknown} err */
const codeOf = (err) => (typeof err === 'object' && err !== null && typeof /** @type {{ code?: unknown }} */ (err).code === 'string' ? /** @type {{ code: string }} */ (err).code : 'unknown');
/** @param {unknown} err */
const textOf = (err) => (err instanceof Error && err.message !== '' ? err.message : 'Something went wrong.');
/** @param {unknown} err */
const detailsOf = (err) => /** @type {Record<string, unknown>} */ ((typeof err === 'object' && err !== null && /** @type {{ details?: unknown }} */ (err).details) || {});
/** @param {unknown} err */
const retryOf = (err) => (typeof err === 'object' && err !== null ? /** @type {{ retryAfterMs?: unknown }} */ (err).retryAfterMs : undefined);

/**
 * The words for a definite refusal: the round was not cancelled by this request. Never holds a PIN: the backend never echoes
 * one, and only safe details (field, reason) are read.
 * @param {unknown} err @param {number} nowMs @param {unknown} timeZone
 */
export function cancelRefusalMessage(err, nowMs, timeZone) {
  const code = codeOf(err);
  const why = detailsOf(err)['reason']; // a code the backend defines, never the text typed
  if (code === 'pin_rejected') return `Not cancelled: the PIN is wrong. ${LIMIT_TEXT}`;
  if (code === 'pin_locked') return `Not cancelled: too many wrong PINs. ${lockText(retryOf(err), nowMs, timeZone)}`;
  if (code === 'pin_not_set') return 'Not cancelled: this account has no PIN. Set one on the Account tab first.';
  if (code === 'pin_required') return 'Not cancelled: enter your PIN.';
  if (code === 'pin_check_unavailable') return 'Not cancelled: PIN checks are unavailable right now. Try again shortly.';
  if (code === 'main_admin_required' || (code === 'permission_denied' && why === 'main_admin_required')) return 'Not cancelled: drawing has started, so only a main admin may cancel now.';
  if (code === 'not_authorized' || code === 'permission_denied') return 'Not cancelled: this round can no longer be cancelled (it is already cancelled or finished).';
  if (code === 'round_not_found') return 'Not cancelled: the round no longer exists.';
  if (code === 'invalid_input' && detailsOf(err)['field'] === 'reason' && (why === 'empty' || why === 'too_long' || why === 'invalid')) return `Not cancelled: ${REASON_PROBLEM[why]}`;
  return `Not cancelled: ${textOf(err)}`;
}

/**
 * @param {{
 *   api: ReturnType<typeof import('./api.js').createApi>,
 *   store: ReturnType<typeof import('./store.js').createStore>,
 *   say: (kind: 'info' | 'success' | 'error', text: string) => void,
 *   notAllowed: () => void,
 *   reloadOverview: () => Promise<unknown>,
 *   now?: () => number,
 * }} deps
 */
export function makeCancelActions(deps) {
  const { api, store, say } = deps;
  const now = deps.now ?? Date.now;
  const timeZone = () => /** @type {{ overview?: { day?: { timeZone?: unknown } } } | null} */ (store.get().overview)?.overview?.day?.timeZone;
  /** Once, from one source: the stream's event while it is live, else one reload here. */
  const reconcile = () => {
    if (store.get().connection !== 'live') void deps.reloadOverview();
  };

  /** not_operator signs out (S3d-0); the quiet codes say nothing. @param {unknown} err @returns {boolean} true when handled */
  const handled = (err) => {
    const code = codeOf(err);
    if (code === 'not_operator') {
      deps.notAllowed();
      return true;
    }
    return QUIET.has(code);
  };

  /**
   * POST /rounds/:id/cancel. roundId and roundNumber are the round the form was opened for; reason as typed (checked and
   * trimmed here, as the backend does); pin as typed (checked by the form).
   * @param {string} roundId @param {number} roundNumber @param {string} reason @param {string} pin @returns {Promise<CancelOutcome>}
   */
  async function cancel(roundId, roundNumber, reason, pin) {
    if (store.get().sessionStatus !== 'signed_in') return STALE;
    if (store.get().busy[ROUND_BUSY] === true) return outcome('busy'); // a round action or a cancel runs: the card is disabled meanwhile
    const r = checkCancelReason(reason);
    if (!r.ok) {
      say('error', REASON_PROBLEM[r.code]);
      return outcome('invalid');
    }
    if (liveRoundOf(store.get())?.round.id !== roundId) {
      say('error', `Not cancelled: round ${roundNumber} is no longer the live round.`);
      return outcome('gone');
    }
    const t = store.begin(CANCEL_BUSY);
    store.update((s) => withBusy(s, ROUND_BUSY, true));
    try {
      const done = await api.cancelRound(roundId, r.reason, pin, {});
      if (!store.isLatest(t)) return STALE;
      say('success', `Round ${done.roundNumber} cancelled.`);
      reconcile();
      return outcome('cancelled');
    } catch (err) {
      if (!store.isLatest(t)) return STALE;
      if (handled(err)) return STALE;
      if (outcomeUnknown(err)) {
        /** @type {ReturnType<typeof import('./api.js').round> | null} */ let held = null;
        try {
          held = await api.round(roundId, {}); // once, read only: what the backend holds now
        } catch (e) {
          if (!store.isLatest(t)) return STALE;
          if (handled(e)) return STALE;
        }
        if (!store.isLatest(t)) return STALE;
        reconcile();
        if (held === null) {
          say('error', `Round ${roundNumber} may or may not have been cancelled: the answer did not arrive and the round could not be read. Nothing is sent again. Use Reload the board, then check before trying again.`);
          return outcome('uncertain');
        }
        if (held.state === 'cancelled' && held.cancelReason === r.reason) {
          say('info', `Round ${roundNumber} is now cancelled with the reason you submitted.`);
          return outcome('matches');
        }
        if (held.state === 'cancelled') {
          say('info', `Round ${roundNumber} was cancelled meanwhile by another request.`);
          return outcome('other_reason');
        }
        say('error', `Round ${roundNumber} is still ${stateLabel(held.state).toLowerCase()} as of this check. Nothing was sent again: check the board before trying again.`);
        return outcome('not_cancelled');
      }
      say('error', cancelRefusalMessage(err, now(), timeZone()));
      if (MAY_HAVE_CHANGED.has(codeOf(err))) {
        reconcile();
        return outcome('changed');
      }
      return outcome('refused');
    } finally {
      if (store.isLatest(t)) store.update((s) => withBusy(s, ROUND_BUSY, false));
    }
  }

  return { cancel };
}
