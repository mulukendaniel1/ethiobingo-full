// @ts-check
// Round control of the operator dashboard (Stage S3d-1): create a round, start, pause and resume it, and draw by hand. The only
// dashboard module that calls the round and draw write routes (test/dashboardPage.static). The backend decides every move,
// permission and ball on its locked round row; the rules.js hints only decide which buttons are enabled.
//   one lock   every round action shares the busy flag 'round-action': while one runs, a click on any round button sends
//              nothing. The flag is cleared only by the action whose store ticket is still the latest, so an answer that arrives
//              after a sign-out, an expiry or another sign-in (store reset) shows nothing and cannot clear a newer action's lock.
//   drawing    the count sent is the drawCount of the draw list as GET /rounds/:id/draws last returned it, for the live round,
//              and only while that list is confirmed. Every draw attempt, whatever its outcome, marks the list unconfirmed and
//              starts a new load of it; drawing stays off until that load (or a later one) succeeds. A load started before the
//              attempt can no longer commit (store tickets), so a count read before an attempt is never sent after it.
//              A draw is never retried: after a stale answer, a timeout or a lost connection the operator checks the reloaded
//              board, then draws again by hand. The backend refuses a repeated count as stale under the round row lock
//              (physicalbackend/src/services/drawService.ts, checkExpectedDrawCount in src/domain/draw.ts).
// The offered draw modes can be created (rules.js OFFERED_DRAW_MODES). No timer: nothing here draws by itself. P5-E: an auto round
// is never drawn by hand (drawState says why); only the server's scheduler draws it while autoDraw.js keeps a heartbeat going.
//   keyed      P5-D double entry: keyedBall gets the first entry the Round tab held (keyedEntry.js) and the second text, checks
//              both again here against the live round and its confirmed count, and sends both in one request (ball,
//              ballConfirm). It never compares them: the backend does, under the round row lock, and audits a mismatch. Nothing
//              of an entry is kept here or put in the store.

import { KEYED_TEXT, pairRequest } from './keyedEntry.js';
import { NOT_AVAILABLE, OFFERED_DRAW_MODES, drawKind, drawModeLabel, drawRequest, isAutoMode } from './rules.js';
import { newBusinessText } from './subscriptionRules.js';
import { withBusy } from './store.js';

/** @typedef {import('./store.js').DashboardState} DashboardState */
/** @typedef {import('./overviewView.js').OverviewData} OverviewData */
/** @typedef {OverviewData['overview']['liveRound']} LiveRound */
/** @typedef {{ sequence: number, ball: number, source: string, drawnBy: string, drawnAt: string }} Draw */
/** @typedef {{ roundId: string, drawCount: number, draws: readonly Draw[], confirmed: boolean }} DrawList */

export const ROUND_BUSY = 'round-action';
export const DRAWS_BUSY = 'draws';
export const ROUND_COMMAND_NAMES = Object.freeze(['start', 'pause', 'resume']);
const DONE = /** @type {Readonly<Record<string, string>>} */ ({ start: 'started', pause: 'paused', resume: 'resumed' });
const LABEL = /** @type {Readonly<Record<string, string>>} */ ({ create: 'Create round', start: 'Start', pause: 'Pause', resume: 'Resume', draw: 'Draw', draws: 'Drawn balls' });
const QUIET = new Set(['stale_session', 'cancelled', 'session_ended', 'no_session']); // already handled, or no longer relevant
const UNCERTAIN = new Set(['timeout', 'network', 'bad_response', 'server_error', 'http_error']); // the draw may have been recorded

/** @param {unknown} err */
const codeOf = (err) => (typeof err === 'object' && err !== null && typeof /** @type {{ code?: unknown }} */ (err).code === 'string' ? /** @type {{ code: string }} */ (err).code : 'unknown');
/** @param {unknown} err */
const textOf = (err) => (err instanceof Error ? err.message : 'Something went wrong.');
/** @param {unknown} err */
const reasonOf = (err) => {
  const d = typeof err === 'object' && err !== null ? /** @type {{ details?: unknown }} */ (err).details : undefined;
  return typeof d === 'object' && d !== null ? /** @type {{ reason?: unknown }} */ (d).reason : undefined;
};

/** The column letter of a ball, as physicalbackend/src/domain/draw.ts ballColumn: B 1-15, I 16-30, N 31-45, G 46-60, O 61-75. @param {unknown} ball */
export function ballLetter(ball) {
  if (!Number.isInteger(ball) || /** @type {number} */ (ball) < 1 || /** @type {number} */ (ball) > 75) return '?';
  return 'BINGO'[Math.floor((/** @type {number} */ (ball) - 1) / 15)] ?? '?';
}

/** The number typed from the ball machine: one or two digits, 1 to 75 (P5-D: the rule lives in keyedEntry.js). */
export { parseBall as parseKeyedBall } from './keyedEntry.js';

