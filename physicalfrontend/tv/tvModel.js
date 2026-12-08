// @ts-check
// The TV display state (Stage 4K-b). Pure functions, no DOM, no network.
// The server sends the TV only public game state (projectForTv): the round (id, state, draw mode, drawn count) and the drawn balls.
// This model keeps only what the screen shows: the round id and state, and the drawn balls in draw order. Anything else in an
// event is ignored, so a field the server might add later never reaches the screen.
//   game.snapshot   replaces everything
//   round.*         sets the round and its state; another round id starts a new, empty board
//   win.detected    (W1e) the same as a round event: the round is win_pending, "Checking a possible BINGO". The server sends the
//                   TV no cartela, name or pattern (projectForTv), and nothing plays (tvAudio.js: only a drawing round announces)
//   draw.number     adds a ball of the current round; a repeat is ignored; a missing ball asks for a fresh snapshot (resync)
//   win.determined  (P5-I) the main admin confirmed the win: the round is won and its winners are the confirmed cartela numbers.
//                   Only this event and the snapshot of a won round name winners; a detection (pending), a rejection, a close
//                   and every other round event clear them, so a pending or rejected claim is never shown as a winner.
//                   Owner decision D1 (2026-12-08): with each winner's winning patterns (winnerPatterns, in the order of the
//                   winners), shown by name; never a player name. Patterns that are not valid are not shown; the winners still are.
//   win.rejected, round.closed  (P5-I) round events: cancelled, settled
// Events at or below the last id seen are ignored, so a replayed event can never count twice.

/** @typedef {{ readonly lastId: number, readonly roundId: string | null, readonly state: string | null, readonly drawn: readonly number[], readonly winners: readonly number[], readonly winnerPatterns: readonly (readonly string[])[], readonly resync: boolean }} TvState */
/** @typedef {{ readonly id: number | null, readonly type: string, readonly data: unknown }} TvMessage */
/** @typedef {{ readonly number: number, readonly label: string }} Ball */
/** @typedef {{ readonly statusKey: string, readonly status: string, readonly current: Ball | null, readonly previous: readonly Ball[], readonly drawn: ReadonlySet<number>, readonly count: number, readonly winners: readonly number[], readonly winnerLine: string }} TvView */

/** The board: five rows of fifteen. @type {ReadonlyArray<readonly [string, number]>} */
export const COLUMNS = Object.freeze([
  /** @type {const} */ (['B', 1]),
  /** @type {const} */ (['I', 16]),
  /** @type {const} */ (['N', 31]),
  /** @type {const} */ (['G', 46]),
  /** @type {const} */ (['O', 61]),
]);
export const PREVIOUS_COUNT = 5; // the balls before the current one, most recent first

const STATES = new Set(['selling', 'drawing', 'paused', 'win_pending', 'won', 'settled', 'cancelled']);
const ROUND_TYPES = new Set(['round.created', 'round.started', 'round.paused', 'round.resumed', 'round.cancelled', 'win.detected', 'win.rejected', 'round.closed']); // P5-I: the last two
const CARTELA_MAX = 400; // the highest cartela number (physicalbackend src/domain/cartela.ts)
const ROUND_ID = /^[A-Za-z0-9_.:-]{1,64}$/;
// D1: the 13 winning patterns by name (physicalbackend src/domain/patterns.ts PATTERNS).
export const PATTERN_LABELS = Object.freeze(/** @type {Record<string, string>} */ ({
  row1: 'Row 1', row2: 'Row 2', row3: 'Row 3', row4: 'Row 4', row5: 'Row 5',
  colB: 'Column B', colI: 'Column I', colN: 'Column N', colG: 'Column G', colO: 'Column O',
  diag1: 'Diagonal top-left to bottom-right', diag2: 'Diagonal top-right to bottom-left', corners: 'Four corners',
}));

/** @type {Readonly<Record<string, string>>} */
export const STATUS_TEXT = Object.freeze({
  none: 'Waiting for the next round',
  selling: 'Selling cartelas',
  drawing: 'Drawing',
  paused: 'Paused',
  win_pending: 'Checking a possible BINGO', // W1e (approved P5-I wording): no name, no card number, no sound
  won: 'Bingo!',
  settled: 'Round finished',
  cancelled: 'Round cancelled',
});

/** @param {unknown} v @returns {v is number} */
export function isBall(v) {
  return typeof v === 'number' && Number.isInteger(v) && v >= 1 && v <= 75;
}

/** @param {number} n */
export function labelOf(n) {
  if (!isBall(n)) throw new RangeError('not a ball');
  return `${COLUMNS[Math.floor((n - 1) / 15)]?.[0]}-${n}`;
}

/** @returns {TvState} */
export function initialState() {
  return { lastId: 0, roundId: null, state: null, drawn: [], winners: [], winnerPatterns: [], resync: false };
}

/** @param {unknown} v @returns {Record<string, unknown> | null} */
function record(v) {
  return typeof v === 'object' && v !== null && !Array.isArray(v) ? /** @type {Record<string, unknown>} */ (v) : null;
}

/** @param {unknown} v @returns {v is string} */
const isRoundId = (v) => typeof v === 'string' && ROUND_ID.test(v);
/** @param {unknown} v @returns {v is string} */
const isState = (v) => typeof v === 'string' && STATES.has(v);
/**
 * P5-I: the confirmed winning cartela numbers: one to 400 of them, ascending, each once. Anything else is not shown (null).
 * @param {unknown} v @returns {number[] | null}
 */
