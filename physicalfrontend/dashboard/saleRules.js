// @ts-check
// The Sales tab's rules (Stage S3d-2b), pure functions only.
// Copied from the backend, and compared with it by test/saleRules.test.js:
//   the player label rule      physicalbackend/src/services/saleService.ts validatePlayerLabel (migration 0003's rule, checked early)
//   PLAYER_LABEL_MAX           physicalbackend/src/db/salesRepository.ts (40, after spaces are trimmed and collapsed)
//   PLAYER_LABEL_RAW_MAX       saleService.ts (200 units as typed)
//   CLIENT_REQUEST_ID_RE       salesRepository.ts (rules.js newClientRequestId makes 32 hex characters, which fit it)
// The cartela is checked with cartelaRules.js resolveCartela (S3d-2a, the backend's rule). The backend decides everything again
// and is the authority; whether a label is a player already in the round is decided by PostgreSQL alone, so the player limit
// cannot be checked here. Sellers are words only: "You" or "Another operator" when the session names this account, else
// "Operator" for every sale. An account id is never shown.

import { resolveCartela } from './cartelaRules.js';
import { formatEtb } from './rules.js';

export const PLAYER_LABEL_MAX = 40;
export const PLAYER_LABEL_RAW_MAX = 200;
export const CLIENT_REQUEST_ID_RE = /^[A-Za-z0-9_-]{8,64}$/;

const LETTERS = '0-9A-Za-z\\u00c0-\\u00d6\\u00d8-\\u00f6\\u00f8-\\u024f\\u1200-\\u135a\\u1380-\\u138f\\u2d80-\\u2dde\\uab01-\\uab2e';
const LABEL_CHARS_RE = new RegExp(`^[${LETTERS} .'-]+$`, 'u');
const LABEL_LETTER_RE = new RegExp(`[${LETTERS}]`, 'u');

/** @typedef {'empty' | 'too_long' | 'invalid_characters'} PlayerLabelFailure */

/** The backend's early label check. @param {unknown} value @returns {{ ok: true, label: string } | { ok: false, reason: PlayerLabelFailure }} */
export function validatePlayerLabel(value) {
  if (typeof value !== 'string') return { ok: false, reason: 'empty' };
  if (value.length > PLAYER_LABEL_RAW_MAX) return { ok: false, reason: 'too_long' };
  const label = value.normalize('NFC').replace(/\s+/gu, ' ').replace(/^ +| +$/g, '');
  if (label === '') return { ok: false, reason: 'empty' };
  if ([...label].length > PLAYER_LABEL_MAX) return { ok: false, reason: 'too_long' };
  if (!LABEL_CHARS_RE.test(label) || !LABEL_LETTER_RE.test(label)) return { ok: false, reason: 'invalid_characters' };
  return { ok: true, label };
}

/** @param {unknown} value @returns {value is string} */
export function validateClientRequestId(value) {
  return typeof value === 'string' && CLIENT_REQUEST_ID_RE.test(value);
}

/** @type {Readonly<Record<string, string>>} */
export const LABEL_PROBLEM = Object.freeze({
  empty: 'Enter the player label.',
  too_long: `The player label is longer than ${PLAYER_LABEL_MAX} characters.`,
  invalid_characters: "The player label may hold Latin or Ethiopic letters, digits, spaces and . - ' only, with at least one letter or digit.",
});

/** @type {Readonly<Record<string, string>>} */
export const CARTELA_PROBLEM = Object.freeze({
  empty: 'Enter a cartela number or printed code.',
  format: 'The cartela is not a number from 1 to 400 or a printed code PB-ddd-c.',
  range: 'The cartela number must be from 1 to 400.',
  check: 'The printed code has a wrong check digit.',
});

/**
 * The sell form, checked as the backend will check it. The label is sent exactly as typed (the backend normalizes it).
 * @param {unknown} cartelaText @param {unknown} labelText
 * @returns {{ ok: true, cartelaNumber: number, cartelaCode: string, playerLabel: string } | { ok: false, field: 'cartela' | 'playerLabel', message: string }}
 */
export function checkSaleInput(cartelaText, labelText) {
  const c = resolveCartela(typeof cartelaText === 'string' ? cartelaText : '');
  if (!c.ok) return { ok: false, field: 'cartela', message: CARTELA_PROBLEM[c.reason] ?? 'The cartela is not valid.' };
  const l = validatePlayerLabel(labelText);
  if (!l.ok) return { ok: false, field: 'playerLabel', message: LABEL_PROBLEM[l.reason] ?? 'The player label is not valid.' };
  return { ok: true, cartelaNumber: c.number, cartelaCode: c.code, playerLabel: /** @type {string} */ (labelText) };
}

/** Who sold a sale, in words. byMe is null when the session does not name this account. @param {boolean | null} byMe */
export function sellerText(byMe) {
  return byMe === null ? 'Operator' : byMe ? 'You' : 'Another operator';
}

export const SELLER_FILTERS = Object.freeze([
  Object.freeze({ id: 'all', label: 'All sellers' }),
  Object.freeze({ id: 'mine', label: 'Sold by you' }),
  Object.freeze({ id: 'others', label: 'Sold by others' }),
]);

/** @typedef {{ id: string, cartelaNumber: number, cartelaCode: string, playerLabel: string, priceSantim: number, byMe: boolean | null, soldAt: string }} SaleRow */

/** Search: digits are the cartela number; anything else is part of the printed code or of the player label, any case. @param {string} query @param {SaleRow} row */
export function matchesSale(query, row) {
  const q = query.trim();
  if (q === '') return true;
  if (/^[0-9]{1,3}$/.test(q)) return Number(q) === row.cartelaNumber;
  return row.cartelaCode.includes(q.toUpperCase()) || row.playerLabel.toLowerCase().includes(q.toLowerCase());
}

/** The rows for a search and a seller filter, in the order sold. @param {{ sales: readonly SaleRow[], query: string, seller: string }} o */
export function saleRows(o) {
  return o.sales.filter((r) => matchesSale(o.query, r) && (o.seller === 'mine' ? r.byMe === true : o.seller === 'others' ? r.byMe === false : true));
}

/** The total of the listed sales in ETB. @param {readonly { priceSantim: number }[]} sales */
export function salesTotal(sales) {
  return formatEtb(sales.reduce((sum, s) => sum + s.priceSantim, 0));
}

/**
 * The time of day of a sale in the business time zone of GET /dashboard (day.timeZone, Africa/Addis_Ababa): "2026-11-20T10:00:00.000Z"
 * -> "13:00:00". Without a usable zone it says UTC. Anything that is not an ISO-8601 UTC time -> "—".
 * @param {unknown} iso @param {unknown} timeZone
 */
export function saleTime(iso, timeZone) {
  const m = typeof iso === 'string' ? /^\d{4}-\d{2}-\d{2}T(\d{2}:\d{2}:\d{2})(?:\.\d+)?Z$/.exec(iso) : null;
  if (!m) return '—';
  if (typeof timeZone === 'string' && timeZone !== '') {
    try {
      return new Intl.DateTimeFormat('en-GB', { timeZone, hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23' }).format(new Date(/** @type {string} */ (iso)));
    } catch {
      /* an unknown zone: UTC below */
    }
  }
  return `${m[1]} UTC`;
}
