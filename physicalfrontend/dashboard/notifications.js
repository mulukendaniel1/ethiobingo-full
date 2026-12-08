// @ts-check
// The notification history (redesign UI-2). Every notification the dashboard shows (dashboard.js notify) is also recorded here:
// the newest HISTORY_LIMIT, newest first, with an unread count for the bell (notificationView.js).
//   storage   the browser's sessionStorage of this tab, under one key, and nowhere else in the dashboard: so the history survives a
//             refresh of the page and ends with the browser tab. Each record holds exactly three fields: the type, the message
//             shown and the time. Never a token, a password, a PIN or an answer of the server. Anything read back that is not such a
//             record is dropped. A browser that refuses storage keeps the history in memory only.
//   masking   (owner decision 1) the history keeps a safe version of the message, never a raw operator account id or cartela
//             code: every printed cartela code (PB-007-3) becomes [cartela code], and every value the caller names (operatorActions.js
//             names the operator id) becomes [operator id], as a whole token. The toast on screen keeps the original text.
//             Payment day counts and cartela numbers stay.
//   unread    counted in memory only (it is not one of the three stored fields), so a refresh starts at zero.
//   timer     the one approved timer of UI-2: a success notification closes itself after SUCCESS_MS. Errors, warnings and
//             information stay until closed by hand or pushed out by newer ones (store.js MESSAGE_LIMIT).
// No request, no import of the API, no DOM: the view reads list() and unread(). Its one import is the shared time format.

import { formatTimestamp } from './timeFormat.js';

export const HISTORY_LIMIT = 50;
export const SUCCESS_MS = 5000;
export const STORAGE_KEY = 'ethioBingoPhysical.notifications.v1';
const TEXT_LIMIT = 2000;
export const MASKED_ID = '[operator id]';
export const MASKED_CODE = '[cartela code]';
const CARTELA_CODE = /\bPB-\d{3}-\d\b/gi; // the printed form (physicalbackend domain/cartela.ts formatCartelaCode), any case
/** @type {ReadonlySet<string>} */
const TYPES = new Set(['info', 'success', 'warning', 'error']);

/** @typedef {import('./store.js').MessageKind} NoticeType */
/** @typedef {{ readonly type: NoticeType, readonly message: string, readonly time: number }} NoticeRecord */
/** @typedef {{ getItem: (key: string) => string | null, setItem: (key: string, value: string) => void, removeItem: (key: string) => void }} NoticeStorage */

/** A time as "03 Dec 2026, 10:59" in Addis Ababa; "—" when it is missing or not a time (timeFormat.js, redesign UI-3). */
export const formatNoticeTime = formatTimestamp;

/**
 * The safe version kept in the history: each value of mask (an operator id) as a whole token becomes [operator id], every
 * cartela code becomes [cartela code].
 * @param {unknown} message @param {readonly string[]} [mask]
 */
export function historyText(message, mask = []) {
  let s = String(message);
  for (const v of mask) {
    if (typeof v !== 'string' || v === '') continue;
    const lit = v.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    s = s.replace(new RegExp(`(?<![A-Za-z0-9_-])${lit}(?![A-Za-z0-9_-])`, 'g'), MASKED_ID);
  }
  return s.replace(CARTELA_CODE, MASKED_CODE).slice(0, TEXT_LIMIT);
}

/** @param {unknown} r @returns {r is NoticeRecord} */
function isRecord(r) {
  if (typeof r !== 'object' || r === null || Array.isArray(r)) return false;
  const o = /** @type {Record<string, unknown>} */ (r);
  return Object.keys(o).length === 3 && typeof o['type'] === 'string' && TYPES.has(o['type'])
    && typeof o['message'] === 'string' && o['message'].length <= TEXT_LIMIT
    && typeof o['time'] === 'number' && Number.isFinite(o['time']);
}

/**
 * The history as stored: the valid records only, at most HISTORY_LIMIT; anything else (missing, not JSON, another shape) is empty.
 * @param {unknown} raw @returns {NoticeRecord[]}
 */
