// @ts-check
// Round cancel rules of the dashboard (Stage S3e-3). Hints only: the backend decides every cancel again (routes/rounds.ts cancel,
// RoundService.cancel on the locked round row).
//   reason   the backend's own check (physicalbackend/src/services/roundService.ts validateCancelReason), step for step and in its
//            order: a string, no NUL anywhere (before trimming), trimmed, not empty, at most CANCEL_REASON_MAX characters counted
//            as Unicode code points (Array.from, as the backend and PostgreSQL char_length count them; not UTF-16 units, so an
//            emoji is one). The trimmed text is what is sent and what an uncertain outcome is compared with.
//   who      rules.js roundButtons (permissions.ts decideCancel): any role while selling; only a main admin while drawing or
//            paused; nobody after. An operator on a round that has started gets a hint instead of the button.

import { liveRoundOf } from './roundActions.js';
import { roundButtons } from './rules.js';

export const CANCEL_REASON_MAX = 500; // roundService.ts CANCEL_REASON_MAX: code points

/** @typedef {'empty' | 'too_long' | 'invalid'} ReasonFailure */

/** @type {Readonly<Record<ReasonFailure, string>>} */
export const REASON_PROBLEM = Object.freeze({
  empty: 'Enter the reason for cancelling the round.',
  too_long: `The reason can be at most ${CANCEL_REASON_MAX} characters.`,
  invalid: 'The reason cannot contain a NUL character.',
});

export const ONLY_MAIN_ADMIN = 'Once drawing has started, only a main admin may cancel.';

/**
 * The backend's reason check. @param {unknown} value
 * @returns {{ ok: true, reason: string } | { ok: false, code: ReasonFailure }}
 */
export function checkCancelReason(value) {
  if (typeof value !== 'string') return { ok: false, code: 'empty' };
  if (value.includes('\u0000')) return { ok: false, code: 'invalid' };
  const reason = value.trim();
  if (reason === '') return { ok: false, code: 'empty' };
  if (Array.from(reason).length > CANCEL_REASON_MAX) return { ok: false, code: 'too_long' };
  return { ok: true, reason };
}

/** The length the backend counts: code points of the trimmed text. @param {unknown} value */
export function reasonLength(value) {
  return typeof value === 'string' ? Array.from(value.trim()).length : 0;
}

/**
 * What the cancel card offers now: the live round to cancel, a hint, or nothing.
 * @param {import('./store.js').DashboardState} s
 * @returns {{ kind: 'none' } | { kind: 'hint', text: string } | { kind: 'offer', roundId: string, roundNumber: number, state: string }}
 */
export function cancelChoice(s) {
  const live = liveRoundOf(s);
  if (s.sessionStatus !== 'signed_in' || live === null) return { kind: 'none' };
  const actions = s.sessionInfo?.actions ?? [];
  const b = roundButtons(live.round, { soldCount: live.saleCount, role: s.sessionInfo?.role, actions });
  const state = live.round.state;
  if (b.cancel) return { kind: 'offer', roundId: live.round.id, roundNumber: live.round.roundNumber, state };
  if (actions.includes('round.cancel') && (state === 'drawing' || state === 'paused')) return { kind: 'hint', text: ONLY_MAIN_ADMIN };
  return { kind: 'none' };
}

/** The question the form asks. @param {number} roundNumber @param {string} state */
export function cancelQuestion(roundNumber, state) {
  const stops = state === 'selling' ? 'Selling stops' : 'Drawing stops';
  return `Cancel round ${roundNumber}? This cannot be undone. ${stops}; the cartelas sold stay recorded. Nothing is refunded or paid out by this page.`;
}
