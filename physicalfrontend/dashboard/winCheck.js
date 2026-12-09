// @ts-check
// WIN CHECK (owner approval 2026-12-09): the gold button beside Resume. It asks the server to check every sold cartela of the live
// round against its selected patterns on the balls drawn so far (GET /rounds/:roundId/win-check, the backend's own detection:
// physicalbackend src/domain/winDetection.ts). The only dashboard module that calls it. It decides nothing and changes nothing: the
// round stops only through the draw that completes a card, and only the main admin confirms a win. Its slot in the store (store.js
// keeps no field of its own for it; a reset drops it with everything else):
//   winCheck  { roundId, result, error }
//     roundId  the round the last check was for; result its answer (null until one arrives); error what a failed check came to.
// A check is sent only when the button is pressed, never by itself. An answer for a round that is no longer live is not shown.

import { withBusy } from './store.js';

/** @typedef {import('./store.js').DashboardState} DashboardState */
/**
 * @typedef {{
 *   round: { id: string, roundNumber: number, state: string, drawCount: number },
 *   soldCount: number, patterns: string[],
 *   winners: { cartelaNumber: number, cartelaCode: string, patterns: string[] }[],
 *   fault: { code: string, cartelaNumber: number | null } | null,
 *   matchesDetection: boolean,
 * }} WinCheckView
 */
/** @typedef {{ roundId: string | null, result: WinCheckView | null, error: string | null }} WinCheckState */
/** @typedef {'done' | 'failed' | 'busy' | 'stale' | 'none'} WinCheckOutcome */

export const WIN_CHECK_BUSY = 'win-check';
export const WIN_CHECK_LABEL = 'WIN CHECK';
// The rounds a check means something for: balls have been drawn and the round has not ended.
export const WIN_CHECK_STATES = Object.freeze(['drawing', 'paused', 'win_pending']);

// The 13 patterns by name (physicalbackend src/domain/patterns.ts PATTERNS; the TV uses the same names).
const PATTERN_NAMES = Object.freeze(/** @type {Record<string, string>} */ ({
  row1: 'Row 1', row2: 'Row 2', row3: 'Row 3', row4: 'Row 4', row5: 'Row 5',
  colB: 'Column B', colI: 'Column I', colN: 'Column N', colG: 'Column G', colO: 'Column O',
  diag1: 'Diagonal \\', diag2: 'Diagonal /', corners: 'Four corners',
}));

const QUIET = new Set(['stale_session', 'cancelled', 'session_ended', 'no_session']);
/** @type {WinCheckState} */
const EMPTY = Object.freeze({ roundId: null, result: null, error: null });

/** @param {DashboardState} s @returns {WinCheckState} */
export function winCheckStateOf(s) {
  return /** @type {{ winCheck?: WinCheckState }} */ (/** @type {unknown} */ (s)).winCheck ?? EMPTY;
}

/** The account may check (claim.check: operators and main admins) and the round is one a check means something for. @param {DashboardState} s @param {{ id: string, state: string } | null} round */
export function mayWinCheck(s, round) {
  return round !== null && (s.sessionInfo?.actions ?? []).includes('claim.check') && WIN_CHECK_STATES.includes(round.state);
}

/** @param {string} id */
export const patternName = (id) => PATTERN_NAMES[id] ?? id;

/** @param {number} k @param {string} word */
const n = (k, word) => `${k} ${word}${k === 1 ? '' : 's'}`;

/**
 * What the dashboard shows for an answer: a heading line, one line per winning cartela, and a note. Cartela numbers, codes and
 * pattern names only. @param {WinCheckView} r @returns {{ heading: string, winners: string[], note: string }}
 */
export function winCheckLines(r) {
  if (r.fault !== null) {
    const which = r.fault.cartelaNumber === null ? '' : ` (cartela ${r.fault.cartelaNumber})`;
    return { heading: 'WIN CHECK could not decide', winners: [], note: `The server found a problem${which}: ${r.fault.code}. Nothing was changed. Tell the main admin.` };
  }
  const checked = `${n(r.soldCount, 'sold cartela')} checked on ${n(r.round.drawCount, 'ball')} drawn.`;
  if (r.winners.length === 0) {
    return { heading: 'WIN CHECK: no winning cartela', winners: [], note: r.matchesDetection ? checked : `${checked} This does not match the win the draws recorded. Tell the main admin; nothing was changed.` };
  }
  const winners = r.winners.map((w) => `Cartela ${w.cartelaNumber} (${w.cartelaCode}): ${w.patterns.map(patternName).join(', ')}`);
  let note = checked;
  if (!r.matchesDetection) note += ' This does not match the win the draws recorded. Tell the main admin; nothing was changed.';
  else if (r.round.state === 'win_pending') note += ' Drawing has stopped. Compare the paper cards; the main admin confirms or rejects the win.';
  return { heading: `WIN CHECK: ${n(r.winners.length, 'winning cartela')}`, winners, note };
}

/** @param {unknown} err */
const codeOf = (err) => (typeof err === 'object' && err !== null && typeof /** @type {{ code?: unknown }} */ (err).code === 'string' ? /** @type {{ code: string }} */ (err).code : 'unknown');
/** @param {unknown} err */
const statusOf = (err) => (typeof err === 'object' && err !== null ? /** @type {{ status?: unknown }} */ (err).status : undefined);
/** @param {unknown} err */
const textOf = (err) => (err instanceof Error && err.message !== '' ? err.message : 'Something went wrong.');

/**
 * @param {{
 *   api: Pick<ReturnType<typeof import('./api.js').createApi>, 'winCheck'>,
 *   store: ReturnType<typeof import('./store.js').createStore>,
 *   notAllowed: () => void,
 * }} deps
 */
export function makeWinCheckActions(deps) {
  const { api, store } = deps;
  /** @param {Partial<WinCheckState>} fields */
  const patch = (fields) => store.update((s) => /** @type {DashboardState} */ (/** @type {unknown} */ ({ ...s, winCheck: { ...winCheckStateOf(s), ...fields } })));

  /** One check of the given round, when the button is pressed. @param {{ id: string, state: string } | null} round @returns {Promise<WinCheckOutcome>} */
  async function check(round) {
    if (store.get().sessionStatus !== 'signed_in' || !mayWinCheck(store.get(), round) || round === null) return 'none';
    if (store.get().busy[WIN_CHECK_BUSY] === true) return 'busy';
    const t = store.begin(WIN_CHECK_BUSY);
    store.update((x) => withBusy(x, WIN_CHECK_BUSY, true));
    patch({ roundId: round.id, error: null });
    try {
      const result = await api.winCheck(round.id, {});
      if (!store.isLatest(t)) return 'stale';
      patch({ roundId: round.id, result, error: null });
      return 'done';
    } catch (err) {
      if (!store.isLatest(t)) return 'stale';
      if (codeOf(err) === 'not_operator' && statusOf(err) === 403) {
        deps.notAllowed();
        return 'stale';
      }
      if (QUIET.has(codeOf(err))) return 'stale';
      patch({ roundId: round.id, result: null, error: `WIN CHECK could not be run: ${textOf(err)}` });
      return 'failed';
    } finally {
      if (store.isLatest(t)) store.update((x) => withBusy(x, WIN_CHECK_BUSY, false));
    }
  }

  return {
    check,
    clear() {
      patch({ ...EMPTY });
    },
  };
}
