// @ts-check
// Physical operator accounts (B3d), the only module that calls GET /operators/accounts, POST /operators/accounts and
// POST /operators/:userId/password-reset (the backend: main admin only, the fresh online check every time, the PIN for both changes;
// physicalbackend/src/routes/accountAdmin.ts). Its slot in the store:
//   operatorAccounts  { list }  the accounts as GET /operators/accounts returned them. Never a password, a hash or a token.
// A change (create, reset):
//   - one at a time, behind one lock (ACCOUNT_BUSY) released only by the latest store ticket; a reset of the store (sign-out,
//     expiry, another account) makes every answer stale, and api.js drops an answer of an older session anyway.
//   - the PIN reaches this module only as an argument and goes straight into api.js, which puts it in the request body only.
//   - the temporary password of the answer is handed back to the caller (accountAdminView.js shows it once) and nowhere else: never
//     in the store, a message or the notification history (which the tab's session storage keeps). A stale answer drops it.
//   - nothing is ever sent again by itself.
//   - an answer that never arrived: a creation may have been made (its temporary password is then lost: the main admin resets the
//     password of the account once it is listed); a reset may have been made (resetting again issues another temporary password
//     and is safe: the operator cannot have used one they never received). The list is loaded once, read only.
//   - 403 not_operator: this account is no longer allowed here (signed out, S3d-0).

import { accountRefusalMessage, checkNewAccount } from './accountAdminRules.js';
import { manageable, operatorChoice } from './operatorRules.js';
import { outcomeUnknown } from './pinActions.js';
import { withBusy } from './store.js';

/** @typedef {import('./accountAdminRules.js').OperatorAccount} OperatorAccount */
/**
 * What a load or a change came to. issued holds the temporary password, for the view to show once.
 * @typedef {{ kind: 'done', list: OperatorAccount[] }
 *   | { kind: 'failed' }
 *   | { kind: 'issued', what: 'create' | 'reset', userId: string, username: string, temporaryPassword: string }
 *   | { kind: 'refused', field?: string }
 *   | { kind: 'uncertain' }
 *   | { kind: 'invalid', field?: string, message: string }
 *   | { kind: 'busy' }
 *   | { kind: 'stale' }} AccountOutcome
 */

export const ACCOUNTS_BUSY = 'operator-accounts';
export const ACCOUNT_BUSY = 'operator-account-change';

const QUIET = new Set(['stale_session', 'cancelled', 'session_ended', 'no_session']); // already handled, or no longer relevant
/** @type {AccountOutcome} */ const STALE = Object.freeze({ kind: 'stale' });

/** @param {unknown} err */
const codeOf = (err) => (typeof err === 'object' && err !== null && typeof /** @type {{ code?: unknown }} */ (err).code === 'string' ? /** @type {{ code: string }} */ (err).code : 'unknown');
/** @param {unknown} err */
const statusOf = (err) => (typeof err === 'object' && err !== null && typeof /** @type {{ status?: unknown }} */ (err).status === 'number' ? /** @type {{ status: number }} */ (err).status : 0);
/** @param {unknown} err */
const fieldOf = (err) => {
  const f = typeof err === 'object' && err !== null ? /** @type {{ details?: { field?: unknown } }} */ (err).details?.field : undefined;
  return typeof f === 'string' ? f : undefined;
};
/** @param {unknown} err */
const textOf = (err) => (err instanceof Error && err.message !== '' ? err.message : 'Something went wrong.');

/**
 * @param {{
 *   api: ReturnType<typeof import('./api.js').createApi>,
 *   store: ReturnType<typeof import('./store.js').createStore>,
 *   say: (kind: 'info' | 'success' | 'error', text: string, mask?: readonly string[], extra?: { retry?: () => void }) => void,
 *   notAllowed: () => void,
 *   now?: () => number,
 * }} deps
 */
