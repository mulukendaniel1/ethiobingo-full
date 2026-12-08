// @ts-check
// Operator management (Stage S3e-4), the only module that calls GET /operators, POST /operators { userId, pin },
// POST /operators/:userId/remove { pin } and POST /operators/:userId/pin-reset { pin } (the backend: main admin only, the fresh
// online check every time, the PIN for every change; routes/access.ts). Its slot in the store (store.js, reserved since S3a):
//   operators  { list }  the allowlist as GET /operators returned it: user id, who added it, when. Never a PIN.
// A change (add, remove, reset):
//   - one at a time, behind one lock (OPERATOR_BUSY) released only by the latest store ticket; a reset (sign-out, expiry,
//     another account) makes every answer stale, and api.js drops an answer of an older session anyway (stale_session).
//   - the PIN reaches this module only as an argument and goes straight into api.js, which puts it in the request body only.
//   - nothing is ever sent again by itself.
//   - not_operator means two things: 403, this account is no longer allowed here (signed out, S3d-0); 409, the account to
//     remove is not on the allowlist (said; the list is loaded again).
//   - pin_not_set is 403 both when this account has no PIN and when the account to reset has none: after a reset refused with
//     it, this account's own PIN status is read once (GET /session, read only) and the answer names whichever it is.
//   - an answer that never arrived (timeout, lost connection, unreadable answer, a 5xx other than pin_check_unavailable): for
//     add and remove the list is loaded once (read only) and the user id looked for; the wording never claims that this request
//     made the change: another main admin may have. A reset cannot be read back (no route shows another account's PIN), and its
//     pin_check_unavailable may come after the reset was committed (PinService.reset clears the attempt count last): it is said
//     to be unconfirmed, never done or not done.
//   - every other answer is a definite refusal: nothing was changed. After already_operator and not_operator (409) the list is
//     loaded again; after a PIN refusal or a local mistake nothing is loaded.

import { outcomeUnknown } from './pinActions.js';
import { LIMIT_TEXT, lockText } from './pinRules.js';
import { CANNOT_MANAGE, ID_PROBLEM, OWN_ACCOUNT, checkOperatorId, manageable, operatorChoice } from './operatorRules.js';
import { withBusy } from './store.js';

/** @typedef {import('./operatorRules.js').OperatorEntry} OperatorEntry */
/**
 * What a load or a change came to.
 * @typedef {{ kind: 'done', list: OperatorEntry[] }
 *   | { kind: 'failed' }
 *   | { kind: 'changed_ok' }
 *   | { kind: 'refused' }
 *   | { kind: 'changed' }
 *   | { kind: 'matches' }
 *   | { kind: 'not_done' }
 *   | { kind: 'uncertain' }
 *   | { kind: 'invalid' }
 *   | { kind: 'busy' }
 *   | { kind: 'stale' }} OperatorOutcome
 */

export const OPERATORS_BUSY = 'operators';
export const OPERATOR_BUSY = 'operator-change';

const QUIET = new Set(['stale_session', 'cancelled', 'session_ended', 'no_session']); // already handled, or no longer relevant
/** @type {Readonly<Record<'add' | 'remove' | 'reset', string>>} */
const NOT_DONE = Object.freeze({ add: 'Not added', remove: 'Not removed', reset: 'PIN not reset' });
/** @param {OperatorOutcome['kind']} kind @returns {OperatorOutcome} */
const outcome = (kind) => /** @type {OperatorOutcome} */ (Object.freeze({ kind }));
const STALE = outcome('stale');

/** @param {unknown} err */
const codeOf = (err) => (typeof err === 'object' && err !== null && typeof /** @type {{ code?: unknown }} */ (err).code === 'string' ? /** @type {{ code: string }} */ (err).code : 'unknown');
/** @param {unknown} err */
const statusOf = (err) => (typeof err === 'object' && err !== null && typeof /** @type {{ status?: unknown }} */ (err).status === 'number' ? /** @type {{ status: number }} */ (err).status : 0);
/** @param {unknown} err */
const textOf = (err) => (err instanceof Error && err.message !== '' ? err.message : 'Something went wrong.');
/** @param {unknown} err */
const retryOf = (err) => (typeof err === 'object' && err !== null ? /** @type {{ retryAfterMs?: unknown }} */ (err).retryAfterMs : undefined);

