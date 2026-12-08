// @ts-check
// The Settings tab (Stage S3e-2): the settings GET /settings returns. Built once and updated in place. Text only (dom.js).
// It sends nothing itself: the form and the Reload button call handlers and settingsActions.js does the work.
//   commission   shown as a percentage with its basis points. The change form is offered only when this account's actions
//                (GET /session) include settings.change, which only the main admin's do; the backend decides again (fresh
//                check, PIN, version). The percentage becomes basis points in settingsRules.js (no floating point).
//   interval     auto_draw_interval_ms, in seconds, read only for every role: this dashboard offers no automatic drawing.
//   other keys   any key this page does not know is shown read only, as its number.
//   PIN          a password field that this page never fills in. On submit both values are read and the PIN field is emptied at
//                once, before any check; the PIN is never kept here, never shown and never put into a message. The percentage
//                stays for review until the setting is saved (or matches it), also after a version conflict.
//   clear()      empties the PIN and the percentage; dashboard.js calls it on every session change (sign-in, sign-out, expiry,
//                another account), when the tab is left and on pagehide. A new session also empties them here on the next update.
// Nothing is sent again by itself: after an answer that never arrived the page says so, and Reload settings is a click.

import { el, setChildren } from './dom.js';
import { formatTimestamp } from './timeFormat.js';
import { PIN_PROBLEM, PIN_LENGTH, checkPinFormat } from './pinRules.js';
import { SETTINGS_BUSY, SETTING_SAVE_BUSY, settingsStateOf } from './settingsActions.js';
import { COMMISSION_KEY, INTERVAL_KEY, bpToPercent, checkCommissionInput, commissionText, intervalText, percentToBp, statusText } from './settingsRules.js';

/** @typedef {import('./store.js').DashboardState} DashboardState */
/** @typedef {import('./settingsActions.js').SettingsOutcome} SettingsOutcome */
/** @typedef {import('./settingsRules.js').SettingRow} SettingRow */

/**
 * @typedef {object} SettingsHandlers
 * @property {() => Promise<SettingsOutcome>} onReload  GET /settings
 * @property {(key: string, value: number, expectedVersion: number, pin: string) => Promise<SettingsOutcome>} onSave  PATCH /settings/:key
 */

/** @param {Document} doc @param {Element} parent @param {readonly (Node | null)[]} nodes */
function place(doc, parent, nodes) {
  const want = /** @type {Node[]} */ (nodes.filter((n) => n !== null));
  const now = parent.childNodes;
  if (want.length === now.length && want.every((n, i) => now[i] === n)) return; // unchanged: a focused input keeps its focus
  setChildren(doc, parent, want);
}

/** When it was last changed (the one timestamp format, redesign UI-3), or nothing. @param {SettingRow} row @param {unknown} _timeZone */
const changedText = (row, _timeZone) => {
  const at = row.approved ? formatTimestamp(row.updatedAt) : '—';
  return at === '—' ? '' : `, last changed ${at}`;
};

/**
 * @param {Document} doc
 * @param {SettingsHandlers} h
 * @returns {{ element: HTMLElement, update: (s: DashboardState) => void, clear: () => void }}
 */
