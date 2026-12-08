// B3a unit tests for the approved stricter password policy (src/domain/passwordPolicy.ts, src/domain/commonPasswords.ts): every rule
// with passing and failing examples and its boundaries, Unicode normalisation and code-point counting, the order of the checks, and the
// pinned common-password list (all 197 refused). No database.
import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { COMMON_PASSWORDS } from '../src/domain/commonPasswords.ts';
import {
  checkNewPassword, checkPasswordRules, compactUsername, normalizePassword, PASSWORD_MAX, PASSWORD_MIN,
  PASSWORD_RULE_TEXT, PASSWORD_RULES, USERNAME_COMPACT_MIN, type PasswordContext, type PasswordRule,
} from '../src/domain/passwordPolicy.ts';

const CTX: PasswordContext = { username: 'abebe.k', phoneE164: '+251911223344' };
const GOOD = 'Tsehay-Gate7River';

function refusedBy(rule: PasswordRule, value: unknown, ctx: PasswordContext = CTX) {
  const r = checkPasswordRules(value, ctx);
  assert.equal(r.ok, false, `${JSON.stringify(value)} should break ${rule}`);
  if (!r.ok) {
    assert.equal(r.rule, rule, JSON.stringify(value));
    assert.equal(r.message, PASSWORD_RULE_TEXT[rule]);
  }
}
const passes = (value: string, ctx: PasswordContext = CTX, why = value) => assert.deepEqual(checkPasswordRules(value, ctx), { ok: true, password: value.normalize('NFC') }, why);

