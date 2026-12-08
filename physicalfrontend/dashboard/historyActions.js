// @ts-check
// The round history's requests (Stage S3e-5): read only. GET /rounds?limit=50 for the list and GET /rounds/:id/draws for the
// drawn balls of one round; nothing else, and never a round or draw change. Its slots in the store (store.js, reserved since S3a):
//   history        { shown, rounds, error }  shown: the operator asked to see it (Show round history; Hide sets it false).
//                  rounds: the newest 50 rounds, the fields of historyRules.js historyRound (no version). error: what the last
//                  load came to when it failed; the rounds shown before stay.
//   historyDetail  { round, balls, drawCount, error } for the one round whose details are open; balls in the order drawn.
//                  Only the ball numbers are kept, never who drew them.
// Loads:
//   - nothing loads by itself: the list loads on Show round history, on Reload history, and when the Round tab opens again while
//     it is shown. The drawn balls load when a round's details open, for an account allowed to read them (draw.history.view).
//   - one list load at a time (HISTORY_BUSY): a load asked for while one runs sends nothing. The drawn balls: one load per round;
//     opening another round's details while one runs makes the older answer stale (a newer store ticket), and an answer for a
//     round whose details are no longer open is dropped.
//   - a reset (sign-out, expiry, another account) makes every answer stale; api.js drops one of an older session anyway.
//   - 403 not_operator: this account is no longer on the allowlist (signed out, S3d-0). Every other failure is shown in the
//     section; nothing is sent again by itself.

import { HISTORY_LIMIT, canSeeDraws, historyChoice, historyRound } from './historyRules.js';
import { withBusy } from './store.js';

/** @typedef {import('./store.js').DashboardState} DashboardState */
/** @typedef {import('./historyRules.js').HistoryRound} HistoryRound */
/** @typedef {{ shown: boolean, rounds: HistoryRound[] | null, error: string | null }} HistoryState */
/** @typedef {{ round: HistoryRound, balls: number[] | null, drawCount: number | null, error: string | null }} HistoryDetail */
/** @typedef {'done' | 'failed' | 'busy' | 'stale' | 'none'} HistoryOutcome */

export const HISTORY_BUSY = 'history';
export const HISTORY_DRAWS_BUSY = 'history-draws';

const QUIET = new Set(['stale_session', 'cancelled', 'session_ended', 'no_session']);
/** @param {unknown} err */
const codeOf = (err) => (typeof err === 'object' && err !== null && typeof /** @type {{ code?: unknown }} */ (err).code === 'string' ? /** @type {{ code: string }} */ (err).code : 'unknown');
/** @param {unknown} err */
const statusOf = (err) => (typeof err === 'object' && err !== null ? /** @type {{ status?: unknown }} */ (err).status : undefined);
/** @param {unknown} err */
const textOf = (err) => (err instanceof Error && err.message !== '' ? err.message : 'Something went wrong.');

/** @param {DashboardState} s @returns {HistoryState} */
export function historyStateOf(s) {
  return /** @type {HistoryState | null} */ (s.history) ?? { shown: false, rounds: null, error: null };
}

/** @param {DashboardState} s @returns {HistoryDetail | null} */
export function historyDetailOf(s) {
  return /** @type {HistoryDetail | null} */ (s.historyDetail);
}

/**
 * @param {{
 *   api: { rounds: (limit: number, o: object) => Promise<(HistoryRound & { version: number })[]>, draws: (id: string, o: object) => Promise<{ roundId: string, drawCount: number, draws: { ball: number }[] }> },
 *   store: ReturnType<typeof import('./store.js').createStore>,
 *   notAllowed: () => void,
 * }} deps
 */
