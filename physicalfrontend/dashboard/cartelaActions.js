// @ts-check
// The Cartelas tab's requests (Stage S3d-2a), the only module that registers cartelas. Its slot in the store:
//   cartelas  { list, sold, pending }
//     list     the registered cartelas as GET /cartelas last returned them: number and printed code only (who registered them is an
//              internal account id and is never kept)
//     sold     { roundId, numbers } of the live round from GET /rounds/:id/sales: the cartela numbers only. That answer also holds
//              the player labels; they are dropped at once and never reach the store (selling is S3d-2b).
//     pending  the registration being sent or not yet confirmed: { list, numbers, state }
// Registration (POST /cartelas, list form, all or nothing):
//   - one at a time, behind one lock released only by the latest store ticket; a reset (sign-out) makes every answer stale.
//   - success is said only after a GET /cartelas loaded after the answer shows every number. A 201 that the list does not
//     confirm stays pending, so does an answer that never arrived (timeout, lost connection, unreadable answer, 5xx).
//   - nothing is ever sent again by itself. A pending registration is kept in memory until the operator checks the list again,
//     sends the same list again (all or nothing: if the first one was recorded the backend refuses every number, and the list
//     then confirms it) or sets it aside.
//   - a definite refusal (4xx) ends the attempt: nothing was registered; the reason is shown.
// Card decks (P5-B1). Cartelas are registered into the active deck, so the slot also holds:
//     decks    { activeDeckId, decks } as GET /decks last returned them (loaded with the cartelas, and again when the live round
//              changes: a deck can be activated only between rounds)
//     deckOp   the deck command being sent or whose outcome is not known: { kind, deckId, requestId, state }
//   - create and activate are main-admin commands with a PIN (the backend decides). Each attempt gets a new clientRequestId; an
//     attempt whose outcome is not known keeps its id, so the next click repeats the same request and the backend answers with
//     the same deck instead of a second one. A definite answer ends the attempt. The PIN is passed through, never kept.
//   - after an outcome that is not known the deck list is loaded first: an activation whose deck is now the active one is
//     reported as done (no "do it again"); anything else keeps the attempt and its request id for the next click.

import { checkList, compactRanges } from './cartelaRules.js';
import { liveRoundOf } from './roundActions.js';
import { newClientRequestId } from './rules.js';
import { withBusy } from './store.js';

/** @typedef {import('./store.js').DashboardState} DashboardState */
/** @typedef {{ number: number, code: string }} CartelaItem */
/** @typedef {{ list: string, numbers: number[], state: 'sending' | 'checking' | 'unconfirmed' }} PendingRegistration */
/** @typedef {{ id: number, label: string, status: 'pending' | 'active' | 'retired', cardCount: number }} DeckItem */
/** @typedef {{ activeDeckId: number | null, decks: DeckItem[] }} DeckList */
/** @typedef {{ kind: 'create' | 'activate', deckId: number | null, requestId: string, state: 'sending' | 'unknown' }} DeckOp */
/** @typedef {{ list: CartelaItem[] | null, sold: { roundId: string, numbers: number[] } | null, pending: PendingRegistration | null, decks?: DeckList | null, deckOp?: DeckOp | null }} CartelaState */

export const CARTELAS_BUSY = 'cartelas';
export const SOLD_BUSY = 'cartela-sold';
export const REGISTER_BUSY = 'cartela-register';
export const DECKS_BUSY = 'cartela-decks';
export const DECK_BUSY = 'cartela-deck-command';

const QUIET = new Set(['stale_session', 'cancelled', 'session_ended', 'no_session']); // already handled, or no longer relevant
const UNKNOWN_OUTCOME = new Set(['timeout', 'network', 'bad_response']); // the request may have been recorded

/** @type {CartelaState} */
const EMPTY = Object.freeze({ list: null, sold: null, pending: null, decks: null, deckOp: null });

/** @param {DashboardState} s @returns {CartelaState} */
export function cartelaStateOf(s) {
  return /** @type {CartelaState | null} */ (s.cartelas) ?? EMPTY;
}

