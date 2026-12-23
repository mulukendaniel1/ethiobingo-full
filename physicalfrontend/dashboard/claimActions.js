
// @ts-check
// Claims and the detected win (W1e): the only dashboard module that calls GET /rounds/:id/claims (the claim board) and POST
// /rounds/:id/claims { cartela, clientRequestId } (claim.check: operator and main admin, no PIN; the backend decides again under
// the round lock). Its slot in the store:
//   claims  { board, loadError, op }
//     board     the live round's board as the backend answered it: the round, its detected win (cartela numbers, codes, patterns,
//               the completing ball) or null, and the newest checks with their status and duplicate count. Numbers only (D9).
//     loadError why the last load failed, or null. Shown on the card with its own Retry.
//     op        the check being sent or whose outcome is not known: { roundId, cartela, requestId, state }
//   load      when the Round tab opens, on win.detected, claim.checked and claim.duplicate while it is open, after a reconnect
//             (the stream reloads every part), and when the overview shows another live round or another state.
//   check     one at a time. Each attempt gets a new clientRequestId; an attempt whose outcome is not known keeps it, and the next
//             check of the same cartela on the same round repeats exactly that request, so the backend answers with the original
//             check instead of recording a second one. After every answer the board is reloaded.
//   no retry  nothing is ever sent again by itself.
//   decide    W2: POST /rounds/:id/win/confirm { cartelas, pin } and /win/reject { reason, pin } (win.declare: main admin, fresh
//             check, PIN). One at a time. The backend retrieves trusted fingerprints from PostgreSQL. After every answer the
//             board and overview are reloaded. An outcome that is not known is said so: nothing is sent again.
//   ended     W2: when the live round ends (a rejected BINGO cancels it), the board of the round last shown stays readable: it is
//             loaded once more for that round, so its rejected status and checks remain on the card.

import { outcomeUnknown } from './pinActions.js';
import { claimRefusalMessage, decisionRefusalMessage, resultText } from './claimRules.js';
import { liveRoundOf } from './roundActions.js';
import { newClientRequestId } from './rules.js';
import { withBusy } from './store.js';

/** @typedef {import('./store.js').DashboardState} DashboardState */
/** @typedef {Awaited<ReturnType<ReturnType<typeof import('./api.js').createApi>['claimBoard']>>} ClaimBoard */
/** @typedef {{ roundId: string, cartela: number | string, requestId: string, state: 'sending' | 'unknown' }} CheckOp */
/** @typedef {{ board: ClaimBoard | null, loadError: string | null, op: CheckOp | null }} ClaimState */
/**
 * What a check came to.
 * @typedef {{ kind: 'checked', duplicate: boolean } | { kind: 'refused' } | { kind: 'unknown' } | { kind: 'gone' } | { kind: 'busy' } | { kind: 'stale' }} CheckOutcome
 */
/**
 * W2: what a confirm or reject came to.
 * @typedef {{ kind: 'decided' } | { kind: 'refused' } | { kind: 'unknown' } | { kind: 'busy' } | { kind: 'stale' }} DecisionOutcome
 */

export const CLAIMS_BUSY = 'claims';
export const CLAIM_CHECK_BUSY = 'claim-check';
export const WIN_DECISION_BUSY = 'win-decision'; // W2

const QUIET = new Set(['stale_session', 'cancelled', 'session_ended', 'no_session']);

/** @type {ClaimState} */
const EMPTY = Object.freeze({ board: null, loadError: null, op: null });

/** The slot in the store (store.js keeps no field of its own for it; a reset drops it with everything else). @param {DashboardState} s @returns {ClaimState} */
export function claimStateOf(s) {
  return /** @type {{ claims?: ClaimState }} */ (/** @type {unknown} */ (s)).claims ?? EMPTY;
}

