// @ts-check
// A Physical operator's own password (B3d), the only module that calls POST /auth/password: the forced change after a sign-in with a
// temporary password, and a change on the Account tab. The backend checks the current password, the policy and the confirmation
// (physicalbackend/src/services/accountSessionService.ts); the page checks only that the fields are filled in and that the two new
// passwords match (accountAdminRules.js). One change at a time (PASSWORD_BUSY); nothing is sent again by itself.
// The answer's token replaces the current one through session.replaceToken, and only while the session the change was asked in is
// still current: it is never kept here, in the store or in a message. The new token starts a new session epoch, so the page
// starts again on the overview (a forced change: the dashboard opens).
// The passwords reach this module only as arguments and go straight into api.js, which puts them in the request body only.

import { checkPasswordChange, passwordRefusalMessage } from './accountAdminRules.js';
import { outcomeUnknown } from './pinActions.js';
import { withBusy } from './store.js';

/** @typedef {{ ok: true } | { ok: false, message: string }} PasswordOutcome message '' says nothing (the session changed or ended) */

export const PASSWORD_BUSY = 'password-change';

const QUIET = new Set(['stale_session', 'cancelled', 'session_ended', 'no_session']); // already handled, or no longer relevant

/** @param {unknown} err */
const codeOf = (err) => (typeof err === 'object' && err !== null && typeof /** @type {{ code?: unknown }} */ (err).code === 'string' ? /** @type {{ code: string }} */ (err).code : 'unknown');

/**
 * @param {{
 *   api: ReturnType<typeof import('./api.js').createApi>,
 *   session: { snapshot(): { epoch: number } | null, replaceToken(token: unknown, epoch: number): boolean, kind(): 'admin' | 'operator' | null },
 *   store: ReturnType<typeof import('./store.js').createStore>,
 *   say: (kind: 'info' | 'success' | 'error', text: string) => void,
 * }} deps
 */
export function makePasswordActions(deps) {
  const { api, session, store, say } = deps;

  /**
   * POST /auth/password. @param {string} current @param {string} next @param {string} confirm
   * @returns {Promise<PasswordOutcome>}
   */
  async function change(current, next, confirm) {
    if (store.get().busy[PASSWORD_BUSY] === true) return { ok: false, message: '' };
    const snap = session.snapshot();
    if (snap === null || session.kind() !== 'operator') return { ok: false, message: 'Only a Physical Bingo operator account changes its password here.' };
    const problem = checkPasswordChange(current, next, confirm);
    if (problem !== null) return { ok: false, message: problem };
    const t = store.begin(PASSWORD_BUSY);
    store.update((s) => withBusy(s, PASSWORD_BUSY, true));
    try {
      const r = await api.changePassword(current, next, confirm, {});
      if (!session.replaceToken(r.token, snap.epoch)) return { ok: false, message: '' }; // signed out or another account meanwhile
      say('success', 'Password changed. Use the new password the next time you sign in.');
      return { ok: true };
    } catch (err) {
      if (QUIET.has(codeOf(err))) return { ok: false, message: '' };
      if (outcomeUnknown(err)) return { ok: false, message: 'The answer did not arrive: the password may or may not have been changed. Nothing is sent again. If this session ends, sign in with the new password; otherwise try again.' };
      return { ok: false, message: passwordRefusalMessage(err) };
    } finally {
      if (store.isLatest(t)) store.update((s) => withBusy(s, PASSWORD_BUSY, false));
    }
  }

  return { change };
}