export function makeHistoryActions(deps) {
  const { api, store } = deps;
  const signedIn = () => store.get().sessionStatus === 'signed_in';
  /** @param {Partial<HistoryState>} fields */
  const patch = (fields) => store.update((s) => ({ ...s, history: { ...historyStateOf(s), ...fields } }));
  /** @param {HistoryDetail | null} detail */
  const setDetail = (detail) => store.update((s) => ({ ...s, historyDetail: detail }));

  /** true when the failure needs nothing more here. @param {unknown} err */
  const handled = (err) => {
    const code = codeOf(err);
    if (code === 'not_operator' && statusOf(err) === 403) {
      deps.notAllowed(); // S3d-0: no longer on the allowlist
      return true;
    }
    return QUIET.has(code);
  };

  /** The newest rounds. @returns {Promise<HistoryOutcome>} */
  async function load() {
    if (!signedIn() || historyChoice(store.get()) !== 'view') return 'none';
    if (store.get().busy[HISTORY_BUSY] === true) return 'busy';
    const t = store.begin(HISTORY_BUSY);
    store.update((s) => withBusy(s, HISTORY_BUSY, true));
    try {
      const list = await api.rounds(HISTORY_LIMIT, {});
      if (!store.isLatest(t)) return 'stale';
      const rounds = list.map(historyRound);
      patch({ rounds, error: null });
      const open = historyDetailOf(store.get());
      const now = open === null ? undefined : rounds.find((r) => r.id === open.round.id);
      if (open !== null && now !== undefined) setDetail({ ...open, round: now }); // the open details show the round as now loaded
      return 'done';
    } catch (err) {
      if (!store.isLatest(t)) return 'stale';
      if (handled(err)) return 'stale';
      patch({ error: `The round history could not be loaded: ${textOf(err)}` });
      return 'failed';
    } finally {
      if (store.isLatest(t)) store.update((s) => withBusy(s, HISTORY_BUSY, false));
    }
  }

  /** The drawn balls of the round whose details are open. @param {string} roundId @returns {Promise<HistoryOutcome>} */
  async function loadBalls(roundId) {
    const t = store.begin(HISTORY_DRAWS_BUSY);
    store.update((s) => withBusy(s, HISTORY_DRAWS_BUSY, true));
    const current = () => store.isLatest(t) && historyDetailOf(store.get())?.round.id === roundId;
    try {
      const d = await api.draws(roundId, {});
      if (!current()) return 'stale';
      const open = /** @type {HistoryDetail} */ (historyDetailOf(store.get()));
      setDetail({ ...open, balls: d.draws.map((x) => x.ball), drawCount: d.drawCount, error: null });
      return 'done';
    } catch (err) {
      if (!current()) return 'stale';
      if (handled(err)) return 'stale';
      const open = /** @type {HistoryDetail} */ (historyDetailOf(store.get()));
      setDetail({ ...open, error: `The drawn balls could not be loaded: ${textOf(err)}` });
      return 'failed';
    } finally {
      if (store.isLatest(t)) store.update((s) => withBusy(s, HISTORY_DRAWS_BUSY, false));
    }
  }

  return {
    load,
    /** Show round history: the list is shown and loaded. */
    async show() {
      if (!signedIn() || historyChoice(store.get()) !== 'view') return 'none';
      patch({ shown: true });
      return load();
    },
    /** Hide round history: the list and the details are no longer shown. Nothing is sent. */
    hide() {
      patch({ shown: false });
      setDetail(null);
    },
    /** The Round tab opened: the list is loaded again when it is shown. */
    async open() {
      return historyStateOf(store.get()).shown ? load() : 'none';
    },
    /** A round's details: from the loaded list; its drawn balls are loaded. @param {string} roundId @returns {Promise<HistoryOutcome>} */
    async select(roundId) {
      if (!signedIn() || historyChoice(store.get()) !== 'view') return 'none';
      const round = historyStateOf(store.get()).rounds?.find((r) => r.id === roundId);
      if (round === undefined) return 'none';
      if (historyDetailOf(store.get())?.round.id === roundId && store.get().busy[HISTORY_DRAWS_BUSY] === true) return 'busy';
      setDetail({ round, balls: null, drawCount: null, error: null });
      return canSeeDraws(store.get()) ? loadBalls(roundId) : 'done';
    },
    /** Closes the details. A drawn-ball answer still on its way is dropped. */
    closeDetail() {
      setDetail(null);
    },
  };
}