/** The live round of the last overview, or null. @param {DashboardState} s @returns {LiveRound} */
export function liveRoundOf(s) {
  const data = /** @type {OverviewData | null} */ (s.overview);
  return data === null ? null : data.overview.liveRound;
}

/** The draw list in the store, or null. @param {DashboardState} s @returns {DrawList | null} */
export function drawsOf(s) {
  return /** @type {DrawList | null} */ (s.draws);
}

// Why drawing is off. Shown under the draw button.
export const DRAW_HINT = Object.freeze({
  no_round: 'There is no live round.',
  not_drawing: 'Drawing begins after the round is started.',
  paused: 'Paused: resume the round to draw.',
  loading: 'Loading the drawn balls…',
  unconfirmed: 'Waiting for the drawn balls to reload before the next draw. If this does not clear, use Reload the board.',
  automatic: 'The server draws every ball of an automatic round; none is drawn by hand.',
});

/**
 * May the next ball be drawn now, and with which count? Only from a confirmed draw list of the live round while it is drawing.
 * @param {DashboardState} s
 * @returns {{ ok: true, roundId: string, expectedDrawCount: number, kind: 'next' | 'keyed' } | { ok: false, why: keyof typeof DRAW_HINT }}
 */
export function drawState(s) {
  const live = liveRoundOf(s);
  if (live === null) return { ok: false, why: 'no_round' };
  if (isAutoMode(live.round.drawMode)) return { ok: false, why: 'automatic' }; // P5-E: only the server draws
  if (live.round.state === 'paused') return { ok: false, why: 'paused' };
  if (live.round.state !== 'drawing') return { ok: false, why: 'not_drawing' };
  const d = drawsOf(s);
  if (d === null || d.roundId !== live.round.id) return { ok: false, why: 'loading' };
  if (!d.confirmed) return { ok: false, why: 'unconfirmed' };
  return { ok: true, roundId: live.round.id, expectedDrawCount: d.drawCount, kind: drawKind(live.round.drawMode) === 'keyed' ? 'keyed' : 'next' };
}

/**
 * The message for a failed round action, or null for an answer that is no longer relevant (already handled elsewhere).
 * @param {unknown} err @param {string} action  create, start, pause, resume, draw or draws
 * @returns {string | null}
 */
export function actionMessage(err, action) {
  const code = codeOf(err);
  if (QUIET.has(code)) return null;
  const label = LABEL[action] ?? 'Round';
  if (action === 'draw' && code === 'keyed_mismatch') return KEYED_TEXT.mismatch;
  if (action === 'draw' && code === 'stale') return 'Another draw was recorded first, so nothing was drawn. The board is reloading: check the last ball before drawing again.';
  if (action === 'draw' && UNCERTAIN.has(code)) return `The draw may or may not have been recorded: ${textOf(err)} The board is reloading: check the last ball before drawing again.`;
  if (code === 'transition_refused' && reasonOf(err) === 'no_sales') return 'Sell at least one cartela before starting the round.';
  const refused = newBusinessText(code); // B1: the account or subscription check refused a new round (403)
  if (refused !== null) return `Round not created: ${refused}`;
  if (code === 'commission_not_approved') return 'The main admin must approve the operator commission before a round can be created.';
  if (code === 'all_balls_drawn') return `All 75 balls have been drawn. ${NOT_AVAILABLE.ending} Once drawing has started, only a main admin may cancel.`;
  if (code === 'commitment_mismatch') return 'Drawing is stopped: the stored ball order failed its check. Contact the main admin.';
  if (code === 'writes_stopped' || code === 'unavailable' || code === 'database_unavailable') return `${label}: the server is not accepting changes right now. Try again shortly.`;
  return `${label}: ${textOf(err)}`;
}

/**
 * @param {{
 *   api: ReturnType<typeof import('./api.js').createApi>,
 *   store: ReturnType<typeof import('./store.js').createStore>,
 *   say: (kind: 'info' | 'success' | 'error', text: string, mask?: readonly string[], extra?: { retry?: () => void }) => void, // extra.retry: a failed load offers Retry (redesign UI-3)
 *   notAllowed: () => void,
 *   reloadOverview: () => Promise<unknown>,
 * }} deps
 */
