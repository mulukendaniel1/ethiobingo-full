// Stage S3e-2: settingsRules.js, compared with the backend's own rules (physicalbackend/src/domain/settings.ts, imported
// read-only): the keys, ranges and defaults; every basis-point value of the backend's commission range as a percentage and back
// (string arithmetic, no floating point); the local refusals; the wording; who changed a setting is never kept.
import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { COMMISSION_KEY, INTERVAL_KEY, bpToPercent, changedAt, checkCommissionInput, commissionText, intervalText, percentToBp, statusText, toRow, valueText } from '../settingsRules.js';

const BACKEND = new URL('../../../physicalbackend/src/', import.meta.url);
const { SETTING_KEYS, SETTING_RULES, checkSettingValue } = await import(new URL('domain/settings.ts', BACKEND).href);

const RULE = SETTING_RULES.operator_commission_bp;
/** A commission row as GET /settings returns it (after toRow). */
const row = (o = {}) => ({ key: COMMISSION_KEY, value: null, approved: false, version: 0, min: RULE.min, max: RULE.max, defaultValue: null, updatedAt: null, ...o });

describe('the backend\'s settings', () => {
  test('the two keys, their ranges and defaults are the backend\'s', () => {
    assert.deepEqual([...SETTING_KEYS], [COMMISSION_KEY, INTERVAL_KEY]);
    assert.deepEqual(SETTING_RULES.operator_commission_bp, { min: 0, max: 5000, fallback: null });
    assert.deepEqual(SETTING_RULES.auto_draw_interval_ms, { min: 1000, max: 60000, fallback: 2000 });
  });
});

describe('percentages and basis points', () => {
  test('every value of the backend range, 0 to 5000 basis points: shown as a percentage, typed back, the same value the backend accepts', () => {
    for (let bp = RULE.min; bp <= RULE.max; bp += 1) {
      const shown = bpToPercent(bp);
      assert.deepEqual(percentToBp(shown), { ok: true, bp }, `${bp} shown as ${shown}`);
      const twoDecimals = `${Math.trunc(bp / 100)}.${String(bp % 100).padStart(2, '0')}`; // as a person might type it
      assert.deepEqual(percentToBp(twoDecimals), { ok: true, bp }, twoDecimals);
      assert.deepEqual(checkCommissionInput(twoDecimals, row()), { ok: true, bp }, `${twoDecimals} is accepted locally`);
      assert.deepEqual(checkSettingValue(COMMISSION_KEY, bp), { ok: true, value: bp }, `${bp} is accepted by the backend`);
    }
  });

  test('values where floating point would go wrong are exact', () => {
    for (const [text, bp] of [['0.29', 29], ['0.57', 57], ['1.15', 115], ['4.35', 435], ['8.2', 820], ['12.5', 1250], ['12.05', 1205], ['33.33', 3333], ['0.01', 1], ['9.99', 999]]) {
      assert.deepEqual(percentToBp(text), { ok: true, bp }, text);
    }
  });

  test('the edges and the forms accepted', () => {
    const ok = (text, bp) => assert.deepEqual(percentToBp(text), { ok: true, bp }, JSON.stringify(text));
    ok('0', 0);
    ok('0.0', 0);
    ok('50', 5000);
    ok('50.00', 5000);
    ok(' 12.5 ', 1250);
    ok('007', 700);
    ok('12.50', 1250);
  });

  test('what is refused, and why', () => {
    const no = (text, reason) => assert.deepEqual(percentToBp(text), { ok: false, reason }, JSON.stringify(text));
    no('', 'empty');
    no('   ', 'empty');
    no(undefined, 'empty');
    no(12.5, 'empty'); // only text from the field
    no('12,5', 'comma');
    no('12,', 'comma');
    no('12.345', 'decimals');
    no('0.001', 'decimals');
    for (const t of ['-1', '+1', '1e1', '1E2', '.5', '5.', '12.5%', 'abc', '1000', '12 5', '0x10', 'Infinity', 'NaN', '\u0661\u0662']) no(t, 'format'); // the last: Arabic-Indic digits
  });

  test('the form: within the backend\'s range, not the value it already has', () => {
    assert.deepEqual(checkCommissionInput('50.01', row()), { ok: false, message: 'The commission must be from 0% to 50%.' });
    assert.deepEqual(checkCommissionInput('100', row()), { ok: false, message: 'The commission must be from 0% to 50%.' });
    assert.deepEqual(checkCommissionInput('12,5', row()), { ok: false, message: 'Use a point for decimals, such as 12.5.' });
    assert.deepEqual(checkCommissionInput('12.345', row()), { ok: false, message: 'At most two decimals: 1 basis point is 0.01%.' });
    assert.deepEqual(checkCommissionInput('', row()), { ok: false, message: 'Enter the commission as a percentage, such as 12.5.' });
    assert.deepEqual(checkCommissionInput('-1', row()), { ok: false, message: 'Enter the commission as a percentage, such as 12.5.' });
    assert.deepEqual(checkCommissionInput('12.5', row({ approved: true, value: 1250, version: 3 })), { ok: false, message: 'The commission is already 12.5%.' });
    assert.deepEqual(checkCommissionInput('12.50', row({ approved: true, value: 1250, version: 3 })), { ok: false, message: 'The commission is already 12.5%.' });
    assert.deepEqual(checkCommissionInput('12.51', row({ approved: true, value: 1250, version: 3 })), { ok: true, bp: 1251 });
    assert.deepEqual(checkCommissionInput('0', row()), { ok: true, bp: 0 }, 'not approved yet: 0% is a first value');
    assert.deepEqual(checkCommissionInput('10', row({ min: 100, max: 2000 })), { ok: true, bp: 1000 }, 'the range is the one the backend sends');
    assert.deepEqual(checkCommissionInput('0.5', row({ min: 100, max: 2000 })), { ok: false, message: 'The commission must be from 1% to 20%.' });
  });
});

