// B3d: accountAdminRules.js, pure. The page refuses only empty fields and mismatched new passwords; the backend decides the rest.
// Status words in the order that stops an account first; refusal words from the backend's codes and safe details, never a password.
import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import {
  accountRefusalMessage, accountStatus, accountStatusNote, checkNewAccount, checkPasswordChange, FIELD_LABEL, ONCE_TEXT, PASSWORD_HINT,
  passwordRefusalMessage, toAccountRows,
} from '../accountAdminRules.js';

const err = (code, extra = {}) => Object.assign(new Error(extra.message ?? `refused (${code})`), { code, status: extra.status ?? 400, details: extra.details ?? {}, retryAfterMs: extra.retryAfterMs ?? 0 });
const ACC = { userId: 'pa_aaaaaaaaaaaaaaaaaaaaaaaaaa', username: 'abebe.k', fullName: 'Abebe Kebede', phone: '+251911223344', location: 'Bole', mustChangePassword: false, version: 2, createdAt: '2026-12-06T07:00:00.000Z', createdBy: 'u_admin', onAllowlist: true, suspended: false };

describe('B3d account rules', () => {
  test('a new account: every field trimmed and required, nothing else checked here', () => {
    assert.deepEqual(checkNewAccount({ username: ' abebe.k ', fullName: 'Abebe Kebede', phone: ' 0911 22 33 44', location: 'Bole ' }),
      { ok: true, value: { username: 'abebe.k', fullName: 'Abebe Kebede', phone: '0911 22 33 44', location: 'Bole' } });
    for (const k of ['username', 'fullName', 'phone', 'location']) {
      const r = checkNewAccount({ username: 'a', fullName: 'b', phone: 'c', location: 'd', [k]: '   ' });
      assert.deepEqual([r.ok, r.ok ? null : r.field], [false, k]);
      assert.equal(r.ok ? '' : r.message, `Enter the ${FIELD_LABEL[k].toLowerCase()}.`);
    }
    assert.equal(checkNewAccount({ username: 42, fullName: 'b', phone: 'c', location: 'd' }).ok, false, 'not text: missing');
    assert.equal(checkNewAccount({ username: 'AB', fullName: '1', phone: 'x', location: 'y' }).ok, true, 'the format is the backend\'s to judge');
  });

  test('a password change: three filled fields, the two new ones equal, the new one not the current one', () => {
    assert.equal(checkPasswordChange('', 'a', 'a'), 'Enter your current password.');
    assert.equal(checkPasswordChange('c', '', ''), 'Enter a new password.');
    assert.equal(checkPasswordChange('c', 'n', ''), 'Enter the new password again.');
    assert.equal(checkPasswordChange('c', 'Blue-Nile42Morning', 'Blue-Nile42Mornin'), 'The two new passwords do not match. Type them again.');
    assert.equal(checkPasswordChange('Same-Pass42x', 'Same-Pass42x', 'Same-Pass42x'), 'The new password must differ from the current one.');
    assert.equal(checkPasswordChange('c', 'short', 'short'), null, 'the policy is the backend\'s');
    for (const pw of ['Blue-Nile42Morning', 'Same-Pass42x']) {
      for (const m of [checkPasswordChange('c', pw, `${pw}x`), checkPasswordChange(pw, pw, pw)]) assert.equal(String(m).includes(pw), false, 'never repeats a password');
    }
  });

  test('status: disabled first, then suspended, then must change, else active; with what it means', () => {
    assert.deepEqual(accountStatus(ACC), { tone: 'ok', text: 'Active' });
    assert.deepEqual(accountStatus({ ...ACC, mustChangePassword: true }), { tone: 'warn', text: 'Must change password' });
    assert.deepEqual(accountStatus({ ...ACC, mustChangePassword: true, suspended: true }), { tone: 'bad', text: 'Subscription suspended' });
    assert.deepEqual(accountStatus({ ...ACC, mustChangePassword: true, suspended: true, onAllowlist: false }), { tone: 'bad', text: 'Disabled' });
    assert.match(accountStatusNote({ ...ACC, onAllowlist: false }), /cannot sign in/);
    assert.match(accountStatusNote({ ...ACC, suspended: true }), /Subscriptions tab/);
    assert.match(accountStatusNote({ ...ACC, mustChangePassword: true }), /temporary password/);
    assert.equal(accountStatusNote(ACC), 'Can sign in.');
  });

  test('rows: the list in its order, "You" for the current admin, the one timestamp format', () => {
    const rows = toAccountRows([ACC, { ...ACC, userId: 'pa_bbbbbbbbbbbbbbbbbbbbbbbbbb', username: 'almaz', createdBy: 'u_other' }], 'u_admin');
    assert.deepEqual(rows.map((r) => [r.username, r.status.text]), [['abebe.k', 'Active'], ['almaz', 'Active']]);
    assert.match(rows[0].createdText, /^Created .+ by You$/);
    assert.match(rows[1].createdText, / by u_other$/);
    assert.equal(JSON.stringify(rows).includes('password'), false);
  });

  test('refusals of a creation or reset: the field and reason in words, taken names, PIN refusals; never a password', () => {
    const at = Date.UTC(2026, 11, 6, 9, 0, 0);
    assert.equal(accountRefusalMessage(err('invalid_input', { details: { field: 'username', reason: 'reserved' } }), 'create', at, 'Africa/Addis_Ababa'), 'Account not created: Username is reserved: choose another one.');
    assert.match(accountRefusalMessage(err('invalid_input', { details: { field: 'phone', reason: 'format' } }), 'create', at, null), /^Account not created: Phone number has characters or a form that is not allowed\. Use an Ethiopian mobile number starting with 09 or 07/);
    assert.equal(accountRefusalMessage(err('invalid_input', { details: { field: 'evil<b>', reason: 'x' } }), 'create', at, null), 'Account not created: A field is not valid.');
    assert.equal(accountRefusalMessage(err('username_taken', { status: 409 }), 'create', at, null), 'Account not created: that username is already taken. Choose another one.');
    assert.equal(accountRefusalMessage(err('phone_taken', { status: 409 }), 'create', at, null), 'Account not created: that phone number is already used by another account.');
    assert.match(accountRefusalMessage(err('pin_rejected', { status: 403 }), 'reset', at, null), /^Password not reset: the PIN is wrong\./);
    assert.match(accountRefusalMessage(err('pin_locked', { status: 429, retryAfterMs: 600_000 }), 'reset', at, 'Africa/Addis_Ababa'), /^Password not reset: too many wrong PINs\./);
    assert.equal(accountRefusalMessage(err('pin_required', { status: 403 }), 'reset', at, null), 'Password not reset: enter your PIN.');
    assert.equal(accountRefusalMessage(err('main_admin_required', { status: 403 }), 'create', at, null), 'Account not created: only a main admin may manage operator accounts.');
    assert.equal(accountRefusalMessage(err('account_not_found', { status: 404 }), 'reset', at, null), 'Password not reset: the account no longer exists. Reload the accounts.');
  });

  test('refusals of a password change: wrong current password, the rule the backend names, the lock', () => {
    assert.match(passwordRefusalMessage(err('current_password_incorrect', { status: 403 })), /^The current password is wrong\. Nothing was changed\./);
    assert.equal(passwordRefusalMessage(err('password_rejected', { message: 'Password must not contain your username' })), 'Nothing was changed: Password must not contain your username.');
    assert.match(passwordRefusalMessage(err('login_locked', { status: 429 })), /locked/);
    assert.match(passwordRefusalMessage(err('not_physical_account', { status: 403 })), /admin system/);
  });

  test('the fixed texts say what the backend asks and that the temporary password is shown once', () => {
    assert.match(PASSWORD_HINT, /At least 10 characters/);
    assert.match(ONCE_TEXT, /^Shown once\./);
  });
});
