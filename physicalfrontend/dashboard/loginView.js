// @ts-check
// The sign-in forms (Stage S3b; B3d: two tabs).
//   createLoginView     the Main Admin form, as before B3d: its element is the form itself, with the email and password fields
//                       only; email and password go to onSubmit (session.login: the admin API login). Operators whose
//                       admin-system account is on the allowlist keep signing in here; the backend decides the role.
//   createSignInScreen  (B3d) the sign-in screen dashboard.js shows: two tabs, one form shown at a time, each sending only to its
//                       own server. Operator (the default): a Physical Bingo operator account, username and password to
//                       onOperatorSubmit (session.loginOperator: the physicalbackend's POST /auth/login). Main Admin: the form
//                       of createLoginView, unchanged. The tab choice is kept in memory only.
// Each password field is emptied as soon as it has been read, whatever the result. While a sign-in runs every form of the screen
// is disabled and a second submit is ignored. A refusal is shown as text on the form that sent it. The forms never submit
// themselves: submit is handled here (preventDefault) and the page CSP has form-action 'none' as a backstop.

import { el } from './dom.js';

/** @typedef {{ ok: true } | { ok: false, message: string }} LoginOutcome */
/** @typedef {'operator' | 'admin'} LoginTab */
/** What the forms of one screen share: one busy state, every form's busy switch and every error line. */
/** @typedef {{ busy: boolean, switches: ((on: boolean) => void)[], errors: Element[] }} Shared */

/** @returns {Shared} */
const newShared = () => ({ busy: false, switches: [], errors: [] });

/**
 * One sign-in: the password read and its field emptied at once, every form busy until the answer, a refusal on the sending form.
 * @param {Shared} shared @param {Event} event @param {HTMLInputElement} who @param {HTMLInputElement} secret @param {Element} line
 * @param {(id: string, pw: string) => Promise<LoginOutcome>} send
 */
async function submitWith(shared, event, who, secret, line, send) {
  event.preventDefault();
  if (shared.busy) return;
  const w = who.value;
  const p = secret.value;
  secret.value = ''; // never kept, whatever happens next
  for (const e of shared.errors) e.textContent = '';
  setBusy(shared, true);
  /** @type {LoginOutcome} */ let r;
  try {
    r = await send(w, p);
  } catch {
    r = { ok: false, message: 'Sign-in failed. Try again.' };
  }
  setBusy(shared, false);
  if (!r.ok) {
    line.textContent = r.message;
    secret.focus?.();
  }
}

/** @param {Shared} shared @param {boolean} on */
function setBusy(shared, on) {
  shared.busy = on;
  for (const s of shared.switches) s(on);
}

/**
 * The Main Admin form. On its own (createLoginView) it is the whole sign-in page, with the heading; in the screen it is one tab.
 * @param {Document} doc @param {Shared} shared @param {(email: string, password: string) => Promise<LoginOutcome>} onSubmit
 * @param {boolean} alone
 */
function buildAdminForm(doc, shared, onSubmit, alone) {
  const email = /** @type {HTMLInputElement} */ (el(doc, 'input', { attrs: { id: 'login-email', type: 'email', name: 'email', autocomplete: 'username', required: true, spellcheck: 'false', maxlength: '254', 'data-role': 'login-email' } }));
  const password = /** @type {HTMLInputElement} */ (el(doc, 'input', { attrs: { id: 'login-password', type: 'password', name: 'password', autocomplete: 'current-password', required: true, maxlength: '1024', 'data-role': 'login-password' } }));
  const button = /** @type {HTMLButtonElement} */ (el(doc, 'button', { attrs: { type: 'submit', 'data-role': 'login-submit' } }, 'Sign in'));
  const error = el(doc, 'p', { attrs: { class: 'login-error', role: 'alert', 'data-role': 'login-error' } });
  const form = el(doc, 'form', { attrs: { id: 'login-form', class: alone ? 'login' : 'auth-form', novalidate: true, 'aria-label': 'Main Admin sign-in', 'data-role': 'login-form' }, on: { submit: (ev) => void submitWith(shared, ev, email, password, error, onSubmit) } },
    alone ? el(doc, 'h1', {}, 'Ethio Bingo Physical') : null,
    el(doc, 'p', { attrs: { class: 'login-lead' } }, 'Main Admin sign-in with your admin system account. Operators whose admin system account is on the operator allowlist can sign in here too.'),
    el(doc, 'label', { attrs: { for: 'login-email' } }, 'Email'),
    email,
    el(doc, 'label', { attrs: { for: 'login-password' } }, 'Password'),
    password,
    button,
    error,
  );
  shared.errors.push(error);
  shared.switches.push((on) => {
    email.disabled = on;
    password.disabled = on;
    button.disabled = on;
    button.textContent = on ? 'Signing in…' : 'Sign in';
    form.setAttribute('aria-busy', on ? 'true' : 'false');
  });
  return {
    form,
    clear() {
      email.value = '';
      password.value = '';
      error.textContent = '';
    },
    /** @param {string} text */
    showError(text) {
      error.textContent = text;
    },
  };
}

