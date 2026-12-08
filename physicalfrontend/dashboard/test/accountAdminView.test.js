// B3d: accountAdminView.js and passwordView.js on the fake DOM. The account section: the main admin only; the list with each status;
// the PIN read and emptied at once, a malformed PIN never handed on; the temporary password shown once, in its own element, until
// Hide it, another change or clear(); another session empties everything. The password form: the three fields read and emptied at
// once; a refusal shown as text; clear() empties fields and text; setVisible and setAccount.
import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { ACCOUNT_BUSY } from '../accountAdminActions.js';
import { buildAccountAdminSection } from '../accountAdminView.js';
import { buildPasswordForm } from '../passwordView.js';
import { initialState, withBusy } from '../store.js';
import { all, byRole, fakeDocument, settle, texts } from './fakeDom.js';
import { sessionInfo } from './fakeBackend.js';

const TEMP = 'Temp-Start42Pass';
const PIN = '271828';
const ACC = { userId: 'pa_aaaaaaaaaaaaaaaaaaaaaaaaaa', username: 'abebe.k', fullName: 'Abebe Kebede', phone: '+251911223344', location: 'Bole', mustChangePassword: false, version: 1, createdAt: '2026-12-06T07:00:00.000Z', createdBy: 'u_admin', onAllowlist: true, suspended: false };
const ADMIN = sessionInfo({ userId: 'u_admin', role: 'main_admin', isMainAdmin: true, actions: ['operator.manage'] });
const state = (o = {}) => ({ ...initialState(), sessionStatus: 'signed_in', sessionInfo: ADMIN, operatorAccounts: { list: [ACC] }, ...o });

function section(answers = {}) {
  const { doc } = fakeDocument();
  const calls = [];
  const v = buildAccountAdminSection(doc, {
    onReload: async () => { calls.push(['reload']); return { kind: 'failed' }; },
    onCreate: async (raw, pin) => { calls.push(['create', raw, pin]); return answers.create ?? { kind: 'issued', what: 'create', userId: 'pa_b', username: raw.username, temporaryPassword: TEMP }; },
    onReset: async (id, name, pin) => { calls.push(['reset', id, name, pin]); return answers.reset ?? { kind: 'issued', what: 'reset', userId: id, username: name, temporaryPassword: TEMP }; },
  });
  const role = (r) => byRole(v.element, r);
  const fill = (o = {}) => {
    const x = { username: 'almaz', fullname: 'Almaz T', phone: '0911000000', location: 'Bole', pin: PIN, ...o };
    for (const k of ['username', 'fullname', 'phone', 'location', 'pin']) role(`account-create-${k}`).value = x[k];
  };
  return { v, role, fill, calls, doc };
}

