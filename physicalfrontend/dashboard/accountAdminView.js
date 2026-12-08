// @ts-check
// The Operator accounts section (B3d), on the Settings tab below the Operators section. The main admin only: any other account gets
// nothing here, and its fields are emptied. Built once and updated in place. Text only (dom.js). It sends nothing itself: its forms
// call handlers and accountAdminActions.js does the work.
//   list      the Physical operator accounts as last loaded: username, full name, phone, location, status (Active, Must change
//             password, Disabled, Subscription suspended: accountAdminRules.js), who created it and when. Reset password… opens a
//             confirm form bound to that one account.
//   create    username, full name, phone number, location and the admin's PIN. The backend validates every field and issues the
//             temporary password; a refusal names the field and keeps what was typed (except the PIN) for review.
//   once      the temporary password of a creation or a reset is shown in this section only, once: never in the store, a message
//             or the notification history. It stays until Hide it, another creation or reset, or clear(), and is not shown again.
//   PIN       password fields that this page never fills in. On submit the PIN is read and its field emptied at once, before any
//             check; it is never kept here, never shown and never put into a message.
//   busy      while a change runs (ACCOUNT_BUSY) every change control is disabled; Reload accounts while the list loads.
//   clear()   closes the confirm form, hides the temporary password and empties every field; dashboard.js calls it on every session
//             change (sign-in, sign-out, expiry, another account), when the Settings tab is left and on pagehide.

import { ACCOUNTS_BUSY, ACCOUNT_BUSY } from './accountAdminActions.js';
import { FIELD_LABEL, ONCE_TEXT, toAccountRows } from './accountAdminRules.js';
import { emptyState, idChip, statusBadge } from './components.js';
import { el, setChildren } from './dom.js';
import { operatorChoice } from './operatorRules.js';
import { PIN_LENGTH, PIN_PROBLEM, checkPinFormat } from './pinRules.js';

/** @typedef {import('./store.js').DashboardState} DashboardState */
/** @typedef {import('./accountAdminActions.js').AccountOutcome} AccountOutcome */
/** @typedef {import('./accountAdminRules.js').OperatorAccount} OperatorAccount */

/**
 * @typedef {object} AccountAdminHandlers
 * @property {() => Promise<AccountOutcome>} onReload  GET /operators/accounts
 * @property {(raw: { username: string, fullName: string, phone: string, location: string }, pin: string) => Promise<AccountOutcome>} onCreate
 * @property {(userId: string, username: string, pin: string) => Promise<AccountOutcome>} onReset
 * @property {(id: string) => void} [onCopy]  copies an account id (never a password)
 */

/** @param {unknown} v @returns {OperatorAccount[] | null} */
const listOf = (v) => {
  const l = /** @type {{ list?: unknown } | null} */ (v)?.list;
  return Array.isArray(l) ? /** @type {OperatorAccount[]} */ (l) : null;
};

/**
 * @param {Document} doc
 * @param {AccountAdminHandlers} h
 * @returns {{ element: HTMLElement, update: (s: DashboardState) => void, clear: () => void }}
 */