export function buildSettingsPanel(doc, h) {
  /** @type {DashboardState | null} */ let last = null;
  /** @type {unknown} */ let sessionKey = null;
  let notice = ''; // what the last save left to say on the card: a conflict kept the percentage, an outcome could not be confirmed
  const again = () => {
    if (last !== null) update(last);
  };

  const loadLine = el(doc, 'p', { attrs: { 'aria-live': 'polite', 'data-role': 'settings-load' } });
  const reloadButton = /** @type {HTMLButtonElement} */ (el(doc, 'button', { attrs: { type: 'button', class: 'secondary', 'data-role': 'settings-reload' } }, 'Reload settings'));
  reloadButton.addEventListener('click', () => {
    if (reloadButton.disabled) return;
    void h.onReload().then((o) => {
      if (o.kind === 'done') notice = '';
      again();
    });
  });

  const commissionValue = el(doc, 'p', { attrs: { 'data-role': 'commission-value' } });
  const commissionStatus = el(doc, 'p', { attrs: { class: 'note', 'data-role': 'commission-status' } });
  const commissionRange = el(doc, 'p', { attrs: { class: 'note', 'data-role': 'commission-range' } });
  const commissionRule = el(doc, 'p', { attrs: { class: 'note', 'data-role': 'commission-rule' } }, 'A change applies to rounds created after it; a round keeps the commission it was created with.');
  const readOnlyLine = el(doc, 'p', { attrs: { class: 'note', 'data-role': 'commission-read-only' } }, 'Only the main admin can change settings.');
  const noticeLine = el(doc, 'p', { attrs: { class: 'note', 'aria-live': 'polite', 'data-role': 'commission-notice' } });
  const formError = el(doc, 'p', { attrs: { class: 'note', 'aria-live': 'polite', 'data-role': 'commission-form-error' } });
  const preview = el(doc, 'p', { attrs: { class: 'note', 'aria-live': 'polite', 'data-role': 'commission-preview' } });

  const percentField = /** @type {HTMLInputElement} */ (el(doc, 'input', {
    attrs: { id: 'commission-percent', name: 'commission-percent', type: 'text', inputmode: 'decimal', autocomplete: 'off', spellcheck: 'false', maxlength: '8', 'data-role': 'commission-percent' },
    on: { input: () => showPreview() },
  }));
  const pinField = /** @type {HTMLInputElement} */ (el(doc, 'input', {
    attrs: { id: 'commission-pin', name: 'commission-pin', type: 'password', inputmode: 'numeric', autocomplete: 'current-password', spellcheck: 'false', maxlength: String(PIN_LENGTH), 'data-role': 'commission-pin' },
  }));
  const submit = /** @type {HTMLButtonElement} */ (el(doc, 'button', { attrs: { type: 'submit', 'data-role': 'commission-submit' } }, 'Save commission'));
  const form = el(doc, 'form', {
    attrs: { novalidate: true, 'aria-label': 'Change the operator commission', 'data-role': 'commission-form' },
    on: {
      submit: (e) => {
        e.preventDefault();
        if (submit.disabled) return;
        const percent = percentField.value;
        const pin = pinField.value;
        pinField.value = ''; // at once, before anything else
        formError.textContent = '';
        const row = rowOf(COMMISSION_KEY);
        if (row === null) return;
        const c = checkCommissionInput(percent, row);
        if (!c.ok) {
          formError.textContent = c.message;
          return;
        }
        if (pin === '') {
          formError.textContent = 'Enter your PIN to save.';
          return;
        }
        const f = checkPinFormat(pin);
        if (!f.ok) {
          formError.textContent = `The PIN ${PIN_PROBLEM[f.reason]}.`;
          return;
        }
        notice = '';
        void h.onSave(COMMISSION_KEY, c.bp, row.version, f.pin).then(apply);
      },
    },
  },
  el(doc, 'h3', {}, 'Change the commission'),
  el(doc, 'label', { attrs: { for: 'commission-percent' } }, 'New commission (%)'), percentField, preview,
  el(doc, 'label', { attrs: { for: 'commission-pin' } }, 'Your PIN'), pinField,
  submit);

  const commissionBox = el(doc, 'div', { attrs: { 'data-role': 'commission-box' } });
  const commissionCard = el(doc, 'article', { attrs: { class: 'card', 'data-role': 'commission-card' } },
    el(doc, 'h3', {}, 'Operator commission'), commissionValue, commissionStatus, commissionRange, commissionRule, noticeLine, commissionBox, formError);

  const intervalValue = el(doc, 'p', { attrs: { 'data-role': 'interval-value' } });
  const intervalCard = el(doc, 'article', { attrs: { class: 'card', 'data-role': 'interval-card' } },
    el(doc, 'h3', {}, 'Automatic draw interval'), intervalValue,
    el(doc, 'p', { attrs: { class: 'note' } }, 'Read only here: this dashboard offers no automatic drawing.'));

  const otherList = el(doc, 'ul', { attrs: { 'data-role': 'other-settings' } });
  const otherCard = el(doc, 'article', { attrs: { class: 'card', 'data-role': 'other-card' } }, el(doc, 'h3', {}, 'Other settings'), otherList);

  const cards = el(doc, 'div', { attrs: { class: 'grid', 'data-role': 'settings-cards' } });
  const element = el(doc, 'section', { attrs: { class: 'overview', 'data-role': 'settings-panel' } },
    el(doc, 'div', { attrs: { class: 'overview-head' } }, el(doc, 'h2', {}, 'Settings'), reloadButton),
    loadLine, cards);

  /** @param {string} key @returns {SettingRow | null} */
  function rowOf(key) {
    if (last === null) return null;
    return settingsStateOf(last).list?.find((r) => r.key === key) ?? null;
  }

  /** The typed percentage in basis points, beside the current value. Holds no PIN. */
  function showPreview() {
    const row = rowOf(COMMISSION_KEY);
    const p = percentToBp(percentField.value);
    if (row === null || !p.ok) {
      preview.textContent = '';
      return;
    }
    preview.textContent = `= ${p.bp} basis points (now ${row.value === null ? 'not approved' : `${bpToPercent(row.value)}%`})`;
  }

  /** Empties the PIN, the percentage and what the form said. */
  function clear() {
    pinField.value = '';
    percentField.value = '';
    preview.textContent = '';
    formError.textContent = '';
    notice = '';
    noticeLine.textContent = '';
  }

  /** What a save came to. A stale or busy one changes nothing. @param {SettingsOutcome} o */
  function apply(o) {
    if (o.kind === 'saved' || o.kind === 'matches') {
      percentField.value = '';
      preview.textContent = '';
    } else if (o.kind === 'conflict') {
      notice = 'This request was not saved. The latest settings are shown; the percentage you typed is kept for review.';
    } else if (o.kind === 'uncertain') {
      notice = 'The last save could not be confirmed. Nothing is sent again by itself: use Reload settings to check.';
    }
    again();
  }

  /** @param {DashboardState} s */
  function update(s) {
    last = s;
    if (s.sessionInfo !== sessionKey) { // another session: nothing of the last one stays
      sessionKey = s.sessionInfo;
      clear();
    }
    const list = settingsStateOf(s).list;
    const loading = s.busy[SETTINGS_BUSY] === true;
    const saving = s.busy[SETTING_SAVE_BUSY] === true;
    element.setAttribute('aria-busy', loading || saving ? 'true' : 'false');
    reloadButton.disabled = loading || saving;
    percentField.disabled = saving || loading;
    pinField.disabled = saving || loading;
    submit.disabled = saving || loading;
    submit.textContent = saving ? 'Saving…' : 'Save commission';
    loadLine.textContent = loading ? 'Loading the settings…' : list === null ? 'The settings are not loaded. Use Reload settings.' : '';
    noticeLine.textContent = notice;
    if (list === null) {
      place(doc, cards, []);
      return;
    }
    const timeZone = /** @type {{ overview?: { day?: { timeZone?: unknown } } } | null} */ (s.overview)?.overview?.day?.timeZone;
    const commission = list.find((r) => r.key === COMMISSION_KEY) ?? null;
    const interval = list.find((r) => r.key === INTERVAL_KEY) ?? null;
    const others = list.filter((r) => r.key !== COMMISSION_KEY && r.key !== INTERVAL_KEY);

    if (commission !== null) {
      commissionValue.textContent = commission.value === null
        ? 'Not approved yet: rounds cannot be created until the main admin approves a commission.'
        : `Commission: ${commissionText(commission.value)}.`;
      commissionStatus.textContent = `${statusText(commission)}${changedText(commission, timeZone)}.`;
      commissionRange.textContent = `Allowed: ${bpToPercent(commission.min)}% to ${bpToPercent(commission.max)}%, at most two decimals.`;
      const mayChange = (s.sessionInfo?.actions ?? []).includes('settings.change');
      place(doc, commissionBox, [mayChange ? form : readOnlyLine]);
      if (!mayChange) {
        pinField.value = '';
        percentField.value = '';
      }
    }
    if (interval !== null) intervalValue.textContent = `${intervalText(interval.value)} (${statusText(interval)}${changedText(interval, timeZone)}).`;
    setChildren(doc, otherList, others.map((r) => el(doc, 'li', {}, `${r.key}: ${r.value === null ? 'not set' : String(r.value)} (${statusText(r)})`)));
    place(doc, cards, [commission === null ? null : commissionCard, interval === null ? null : intervalCard, others.length === 0 ? null : otherCard]);
  }

  return { element, update, clear };
}
