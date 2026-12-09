// @ts-check
// The Settings tab's rules (Stage S3e-2), pure functions only. The settings are the backend's (GET /settings): its keys, ranges and
// defaults come from physicalbackend/src/domain/settings.ts, and test/settingsRules.test.js compares them.
//   operator_commission_bp  basis points, shown as a percentage: 1 basis point is 0.01 %, so 1250 is 12.5 %. A percentage typed
//                           by the main admin becomes basis points by string arithmetic on its digits (no floating point), with at
//                           most two decimals; the range is the one the backend sends (min, max).
//   auto_draw_interval_ms   shown in seconds. The main admin may change it (owner approval 2026-12-09): seconds typed become
//                           milliseconds by string arithmetic on the digits (no floating point), at most three decimals; the range
//                           is the one the backend sends (min, max, in ms). A change applies to auto rounds started after it: a
//                           started round keeps the interval it copied at its start (migration 0009).
// The backend decides again and is the authority. Nothing here holds or repeats a PIN.

export const COMMISSION_KEY = 'operator_commission_bp';
export const INTERVAL_KEY = 'auto_draw_interval_ms';

/** @typedef {{ key: string, value: number | null, approved: boolean, version: number, min: number, max: number, defaultValue: number | null, updatedAt: string | null }} SettingRow */

/** Basis points as a percentage, without trailing zeros: 1250 -> "12.5", 1205 -> "12.05", 0 -> "0". @param {number} bp */
export function bpToPercent(bp) {
  const whole = Math.trunc(bp / 100);
  const rest = bp % 100;
  return rest === 0 ? String(whole) : `${whole}.${String(rest).padStart(2, '0').replace(/0$/, '')}`;
}

/**
 * A typed percentage as basis points: digits only, a point for decimals, at most two decimals. "12.5" -> 1250.
 * @param {unknown} text @returns {{ ok: true, bp: number } | { ok: false, reason: 'empty' | 'comma' | 'decimals' | 'format' }}
 */
export function percentToBp(text) {
  const t = typeof text === 'string' ? text.trim() : '';
  if (t === '') return { ok: false, reason: 'empty' };
  if (/^\d+,\d*$/.test(t)) return { ok: false, reason: 'comma' };
  if (/^\d+\.\d{3,}$/.test(t)) return { ok: false, reason: 'decimals' };
  const m = /^(\d{1,3})(?:\.(\d{1,2}))?$/.exec(t);
  if (!m) return { ok: false, reason: 'format' };
  return { ok: true, bp: Number(m[1]) * 100 + Number((m[2] ?? '').padEnd(2, '0')) };
}

/** @type {Readonly<Record<'empty' | 'comma' | 'decimals' | 'format', string>>} */
const PERCENT_PROBLEM = Object.freeze({
  empty: 'Enter the commission as a percentage, such as 12.5.',
  comma: 'Use a point for decimals, such as 12.5.',
  decimals: 'At most two decimals: 1 basis point is 0.01%.',
  format: 'Enter the commission as a percentage, such as 12.5.',
});

/**
 * The commission form: a percentage within the backend's range, and not the value it already has.
 * @param {unknown} text @param {SettingRow} row
 * @returns {{ ok: true, bp: number } | { ok: false, message: string }}
 */
export function checkCommissionInput(text, row) {
  const p = percentToBp(text);
  if (!p.ok) return { ok: false, message: PERCENT_PROBLEM[p.reason] };
  if (p.bp < row.min || p.bp > row.max) return { ok: false, message: `The commission must be from ${bpToPercent(row.min)}% to ${bpToPercent(row.max)}%.` };
  if (row.approved && row.value === p.bp) return { ok: false, message: `The commission is already ${bpToPercent(p.bp)}%.` };
  return { ok: true, bp: p.bp };
}

/**
 * A typed number of seconds as milliseconds: digits only, a point for decimals, at most three decimals. "4" -> 4000, "2.5" -> 2500.
 * @param {unknown} text @returns {{ ok: true, ms: number } | { ok: false, reason: 'empty' | 'comma' | 'decimals' | 'format' }}
 */
