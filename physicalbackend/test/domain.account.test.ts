// B3a unit tests for the account field rules (src/domain/account.ts). No database. The PostgreSQL side is test/pg.accountSchema.test.ts.
import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import {
  ACCOUNT_ID_RE, isAccountId, isSessionEndReason, maskPhone, nameParts, newAccountId, newSessionId, parseFullName, parseLocation, parsePhone,
  parseUsername, phoneNationalDigits, RESERVED_USERNAMES, SESSION_END_ACTION, SESSION_END_REASONS, SESSION_ID_RE, SESSION_LIFETIME_MS,
} from '../src/domain/account.ts';

describe('B3a account ids and sessions', () => {
  test('account ids are pa_ + 26 lowercase base32 characters, random; session ids ps_ + 26', () => {
    const ids = new Set<string>();
    for (let i = 0; i < 200; i += 1) {
      const id = newAccountId();
      assert.match(id, ACCOUNT_ID_RE);
      assert.ok(isAccountId(id));
      ids.add(id);
      assert.match(newSessionId(), SESSION_ID_RE);
    }
    assert.equal(ids.size, 200, 'no repeats');
    for (const v of ['pa_', 'pa_ABCDEFGHIJKLMNOPQRSTUVWXYZ', 'op-1001', 'pa_abcdefghijklmnopqrstuvwxy1', `pa_${'a'.repeat(27)}`, null, 7]) {
      assert.equal(isAccountId(v), false, String(v));
    }
  });

  test('12 hours, and each end reason names the audit record that must accompany it', () => {
    assert.equal(SESSION_LIFETIME_MS, 12 * 3600 * 1000);
    assert.deepEqual([...SESSION_END_REASONS], ['logout', 'replaced', 'password_changed', 'reset', 'disabled', 'expired', 'suspended']); // suspended: 0013
    assert.deepEqual({ ...SESSION_END_ACTION }, {
      logout: 'account.logout', replaced: 'account.login', expired: 'account.login', password_changed: 'account.password.changed',
      reset: 'account.password.reset', disabled: 'operator.removed', suspended: 'subscription.suspended',
    });
    for (const r of SESSION_END_REASONS) assert.ok(isSessionEndReason(r));
    for (const r of ['', 'Logout', 'timeout', null]) assert.equal(isSessionEndReason(r), false);
  });
});

describe('B3a username', () => {
  test('3 to 32 characters, a letter first, a-z 0-9 . _ -; stored lowercase', () => {
    for (const [v, want] of [['abe', 'abe'], ['Abebe.K', 'abebe.k'], ['  op_01  ', 'op_01'], ['a-b', 'a-b'], [`a${'b'.repeat(31)}`, `a${'b'.repeat(31)}`]] as const) {
      assert.deepEqual(parseUsername(v), { ok: true, value: want }, v);
    }
    for (const [v, reason] of [
      ['', 'missing'], ['   ', 'missing'], [null, 'missing'], [5, 'missing'], ['ab', 'too_short'], [`a${'b'.repeat(32)}`, 'too_long'],
      ['1abc', 'format'], ['_abc', 'format'], ['ab c', 'format'], ['abé', 'format'], ['ab@c', 'format'],
    ] as const) {
      assert.deepEqual(parseUsername(v), { ok: false, reason }, String(v));
    }
  });

  test('reserved names are refused in any case', () => {
    assert.deepEqual([...RESERVED_USERNAMES], ['admin', 'main_admin', 'mainadmin', 'root', 'system', 'operator', 'support']);
    for (const v of ['admin', 'ADMIN', 'Main_Admin', 'root', 'System', 'operator', 'support']) assert.deepEqual(parseUsername(v), { ok: false, reason: 'reserved' }, v);
    assert.equal(parseUsername('admin2').ok, true, 'only the exact names');
  });
});

describe('B3a phone', () => {
  test('every accepted form becomes +251 and 9 digits starting with 9 or 7', () => {
    for (const v of ['0911223344', '0711223344', '911223344', '711223344', '251911223344', '+251911223344', '251711223344', '+251711223344',
      '+251 91 122 3344', '091-122-3344', ' 0911 22 33 44 ']) {
      const r = parsePhone(v);
      assert.equal(r.ok, true, v);
      if (r.ok) assert.match(r.value, /^\+251[79][0-9]{8}$/, v);
    }
    assert.deepEqual(parsePhone('0911223344'), { ok: true, value: '+251911223344' });
    assert.deepEqual(parsePhone('711223344'), { ok: true, value: '+251711223344' });
  });

  test('anything else is refused: landlines, other countries, wrong lengths, letters', () => {
    for (const v of ['0111223344', '0811223344', '091122334', '09112233445', '+254911223344', '+2510911223344', '2519112233', '09a1223344', '+1 911 223 3445']) {
      assert.deepEqual(parsePhone(v), { ok: false, reason: 'format' }, v);
    }
    for (const v of ['', null, 911223344]) assert.deepEqual(parsePhone(v), { ok: false, reason: 'missing' }, String(v));
  });

  test('national digits and the masked form', () => {
    assert.equal(phoneNationalDigits('+251911223344'), '911223344');
    assert.equal(maskPhone('+251911223344'), '***3344');
  });
});

describe('B3a full name and location', () => {
  test('a full name: 2 to 80 characters of letters (any script), spaces, apostrophes, dots and hyphens', () => {
    for (const v of ['Abebe Kebede', 'አበበ ከበደ', "O'Neil", 'Dr. Almaz T.', 'Mary-Jane', 'Li']) assert.deepEqual(parseFullName(v), { ok: true, value: v }, v);
    assert.deepEqual(parseFullName('  Abebe Kebede  '), { ok: true, value: 'Abebe Kebede' }, 'trimmed');
    for (const [v, reason] of [
      ['A', 'too_short'], ['x'.repeat(81), 'too_long'], ['Abebe 2', 'format'], ['Abebe\tKebede', 'format'], ['Abebe  Kebede', 'format'],
      ['.Abebe', 'format'], ['Abebe@K', 'format'], ['', 'missing'], [null, 'missing'],
    ] as const) {
      assert.deepEqual(parseFullName(v), { ok: false, reason }, String(v));
    }
  });

  test('a location: 2 to 80 characters, no control characters', () => {
    for (const v of ['Bole, Addis Ababa', 'Hall 2 / Adama', 'ቦሌ']) assert.equal(parseLocation(v).ok, true, v);
    for (const [v, reason] of [['B', 'too_short'], ['x'.repeat(81), 'too_long'], ['Bole\nAddis', 'format'], ['Bole\u0000', 'format'], ['', 'missing']] as const) {
      assert.deepEqual(parseLocation(v), { ok: false, reason }, JSON.stringify(v));
    }
  });

  test('name parts a password must avoid: words of 4 letters or more, lowercase', () => {
    assert.deepEqual(nameParts('Abebe Kebede'), ['abebe', 'kebede']);
    assert.deepEqual(nameParts("Li Wei O'Neil-Smith"), ['neil', 'smith']);
    assert.deepEqual(nameParts('Dr. Almaz T.'), ['almaz']);
  });
});
