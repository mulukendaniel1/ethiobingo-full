// @ts-check
// P5-E: the texts of automatic drawing on the Round tab (plan section 7). Pure functions, no I/O. The server decides every pause: the
// cause comes from GET /rounds/:id (its autoDraw block), the scheduler state from that block or a heartbeat answer, and the
// connection from the last heartbeat this dashboard sent (autoDraw.js). Nothing here decides anything; it only words it.
// The 30 seconds are the backend's HEARTBEAT_GRACE_MS (physicalbackend/src/services/autoDrawHeartbeats.ts; the tests check it).

import { formatSeconds } from './rules.js';

export const GRACE_SECONDS = 30;

// Why a paused automatic round is paused (src/routes/rounds.ts PauseCause).
const CAUSE_TEXT = Object.freeze(/** @type {Readonly<Record<string, string>>} */ ({
  auto_heartbeat_lost: `Paused automatically: no operator dashboard was connected for ${GRACE_SECONDS} seconds.`,
  auto_late_tick: 'Paused automatically: the server timer was delayed.',
  auto_slow_draw: 'Paused automatically: a ball took too long to record.',
  auto_draw_failed: 'Paused automatically: a ball could not be drawn.',
  restart: 'Paused: the server restarted.',
  operator: 'Paused by an operator.',
}));

export const AUTO_TEXT = Object.freeze({
  pausedUnknown: 'Paused. The reason is not known.',
  pausedReading: 'Paused. Reading the reason…',
  stopped: 'Automatic drawing stopped: pause and resume.',
  allDrawn: 'All 75 balls drawn.',
  drawing: 'The server is drawing the balls.',
  selling: 'The server starts drawing when the round is started.',
  connecting: 'Connecting…',
  connected: 'Connected',
  lost: `Connection lost: the round pauses ${GRACE_SECONDS} s after the last heartbeat`,
  noIntervalYet: 'The interval is fixed when the round starts.',
  readingInterval: 'Reading the interval…',
});

/** The text of a pause cause; an unknown or missing cause gets the generic text. @param {unknown} cause */
export function pauseCauseText(cause) {
  return typeof cause === 'string' && Object.hasOwn(CAUSE_TEXT, cause) ? /** @type {string} */ (CAUSE_TEXT[cause]) : AUTO_TEXT.pausedUnknown;
}

/** The scheduler state of a drawing round: stopped and all balls drawn have their own text; anything else is drawing. @param {unknown} state */
export function schedulerText(state) {
  if (state === 'stopped') return AUTO_TEXT.stopped;
  if (state === 'all_balls_drawn') return AUTO_TEXT.allDrawn;
  return AUTO_TEXT.drawing;
}

/** @param {unknown} connection */
export function connectionText(connection) {
  if (connection === 'connected') return AUTO_TEXT.connected;
  if (connection === 'lost') return AUTO_TEXT.lost;
  if (connection === 'connecting') return AUTO_TEXT.connecting;
  return '';
}

/**
 * The three lines of the automatic drawing panel.
 * @param {{ roundState: unknown, connection: unknown, block: { state: unknown, pauseCause: unknown, intervalMs: unknown } | null, current: boolean }} v
 *   block: the autoDraw block last read; current: it was read for this version of the round (a cause is shown only then)
 * @returns {{ interval: string, status: string, connection: string }}
 */
export function autoPanelText(v) {
  const ms = v.block?.intervalMs;
  const interval = Number.isSafeInteger(ms) && /** @type {number} */ (ms) > 0
    ? `The server draws a ball every ${formatSeconds(ms)} s.`
    : v.roundState === 'selling' ? AUTO_TEXT.noIntervalYet : v.block === null ? AUTO_TEXT.readingInterval : AUTO_TEXT.noIntervalYet;
  if (v.roundState === 'selling') return { interval, status: AUTO_TEXT.selling, connection: '' };
  if (v.roundState === 'paused') return { interval, status: v.current && v.block !== null ? pauseCauseText(v.block.pauseCause) : AUTO_TEXT.pausedReading, connection: '' };
  if (v.roundState === 'drawing') return { interval, status: schedulerText(v.block?.state), connection: connectionText(v.connection) };
  return { interval, status: '', connection: '' };
}
