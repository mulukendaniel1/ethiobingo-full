// @ts-check
// The record of an ended round (P5-J, owner decision D4): its requests, read only. The only dashboard module that calls
// GET /rounds/:id/win, GET /rounds/:id/payments, GET /rounds/:id/reveal and GET /integrity. Its slot in the store (store.js keeps
// no field of its own for it; a reset drops it with everything else):
//   record  { roundId, ended, win, payments, reveal, errors, integrity, integrityError }
//     roundId    the round whose history details are open (historyActions.js select); null when none is.
//     win        GET /rounds/:id/win for an ended round (dashboard.view); payments GET /rounds/:id/payments (payment.record, main
//                admin); reveal GET /rounds/:id/reveal (draw.history.view) for a server-drawn round. Each null until it loads.
//     errors     what a failed load came to, by part; noReveal the backend's reason when a round has no ball order.
//     integrity  GET /integrity (audit.view, main admin): only when Check integrity is pressed.
// Loads: when a round's details open (dashboard.js calls load with that round), once; nothing is sent again by itself. An answer
// for a round whose details are no longer open is dropped, and a reset makes every answer stale.

import { hasServerOrder, isEnded, mayCheckIntegrity, maySeePaymentTimes, maySeeReveal, maySeeWinners } from './recordRules.js';
import { withBusy } from './store.js';

/** @typedef {import('./store.js').DashboardState} DashboardState */
/** @typedef {import('./recordRules.js').WinView} WinView */
/** @typedef {import('./recordRules.js').RoundPayments} RoundPayments */
/** @typedef {import('./recordRules.js').RevealView} RevealView */
/** @typedef {import('./recordRules.js').IntegrityView} IntegrityView */
/** @typedef {import('./recordRules.js').RecordRound} RecordRound */
/**
 * @typedef {{
 *   roundId: string | null, ended: boolean, win: WinView | null, payments: RoundPayments | null, reveal: RevealView | null,
 *   noReveal: string | null, errors: { win: string | null, payments: string | null, reveal: string | null },
 *   integrity: IntegrityView | null, integrityError: string | null,
 * }} RecordState
 */
/** @typedef {'done' | 'failed' | 'busy' | 'stale' | 'none'} RecordOutcome */

export const RECORD_BUSY = 'record';
export const INTEGRITY_BUSY = 'record-integrity';

const QUIET = new Set(['stale_session', 'cancelled', 'session_ended', 'no_session']);
const NO_ERRORS = Object.freeze({ win: null, payments: null, reveal: null });

/** @type {RecordState} */
const EMPTY = Object.freeze({ roundId: null, ended: false, win: null, payments: null, reveal: null, noReveal: null, errors: NO_ERRORS, integrity: null, integrityError: null });

/** @param {DashboardState} s @returns {RecordState} */
export function recordStateOf(s) {
  return /** @type {{ record?: RecordState }} */ (/** @type {unknown} */ (s)).record ?? EMPTY;
}

/** @param {unknown} err */
const codeOf = (err) => (typeof err === 'object' && err !== null && typeof /** @type {{ code?: unknown }} */ (err).code === 'string' ? /** @type {{ code: string }} */ (err).code : 'unknown');
/** @param {unknown} err */
const statusOf = (err) => (typeof err === 'object' && err !== null ? /** @type {{ status?: unknown }} */ (err).status : undefined);
/** @param {unknown} err */
const textOf = (err) => (err instanceof Error && err.message !== '' ? err.message : 'Something went wrong.');

/**
 * @param {{
 *   api: Pick<ReturnType<typeof import('./api.js').createApi>, 'roundWin' | 'roundPayments' | 'reveal' | 'integrity'>,
 *   store: ReturnType<typeof import('./store.js').createStore>,
 *   notAllowed: () => void,
 * }} deps
 */
export function makeRecordActions(deps) {
  const { api, store } = deps;
  const signedIn = () => store.get().sessionStatus === 'signed_in';
  /** @param {Partial<RecordState>} fields */
  const patch = (fields) => store.update((s) => /** @type {DashboardState} */ (/** @type {unknown} */ ({ ...s, record: { ...recordStateOf(s), ...fields } })));

  /** true when the failure needs nothing more here. @param {unknown} err */
  const handled = (err) => {
    const code = codeOf(err);
    if (code === 'not_operator' && statusOf(err) === 403) {
      deps.notAllowed();
      return true;
    }
    return QUIET.has(code);
  };

  /**
   * The record of the round whose details just opened. @param {RecordRound} round @returns {Promise<RecordOutcome>}
   */
  async function load(round) {
    if (!signedIn()) return 'none';
    const keep = recordStateOf(store.get());
    patch({ ...EMPTY, roundId: round.id, ended: isEnded(round), integrity: keep.integrity, integrityError: keep.integrityError });
    if (!isEnded(round)) return 'none';
    const s = store.get();
    const t = store.begin(RECORD_BUSY);
    store.update((x) => withBusy(x, RECORD_BUSY, true));
    const current = () => store.isLatest(t) && recordStateOf(store.get()).roundId === round.id;
    /** @param {'win' | 'payments' | 'reveal'} part @param {string} what @param {unknown} err */
    const failed = (part, what, err) => {
      if (!current() || handled(err)) return;
      if (part === 'reveal' && (codeOf(err) === 'no_ball_order' || codeOf(err) === 'round_not_ended')) {
        patch({ noReveal: codeOf(err) });
        return;
      }
      patch({ errors: { ...recordStateOf(store.get()).errors, [part]: `${what} could not be loaded: ${textOf(err)}` } });
    };
    const parts = [
      maySeeWinners(s) ? api.roundWin(round.id, {}).then((win) => { if (current()) patch({ win }); }, (e) => failed('win', 'The winners and money', e)) : null,
      maySeePaymentTimes(s) ? api.roundPayments(round.id, {}).then((payments) => { if (current()) patch({ payments }); }, (e) => failed('payments', 'The payment record', e)) : null,
      maySeeReveal(s) && hasServerOrder(round) ? api.reveal(round.id, {}).then((reveal) => { if (current()) patch({ reveal }); }, (e) => failed('reveal', 'The ball order', e)) : null,
    ];
    try {
      await Promise.all(parts);
      return current() ? 'done' : 'stale';
    } finally {
      if (store.isLatest(t)) store.update((x) => withBusy(x, RECORD_BUSY, false));
    }
  }

  /** The integrity checks, when the main admin asks. @returns {Promise<RecordOutcome>} */
  async function checkIntegrity() {
    if (!signedIn() || !mayCheckIntegrity(store.get())) return 'none';
    if (store.get().busy[INTEGRITY_BUSY] === true) return 'busy';
    const t = store.begin(INTEGRITY_BUSY);
    store.update((x) => withBusy(x, INTEGRITY_BUSY, true));
    try {
      const integrity = await api.integrity({});
      if (!store.isLatest(t)) return 'stale';
      patch({ integrity, integrityError: null });
      return 'done';
    } catch (err) {
      if (!store.isLatest(t) || handled(err)) return 'stale';
      patch({ integrityError: `The integrity checks could not be run: ${textOf(err)}` });
      return 'failed';
    } finally {
      if (store.isLatest(t)) store.update((x) => withBusy(x, INTEGRITY_BUSY, false));
    }
  }

  return {
    load,
    checkIntegrity,
    /** The details closed: the round's record is dropped (the integrity result stays). */
    clear() {
      const keep = recordStateOf(store.get());
      patch({ ...EMPTY, integrity: keep.integrity, integrityError: keep.integrityError });
    },
  };
}
