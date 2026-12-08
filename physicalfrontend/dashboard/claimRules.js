// @ts-check
// Claims and the detected win (W1e): display rules. Pure functions, no I/O. HINTS ONLY: the backend decides every check again under
// the round lock and answers with its own result; nothing here decides a win.
//   statuses   a check's status is the backend's (GET /rounds/:id/claims): pending, verified and rejected for a candidate (the
//              detected win waiting for the main admin, confirmed, or turned down), not_won, not_sold and not_registered for the
//              rest. A repeat of the same cartela at the same draw count is a duplicate: counted on the original check.
//   who        a check needs the claim.check action (operator and main admin) and a round that is drawing, paused, win_pending or
//              (W2) won, where a confirmed cartela answers winner.
//   decision   W2: the main admin (win.declare: fresh check and PIN) confirms a pending win by typing the fingerprint printed on
//              each candidate's paper card, or rejects it with a reason. Checked here as the backend checks them; the backend
//              compares the fingerprints with the stored cards and decides. A cancelled round's board stays readable (rejected).
// Only numbers, codes and patterns are shown: never a player, a seller or a request id (D9).

export const CLAIMABLE_STATES = Object.freeze(['drawing', 'paused', 'win_pending', 'won']); // physicalbackend/src/domain/claim.ts (W2: won)

/** @typedef {{ tone: import('./components.js').Tone, text: string }} Badge */

/** @type {Readonly<Record<string, Badge>>} */
const STATUS = Object.freeze({
  pending: Object.freeze({ tone: 'warn', text: 'Pending: waiting for the main admin' }),
  verified: Object.freeze({ tone: 'ok', text: 'Verified' }),
  rejected: Object.freeze({ tone: 'bad', text: 'Rejected' }),
  not_won: Object.freeze({ tone: 'muted', text: 'Not won' }),
  not_sold: Object.freeze({ tone: 'muted', text: 'Not sold' }),
  not_registered: Object.freeze({ tone: 'muted', text: 'Not registered' }),
});

export const CLAIM_STATUS_IDS = Object.freeze(Object.keys(STATUS));

/** The badge of a status; an unknown one is shown as such, never as a win. @param {unknown} status @returns {Badge} */
export function statusOf(status) {
  return typeof status === 'string' && Object.hasOwn(STATUS, status) ? /** @type {Badge} */ (STATUS[status]) : { tone: 'muted', text: 'Unknown status' };
}

/** "Duplicate: checked 2 more times", or '' for none. @param {number} n */
export function duplicateText(n) {
  if (!Number.isSafeInteger(n) || n <= 0) return '';
  return n === 1 ? 'Duplicate: checked 1 more time' : `Duplicate: checked ${n} more times`;
}

/** B-7, I-16 … O-75. @param {number} ball */
export function ballText(ball) {
  return `${ball <= 15 ? 'B' : ball <= 30 ? 'I' : ball <= 45 ? 'N' : ball <= 60 ? 'G' : 'O'}-${ball}`;
}

export const DECISION_TEXT = 'Only the main admin confirms or rejects this BINGO, with the PIN. Confirm: compare each paper card with the stored grid and type the 8-character fingerprint printed on it. Reject: the round is cancelled and every sale is refunded.';
export const REJECT_REASON_MIN = 5; // winDecisionService.ts REJECT_REASON_MIN: code points
export const REJECT_REASON_MAX = 500;

/**
 * W2: the fingerprint as typed: 8 characters 0-9 and a-f, any case, spaces around ignored. The backend compares it with the card.
 * @param {unknown} text @returns {{ ok: true, fingerprint: string } | { ok: false }}
 */
export function checkFingerprint(text) {
  const t = typeof text === 'string' ? text.trim().toLowerCase() : '';
  return /^[0-9a-f]{8}$/.test(t) ? { ok: true, fingerprint: t } : { ok: false };
}

/**
 * W2: the backend's reject reason check: a string without NUL, trimmed, 5 to 500 code points.
 * @param {unknown} value @returns {{ ok: true, reason: string } | { ok: false }}
 */
export function checkRejectReason(value) {
  if (typeof value !== 'string' || value.includes('\u0000')) return { ok: false };
  const reason = value.trim();
  const n = Array.from(reason).length;
  return n >= REJECT_REASON_MIN && n <= REJECT_REASON_MAX ? { ok: true, reason } : { ok: false };
}

/**
 * W2: whether this session may decide the board's win now: win.declare (the main admin), and the win still pending.
 * @param {{ sessionStatus: string, sessionInfo: { actions?: readonly string[] } | null }} s
 * @param {{ round: { id: string, roundNumber: number, state: string }, detection: { status: string, cartelas: readonly { cartelaNumber: number }[] } | null } | null} board
 * @returns {{ kind: 'none' } | { kind: 'offer', roundId: string, roundNumber: number, cartelas: number[] }}
 */
export function decisionChoice(s, board) {
  if (s.sessionStatus !== 'signed_in' || board === null || board.detection === null) return { kind: 'none' };
  if (!(s.sessionInfo?.actions ?? []).includes('win.declare')) return { kind: 'none' };
  if (board.round.state !== 'win_pending' || board.detection.status !== 'pending') return { kind: 'none' };
  return { kind: 'offer', roundId: board.round.id, roundNumber: board.round.roundNumber, cartelas: board.detection.cartelas.map((c) => c.cartelaNumber) };
}

