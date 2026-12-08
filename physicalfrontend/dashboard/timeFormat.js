// @ts-check
// The one timestamp format of the dashboard (redesign UI-3): "03 Dec 2026, 10:59" in Africa/Addis_Ababa, and "—" for a time that is
// missing or not a time. Africa/Addis_Ababa is UTC+3 all year (no daylight saving), so the offset is fixed here and the result does
// not depend on the browser's time zone data. A time of day alone (a sale's clock time, the end of a PIN lock) and the business day
// used by the history filters (settingsRules.js changedAt) keep their own forms.

export const ADDIS_ABABA = 'Africa/Addis_Ababa';
const OFFSET_MS = 3 * 60 * 60 * 1000;
const MONTHS = Object.freeze(['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec']);
/** An ISO-8601 time with its zone, as the backend sends it. */
const ISO = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d{1,9})?)?(?:Z|[+-]\d{2}:\d{2})$/;

/**
 * An ISO-8601 time or milliseconds since 1970 as "03 Dec 2026, 10:59" in Addis Ababa; "—" for anything else.
 * @param {unknown} value
 */
export function formatTimestamp(value) {
  let ms = NaN;
  if (typeof value === 'number') ms = value;
  else if (typeof value === 'string' && ISO.test(value)) ms = Date.parse(value);
  if (!Number.isFinite(ms)) return '—';
  const d = new Date(ms + OFFSET_MS);
  if (Number.isNaN(d.getTime())) return '—';
  /** @param {number} n */
  const two = (n) => String(n).padStart(2, '0');
  return `${two(d.getUTCDate())} ${MONTHS[d.getUTCMonth()]} ${d.getUTCFullYear()}, ${two(d.getUTCHours())}:${two(d.getUTCMinutes())}`;
}