/**
 * The words for a definite refusal: nothing was changed by this request. Never holds a PIN: the backend never echoes one; its
 * own message is not repeated (it holds the user id, which is named here in the page's words).
 * @param {unknown} err @param {'add' | 'remove' | 'reset'} what @param {string} id @param {number} nowMs @param {unknown} timeZone
 */
export function operatorRefusalMessage(err, what, id, nowMs, timeZone) {
  const code = codeOf(err);
  const not = NOT_DONE[what];
  if (code === 'pin_rejected') return `${not}: the PIN is wrong. ${LIMIT_TEXT}`;
  if (code === 'pin_locked') return `${not}: too many wrong PINs. ${lockText(retryOf(err), nowMs, timeZone)}`;
  if (code === 'pin_not_set') return `${not}: this account has no PIN. Set one on the Account tab first.`;
  if (code === 'pin_required') return `${not}: enter your PIN.`;
  if (code === 'pin_check_unavailable') return `${not}: PIN checks are unavailable right now. Try again shortly.`;
  if (code === 'main_admin_required' || code === 'not_authorized') return `${not}: only a main admin may manage operators.`;
  if (code === 'already_operator' && statusOf(err) === 409) return `${not}: ${id} is already an operator.`;
  if (code === 'not_operator' && statusOf(err) === 409) return `${not}: ${id} is not an operator.`;
  if (code === 'invalid_parameter' || code === 'invalid_input') return `${not}: the user id is not valid.`;
  return `${not}: the server refused the request (${code}).`;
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
export function makeOperatorActions(deps) {
  const { api, store, say } = deps;
  const now = deps.now ?? Date.now;
  const signedIn = () => store.get().sessionStatus === 'signed_in';
  const selfId = () => store.get().sessionInfo?.userId ?? null;
  const timeZone = () => /** @type {{ overview?: { day?: { timeZone?: unknown } } } | null} */ (store.get().overview)?.overview?.day?.timeZone;
  /** @param {OperatorEntry[]} list */
  const keep = (list) => store.update((s) => ({ ...s, operators: { list } }));

  /** 403 not_operator signs out (S3d-0); the quiet codes say nothing. @param {unknown} err @returns {boolean} true when handled */
  const handled = (err) => {
    const code = codeOf(err);
    if (code === 'not_operator' && statusOf(err) === 403) {
      deps.notAllowed();
      return true;
    }
    return QUIET.has(code);
  };

  /** GET /operators. Read only. @param {boolean} [quiet] true: a failure is not said here (the caller says it) @returns {Promise<OperatorOutcome>} */
  async function load(quiet = false) {
    if (!signedIn() || operatorChoice(store.get()) !== 'manage') return STALE;
    const t = store.begin(OPERATORS_BUSY);
    store.update((s) => withBusy(s, OPERATORS_BUSY, true));
    try {
      const list = await api.operators({});
      if (!store.isLatest(t)) return STALE;
      keep(list);
      return { kind: 'done', list };
    } catch (err) {
      if (!store.isLatest(t)) return STALE;
      if (!handled(err) && !quiet) say('error', `Operators: ${textOf(err)}`, [], { retry: () => void load() }); // a load: Retry (redesign UI-3)
      return outcome('failed');
    } finally {
      if (store.isLatest(t)) store.update((s) => withBusy(s, OPERATORS_BUSY, false));
    }
  }

  /** The Settings tab opened: the main admin's list is loaded; an operator sends nothing. */
  async function open() {
    if (operatorChoice(store.get()) === 'manage') await load();
  }

  /**
   * One change behind the lock.
   * @param {'add' | 'remove' | 'reset'} what @param {string} id a checked user id @param {() => Promise<true>} send
   * @returns {Promise<OperatorOutcome>}
   */
  async function change(what, id, send) {
    // redesign UI-2 (owner decision 1): every message here names the operator; the notification history keeps it masked
    /** @param {'info' | 'success' | 'error'} kind @param {string} text */
    const say = (kind, text) => deps.say(kind, text, [id]);
    const t = store.begin(OPERATOR_BUSY);
    store.update((s) => withBusy(s, OPERATOR_BUSY, true));
    try {
      await send();
      if (!store.isLatest(t)) return STALE;
      if (what === 'add') say('success', `${id} added as an operator.`);
      else if (what === 'remove') say('success', `${id} removed. They can no longer use the physical bingo dashboard.`);
      else say('success', `The PIN of ${id} was reset. They set a new PIN before their next protected action.`);
      if (what !== 'reset') void load(true);
      return outcome('changed_ok');
    } catch (err) {
      if (!store.isLatest(t)) return STALE;
      if (handled(err)) return STALE;
      const code = codeOf(err);
      if (what === 'reset' && (outcomeUnknown(err) || code === 'pin_check_unavailable')) {
        say('error', `The PIN reset of ${id} could not be confirmed: it may or may not have been made. Nothing is sent again. Before resetting again, check with ${id}: if they have already set a new PIN, another reset would remove it.`);
        return outcome('uncertain');
      }
      if (outcomeUnknown(err)) {
        const r = await load(true); // once, read only: the allowlist now
        if (!store.isLatest(t)) return STALE;
        const verb = what === 'add' ? 'added' : 'removed';
        if (r.kind !== 'done') {
          say('error', `${id} may or may not have been ${verb}: the answer did not arrive and the list could not be read. Nothing is sent again. Use Reload operators, then check before trying again.`);
          return outcome('uncertain');
        }
        const listed = r.list.some((o) => o.userId === id);
        if (listed === (what === 'add')) {
          say('info', what === 'add' ? `${id} is now an operator.` : `${id} is no longer an operator.`);
          return outcome('matches');
        }
        say('error', `${id} ${what === 'add' ? 'is not an operator' : 'is still an operator'} as of this check. Nothing was sent again: check the list before trying again.`);
        return outcome('not_done');
      }
      if (what === 'reset' && code === 'pin_not_set') {
        /** @type {boolean | null} */ let ownPin = null;
        try {
          ownPin = (await api.session({})).pinSet; // once, read only: whose PIN is missing
        } catch (e) {
          if (!store.isLatest(t)) return STALE;
          if (handled(e)) return STALE;
        }
        if (!store.isLatest(t)) return STALE;
        if (ownPin === false) say('error', `${NOT_DONE.reset}: this account has no PIN. Set one on the Account tab first.`);
        else if (ownPin === true) say('error', `${NOT_DONE.reset}: ${id} has no PIN to reset (none was set, or it was already reset).`);
        else say('error', `${NOT_DONE.reset}: the server says there is no PIN, either on this account or on ${id}; this account's PIN status could not be read.`);
        return outcome('refused');
      }
      say('error', operatorRefusalMessage(err, what, id, now(), timeZone()));
      if ((code === 'already_operator' || code === 'not_operator') && statusOf(err) === 409) {
        void load(true);
        return outcome('changed');
      }
      return outcome('refused');
    } finally {
      if (store.isLatest(t)) store.update((s) => withBusy(s, OPERATOR_BUSY, false));
    }
  }

  /** The checks every change makes before anything is sent. @returns {OperatorOutcome | null} null: go on */
  const refuseFirst = () => {
    if (!signedIn() || operatorChoice(store.get()) !== 'manage') return STALE;
    if (store.get().busy[OPERATOR_BUSY] === true) return outcome('busy'); // the section is disabled meanwhile
    return null;
  };
  /** remove and reset: only an id the page can send, never the current admin's own. @param {string} id @returns {OperatorOutcome | null} */
  const refuseTarget = (id) => {
    if (!manageable(id)) {
      say('error', CANNOT_MANAGE);
      return outcome('invalid');
    }
    if (id === selfId()) {
      say('error', OWN_ACCOUNT);
      return outcome('invalid');
    }
    return null;
  };

  /** POST /operators. typed as entered (trimmed and checked here). @param {string} typed @param {string} pin @returns {Promise<OperatorOutcome>} */
  async function add(typed, pin) {
    const first = refuseFirst();
    if (first !== null) return first;
    const c = checkOperatorId(typed);
    if (!c.ok) {
      say('error', ID_PROBLEM[c.code]);
      return outcome('invalid');
    }
    return change('add', c.id, () => api.addOperator(c.id, pin, {}));
  }

  /** POST /operators/:userId/remove. @param {string} id @param {string} pin @returns {Promise<OperatorOutcome>} */
  async function remove(id, pin) {
    const first = refuseFirst() ?? refuseTarget(id);
    if (first !== null) return first;
    return change('remove', id, () => api.removeOperator(id, pin, {}));
  }

  /** POST /operators/:userId/pin-reset. @param {string} id @param {string} pin @returns {Promise<OperatorOutcome>} */
  async function resetPin(id, pin) {
    const first = refuseFirst() ?? refuseTarget(id);
    if (first !== null) return first;
    return change('reset', id, () => api.resetOperatorPin(id, pin, {}));
  }

  return { open, load, add, remove, resetPin };
}
