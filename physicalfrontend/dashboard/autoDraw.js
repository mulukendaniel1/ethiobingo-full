// @ts-check
// P5-E: the automatic drawing controller of the operator dashboard (plan section 7). The server's scheduler draws every ball of an auto
// round, and only while an operator dashboard is connected: this module is that connection. Its only timer is the one retry of a
// failed status read (below). It
// owns at most one heartbeat worker (heartbeatWorker.js), which says 'beat' every 5 s; each beat sends at most one heartbeat
// request (api.autoHeartbeat), never a second while one is waiting. The worker gets nothing from the page: no token, no message.
//   runs     only while signed in, the account has draw.auto, and the live round is an auto round in drawing. A round change, a
//            pause or the end of drawing terminates the worker; stop() terminates it on sign-out (before POST /logout) and on
//            pagehide, and nothing starts again until allow().
//   answers  200: the scheduler state is shown, Connected. 409 or 404: the round no longer draws for this dashboard; the worker
//            stops, the round is read once (api.roundStatus: the pause cause) and the board reloads. The same version of the round
//            never starts a worker again; a resume (a new version) does. 401: api.js has already ended the session. 429: ignored.
//            Anything else (no answer, a timeout, a server error): Connection lost, and the beats go on.
//   status   one GET /rounds/:id per version of a drawing or paused auto round (the interval, the scheduler state, the cause).
//            At most one read is waiting at a time, whichever path started it (a version seen on the board, or a refused
//            heartbeat), so the two can never race into a second read of the same version. A read that succeeds covers the version
//            it was asked for and the version it answered. A read that fails covers nothing: one retry timer reads the version
//            shown again after 5 s, doubled after each further failure of the same version up to 60 s, even if the board and the
//            heartbeats are quiet; nothing reads that version before its timer has fired. Another version of the round on the
//            board cancels the timer at once; a stop (sign-out, expiry, pagehide), another round or no auto round cancels it
//            and forgets all of it.
// The panel reads view(); every change calls onChange. Nothing here is put in the store, and nothing here draws.

import { liveRoundOf } from './roundActions.js';
import { isAutoMode } from './rules.js';

export const HEARTBEAT_WORKER_URL = 'heartbeatWorker.js';
export const STATUS_RETRY_FIRST_MS = 5_000; // after a failed status read
export const STATUS_RETRY_MAX_MS = 60_000;

/** @typedef {import('./store.js').DashboardState} DashboardState */
/** @typedef {{ terminate(): void }} BeatWorker */
/** @typedef {(onMessage: (data: unknown) => void) => BeatWorker} WorkerFactory */
/** @typedef {{ set(fn: () => void, ms: number): unknown, clear(handle: unknown): void }} RetryTimer */
/** @typedef {{ state: string, reason: string | null, pauseCause: string | null, intervalMs: number | null, graceMs: number }} AutoBlock */
/**
 * @typedef {object} AutoView
 * @property {string} roundId
 * @property {'connecting' | 'connected' | 'lost' | null} connection  null: no worker runs
 * @property {AutoBlock | null} block  the autoDraw block last read or answered for this round
 * @property {number | null} blockVersion  the round version the block belongs to
 */

/** The real worker. The page sends it nothing; only 'beat' is passed on. @type {WorkerFactory} */
const realWorker = (onMessage) => {
  const w = new Worker(HEARTBEAT_WORKER_URL);
  w.addEventListener('message', (e) => onMessage(e.data));
  return { terminate: () => w.terminate() };
};

/** The real retry timer. @type {RetryTimer} */
const realTimer = {
  set: (fn, ms) => setTimeout(fn, ms),
  clear: (handle) => clearTimeout(/** @type {ReturnType<typeof setTimeout>} */ (handle)),
};

/** @param {unknown} err */
const statusOf = (err) => (typeof err === 'object' && err !== null && typeof /** @type {{ status?: unknown }} */ (err).status === 'number' ? /** @type {{ status: number }} */ (err).status : 0);
/** @param {unknown} err */
const codeOf = (err) => (typeof err === 'object' && err !== null && typeof /** @type {{ code?: unknown }} */ (err).code === 'string' ? /** @type {{ code: string }} */ (err).code : 'unknown');
const QUIET = new Set(['stale_session', 'cancelled', 'no_session', 'session_ended']); // already handled, or no longer relevant

/**
 * @param {{
 *   api: Pick<ReturnType<typeof import('./api.js').createApi>, 'autoHeartbeat' | 'roundStatus'>,
 *   onChange: () => void,
 *   reloadOverview: () => Promise<unknown>,
 *   createWorker?: WorkerFactory,
 *   timer?: RetryTimer,
 * }} deps
 */
