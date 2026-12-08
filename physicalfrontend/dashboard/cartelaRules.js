// @ts-check
// Cartela rules for the Cartelas tab (Stage S3d-2a). Pure functions, no I/O.
// The first part copies physicalbackend/src/domain/cartela.ts (the printed code with its Damm check digit, resolveCartela,
// parseNumberList, cartelaRoundStatus) so the dashboard can explain a mistake before it sends anything; test/cartelaRules.test.js
// compares every copy with the backend's own function. The backend checks everything again and decides.
// The second part is the tab's own: status words, the list check before registering, search, filters and number ranges.
// No status here says a sale can be voided: this version has no void (migration 0003: a sale row never changes).

export const CARTELA_MIN = 1;
export const CARTELA_MAX = 400;
export const MAX_LIST_LENGTH = 4096; // physicalbackend/src/services/cartelaService.ts MAX_LIST_LENGTH

/** @typedef {'empty' | 'format' | 'range' | 'check'} CartelaInputFailure */
/** @typedef {{ ok: true, number: number, code: string } | { ok: false, reason: CartelaInputFailure }} CartelaInputResult */
/** @typedef {'unregistered' | 'available' | 'sold' | 'used'} CartelaRoundStatus */

// The standard Damm table (domain/cartela.ts).
const DAMM = [
  [0, 3, 1, 7, 5, 9, 8, 6, 4, 2],
  [7, 0, 9, 2, 1, 5, 4, 8, 6, 3],
  [4, 2, 0, 6, 8, 7, 1, 3, 5, 9],
  [1, 7, 5, 0, 9, 8, 3, 4, 2, 6],
  [6, 1, 2, 3, 0, 4, 5, 9, 7, 8],
  [3, 6, 7, 4, 2, 0, 9, 5, 8, 1],
  [5, 8, 6, 9, 7, 2, 0, 1, 3, 4],
  [8, 9, 4, 5, 3, 6, 2, 0, 1, 7],
  [9, 4, 3, 8, 6, 1, 7, 2, 0, 5],
  [2, 5, 8, 1, 4, 3, 6, 7, 9, 0],
];

/** @param {string} digits */
export function dammCheckDigit(digits) {
  if (!/^[0-9]+$/.test(digits)) throw new RangeError('digits only');
  let interim = 0;
  for (const ch of digits) interim = DAMM[interim]?.[Number(ch)] ?? 0;
  return interim;
}

/** @param {unknown} value @returns {value is number} */
export function isValidCartelaNumber(value) {
  return typeof value === 'number' && Number.isInteger(value) && value >= CARTELA_MIN && value <= CARTELA_MAX;
}

/** PB-<number on 3 digits>-<check digit>. @param {number} n */
export function formatCartelaCode(n) {
  if (!isValidCartelaNumber(n)) throw new RangeError(`cartela number must be an integer from ${CARTELA_MIN} to ${CARTELA_MAX}`);
  const body = String(n).padStart(3, '0');
  return `PB-${body}-${dammCheckDigit(body)}`;
}

/** A printed code, any case, surrounding spaces ignored, check digit verified. @param {unknown} input @returns {CartelaInputResult} */
export function parseCartelaCode(input) {
  if (typeof input !== 'string' || input.trim() === '') return { ok: false, reason: 'empty' };
  const m = /^PB-([0-9]{3})-([0-9])$/.exec(input.trim().toUpperCase());
  if (!m) return { ok: false, reason: 'format' };
  const body = m[1] ?? '';
  const n = Number(body);
  if (!isValidCartelaNumber(n)) return { ok: false, reason: 'range' };
  if (!(/^[0-9]{2,}$/.test(body + (m[2] ?? '')) && dammCheckDigit(body + (m[2] ?? '')) === 0)) return { ok: false, reason: 'check' };
  return { ok: true, number: n, code: formatCartelaCode(n) };
}

