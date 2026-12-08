// Stage 4J: the venue's business day, Africa/Addis_Ababa (UTC+3, no daylight saving time).
import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { BUSINESS_TIME_ZONE, businessDayOf } from '../src/domain/businessDay.ts';

const at = (iso: string) => Date.parse(iso);

describe('businessDayOf', () => {
  test('local midnight is 21:00 UTC the day before: 20:59:59.999Z is still the earlier day, 21:00:00Z the next', () => {
    assert.deepEqual(businessDayOf(at('2026-11-18T20:59:59.999Z')), {
      date: '2026-11-18', timeZone: BUSINESS_TIME_ZONE, from: '2026-11-17T21:00:00.000Z', to: '2026-11-18T21:00:00.000Z',
    });
    assert.deepEqual(businessDayOf(at('2026-11-18T21:00:00.000Z')), {
      date: '2026-11-19', timeZone: 'Africa/Addis_Ababa', from: '2026-11-18T21:00:00.000Z', to: '2026-11-19T21:00:00.000Z',
    });
    assert.equal(businessDayOf(at('2026-11-18T00:00:00.000Z')).date, '2026-11-18', 'UTC midnight is 03:00 local, the same day');
  });

  test('the window is exactly 24 hours, contains the instant, and every instant of it maps to the same day', () => {
    for (const iso of ['2026-01-01T00:00:00Z', '2026-06-15T12:34:56.789Z', '2026-11-18T20:00:00Z', '2027-03-01T05:00:00Z']) {
      const d = businessDayOf(at(iso));
      assert.equal(Date.parse(d.to) - Date.parse(d.from), 24 * 3600 * 1000, iso);
      assert.ok(Date.parse(d.from) <= at(iso) && at(iso) < Date.parse(d.to), iso);
      assert.equal(businessDayOf(Date.parse(d.from)).date, d.date);
      assert.equal(businessDayOf(Date.parse(d.to) - 1).date, d.date);
    }
  });

  test('month, year and leap-day boundaries', () => {
    assert.equal(businessDayOf(at('2026-12-31T21:00:00Z')).date, '2027-01-01');
    assert.equal(businessDayOf(at('2026-12-31T20:59:59Z')).date, '2026-12-31');
    assert.equal(businessDayOf(at('2028-02-28T21:30:00Z')).date, '2028-02-29');
    assert.equal(businessDayOf(at('2026-02-28T21:30:00Z')).date, '2026-03-01');
    assert.equal(businessDayOf(at('2026-10-31T21:00:00Z')).date, '2026-11-01');
  });

  test('an invalid instant is refused', () => {
    for (const v of [Number.NaN, Number.POSITIVE_INFINITY, 8.64e15 + 1, '2026-11-18' as unknown as number, undefined as unknown as number]) {
      assert.throws(() => businessDayOf(v), RangeError, String(v));
    }
  });
});
