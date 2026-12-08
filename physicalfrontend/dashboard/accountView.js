// @ts-check
// The Account tab (Stage S3e-1): the signed-in account's role and its PIN. Built once and updated in place. Text only (dom.js).
// It sends nothing itself: the forms call handlers and pinActions.js does the work.
//   status   kept here, not in the store: GET /pin (the authority) when the tab opens and on Check PIN status; a definite
//            answer of a PIN request also tells it. Until it is known the forms are not shown. sessionInfo.pinSet (from sign-in)
//            is shown only as an unconfirmed guess when the status could not be loaded.
//   forms    Set your PIN (no PIN yet) or Change your PIN. Every PIN field is a password field. On submit the values are read,
//            every PIN field is emptied at once, and only then checked (pinRules.js) and handed to the handler: a PIN is never
//            kept here, never shown and never put into a message. A mistake means typing it again.
//   clear()  empties every PIN field; dashboard.js calls it on every session change (sign-in, sign-out, expiry, another
//            account), when the tab is left and on pagehide. A new session also empties them here on the next update.
// Every decision is the backend's: the role is shown, never used to allow anything, and the backend does not say how many
// attempts are left, so nothing here does.

import { el, setChildren } from './dom.js';
import { PIN_BUSY, PIN_STATUS_BUSY } from './pinActions.js';
import { LIMIT_TEXT, PIN_LENGTH, checkChangeInput, checkSetInput } from './pinRules.js';
import { roleLabel } from './shellView.js';

/** @typedef {import('./store.js').DashboardState} DashboardState */
/** @typedef {import('./pinActions.js').PinOutcome} PinOutcome */

/**
 * @typedef {object} AccountHandlers
 * @property {() => Promise<PinOutcome>} onLoadStatus  GET /pin
 * @property {(newPin: string) => Promise<PinOutcome>} onSetPin
 * @property {(currentPin: string, newPin: string) => Promise<PinOutcome>} onChangePin
 */

/** The uses of the PIN that this account's actions (GET /session) include. */
const USES = Object.freeze([
  Object.freeze({ action: 'round.cancel', text: 'cancelling a round' }),
  Object.freeze({ action: 'settings.change', text: 'changing settings' }),
  Object.freeze({ action: 'operator.manage', text: 'managing operators and their PINs' }),
]);

/** @param {Document} doc @param {Element} parent @param {readonly (Node | null)[]} nodes */
function place(doc, parent, nodes) {
  const want = /** @type {Node[]} */ (nodes.filter((n) => n !== null));
  const now = parent.childNodes;
  if (want.length === now.length && want.every((n, i) => now[i] === n)) return; // unchanged: a focused input keeps its focus
  setChildren(doc, parent, want);
}

/**
 * @param {Document} doc @param {string} text @param {string} role @param {() => void} onClick @param {string} [cls]
 * @returns {HTMLButtonElement}
 */
function button(doc, text, role, onClick, cls) {
  const b = /** @type {HTMLButtonElement} */ (el(doc, 'button', { attrs: { type: 'button', 'data-role': role, ...(cls ? { class: cls } : {}) } }, text));
  b.addEventListener('click', () => {
    if (!b.disabled) onClick();
  });
  return b;
}

/** A PIN field: a password field that is never filled in by this page. @param {Document} doc @param {string} id @param {string} autocomplete */
function pinField(doc, id, autocomplete) {
  return /** @type {HTMLInputElement} */ (el(doc, 'input', {
    attrs: { id, name: id, type: 'password', inputmode: 'numeric', autocomplete, spellcheck: 'false', maxlength: String(PIN_LENGTH), 'data-role': id },
  }));
}

/**
 * @param {Document} doc
 * @param {AccountHandlers} h
 * @returns {{ element: HTMLElement, update: (s: DashboardState) => void, open: () => void, clear: () => void }}
 */
