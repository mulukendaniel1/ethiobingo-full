// @ts-check
// The TV window (Stage S3b). The TV is an extended display of this laptop (HDMI or VGA): a second window of the same browser,
// opened here with window.open on this page's own origin, which the operator drags to the TV and puts in full screen. It reads
// the operator session through window.opener (tv/tvSession.js, S2): no TV login, no pairing, nothing sent to it from here.
//   open()   from a click only (so pop-up blockers allow it). A TV window this page already opened and that is still open is
//            focused, not opened again. window.open answering null (or throwing) means the browser blocked it.
//   status   only what this page can see of the WINDOW: not opened, open, closed, blocked. 'open' does NOT mean the TV is connected,
//            on screen or showing the game: the TV page shows its own connection state.
// The window is never given 'noopener' (the TV needs its opener) and the handle is kept in this module only.

export const TV_URL = '/tv/index.html';
export const TV_WINDOW_NAME = 'physical-tv';
export const TV_FEATURES = 'popup=yes,width=1280,height=720';
export const WATCH_MS = 1000;

/** @typedef {'not_opened' | 'open' | 'closed' | 'blocked'} TvWindowState */

/** @param {TvWindowState} state */
export function tvWindowLabel(state) {
  if (state === 'open') return 'TV window: open in this browser (the TV page shows its own connection)';
  if (state === 'closed') return 'TV window: closed';
  if (state === 'blocked') return 'TV window: blocked by the browser. Allow pop-ups for this page, then press Open TV again.';
  return 'TV window: not opened';
}

/**
 * @param {{
 *   win: { open(url: string, name: string, features: string): unknown },
 *   onChange?: (state: TvWindowState) => void,
 *   setTimer?: (fn: () => void, ms: number) => unknown,
 *   clearTimer?: (id: unknown) => void,
 * }} opts
 */
export function createTvControl(opts) {
  const setTimer = opts.setTimer ?? ((fn, ms) => setInterval(fn, ms));
  const clearTimer = opts.clearTimer ?? ((id) => clearInterval(/** @type {ReturnType<typeof setInterval>} */ (id)));
  /** @type {{ closed?: unknown, focus?: () => void } | null} */ let tv = null;
  /** @type {TvWindowState} */ let state = 'not_opened';
  /** @type {unknown} */ let timer = null;

  /** @param {TvWindowState} next */
  const set = (next) => {
    if (next === state) return;
    state = next;
    try {
      opts.onChange?.(state);
    } catch {
      /* a failing listener does not change the window */
    }
  };

  const unwatch = () => {
    if (timer !== null) clearTimer(timer);
    timer = null;
  };

  const isOpen = () => {
    try {
      return tv !== null && tv.closed !== true;
    } catch {
      return false;
    }
  };

  const check = () => {
    if (isOpen()) return;
    tv = null;
    unwatch();
    if (state === 'open') set('closed');
  };

  return {
    /** @returns {TvWindowState} */
    open() {
      if (isOpen()) {
        try {
          tv?.focus?.();
        } catch {
          /* focus is a courtesy */
        }
        return state;
      }
      /** @type {unknown} */ let w = null;
      try {
        w = opts.win.open(TV_URL, TV_WINDOW_NAME, TV_FEATURES);
      } catch {
        w = null;
      }
      if (typeof w !== 'object' || w === null) {
        tv = null;
        set('blocked');
        return state;
      }
      tv = /** @type {{ closed?: unknown, focus?: () => void }} */ (w);
      set('open');
      unwatch();
      timer = setTimer(check, WATCH_MS);
      return state;
    },
    status: () => state,
    /** Re-reads the window now (on focus or visibility changes). */
    check,
    /** Stops watching. The TV window itself is left as it is. */
    dispose: unwatch,
  };
}