/** @param {unknown} err */
const codeOf = (err) => (typeof err === 'object' && err !== null && typeof /** @type {{ code?: unknown }} */ (err).code === 'string' ? /** @type {{ code: string }} */ (err).code : 'unknown');
/** @param {unknown} err */
const statusOf = (err) => (typeof err === 'object' && err !== null && typeof /** @type {{ status?: unknown }} */ (err).status === 'number' ? /** @type {{ status: number }} */ (err).status : 0);
/** @param {unknown} err */
const textOf = (err) => (err instanceof Error && err.message !== '' ? err.message : 'Something went wrong.');
/** @param {unknown} err */
const detailsOf = (err) => /** @type {Record<string, unknown>} */ ((typeof err === 'object' && err !== null && /** @type {{ details?: unknown }} */ (err).details) || {});

/** A request whose outcome is not known: the backend may have recorded it. @param {unknown} err */
export function outcomeUnknown(err) {
  return UNKNOWN_OUTCOME.has(codeOf(err)) || statusOf(err) >= 500;
}

/** @type {Readonly<Record<string, string>>} */
const REASON = {
  empty: 'the list has no cartela numbers',
  list_piece: 'a piece of the list is not a cartela number or range from 1 to 400',
  too_long: 'the list is too long',
  too_many: 'more than 400 cartelas',
  duplicate: 'a cartela is listed twice',
  format: 'a cartela is not a number or printed code',
  range: 'a number is outside 1 to 400',
  check: 'a printed code has a wrong check digit',
};

/** The words for a definite refusal of a registration: nothing was registered. @param {unknown} err */
export function registrationMessage(err) {
  const code = codeOf(err);
  const d = detailsOf(err);
  if (code === 'already_registered') {
    const nums = Array.isArray(d['numbers']) ? /** @type {number[]} */ (d['numbers']) : [];
    return nums.length > 0 ? `Already registered: ${compactRanges(nums)}. Nothing was registered.` : `${textOf(err)}`;
  }
  if (code === 'invalid_input' && Array.isArray(d['invalid'])) {
    const why = [...new Set(/** @type {{ reason: string }[]} */ (d['invalid']).map((i) => REASON[i.reason] ?? 'an entry is not valid'))];
    return `Nothing was registered: ${why.join('; ')}.`;
  }
  if (code === 'too_large' || code === 'body_too_large') return 'The list is too long to send. Nothing was registered: register it in parts.';
  if (code === 'no_active_deck') return 'No deck is active: the main admin must activate a deck before cartelas can be registered. Nothing was registered.';
  return `Register: ${textOf(err)}`;
}

/** @type {Readonly<Record<string, string>>} */
const DECK_REFUSAL = {
  pin_required: 'Enter your PIN.',
  pin_rejected: 'Wrong PIN.',
  pin_not_set: 'Set your PIN first (Settings).',
  pin_locked: 'PIN use is locked for now. Try again later.',
  main_admin_required: 'Only the main admin can manage decks.',
  deck_pending_activation: 'A new deck is already waiting to be activated: activate it first.',
  deck_round_live: 'A round is live: finish or cancel it before activating a deck.',
  deck_already_active: 'That deck is already active.',
  deck_retired: 'That deck is retired and cannot be activated again.',
  deck_not_found: 'That deck does not exist.',
};

/** The words for a definite refusal of a deck command: nothing changed. @param {unknown} err @param {string} label */
export function deckMessage(err, label) {
  const words = DECK_REFUSAL[codeOf(err)];
  return `${label}: ${words ?? textOf(err)} Nothing changed.`;
}

/**
 * @param {{
 *   api: ReturnType<typeof import('./api.js').createApi>,
 *   store: ReturnType<typeof import('./store.js').createStore>,
 *   say: (kind: 'info' | 'success' | 'error', text: string, mask?: readonly string[], extra?: { retry?: () => void }) => void, // extra.retry: a failed load offers Retry (redesign UI-3)
 *   notAllowed: () => void,
 *   reloadOverview: () => Promise<unknown>,
 *   newRequestId?: () => string,
 * }} deps
 */
