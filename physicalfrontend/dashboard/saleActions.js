// @ts-check
// The Sales tab's requests (Stage S3d-2b), the only module that sells a cartela. Its slot in the store:
//   sales  { selection, rounds, list, attempt, discarded }
//     selection  { followLiveRound, roundId }: while followLiveRound the tab shows the live round (it follows a new one); picking
//                an older round sets it false and keeps that round whatever the live round does; "Back to the live round" sets it
//                true again. Older rounds are read-only.
//     rounds     the newest 50 rounds of GET /rounds?limit=50, to pick from (id, number, state, price, player limit)
//     list       the shown round's GET /rounds/:id/sales. A seller is kept only as byMe: true when soldBy is the account
//                GET /session names (userId), false for another one, null when the session names none ("Operator"). soldBy
//                and the request ids of the sales are dropped at once.
//     attempt    the sale being sent or not settled: its round, its request id and its exact body
//     discarded  sales set aside unsettled: request id, round and cartela, and whether a late sale was announced
// Selling (POST /rounds/:id/sales { cartela, playerLabel, clientRequestId }):
//   - one attempt at a time, behind one lock released only by the latest store ticket; never while a round action runs, an
//     attempt is unsettled, or the shown round is not the live selling round. A reset (sign-out, expiry, another account)
//     drops every answer and every attempt.
//   - each new attempt gets a new rules.js newClientRequestId; its body is frozen and never rebuilt. 201 is a sale, 200 the same
//     request already recorded (the backend checks the request id before the round state, so a repeat always gets the
//     original answer). A definite refusal (4xx) ends the attempt: nothing was sold.
//   - no answer, an unreadable one or a 5xx leaves the attempt uncertain. Nothing is ever sent again by itself. The operator
//     checks the attempt's own round's sales (found: sold; the cartela sold by another request: not sold; neither: not there
//     yet), sends the same body with the same id to the same round again, or, after a check, sets it aside.
//   - set aside: the id goes into discarded FIRST, then that round's sales are loaded at once. Every later load of a round's
//     sales (this tab, a sales event, the background checks below) is compared with the discarded ids of that round; a late
//     sale is announced once, by cartela and round, never by player label or account.
//   - background checks (checkDiscarded, on every sales refresh): each round that still has unannounced discarded ids and is
//     not reloaded anyway gets one GET of its sales. The answer is only compared with those ids; it never changes the
//     selection or what the tab shows. events.js (frozen) does not say which round an event is about, so every sales
//     refresh checks every such round.
// Player labels are shown in the list only (text) and are never in a message. A label is held in memory for an unsettled
// attempt only, so the same body can be sent again.

import { checkSaleInput } from './saleRules.js';
import { newBusinessText } from './subscriptionRules.js';
import { ROUND_BUSY, liveRoundOf } from './roundActions.js';
import { canSell, newClientRequestId } from './rules.js';
import { withBusy } from './store.js';

/** @typedef {import('./store.js').DashboardState} DashboardState */
/** @typedef {import('./saleRules.js').SaleRow} SaleRow */
/** @typedef {{ id: string, roundNumber: number, state: string, priceSantim: number, playerLimit: number }} RoundItem */
/** @typedef {{ cartela: number, playerLabel: string, clientRequestId: string }} SaleBody */
/** @typedef {{ id: string, roundId: string, roundNumber: number, body: Readonly<SaleBody>, cartelaNumber: number, cartelaCode: string, state: 'sending' | 'checking' | 'uncertain' | 'not_found' }} Attempt */
/** @typedef {{ id: string, roundId: string, roundNumber: number, cartelaNumber: number, cartelaCode: string, announced: boolean }} Discarded */
/**
 * @typedef {{
 *   selection: { followLiveRound: boolean, roundId: string | null },
 *   rounds: RoundItem[] | null,
 *   list: { roundId: string, saleCount: number, playerCount: number, sales: SaleRow[] } | null,
 *   attempt: Attempt | null,
 *   discarded: Discarded[],
 * }} SaleState
 */

export const LIST_BUSY = 'sales-list';
export const ROUNDS_BUSY = 'sale-rounds';
export const SALE_BUSY = 'sale';
export const ROUND_LIMIT = 50;

const QUIET = new Set(['stale_session', 'cancelled', 'session_ended', 'no_session']); // already handled, or no longer relevant
const UNKNOWN_OUTCOME = new Set(['timeout', 'network', 'bad_response']); // the sale may have been recorded