/**
 * The Main Admin sign-in form, as before B3d: its element is the form.
 * @param {Document} doc
 * @param {{ onSubmit: (email: string, password: string) => Promise<LoginOutcome> }} opts
 */
export function createLoginView(doc, opts) {
  const admin = buildAdminForm(doc, newShared(), opts.onSubmit, true);
  return {
    element: admin.form,
    /** For a reset of the page (sign-out, expiry): empties both fields and any error. */
    clear: admin.clear,
    showError: admin.showError,
  };
}

/**
 * B3d: the sign-in screen, Operator and Main Admin on two tabs, Operator first.
 * @param {Document} doc
 * @param {{
 *   onSubmit: (email: string, password: string) => Promise<LoginOutcome>,
 *   onOperatorSubmit: (username: string, password: string) => Promise<LoginOutcome>,
 * }} opts
 */
export function createSignInScreen(doc, opts) {
  const shared = newShared();
  const admin = buildAdminForm(doc, shared, opts.onSubmit, false);
  const username = /** @type {HTMLInputElement} */ (el(doc, 'input', { attrs: { id: 'operator-login-username', type: 'text', name: 'username', autocomplete: 'username', required: true, spellcheck: 'false', maxlength: '64', 'data-role': 'operator-login-username' } }));
  const opPassword = /** @type {HTMLInputElement} */ (el(doc, 'input', { attrs: { id: 'operator-login-password', type: 'password', name: 'password', autocomplete: 'current-password', required: true, maxlength: '1024', 'data-role': 'operator-login-password' } }));
  const opButton = /** @type {HTMLButtonElement} */ (el(doc, 'button', { attrs: { type: 'submit', 'data-role': 'operator-login-submit' } }, 'Sign in'));
  const opError = el(doc, 'p', { attrs: { class: 'login-error', role: 'alert', 'data-role': 'operator-login-error' } });
  const opForm = el(doc, 'form', {
    attrs: { id: 'operator-login-form', class: 'auth-form', novalidate: true, 'aria-label': 'Operator sign-in', 'data-role': 'operator-login-form' },
    on: { submit: (ev) => void submitWith(shared, ev, username, opPassword, opError, opts.onOperatorSubmit) },
  },
  el(doc, 'p', { attrs: { class: 'login-lead' } }, 'Operator sign-in with the username and password the main admin gave you.'),
  el(doc, 'label', { attrs: { for: 'operator-login-username' } }, 'Username'),
  username,
  el(doc, 'label', { attrs: { for: 'operator-login-password' } }, 'Password'),
  opPassword,
  opButton,
  opError,
  );
  shared.errors.push(opError);
  shared.switches.push((on) => {
    username.disabled = on;
    opPassword.disabled = on;
    opButton.disabled = on;
    opButton.textContent = on ? 'Signing in…' : 'Sign in';
    opForm.setAttribute('aria-busy', on ? 'true' : 'false');
  });
  /** @type {LoginTab} */ let tab = 'operator';

  /** @param {LoginTab} t @param {string} text */
  const tabButton = (t, text) => /** @type {HTMLButtonElement} */ (el(doc, 'button', {
    attrs: { type: 'button', class: 'secondary auth-tab', role: 'tab', id: `login-tab-${t}`, 'aria-controls': t === 'operator' ? 'operator-login-form' : 'login-form', 'data-role': `login-tab-${t}` },
    on: { click: () => select(t) },
  }, text));
  const opTab = tabButton('operator', 'Operator');
  const adminTab = tabButton('admin', 'Main Admin');

  /** @param {LoginTab} t */
  function select(t) {
    if (shared.busy) return;
    tab = t;
    for (const [b, f, on] of /** @type {[HTMLButtonElement, HTMLElement, boolean][]} */ ([[opTab, opForm, t === 'operator'], [adminTab, admin.form, t === 'admin']])) {
      b.setAttribute('aria-selected', on ? 'true' : 'false');
      b.setAttribute('class', on ? 'secondary auth-tab auth-tab-on' : 'secondary auth-tab');
      f.hidden = !on;
      f.setAttribute('class', on ? 'auth-form' : 'auth-form auth-off');
    }
  }
  select('operator');

  const element = el(doc, 'section', { attrs: { class: 'login', 'aria-label': 'Sign in', 'data-role': 'login' } },
    el(doc, 'h1', {}, 'Ethio Bingo Physical'),
    el(doc, 'div', { attrs: { class: 'auth-tabs', role: 'tablist', 'aria-label': 'Account type', 'data-role': 'login-tabs' } }, opTab, adminTab),
    opForm,
    admin.form,
  );

  return {
    element,
    /** For a reset of the page (sign-out, expiry): empties every field and any error. The chosen tab stays. */
    clear() {
      admin.clear();
      username.value = '';
      opPassword.value = '';
      opError.textContent = '';
    },
    /** @param {string} text  shown on the Main Admin form, as before B3d */
    showError: admin.showError,
    /** The tab shown. */
    tab: () => tab,
    select,
  };
}
