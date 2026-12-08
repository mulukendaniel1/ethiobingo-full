// Operator dashboard B1 unit tests: PIN format (src/domain/pin.ts), settings rules (src/domain/settings.ts), scrypt PIN hashing
// (src/lib/pinHash.ts). No database. The PostgreSQL side is test/pg.access.test.ts.
import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { checkPinFormat, PIN_FORMAT_MESSAGES } from '../src/domain/pin.ts';
import { AUTO_DRAW_INTERVAL_DEFAULT_MS, checkSettingValue, parseSettingKey, SETTING_KEYS, SETTING_RULES } from '../src/domain/settings.ts';
import { hashPin, PIN_SCRYPT, verifyPin } from '../src/lib/pinHash.ts';

const CHEAP = { N: 1024, r: 8, p: 1 };
// The CHECK in migration 0006, copied: a hash the service writes must pass it.
const DB_HASH_RE = /^scrypt\$[0-9]{1,8}\$[0-9]{1,3}\$[0-9]{1,3}\$[A-Za-z0-9_-]{22,88}\$[A-Za-z0-9_-]{43,88}$/;

describe('PIN format', () => {
  test('six digits are accepted', () => {
    for (const pin of ['482916', '000123', '908172']) assert.deepEqual(checkPinFormat(pin), { ok: true, pin });
  });

  test('everything else is refused with a reason, and no message repeats the value', () => {
    const cases: Array<[unknown, string]> = [
      [482916, 'not_a_string'], [null, 'not_a_string'], ['48291', 'wrong_length'], ['4829160', 'wrong_length'], ['', 'wrong_length'],
      ['48a916', 'not_digits'], ['４８２９１６', 'not_digits'], ['48 916', 'not_digits'], ['111111', 'too_simple'], ['000000', 'too_simple'],
      ['123456', 'too_simple'], ['654321', 'too_simple'],
    ];
    for (const [value, reason] of cases) assert.deepEqual(checkPinFormat(value), { ok: false, reason }, String(value));
    for (const m of Object.values(PIN_FORMAT_MESSAGES)) assert.ok(!/[0-9]{4}/.test(m.replace('6', '')), m);
  });
});

describe('settings rules', () => {
  test('two keys; commission 0 to 5000 with no default; auto draw 1000 to 60000 with default 2000', () => {
    assert.deepEqual([...SETTING_KEYS], ['operator_commission_bp', 'auto_draw_interval_ms']);
    assert.deepEqual(SETTING_RULES.operator_commission_bp, { min: 0, max: 5000, fallback: null });
    assert.deepEqual(SETTING_RULES.auto_draw_interval_ms, { min: 1000, max: 60000, fallback: 2000 });
    assert.equal(AUTO_DRAW_INTERVAL_DEFAULT_MS, 2000);
  });

  test('values: whole numbers inside the range only', () => {
    assert.deepEqual(checkSettingValue('operator_commission_bp', 0), { ok: true, value: 0 });
    assert.deepEqual(checkSettingValue('operator_commission_bp', 5000), { ok: true, value: 5000 });
    assert.deepEqual(checkSettingValue('operator_commission_bp', 5001), { ok: false, reason: 'out_of_range' });
    assert.deepEqual(checkSettingValue('operator_commission_bp', -1), { ok: false, reason: 'out_of_range' });
    assert.deepEqual(checkSettingValue('auto_draw_interval_ms', 999), { ok: false, reason: 'out_of_range' });
    assert.deepEqual(checkSettingValue('auto_draw_interval_ms', 60000), { ok: true, value: 60000 });
    for (const bad of [1.5, '2000', null, Number.NaN, Infinity]) assert.deepEqual(checkSettingValue('auto_draw_interval_ms', bad), { ok: false, reason: 'not_an_integer' });
    assert.equal(parseSettingKey('price'), null);
    assert.equal(parseSettingKey('auto_draw_interval_ms'), 'auto_draw_interval_ms');
  });
});

describe('PIN hashing', () => {
  test('hash and verify; a wrong PIN fails; each hash has its own salt; the format passes the 0006 CHECK', async () => {
    const a = await hashPin('482916', CHEAP);
    const b = await hashPin('482916', CHEAP);
    assert.notEqual(a, b);
    assert.match(a, DB_HASH_RE);
    assert.ok(!a.includes('482916'));
    assert.equal(await verifyPin('482916', a), true);
    assert.equal(await verifyPin('482917', a), false);
    assert.equal(await verifyPin('482916', b), true);
  });

  test('the default parameters are N=32768, r=8, p=1 and pass the CHECK', async () => {
    assert.deepEqual(PIN_SCRYPT, { N: 32768, r: 8, p: 1 });
    const h = await hashPin('482916');
    assert.match(h, DB_HASH_RE);
    assert.ok(h.startsWith('scrypt$32768$8$1$'));
    assert.equal(await verifyPin('482916', h), true);
  });

  test('a malformed, truncated or tampered stored value never verifies and never throws', async () => {
    const h = await hashPin('482916', CHEAP);
    const parts = h.split('$');
    const variants = [
      '', 'plain', h.slice(0, -4), h.replace('scrypt$', 'bcrypt$'),
      [...parts.slice(0, 1), '1048576', ...parts.slice(2)].join('$'), // N too large: bounded, not attempted
      [...parts.slice(0, 1), '1000', ...parts.slice(2)].join('$'), // N not a power of two
      [...parts.slice(0, 2), '64', ...parts.slice(3)].join('$'), // r too large
      [...parts.slice(0, 5), 'A'.repeat(43)].join('$'), // another hash
    ];
    for (const v of variants) assert.equal(await verifyPin('482916', v), false, v.slice(0, 20));
  });
});

// The attempt limiter has its own tests: test/pinAttempts.test.ts (both limiters) and test/redis.pinAttempts.test.ts (a real Redis).
