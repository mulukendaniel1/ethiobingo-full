// @ts-check
// The dashboard's one state object (Stage S3a). Plain data, replaced (never mutated) on every change, then every subscriber runs.
// It holds what the backend last answered, and nothing secret: never the token (session.js), a password or a PIN.
// Loads are tracked per key with tickets: begin(key) hands out a ticket, and commit(ticket, patch) applies the answer only when
// it is still the newest load of that key AND no reset happened since. So an older answer never overwrites a newer one, and an
// answer that arrives after a sign-out, an expiry or another sign-in (reset) is dropped.

// Redesign UI-2: messages are the visible notifications (toasts). At most three are shown; a fourth pushes the oldest out, and it
// lives on in the notification history (notifications.js). Each has an id, so it can be closed by hand or by the success timer.
export const MESSAGE_LIMIT = 3;

/** @typedef {'info' | 'success' | 'warning' | 'error'} MessageKind */
/** @typedef {{ id: number, kind: MessageKind, text: string, section?: string, retry?: boolean }} Message section: the dashboard section it came from; retry: a failed load that offers Retry (redesign UI-3) */
/** @typedef {{ readonly key: string, readonly n: number, readonly resets: number }} Ticket */

export function initialState() {
  return {
    /** @type {'signed_out' | 'signing_in' | 'signed_in'} */ sessionStatus: 'signed_out',
    /** @type {null | { userId: string, isMainAdmin: boolean, role: string, actions: string[], pinSet: boolean }} */ sessionInfo: null,
    /** @type {string} */ connection: 'no_session',
    /** @type {'not_opened' | 'open' | 'closed' | 'blocked'} */ tvWindow: 'not_opened',
    /** @type {unknown} */ overview: null,
    /** @type {unknown} */ liveRound: null,
    /** @type {unknown} */ draws: null,
    /** @type {unknown} */ sales: null,
    /** @type {unknown} */ cartelas: null,
    cartelaFilter: '',
    /** @type {unknown} */ history: null,
    /** @type {unknown} */ historyDetail: null,
    /** @type {unknown} */ settings: null,
    /** @type {unknown} */ operators: null,
    /** @type {unknown} */ operatorAccounts: null, // B3d: the main admin's list of Physical operator accounts { list } (accountAdminActions.js); never a password
    /** @type {unknown} */ subscriptions: null, // the Subscriptions tab: { overview, history } (subscriptionActions.js)
    /** @type {unknown} */ mySubscription: null, // the Subscriptions tab of an operator: { mine, error } (myPaymentActions.js)
    /** @type {Readonly<Record<string, true>>} */ busy: {},
    /** @type {readonly Message[]} */ messages: [],
  };
}

/** @typedef {ReturnType<typeof initialState>} DashboardState */

// ---- pure updates ----------------------------------------------------------------------------------------------------------

/** @param {DashboardState} s @param {string} key @param {boolean} on @returns {DashboardState} */
export function withBusy(s, key, on) {
  const busy = { ...s.busy };
  if (on) busy[key] = true;
  else delete busy[key];
  return { ...s, busy };
}

/**
 * The newest MESSAGE_LIMIT messages, newest last. The id defaults to one more than the newest; the dashboard passes its own
 * counter, which a reset never restarts, so a timer of an earlier session can never close a later message.
 * @param {DashboardState} s @param {MessageKind} kind @param {string} text @param {number} [id]
 * @param {{ section?: string, retry?: boolean }} [extra] the section it came from, and whether it offers Retry (redesign UI-3)
 * @returns {DashboardState}
 */
export function withMessage(s, kind, text, id = (s.messages.at(-1)?.id ?? 0) + 1, extra = {}) {
  /** @type {Message} */
  const m = { id, kind, text: String(text), ...(extra.section ? { section: extra.section } : {}), ...(extra.retry === true ? { retry: true } : {}) };
  return { ...s, messages: [...s.messages, m].slice(-MESSAGE_LIMIT) };
}

/** One message closed (by hand, or by the success timer); no change when it is already gone. @param {DashboardState} s @param {number} id @returns {DashboardState} */
export function withoutMessage(s, id) {
  return s.messages.some((m) => m.id === id) ? { ...s, messages: s.messages.filter((m) => m.id !== id) } : s;
}

/** @param {DashboardState} s @returns {DashboardState} */
export function withoutMessages(s) {
  return { ...s, messages: [] };
}

// ---- the store -------------------------------------------------------------------------------------------------------------

/** @param {() => DashboardState} [init] */
export function createStore(init = initialState) {
  let state = init();
  let resets = 0;
  /** @type {Map<string, number>} */ const latest = new Map();
  /** @type {Set<(s: DashboardState) => void>} */ const listeners = new Set();

  const notify = () => {
    for (const fn of [...listeners]) {
      try {
        fn(state);
      } catch {
        /* one failing view must not stop the others */
      }
    }
  };

  /** @param {Ticket} t */
  const isLatest = (t) => t.resets === resets && latest.get(t.key) === t.n;

  return {
    get: () => state,

    /** @param {(s: DashboardState) => DashboardState} fn */
    update(fn) {
      state = fn(state);
      notify();
    },

    /** @param {Partial<DashboardState>} patch */
    set(patch) {
      state = { ...state, ...patch };
      notify();
    },

    /** Back to the start: on sign-out, expiry and another sign-in. Every outstanding ticket becomes stale. */
    reset() {
      resets += 1;
      latest.clear();
      state = init();
      notify();
    },

    /** @param {string} key @returns {Ticket} */
    begin(key) {
      const n = (latest.get(key) ?? 0) + 1;
      latest.set(key, n);
      return Object.freeze({ key, n, resets });
    },

    isLatest,

    /** Applies the answer of a load when it is still the newest one. @param {Ticket} t @param {Partial<DashboardState>} patch @returns {boolean} */
    commit(t, patch) {
      if (!isLatest(t)) return false;
      state = { ...state, ...patch };
      notify();
      return true;
    },

    /** @param {(s: DashboardState) => void} fn @returns {() => void} */
    subscribe(fn) {
      listeners.add(fn);
      return () => {
        listeners.delete(fn);
      };
    },
  };
}