export function makeAccountAdminActions(deps) {
  const { api, store, say } = deps;
  const now = deps.now ?? Date.now;
  const timeZone = () => /** @type {{ overview?: { day?: { timeZone?: unknown } } } | null} */ (store.get().overview)?.overview?.day?.timeZone;
  const allowed = () => store.get().sessionStatus === 'signed_in' && operatorChoice(store.get()) === 'manage';

  /** 403 not_operator signs out (S3d-0); the quiet codes say nothing. @param {unknown} err @returns {boolean} true when handled */
  const handled = (err) => {
    if (codeOf(err) === 'not_operator' && statusOf(err) === 403) {
      deps.notAllowed();
      return true;
    }
    return QUIET.has(codeOf(err));
  };

  /** GET /operators/accounts. Read only. @param {boolean} [quiet] a failure is not said here @returns {Promise<AccountOutcome>} */
  async function load(quiet = false) {
    if (!allowed()) return STALE;
    const t = store.begin(ACCOUNTS_BUSY);
    store.update((s) => withBusy(s, ACCOUNTS_BUSY, true));
    try {
      const list = await api.operatorAccounts({});
      if (!store.isLatest(t)) return STALE;
      store.update((s) => ({ ...s, operatorAccounts: { list } }));
      return { kind: 'done', list };
    } catch (err) {
      if (!store.isLatest(t)) return STALE;
      if (!handled(err) && !quiet) say('error', `Operator accounts: ${textOf(err)}`, [], { retry: () => void load() }); // a load: Retry
      return { kind: 'failed' };
    } finally {
      if (store.isLatest(t)) store.update((s) => withBusy(s, ACCOUNTS_BUSY, false));
    }
  }

  /** The Settings tab opened: the main admin's list is loaded; anyone else sends nothing. */
  async function open() {
    if (allowed()) await load();
  }

  /**
   * One change behind the lock.
   * @param {'create' | 'reset'} what @param {string} name the username, for the messages
   * @param {() => Promise<{ account: { userId: string, username: string }, temporaryPassword: string }>} send
   * @returns {Promise<AccountOutcome>}
   */
  async function change(what, name, send) {
    const t = store.begin(ACCOUNT_BUSY);
    store.update((s) => withBusy(s, ACCOUNT_BUSY, true));
    try {
      const r = await send();
      if (!store.isLatest(t)) return STALE; // the session changed: the temporary password is dropped with the answer
      say('success', what === 'create'
        ? `Account ${r.account.username} created and added as an operator. Give them the temporary password shown in the section.`
        : `The password of ${r.account.username} was reset and their open session ended. Give them the temporary password shown in the section.`);
      void load(true);
      return { kind: 'issued', what, userId: r.account.userId, username: r.account.username, temporaryPassword: r.temporaryPassword };
    } catch (err) {
      if (!store.isLatest(t)) return STALE;
      if (handled(err)) return STALE;
      if (outcomeUnknown(err)) {
        say('error', what === 'create'
          ? `The account ${name} may or may not have been created: the answer did not arrive. Nothing is sent again. Reload the accounts: if it is listed, use Reset password to give it a temporary password.`
          : `The password reset of ${name} could not be confirmed: the answer did not arrive. Nothing is sent again. To give them a temporary password, reset it again: an earlier temporary password was never shown, so it cannot have been used.`);
        void load(true);
        return { kind: 'uncertain' };
      }
      say('error', accountRefusalMessage(err, what, now(), timeZone()));
      const field = fieldOf(err) ?? (codeOf(err) === 'username_taken' ? 'username' : codeOf(err) === 'phone_taken' ? 'phone' : undefined);
      if (codeOf(err) === 'account_not_found' || codeOf(err) === 'version_conflict') void load(true);
      return field === undefined ? { kind: 'refused' } : { kind: 'refused', field };
    } finally {
      if (store.isLatest(t)) store.update((s) => withBusy(s, ACCOUNT_BUSY, false));
    }
  }

  /** The checks every change makes before anything is sent. @returns {AccountOutcome | null} null: go on */
  const refuseFirst = () => {
    if (!allowed()) return STALE;
    if (store.get().busy[ACCOUNT_BUSY] === true) return { kind: 'busy' };
    return null;
  };

  /**
   * POST /operators/accounts. The fields as typed (trimmed and checked to be filled in here; the backend checks the rest).
   * @param {{ username: unknown, fullName: unknown, phone: unknown, location: unknown }} raw @param {string} pin
   * @returns {Promise<AccountOutcome>}
   */
  async function create(raw, pin) {
    const first = refuseFirst();
    if (first !== null) return first;
    const c = checkNewAccount(raw);
    if (!c.ok) return { kind: 'invalid', field: c.field, message: c.message };
    const v = c.value;
    return change('create', v.username, () => api.createOperatorAccount(v, pin, {}));
  }

  /** POST /operators/:userId/password-reset. @param {string} userId @param {string} username @param {string} pin @returns {Promise<AccountOutcome>} */
  async function resetPassword(userId, username, pin) {
    const first = refuseFirst();
    if (first !== null) return first;
    if (!manageable(userId)) return { kind: 'invalid', message: 'This account id cannot be sent from the dashboard.' };
    return change('reset', username, () => api.resetOperatorPassword(userId, pin, {}));
  }

  return { open, load, create, resetPassword };
}