/** A whole number 1 to 400 (number or digits) or a printed code. @param {unknown} input @returns {CartelaInputResult} */
export function resolveCartela(input) {
  if (typeof input === 'number') {
    return isValidCartelaNumber(input) ? { ok: true, number: input, code: formatCartelaCode(input) } : { ok: false, reason: Number.isInteger(input) ? 'range' : 'format' };
  }
  if (typeof input !== 'string' || input.trim() === '') return { ok: false, reason: 'empty' };
  const s = input.trim();
  if (/^[0-9]{1,4}$/.test(s)) {
    const n = Number(s);
    return isValidCartelaNumber(n) ? { ok: true, number: n, code: formatCartelaCode(n) } : { ok: false, reason: 'range' };
  }
  return parseCartelaCode(s);
}

/** "1-50, 61 70-75" -> unique ascending numbers, and the pieces that are not valid. @param {unknown} input */
export function parseNumberList(input) {
  if (typeof input !== 'string') return { numbers: /** @type {number[]} */ ([]), rejected: /** @type {string[]} */ ([]) };
  /** @type {Set<number>} */ const found = new Set();
  /** @type {string[]} */ const rejected = [];
  for (const piece of input.split(/[\s,]+/).filter((p) => p !== '')) {
    const range = /^([0-9]{1,4})-([0-9]{1,4})$/.exec(piece);
    if (range) {
      const a = Number(range[1]);
      const b = Number(range[2]);
      if (!isValidCartelaNumber(a) || !isValidCartelaNumber(b) || a > b) {
        rejected.push(piece);
        continue;
      }
      for (let n = a; n <= b; n += 1) found.add(n);
      continue;
    }
    if (/^[0-9]{1,4}$/.test(piece) && isValidCartelaNumber(Number(piece))) found.add(Number(piece));
    else rejected.push(piece);
  }
  return { numbers: [...found].sort((x, y) => x - y), rejected };
}

/**
 * The status of one cartela in one round (domain/cartela.ts cartelaRoundStatus).
 * @param {{ registered: boolean, soldInRound: boolean, roundState: string | null }} input
 * @returns {CartelaRoundStatus}
 */
export function cartelaRoundStatus(input) {
  if (!input.registered) return 'unregistered';
  if (!input.soldInRound || input.roundState === null || input.roundState === 'cancelled') return 'available';
  return input.roundState === 'selling' ? 'sold' : 'used';
}

// ---- the tab's own helpers

/** @type {Readonly<Record<CartelaRoundStatus, string>>} */
export const STATUS_TEXT = Object.freeze({
  unregistered: 'Not registered',
  available: 'Not sold in this round',
  sold: 'Sold in this round',
  used: 'Sold, in play',
});
export const NO_ROUND_TEXT = 'Registered';

/** The words for a status; with no live round a registered cartela is just registered. @param {CartelaRoundStatus} status @param {boolean} liveRound */
export function statusText(status, liveRound) {
  return status === 'available' && !liveRound ? NO_ROUND_TEXT : STATUS_TEXT[status];
}

export const FILTERS = Object.freeze([
  Object.freeze({ id: 'all', label: 'All registered' }),
  Object.freeze({ id: 'available', label: 'Not sold in this round' }),
  Object.freeze({ id: 'sold', label: 'Sold in this round' }),
  Object.freeze({ id: 'unregistered', label: 'Not registered' }),
]);
/** @type {readonly string[]} */
export const FILTER_IDS = Object.freeze(FILTERS.map((f) => f.id));

/** [1, 2, 3, 5, 7, 8] -> "1-3, 5, 7-8". @param {readonly number[]} numbers */
export function compactRanges(numbers) {
  const sorted = [...new Set(numbers)].filter(isValidCartelaNumber).sort((a, b) => a - b);
  /** @type {string[]} */ const out = [];
  for (let i = 0; i < sorted.length; i += 1) {
    const start = /** @type {number} */ (sorted[i]);
    let end = start;
    while (sorted[i + 1] === end + 1) {
      end += 1;
      i += 1;
    }
    out.push(start === end ? String(start) : `${start}-${end}`);
  }
  return out.join(', ');
}

