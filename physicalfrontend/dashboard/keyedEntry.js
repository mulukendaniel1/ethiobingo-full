// @ts-check
// The keyed double entry of the dashboard (P5-D): the rules for the ball typed twice from the physical ball machine. Plain functions
// and texts only: no DOM, no requests, no storage. The first entry is held by the Round tab in page memory (roundView.js), never in
// the store, web storage, a URL, a cookie or a log, and is gone after a page reload. It is bound to the round and the draw count it
// was typed for; any change of either drops it. Both entries go to the backend in one request (ball, ballConfirm); the dashboard
// never compares them, so every mismatch reaches the backend, which compares them under the round row lock and audits it
// (physicalbackend/src/services/drawService.ts, step 4a).

export const KEYED_TEXT = Object.freeze({
  first: 'Type the number shown by the ball machine, then Next.',
  second: 'Read the ball again and type the same number, then Record ball.',
  held: 'First entry held (hidden). Enter the same number again:',
  dropped: 'Another ball was recorded or the round changed, so the first entry was cleared. Enter the ball again.',
  mismatch: 'The two entries were different, so nothing was recorded. Read the ball again and enter it twice.',
  notHeld: 'Enter the ball number first.',
});

/** @typedef {Readonly<{ ball: number, roundId: string, drawCount: number }>} HeldEntry */
/** @typedef {{ readonly roundId: string, readonly drawCount: number }} KeyedTarget  the live round and its confirmed draw count */

/**
 * The number typed from the ball machine: one or two digits, 1 to 75. A hint only; the backend checks it again.
 * @param {unknown} text @returns {{ ok: true, ball: number } | { ok: false, message: string }}
 */
export function parseBall(text) {
  const t = typeof text === 'string' ? text.trim() : '';
  if (!/^[0-9]{1,2}$/.test(t)) return { ok: false, message: 'Enter the number shown by the ball machine: a whole number from 1 to 75.' };
  const ball = Number(t);
  if (ball < 1 || ball > 75) return { ok: false, message: 'The ball number must be from 1 to 75.' };
  return { ok: true, ball };
}

/**
 * The first entry, held for this round and draw count. Nothing is sent.
 * @param {unknown} text @param {KeyedTarget} target
 * @returns {{ ok: true, held: HeldEntry } | { ok: false, message: string }}
 */
export function firstEntry(text, target) {
  const p = parseBall(text);
  if (!p.ok) return p;
  return { ok: true, held: Object.freeze({ ball: p.ball, roundId: target.roundId, drawCount: target.drawCount }) };
}

/** A held entry made by firstEntry. @param {unknown} v @returns {v is HeldEntry} */
export function isHeld(v) {
  if (typeof v !== 'object' || v === null || !Object.isFrozen(v)) return false;
  const h = /** @type {Record<string, unknown>} */ (v);
  return Object.keys(h).sort().join(',') === 'ball,drawCount,roundId' && parseBall(String(h['ball'])).ok && Number.isInteger(h['ball'])
    && typeof h['roundId'] === 'string' && Number.isInteger(h['drawCount']);
}

/** Is the held entry still for this round and this draw count? @param {unknown} held @param {KeyedTarget | null} target */
export function stillValid(held, target) {
  return isHeld(held) && target !== null && held.roundId === target.roundId && held.drawCount === target.drawCount;
}

/**
 * The request body values of a pair: the held first entry and the second text. The two are NOT compared here.
 * @param {unknown} held @param {unknown} secondText @param {KeyedTarget | null} target
 * @returns {{ ok: true, ball: number, ballConfirm: number } | { ok: false, message: string }}
 */
export function pairRequest(held, secondText, target) {
  if (!isHeld(held)) return { ok: false, message: KEYED_TEXT.notHeld };
  if (!stillValid(held, target)) return { ok: false, message: KEYED_TEXT.dropped };
  const p = parseBall(secondText);
  if (!p.ok) return p;
  return { ok: true, ball: held.ball, ballConfirm: p.ball };
}