function winnersOf(v) {
  if (!Array.isArray(v) || v.length === 0 || v.length > CARTELA_MAX) return null;
  for (let i = 0; i < v.length; i += 1) {
    const n = v[i];
    if (typeof n !== 'number' || !Number.isInteger(n) || n < 1 || n > CARTELA_MAX || (i > 0 && n <= v[i - 1])) return null;
  }
  return [.../** @type {number[]} */ (v)];
}

/**
 * D1: one list per winner, each 1 to 13 distinct known pattern ids. Anything else is not shown ([]).
 * @param {unknown} v @param {readonly number[]} winners @returns {string[][]}
 */
function patternsOf(v, winners) {
  if (!Array.isArray(v) || winners.length === 0 || v.length !== winners.length) return [];
  for (const l of v) {
    if (!Array.isArray(l) || l.length === 0 || new Set(l).size !== l.length || !l.every((p) => typeof p === 'string' && Object.hasOwn(PATTERN_LABELS, p))) return [];
  }
  return v.map((l) => [.../** @type {string[]} */ (l)]);
}

/**
 * @param {TvState} s
 * @param {TvMessage} msg
 * @returns {TvState}
 */
export function apply(s, msg) {
  const snapshot = msg.type === 'game.snapshot';
  if (msg.id !== null && !Number.isSafeInteger(msg.id)) return s;
  if (!snapshot && msg.id !== null && msg.id <= s.lastId) return s;
  // A snapshot always replaces the state, even at an id already seen (a resync reconnect can return the same high-water mark).
  const next = (/** @type {Partial<TvState>} */ change) => ({ ...s, ...change, lastId: msg.id ?? (snapshot ? 0 : s.lastId) });
  const d = record(msg.data);
  if (d === null) return snapshot ? next({ resync: true }) : next({});

  if (snapshot) {
    if (d['round'] === null) return next({ roundId: null, state: null, drawn: [], winners: [], winnerPatterns: [], resync: false });
    const r = record(d['round']);
    const balls = d['drawnNumbers'];
    if (r === null || !isRoundId(r['roundId']) || !isState(r['state']) || !Array.isArray(balls) || balls.length > 75) return next({ resync: true });
    if (!balls.every(isBall) || new Set(balls).size !== balls.length) return next({ resync: true });
    // P5-I: winners only for a won round, as the server sent them; never for any other state.
    const winners = r['state'] === 'won' ? winnersOf(d['winners']) ?? [] : [];
    return next({ roundId: r['roundId'], state: r['state'], drawn: [...balls], winners, winnerPatterns: patternsOf(d['winnerPatterns'], winners), resync: false });
  }

  if (msg.type === 'win.determined') {
    // P5-I: the main admin's confirmation. A round we never saw: ask for a snapshot (it holds the balls and the winners).
    if (!isRoundId(d['roundId']) || d['state'] !== 'won') return next({});
    const winners = winnersOf(d['winners']);
    const winnerPatterns = patternsOf(d['winnerPatterns'], winners ?? []);
    if (d['roundId'] !== s.roundId) return next({ roundId: d['roundId'], state: 'won', drawn: [], winners: winners ?? [], winnerPatterns, resync: true });
    return next({ state: 'won', winners: winners ?? [], winnerPatterns, resync: winners === null ? true : s.resync });
  }

  if (ROUND_TYPES.has(msg.type)) {
    if (!isRoundId(d['roundId']) || !isState(d['state'])) return next({});
    if (d['roundId'] !== s.roundId) return next({ roundId: d['roundId'], state: d['state'], drawn: [], winners: [], winnerPatterns: [] });
    return next({ state: d['state'], winners: [], winnerPatterns: [] }); // P5-I: only a confirmation names winners
  }

  if (msg.type === 'draw.number') {
    const n = d['number'];
    const order = d['order'];
    if (!isRoundId(d['roundId']) || !isBall(n) || typeof order !== 'number' || !Number.isInteger(order) || order < 1) return next({});
    if (d['roundId'] !== s.roundId) return next(s.roundId === null ? { resync: true } : {}); // a draw of a round we never saw: resync
    if (s.drawn.includes(n)) return next({});
    if (order !== s.drawn.length + 1) return next({ resync: true }); // a ball is missing: never guess, get a snapshot
    return next({ drawn: [...s.drawn, n] });
  }

  return next({}); // not a TV event: only the id moves
}

/** @param {TvState} s @returns {TvView} */
export function view(s) {
  const statusKey = s.state ?? 'none';
  const ball = (/** @type {number} */ n) => ({ number: n, label: labelOf(n) });
  const last = s.drawn.at(-1);
  return {
    statusKey,
    status: STATUS_TEXT[statusKey] ?? STATUS_TEXT['none'] ?? '',
    current: last === undefined ? null : ball(last),
    previous: s.drawn.slice(-1 - PREVIOUS_COUNT, -1).reverse().map(ball),
    drawn: new Set(s.drawn),
    count: s.drawn.length,
    winners: s.state === 'won' ? s.winners : [],
    winnerLine: s.state === 'won' ? winnerText(s.winners, s.winnerPatterns) : '',
  };
}

/**
 * P5-I: the words under the status once the win is confirmed: the cartela numbers, and (owner decision D1) each one's winning
 * patterns by name when they came with them. Never a player name.
 * @param {readonly number[]} w @param {readonly (readonly string[])[]} [p] in the order of w; [] when not known
 */
export function winnerText(w, p = []) {
  if (w.length === 0) return '';
  const items = w.map((n, i) => (p.length === w.length ? `${n} (${(p[i] ?? []).map((id) => PATTERN_LABELS[id] ?? id).join(', ')})` : String(n)));
  return w.length === 1 ? `Winning cartela ${items[0]}` : `Winning cartelas ${items.slice(0, -1).join(', ')} and ${items.at(-1)}`;
}
