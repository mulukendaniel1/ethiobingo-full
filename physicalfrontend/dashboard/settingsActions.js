// @ts-check
// The Settings tab's requests (Stage S3e-2), the only module that calls GET /settings and PATCH /settings/:key. Its slot in the
// store (store.js, reserved since S3a):
//   settings  { list }  the settings as GET /settings (or the last PATCH) returned them, without who changed them (updatedBy, an
//                       internal account id, is dropped at once). Nothing secret: never a PIN.
// A save (PATCH /settings/:key { value, expectedVersion, pin }; main admin, fresh check and PIN on the backend):
//   - one at a time, behind one lock (SETTING_SAVE_BUSY) released only by the latest store ticket; a reset (sign-out, expiry,
//     another account) makes every answer stale, and api.js drops an answer of an older session anyway (stale_session).
//   - the PIN reaches this module only as an argument and goes straight into api.js, which puts it in the request body only.
//   - nothing is ever sent again by itself.
//   - 409 version_conflict: this request was not saved; the settings are loaded again (read only) and the new value is named.
//   - an answer that never arrived (timeout, lost connection, unreadable answer, a 5xx other than pin_check_unavailable): the
//     settings are loaded once (read only) and compared with what was sent. The wording never claims that this request saved it:
//     another main admin may have sent the same value.
//   - every other answer is a definite refusal: nothing was saved; the reason is said.

import { outcomeUnknown } from './pinActions.js';
import { LIMIT_TEXT, lockText } from './pinRules.js';
import { COMMISSION_KEY, INTERVAL_KEY, toRow, valueText } from './settingsRules.js';
import { withBusy } from './store.js';

/** @typedef {import('./store.js').DashboardState} DashboardState */
/** @typedef {import('./settingsRules.js').SettingRow} SettingRow */
/** @typedef {{ list: SettingRow[] | null }} SettingsState */
/**
 * What a load or a save came to.
 * @typedef {{ kind: 'done', list: SettingRow[] }
 *   | { kind: 'saved' }
 *   | { kind: 'refused' }
 *   | { kind: 'conflict' }
 *   | { kind: 'not_saved' }
 *   | { kind: 'matches' }
 *   | { kind: 'differs' }
 *   | { kind: 'uncertain' }
 *   | { kind: 'failed' }
 *   | { kind: 'busy' }
 *   | { kind: 'stale' }} SettingsOutcome
 */

export const SETTINGS_BUSY = 'settings';
export const SETTING_SAVE_BUSY = 'setting-save';

const QUIET = new Set(['stale_session', 'cancelled', 'session_ended', 'no_session']); // already handled, or no longer relevant
/** @type {SettingsOutcome} */ const STALE = Object.freeze({ kind: 'stale' });
/** @type {SettingsState} */ const EMPTY = Object.freeze({ list: null });

/** @param {DashboardState} s @returns {SettingsState} */
export function settingsStateOf(s) {
  return /** @type {SettingsState | null} */ (s.settings) ?? EMPTY;
}

/** @param {unknown} err */
const codeOf = (err) => (typeof err === 'object' && err !== null && typeof /** @type {{ code?: unknown }} */ (err).code === 'string' ? /** @type {{ code: string }} */ (err).code : 'unknown');
/** @param {unknown} err */
const textOf = (err) => (err instanceof Error && err.message !== '' ? err.message : 'Something went wrong.');
/** @param {unknown} err */
const detailsOf = (err) => /** @type {Record<string, unknown>} */ ((typeof err === 'object' && err !== null && /** @type {{ details?: unknown }} */ (err).details) || {});
/** @param {unknown} err */
const retryOf = (err) => (typeof err === 'object' && err !== null ? /** @type {{ retryAfterMs?: unknown }} */ (err).retryAfterMs : undefined);

/** The name of a setting in messages. @param {string} key */
export function settingName(key) {
  if (key === COMMISSION_KEY) return 'The operator commission';
  if (key === INTERVAL_KEY) return 'The automatic draw interval';
  return `The setting ${key}`;
}

/**
 * The words for a definite refusal: nothing was saved. Never holds a PIN: the backend never echoes one, only safe details are read.
 * @param {unknown} err @param {number} nowMs @param {unknown} timeZone
 */
export function saveRefusalMessage(err, nowMs, timeZone) {
  const code = codeOf(err);
  if (code === 'pin_rejected') return `Not saved: the PIN is wrong. ${LIMIT_TEXT}`;
  if (code === 'pin_locked') return `Not saved: too many wrong PINs. ${lockText(retryOf(err), nowMs, timeZone)}`;
  if (code === 'pin_not_set') return 'Not saved: this account has no PIN. Set one on the Account tab first.';
  if (code === 'pin_required') return 'Not saved: enter your PIN.';
  if (code === 'pin_check_unavailable') return 'Not saved: PIN checks are unavailable right now. Try again shortly.';
  if (code === 'main_admin_required') return 'Not saved: only the main admin can change settings.';
  if (code === 'invalid_input') {
    const field = detailsOf(err)['field'];
    if (field === 'value') return 'Not saved: the value is outside the allowed range.';
    if (field === 'expectedVersion') return 'Not saved: reload the settings and try again.';
  }
  return `Not saved: ${textOf(err)}`;
}

