// @ts-check
// Winning patterns (P5-C): the only dashboard module that calls GET /patterns, GET /rounds/:id/patterns and POST
// /rounds/:id/patterns { patterns, expectedRevision, clientRequestId, pin } (main admin, fresh check, PIN; the backend decides
// again on the locked round row). Its slot in the store:
//   patterns  { defs, current, op }
//     defs     the 13 patterns as GET /patterns listed them (loaded once per session: they never change while it runs)
//     current  the live round's saved selection { roundId, roundState, selection, previous, intervalMs }. previous (C-2) is read
//              only for a main admin: for an operator it is never even looked at in the answer (null here); intervalMs is the
//              round's fixed automatic draw interval (GET /rounds/:id), read only for an auto round that has started. When that
//              read fails the selection already read is still shown, with intervalMs INTERVAL_UNKNOWN (never a load error).
//     op       the save being sent or whose outcome is not known: { roundId, patterns, expectedRevision, requestId, state }
//     loadError why the last load failed, or null. Shown on the card itself (with its own Reload), not in the page messages:
//              the card is one part of the Round tab, and the rest of the page is not about it.
//   load      when the Round tab opens, on a patterns.changed event while it is open (another admin's save reaches every
//             dashboard), and when the overview shows another live round or another state (a start locks the patterns).
//   save      one at a time. Each attempt gets a new clientRequestId; an attempt whose outcome is not known keeps it, and the next
//             Save of the same patterns for the same round repeats exactly that request (same id, same expected revision), so the
//             backend answers with the same revision instead of a second one. The selection is reloaded first; when it shows these
//             patterns at the next revision, saved by this account, the save is reported as done. A definite answer ends the
//             attempt. A version conflict reloads the selection and says so. The PIN is passed through, never kept.
//   no retry  nothing is ever sent again by itself.

import { LIMIT_TEXT, lockText } from './pinRules.js';
import { outcomeUnknown } from './pinActions.js';
import { INTERVAL_UNKNOWN, SELECTION_PROBLEM, checkSelection, samePatterns } from './patternRules.js';
import { liveRoundOf } from './roundActions.js';
import { newClientRequestId } from './rules.js';
import { withBusy } from './store.js';

/** @typedef {import('./store.js').DashboardState} DashboardState */
/** @typedef {import('./patternRules.js').PatternDef} PatternDef */
/** @typedef {{ roundId: string, roundNumber: number, revision: number, patterns: string[], setBy: string | null, setAt: string | null, locked: boolean }} Selection */
/**
 * @typedef {{
 *   roundId: string, roundState: string, selection: Selection,
 *   previous: { roundNumber: number, patterns: string[] } | null, intervalMs: number | null | undefined | typeof INTERVAL_UNKNOWN,
 * }} CurrentPatterns
 */
/** @typedef {{ roundId: string, patterns: string[], expectedRevision: number, requestId: string, state: 'sending' | 'unknown' }} SaveOp */
/** @typedef {{ defs: PatternDef[] | null, current: CurrentPatterns | null, op: SaveOp | null, loadError?: string | null }} PatternState */
/**
 * What a save came to.
 * @typedef {{ kind: 'saved' } | { kind: 'replayed' } | { kind: 'conflict' } | { kind: 'changed' } | { kind: 'refused' }
 *   | { kind: 'unknown' } | { kind: 'invalid' } | { kind: 'gone' } | { kind: 'busy' } | { kind: 'stale' }} SaveOutcome
 */

export const PATTERNS_BUSY = 'patterns';
export const PATTERN_SAVE_BUSY = 'pattern-save';

const QUIET = new Set(['stale_session', 'cancelled', 'session_ended', 'no_session']); // already handled, or no longer relevant
// Definite refusals after which the round, or the right to save, may have changed: the page is brought up to date.
const MAY_HAVE_CHANGED = new Set(['patterns_locked', 'round_not_found', 'main_admin_required', 'not_authorized', 'permission_denied']);

/** @type {PatternState} */
const EMPTY = Object.freeze({ defs: null, current: null, op: null, loadError: null });

/** The slot in the store (store.js keeps no field of its own for it; a reset drops it with everything else). @param {DashboardState} s @returns {PatternState} */
export function patternStateOf(s) {
  return /** @type {{ patterns?: PatternState }} */ (/** @type {unknown} */ (s)).patterns ?? EMPTY;
}

/** @param {SaveOutcome['kind']} kind @returns {SaveOutcome} */
const outcome = (kind) => Object.freeze({ kind });
const STALE = outcome('stale');

/** @param {unknown} err */
const codeOf = (err) => (typeof err === 'object' && err !== null && typeof /** @type {{ code?: unknown }} */ (err).code === 'string' ? /** @type {{ code: string }} */ (err).code : 'unknown');
/** @param {unknown} err */
const textOf = (err) => (err instanceof Error && err.message !== '' ? err.message : 'Something went wrong.');
/** @param {unknown} err */
const retryOf = (err) => (typeof err === 'object' && err !== null ? /** @type {{ retryAfterMs?: unknown }} */ (err).retryAfterMs : undefined);