export function buildAccountPanel(doc, h) {
  /** @type {DashboardState | null} */ let last = null;
  /** @type {unknown} */ let sessionKey = null;
  /** 'loading' until GET /pin answers; 'unknown' when it failed or a first PIN's outcome is not known. @type {'loading' | 'unknown' | 'set' | 'not_set'} */
  let status = 'loading';
  let uncertainSet = false; // a first PIN whose answer never arrived: only Check PIN status settles it
  const again = () => {
    if (last !== null) update(last);
  };

  const roleLine = el(doc, 'p', { attrs: { 'data-role': 'account-role' } });
  const statusLine = el(doc, 'p', { attrs: { 'aria-live': 'polite', 'data-role': 'pin-status' } });
  const checkStatus = button(doc, 'Check PIN status', 'pin-check-status', () => open(), 'secondary');
  const usesLine = el(doc, 'p', { attrs: { class: 'note', 'data-role': 'pin-uses' } });
  const limitLine = el(doc, 'p', { attrs: { class: 'note', 'data-role': 'pin-limits' } }, LIMIT_TEXT);
  const formError = el(doc, 'p', { attrs: { class: 'note', 'aria-live': 'polite', 'data-role': 'pin-form-error' } });

  // Set your PIN
  const setNew = pinField(doc, 'set-pin-new', 'new-password');
  const setRepeat = pinField(doc, 'set-pin-repeat', 'new-password');
  const setSubmit = /** @type {HTMLButtonElement} */ (el(doc, 'button', { attrs: { type: 'submit', 'data-role': 'set-pin-submit' } }, 'Set PIN'));
  const setForm = el(doc, 'form', {
    attrs: { novalidate: true, 'aria-label': 'Set your PIN', 'data-role': 'set-pin-form' },
    on: {
      submit: (e) => {
        e.preventDefault();
        if (setSubmit.disabled) return;
        const newPin = setNew.value;
        const repeat = setRepeat.value;
        clear(); // at once, before anything else
        const c = checkSetInput(newPin, repeat);
        if (!c.ok) {
          formError.textContent = c.message;
          return;
        }
        void h.onSetPin(c.newPin).then(apply);
      },
    },
  },
  el(doc, 'h3', {}, 'Set your PIN'),
  el(doc, 'p', { attrs: { class: 'note' } }, `No PIN is set for this account yet. Choose ${PIN_LENGTH} digits; six identical digits, 123456 and 654321 are refused.`),
  el(doc, 'label', { attrs: { for: 'set-pin-new' } }, 'New PIN'), setNew,
  el(doc, 'label', { attrs: { for: 'set-pin-repeat' } }, 'New PIN again'), setRepeat,
  setSubmit);

  // Change your PIN
  const changeCurrent = pinField(doc, 'change-pin-current', 'current-password');
  const changeNew = pinField(doc, 'change-pin-new', 'new-password');
  const changeRepeat = pinField(doc, 'change-pin-repeat', 'new-password');
  const changeSubmit = /** @type {HTMLButtonElement} */ (el(doc, 'button', { attrs: { type: 'submit', 'data-role': 'change-pin-submit' } }, 'Change PIN'));
  const changeForm = el(doc, 'form', {
    attrs: { novalidate: true, 'aria-label': 'Change your PIN', 'data-role': 'change-pin-form' },
    on: {
      submit: (e) => {
        e.preventDefault();
        if (changeSubmit.disabled) return;
        const currentPin = changeCurrent.value;
        const newPin = changeNew.value;
        const repeat = changeRepeat.value;
        clear(); // at once, before anything else
        const c = checkChangeInput(currentPin, newPin, repeat);
        if (!c.ok) {
          formError.textContent = c.message;
          return;
        }
        void h.onChangePin(c.currentPin, c.newPin).then(apply);
      },
    },
  },
  el(doc, 'h3', {}, 'Change your PIN'),
  el(doc, 'label', { attrs: { for: 'change-pin-current' } }, 'Current PIN'), changeCurrent,
  el(doc, 'label', { attrs: { for: 'change-pin-new' } }, 'New PIN'), changeNew,
  el(doc, 'label', { attrs: { for: 'change-pin-repeat' } }, 'New PIN again'), changeRepeat,
  changeSubmit);

  const pinBox = el(doc, 'div', { attrs: { 'data-role': 'pin-box' } });
  const pinCard = el(doc, 'article', { attrs: { class: 'card', 'data-role': 'pin-card' } }, el(doc, 'h3', {}, 'Your PIN'), statusLine, pinBox, formError, usesLine, limitLine);
  const roleCard = el(doc, 'article', { attrs: { class: 'card', 'data-role': 'account-card' } }, el(doc, 'h3', {}, 'This account'), roleLine);
  const element = el(doc, 'section', { attrs: { class: 'overview', 'data-role': 'account-panel' } },
    el(doc, 'div', { attrs: { class: 'overview-head' } }, el(doc, 'h2', {}, 'Account')),
    el(doc, 'div', { attrs: { class: 'grid' } }, roleCard, pinCard));

  /** Empties every PIN field and the form error. */
  function clear() {
    setNew.value = '';
    setRepeat.value = '';
    changeCurrent.value = '';
    changeNew.value = '';
    changeRepeat.value = '';
    formError.textContent = '';
  }

  /** What a request came to. A stale or refused-while-busy one changes nothing. @param {PinOutcome} o */
  function apply(o) {
    if (o.kind === 'done') {
      status = o.set ? 'set' : 'not_set';
      uncertainSet = false;
    } else if (o.kind === 'refused' && o.set !== undefined) {
      status = o.set ? 'set' : 'not_set';
      uncertainSet = false;
    } else if (o.kind === 'uncertain' && status === 'not_set') {
      status = 'unknown'; // a first PIN that may or may not be saved: Check PIN status
      uncertainSet = true;
    } else if (o.kind === 'failed') {
      status = 'unknown';
    }
    again();
  }

  /** GET /pin: when the tab opens and on Check PIN status. Sends no PIN. */
  function open() {
    status = 'loading';
    again();
    void h.onLoadStatus().then(apply);
  }

  /** @param {DashboardState} s */
  function update(s) {
    last = s;
    if (s.sessionInfo !== sessionKey) { // another session: nothing of the last one stays
      sessionKey = s.sessionInfo;
      status = 'loading';
      uncertainSet = false;
      clear();
    }
    const info = s.sessionInfo;
    roleLine.textContent = info === null ? 'Loading the account…' : `Signed in as: ${roleLabel(info.role)}.`;
    const actions = info?.actions ?? [];
    const uses = USES.filter((u) => actions.includes(u.action)).map((u) => u.text);
    usesLine.textContent = uses.length === 0 ? 'The backend asks for this PIN before actions that need it.' : `The backend asks for this PIN before ${uses.join(', ')}.`;

    const working = s.busy[PIN_BUSY] === true || s.busy[PIN_STATUS_BUSY] === true;
    element.setAttribute('aria-busy', working ? 'true' : 'false');
    for (const f of [setNew, setRepeat, changeCurrent, changeNew, changeRepeat]) f.disabled = working;
    setSubmit.disabled = working;
    changeSubmit.disabled = working;
    checkStatus.disabled = working;

    if (status === 'loading') {
      statusLine.textContent = 'Checking your PIN status…';
      place(doc, pinBox, []);
    } else if (status === 'unknown') {
      const guess = info === null ? '' : info.pinSet ? ' At sign-in a PIN was set (not confirmed).' : ' At sign-in no PIN was set (not confirmed).';
      statusLine.textContent = uncertainSet
        ? 'Your PIN may or may not have been saved. Nothing is sent again by itself: use Check PIN status.'
        : `Your PIN status could not be loaded.${guess}`;
      place(doc, pinBox, [checkStatus]);
    } else if (status === 'set') {
      statusLine.textContent = 'A PIN is set for this account.';
      place(doc, pinBox, [changeForm]);
    } else {
      statusLine.textContent = 'No PIN is set for this account.';
      place(doc, pinBox, [setForm]);
    }
  }

  return { element, update, open, clear };
}
