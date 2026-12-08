// @ts-check
// The password change form of a Physical operator account (B3d). Text only (dom.js). It sends nothing itself: submit calls
// onSubmit (passwordActions.js change).
//   forced   after a sign-in with a temporary password (B3c: creation or a main admin's reset) the dashboard shows only this form,
//            with the header's Log out: nothing else is allowed until the password is changed (the backend refuses it anyway).
//   account  the same form on the Account tab, for a Physical operator session only (an admin-system account changes its password
//            in the admin system).
// The three fields are password fields that this page never fills in. On submit the values are read and every field is emptied at
// once, before any check: a password is never kept here, never shown and never put into a message. A mistake means typing again.
// clear() empties the fields and the message; dashboard.js calls it on every session change, when the tab is left and on pagehide.

import { el } from './dom.js';
import { PASSWORD_HINT } from './accountAdminRules.js';

/** @typedef {import('./passwordActions.js').PasswordOutcome} PasswordOutcome */

/**
 * @param {Document} doc
 * @param {{ mode: 'forced' | 'account', onSubmit: (current: string, next: string, confirm: string) => Promise<PasswordOutcome> }} opts
 * @returns {{ element: HTMLElement, setVisible: (on: boolean) => void, setAccount: (fullName: string, username: string) => void, clear: () => void }}
 */
export function buildPasswordForm(doc, opts) {
  const p = opts.mode === 'forced' ? 'forced-password' : 'account-password';
  let busy = false;
  /** @param {string} id @param {string} auto */
  const field = (id, auto) => /** @type {HTMLInputElement} */ (el(doc, 'input', {
    attrs: { id: `${p}-${id}`, name: `${p}-${id}`, type: 'password', autocomplete: auto, spellcheck: 'false', maxlength: '1024', 'data-role': `${p}-${id}` },
  }));
  const current = field('current', 'current-password');
  const next = field('new', 'new-password');
  const confirm = field('confirm', 'new-password');
  const submit = /** @type {HTMLButtonElement} */ (el(doc, 'button', { attrs: { type: 'submit', 'data-role': `${p}-submit` } }, 'Change password'));
  const error = el(doc, 'p', { attrs: { class: 'note', role: 'alert', 'aria-live': 'polite', 'data-role': `${p}-error` } });
  const who = el(doc, 'p', { attrs: { class: 'note', 'data-role': `${p}-who` } });

  /** @param {boolean} on */
  const setBusy = (on) => {
    busy = on;
    for (const f of [current, next, confirm]) f.disabled = on;
    submit.disabled = on;
    submit.textContent = on ? 'Changing…' : 'Change password';
    form.setAttribute('aria-busy', on ? 'true' : 'false');
  };

  const form = el(doc, 'form', {
    attrs: { novalidate: true, 'aria-label': 'Change your password', 'data-role': `${p}-form` },
    on: {
      submit: (e) => {
        e.preventDefault();
        if (busy) return;
        const c = current.value;
        const n = next.value;
        const r = confirm.value;
        current.value = ''; // all three at once, before anything else
        next.value = '';
        confirm.value = '';
        error.textContent = '';
        setBusy(true);
        void opts.onSubmit(c, n, r).catch(() => ({ ok: false, message: 'Password not changed. Try again.' })).then((o) => {
          setBusy(false);
          if (!o.ok) error.textContent = o.message;
        });
      },
    },
  },
  el(doc, 'label', { attrs: { for: `${p}-current` } }, opts.mode === 'forced' ? 'Temporary password' : 'Current password'), current,
  el(doc, 'label', { attrs: { for: `${p}-new` } }, 'New password'), next,
  el(doc, 'label', { attrs: { for: `${p}-confirm` } }, 'New password again'), confirm,
  el(doc, 'p', { attrs: { class: 'note', 'data-role': `${p}-hint` } }, PASSWORD_HINT),
  el(doc, 'div', { attrs: { class: 'header-controls' } }, submit), error);

  const element = el(doc, 'article', { attrs: { class: opts.mode === 'forced' ? 'card auth-card' : 'card', 'data-role': `${p}-card` } },
    el(doc, opts.mode === 'forced' ? 'h2' : 'h3', {}, opts.mode === 'forced' ? 'Change your temporary password' : 'Change your password'),
    opts.mode === 'forced'
      ? el(doc, 'p', { attrs: { class: 'note' } }, 'This account signed in with a temporary password. Choose your own password to continue; nothing else is available until it is changed.')
      : el(doc, 'p', { attrs: { class: 'note' } }, 'Your Physical Bingo operator password. After the change this page starts again on the overview, signed in with the new password.'),
    who, form);

  return {
    element,
    /** @param {boolean} on */
    setVisible(on) {
      element.hidden = !on;
    },
    /** @param {string} fullName @param {string} username */
    setAccount(fullName, username) {
      who.textContent = username === '' ? '' : `Signed in as ${fullName === '' ? username : `${fullName} (${username})`}.`;
    },
    clear() {
      current.value = '';
      next.value = '';
      confirm.value = '';
      error.textContent = '';
    },
  };
}