describe('B3d Operator accounts section', () => {
  test('the main admin only: an operator gets nothing; the list shows every status', () => {
    const t = section();
    t.v.update(state({ sessionInfo: sessionInfo() }));
    assert.equal(t.v.element.childNodes.length, 0);
    const list = [ACC, { ...ACC, userId: 'pa_b', username: 'b', mustChangePassword: true }, { ...ACC, userId: 'pa_c', username: 'c', suspended: true }, { ...ACC, userId: 'pa_d', username: 'd', onAllowlist: false }];
    t.v.update(state({ operatorAccounts: { list } }));
    assert.match(t.role('accounts-list').textContent, /abebe\.k.*Active.*b.*Must change password.*c.*Subscription suspended.*d.*Disabled/s);
    assert.equal(all(t.v.element).filter((e) => e.getAttribute('data-role') === 'account-reset').length, 4);
    t.v.update(state({ operatorAccounts: { list: [] } }));
    assert.ok(t.role('accounts-empty'));
    t.v.update(state({ operatorAccounts: null }));
    assert.match(t.role('accounts-load').textContent, /not loaded/);
  });

  test('create: the PIN emptied at once; a malformed PIN never handed on; the temporary password shown once, then hidden', async () => {
    const t = section();
    t.v.update(state());
    t.fill({ pin: '12' });
    t.role('account-create-form').dispatch('submit');
    assert.equal(t.role('account-create-pin').value, '');
    assert.match(t.role('account-create-error').textContent, /^The PIN /);
    t.fill();
    t.role('account-create-form').dispatch('submit');
    assert.equal(t.role('account-create-pin').value, '');
    await settle();
    assert.deepEqual(t.calls, [['create', { username: 'almaz', fullName: 'Almaz T', phone: '0911000000', location: 'Bole' }, PIN]]);
    assert.equal(t.role('account-once').hidden, false);
    assert.equal(t.role('account-once-password').textContent, TEMP);
    assert.equal(t.role('account-create-username').value, '', 'the fields emptied after a creation');
    t.v.update(state());
    assert.equal(t.role('account-once-password').textContent, TEMP, 'kept across updates');
    t.role('account-once-hide').dispatch('click');
    assert.deepEqual([t.role('account-once').hidden, t.role('account-once-password').textContent], [true, '']);
    assert.equal(texts(t.v.element).join(' ').includes(TEMP), false);
  });

  test('a refusal keeps the typed fields; busy disables every change control', async () => {
    const t = section({ create: { kind: 'refused', field: 'username' } });
    t.v.update(state());
    t.fill();
    t.role('account-create-form').dispatch('submit');
    await settle();
    assert.equal(t.role('account-create-username').value, 'almaz');
    assert.equal(t.role('account-once').hidden, true);
    t.v.update(withBusy(state(), ACCOUNT_BUSY, true));
    for (const r of ['account-create-submit', 'account-create-pin', 'account-reset']) assert.equal(t.role(r).disabled, true, r);
  });

  test('reset: a confirm form for that account; the PIN emptied; the temporary password shown; Keep closes it', async () => {
    const t = section();
    t.v.update(state());
    t.role('account-reset').dispatch('click');
    assert.match(t.role('account-reset-question').textContent, /^Reset the password of abebe\.k\?/);
    t.role('account-reset-keep').dispatch('click');
    assert.equal(t.role('account-reset-form'), null);
    t.role('account-reset').dispatch('click');
    t.role('account-reset-pin').value = PIN;
    t.role('account-reset-form').dispatch('submit');
    assert.equal(t.role('account-reset-pin').value, '');
    await settle();
    assert.deepEqual(t.calls, [['reset', ACC.userId, 'abebe.k', PIN]]);
    assert.equal(t.role('account-once-title').textContent, 'New temporary password for abebe.k');
    assert.equal(t.role('account-reset-form'), null);
  });

  test('clear() and another session: the temporary password, the typed fields and the confirm form gone', async () => {
    const t = section();
    t.v.update(state());
    t.fill();
    t.role('account-create-form').dispatch('submit');
    await settle();
    t.fill({ pin: '' });
    t.role('account-reset').dispatch('click');
    t.v.clear();
    t.v.update(state());
    assert.equal(t.role('account-once').hidden, true);
    assert.equal(t.role('account-create-username').value, '');
    assert.equal(t.role('account-reset-form'), null);
    t.fill();
    t.role('account-create-form').dispatch('submit');
    await settle();
    t.v.update(state({ sessionInfo: { ...ADMIN } })); // another session object
    assert.deepEqual([t.role('account-once').hidden, t.role('account-once-password').textContent], [true, '']);
  });
});

describe('B3d password form', () => {
  test('the three fields read and emptied at once; a refusal shown; clear(), setVisible and setAccount', async () => {
    const { doc } = fakeDocument();
    const got = [];
    const f = buildPasswordForm(doc, { mode: 'forced', onSubmit: async (...a) => { got.push(a); return { ok: false, message: 'The current password is wrong.' }; } });
    const role = (r) => byRole(f.element, r);
    role('forced-password-current').value = 'a1';
    role('forced-password-new').value = 'b2';
    role('forced-password-confirm').value = 'c3';
    role('forced-password-form').dispatch('submit');
    assert.deepEqual(['current', 'new', 'confirm'].map((k) => role(`forced-password-${k}`).value), ['', '', '']);
    assert.equal(role('forced-password-submit').disabled, true, 'busy while it runs');
    await settle();
    assert.deepEqual(got, [['a1', 'b2', 'c3']]);
    assert.equal(role('forced-password-error').textContent, 'The current password is wrong.');
    assert.equal(role('forced-password-submit').disabled, false);
    f.setAccount('Abebe Kebede', 'abebe.k');
    assert.equal(role('forced-password-who').textContent, 'Signed in as Abebe Kebede (abebe.k).');
    f.clear();
    assert.equal(role('forced-password-error').textContent, '');
    f.setVisible(false);
    assert.equal(f.element.hidden, true);
    const g = buildPasswordForm(doc, { mode: 'account', onSubmit: async () => ({ ok: true }) });
    assert.ok(byRole(g.element, 'account-password-form'));
    assert.match(texts(g.element).join(' '), /At least 10 characters/);
  });
});
