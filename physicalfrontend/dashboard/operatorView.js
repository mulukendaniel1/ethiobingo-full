// @ts-check
// The Operators section (Stage S3e-4), below the settings on the Settings tab (settingsView.js and navView.js, frozen, are not
// changed). Built once and updated in place. Text only (dom.js). It sends nothing itself: its forms call handlers and
// operatorActions.js does the work.
//   who      operatorRules.js operatorChoice: the main admin only. Any other account gets nothing here, and its fields are emptied.
//   list     the allowlist as last loaded: each user id, when it was added and by whom ("You" for the current admin). Remove… and
//            Reset PIN… open a confirm form bound to that one user id; the current admin's own entry and an id the page cannot
//            send get no buttons, with the reason. The rows are built again only when the list changes.
//   add      the user id (trimmed and checked as operatorRules.js says; no maxlength, so a pasted id with spaces around it is
//            taken) and the admin's PIN.
//   confirm  one form at a time, for the user id it was opened for. When that id leaves the list the form closes and its PIN is
//            emptied.
//   PIN      password fields that this page never fills in. On submit the PIN is read and its field emptied at once, before any
//            check; it is never kept here, never shown and never put into a message. A typed user id stays for review after a
//            refusal; it is emptied when it was added and whenever the section is cleared.
//   busy     while a change runs (OPERATOR_BUSY) every change control is disabled, and each one checks it again; Reload operators
//            is disabled while the list loads.
//   clear()  closes the confirm form and empties every field; dashboard.js calls it on every session change (sign-in, sign-out,
//            expiry, another account), when the Settings tab is left and on pagehide. A new session also empties them here.
//   notice   an unconfirmed add or remove points to Reload operators. An unconfirmed reset does not: the list shows no PIN
//            status, so a reload cannot confirm it, and another reset could remove a PIN the account has set meanwhile.
//   accounts (B3d) Physical operator accounts (create, password reset) are the Operator accounts section below this one
//            (accountAdminView.js); the UI-3 pending placeholder is gone. Giving an existing account operator access (above) stays.
//   ids      shortened with the full id in the tooltip and a copy button (onCopy); an empty list is an empty state.
// Nothing is sent again by itself.

import { el, setChildren } from './dom.js';
import { emptyState, idChip, renderCell } from './components.js';
import { PIN_LENGTH, PIN_PROBLEM, checkPinFormat } from './pinRules.js';
import { CANNOT_MANAGE, ID_PROBLEM, OWN_ACCOUNT, checkOperatorId, operatorChoice, removeQuestion, resetQuestion, toOperatorRows } from './operatorRules.js';
import { OPERATORS_BUSY, OPERATOR_BUSY } from './operatorActions.js';

/** @typedef {import('./store.js').DashboardState} DashboardState */
/** @typedef {import('./operatorActions.js').OperatorOutcome} OperatorOutcome */
/** @typedef {import('./operatorRules.js').OperatorEntry} OperatorEntry */

/**
 * @typedef {object} OperatorHandlers
 * @property {() => Promise<unknown>} onReload  GET /operators
 * @property {(typed: string, pin: string) => Promise<OperatorOutcome>} onAdd  POST /operators
 * @property {(userId: string, pin: string) => Promise<OperatorOutcome>} onRemove  POST /operators/:userId/remove
 * @property {(userId: string, pin: string) => Promise<OperatorOutcome>} onReset  POST /operators/:userId/pin-reset
 * @property {(id: string) => void} [onCopy]  a copy button of an id was clicked (redesign UI-3)
 */

/** @param {Document} doc @param {Element} parent @param {readonly (Node | null)[]} nodes */
function place(doc, parent, nodes) {
  const want = /** @type {Node[]} */ (nodes.filter((n) => n !== null));
  const now = parent.childNodes;
  if (want.length === now.length && want.every((n, i) => now[i] === n)) return; // unchanged: a focused input keeps its focus
  setChildren(doc, parent, want);
}

