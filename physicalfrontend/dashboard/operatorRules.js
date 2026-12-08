// @ts-check
// Operator management rules (Stage S3e-4): who sees the Operators section, which ids the page takes and what it shows of an
// allowlist entry. Pure functions; the backend decides every request again (routes/access.ts, permissions.ts, operatorService.ts).
//   who    the main admin: the session's role is main_admin and its actions (the backend's actionsFor) include operator.manage.
//          An operator gets no section and sends no operator request.
//   ids    the backend's own rule is ^[A-Za-z0-9_.:-]{1,64}$ (http/request.ts idParam), but an account signs in only with
//          ^[A-Za-z0-9_-]{1,64}$ (auth/adminClient.ts USER_ID_RE) and api.js sends only that in a path: the page adds only such ids,
//          so it never adds an entry that can never sign in or that it could not remove again. Surrounding whitespace is trimmed
//          first. An entry made elsewhere with . or : is shown without buttons, with the reason.
//   own    the current admin's own entry is shown without Remove and Reset PIN: their own PIN is changed on the Account tab.
//   rows   the user id, when it was added and by whom: "You" for the current admin, else the adder's user id. Nothing else.

import { formatTimestamp } from './timeFormat.js';
import { idRef } from './components.js';

/** @typedef {import('./store.js').DashboardState} DashboardState */
/** @typedef {{ userId: string, addedBy: string, addedAt: string }} OperatorEntry */
/** @typedef {{ userId: string, addedText: string, byText: string, by: import('./components.js').Cell, action: 'manage' | 'self' | 'unmanageable' }} OperatorRow */

export const OPERATOR_ID = /^[A-Za-z0-9_-]{1,64}$/;

export const ID_PROBLEM = Object.freeze({
  empty: 'Enter the user id of the account to add.',
  invalid: 'A user id is 1 to 64 characters: letters, digits, _ and - only.',
});

export const CANNOT_MANAGE = 'This account cannot be managed from the dashboard: its user id has characters (. or :) that the dashboard does not send. Nothing can be changed for it here.';
export const OWN_ACCOUNT = 'This is your own account: it cannot be removed or have its PIN reset here. Change your own PIN on the Account tab.';

/** The user id typed into the add form, trimmed and checked. @param {unknown} value @returns {{ ok: true, id: string } | { ok: false, code: 'empty' | 'invalid' }} */
export function checkOperatorId(value) {
  if (typeof value !== 'string') return { ok: false, code: 'empty' };
  const id = value.trim();
  if (id === '') return { ok: false, code: 'empty' };
  if (!OPERATOR_ID.test(id)) return { ok: false, code: 'invalid' };
  return { ok: true, id };
}

/** Whether the page can send this id in a path (api.js idSegment). @param {unknown} id */
export function manageable(id) {
  return typeof id === 'string' && OPERATOR_ID.test(id);
}

/** 'manage' for the main admin, else 'none'. @param {DashboardState} s @returns {'manage' | 'none'} */
export function operatorChoice(s) {
  const info = s.sessionInfo;
  if (s.sessionStatus !== 'signed_in' || info === null) return 'none';
  return info.role === 'main_admin' && info.actions.includes('operator.manage') ? 'manage' : 'none';
}

/**
 * What the section shows of each entry, in the backend's order.
 * @param {readonly OperatorEntry[]} list @param {string | null} selfId @param {unknown} timeZone @returns {OperatorRow[]}
 */
export function toOperatorRows(list, selfId, timeZone) {
  return list.map((o) => ({
    userId: o.userId,
    addedText: `Added ${formatTimestamp(o.addedAt)}`, // redesign UI-3: the one timestamp format; "—" when unknown
    byText: `Added by ${selfId !== null && o.addedBy === selfId ? 'You' : o.addedBy}`,
    /** @type {import('./components.js').Cell} the same, the id as an id (redesign UI-3) */
    by: ['Added by ', selfId !== null && o.addedBy === selfId ? 'You' : idRef(o.addedBy)],
    action: selfId !== null && o.userId === selfId ? 'self' : manageable(o.userId) ? 'manage' : 'unmanageable',
  }));
}

/** @param {string} id */
export const removeQuestion = (id) => `Remove ${id}? They can no longer use the physical bingo dashboard. Rounds and sales they made stay recorded.`;
/** @param {string} id */
export const resetQuestion = (id) => `Reset the PIN of ${id}? They must set a new PIN before their next protected action.`;
