// Redesign UI-3: the one timestamp format (timeFormat.js). Every date and time on the dashboard reads "03 Dec 2026, 10:59" in
// Africa/Addis_Ababa (UTC+3 all year, no daylight saving), whatever the browser's own zone; a missing or invalid time reads "—".
import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { ADDIS_ABABA, formatTimestamp } from '../timeFormat.js';

describe('formatTimestamp', () => {
  test('an ISO time from the backend: day, short month, year, then the Addis Ababa clock time', () => {
    assert.equal(ADDIS_ABABA, 'Africa/Addis_Ababa');
    assert.equal(formatTimestamp('2026-12-03T07:59:00.000Z'), '03 Dec 2026, 10:59');
    assert.equal(formatTimestamp('2026-12-03T07:59:59.999Z'), '03 Dec 2026, 10:59', 'minutes, never rounded up');
    assert.equal(formatTimestamp('2026-12-03T07:59Z'), '03 Dec 2026, 10:59');
    assert.equal(formatTimestamp('2026-12-03T10:59:00+03:00'), '03 Dec 2026, 10:59', 'an offset is honoured');
    assert.equal(formatTimestamp('2026-12-03T05:29:00-02:30'), '03 Dec 2026, 10:59');
    assert.equal(formatTimestamp('2026-01-05T00:00:00.123456Z'), '05 Jan 2026, 03:00', 'fractions beyond milliseconds');
  });

  test('milliseconds since 1970 (the notification history) give the same form', () => {
    assert.equal(formatTimestamp(Date.UTC(2026, 11, 3, 7, 59, 30)), '03 Dec 2026, 10:59');
    assert.equal(formatTimestamp(0), '01 Jan 1970, 03:00');
  });

  test('the day changes at midnight in Addis Ababa, not in UTC; the year too', () => {
    assert.equal(formatTimestamp('2026-12-03T20:59:00Z'), '03 Dec 2026, 23:59');
    assert.equal(formatTimestamp('2026-12-03T21:00:00Z'), '04 Dec 2026, 00:00');
    assert.equal(formatTimestamp('2026-12-31T21:30:00Z'), '01 Jan 2027, 00:30');
    assert.equal(formatTimestamp('2028-02-28T21:00:00Z'), '29 Feb 2028, 00:00', 'a leap day');
  });

  test('every month has its three-letter name; day and hour have two digits', () => {
    const names = Array.from({ length: 12 }, (_, m) => formatTimestamp(Date.UTC(2026, m, 1, 0, 0)).slice(3, 6));
    assert.deepEqual(names, ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec']);
    assert.match(formatTimestamp('2026-06-01T00:05:00Z'), /^01 Jun 2026, 03:05$/);
  });

  test('the same result in any browser zone: the offset is fixed, no locale or zone data is used', () => {
    const before = process.env.TZ;
    try {
      for (const tz of ['UTC', 'America/New_York', 'Asia/Tokyo']) {
        process.env.TZ = tz;
        assert.equal(formatTimestamp('2026-12-03T07:59:00Z'), '03 Dec 2026, 10:59', tz);
      }
    } finally {
      if (before === undefined) delete process.env.TZ;
      else process.env.TZ = before;
    }
  });

  test('missing or invalid: a dash', () => {
    for (const v of [null, undefined, '', 'x', 'not a time', '2026-12-03', '2026-12-03 07:59', '2026-12-03T07:59:00', '2026-13-03T07:59:00Z',
      '2026-12-32T07:59:00Z', ' 2026-12-03T07:59:00Z', NaN, Infinity, -Infinity, 8.64e15 + 1, {}, [], true, 1n]) {
      assert.equal(formatTimestamp(v), '—', String(v));
    }
  });
});
