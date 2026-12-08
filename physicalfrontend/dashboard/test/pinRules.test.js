// Stage S3e-1: the Account tab's PIN rules (pinRules.js), compared with the backend's own: checkPinFormat and PIN_LENGTH
// (domain/pin.ts) on fixed cases and generated ones, and the attempt limits (lib/pinAttempts.ts). The form checks: repeat,
// the dashboard's own "differs from the current PIN" rule, and that no message ever holds a PIN. The lock wording.
import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { LIMIT_TEXT, PIN_LENGTH, PIN_LOCK_MINUTES, PIN_MAX_ATTEMPTS, PIN_PROBLEM, PIN_WINDOW_MINUTES, checkChangeInput, checkPinFormat, checkSetInput, lockText } from '../pinRules.js';

const BACKEND = new URL('../../../physicalbackend/src/', import.meta.url);
const backendPin = await import(new URL('domain/pin.ts', BACKEND).href);
const attempts = await import(new URL('lib/pinAttempts.ts', BACKEND).href);

const FIXED = [
  '123457', '000000', '111111', '999999', '123456', '654321', '012345', '987654', '112233', '000001', '100000', '654320', '234567',
  '', '1', '12345', '1234567', '12345678', '12345a', 'abcdef', ' 12345', '12345 ', '12 345', '\u0661\u0662\u0663\u0664\u0665\u0666',
  '\uff11\uff12\uff13\uff14\uff15\uff16', '12345\n', '-12345', '+12345', '1e5000', '0x1234',
  123457, 0, null, undefined, true, {}, [], ['123457'],
];

/** A random string: mostly digits, sometimes other characters, length 0 to 8. */
function generated(rand) {
  const pool = ['0', '1', '2', '3', '4', '5', '6', '7', '8', '9', '0', '1', '6', '9', 'a', ' ', '\u0663', '-', '.'];
  const len = rand() < 0.5 ? 6 : Math.floor(rand() * 9); // half of them the right length
  let s = '';
  for (let i = 0; i < len; i += 1) s += pool[Math.floor(rand() * pool.length)];
  if (rand() < 0.1) s = s[0]?.repeat(6) ?? s; // some six identical
  return s;
}
let seed = 20261120;
const rand = () => ((seed = (seed * 1103515245 + 12345) % 2147483648) / 2147483648);

describe('the PIN format is the backend\'s', () => {
  test('the same length and the same answer on fixed cases', () => {
    assert.equal(PIN_LENGTH, backendPin.PIN_LENGTH);
    for (const v of FIXED) assert.deepEqual(checkPinFormat(v), backendPin.checkPinFormat(v), JSON.stringify(v));
  });

  test('the same answer on 2000 generated strings', () => {
    let ok = 0;
    for (let i = 0; i < 2000; i += 1) {
      const v = generated(rand);
      const mine = checkPinFormat(v);
      assert.deepEqual(mine, backendPin.checkPinFormat(v), JSON.stringify(v));
      if (mine.ok) ok += 1;
    }
    assert.ok(ok > 50, `enough valid PINs among the generated ones (${ok})`);
  });

  test('every failure the backend names has words, and the limits are the backend\'s', () => {
    assert.deepEqual(Object.keys(PIN_PROBLEM).sort(), ['not_a_string', 'not_digits', 'too_simple', 'wrong_length']);
    assert.equal(PIN_MAX_ATTEMPTS, attempts.PIN_MAX_ATTEMPTS);
    assert.equal(PIN_LOCK_MINUTES * 60000, attempts.PIN_LOCK_MS);
    assert.equal(PIN_WINDOW_MINUTES * 60000, attempts.PIN_WINDOW_MS);
    assert.equal(LIMIT_TEXT, 'After 5 wrong PINs within 15 minutes, PIN use is locked for 15 minutes. The number of attempts left is not shown.');
  });
});