export function secondsToMs(text) {
  const t = typeof text === 'string' ? text.trim() : '';
  if (t === '') return { ok: false, reason: 'empty' };
  if (/^\d+,\d*$/.test(t)) return { ok: false, reason: 'comma' };
  if (/^\d+\.\d{4,}$/.test(t)) return { ok: false, reason: 'decimals' };
  const m = /^(\d{1,3})(?:\.(\d{1,3}))?$/.exec(t);
  if (!m) return { ok: false, reason: 'format' };
  return { ok: true, ms: Number(m[1]) * 1000 + Number((m[2] ?? '').padEnd(3, '0')) };
}

/** @type {Readonly<Record<'empty' | 'comma' | 'decimals' | 'format', string>>} */
const SECONDS_PROBLEM = Object.freeze({
  empty: 'Enter the interval in seconds, such as 4.',
  comma: 'Use a point for decimals, such as 2.5.',
  decimals: 'At most three decimals: 1 millisecond is 0.001 seconds.',
  format: 'Enter the interval in seconds, such as 4.',
});

/**
 * The interval form: seconds within the backend's range, and not the value already approved.
 * @param {unknown} text @param {SettingRow} row
 * @returns {{ ok: true, ms: number } | { ok: false, message: string }}
 */
export function checkIntervalInput(text, row) {
  const s = secondsToMs(text);
  if (!s.ok) return { ok: false, message: SECONDS_PROBLEM[s.reason] };
  if (s.ms < row.min || s.ms > row.max) return { ok: false, message: `The interval must be from ${intervalText(row.min)} to ${intervalText(row.max)}.` };
  if (row.approved && row.value === s.ms) return { ok: false, message: `The interval is already ${intervalText(s.ms)}.` };
  return { ok: true, ms: s.ms };
}

/** The commission in words. @param {number | null} bp */
export function commissionText(bp) {
  return bp === null ? 'not approved yet' : `${bpToPercent(bp)}% (${bp} basis points)`;
}

/** Milliseconds as seconds: 4000 -> "4 seconds", 1500 -> "1.5 seconds", 1000 -> "1 second". @param {number | null} ms */
export function intervalText(ms) {
  if (ms === null) return 'not set';
  const whole = Math.trunc(ms / 1000);
  const rest = ms % 1000;
  const s = rest === 0 ? String(whole) : `${whole}.${String(rest).padStart(3, '0').replace(/0+$/, '')}`;
  return `${s} second${s === '1' ? '' : 's'}`;
}

/** A setting's value in words, by key; an unknown key as its number. @param {SettingRow} row */
export function valueText(row) {
  if (row.key === COMMISSION_KEY) return commissionText(row.value);
  if (row.key === INTERVAL_KEY) return intervalText(row.value);
  return row.value === null ? 'not set' : String(row.value);
}

/** Approved, or the default. @param {SettingRow} row */
export function statusText(row) {
  if (row.approved) return `approved, version ${row.version}`;
  return row.defaultValue === null ? 'not approved, no default' : 'default, not approved';
}

/**
 * When a setting was last changed, in the business time zone of GET /dashboard: "2026-11-20 13:00". Without a usable zone in UTC.
 * Anything that is not an ISO-8601 UTC time -> null.
 * @param {unknown} iso @param {unknown} timeZone
 */
export function changedAt(iso, timeZone) {
  const m = typeof iso === 'string' ? /^(\d{4}-\d{2}-\d{2})T(\d{2}:\d{2}):\d{2}(?:\.\d+)?Z$/.exec(iso) : null;
  if (!m) return null;
  if (typeof timeZone === 'string' && timeZone !== '') {
    try {
      const parts = new Intl.DateTimeFormat('en-GB', { timeZone, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).formatToParts(new Date(/** @type {string} */ (iso)));
      const p = (/** @type {string} */ t) => parts.find((x) => x.type === t)?.value ?? '';
      return `${p('year')}-${p('month')}-${p('day')} ${p('hour')}:${p('minute')}`;
    } catch {
      /* an unknown zone: UTC below */
    }
  }
  return `${m[1]} ${m[2]} UTC`;
}

/** What the store keeps of a setting: never who changed it (an internal account id). @param {{ key: string, value: number | null, approved: boolean, version: number, min: number, max: number, defaultValue: number | null, updatedAt: string | null }} s @returns {SettingRow} */
export function toRow(s) {
  return { key: s.key, value: s.value, approved: s.approved, version: s.version, min: s.min, max: s.max, defaultValue: s.defaultValue, updatedAt: s.updatedAt };
}