/** The notice after a reset that may or may not have been made. @param {string} id */
const resetUnconfirmed = (id) => `The PIN reset of ${id} could not be confirmed: it may or may not have been made. Nothing is sent again by itself. Do not send another reset blindly: Reload operators cannot confirm it, as the list shows no PIN status. Check with ${id} first: if they have already set a new PIN, another reset would remove it.`;

/** @param {unknown} v @returns {OperatorEntry[] | null} */
const listOf = (v) => {
  const l = /** @type {{ list?: unknown } | null} */ (v)?.list;
  return Array.isArray(l) ? /** @type {OperatorEntry[]} */ (l) : null;
};

/**
 * @param {Document} doc
 * @param {OperatorHandlers} h
 * @returns {{ element: HTMLElement, update: (s: DashboardState) => void, clear: () => void }}
 */
export function buildOperatorSection(doc, h) {
  /** @type {DashboardState | null} */ let last = null;
  /** @type {unknown} */ let sessionKey = null;
  /** @type {{ what: 'remove' | 'reset', userId: string } | null} */ let bound = null; // the entry the open confirm form is for
  let notice = ''; // what the last change left to say on the section
  let shownKey = ''; // the list the rows were built from
  /** @type {HTMLButtonElement[]} */ let rowButtons = []; // Remove… and Reset PIN… of the rows shown
  const again = () => {
    if (last !== null) update(last);
  };

  const loadLine = el(doc, 'p', { attrs: { class: 'note', 'aria-live': 'polite', 'data-role': 'operators-load' } });
  const reloadButton = /** @type {HTMLButtonElement} */ (el(doc, 'button', {
    attrs: { type: 'button', class: 'secondary', 'data-role': 'operators-reload' },
    on: {
      click: () => {
        if (reloadButton.disabled) return;
        void h.onReload();
      },
    },
  }, 'Reload operators'));
  const list = el(doc, 'ul', { attrs: { 'data-role': 'operators-list' } });
  const empty = emptyState(doc, 'operators-empty', 'No operators yet.');
  const noticeLine = el(doc, 'p', { attrs: { class: 'note', 'aria-live': 'polite', 'data-role': 'operators-notice' } });

  // ---- add
  const addError = el(doc, 'p', { attrs: { class: 'note', 'aria-live': 'polite', 'data-role': 'operator-add-error' } });
  const idField = /** @type {HTMLInputElement} */ (el(doc, 'input', {
    attrs: { id: 'operator-add-id', name: 'operator-add-id', type: 'text', autocomplete: 'off', spellcheck: 'false', 'data-role': 'operator-add-id' },
  }));
  const addPinField = /** @type {HTMLInputElement} */ (el(doc, 'input', {
    attrs: { id: 'operator-add-pin', name: 'operator-add-pin', type: 'password', inputmode: 'numeric', autocomplete: 'current-password', spellcheck: 'false', maxlength: String(PIN_LENGTH), 'data-role': 'operator-add-pin' },
  }));
  const addSubmit = /** @type {HTMLButtonElement} */ (el(doc, 'button', { attrs: { type: 'submit', 'data-role': 'operator-add-submit' } }));
  const addForm = el(doc, 'form', {
    attrs: { novalidate: true, 'aria-label': 'Add an operator', 'data-role': 'operator-add-form' },
    on: {
      submit: (e) => {
        e.preventDefault();
        if (addSubmit.disabled) return;
        const typed = idField.value;
        const pin = addPinField.value;
        addPinField.value = ''; // at once, before anything else
        addError.textContent = '';
        const c = checkOperatorId(typed);
        if (!c.ok) {
          addError.textContent = ID_PROBLEM[c.code];
          return;
        }
        const f = pinChecked(pin, addError, 'add an operator');
        if (f === null) return;
        notice = '';
        void h.onAdd(c.id, f).then(applyAdd);
      },
    },
  },
  el(doc, 'label', { attrs: { for: 'operator-add-id' } }, 'User id of the account to add'), idField,
  el(doc, 'label', { attrs: { for: 'operator-add-pin' } }, 'Your PIN'), addPinField,
  el(doc, 'div', { attrs: { class: 'header-controls' } }, addSubmit), addError);

  // ---- confirm (remove or reset), for one entry
  const question = el(doc, 'p', { attrs: { 'data-role': 'operator-confirm-question' } });
  const confirmError = el(doc, 'p', { attrs: { class: 'note', 'aria-live': 'polite', 'data-role': 'operator-confirm-error' } });
  const confirmPinField = /** @type {HTMLInputElement} */ (el(doc, 'input', {
    attrs: { id: 'operator-confirm-pin', name: 'operator-confirm-pin', type: 'password', inputmode: 'numeric', autocomplete: 'current-password', spellcheck: 'false', maxlength: String(PIN_LENGTH), 'data-role': 'operator-confirm-pin' },
  }));
  const confirmSubmit = /** @type {HTMLButtonElement} */ (el(doc, 'button', { attrs: { type: 'submit', 'data-role': 'operator-confirm-submit' } }));
  const keep = /** @type {HTMLButtonElement} */ (el(doc, 'button', {
    attrs: { type: 'button', class: 'secondary', 'data-role': 'operator-confirm-keep' },
    on: {
      click: () => {
        if (keep.disabled) return;
        closeConfirm();
        again();
      },
    },
  }, 'Keep'));
  const confirmForm = el(doc, 'form', {
    attrs: { novalidate: true, 'aria-label': 'Confirm the operator change', 'data-role': 'operator-confirm-form' },
    on: {
      submit: (e) => {
        e.preventDefault();
        if (confirmSubmit.disabled) return;
        const pin = confirmPinField.value;
        confirmPinField.value = ''; // at once, before anything else
        confirmError.textContent = '';
        if (bound === null) return;
        const f = pinChecked(pin, confirmError, bound.what === 'remove' ? 'remove an operator' : 'reset a PIN');
        if (f === null) return;
        notice = '';
        const target = bound;
        void (target.what === 'remove' ? h.onRemove(target.userId, f) : h.onReset(target.userId, f)).then((o) => applyConfirm(o, target));
      },
    },
  },
  question,
  el(doc, 'label', { attrs: { for: 'operator-confirm-pin' } }, 'Your PIN'), confirmPinField,
  el(doc, 'div', { attrs: { class: 'header-controls' } }, confirmSubmit, keep), confirmError);

  const box = el(doc, 'div', { attrs: { 'data-role': 'operators-box' } });
  const card = el(doc, 'article', { attrs: { class: 'card', 'data-role': 'operators-card' } },
    el(doc, 'h3', {}, 'Operators'),
    el(doc, 'div', { attrs: { class: 'header-controls' } }, reloadButton), loadLine, box, noticeLine,
    el(doc, 'h4', {}, 'Add an operator'), addForm);
  const element = el(doc, 'div', { attrs: { 'data-role': 'operators-panel' } });

  /** The PIN format, or null with the problem said on the form. @param {string} pin @param {Element} line @param {string} what */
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

  /** @param {'remove' | 'reset'} what @param {string} userId */
  function openConfirm(what, userId) {
    if (last === null || last.busy[OPERATOR_BUSY] === true) return;
    bound = { what, userId };
    confirmPinField.value = '';
    confirmError.textContent = '';
    notice = '';
    again();
  }

  /** Closes the confirm form: its PIN emptied. */
  function closeConfirm() {
    bound = null;
    confirmPinField.value = '';
    confirmError.textContent = '';
  }

  /** Closes the confirm form, empties every field and what the section said. */
  function clear() {
    closeConfirm();
    idField.value = '';
    addPinField.value = '';
    addError.textContent = '';
    notice = '';
    noticeLine.textContent = '';
  }

  /** What an add came to. A stale or busy one changes nothing; a refusal keeps the typed id for review. @param {OperatorOutcome} o */
  function applyAdd(o) {
    if (o.kind === 'changed_ok' || o.kind === 'matches') idField.value = '';
    else if (o.kind === 'uncertain') notice = 'The last change could not be confirmed. Nothing is sent again by itself: use Reload operators to check.';
    again();
  }

  /**
   * What a remove or a reset came to. A refusal keeps the form open (its PIN is already empty).
   * @param {OperatorOutcome} o @param {{ what: 'remove' | 'reset', userId: string }} target the entry the form was submitted for
   */
  function applyConfirm(o, target) {
    if (o.kind === 'changed_ok' || o.kind === 'matches' || o.kind === 'changed' || o.kind === 'not_done' || o.kind === 'invalid') closeConfirm();
    else if (o.kind === 'uncertain') {
      closeConfirm();
      notice = target.what === 'reset'
        ? resetUnconfirmed(target.userId)
        : 'The last change could not be confirmed. Nothing is sent again by itself: use Reload operators to check.';
    }
    again();
  }

  /** @param {ReturnType<typeof toOperatorRows>} rows */
  function buildRows(rows) {
    rowButtons = [];
    /** @param {'remove' | 'reset'} what @param {string} userId @param {string} text */
    const rowButton = (what, userId, text) => {
      const b = /** @type {HTMLButtonElement} */ (el(doc, 'button', {
        attrs: { type: 'button', class: 'secondary', 'data-role': `operator-${what}`, 'aria-label': `${what === 'remove' ? 'Remove' : 'Reset the PIN of'} ${userId}` },
        on: { click: () => { if (!b.disabled) openConfirm(what, userId); } },
      }, text));
      rowButtons.push(b);
      return b;
    };
    setChildren(doc, list, rows.map((r) => {
      const actions = r.action === 'manage'
        ? el(doc, 'div', { attrs: { class: 'header-controls' } }, rowButton('remove', r.userId, 'Remove…'), rowButton('reset', r.userId, 'Reset PIN…'))
        : el(doc, 'p', { attrs: { class: 'note', 'data-role': 'operator-note' } }, r.action === 'self' ? OWN_ACCOUNT : CANNOT_MANAGE);
      return el(doc, 'li', { attrs: { 'data-role': 'operator-row' } },
        el(doc, 'strong', {}, idChip(doc, r.userId, h.onCopy, 'operator-id')),
        el(doc, 'p', { attrs: { class: 'note', 'data-role': 'operator-added' } }, `${r.addedText}. `, renderCell(doc, r.by, h.onCopy), '.'),
        actions);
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
      place(doc, element, []);
      return;
    }
    const entries = listOf(s.operators);
    if (bound !== null && (entries === null || !entries.some((o) => o.userId === bound?.userId))) closeConfirm(); // its entry is gone
    const busy = s.busy[OPERATOR_BUSY] === true;
    const loading = s.busy[OPERATORS_BUSY] === true;
    element.setAttribute('aria-busy', busy || loading ? 'true' : 'false');
    reloadButton.disabled = loading;
    idField.disabled = busy;
    addPinField.disabled = busy;
    addSubmit.disabled = busy;
    confirmPinField.disabled = busy;
    confirmSubmit.disabled = busy;
    keep.disabled = busy;
    addSubmit.textContent = busy ? 'Working…' : 'Add operator';
    loadLine.textContent = loading ? 'Loading operators…' : entries === null ? 'The operator list is not loaded. Use Reload operators.' : '';
    noticeLine.textContent = notice;
    const zone = /** @type {{ overview?: { day?: { timeZone?: unknown } } } | null} */ (s.overview)?.overview?.day?.timeZone;
    const rows = entries === null ? [] : toOperatorRows(entries, s.sessionInfo?.userId ?? null, zone);
    const key = JSON.stringify(rows);
    if (key !== shownKey) {
      shownKey = key;
      buildRows(rows);
    }
    for (const b of rowButtons) b.disabled = busy;
    if (bound !== null) {
      question.textContent = bound.what === 'remove' ? removeQuestion(bound.userId) : resetQuestion(bound.userId);
      confirmSubmit.textContent = busy ? 'Working…' : bound.what === 'remove' ? `Remove ${bound.userId}` : `Reset the PIN of ${bound.userId}`;
    }
    place(doc, box, [entries !== null && entries.length === 0 ? empty : list, bound !== null ? confirmForm : null]);
    place(doc, element, [card]);
  }

  return { element, update, clear };
}