/** W2: the words for a refused decision: nothing was recorded by this request. Never holds a PIN or a fingerprint. @param {unknown} err */
export function decisionRefusalMessage(err) {
  const code = typeof err === 'object' && err !== null && typeof /** @type {{ code?: unknown }} */ (err).code === 'string' ? /** @type {{ code: string }} */ (err).code : 'unknown';
  if (code === 'fingerprint_mismatch') return 'Not recorded: a fingerprint does not match the stored card. Compare the paper card again; nothing was changed.';
  if (code === 'win_cards_mismatch') return 'Not recorded: enter the fingerprint of every candidate card, and only those.';
  if (code === 'win_already_decided') return 'Not recorded: this BINGO was already decided.';
  if (code === 'win_not_pending') return 'Not recorded: the round is no longer waiting for a decision.';
  if (code === 'pin_rejected') return 'Not recorded: the PIN is wrong.';
  if (code === 'pin_locked') return 'Not recorded: too many wrong PINs. Try again later.';
  if (code === 'pin_not_set') return 'Not recorded: this account has no PIN. Set one on the Account tab first.';
  if (code === 'main_admin_required' || code === 'not_authorized' || code === 'permission_denied') return 'Not recorded: only the main admin decides a BINGO.';
  if (code === 'invalid_input') return 'Not recorded: check the fingerprints or the reason and try again.';
  const text = err instanceof Error && err.message !== '' ? err.message : 'Something went wrong.';
  return `Not recorded: ${text}`;
}
export const TV_TEXT = 'The TV shows "Checking a possible BINGO": no cartela, no name, no sound.';

export const CARTELA_PROBLEM = Object.freeze({
  empty: 'Enter a cartela number or its printed code.',
  format: 'Enter a cartela number (1 to 400) or a printed code such as PB-007-3.',
});

/**
 * A cartela as typed: a number 1 to 400, or a printed code PB-ddd-d (any case). The check digit is the backend's to verify.
 * @param {unknown} text
 * @returns {{ ok: true, cartela: number | string } | { ok: false, code: 'empty' | 'format' }}
 */
export function checkCartelaInput(text) {
  const t = typeof text === 'string' ? text.trim() : '';
  if (t === '') return { ok: false, code: 'empty' };
  if (/^[0-9]{1,3}$/.test(t)) {
    const n = Number(t);
    return n >= 1 && n <= 400 ? { ok: true, cartela: n } : { ok: false, code: 'format' };
  }
  if (/^PB-[0-9]{3}-[0-9]$/.test(t.toUpperCase())) return { ok: true, cartela: t.toUpperCase() };
  return { ok: false, code: 'format' };
}

/**
 * What the card offers for the live round: nothing without a session or a live round; the check form when the session has
 * claim.check and the round can be checked; otherwise the board only.
 * @param {{ sessionStatus: string, sessionInfo: { actions?: readonly string[] } | null }} s
 * @param {{ round: { id: string, state: string } } | null} live
 * @returns {{ kind: 'none' } | { kind: 'check' | 'view', roundId: string }}
 */
export function claimChoice(s, live) {
  if (s.sessionStatus !== 'signed_in' || live === null) return { kind: 'none' };
  const may = (s.sessionInfo?.actions ?? []).includes('claim.check');
  if (!may) return { kind: 'none' }; // the board itself needs claim.check (the backend refuses it otherwise)
  return { kind: CLAIMABLE_STATES.includes(live.round.state) ? 'check' : 'view', roundId: live.round.id };
}

/**
 * The words for one check's answer, as the backend gave it.
 * @param {{ result: string, cartelaNumber: number, cartelaCode: string, drawCount: number, patterns: readonly string[] }} claim
 * @param {boolean} duplicate
 */
export function resultText(claim, duplicate) {
  const card = `Cartela ${claim.cartelaNumber} (${claim.cartelaCode})`;
  const at = `after ${claim.drawCount} ${claim.drawCount === 1 ? 'ball' : 'balls'}`;
  const again = duplicate ? ' Already checked at this draw count: the first answer is shown, nothing new was recorded.' : '';
  if (claim.result === 'candidate') return `${card} has a possible BINGO ${at} (${claim.patterns.join(', ')}). Waiting for the main admin.${again}`;
  if (claim.result === 'winner') return `${card} is a confirmed winner (${claim.patterns.join(', ')}).${again}`; // W2
  if (claim.result === 'not_won') return `${card} has not won ${at}.${again}`;
  if (claim.result === 'not_sold') return `${card} was not sold in this round.${again}`;
  if (claim.result === 'not_registered') return `${card} is not registered in the active deck.${again}`;
  return `${card}: unknown answer.${again}`;
}

/** The words for a refused check: nothing was recorded by this request. @param {unknown} err */
export function claimRefusalMessage(err) {
  const code = typeof err === 'object' && err !== null && typeof /** @type {{ code?: unknown }} */ (err).code === 'string' ? /** @type {{ code: string }} */ (err).code : 'unknown';
  if (code === 'round_not_claimable') return 'Not checked: the round is not drawing, paused, waiting for a decision or won.';
  if (code === 'round_not_found') return 'Not checked: the round no longer exists.';
  if (code === 'idempotency_conflict') return 'Not checked: this request was already used for another cartela. Check again.';
  if (code === 'invalid_input') return 'Not checked: the cartela is not a valid number or printed code.';
  if (code === 'forbidden' || code === 'permission_denied' || code === 'not_authorized') return 'Not checked: this account may not check claims.';
  const text = err instanceof Error && err.message !== '' ? err.message : 'Something went wrong.';
  return `Not checked: ${text}`;
}