export function parseHistory(raw) {
  if (typeof raw !== 'string') return [];
  try {
    const v = JSON.parse(raw);
    return Array.isArray(v) ? v.filter(isRecord).slice(0, HISTORY_LIMIT).map((r) => Object.freeze({ type: r.type, message: historyText(r.message), time: r.time })) : [];
  } catch {
    return [];
  }
}

/** The tab's session storage, or null when the browser refuses it. @param {unknown} win @returns {NoticeStorage | null} */
function storageOf(win) {
  try {
    const s = /** @type {{ sessionStorage?: NoticeStorage }} */ (win ?? {}).sessionStorage;
    return s ?? null;
  } catch {
    return null;
  }
}

/**
 * @param {{
 *   win?: unknown,
 *   now?: () => number,
 *   setTimer?: (fn: () => void, ms: number) => unknown,
 *   clearTimer?: (id: unknown) => void,
 * }} [opts]
 */
export function createNotificationCenter(opts = {}) {
  const storage = storageOf(opts.win);
  const now = opts.now ?? (() => Date.now());
  // unref: under Node (the tests) a pending close does not hold the process open; in a browser the id is a number and it is a no-op
  const setTimer = opts.setTimer ?? ((fn, ms) => {
    const t = setTimeout(fn, ms);
    /** @type {{ unref?: () => void }} */ (/** @type {unknown} */ (t)).unref?.();
    return t;
  });
  const clearTimer = opts.clearTimer ?? ((id) => clearTimeout(/** @type {ReturnType<typeof setTimeout>} */ (id)));
  /** @type {readonly NoticeRecord[]} */ let history = [];
  try {
    history = parseHistory(storage?.getItem(STORAGE_KEY) ?? null);
  } catch {
    history = [];
  }
  let unread = 0;
  let open = false;
  /** @type {Set<unknown>} */ const timers = new Set();
  /** @type {Set<() => void>} */ const listeners = new Set();

  const save = () => {
    try {
      if (history.length === 0) storage?.removeItem(STORAGE_KEY);
      else storage?.setItem(STORAGE_KEY, JSON.stringify(history));
    } catch {
      /* storage full or refused: the history stays in memory for this page */
    }
  };
  const changed = () => {
    for (const fn of [...listeners]) {
      try {
        fn();
      } catch {
        /* one failing view must not stop the others */
      }
    }
  };

  return {
    /**
     * Records one notification, newest first, in its safe version (historyText).
     * @param {NoticeType} type @param {string} message @param {readonly string[]} [mask] values to hide (an operator id)
     */
    record(type, message, mask = []) {
      const entry = Object.freeze({ type: TYPES.has(type) ? type : 'info', message: historyText(message, mask), time: now() });
      history = [entry, ...history].slice(0, HISTORY_LIMIT);
      if (!open) unread = Math.min(unread + 1, HISTORY_LIMIT);
      save();
      changed();
    },
    /** @returns {readonly NoticeRecord[]} newest first */
    list: () => history,
    unread: () => unread,
    isOpen: () => open,
    /** The history panel opened or closed; opening it reads everything. @param {boolean} on */
    setOpen(on) {
      if (open === on && (!on || unread === 0)) return;
      open = on;
      if (on) unread = 0;
      changed();
    },
    /** Clear all: the history, its stored copy and the unread count. */
    clear() {
      history = [];
      unread = 0;
      save();
      changed();
    },
    /** The success timer: fn runs once after SUCCESS_MS unless cancelled first. @param {() => void} fn */
    autoClose(fn) {
      const id = setTimer(() => {
        timers.delete(id);
        fn();
      }, SUCCESS_MS);
      timers.add(id);
    },
    /** Stops every pending success timer (a session change: the messages they would close are gone). */
    cancelTimers() {
      for (const id of timers) clearTimer(id);
      timers.clear();
    },
    pendingTimers: () => timers.size,
    /** @param {() => void} fn */
    subscribe(fn) {
      listeners.add(fn);
      return () => listeners.delete(fn);
    },
  };
}

/** @typedef {ReturnType<typeof createNotificationCenter>} NotificationCenter */