describe('the form checks', () => {
  test('set: format, then the repeat; the PIN is returned only when both pass', () => {
    assert.deepEqual(checkSetInput('482915', '482915'), { ok: true, newPin: '482915' });
    assert.deepEqual(checkSetInput('48291', '48291'), { ok: false, message: 'The new PIN must be exactly 6 digits.' });
    assert.deepEqual(checkSetInput('', ''), { ok: false, message: 'The new PIN must be exactly 6 digits.' });
    assert.deepEqual(checkSetInput('48291a', '48291a'), { ok: false, message: 'The new PIN must be exactly 6 digits.' });
    assert.deepEqual(checkSetInput('777777', '777777'), { ok: false, message: 'The new PIN is too simple: avoid six identical digits, 123456 and 654321.' });
    assert.deepEqual(checkSetInput('123456', '123456').ok, false);
    assert.deepEqual(checkSetInput('654321', '654321').ok, false);
    assert.deepEqual(checkSetInput('482915', '482916'), { ok: false, message: 'The two new PINs do not match.' });
    assert.deepEqual(checkSetInput('482915', ''), { ok: false, message: 'The two new PINs do not match.' });
  });

  test('change: the current PIN\'s format first (a mistyped one never spends an attempt), then the new one, the repeat, and it must differ', () => {
    assert.deepEqual(checkChangeInput('482915', '730264', '730264'), { ok: true, currentPin: '482915', newPin: '730264' });
    assert.deepEqual(checkChangeInput('48291', '730264', '730264'), { ok: false, message: 'The current PIN must be exactly 6 digits.' });
    assert.deepEqual(checkChangeInput('', '730264', '730264'), { ok: false, message: 'The current PIN must be exactly 6 digits.' });
    assert.deepEqual(checkChangeInput('482915', '73026', '73026'), { ok: false, message: 'The new PIN must be exactly 6 digits.' });
    assert.deepEqual(checkChangeInput('482915', '000000', '000000'), { ok: false, message: 'The new PIN is too simple: avoid six identical digits, 123456 and 654321.' });
    assert.deepEqual(checkChangeInput('482915', '730264', '730265'), { ok: false, message: 'The two new PINs do not match.' });
    assert.deepEqual(checkChangeInput('482915', '482915', '482915'), { ok: false, message: 'The new PIN must differ from the current PIN.' });
  });

  test('a current PIN the backend could never have stored (too simple) is refused here, so it spends no attempt', () => {
    // every stored PIN passed the backend's checkPinFormat (PinService.set and change), so one that fails it cannot match
    assert.deepEqual(checkChangeInput('111111', '730264', '730264'), { ok: false, message: 'The current PIN cannot be right: a PIN this simple is never accepted.' });
    assert.deepEqual(checkChangeInput('123456', '730264', '730264').ok, false);
    assert.equal(backendPin.checkPinFormat('111111').ok, false);
  });

  test('no message ever holds a PIN', () => {
    const pins = ['482915', '730264', '48291', '777777', '48291a'];
    const messages = [
      checkSetInput('48291', '48291'), checkSetInput('777777', '777777'), checkSetInput('482915', '730264'), checkSetInput('48291a', '48291a'),
      checkChangeInput('48291', '730264', '730264'), checkChangeInput('482915', '777777', '777777'), checkChangeInput('482915', '730264', '482915'), checkChangeInput('482915', '482915', '482915'),
    ].map((r) => (r.ok ? '' : r.message));
    for (const m of messages) for (const p of pins) assert.equal(m.includes(p), false, `${m} holds ${p}`);
  });
});

describe('the lock wording', () => {
  const NOW = Date.UTC(2026, 10, 20, 9, 0, 0);
  test('minutes rounded up, the end in the business time zone', () => {
    assert.equal(lockText(14 * 60000 + 1000, NOW, 'Africa/Addis_Ababa'), 'PIN use is locked for about 15 minutes (until 12:14).');
    assert.equal(lockText(900000, NOW, 'Africa/Addis_Ababa'), 'PIN use is locked for about 15 minutes (until 12:15).');
    assert.equal(lockText(1000, NOW, 'Africa/Addis_Ababa'), 'PIN use is locked for about 1 minute (until 12:00).');
    assert.equal(lockText(60001, NOW, 'Africa/Addis_Ababa'), 'PIN use is locked for about 2 minutes (until 12:01).');
  });
  test('without a usable zone, in UTC; without a usable time, no number', () => {
    assert.equal(lockText(900000, NOW, undefined), 'PIN use is locked for about 15 minutes (until 09:15 UTC).');
    assert.equal(lockText(900000, NOW, 'Not/AZone'), 'PIN use is locked for about 15 minutes (until 09:15 UTC).');
    assert.equal(lockText(900000, NOW, ''), 'PIN use is locked for about 15 minutes (until 09:15 UTC).');
    for (const bad of [0, -5, NaN, Infinity, '900000', null, undefined]) assert.equal(lockText(bad, NOW, 'Africa/Addis_Ababa'), 'PIN use is locked for a while. Try again later.');
  });
});
