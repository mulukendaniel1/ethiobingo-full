// @ts-check
// Winning pattern rules of the dashboard (P5-C). Hints only: the backend decides every save again (routes/patterns.ts set,
// PatternService.set on the locked round row) and every start (RoundService.start: patterns_not_set).
//   patterns  what they are and look like comes from GET /patterns (physicalbackend/src/domain/patterns.ts PATTERNS, in its
//             canonical order); this module holds no list of its own. A picture is the 5 x 5 card, row by row, B I N G O: position
//             = 5 x (row - 1) + column, and position 12 is the FREE centre (always marked, never a number).
//   choice    who may do what on the card (permissions.ts): every dashboard role reads the live round's saved selection; only an
//             account whose actions include round.patterns.set (the main admin) edits it, and only while the round is selling.
//   selection the backend's check (domain/patterns.ts validateSelection), in its order: 1 to 13 known, distinct ids; sent in the
//             canonical order.
//   previous  (C-2) a main admin's editor of a round with no saved selection pre-checks the latest earlier round's patterns and
//             says they are not saved yet; nothing is saved until Save, with the PIN.

import { formatTimestamp } from './timeFormat.js';

export const FREE_POSITION = 12;
// The fixed interval of a started auto round could not be read (GET /rounds/:id failed): the selection is still shown.
export const INTERVAL_UNKNOWN = 'unknown';
export const GRID_SIZE = 5;
export const NOT_SET_TEXT = 'The main admin must select the winning patterns before the round can start.';

/** @typedef {import('./store.js').DashboardState} DashboardState */
/** @typedef {{ id: string, label: string, positions: number[], numbersNeeded: number }} PatternDef */
/** @typedef {'empty' | 'too_many' | 'unknown' | 'duplicate'} SelectionFailure */

/** @type {Readonly<Record<SelectionFailure, string>>} */
export const SELECTION_PROBLEM = Object.freeze({
  empty: 'Select at least one winning pattern.',
  too_many: 'Select at most every pattern once.',
  unknown: 'One of the selected patterns is not offered. Reload the board.',
  duplicate: 'A pattern is selected twice. Reload the board.',
});

/**
 * The backend's selection check against the patterns GET /patterns listed. Returns the ids in that (canonical) order.
 * @param {readonly unknown[]} picked @param {readonly PatternDef[]} defs
 * @returns {{ ok: true, patterns: string[] } | { ok: false, code: SelectionFailure }}
 */
export function checkSelection(picked, defs) {
  if (picked.length === 0) return { ok: false, code: 'empty' };
  if (picked.length > defs.length) return { ok: false, code: 'too_many' };
  const known = new Set(defs.map((d) => d.id));
  const seen = new Set();
  for (const p of picked) {
    if (typeof p !== 'string' || !known.has(p)) return { ok: false, code: 'unknown' };
    if (seen.has(p)) return { ok: false, code: 'duplicate' };
    seen.add(p);
  }
  return { ok: true, patterns: defs.filter((d) => seen.has(d.id)).map((d) => d.id) };
}

/** The same patterns, in any order. @param {readonly string[]} a @param {readonly string[]} b */
export function samePatterns(a, b) {
  return a.length === b.length && a.every((x) => b.includes(x));
}

/**
 * The 25 cells of a picture, row by row: 'free' (the centre), 'on' (part of the pattern) or 'off'.
 * @param {readonly number[]} positions @returns {('free' | 'on' | 'off')[]}
 */
export function patternCells(positions) {
  const on = new Set(positions);
  return Array.from({ length: GRID_SIZE * GRID_SIZE }, (_, i) => (i === FREE_POSITION ? 'free' : on.has(i) ? 'on' : 'off'));
}

/**
 * What the card offers for the live round: nothing, the saved selection to read, or the editor.
 * @param {DashboardState} s @param {{ round: { id: string, state: string } } | null} live
 * @returns {{ kind: 'none' } | { kind: 'view' | 'edit', roundId: string }}
 */
export function patternChoice(s, live) {
  if (s.sessionStatus !== 'signed_in' || live === null) return { kind: 'none' };
  const mayEdit = (s.sessionInfo?.actions ?? []).includes('round.patterns.set') && s.sessionInfo?.role === 'main_admin';
  return { kind: mayEdit && live.round.state === 'selling' ? 'edit' : 'view', roundId: live.round.id };
}

/**
 * The automatic draw line of an auto round, or null for a manual one. Before the start the approved setting is read then;
 * from the start the round keeps the interval it fixed (drawIntervalMs of the round routes), when it is known here;
 * INTERVAL_UNKNOWN when reading it failed.
 * @param {{ drawMode: string, state: string }} round @param {number | null | undefined | typeof INTERVAL_UNKNOWN} intervalMs
 */
export function intervalText(round, intervalMs) {
  if (round.drawMode !== 'auto') return null;
  if (round.state === 'selling') return 'Automatic draw: the approved interval setting is fixed when the round starts.';
  if (typeof intervalMs === 'number') return `Automatic draw every ${(intervalMs / 1000).toFixed(1)} s, fixed at start.`;
  if (intervalMs === INTERVAL_UNKNOWN) return 'Automatic draw interval: unknown (it could not be read). It was fixed at start and does not change.';
  return 'Automatic draw: the interval was fixed at start.';
}

/**
 * The saved selection in words: revision, when and by whom ("you" for this account), or that none is saved.
 * @param {{ revision: number, setBy: string | null, setAt: string | null, locked: boolean }} sel
 * @param {string | null} selfId @param {unknown} timeZone
 */
export function savedText(sel, selfId, timeZone) {
  if (sel.revision === 0) return sel.locked ? 'No winning patterns were saved for this round.' : NOT_SET_TEXT;
  const at = sel.setAt === null ? null : formatTimestamp(sel.setAt); // redesign UI-3: the one timestamp format
  const by = sel.setBy === null ? 'an unknown account' : selfId !== null && sel.setBy === selfId ? 'you' : sel.setBy;
  return `Revision ${sel.revision}, saved ${at ?? '—'} by ${by}.`;
}

/** The note on patterns pre-checked from an earlier round. @param {number} roundNumber */
export function prefillText(roundNumber) {
  return `From round ${roundNumber}: not saved yet. Check them and save with your PIN.`;
}