export function createAutoDrawControl(deps) {
  const createWorker = deps.createWorker ?? realWorker;
  const timer = deps.timer ?? realTimer;
  let enabled = true;
  let epoch = 0; // a stop or another round: answers of the old one are dropped
  /** @type {AutoView | null} */ let view = null;
  /** @type {{ w: BeatWorker, roundId: string, version: number } | null} */ let running = null;
  let inFlight = false;
  /** @type {string | null} */ let halted = null; // `${id}:${version}` refused by the server: no worker again for it
  /** @type {Set<string>} */ let resolved = new Set(); // `${id}:${version}` of the round shown, read successfully
  /** @type {{ roundId: string } | null} */ let reading = null; // the one status read waiting, if any
  /** @type {{ key: string, delayMs: number, due: boolean, handle: unknown } | null} */ let failed = null; // the last failed read and its retry
  /** @type {DashboardState | null} */ let lastState = null; // what the board showed at the last sync

  const changed = () => deps.onChange();
  /** Reads the status of a version again only after its retry timer has fired. @param {string} key */
  const mayRead = (key) => reading === null && !resolved.has(key) && !(failed !== null && failed.key === key && !failed.due);
  const cancelRetry = () => {
    if (failed !== null && !failed.due) timer.clear(failed.handle);
  };
  /** Resets everything about status reads, and cancels the retry: another round, no auto round, or a stop. */
  const forgetReads = () => {
    cancelRetry();
    resolved = new Set();
    reading = null;
    failed = null;
  };

  const stopWorker = () => {
    if (running === null) return;
    running.w.terminate();
    running = null;
    inFlight = false;
    if (view !== null) view = { ...view, connection: null };
  };

  /**
   * One GET /rounds/:id, the only one waiting. The answer counts only for the round still shown, in the same epoch.
   * @param {string} roundId @param {string} key  the version it is asked for (after a refused heartbeat: the refused one)
   */
  const readStatus = (roundId, key) => {
    const e = epoch;
    const mine = { roundId };
    reading = mine;
    deps.api.roundStatus(roundId, {}).then((r) => {
      if (e !== epoch || reading !== mine) return;
      reading = null;
      cancelRetry();
      failed = null;
      resolved.add(key); // the version asked for, and the one answered: a board that shows either is not read again
      resolved.add(`${r.round.id}:${r.round.version}`);
      if (view !== null && view.roundId === roundId && r.autoDraw !== null) {
        view = { ...view, block: r.autoDraw, blockVersion: r.round.version };
        changed();
      }
      if (lastState !== null) sync(lastState); // the board may have moved on to a version not covered yet
    }, () => {
      if (e !== epoch || reading !== mine) return;
      reading = null; // not covered: read again by the retry timer, after a growing wait (a 401 has already ended the session, api.js)
      const delayMs = failed !== null && failed.key === key ? Math.min(failed.delayMs * 2, STATUS_RETRY_MAX_MS) : STATUS_RETRY_FIRST_MS;
      cancelRetry(); // one retry timer at most
      const retry = { key, delayMs, due: false, handle: /** @type {unknown} */ (null) };
      retry.handle = timer.set(() => {
        if (failed !== retry) return;
        retry.due = true;
        if (lastState !== null) sync(lastState); // the version still shown is read again, once
      }, delayMs);
      failed = retry;
      if (lastState !== null) sync(lastState); // a newer version is not held back by this one's wait
    });
  };

  /** @param {BeatWorker} w */
  const beat = (w) => {
    const run = running;
    if (run === null || run.w !== w || inFlight) return; // at most one heartbeat waiting
    inFlight = true;
    deps.api.autoHeartbeat(run.roundId, {}).then((r) => {
      if (running !== run || view === null) return;
      view = { ...view, connection: 'connected', block: r.autoDraw, blockVersion: run.version };
      changed();
      if (lastState !== null) sync(lastState); // a version not read yet may be shown (a failed one waits for its timer)
    }, (err) => {
      if (running !== run || view === null) return;
      const status = statusOf(err);
      const code = codeOf(err);
      if (status === 409 || status === 404) {
        halted = `${run.roundId}:${run.version}`;
        stopWorker();
        if (reading === null) readStatus(run.roundId, halted); // one read waiting at most: a board reload cannot add a second
        void deps.reloadOverview();
      } else if (status === 401 || QUIET.has(code)) {
        stopWorker(); // the session is over (api.js has reported it); nothing more is sent
      } else if (status === 429) {
        return; // too soon after another heartbeat of this session: the round is kept anyway
      } else {
        view = { ...view, connection: 'lost' };
      }
      changed();
    }).finally(() => {
      if (running === run) inFlight = false;
    });
  };

  /** Follows the store: starts, keeps or ends the worker for the live round. @param {DashboardState} s */
  function sync(s) {
    lastState = s;
    if (!enabled) return;
    const live = s.sessionStatus === 'signed_in' ? liveRoundOf(s) : null;
    const r = live === null ? null : live.round;
    if (r === null || !isAutoMode(r.drawMode)) {
      if (running === null && view === null) return;
      epoch += 1;
      stopWorker();
      view = null;
      forgetReads();
      changed();
      return;
    }
    let touched = false;
    if (view === null || view.roundId !== r.id) {
      epoch += 1;
      stopWorker();
      view = { roundId: r.id, connection: null, block: null, blockVersion: null };
      forgetReads();
      touched = true;
    }
    const key = `${r.id}:${r.version}`;
    if (failed !== null && failed.key !== key) {
      cancelRetry(); // another version is shown: the old version's retry ends now (a read already waiting is kept)
      failed = null;
    }
    const want = r.state === 'drawing' && halted !== key && (s.sessionInfo?.actions ?? []).includes('draw.auto');
    if (running !== null && (!want || running.version !== r.version)) {
      stopWorker();
      touched = true;
    }
    if (want && running === null) {
      /** @type {{ w: BeatWorker, roundId: string, version: number }} */ const run = { w: { terminate: () => undefined }, roundId: r.id, version: r.version };
      running = run;
      run.w = createWorker((data) => {
        if (data === 'beat') beat(run.w);
      });
      view = { ...view, connection: 'connecting' };
      touched = true;
    }
    if ((r.state === 'drawing' || r.state === 'paused') && halted !== key && mayRead(key)) readStatus(r.id, key);
    if (touched) changed();
  }

  return {
    sync,
    /** What the panel shows, or null when no auto round is live. @returns {AutoView | null} */
    view: () => view,
    /** Sign-out, expiry, pagehide: the worker ends at once and nothing starts until allow(). */
    stop() {
      enabled = false;
      epoch += 1;
      stopWorker();
      view = null;
      halted = null;
      forgetReads();
      lastState = null;
      changed();
    },
    /** A new session, or a page restored from the back/forward cache. */
    allow() {
      enabled = true;
    },
  };
}