export function makeRoundActions(deps) {
  const { api, store, say } = deps;

  /** @param {unknown} err @param {string} action @param {() => void} [retry] a failed read: Retry (redesign UI-3); never for a change */
  const report = (err, action, retry) => {
    if (codeOf(err) === 'not_operator') {
      deps.notAllowed(); // S3d-0: no longer on the allowlist
      return;
    }
    const m = actionMessage(err, action);
    if (m !== null) say('error', m, [], retry === undefined ? {} : { retry });
  };

  /** The draw list of the live round. A newer load replaces an older one; only a successful load confirms the list. */
  async function loadDraws() {
    const t = store.begin('draws');
    const live = liveRoundOf(store.get());
    store.update((s) => withBusy(s, DRAWS_BUSY, true));
    try {
      if (live === null) {
        store.commit(t, { draws: null });
        return;
      }
      const d = await api.draws(live.round.id, {});
      /** @type {DrawList} */ const list = { roundId: d.roundId, drawCount: d.drawCount, draws: d.draws, confirmed: true };
      store.commit(t, { draws: list });
    } catch (err) {
      if (store.isLatest(t)) report(err, 'draws', () => void loadDraws());
    } finally {
      if (store.isLatest(t)) store.update((s) => withBusy(s, DRAWS_BUSY, false));
    }
  }

  // After every draw attempt: the list is unconfirmed at once, then a new load starts (and makes every older load stale).
  const afterDraw = () => {
    store.update((s) => {
      const d = drawsOf(s);
      return d === null ? s : { ...s, draws: { ...d, confirmed: false } };
    });
    void loadDraws();
    void deps.reloadOverview();
  };

  const busy = () => store.get().busy[ROUND_BUSY] === true;

  /**
   * The one lock of every round action. Resolves to true when the work succeeded and its session is still the current one.
   * @param {string} action @param {(t: import('./store.js').Ticket) => Promise<void>} work
   */
  async function run(action, work) {
    if (store.get().sessionStatus !== 'signed_in' || busy()) return false;
    const t = store.begin(ROUND_BUSY);
    store.update((s) => withBusy(s, ROUND_BUSY, true));
    try {
      await work(t);
      return store.isLatest(t);
    } catch (err) {
      if (store.isLatest(t)) report(err, action);
      return false;
    } finally {
      if (store.isLatest(t)) store.update((s) => withBusy(s, ROUND_BUSY, false));
    }
  }

  /** @param {unknown} mode */
  function create(mode) {
    if (typeof mode !== 'string' || !OFFERED_DRAW_MODES.includes(mode)) return Promise.resolve(false);
    return run('create', async (t) => {
      try {
        const r = await api.createRound(mode, {});
        if (store.isLatest(t)) say('success', `Round ${r.roundNumber} created (${drawModeLabel(r.drawMode)}). Sell cartelas, then start it.`);
      } finally {
        if (store.isLatest(t)) void deps.reloadOverview();
      }
    });
  }

  /** start, pause or resume the live round. @param {unknown} name */
  function command(name) {
    const live = liveRoundOf(store.get());
    if (live === null || typeof name !== 'string' || !ROUND_COMMAND_NAMES.includes(name)) return Promise.resolve(false);
    const id = live.round.id;
    return run(name, async (t) => {
      try {
        const r = name === 'start' ? await api.startRound(id, {}) : name === 'pause' ? await api.pauseRound(id, {}) : await api.resumeRound(id, {});
        if (store.isLatest(t)) say('success', `Round ${r.roundNumber} ${DONE[name] ?? 'changed'}.`);
      } finally {
        if (store.isLatest(t)) void deps.reloadOverview();
      }
    });
  }

  /** @param {'next' | 'keyed'} kind @param {unknown} entry  keyed: { held, second } from the Round tab */
  function draw(kind, entry) {
    if (busy()) return Promise.resolve(false);
    const ds = drawState(store.get());
    if (!ds.ok || ds.kind !== kind) return Promise.resolve(false);
    let ball = 0;
    let ballConfirm = 0;
    if (kind === 'keyed') {
      const e = typeof entry === 'object' && entry !== null ? /** @type {{ held?: unknown, second?: unknown }} */ (entry) : {};
      const p = pairRequest(e.held, e.second, { roundId: ds.roundId, drawCount: ds.expectedDrawCount });
      if (!p.ok) {
        say('error', p.message);
        return Promise.resolve(false);
      }
      ball = p.ball;
      ballConfirm = p.ballConfirm;
    }
    const { expectedDrawCount } = drawRequest(ds.expectedDrawCount);
    return run('draw', async (t) => {
      try {
        const r = kind === 'keyed' ? await api.drawKeyed(ds.roundId, expectedDrawCount, ball, ballConfirm, {}) : await api.drawNext(ds.roundId, expectedDrawCount, {});
        if (store.isLatest(t)) say('success', `Ball ${ballLetter(r.draw.ball)} ${r.draw.ball} drawn (${r.drawCount} of 75).`);
      } finally {
        if (store.isLatest(t)) afterDraw(); // whatever the outcome; never a retry
      }
    });
  }

  return {
    loadDraws,
    create,
    command,
    /** The next ball of the server's committed order. */
    nextBall: () => draw('next', ''),
    /** The ball typed from the machine, twice (P5-D): { held, second }. Resolves to true when it was drawn. @param {unknown} entry */
    keyedBall: (entry) => draw('keyed', entry),
    /** Reload the board: the overview and the drawn balls. */
    reload() {
      void deps.reloadOverview();
      void loadDraws();
    },
  };
}