/** @type {SaleState} */
const EMPTY = Object.freeze({ selection: Object.freeze({ followLiveRound: true, roundId: null }), rounds: null, list: null, attempt: null, discarded: [] });

/** @param {DashboardState} s @returns {SaleState} */
export function saleStateOf(s) {
  return /** @type {SaleState | null} */ (s.sales) ?? EMPTY;
}

/** The round the tab shows: the live round while following it, else the picked one. @param {DashboardState} s */
export function shownRoundId(s) {
  const sel = saleStateOf(s).selection;
  return sel.followLiveRound ? (liveRoundOf(s)?.round.id ?? null) : sel.roundId;
}

/** The shown round's facts: the live round's from GET /dashboard, an older one's from the round list. @param {DashboardState} s @returns {RoundItem | null} */
export function shownRound(s) {
  const id = shownRoundId(s);
  if (id === null) return null;
  const live = liveRoundOf(s);
  if (live !== null && live.round.id === id) return { id, roundNumber: live.round.roundNumber, state: live.round.state, priceSantim: live.round.priceSantim, playerLimit: live.round.playerLimit };
  return (saleStateOf(s).rounds ?? []).find((r) => r.id === id) ?? null;
}

/** The account GET /session names, or null when it names none. @param {DashboardState} s */
const accountOf = (s) => (s.sessionInfo !== null && typeof s.sessionInfo.userId === 'string' && s.sessionInfo.userId !== '' ? s.sessionInfo.userId : null);

/**
 * Whether a sale can be sent now, and why not.
 * @param {DashboardState} s @returns {{ allowed: boolean, reason: string }}
 */
export function sellState(s) {
  const no = (/** @type {string} */ reason) => ({ allowed: false, reason });
  if (s.sessionStatus !== 'signed_in') return no('Not signed in.');
  if (!(s.sessionInfo?.actions ?? []).includes('cartela.sell')) return no('This account cannot sell cartelas.');
  const c = saleStateOf(s);
  const live = liveRoundOf(s);
  if (!c.selection.followLiveRound && c.selection.roundId !== (live?.round.id ?? null)) return no('An older round is shown: it is read-only.');
  if (live === null) return no('No live round: nothing can be sold.');
  if (!canSell(live.round.state)) return no(`Round ${live.round.roundNumber} is not selling cartelas.`);
  if (c.attempt !== null) return no(c.attempt.state === 'sending' ? 'A sale is being sent.' : 'Settle the sale below first.');
  if (s.busy[SALE_BUSY] === true) return no('A sale is being checked.');
  if (s.busy[ROUND_BUSY] === true) return no('A round action is running.');
  if (c.list === null || c.list.roundId !== live.round.id || s.busy[LIST_BUSY] === true) return no("Loading this round's sales…");
  return { allowed: true, reason: '' };
}

/** @param {unknown} err */
const codeOf = (err) => (typeof err === 'object' && err !== null && typeof /** @type {{ code?: unknown }} */ (err).code === 'string' ? /** @type {{ code: string }} */ (err).code : 'unknown');
/** @param {unknown} err */
const statusOf = (err) => (typeof err === 'object' && err !== null && typeof /** @type {{ status?: unknown }} */ (err).status === 'number' ? /** @type {{ status: number }} */ (err).status : 0);
/** @param {unknown} err */
const textOf = (err) => (err instanceof Error && err.message !== '' ? err.message : 'Something went wrong.');
/** @param {unknown} err */
const detailsOf = (err) => /** @type {Record<string, unknown>} */ ((typeof err === 'object' && err !== null && /** @type {{ details?: unknown }} */ (err).details) || {});

/** A sale whose outcome is not known: the backend may have recorded it. @param {unknown} err */
export function outcomeUnknown(err) {
  return UNKNOWN_OUTCOME.has(codeOf(err)) || statusOf(err) >= 500;
}

/** @param {{ cartelaNumber: number, cartelaCode: string, roundNumber: number }} a */
const what = (a) => `cartela ${a.cartelaCode} (number ${a.cartelaNumber}) in round ${a.roundNumber}`;