describe('the wording', () => {
  test('the commission, the interval and any other setting', () => {
    assert.equal(bpToPercent(1250), '12.5');
    assert.equal(bpToPercent(1205), '12.05');
    assert.equal(bpToPercent(1200), '12');
    assert.equal(bpToPercent(5), '0.05');
    assert.equal(bpToPercent(0), '0');
    assert.equal(commissionText(1250), '12.5% (1250 basis points)');
    assert.equal(commissionText(null), 'not approved yet');
    assert.equal(intervalText(4000), '4 seconds');
    assert.equal(intervalText(1000), '1 second');
    assert.equal(intervalText(1500), '1.5 seconds');
    assert.equal(intervalText(1001), '1.001 seconds');
    assert.equal(intervalText(60000), '60 seconds');
    assert.equal(intervalText(null), 'not set');
    assert.equal(valueText(row({ value: 1000 })), '10% (1000 basis points)');
    assert.equal(valueText({ ...row(), key: INTERVAL_KEY, value: 4000 }), '4 seconds');
    assert.equal(valueText({ ...row(), key: 'some_later_key', value: 7 }), '7');
    assert.equal(valueText({ ...row(), key: 'some_later_key', value: null }), 'not set');
  });

  test('approved, default or neither', () => {
    assert.equal(statusText(row({ approved: true, version: 3, value: 1000 })), 'approved, version 3');
    assert.equal(statusText(row()), 'not approved, no default');
    assert.equal(statusText({ ...row(), key: INTERVAL_KEY, value: 4000, defaultValue: 4000 }), 'default, not approved');
  });

  test('when it was last changed: the business time zone, else UTC; anything else is no time', () => {
    assert.equal(changedAt('2026-11-20T10:00:00.000Z', 'Africa/Addis_Ababa'), '2026-11-20 13:00');
    assert.equal(changedAt('2026-11-20T22:30:00Z', 'Africa/Addis_Ababa'), '2026-11-21 01:30');
    assert.equal(changedAt('2026-11-20T10:00:00.000Z', 'Not/AZone'), '2026-11-20 10:00 UTC');
    assert.equal(changedAt('2026-11-20T10:00:00.000Z', undefined), '2026-11-20 10:00 UTC');
    assert.equal(changedAt('yesterday', 'Africa/Addis_Ababa'), null);
    assert.equal(changedAt(null, 'Africa/Addis_Ababa'), null);
  });

  test('who changed a setting (an internal account id) is never kept', () => {
    const r = toRow({ key: COMMISSION_KEY, value: 1000, approved: true, version: 2, min: 0, max: 5000, defaultValue: null, updatedBy: 'u_secret_admin', updatedAt: '2026-11-20T10:00:00.000Z' });
    assert.deepEqual(r, { key: COMMISSION_KEY, value: 1000, approved: true, version: 2, min: 0, max: 5000, defaultValue: null, updatedAt: '2026-11-20T10:00:00.000Z' });
    assert.equal(JSON.stringify(r).includes('u_secret_admin'), false);
  });
});