/**
 * The words for a definite refusal: nothing was saved by this request. Never holds a PIN: the backend never echoes one.
 * @param {unknown} err @param {number} nowMs @param {unknown} timeZone
 */
export function patternRefusalMessage(err, nowMs, timeZone) {
  const code = codeOf(err);
  if (code === 'pin_rejected') return `Not saved: the PIN is wrong. ${LIMIT_TEXT}`;
  if (code === 'pin_locked') return `Not saved: too many wrong PINs. ${lockText(retryOf(err), nowMs, timeZone)}`;
  if (code === 'pin_not_set') return 'Not saved: this account has no PIN. Set one on the Account tab first.';
  if (code === 'pin_required') return 'Not saved: enter your PIN.';
  if (code === 'pin_check_unavailable') return 'Not saved: PIN checks are unavailable right now. Try again shortly.';
  if (code === 'version_conflict') return 'Not saved: the winning patterns were changed meanwhile. The saved selection is shown again: check it and save again.';
  if (code === 'patterns_locked') return 'Not saved: the round is no longer selling, so its winning patterns are fixed.';
  if (code === 'idempotency_conflict') return 'Not saved: this request was already used for another selection. Save again.';
  if (code === 'main_admin_required' || code === 'not_authorized' || code === 'permission_denied') return 'Not saved: only a main admin may select the winning patterns.';
  if (code === 'round_not_found') return 'Not saved: the round no longer exists.';
  return `Not saved: ${textOf(err)}`;
}

/**
 * @param {{
 *   api: ReturnType<typeof import('./api.js').createApi>,
 *   store: ReturnType<typeof import('./store.js').createStore>,
 *   say: (kind: 'info' | 'success' | 'error', text: string) => void,
 *   notAllowed: () => void,
 *   reloadOverview: () => Promise<unknown>,
 *   newRequestId?: () => string,
 *   now?: () => number,
 * }} deps
 */
