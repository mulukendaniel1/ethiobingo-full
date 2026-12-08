// The business day of the venue (Stage 4J, OPERATOR_DASHBOARD.md decision 5): Africa/Addis_Ababa, which is UTC+3 all year with no
// daylight saving time. "Today" is the half-open window [from, to) of the local calendar day that contains the given instant.
// Pure functions, no clock: callers pass the instant, so tests can move "today" freely.
export const BUSINESS_TIME_ZONE = 'Africa/Addis_Ababa';
export const BUSINESS_UTC_OFFSET_MS = 3 * 60 * 60 * 1000;
const DAY_MS = 24 * 60 * 60 * 1000;

export interface BusinessDay {
  readonly date: string; // local calendar date YYYY-MM-DD
  readonly timeZone: typeof BUSINESS_TIME_ZONE;
  readonly from: string; // ISO-8601 UTC, inclusive: local midnight
  readonly to: string; // ISO-8601 UTC, exclusive: the next local midnight
}

export function businessDayOf(instantMs: number): BusinessDay {
  if (typeof instantMs !== 'number' || !Number.isFinite(instantMs) || Math.abs(instantMs) > 8.64e15) {
    throw new RangeError('the instant must be a finite time value in milliseconds');
  }
  const local = instantMs + BUSINESS_UTC_OFFSET_MS;
  const localMidnight = Math.floor(local / DAY_MS) * DAY_MS; // as a UTC instant, this is local midnight shifted by the offset
  const from = localMidnight - BUSINESS_UTC_OFFSET_MS;
  return {
    date: new Date(localMidnight).toISOString().slice(0, 10),
    timeZone: BUSINESS_TIME_ZONE,
    from: new Date(from).toISOString(),
    to: new Date(from + DAY_MS).toISOString(),
  };
}