describe('B3a password policy: the approved stricter rules', () => {
  test('constants: 10 to 128 code points, compact usernames of 3 or more; exactly the approved rules', () => {
    assert.deepEqual([PASSWORD_MIN, PASSWORD_MAX, USERNAME_COMPACT_MIN], [10, 128, 3]);
    assert.deepEqual([...PASSWORD_RULES], [
      'not_text', 'control', 'whitespace', 'too_short', 'too_long', 'common', 'username', 'phone',
      'lowercase', 'uppercase', 'digit', 'special', 'confirm', 'same_as_current',
    ]);
    for (const rule of PASSWORD_RULES) assert.ok(PASSWORD_RULE_TEXT[rule].length > 0, rule);
  });

  test('a good password passes and comes back unchanged', () => {
    passes(GOOD);
    passes('Kb7#mQ2!wz');
  });

  test('P1 length: 9 refused, 10 accepted, 128 accepted, 129 refused (code points)', () => {
    refusedBy('too_short', 'Ab1!cdefg');
    passes('Ab1!cdefgh', CTX, 'exactly 10');
    const at128 = `Ab1!${'x'.repeat(124)}`;
    assert.equal([...at128].length, 128);
    passes(at128, CTX, 'exactly 128');
    refusedBy('too_long', `${at128}y`);
    refusedBy('too_long', `Ab1!${'x'.repeat(500)}`);
  });

  test('P1 counts Unicode code points, not UTF-16 units or bytes', () => {
    const tenWithEmoji = `Ab1!${'😀'.repeat(6)}`; // 10 code points, 16 UTF-16 units, 28 bytes
    assert.deepEqual([[...tenWithEmoji].length, tenWithEmoji.length], [10, 16]);
    passes(tenWithEmoji, CTX, 'an emoji is one code point (and a symbol)');
    refusedBy('too_short', `Ab1!${'😀'.repeat(5)}`); // 9 code points, 14 UTF-16 units
    const ethiopic = `Ab1!${'ሰላም'.repeat(2)}`; // 10 code points
    passes(ethiopic, CTX, 'Ethiopic letters count one each');
    const at128 = `Ab1!${'😀'.repeat(124)}`; // 128 code points, 252 UTF-16 units
    passes(at128, CTX, '128 code points');
    refusedBy('too_long', `${at128}😀`);
  });

  test('P1 is counted after NFC normalisation; the NFC form is what comes back', () => {
    const decomposed = 'Café-River1'; // 12 code points as typed, 11 after NFC
    const r = checkPasswordRules(decomposed, CTX);
    assert.deepEqual(r, { ok: true, password: 'Café-River1' });
    assert.equal(normalizePassword(decomposed), 'Café-River1');
    assert.equal(normalizePassword(42), null);
    refusedBy('too_short', 'Ab1!cdef' + 'é'); // 10 code points typed, 9 after NFC
    passes('Ab1!cdefg' + 'é', CTX, '11 typed, 10 after NFC');
    // The composed and decomposed forms are the same password.
    const a = checkNewPassword({ password: 'Café-River1', confirm: decomposed }, CTX);
    assert.equal(a.ok, true);
  });

  test('P2 one lowercase ASCII letter, one uppercase ASCII letter, one digit, one special character', () => {
    refusedBy('lowercase', 'ABCDEFG1!X');
    refusedBy('uppercase', 'abcdefg1!x');
    refusedBy('digit', 'Abcdefgh!x');
    refusedBy('special', 'Abcdefgh1x');
    refusedBy('lowercase', 'éABCDEF1!X'); // é is a letter, but not a-z
    refusedBy('uppercase', 'Éabcdef1!x'); // É is a letter, but not A-Z
    refusedBy('lowercase', 'ሰላምዓለምሰ1!A'); // Ethiopic letters count towards neither case
    refusedBy('digit', 'Abcdefgh!١'); // an Arabic-Indic digit is not 0-9
    passes('ሰላምዓለምa1!A', CTX, 'other letters are allowed alongside the four categories');
    for (const special of ['!', '@', '#', '$', '%', '^', '&', '*', '(', ')', '-', '_', '=', '+', '[', ']', '{', '}', ';', ':', "'", '"', ',', '.', '<', '>', '/', '?', '\\', '|', '`', '~', '€', '¿', '·']) {
      passes(`Abcdefg1${special}x`, CTX, `special ${special}`);
    }
  });

  test('P3 no whitespace anywhere, of any kind', () => {
    for (const ws of [' ', '\t', '\n', '\r', '\u000b', '\u000c', ' ', ' ', ' ', ' ', ' ', ' ', '　', ' ', ' ', '\u0085', '﻿']) {
      refusedBy('whitespace', `Abcd${ws}efg1!x`);
    }
    refusedBy('whitespace', ' Abcdefg1!x');
    refusedBy('whitespace', 'Abcdefg1!x ');
    refusedBy('whitespace', 'Tsehay Gate7River!');
  });

  test('P3 no control or invisible format characters', () => {
    for (const c of ['\u0000', '\u0007', '\u001b', '\u007f', '​', '‌', '‍', '⁠', '­', '‮', '᠎']) {
      refusedBy('control', `Abcd${c}efg1!x`);
    }
  });

  test('P4 the username, ignoring case', () => {
    refusedBy('username', 'Xx1!abebe.kzz');
    refusedBy('username', 'Xx1!ABEBE.Kzz');
  });

  test('P4 the username without its punctuation, also when the password has its own punctuation', () => {
    assert.equal(compactUsername('abebe.k'), 'abebek');
    assert.equal(compactUsername('al-maz_t'), 'almazt');
    refusedBy('username', 'Xx1!abebekzz');
    refusedBy('username', 'Xx1!ABEBEKzz');
    refusedBy('username', 'Zz9!ABEBE_K7');
    refusedBy('username', 'Zz9!a.b.e.b.e.k7');
    const ctx = { ...CTX, username: 'al-maz_t' };
    refusedBy('username', 'Qq7!almaztq', ctx);
    refusedBy('username', 'Qq7!Al.Maz.T', ctx);
    passes('Qq7!almazq', ctx, 'a part of the username is allowed');
  });

  test('P4 a username of fewer than 3 characters once compacted is only searched for as written', () => {
    const ctx = { ...CTX, username: 'a-b' };
    passes('Xab1!yyyyz', ctx, 'ab is too short to search for');
    refusedBy('username', 'Xa-b1!yyyz', ctx);
  });

  test('P5 the phone\'s 9 national digits, also separated by other characters', () => {
    refusedBy('phone', 'Gate911223344!x');
    refusedBy('phone', 'Gate0911223344!x');
    refusedBy('phone', 'Gate+251911223344!');
    refusedBy('phone', 'Gate9-1122-3344!x');
    refusedBy('phone', 'G9a1t1e2!2X3344');
    passes('Gate91122!x', CTX, 'a part of the phone is allowed');
    passes('Gate9112233!X4', CTX, 'digits that never form the 9 national digits');
  });

  test('no full-name rule: a password containing a word of the full name is allowed (removed by the owner, 2026-12-06)', () => {
    passes('River-Kebede7!');
    passes('RIVER-kebede7!');
    passes('River-ተስፋዬ7!a');
  });

  test('P6 every one of the 197 common passwords is refused, ignoring case', () => {
    assert.equal(COMMON_PASSWORDS.length, 197);
    for (const p of COMMON_PASSWORDS) {
      const r = checkPasswordRules(p, CTX);
      assert.equal(r.ok, false, p);
      if ([...p].length >= PASSWORD_MIN) assert.equal(r.ok ? null : r.rule, 'common', p);
    }
    for (const p of COMMON_PASSWORDS.filter((x) => [...x].length >= PASSWORD_MIN)) {
      for (const variant of [p.toUpperCase(), p[0]!.toUpperCase() + p.slice(1)]) refusedBy('common', variant);
    }
    refusedBy('common', 'P@ssw0rd123');
  });

  test('no minimum of different characters: 4 different characters are allowed when every other rule passes (removed by the owner, 2026-12-06)', () => {
    passes('Aa1!Aa1!Aa', CTX, '4 different: A a 1 !');
    passes('Aa1!Aa1!Aa1!Aa1!', CTX, 'repeated, still 4 different');
  });

  test('P7 the confirmation must match exactly (after NFC)', () => {
    assert.equal(checkNewPassword({ password: GOOD, confirm: GOOD }, CTX).ok, true);
    for (const confirm of [`${GOOD} `, GOOD.toLowerCase(), '', undefined, null]) {
      const r = checkNewPassword({ password: GOOD, confirm }, CTX);
      assert.deepEqual(r.ok ? null : r.rule, 'confirm', String(confirm));
    }
  });

  test('P8 a self-change must differ from the current password (NFC-equal counts as the same)', () => {
    const r = checkNewPassword({ password: GOOD, confirm: GOOD, current: GOOD }, CTX);
    assert.deepEqual(r.ok ? null : r.rule, 'same_as_current');
    const s = checkNewPassword({ password: 'Café-River1', confirm: 'Café-River1', current: 'Café-River1' }, CTX);
    assert.deepEqual(s.ok ? null : s.rule, 'same_as_current');
    assert.equal(checkNewPassword({ password: GOOD, confirm: GOOD, current: 'Other-pass99' }, CTX).ok, true);
  });

  test('not a string, or empty: required', () => {
    for (const v of [undefined, null, '', 1234567890, ['x'], { p: 1 }]) refusedBy('not_text', v);
  });

  test('the order of the checks decides which rule is named', () => {
    refusedBy('whitespace', ' ab'); // whitespace before length
    refusedBy('too_short', 'abc'); // length before content
    refusedBy('common', 'password123'); // common before composition
    refusedBy('username', 'abebe.k12345'); // username before composition
    refusedBy('lowercase', 'ABCDEFGHIJ'); // lowercase, uppercase, digit, special in that order
  });

  test('a refusal never repeats the password', () => {
    for (const secret of ['Xx1!abebe.kzz', 'Gate911223344!x', 'Abcdefgh1x', 'Abcd efg1!x']) {
      const r = checkPasswordRules(secret, CTX);
      assert.equal(r.ok, false);
      assert.ok(!JSON.stringify(r).includes(secret));
    }
  });
});

describe('B3a common-password list', () => {
  test('197 entries, lowercase, unique, pinned by count and SHA-256', () => {
    assert.equal(new Set(COMMON_PASSWORDS).size, COMMON_PASSWORDS.length, 'no duplicates');
    for (const p of COMMON_PASSWORDS) assert.equal(p, p.toLowerCase().normalize('NFC'), p);
    const digest = createHash('sha256').update(COMMON_PASSWORDS.join('\n')).digest('hex');
    assert.deepEqual([COMMON_PASSWORDS.length, digest], PINNED);
  });
});

// [count, sha256 of the entries joined by \n]. Changing the list means changing this pin on purpose.
const PINNED: [number, string] = [197, '4bfc2ef8f356b13100facd3bf9ca12d704869fe4cf73820edad767a39bf97487'];