export function makeCartelaActions(deps) {
  const { api, store, say } = deps;
  const newRequestId = deps.newRequestId ?? (() => newClientRequestId());
  /** @type {string | null | undefined} */ let soldFor; // the live round id loadSold last saw (undefined: not yet)
  const signedIn = () => store.get().sessionStatus === 'signed_in';
  const busy = (/** @type {string} */ key) => store.get().busy[key] === true;
  /** @param {Partial<CartelaState>} fields */
  const patch = (fields) => store.update((s) => ({ ...s, cartelas: { ...cartelaStateOf(s), ...fields } }));

  /** @param {unknown} err @param {string} label @param {() => void} [retry] a failed load: Retry (redesign UI-3) */
  const report = (err, label, retry) => {
    const code = codeOf(err);
    if (code === 'not_operator') {
      deps.notAllowed(); // S3d-0: no longer on the allowlist
      return;
    }
    if (!QUIET.has(code)) say('error', `${label}: ${textOf(err)}`, [], retry === undefined ? {} : { retry }); // a load: Retry (redesign UI-3)
  };

  /** GET /cartelas. true when this load's answer is now on the page. */
  async function loadCartelas() {
    if (!signedIn()) return false;
    const t = store.begin(CARTELAS_BUSY);
    store.update((s) => withBusy(s, CARTELAS_BUSY, true));
    try {
      const r = await api.cartelas({});
      if (!store.isLatest(t)) return false;
      patch({ list: r.cartelas.map((c) => ({ number: c.number, code: c.code })).sort((a, b) => a.number - b.number) });
      return true;
    } catch (err) {
      if (store.isLatest(t)) report(err, 'Cartelas', () => void loadCartelas());
      return false;
    } finally {
      if (store.isLatest(t)) store.update((s) => withBusy(s, CARTELAS_BUSY, false));
    }
  }

  /** GET /decks. true when this load's answer is now on the page. */
  async function loadDecks() {
    if (!signedIn()) return false;
    const t = store.begin(DECKS_BUSY);
    store.update((s) => withBusy(s, DECKS_BUSY, true));
    try {
      const r = await api.decks({});
      if (!store.isLatest(t)) return false;
      patch({ decks: { activeDeckId: r.activeDeckId, decks: r.decks.map((d) => ({ id: d.id, label: d.label, status: /** @type {DeckItem['status']} */ (d.status), cardCount: d.cardCount })) } });
      return true;
    } catch (err) {
      if (store.isLatest(t)) report(err, 'Decks', () => void loadDecks());
      return false;
    } finally {
      if (store.isLatest(t)) store.update((s) => withBusy(s, DECKS_BUSY, false));
    }
  }

  /**
   * One deck command. The request id of an attempt whose outcome is not known is used again for the same command.
   * @param {'create' | 'activate'} kind @param {number | null} deckId @param {unknown} pin
   */
  async function deckCommand(kind, deckId, pin) {
    if (!signedIn() || busy(DECK_BUSY)) return false;
    const label = kind === 'create' ? 'Create a deck' : 'Activate the deck';
    if (typeof pin !== 'string' || pin === '') {
      say('error', `${label}: enter your PIN.`);
      return false;
    }
    const prior = cartelaStateOf(store.get()).deckOp ?? null;
    const same = prior !== null && prior.state === 'unknown' && prior.kind === kind && prior.deckId === deckId;
    /** @type {DeckOp} */ const op = { kind, deckId, requestId: same ? prior.requestId : newRequestId(), state: 'sending' };
    const t = store.begin(DECK_BUSY);
    store.update((s) => withBusy(s, DECK_BUSY, true));
    patch({ deckOp: op });
    let done = false;
    /** @type {unknown} */ let unknown = null; // the error of an answer that never arrived (or could not be read)
    try {
      try {
        const r = kind === 'create' ? await api.createDeck(op.requestId, pin, {}) : await api.activateDeck(/** @type {number} */ (deckId), op.requestId, pin, {});
        if (!store.isLatest(t)) return false;
        patch({ deckOp: null });
        done = true;
        say('success', kind === 'create'
          ? `Deck ${r.deck.label} of ${r.deck.cardCount} cards created. Activate it between rounds.`
          : `Deck ${r.deck.label} is active. Register the cartelas into it.`);
      } catch (err) {
        if (!store.isLatest(t)) return false;
        const code = codeOf(err);
        if (outcomeUnknown(err)) {
          patch({ deckOp: { ...op, state: 'unknown' } });
          unknown = err; // said after the deck list was loaded again
        } else {
          patch({ deckOp: null });
          if (code === 'not_operator' || QUIET.has(code)) report(err, label);
          else say('error', deckMessage(err, label));
        }
      }
      if (!store.isLatest(t)) return false;
      const loaded = await loadDecks();
      if (!store.isLatest(t)) return false;
      if (unknown !== null) {
        const decks = cartelaStateOf(store.get()).decks ?? null;
        const target = loaded && kind === 'activate' && decks !== null && decks.activeDeckId === deckId ? decks.decks.find((d) => d.id === deckId) ?? null : null;
        if (target !== null) {
          patch({ deckOp: null }); // the deck list shows the result: nothing is left to repeat
          done = true;
          say('success', `Deck ${target.label} is the active deck now, as the deck list shows. Register the cartelas into it.`);
        } else {
          say('error', `${label}: the outcome is not known (${textOf(unknown)}). Do it again: the same request is sent, so it cannot happen twice.`);
        }
      }
      if (kind === 'activate') void loadCartelas(); // the cartelas are those of the active deck
      return done;
    } finally {
      if (store.isLatest(t)) store.update((s) => withBusy(s, DECK_BUSY, false));
    }
  }

  /** The cartela numbers sold in the live round. With no live round there are none. */
  async function loadSold() {
    if (!signedIn()) return false;
    const live = liveRoundOf(store.get());
    const liveId = live === null ? null : live.round.id;
    if (soldFor !== undefined && soldFor !== liveId) { // the live round changed: a deck may have been activated between rounds
      void loadDecks();
      void loadCartelas();
    }
    soldFor = liveId;
    const t = store.begin(SOLD_BUSY);
    if (live === null) {
      patch({ sold: null });
      store.update((s) => withBusy(s, SOLD_BUSY, false)); // an earlier load, now stale, cannot clear it itself
      return true;
    }
    store.update((s) => withBusy(s, SOLD_BUSY, true));
    try {
      const r = await api.sales(live.round.id, {});
      if (!store.isLatest(t)) return false;
      patch({ sold: { roundId: r.roundId, numbers: r.sales.map((x) => x.cartelaNumber) } }); // the numbers only, never the labels
      return true;
    } catch (err) {
      if (store.isLatest(t)) report(err, 'Sold cartelas', () => void loadSold());
      return false;
    } finally {
      if (store.isLatest(t)) store.update((s) => withBusy(s, SOLD_BUSY, false));
    }
  }

  /**
   * Checks a registration against a GET /cartelas loaded now, after the answer. Says success only when every number is there.
   * @param {import('./store.js').Ticket} t @param {PendingRegistration} a @param {'registered' | 'unknown' | 'resent'} how
   */
  async function reconcile(t, a, how) {
    patch({ pending: { ...a, state: 'checking' } });
    const loaded = await loadCartelas();
    if (!store.isLatest(t)) return false;
    const have = new Set((cartelaStateOf(store.get()).list ?? []).map((c) => c.number));
    const n = a.numbers.length;
    const what = `${n} cartela${n === 1 ? '' : 's'}`;
    if (loaded && a.numbers.every((x) => have.has(x))) {
      patch({ pending: null });
      say('success', how === 'registered' ? `Registered ${what}: ${a.list}.` : `All ${what} of ${a.list} are registered, as the cartela list now shows.`);
      return true;
    }
    patch({ pending: { ...a, state: 'unconfirmed' } });
    if (!loaded) say('error', `The cartela list could not be loaded to confirm the registration of ${a.list}. Use Check the list again.`);
    else if (how === 'registered') say('error', `The server accepted ${a.list}, but the cartela list does not show all of it yet. Use Check the list again.`);
    else say('error', `The cartela list does not show ${a.list}: it may not have been registered. Check the list again, send the same list again, or set it aside.`);
    return false;
  }

  /** @param {PendingRegistration} a @param {boolean} again */
  async function send(a, again) {
    const t = store.begin(REGISTER_BUSY);
    store.update((s) => withBusy(s, REGISTER_BUSY, true));
    patch({ pending: { ...a, state: 'sending' } });
    try {
      /** @type {'registered' | 'unknown' | 'resent'} */ let how;
      try {
        await api.registerCartelas(a.list, {});
        how = 'registered';
      } catch (err) {
        if (!store.isLatest(t)) return false;
        const code = codeOf(err);
        if (code === 'not_operator' || QUIET.has(code)) {
          patch({ pending: null });
          report(err, 'Register');
          return false;
        }
        if (outcomeUnknown(err)) {
          say('error', `The registration of ${a.list} may or may not have been recorded: ${textOf(err)} Checking the cartela list…`);
          how = 'unknown';
        } else if (again && code === 'already_registered') {
          how = 'resent'; // the same list sent again: refused because it is registered, by the first request or by someone else
        } else {
          patch({ pending: null });
          say('error', registrationMessage(err));
          if (code === 'already_registered') void loadCartelas();
          return false;
        }
      }
      if (!store.isLatest(t)) return false; // signed out (or another account) meanwhile: nothing more for this attempt
      return await reconcile(t, a, how);
    } finally {
      if (store.isLatest(t)) store.update((s) => withBusy(s, REGISTER_BUSY, false));
    }
  }

  const pendingOf = () => cartelaStateOf(store.get()).pending;
  const free = () => signedIn() && !busy(REGISTER_BUSY);

  return {
    loadCartelas,
    loadSold,
    loadDecks,
    /** The tab opened. */
    open() {
      void loadDecks();
      void loadCartelas();
      void loadSold();
    },
    /** Reload the board: decks, cartelas, the round (its state gives the status words) and its sold cartelas. */
    reload() {
      void loadDecks();
      void loadCartelas();
      void deps.reloadOverview();
      void loadSold();
    },
    /** Create a new pending deck of 400 cards (main admin, PIN). @param {unknown} pin */
    createDeck(pin) {
      return deckCommand('create', null, pin);
    },
    /** Activate a pending deck between rounds (main admin, PIN). @param {number} deckId @param {unknown} pin */
    activateDeck(deckId, pin) {
      return deckCommand('activate', deckId, pin);
    },
    /** Register a list the operator confirmed. Refused while another registration runs or one is pending. @param {unknown} text */
    register(text) {
      if (!free() || pendingOf() !== null) return Promise.resolve(false);
      const c = checkList(text);
      if (!c.ok) {
        say('error', c.message);
        return Promise.resolve(false);
      }
      return send({ list: c.list, numbers: c.numbers, state: 'sending' }, false);
    },
    /** Check a pending registration against the list again. Sends no registration. */
    async checkAgain() {
      const p = pendingOf();
      if (!free() || p === null || p.state !== 'unconfirmed') return false;
      const t = store.begin(REGISTER_BUSY);
      store.update((s) => withBusy(s, REGISTER_BUSY, true));
      try {
        return await reconcile(t, p, 'resent');
      } finally {
        if (store.isLatest(t)) store.update((s) => withBusy(s, REGISTER_BUSY, false));
      }
    },
    /** Send the pending list again, on the operator's click only. */
    sendAgain() {
      const p = pendingOf();
      if (!free() || p === null || p.state !== 'unconfirmed') return Promise.resolve(false);
      return send(p, true);
    },
    /** Set a pending registration aside without sending anything. */
    setAside() {
      const p = pendingOf();
      if (!free() || p === null || p.state !== 'unconfirmed') return false;
      patch({ pending: null });
      say('info', `Set aside: ${p.list}. Reload the list before registering these numbers again.`);
      return true;
    },
  };
}