/** The words for a definite refusal of a sale: nothing was sold. Never the player label. @param {unknown} err @param {Attempt} a */
export function refusalMessage(err, a) {
  const code = codeOf(err);
  const field = detailsOf(err)['field'];
  const reason = detailsOf(err)['reason'];
  const refused = newBusinessText(code); // B1: the account or subscription check refused a new sale (403)
  if (refused !== null) return `Not sold: ${refused}`;
  if (code === 'already_sold') return `Not sold: ${what(a)} is already sold.`;
  if (code === 'round_not_selling') return `Not sold: round ${a.roundNumber} is no longer selling cartelas.`;
  if (code === 'player_limit_reached') return `Not sold: round ${a.roundNumber} has reached its player limit. Only a player already in the round can buy more cartelas.`;
  if (code === 'not_registered') return `Not sold: cartela ${a.cartelaCode} (number ${a.cartelaNumber}) is not registered.`;
  if (code === 'round_not_found') return `Not sold: round ${a.roundNumber} was not found.`;
  if (code === 'idempotency_conflict') return `Not sold: the request id of this sale was already used in round ${a.roundNumber} for another sale. Enter the sale again.`;
  if (code === 'invalid_input' && field === 'playerLabel') return `Not sold: the player label was refused (${typeof reason === 'string' ? reason.replace(/_/g, ' ') : 'not valid'}).`;
  if (code === 'invalid_input' && field === 'cartela') return `Not sold: the cartela was refused (${typeof reason === 'string' ? reason.replace(/_/g, ' ') : 'not valid'}).`;
  return `Not sold: ${textOf(err)}`;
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
export function makeSaleActions(deps) {
  const { api, store, say } = deps;
  const newRequestId = deps.newRequestId ?? (() => newClientRequestId());
  const signedIn = () => store.get().sessionStatus === 'signed_in';
  /** @param {Partial<SaleState>} fields */
  const patch = (fields) => store.update((s) => ({ ...s, sales: { ...saleStateOf(s), ...fields } }));
  let checks = 0; // background check tickets: one key each, so only a reset makes one stale

  /** @param {unknown} err @param {string} label @param {() => void} [retry] a failed load: Retry (redesign UI-3) */
  const report = (err, label, retry) => {
    const code = codeOf(err);
    if (code === 'not_operator') {
      deps.notAllowed(); // S3d-0: no longer on the allowlist
      return;
    }
    if (!QUIET.has(code)) say('error', `${label}: ${textOf(err)}`, [], retry === undefined ? {} : { retry }); // a load: Retry (redesign UI-3)
  };

  /**
   * Compares a round's sales with the discarded ids of that round. Each late sale is announced once; the entry is marked
   * before the words are said, so no second load can say them again.
   * @param {string} roundId @param {readonly { clientRequestId: string }[]} sales
   */
  function announce(roundId, sales) {
    const pending = saleStateOf(store.get()).discarded.filter((d) => d.roundId === roundId && !d.announced);
    if (pending.length === 0) return;
    const ids = new Set(sales.map((x) => x.clientRequestId));
    const found = pending.filter((d) => ids.has(d.id));
    if (found.length === 0) return;
    const done = new Set(found.map((d) => d.id));
    patch({ discarded: saleStateOf(store.get()).discarded.map((d) => (done.has(d.id) ? { ...d, announced: true } : d)) });
    for (const d of found) say('info', `A sale you set aside was recorded after all: ${what(d)}.`);
  }

  /** @param {Awaited<ReturnType<typeof api.sales>>['sales'][number]} x @param {string | null} me @returns {SaleRow} */
  const row = (x, me) => ({ id: x.id, cartelaNumber: x.cartelaNumber, cartelaCode: x.cartelaCode, playerLabel: x.playerLabel, priceSantim: x.priceSantim, byMe: me === null ? null : x.soldBy === me, soldAt: x.soldAt });

  /** The shown round's sales. Also compared with the discarded ids of that round. */
  async function loadSales() {
    if (!signedIn()) return false;
    const roundId = shownRoundId(store.get());
    const t = store.begin(LIST_BUSY);
    if (roundId === null) {
      patch({ list: null });
      store.update((s) => withBusy(s, LIST_BUSY, false)); // an earlier load, now stale, cannot clear it itself
      return true;
    }
    const g = store.begin(`sale-check:${(checks += 1)}`);
    store.update((s) => withBusy(s, LIST_BUSY, true));
    try {
      const r = await api.sales(roundId, {});
      if (store.isLatest(g)) announce(roundId, r.sales); // the same session: true even when a newer load replaced this one
      if (!store.isLatest(t)) return false;
      if (shownRoundId(store.get()) !== roundId) return false; // another round was picked meanwhile: not shown
      const me = accountOf(store.get());
      patch({ list: { roundId: r.roundId, saleCount: r.saleCount, playerCount: r.playerCount, sales: r.sales.map((x) => row(x, me)) } });
      return true;
    } catch (err) {
      if (store.isLatest(t)) report(err, 'Sales', () => void loadSales());
      return false;
    } finally {
      if (store.isLatest(t)) store.update((s) => withBusy(s, LIST_BUSY, false));
    }
  }

  /** One round's sales, loaded only to compare them with that round's discarded ids. Changes nothing the tab shows. @param {string} roundId @param {boolean} quiet */
  async function checkRound(roundId, quiet) {
    const g = store.begin(`sale-check:${(checks += 1)}`);
    try {
      const r = await api.sales(roundId, {});
      if (!store.isLatest(g)) return false; // signed out (or another account) meanwhile
      announce(roundId, r.sales);
      return true;
    } catch (err) {
      if (!store.isLatest(g)) return false;
      if (codeOf(err) === 'not_operator') deps.notAllowed();
      else if (!quiet && !QUIET.has(codeOf(err))) say('error', `Could not check round sales now: ${textOf(err)} It is checked again on the next sales update.`);
      return false;
    }
  }

  /** @param {Attempt} a */
  async function send(a) {
    const t = store.begin(SALE_BUSY);
    store.update((s) => withBusy(s, SALE_BUSY, true));
    patch({ attempt: { ...a, state: 'sending' } });
    try {
      const r = await api.sell(a.roundId, a.body, {});
      if (!store.isLatest(t)) return false;
      patch({ attempt: null });
      say('success', r.replayed ? `Already recorded: ${what(a)}.` : `Sold ${what(a)}.`);
      void loadSales();
      return true;
    } catch (err) {
      if (!store.isLatest(t)) return false;
      const code = codeOf(err);
      if (code === 'not_operator' || QUIET.has(code)) {
        patch({ attempt: null });
        report(err, 'Sell');
        return false;
      }
      if (outcomeUnknown(err)) {
        patch({ attempt: { ...a, state: 'uncertain' } });
        say('error', `The sale of ${what(a)} may or may not have been recorded: ${textOf(err)} Nothing is sent again by itself: check the round's sales.`);
        return false;
      }
      patch({ attempt: null });
      say('error', refusalMessage(err, a));
      if (code === 'already_sold') void loadSales();
      return false;
    } finally {
      if (store.isLatest(t)) store.update((s) => withBusy(s, SALE_BUSY, false));
    }
  }

  const attemptOf = () => saleStateOf(store.get()).attempt;
  const free = () => signedIn() && store.get().busy[SALE_BUSY] !== true;

  /** The newest rounds, to pick from. */
  async function loadRounds() {
    if (!signedIn()) return false;
    const t = store.begin(ROUNDS_BUSY);
    store.update((s) => withBusy(s, ROUNDS_BUSY, true));
    try {
      const list = await api.rounds(ROUND_LIMIT, {});
      if (!store.isLatest(t)) return false;
      patch({ rounds: list.map((r) => ({ id: r.id, roundNumber: r.roundNumber, state: r.state, priceSantim: r.priceSantim, playerLimit: r.playerLimit })) });
      return true;
    } catch (err) {
      if (store.isLatest(t)) report(err, 'Rounds', () => void loadRounds());
      return false;
    } finally {
      if (store.isLatest(t)) store.update((s) => withBusy(s, ROUNDS_BUSY, false));
    }
  }

  return {
    loadSales,
    loadRounds,
    /**
     * Every sales refresh: one background load per round that still has unannounced discarded ids, except the shown round when
     * the tab reloads it anyway. @param {boolean} shownReloaded
     */
    checkDiscarded(shownReloaded) {
      if (!signedIn()) return Promise.resolve([]);
      const skip = shownReloaded ? shownRoundId(store.get()) : null;
      const rounds = [...new Set(saleStateOf(store.get()).discarded.filter((d) => !d.announced).map((d) => d.roundId))].filter((id) => id !== skip);
      return Promise.all(rounds.map((id) => checkRound(id, true)));
    },
    /** Picks a round to show. The live round means following it again. @param {string} roundId */
    selectRound(roundId) {
      const liveId = liveRoundOf(store.get())?.round.id ?? null;
      patch({ selection: roundId === liveId ? { followLiveRound: true, roundId: null } : { followLiveRound: false, roundId } });
      return loadSales();
    },
    /** Back to following the live round. */
    followLive() {
      patch({ selection: { followLiveRound: true, roundId: null } });
      return loadSales();
    },
    /**
     * Sells a cartela of the live round, checked first. A new attempt, with a new request id.
     * @param {unknown} cartelaText @param {unknown} labelText
     */
    submit(cartelaText, labelText) {
      const s = store.get();
      if (!sellState(s).allowed) return Promise.resolve(false);
      const c = checkSaleInput(cartelaText, labelText);
      if (!c.ok) {
        say('error', c.message);
        return Promise.resolve(false);
      }
      const live = /** @type {NonNullable<ReturnType<typeof liveRoundOf>>} */ (liveRoundOf(s));
      const a0 = { cartelaNumber: c.cartelaNumber, cartelaCode: c.cartelaCode, roundNumber: live.round.roundNumber };
      if ((saleStateOf(s).list?.sales ?? []).some((x) => x.cartelaNumber === c.cartelaNumber)) {
        say('error', `Not sent: ${what(a0)} is already sold.`);
        return Promise.resolve(false);
      }
      const id = newRequestId();
      return send({ ...a0, id, roundId: live.round.id, body: Object.freeze({ cartela: c.cartelaNumber, playerLabel: c.playerLabel, clientRequestId: id }), state: 'sending' });
    },
    /** Checks an unsettled attempt against its own round's sales. Sends no sale. */
    async check() {
      const a = attemptOf();
      if (!free() || a === null || (a.state !== 'uncertain' && a.state !== 'not_found')) return false;
      const t = store.begin(SALE_BUSY);
      store.update((s) => withBusy(s, SALE_BUSY, true));
      patch({ attempt: { ...a, state: 'checking' } });
      try {
        const r = await api.sales(a.roundId, {});
        if (!store.isLatest(t)) return false;
        announce(a.roundId, r.sales);
        if (shownRoundId(store.get()) === a.roundId) void loadSales();
        if (r.sales.some((x) => x.clientRequestId === a.id)) {
          patch({ attempt: null });
          say('success', `Sold ${what(a)}: found in the round's sales.`);
          return true;
        }
        if (r.sales.some((x) => x.cartelaNumber === a.cartelaNumber)) {
          patch({ attempt: null });
          say('error', `Not sold by this attempt: ${what(a)} was sold by another sale.`);
          return false;
        }
        patch({ attempt: { ...a, state: 'not_found' } });
        say('info', `Not in the sales of round ${a.roundNumber} yet: cartela ${a.cartelaCode}. The server may still have been working on it. Send the same sale again, or set it aside.`);
        return false;
      } catch (err) {
        if (!store.isLatest(t)) return false;
        patch({ attempt: a });
        report(err, 'Check');
        return false;
      } finally {
        if (store.isLatest(t)) store.update((s) => withBusy(s, SALE_BUSY, false));
      }
    },
    /** Sends the same body with the same request id to the same round again, on the operator's click only. */
    retry() {
      const a = attemptOf();
      if (!free() || a === null || (a.state !== 'uncertain' && a.state !== 'not_found')) return Promise.resolve(false);
      return send(a);
    },
    /** Sets a checked attempt aside: its id is kept first, then its round's sales are loaded at once and compared. */
    setAside() {
      const a = attemptOf();
      if (!free() || a === null || a.state !== 'not_found') return Promise.resolve(false);
      const entry = { id: a.id, roundId: a.roundId, roundNumber: a.roundNumber, cartelaNumber: a.cartelaNumber, cartelaCode: a.cartelaCode, announced: false };
      patch({ attempt: null, discarded: [...saleStateOf(store.get()).discarded, entry] });
      say('info', `Set aside: ${what(a)}. If it was recorded after all, you will be told.`);
      return shownRoundId(store.get()) === a.roundId ? loadSales() : checkRound(a.roundId, false);
    },
    /** The tab opened. */
    open() {
      void loadRounds();
      void loadSales();
    },
    /** Reload the round list, the overview (the live round) and the shown round's sales. */
    reload() {
      void loadRounds();
      void deps.reloadOverview();
      void loadSales();
    },
  };
}
