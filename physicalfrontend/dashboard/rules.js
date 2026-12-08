// @ts-check
// Display rules of the operator dashboard (Stage S3a). Pure functions, no I/O.
// HINTS ONLY. Which buttons are enabled is a convenience: the backend decides every move, permission and PIN again on its locked
// rows and the dashboard shows its refusal. The tables below are copies of physicalbackend/src/domain/roundStateMachine.ts and
// permissions.ts; test/rules.test.js imports those files read-only and checks every state, command and role against them, so a
// copy that drifts fails the tests.
// Not offered, because the backend has no route for them (docs: "Not available in this version"): winner declaration,
// settlement and payout, and sale voiding. No timer draws anything in the browser.
// P5-E: automatic drawing is offered. The server's scheduler draws every ball of an auto round while an operator dashboard is
// connected (autoDraw.js sends its heartbeats); the dashboard never draws on an auto round.

export const ROUND_STATES = Object.freeze(['selling', 'drawing', 'paused', 'win_pending', 'won', 'settled', 'cancelled']); // W1e: win_pending
export const OPERATOR_COMMANDS = Object.freeze(['start', 'pause', 'resume', 'cancel']);

/** @type {Readonly<Record<string, Readonly<Record<string, string>>>>} */
const TRANSITIONS = Object.freeze({
  start: Object.freeze({ selling: 'drawing' }),
  pause: Object.freeze({ drawing: 'paused' }),
  resume: Object.freeze({ paused: 'drawing' }),
  cancel: Object.freeze({ selling: 'cancelled', drawing: 'cancelled', paused: 'cancelled' }),
});

// The draw modes the create form offers (P5-E: automatic drawing too, the server draws).
export const OFFERED_DRAW_MODES = Object.freeze(['manual-server', 'manual-keyed', 'auto']);

/** Is this the automatic draw mode? The one place the dashboard names it. @param {unknown} mode */
export const isAutoMode = (mode) => mode === 'auto';

/** 4000 -> "4", 2500 -> "2.5": whole milliseconds as seconds. Anything but a whole number from 0 -> "—". @param {unknown} ms */
export function formatSeconds(ms) {
  if (!Number.isSafeInteger(ms) || /** @type {number} */ (ms) < 0) return '—';
  return String(/** @type {number} */ (ms) / 1000);
}

/**
 * The draw mode as the operator reads it. The automatic interval is fixed when the round starts, so it is named only when the
 * caller knows it (the Round tab, from GET /rounds/:id or a heartbeat answer); history, the overview and the create buttons omit it.
 * @param {unknown} mode @param {unknown} [intervalMs]
 */
export function drawModeLabel(mode, intervalMs) {
  if (mode === 'manual-server') return 'Manual (server draws)';
  if (mode === 'manual-keyed') return 'Manual (ball machine, keyed)';
  if (isAutoMode(mode)) {
    const every = Number.isSafeInteger(intervalMs) && /** @type {number} */ (intervalMs) > 0 ? ` every ${formatSeconds(intervalMs)} s` : '';
    return `Automatic: the server draws${every} while an operator dashboard is connected`;
  }
  return 'Unknown draw mode';
}

/**
 * Which draw request a round takes: the next ball of the server order, a ball keyed from the machine, or none at all (auto: only
 * the server's scheduler draws). @param {unknown} mode @returns {'next' | 'keyed' | 'auto'}
 */
export function drawKind(mode) {
  if (isAutoMode(mode)) return 'auto';
  return mode === 'manual-keyed' ? 'keyed' : 'next';
}

/** @param {unknown} state */
export const canSell = (state) => state === 'selling';
/** @param {unknown} state */
export const canDraw = (state) => state === 'drawing';

/**
 * Would the backend's state machine allow this command now? (nextState(...).ok)
 * @param {unknown} state @param {string} command @param {{ soldCount: number }} ctx
 */
