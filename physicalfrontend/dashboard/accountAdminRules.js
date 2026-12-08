// @ts-check
// Physical operator accounts (B3d): the words of the main admin's account section and of the password forms. Pure: no request, no
// page, no storage. The backend checks every rule (physicalbackend/src/domain/account.ts and passwordPolicy.ts); nothing here
// repeats one beyond "every field is filled in" and "the two new passwords match", so the page never refuses what the backend
// would take. A refusal names the field and the backend's reason; the backend never echoes a password and nothing here shows one.

import { LIMIT_TEXT, lockText } from './pinRules.js';
import { formatTimestamp } from './timeFormat.js';

/** @typedef {import('./components.js').Tone} Tone */
/** @typedef {ReturnType<typeof import('./api.js').operatorAccount>} OperatorAccount */
/** @typedef {{ username: string, fullName: string, phone: string, location: string }} NewAccountInput */

// What the backend asks of a new password (passwordPolicy.ts P1-P6), shown as a hint before the operator types one.
export const PASSWORD_HINT = 'At least 10 characters, with a lowercase letter, an uppercase letter, a digit and a special character such as ! @ # - _. No spaces. It must not contain your username or your phone number, and must not be a common password.';

// The temporary password answer: shown once, never kept (owner decision 2026-12-06).
export const ONCE_TEXT = 'Shown once. Give it to the operator in person; it is not stored and cannot be shown again. They must change it when they first sign in.';

/** @type {Readonly<Record<keyof NewAccountInput, string>>} */
export const FIELD_LABEL = Object.freeze({ username: 'Username', fullName: 'Full name', phone: 'Phone number', location: 'Location' });

/** The backend's field reasons (domain/account.ts FieldFailure), in words. @type {Readonly<Record<string, string>>} */
const REASON_TEXT = Object.freeze({
  missing: 'is required',
  too_short: 'is too short',
  too_long: 'is too long',
  format: 'has characters or a form that is not allowed',
  reserved: 'is reserved: choose another one',
});

// What each field takes (domain/account.ts), said with a format refusal.
/** @type {Readonly<Record<string, string>>} */
const FIELD_RULE = Object.freeze({
  username: 'Use 3 to 32 characters: letters, digits, . _ -, starting with a letter (it is saved in lowercase).',
  fullName: 'Use letters, spaces, . \' and -.',
  phone: 'Use an Ethiopian mobile number starting with 09 or 07, such as 0911 22 33 44 or +251 911 22 33 44.',
  location: 'Use up to 80 characters, without control characters.',
});

/**
 * The typed fields, trimmed; each must be filled in. The backend checks everything else.
 * @param {{ username: unknown, fullName: unknown, phone: unknown, location: unknown }} raw
 * @returns {{ ok: true, value: NewAccountInput } | { ok: false, field: keyof NewAccountInput, message: string }}
 */
export function checkNewAccount(raw) {
  /** @type {Record<string, string>} */ const v = {};
  for (const k of /** @type {(keyof NewAccountInput)[]} */ (['username', 'fullName', 'phone', 'location'])) {
    const t = typeof raw[k] === 'string' ? /** @type {string} */ (raw[k]).trim() : '';
    if (t === '') return { ok: false, field: k, message: `Enter the ${FIELD_LABEL[k].toLowerCase()}.` };
    v[k] = t;
  }
  return { ok: true, value: /** @type {NewAccountInput} */ (v) };
}

/**
 * The three password fields as typed: each filled in, the two new ones equal, the new one not the current one. Never repeats a
 * password. null: go on.
 * @param {string} current @param {string} next @param {string} confirm @returns {string | null}
 */
export function checkPasswordChange(current, next, confirm) {
  if (current === '') return 'Enter your current password.';
  if (next === '') return 'Enter a new password.';
  if (confirm === '') return 'Enter the new password again.';
  if (next !== confirm) return 'The two new passwords do not match. Type them again.';
  if (next === current) return 'The new password must differ from the current one.';
  return null;
}

/**
 * The status of an account as the main admin sees it: the first thing that stops it from working.
 * @param {Pick<OperatorAccount, 'onAllowlist' | 'suspended' | 'mustChangePassword'>} a @returns {{ tone: Tone, text: string }}
 */
export function accountStatus(a) {
  if (!a.onAllowlist) return { tone: 'bad', text: 'Disabled' };
  if (a.suspended) return { tone: 'bad', text: 'Subscription suspended' };
  if (a.mustChangePassword) return { tone: 'warn', text: 'Must change password' };
  return { tone: 'ok', text: 'Active' };
}