/** @param {unknown} err */
const codeOf = (err) => (typeof err === 'object' && err !== null && typeof /** @type {{ code?: unknown }} */ (err).code === 'string' ? /** @type {{ code: string }} */ (err).code : 'unknown');
/** @param {unknown} err */
const textOf = (err) => (err instanceof Error && err.message !== '' ? err.message : 'Something went wrong.');

/**
 * @param {{
 *   api: ReturnType<typeof import('./api.js').createApi>,
 *   store: ReturnType<typeof import('./store.js').createStore>,
 *   say: (kind: 'info' | 'success' | 'error', text: string) => void,
 *   notAllowed: () => void,
 *   newRequestId?: () => string,
 *   reloadOverview?: () => Promise<unknown>,
 * }} deps
 */
export function makeClaimActions(deps) {
  const { api, store, say } = deps;
  const newRequestId = deps.newRequestId ?? (() => newClientRequestId());
  const signedIn = () => store.get().sessionStatus === 'signed_in';
  const mayCheck = () => (store.get().sessionInfo?.actions ?? []).includes('claim.check');

  /** @param {Partial<ClaimState>} fields */
  const patch = (fields) => store.update((s) => /** @type {DashboardState} */ (/** @type {unknown} */ ({ ...s, claims: { ...claimStateOf(s), ...fields } })));

  /** not_operator signs out (S3d-0); the quiet codes say nothing. @param {unknown} err @returns {boolean} true when handled */
  const handled = (err) => {
    const code = codeOf(err);
    if (code === 'not_operator') {
      deps.notAllowed();
      return true;
    }
    return QUIET.has(code);
  };

  /** The live round's board. true when this load's answer is now on the page. */
  async function load() {
    if (!signedIn()) return false;
    const live = liveRoundOf(store.get());
    const t = store.begin(CLAIMS_BUSY);
    const kept = claimStateOf(store.get()).board;
    const ended = live === null && kept !== null && kept.detection !== null && mayCheck() ? kept.round.id : null; // W2: stays readable
    const roundId = ended ?? (live !== null && mayCheck() ? live.round.id : null);

    if (roundId === null) {
      patch({ board: null, loadError: null });
      store.update((s) => withBusy(s, CLAIMS_BUSY, false));
      return true;
    }

    store.update((s) => withBusy(s, CLAIMS_BUSY, true));

    try {
      const board = await api.claimBoard(roundId, {});
      if (!store.isLatest(t)) return false;
      patch({ board, loadError: null });
      return true;
    } catch (err) {
      if (store.isLatest(t) && !handled(err)) patch({ loadError: textOf(err) });
      return false;
    } finally {
      if (store.isLatest(t)) store.update((s) => withBusy(s, CLAIMS_BUSY, false));
    }
  }

  /** true when the live round, or its state, is not the one the board on the page was loaded for. */
  function stale() {
    const live = liveRoundOf(store.get());
    const board = claimStateOf(store.get()).board;

    if (live === null) {
      return board !== null && (
        board.detection === null ||
        (board.round.state !== 'cancelled' && board.round.state !== 'won')
      );
    }

    return board === null || board.round.id !== live.round.id || board.round.state !== live.round.state;
  }

  /**
   * POST /rounds/:id/claims. cartela as checkCartelaInput gave it (a number or an upper-case printed code).
   * @param {string} roundId
   * @param {number} roundNumber
   * @param {number | string} cartela
   * @returns {Promise<CheckOutcome>}
   */
  async function check(roundId, roundNumber, cartela) {
    if (!signedIn()) return { kind: 'stale' };
    if (store.get().busy[CLAIM_CHECK_BUSY] === true) return { kind: 'busy' };

    if (liveRoundOf(store.get())?.round.id !== roundId) {
      say('error', `Not checked: round ${roundNumber} is no longer the live round.`);
      return { kind: 'gone' };
    }

    const prior = claimStateOf(store.get()).op;
    const same = prior !== null &&
      prior.state === 'unknown' &&
      prior.roundId === roundId &&
      prior.cartela === cartela;

    /** @type {CheckOp} */
    const op = same
      ? { ...prior, state: 'sending' }
      : { roundId, cartela, requestId: newRequestId(), state: 'sending' };

    const t = store.begin(CLAIM_CHECK_BUSY);
    store.update((s) => withBusy(s, CLAIM_CHECK_BUSY, true));
    patch({ op });

    try {
      const r = await api.checkClaim(
        roundId,
        { cartela: op.cartela, clientRequestId: op.requestId },
        {}
      );

      if (!store.isLatest(t)) return { kind: 'stale' };

      patch({ op: null });
      say(r.claim.result === 'candidate' ? 'success' : 'info', resultText(r.claim, r.duplicate));
      void load();

      return { kind: 'checked', duplicate: r.duplicate };
    } catch (err) {
      if (!store.isLatest(t)) return { kind: 'stale' };

      if (handled(err)) {
        patch({ op: null });
        return { kind: 'stale' };
      }

      if (outcomeUnknown(err)) {
        patch({ op: { ...op, state: 'unknown' } });
        say(
          'error',
          `Checking cartela ${String(cartela)}: the outcome is not known (${textOf(err)}). Check again: the same request is sent, so it cannot be recorded twice.`
        );
        void load();
        return { kind: 'unknown' };
      }

      patch({ op: null });
      say('error', claimRefusalMessage(err));
      void load();

      return { kind: 'refused' };
    } finally {
      if (store.isLatest(t)) store.update((s) => withBusy(s, CLAIM_CHECK_BUSY, false));
    }
  }

  /**
   * W2: the main admin's decision.
   * Confirm sends cartela numbers only. The backend retrieves trusted fingerprints from PostgreSQL.
   * Reject sends the reason. The PIN goes straight into api.js.
   *
   * @param {string} roundId
   * @param {number} roundNumber
   * @param {{ kind: 'confirm', cartelas: readonly number[] } | { kind: 'reject', reason: string }} what
   * @param {string} pin
   * @returns {Promise<DecisionOutcome>}
   */
  async function decide(roundId, roundNumber, what, pin) {
    if (!signedIn()) return { kind: 'stale' };
    if (store.get().busy[WIN_DECISION_BUSY] === true) return { kind: 'busy' };

    const t = store.begin(WIN_DECISION_BUSY);
    store.update((s) => withBusy(s, WIN_DECISION_BUSY, true));

    const after = () => {
      void load();
      if (store.get().connection !== 'live') void deps.reloadOverview?.();
    };

    try {
      const r = what.kind === 'confirm'
        ? await api.confirmWin(roundId, what.cartelas, pin, {})
        : await api.rejectWin(roundId, what.reason, pin, {});

      if (!store.isLatest(t)) return { kind: 'stale' };

      const done = r.decision === 'confirmed'
        ? `Round ${roundNumber}: the BINGO is confirmed. The winners are recorded and waiting to be paid.`
        : `Round ${roundNumber}: the BINGO is rejected. The round is cancelled and every sale is refunded.`;

      say('success', r.replay ? `${done} (It had already been recorded.)` : done);
      after();

      return { kind: 'decided' };
    } catch (err) {
      if (!store.isLatest(t)) return { kind: 'stale' };
      if (handled(err)) return { kind: 'stale' };

      if (outcomeUnknown(err)) {
        say(
          'error',
          `Round ${roundNumber}: the outcome is not known (${textOf(err)}). Nothing is sent again by itself: the board is reloaded to show what was recorded.`
        );
        after();
        return { kind: 'unknown' };
      }

      say('error', decisionRefusalMessage(err));
      after();

      return { kind: 'refused' };
    } finally {
      if (store.isLatest(t)) store.update((s) => withBusy(s, WIN_DECISION_BUSY, false));
    }
  }

  return { load, stale, check, decide };
}