const shorten = (/** @type {string} */ s) => (s.length > 12 ? `${s.slice(0, 12)}…` : s);

/**
 * The registration list as typed, checked as the backend will check it. ok: the numbers and the list to send (compact ranges:
 * the same numbers). Not ok: what is wrong, naming the operator's own pieces.
 * @param {unknown} text
 * @returns {{ ok: true, numbers: number[], list: string } | { ok: false, message: string }}
 */
export function checkList(text) {
  if (typeof text !== 'string' || text.trim() === '') return { ok: false, message: 'Enter cartela numbers or ranges, such as 1-20, 35.' };
  if (text.length > MAX_LIST_LENGTH) return { ok: false, message: `The list is longer than ${MAX_LIST_LENGTH} characters. Register it in parts.` };
  const p = parseNumberList(text);
  if (p.rejected.length > 0) {
    const shown = p.rejected.slice(0, 5).map((r) => `"${shorten(r)}"`).join(', ');
    const more = p.rejected.length > 5 ? ` and ${p.rejected.length - 5} more` : '';
    return { ok: false, message: `Not a cartela number or range from ${CARTELA_MIN} to ${CARTELA_MAX}: ${shown}${more}. A range goes from low to high, such as 1-20.` };
  }
  if (p.numbers.length === 0) return { ok: false, message: 'Enter cartela numbers or ranges, such as 1-20, 35.' };
  return { ok: true, numbers: p.numbers, list: compactRanges(p.numbers) };
}

/** Search: digits match the number exactly; anything else is part of the printed code, any case. @param {string} query @param {number} n */
export function matchesQuery(query, n) {
  const q = query.trim();
  if (q === '') return true;
  if (/^[0-9]{1,3}$/.test(q)) return Number(q) === n;
  return formatCartelaCode(n).includes(q.toUpperCase());
}

/**
 * The rows of the list for a filter and a search.
 *   registered  the numbers GET /cartelas returned
 *   sold        the numbers sold in the live round (GET /rounds/:id/sales), or null while they are not known
 *   roundState  the live round's state, or null when there is no live round
 * 'unregistered' gives the numbers 1 to 400 that are not registered; the others give registered cartelas with their status.
 * Rows of 'available' and 'sold' need the sold numbers: unknown gives none (the view says they are loading).
 * @param {{ registered: readonly number[], sold: readonly number[] | null, roundState: string | null, filter: string, query: string }} o
 */
export function cartelaRows(o) {
  const reg = new Set(o.registered);
  if (o.filter === 'unregistered') {
    /** @type {number[]} */ const missing = [];
    for (let n = CARTELA_MIN; n <= CARTELA_MAX; n += 1) if (!reg.has(n) && matchesQuery(o.query, n)) missing.push(n);
    return { kind: /** @type {const} */ ('unregistered'), numbers: missing };
  }
  const soldSet = new Set(o.sold ?? []);
  const known = o.roundState === null || o.sold !== null;
  const rows = [...reg].sort((a, b) => a - b).filter((n) => matchesQuery(o.query, n)).map((n) => {
    const status = cartelaRoundStatus({ registered: true, soldInRound: soldSet.has(n), roundState: o.roundState });
    return { number: n, code: formatCartelaCode(n), status, known };
  });
  if (o.filter === 'available') return { kind: /** @type {const} */ ('registered'), rows: known ? rows.filter((r) => r.status === 'available') : [] };
  if (o.filter === 'sold') return { kind: /** @type {const} */ ('registered'), rows: known ? rows.filter((r) => r.status === 'sold' || r.status === 'used') : [] };
  return { kind: /** @type {const} */ ('registered'), rows };
}