/** What each status means for the operator. @param {Pick<OperatorAccount, 'onAllowlist' | 'suspended' | 'mustChangePassword'>} a */
export function accountStatusNote(a) {
  if (!a.onAllowlist) return 'Not on the operator allowlist: this account cannot sign in. Add its user id above to enable it.';
  if (a.suspended) return 'The subscription is suspended: this account cannot sign in until it is reinstated on the Subscriptions tab.';
  if (a.mustChangePassword) return 'Signs in with a temporary password and must change it first.';
  return 'Can sign in.';
}

/**
 * The rows of the list, in the backend's order.
 * @param {readonly OperatorAccount[]} list @param {string | null} selfId
 */
export function toAccountRows(list, selfId) {
  return list.map((a) => ({
    userId: a.userId,
    username: a.username,
    fullName: a.fullName,
    phone: a.phone,
    location: a.location,
    status: accountStatus(a),
    note: accountStatusNote(a),
    createdText: `Created ${formatTimestamp(a.createdAt)} by ${selfId !== null && a.createdBy === selfId ? 'You' : a.createdBy}`,
  }));
}

/** @param {unknown} err */
const codeOf = (err) => (typeof err === 'object' && err !== null && typeof /** @type {{ code?: unknown }} */ (err).code === 'string' ? /** @type {{ code: string }} */ (err).code : 'unknown');
/** @param {unknown} err */
const detailsOf = (err) => /** @type {Record<string, unknown>} */ ((typeof err === 'object' && err !== null && /** @type {{ details?: unknown }} */ (err).details) || {});
/** @param {unknown} err */
const retryOf = (err) => (typeof err === 'object' && err !== null ? /** @type {{ retryAfterMs?: unknown }} */ (err).retryAfterMs : undefined);
/** @param {unknown} err */
const textOf = (err) => (err instanceof Error && err.message !== '' ? err.message : 'Something went wrong.');

/**
 * The words for a refused creation or password reset: nothing was changed. The field and reason come from the backend's safe
 * details; a username or phone in use is named as such. Never holds a PIN or a password.
 * @param {unknown} err @param {'create' | 'reset'} what @param {number} nowMs @param {unknown} timeZone
 */
export function accountRefusalMessage(err, what, nowMs, timeZone) {
  const code = codeOf(err);
  const not = what === 'create' ? 'Account not created' : 'Password not reset';
  if (code === 'invalid_input') {
    const d = detailsOf(err);
    const field = typeof d['field'] === 'string' ? d['field'] : '';
    const reason = typeof d['reason'] === 'string' ? d['reason'] : '';
    const label = Object.hasOwn(FIELD_LABEL, field) ? FIELD_LABEL[/** @type {keyof NewAccountInput} */ (field)] : 'A field';
    const why = Object.hasOwn(REASON_TEXT, reason) ? REASON_TEXT[reason] : 'is not valid';
    const rule = reason === 'format' && Object.hasOwn(FIELD_RULE, field) ? ` ${FIELD_RULE[field]}` : '';
    return `${not}: ${label} ${why}.${rule}`;
  }
  if (code === 'username_taken') return `${not}: that username is already taken. Choose another one.`;
  if (code === 'phone_taken') return `${not}: that phone number is already used by another account.`;
  if (code === 'account_not_found') return `${not}: the account no longer exists. Reload the accounts.`;
  if (code === 'version_conflict') return `${not}: the password was changed meanwhile. Reload the accounts and try again.`;
  if (code === 'pin_rejected') return `${not}: the PIN is wrong. ${LIMIT_TEXT}`;
  if (code === 'pin_locked') return `${not}: too many wrong PINs. ${lockText(retryOf(err), nowMs, timeZone)}`;
  if (code === 'pin_not_set') return `${not}: this account has no PIN. Set one on the Account tab first.`;
  if (code === 'pin_required') return `${not}: enter your PIN.`;
  if (code === 'pin_check_unavailable') return `${not}: PIN checks are unavailable right now. Try again shortly.`;
  if (code === 'main_admin_required' || code === 'not_authorized') return `${not}: only a main admin may manage operator accounts.`;
  return `${not}: ${textOf(err)}`;
}

/**
 * The words for a refused password change. The backend names the broken rule in its message (passwordPolicy.ts), never the password.
 * @param {unknown} err
 */
export function passwordRefusalMessage(err) {
  const code = codeOf(err);
  if (code === 'current_password_incorrect') return 'The current password is wrong. Nothing was changed. After 5 wrong attempts, sign-in is locked for 15 minutes.';
  if (code === 'password_rejected') return `Nothing was changed: ${textOf(err)}.`;
  if (code === 'login_locked') return 'Too many wrong passwords: this account is locked for a while. Try again later.';
  if (code === 'version_conflict') return 'The password was changed meanwhile. Sign out and sign in again.';
  if (code === 'not_physical_account') return 'This account signs in through the admin system: change its password there.';
  return `Password not changed: ${textOf(err)}`;
}