export function makePatternActions(deps) {
  const { api, store, say } = deps;
  const newRequestId = deps.newRequestId ?? (() => newClientRequestId());
  const now = deps.now ?? Date.now;
  const signedIn = () => store.get().sessionStatus === 'signed_in';
  const timeZone = () => /** @type {{ overview?: { day?: { timeZone?: unknown } } } | null} */ (store.get().overview)?.overview?.day?.timeZone;
  /** @param {Partial<PatternState>} fields */
  const patch = (fields) => store.update((s) => /** @type {DashboardState} */ (/** @type {unknown} */ ({ ...s, patterns: { ...patternStateOf(s), ...fields } })));
  /** Once, from one source: the stream's event while it is live, else one reload here. */
  const reconcile = () => {
    if (store.get().connection !== 'live') void deps.reloadOverview();
  };

  /** not_operator signs out (S3d-0); the quiet codes say nothing. @param {unknown} err @returns {boolean} true when handled */
  const handled = (err) => {
    const code = codeOf(err);
    if (code === 'not_operator') {
      deps.notAllowed();
      return true;
    }
    return QUIET.has(code);
  };

  /** The live round's selection (and the patterns, once). true when this load's answer is now on the page. */
  async function load() {
    if (!signedIn()) return false;
    const live = liveRoundOf(store.get());
    const t = store.begin(PATTERNS_BUSY);
    if (live === null) {
      patch({ current: null, loadError: null });
      store.update((s) => withBusy(s, PATTERNS_BUSY, false)); // an earlier load, now stale, cannot clear it itself
      return true;
    }
    store.update((s) => withBusy(s, PATTERNS_BUSY, true));
    try {
      const defs = patternStateOf(store.get()).defs ?? (await api.patterns({}));
      if (!store.isLatest(t)) return false;
      const mainAdmin = store.get().sessionInfo?.role === 'main_admin';
      const r = await api.roundPatterns(live.round.id, {});
      if (!store.isLatest(t)) return false;
      const previous = mainAdmin && 'previous' in r ? r.previous ?? null : null; // C-2: an operator's answer is never even looked at for it
      /** @type {number | null | undefined | typeof INTERVAL_UNKNOWN} */ let intervalMs;
      if (live.round.drawMode === 'auto' && live.round.state !== 'selling') {
        try {
          intervalMs = (await api.round(live.round.id, {})).drawIntervalMs;
        } catch (err) {
          // The selection is already read: it is shown, the interval said to be unknown. A sign-out or a quiet code still ends here.
          if (!store.isLatest(t) || handled(err)) return false;
          intervalMs = INTERVAL_UNKNOWN;
        }
        if (!store.isLatest(t)) return false;
      }
      patch({ defs, current: { roundId: live.round.id, roundState: live.round.state, selection: r.selection, previous, intervalMs }, loadError: null });
      return true;
    } catch (err) {
      if (store.isLatest(t) && !handled(err)) patch({ loadError: textOf(err) });
      return false;
    } finally {
      if (store.isLatest(t)) store.update((s) => withBusy(s, PATTERNS_BUSY, false));
    }
  }

  /** true when the live round, or its state, is not the one the selection on the page was loaded for. */
  function stale() {
    const live = liveRoundOf(store.get());
    const cur = patternStateOf(store.get()).current;
    if (live === null) return cur !== null;
    return cur === null || cur.roundId !== live.round.id || cur.roundState !== live.round.state;
  }

  /**
   * POST /rounds/:id/patterns. roundId and roundNumber are the round the editor shows; picked as checked; expectedRevision the
   * revision the editor started from; pin as typed (checked by the form).
   * @param {string} roundId @param {number} roundNumber @param {readonly string[]} picked @param {number} expectedRevision @param {string} pin
   * @returns {Promise<SaveOutcome>}
   */
  async function save(roundId, roundNumber, picked, expectedRevision, pin) {
    if (!signedIn()) return STALE;
    if (store.get().busy[PATTERN_SAVE_BUSY] === true) return outcome('busy');
    const st = patternStateOf(store.get());
    if (liveRoundOf(store.get())?.round.id !== roundId || st.current?.roundId !== roundId) {
      say('error', `Not saved: round ${roundNumber} is no longer the live round.`);
      return outcome('gone');
    }
    const c = checkSelection(picked, st.defs ?? []);
    if (!c.ok) {
      say('error', SELECTION_PROBLEM[c.code]);
      return outcome('invalid');
    }
    if (typeof pin !== 'string' || pin === '') {
      say('error', 'Not saved: enter your PIN.');
      return outcome('invalid');
    }
    const prior = st.op;
    const same = prior !== null && prior.state === 'unknown' && prior.roundId === roundId && samePatterns(prior.patterns, c.patterns);
    /** @type {SaveOp} */ const op = same
      ? { ...prior, state: 'sending' } // exactly the request whose outcome is not known
      : { roundId, patterns: c.patterns, expectedRevision, requestId: newRequestId(), state: 'sending' };
    const t = store.begin(PATTERN_SAVE_BUSY);
    store.update((s) => withBusy(s, PATTERN_SAVE_BUSY, true));
    patch({ op });
    try {
      const r = await api.savePatterns(roundId, { patterns: op.patterns, expectedRevision: op.expectedRevision, clientRequestId: op.requestId }, pin, {});
      if (!store.isLatest(t)) return STALE;
      const cur = patternStateOf(store.get()).current;
      patch({ op: null, ...(cur !== null && cur.roundId === roundId && r.selection.revision >= cur.selection.revision ? { current: { ...cur, selection: r.selection } } : {}) });
      say('success', r.replayed
        ? `The winning patterns of round ${roundNumber} were already saved (revision ${r.selection.revision}); this repeat changed nothing.`
        : `Winning patterns saved for round ${roundNumber} (revision ${r.selection.revision}).`);
      return outcome(r.replayed ? 'replayed' : 'saved');
    } catch (err) {
      if (!store.isLatest(t)) return STALE;
      if (handled(err)) {
        patch({ op: null });
        return STALE;
      }
      if (outcomeUnknown(err)) {
        patch({ op: { ...op, state: 'unknown' } });
        await load(); // first: what the backend holds now
        if (!store.isLatest(t)) return STALE;
        const sel = patternStateOf(store.get()).current?.selection ?? null;
        const self = store.get().sessionInfo?.userId ?? null;
        if (sel !== null && sel.roundId === roundId && sel.revision === op.expectedRevision + 1 && samePatterns(sel.patterns, op.patterns) && sel.setBy === self) {
          patch({ op: null }); // the reloaded selection shows the result: nothing is left to repeat
          say('success', `The winning patterns of round ${roundNumber} are saved (revision ${sel.revision}), as the reloaded selection shows.`);
          return outcome('saved');
        }
        say('error', `Saving the winning patterns: the outcome is not known (${textOf(err)}). Save again: the same request is sent, so it cannot be saved twice.`);
        return outcome('unknown');
      }
      patch({ op: null });
      say('error', patternRefusalMessage(err, now(), timeZone()));
      const code = codeOf(err);
      if (code === 'version_conflict') {
        await load();
        return store.isLatest(t) ? outcome('conflict') : STALE;
      }
      if (MAY_HAVE_CHANGED.has(code)) {
        reconcile();
        void load();
        return outcome('changed');
      }
      return outcome('refused');
    } finally {
      if (store.isLatest(t)) store.update((s) => withBusy(s, PATTERN_SAVE_BUSY, false));
    }
  }

  return { load, stale, save };
}