export function buildAccountAdminSection(doc, h) {
  /** @type {DashboardState | null} */ let last = null;
  /** @type {unknown} */ let sessionKey = null;
  /** @type {{ userId: string, username: string } | null} */ let bound = null; // the account the open reset form is for
  let shownKey = '';
  /** @type {HTMLButtonElement[]} */ let rowButtons = [];
  const again = () => {
    if (last !== null) update(last);
  };

  const loadLine = el(doc, 'p', { attrs: { class: 'note', 'aria-live': 'polite', 'data-role': 'accounts-load' } });
  const reloadButton = /** @type {HTMLButtonElement} */ (el(doc, 'button', {
    attrs: { type: 'button', class: 'secondary', 'data-role': 'accounts-reload' },
    on: { click: () => { if (!reloadButton.disabled) void h.onReload(); } },
  }, 'Reload accounts'));
  const list = el(doc, 'ul', { attrs: { 'data-role': 'accounts-list' } });
  const empty = emptyState(doc, 'accounts-empty', 'No operator accounts yet. Create one below.');

  // ---- the temporary password, shown once
  const onceTitle = el(doc, 'h4', { attrs: { 'data-role': 'account-once-title' } });
  const onceValue = el(doc, 'code', { attrs: { class: 'auth-secret', 'data-role': 'account-once-password' } });
  const hideOnce = /** @type {HTMLButtonElement} */ (el(doc, 'button', {
    attrs: { type: 'button', class: 'secondary', 'data-role': 'account-once-hide' },
    on: { click: () => { hideTemporary(); again(); } },
  }, 'I have given it to the operator: hide it'));
  const once = el(doc, 'section', { attrs: { class: 'auth-once', role: 'status', 'aria-label': 'Temporary password', 'data-role': 'account-once' } },
    onceTitle, onceValue, el(doc, 'p', { attrs: { class: 'note', 'data-role': 'account-once-note' } }, ONCE_TEXT), el(doc, 'div', { attrs: { class: 'header-controls' } }, hideOnce));
  let onceShown = false;

  /** @param {string} username @param {string} temporaryPassword @param {'create' | 'reset'} what */
  function showTemporary(username, temporaryPassword, what) {
    onceTitle.textContent = what === 'create' ? `Temporary password for the new account ${username}` : `New temporary password for ${username}`;
    onceValue.textContent = temporaryPassword;
    onceShown = true;
  }
  function hideTemporary() {
    onceValue.textContent = '';
    onceTitle.textContent = '';
    onceShown = false;
  }

  // ---- the PIN of a form
  /** @param {string} pin @param {Element} line @param {string} what @returns {string | null} */
  function pinChecked(pin, line, what) {
    if (pin === '') {
      line.textContent = `Enter your PIN to ${what}.`;
      return null;
    }
    const f = checkPinFormat(pin);
    if (!f.ok) {
      line.textContent = `The PIN ${PIN_PROBLEM[f.reason]}.`;
      return null;
    }
    return f.pin;
  }
  /** @param {string} id */
  const pinField = (id) => /** @type {HTMLInputElement} */ (el(doc, 'input', {
    attrs: { id, name: id, type: 'password', inputmode: 'numeric', autocomplete: 'current-password', spellcheck: 'false', maxlength: String(PIN_LENGTH), 'data-role': id },
  }));

  // ---- create
  const createError = el(doc, 'p', { attrs: { class: 'note', role: 'alert', 'aria-live': 'polite', 'data-role': 'account-create-error' } });
  /** @param {string} id @param {string} auto @param {string} [mode] */
  const textField = (id, auto, mode) => /** @type {HTMLInputElement} */ (el(doc, 'input', {
    attrs: { id, name: id, type: mode === 'tel' ? 'tel' : 'text', autocomplete: auto, spellcheck: 'false', maxlength: '120', 'data-role': id },
  }));
  const fields = {
    username: textField('account-create-username', 'off'),
    fullName: textField('account-create-fullname', 'off'),
    phone: textField('account-create-phone', 'off', 'tel'),
    location: textField('account-create-location', 'off'),
  };
  const createPin = pinField('account-create-pin');
  const createSubmit = /** @type {HTMLButtonElement} */ (el(doc, 'button', { attrs: { type: 'submit', 'data-role': 'account-create-submit' } }, 'Create account'));
  const createForm = el(doc, 'form', {
    attrs: { class: 'auth-form', novalidate: true, 'aria-label': 'Create an operator account', 'data-role': 'account-create-form' },
    on: {
      submit: (e) => {
        e.preventDefault();
        if (createSubmit.disabled) return;
        const raw = { username: fields.username.value, fullName: fields.fullName.value, phone: fields.phone.value, location: fields.location.value };
        const pin = createPin.value;
        createPin.value = ''; // at once, before anything else
        createError.textContent = '';
        const f = pinChecked(pin, createError, 'create an account');
        if (f === null) return;
        hideTemporary();
        void h.onCreate(raw, f).then(applyCreate);
      },
    },
  },
  el(doc, 'label', { attrs: { for: 'account-create-username' } }, FIELD_LABEL.username), fields.username,
  el(doc, 'label', { attrs: { for: 'account-create-fullname' } }, FIELD_LABEL.fullName), fields.fullName,
  el(doc, 'label', { attrs: { for: 'account-create-phone' } }, FIELD_LABEL.phone), fields.phone,
  el(doc, 'label', { attrs: { for: 'account-create-location' } }, FIELD_LABEL.location), fields.location,
  el(doc, 'label', { attrs: { for: 'account-create-pin' } }, 'Your PIN'), createPin,
  el(doc, 'p', { attrs: { class: 'note' } }, 'The account is added to the operator allowlist at once. A temporary password is made by the server and shown here once.'),
  el(doc, 'div', { attrs: { class: 'header-controls' } }, createSubmit), createError);

  // ---- reset, for one account
  const question = el(doc, 'p', { attrs: { 'data-role': 'account-reset-question' } });
  const resetError = el(doc, 'p', { attrs: { class: 'note', role: 'alert', 'aria-live': 'polite', 'data-role': 'account-reset-error' } });
  const resetPin = pinField('account-reset-pin');
  const resetSubmit = /** @type {HTMLButtonElement} */ (el(doc, 'button', { attrs: { type: 'submit', 'data-role': 'account-reset-submit' } }));
  const keep = /** @type {HTMLButtonElement} */ (el(doc, 'button', {
    attrs: { type: 'button', class: 'secondary', 'data-role': 'account-reset-keep' },
    on: { click: () => { closeReset(); again(); } },
  }, 'Keep the password'));
  const resetForm = el(doc, 'form', {
    attrs: { class: 'auth-form', novalidate: true, 'aria-label': 'Reset an operator password', 'data-role': 'account-reset-form' },
    on: {
      submit: (e) => {
        e.preventDefault();
        if (resetSubmit.disabled || bound === null) return;
        const target = bound;
        const pin = resetPin.value;
        resetPin.value = ''; // at once, before anything else
        resetError.textContent = '';
        const f = pinChecked(pin, resetError, 'reset the password');
        if (f === null) return;
        hideTemporary();
        void h.onReset(target.userId, target.username, f).then((o) => applyReset(o));
      },
    },
  },
  question,
  el(doc, 'label', { attrs: { for: 'account-reset-pin' } }, 'Your PIN'), resetPin,
  el(doc, 'div', { attrs: { class: 'header-controls' } }, resetSubmit, keep), resetError);

  const box = el(doc, 'div', { attrs: { 'data-role': 'accounts-box' } });
  const card = el(doc, 'article', { attrs: { class: 'card', 'data-role': 'accounts-card' } },
    el(doc, 'h3', {}, 'Operator accounts'),
    el(doc, 'p', { attrs: { class: 'note' } }, 'Physical Bingo operator accounts, which sign in on the Operator tab with a username. Only you, the main admin, create them and reset their passwords; stored passwords are never shown.'),
    el(doc, 'div', { attrs: { class: 'header-controls' } }, reloadButton), loadLine, once, box,
    el(doc, 'h4', {}, 'Create an operator account'), createForm);
  const element = el(doc, 'div', { attrs: { 'data-role': 'accounts-panel' } });

  /** @param {string} userId @param {string} username */
  function openReset(userId, username) {
    if (last === null || last.busy[ACCOUNT_BUSY] === true) return;
    bound = { userId, username };
    resetPin.value = '';
    resetError.textContent = '';
    again();
  }
  function closeReset() {
    bound = null;
    resetPin.value = '';
    resetError.textContent = '';
  }

  /** Closes the reset form, hides the temporary password and empties every field. */
  function clear() {
    closeReset();
    hideTemporary();
    for (const f of Object.values(fields)) f.value = '';
    createPin.value = '';
    createError.textContent = '';
  }

  /** @param {AccountOutcome} o */
  function applyCreate(o) {
    if (o.kind === 'issued') {
      for (const f of Object.values(fields)) f.value = '';
      showTemporary(o.username, o.temporaryPassword, 'create');
    } else if (o.kind === 'invalid') {
      createError.textContent = o.message;
    } else if (o.kind === 'refused' && o.field !== undefined) {
      const f = /** @type {Record<string, HTMLInputElement>} */ (fields)[o.field];
      f?.focus?.();
    }
    again();
  }

  /** @param {AccountOutcome} o */
  function applyReset(o) {
    if (o.kind === 'issued') {
      closeReset();
      showTemporary(o.username, o.temporaryPassword, 'reset');
    } else if (o.kind === 'invalid') {
      resetError.textContent = o.message;
    } else if (o.kind === 'uncertain' || o.kind === 'refused') {
      closeReset();
    }
    again();
  }

  /** @param {ReturnType<typeof toAccountRows>} rows */
  function buildRows(rows) {
    rowButtons = [];
    setChildren(doc, list, rows.map((r) => {
      const b = /** @type {HTMLButtonElement} */ (el(doc, 'button', {
        attrs: { type: 'button', class: 'secondary', 'data-role': 'account-reset', 'aria-label': `Reset the password of ${r.username}` },
        on: { click: () => { if (!b.disabled) openReset(r.userId, r.username); } },
      }, 'Reset password…'));
      rowButtons.push(b);
      return el(doc, 'li', { attrs: { 'data-role': 'account-row' } },
        el(doc, 'p', {}, el(doc, 'strong', { attrs: { 'data-role': 'account-username' } }, r.username), ' ', statusBadge(doc, r.status.tone, r.status.text)),
        el(doc, 'p', { attrs: { class: 'note', 'data-role': 'account-details' } }, `${r.fullName}, ${r.phone}, ${r.location}`),
        el(doc, 'p', { attrs: { class: 'note', 'data-role': 'account-status-note' } }, r.note),
        el(doc, 'p', { attrs: { class: 'note', 'data-role': 'account-created' } }, `${r.createdText}. ID `, idChip(doc, r.userId, h.onCopy, 'account-id')),
        el(doc, 'div', { attrs: { class: 'header-controls' } }, b));
    }));
  }

  /** @param {DashboardState} s */
  function update(s) {
    last = s;
    if (s.sessionInfo !== sessionKey) { // another session: nothing of the last one stays
      sessionKey = s.sessionInfo;
      clear();
      shownKey = '';
    }
    if (operatorChoice(s) !== 'manage') {
      clear();
      setChildren(doc, element);
      return;
    }
    const accounts = listOf(s.operatorAccounts);
    if (bound !== null && (accounts === null || !accounts.some((a) => a.userId === bound?.userId))) closeReset(); // its account is gone
    const busy = s.busy[ACCOUNT_BUSY] === true;
    const loading = s.busy[ACCOUNTS_BUSY] === true;
    element.setAttribute('aria-busy', busy || loading ? 'true' : 'false');
    reloadButton.disabled = loading;
    for (const f of [...Object.values(fields), createPin, resetPin]) f.disabled = busy;
    createSubmit.disabled = busy;
    resetSubmit.disabled = busy;
    keep.disabled = busy;
    createSubmit.textContent = busy ? 'Working…' : 'Create account';
    loadLine.textContent = loading ? 'Loading accounts…' : accounts === null ? 'The account list is not loaded. Use Reload accounts.' : '';
    const rows = accounts === null ? [] : toAccountRows(accounts, s.sessionInfo?.userId ?? null);
    const key = JSON.stringify(rows);
    if (key !== shownKey) {
      shownKey = key;
      buildRows(rows);
    }
    for (const b of rowButtons) b.disabled = busy;
    if (bound !== null) {
      question.textContent = `Reset the password of ${bound.username}? Their current password stops working at once and their open session ends. The server makes a temporary password, shown here once, which they must change when they next sign in. A sign-in lock from wrong passwords is not lifted: it ends on its own.`;
      resetSubmit.textContent = busy ? 'Working…' : `Reset the password of ${bound.username}`;
    }
    once.hidden = !onceShown;
    setChildren(doc, box, ...[accounts !== null && accounts.length === 0 ? empty : list, bound !== null ? resetForm : null].filter((x) => x !== null));
    if (element.firstChild !== card) setChildren(doc, element, card);
  }

  return { element, update, clear };
}