export function commandAllowed(state, command, ctx) {
  const to = typeof state === 'string' ? TRANSITIONS[command]?.[state] : undefined;
  if (to === undefined) return false;
  return command !== 'start' || (Number.isInteger(ctx.soldCount) && ctx.soldCount >= 1);
}

/**
 * Who may cancel in this state (permissions.ts decideCancel): any role before the first draw; only a main admin while drawing or
 * paused; nobody after. The PIN is always asked.
 * @param {unknown} role @param {unknown} state
 */
export function cancelPermitted(role, state) {
  if (role !== 'operator' && role !== 'main_admin') return false;
  if (state === 'selling') return true;
  if (state === 'drawing' || state === 'paused') return role === 'main_admin';
  return false;
}

/**
 * Button hints for the live round. actions is the list GET /session returned (the backend's actionsFor(role)).
 * @param {{ state: unknown, drawMode?: unknown } | null} round
 * @param {{ soldCount: number, role: unknown, actions: readonly string[] }} ctx
 */
export function roundButtons(round, ctx) {
  const has = (/** @type {string} */ a) => ctx.actions.includes(a);
  const s = round?.state;
  return {
    create: round === null && has('round.create'),
    start: round !== null && has('round.start') && commandAllowed(s, 'start', ctx),
    pause: round !== null && has('round.pause') && commandAllowed(s, 'pause', ctx),
    resume: round !== null && has('round.resume') && commandAllowed(s, 'resume', ctx),
    cancel: round !== null && has('round.cancel') && commandAllowed(s, 'cancel', ctx) && cancelPermitted(ctx.role, s),
    sell: round !== null && has('cartela.sell') && canSell(s),
    draw: round !== null && has('draw.manual') && canDraw(s) && !isAutoMode(round.drawMode), // auto: never by hand
  };
}

/** The body of a draw request: the drawn count the operator saw, so a second click or another operator's draw is refused (stale). @param {unknown} drawCount */
export function drawRequest(drawCount) {
  if (!Number.isInteger(drawCount) || /** @type {number} */ (drawCount) < 0) throw new RangeError('drawCount must be a whole number');
  return { expectedDrawCount: /** @type {number} */ (drawCount) };
}

/**
 * A clientRequestId for one sale attempt: 32 hex characters (the backend accepts 8 to 64 of A-Z a-z 0-9 _ -). Made once per
 * attempt and kept until a definitive answer, so a retry replays the original sale instead of selling twice.
 * @param {(bytes: Uint8Array) => Uint8Array} [fill]
 */
export function newClientRequestId(fill = (b) => globalThis.crypto.getRandomValues(b)) {
  const bytes = fill(new Uint8Array(16));
  return Array.from(bytes, (x) => x.toString(16).padStart(2, '0')).join('');
}

/** 1000 santim -> "10.00 ETB"; 123456 -> "1,234.56 ETB". Anything but a safe whole number -> "—". @param {unknown} santim */
export function formatEtb(santim) {
  if (!Number.isSafeInteger(santim)) return '—';
  const n = /** @type {number} */ (santim);
  const abs = Math.abs(n);
  const birr = String(Math.floor(abs / 100)).replace(/\B(?=(\d{3})+(?!\d))/g, ',');
  const cents = String(abs % 100).padStart(2, '0');
  return `${n < 0 ? '-' : ''}${birr}.${cents} ETB`;
}

// What this version cannot do, shown as plain text where the operator would look for it. No button stands in for any of them.
// P5-E (D1): autoDraw is kept because overviewView.js (unchanged) shows it; it now states how automatic drawing works.
export const NOT_AVAILABLE = Object.freeze({
  autoDraw: 'Automatic drawing: the server draws while an operator dashboard is connected, and pauses 30 s after the last heartbeat.',
  winner: 'Winner declaration is not available in this version.',
  settlement: 'Round settlement and payout are not available in this version.',
  voids: 'Voiding a sale is not available in this version.',
  ending: 'In this version a round ends only by cancelling it.',
});