/**
 * @param {{
 *   api: ReturnType<typeof import('./api.js').createApi>,
 *   store: ReturnType<typeof import('./store.js').createStore>,
 *   say: (kind: 'info' | 'success' | 'error', text: string, mask?: readonly string[], extra?: { retry?: () => void }) => void, // extra.retry: a failed load offers Retry (redesign UI-3)
 *   notAllowed: () => void,
 *   now?: () => number,
 * }} deps
 */
export function makeSettingsActions(deps) {
  const { api, store, say } = deps;
  const now = deps.now ?? Date.now;
  const signedIn = () => store.get().sessionStatus === 'signed_in';
  const busy = (/** @type {string} */ key) => store.get().busy[key] === true;
  const timeZone = () => /** @type {{ overview?: { day?: { timeZone?: unknown } } } | null} */ (store.get().overview)?.overview?.day?.timeZone;
  /** @param {SettingRow[]} list */
  const keep = (list) => store.update((s) => ({ ...s, settings: { list } }));

  /** not_operator signs out (S3d-0); the quiet codes say nothing. @param {unknown} err @returns {boolean} true when handled */
  const handled = (err) => {
    const code = codeOf(err);
    if (code === 'not_operator') {
      deps.notAllowed();
      return true;
    }
    return QUIET.has(code);
  };

  /** GET /settings. Read only. @param {boolean} [quiet] true: a failure is not said here (the caller says it) @returns {Promise<SettingsOutcome>} */
  async function load(quiet = false) {
    if (!signedIn()) return STALE;
    const t = store.begin(SETTINGS_BUSY);
    store.update((s) => withBusy(s, SETTINGS_BUSY, true));
    try {
      const r = await api.settings({});
      if (!store.isLatest(t)) return STALE;
      const list = r.map(toRow);
      keep(list);
      return { kind: 'done', list };
    } catch (err) {
      if (!store.isLatest(t)) return STALE;
      if (!handled(err) && !quiet) say('error', `Settings: ${textOf(err)}`, [], { retry: () => void load() }); // a load: Retry (redesign UI-3)
      return { kind: 'failed' };
    } finally {
      if (store.isLatest(t)) store.update((s) => withBusy(s, SETTINGS_BUSY, false));
    }
  }

  /**
   * PATCH /settings/:key. value is the backend's unit (basis points for the commission); expectedVersion the version shown.
   * @param {string} key @param {number} value @param {number} expectedVersion @param {string} pin @returns {Promise<SettingsOutcome>}
   */
  async function save(key, value, expectedVersion, pin) {
    if (!signedIn()) return STALE;
    if (busy(SETTING_SAVE_BUSY)) return { kind: 'busy' }; // one at a time: the form is disabled meanwhile
    const name = settingName(key);
    const t = store.begin(SETTING_SAVE_BUSY);
    store.update((s) => withBusy(s, SETTING_SAVE_BUSY, true));
    try {
      const saved = toRow(await api.changeSetting(key, value, expectedVersion, pin, {}));
      if (!store.isLatest(t)) return STALE;
      const list = settingsStateOf(store.get()).list;
      if (list !== null) keep(list.map((r) => (r.key === saved.key ? saved : r)));
      say('success', `${name} is saved: ${valueText(saved)}. Version ${saved.version}.`);
      return { kind: 'saved' };
    } catch (err) {
      if (!store.isLatest(t)) return STALE;
      if (handled(err)) return STALE;
      if (codeOf(err) === 'version_conflict') {
        const st = await load(true); // the latest settings, read only
        if (!store.isLatest(t)) return STALE;
        const row = st.kind === 'done' ? st.list.find((r) => r.key === key) : undefined;
        say('error', row === undefined
          ? `Not saved: ${name.toLowerCase()} was changed meanwhile. Reload the settings, check it and save again.`
          : `Not saved: ${name.toLowerCase()} was changed meanwhile. Now ${valueText(row)} (version ${row.version}). Check it and save again.`);
        return { kind: 'conflict' };
      }
      if (outcomeUnknown(err)) {
        const st = await load(true); // once, read only: what the backend holds now
        if (!store.isLatest(t)) return STALE;
        const row = st.kind === 'done' ? st.list.find((r) => r.key === key) : undefined;
        if (row === undefined) {
          say('error', `${name} may or may not have been saved: the answer did not arrive and the settings could not be loaded. Nothing is sent again. Use Reload settings to check.`);
          return { kind: 'uncertain' };
        }
        if (row.version === expectedVersion) {
          say('error', `Not saved: ${name.toLowerCase()} is unchanged (version ${row.version}). Nothing is sent again by itself.`);
          return { kind: 'not_saved' };
        }
        if (row.version === expectedVersion + 1 && row.value === value) {
          say('info', `The setting now matches the value you submitted. Latest version: ${row.version}.`);
          return { kind: 'matches' };
        }
        say('error', `${name} was changed meanwhile: now ${valueText(row)} (version ${row.version}). Check it before saving again.`);
        return { kind: 'differs' };
      }
      say('error', saveRefusalMessage(err, now(), timeZone()));
      return { kind: 'refused' };
    } finally {
      if (store.isLatest(t)) store.update((s) => withBusy(s, SETTING_SAVE_BUSY, false));
    }
  }

  return {
    load,
    /** The tab opened: the settings, read only. */
    open: () => load(),
    save,
  };
}
