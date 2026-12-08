// B3d end to end: startDashboard on the fake DOM against fakeBackend + test/fakeAuthBackend.js (the real account routes, field
// parsers, password policy, temporary password generator and errors; the Physical session guard as auth/guard.ts answers it).
//   sign-in      two tabs, Operator first; each form sends only to its own server; refusals said on the form (wrong password,
//                lockout with its wait, disabled, suspended); logout ends the Physical session on the server (204) and here
//   forced       a temporary password: only the change form and Log out, nothing else sent; mismatch, wrong current password and
//                a policy refusal said; the change replaces the token and the dashboard opens
//   ended        a Physical session reset, disabled, suspended or expired elsewhere: signed out here with the reason
//   account tab  a Physical operator changes the password; an admin-system session gets no password form
//   accounts     the main admin creates an account and resets a password: the temporary password shown once in the section and
//                nowhere else (store, messages, notification history, other requests); hidden on Hide, tab exit, logout and
//                pagehide; refusals (taken username, bad field, wrong PIN) create nothing and keep the typed fields
//   permissions  an operator gets no account section and the backend refuses its requests
import { afterEach, describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { startDashboard } from '../dashboard.js';
import { validateConfig } from '../config.js';
import { ACCOUNT_BUSY } from '../accountAdminActions.js';
import { all, byRole, fakeDocument, fakeWindow, settle, texts } from './fakeDom.js';
import { fakeBackend, sessionInfo } from './fakeBackend.js';
import { withAccounts } from './fakeAuthBackend.js';

const BACKEND = new URL('../../../physicalbackend/src/', import.meta.url);
const { checkPasswordRules } = await import(new URL('domain/passwordPolicy.ts', BACKEND).href);

const HANDLES = new Set();
afterEach(() => {
  for (const h of HANDLES) h.live?.stop();
  HANDLES.clear();
});

const LOCAL = validateConfig({ apiBase: 'http://localhost:4100', adminLogin: 'http://127.0.0.1:4599/api/admin/login', csp: 'connect-src http://localhost:4100 http://127.0.0.1:4599', pageOrigin: 'http://localhost:5173' });
const pause = (ms) => new Promise((r) => setTimeout(r, ms));
async function waitFor(cond, what = 'condition', ms = 4000) {
  const end = Date.now() + ms;
  while (!cond()) {
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await pause(5);
  }
}
const PIN = '271828'; // fakeAccessBackend's seeded PIN
const PW = 'Rift-Valley77Sun';
const TEMP = 'Temp-Start42Pass';
const NEW_PW = 'Blue-Nile42Morning';
const ADMIN = () => sessionInfo({ userId: 'u_admin', role: 'main_admin', isMainAdmin: true });

async function boot() {
  const { doc, app } = fakeDocument();
  const made = [];
  const create = doc.createElement.bind(doc);
  doc.createElement = (tag) => { const e = create(tag); made.push(e); return e; };
  const be = fakeBackend({ session: ADMIN() });
  const ab = await withAccounts(be, { admin: 'u_admin', pinSetFor: ['u_admin'] });
  be.calls.length = 0;
  ab.calls.length = 0;
  const win = fakeWindow();
  const handle = startDashboard({ doc, win, config: LOCAL, fetchImpl: ab.fetchImpl, setTimer: () => 1, clearTimer: () => undefined });
  HANDLES.add(handle);
  const role = (r) => byRole(app, r);
  const field = (r) => made.find((e) => e.getAttribute('data-role') === r);
  const text = (r) => role(r)?.textContent ?? null;
  const click = (r) => {
    const e = role(r);
    assert.ok(e, `${r} is shown`);
    e.dispatch('click');
  };
  const messages = () => text('messages') ?? '';
  const s = () => handle.store.get();
  /** Nothing secret kept or shown: not in the store, the page, the notification history, a URL or any request but its own. */
  const nothingKept = (secrets) => {
    const seen = JSON.stringify(s()) + texts(app).join(' ') + JSON.stringify(handle.notices.list()) + be.calls.map((c) => c.url).join();
    for (const x of secrets) assert.equal(seen.includes(x), false, 'a secret is kept or shown');
  };
  return { doc, app, be, ab, win, handle, role, field, text, click, messages, s, nothingKept };
}
async function operatorSignIn(b, username, password) {
  b.click('login-tab-operator');
  b.field('operator-login-username').value = username;
  b.field('operator-login-password').value = password;
  b.role('operator-login-form').dispatch('submit');
  await settle();
}
async function adminSignIn(b) {
  b.be.state.session = ADMIN();
  b.click('login-tab-admin');
  b.field('login-email').value = 'admin@physical-local.invalid';
  b.field('login-password').value = 'pw-123';
  b.role('login-form').dispatch('submit');
  await settle();
  await waitFor(() => b.s().overview !== null, 'the overview');
}
async function signOut(b) {
  b.click('logout');
  await waitFor(() => b.s().sessionStatus === 'signed_out', 'the sign-out');
}
async function onAccounts(b) {
  b.click('tab-settings');
  await waitFor(() => b.s().operatorAccounts !== null && b.s().busy['operator-accounts'] === undefined, 'the account list');
}
const createAccount = (b, o = {}) => {
  const v = { username: 'abebe.k', fullName: 'Abebe Kebede', phone: '0911 22 33 44', location: 'Bole, Addis Ababa', pin: PIN, ...o };
  b.field('account-create-username').value = v.username;
  b.field('account-create-fullname').value = v.fullName;
  b.field('account-create-phone').value = v.phone;
  b.field('account-create-location').value = v.location;
  b.field('account-create-pin').value = v.pin;
  b.role('account-create-form').dispatch('submit');
};
const idle = (b) => waitFor(() => b.s().busy[ACCOUNT_BUSY] !== true, 'the change to end');
const nonAuthCalls = (b) => b.ab.calls.filter((c) => c.auth?.startsWith('Bearer pbs_') && !['POST /auth/password', 'POST /logout'].includes(c.key));

describe('B3d sign-in, password change and logout', () => {
  test('two tabs, Operator first; the operator form sends only to the physicalbackend; the dashboard opens; logout ends it there', async () => {
    const b = await boot();
    assert.equal(b.role('login-tab-operator').getAttribute('aria-selected'), 'true');
    assert.equal(b.role('operator-login-form').hidden, false);
    assert.equal(b.role('login-form').hidden, true, 'the Main Admin form waits behind its tab');
    b.click('login-tab-admin');
    assert.deepEqual([b.role('operator-login-form').hidden, b.role('login-form').hidden], [true, false]);
    const a = await b.ab.seed({ username: 'abebe.k', password: PW });
    await operatorSignIn(b, ' abebe.k ', PW);
    await waitFor(() => b.s().overview !== null, 'the overview');
    assert.deepEqual(b.be.calls.filter((c) => c.key === 'POST /auth/login').map((c) => c.body), [{ username: 'abebe.k', password: PW }]);
    assert.equal(b.be.count('POST /api/admin/login'), 0, 'nothing to the admin system');
    assert.equal(b.field('operator-login-password').value, '', 'the password field is emptied');
    assert.equal(b.handle.session.kind(), 'operator');
    assert.equal(b.s().sessionInfo?.userId, a.userId);
    b.nothingKept([PW]);
    await signOut(b);
    assert.deepEqual(b.ab.tokensOf(a.userId).map((t) => t.ended), ['logout'], 'the session ended on the server');
    await waitFor(() => /Signed out\./.test(b.messages()), 'the sign-out message');
    assert.equal(b.field('operator-login-username').value, '');
  });

  test('refusals on the operator form: wrong password, the lock after five with its wait, disabled, suspended; nothing signed in', async () => {
    const b = await boot();
    await b.ab.seed({ username: 'abebe.k', password: PW });
    await operatorSignIn(b, 'abebe.k', 'Wrong-Pass99x');
    await waitFor(() => b.text('operator-login-error') !== '', 'the refusal');
    assert.equal(b.text('operator-login-error'), 'Username or password is incorrect');
    for (let i = 0; i < 4; i += 1) {
      await operatorSignIn(b, 'abebe.k', 'Wrong-Pass99x');
      await waitFor(() => b.role('operator-login-submit').disabled === false, 'the form');
    }
    await operatorSignIn(b, 'abebe.k', PW);
    await waitFor(() => /locked/.test(b.text('operator-login-error')), 'the lock');
    assert.equal(b.text('operator-login-error'), 'Too many failed sign-ins. Sign-in is locked: try again in about 15 minutes.');
    await b.ab.seed({ username: 'almaz', password: PW, allowlisted: false });
    await operatorSignIn(b, 'almaz', PW);
    await waitFor(() => /disabled/.test(b.text('operator-login-error')), 'disabled');
    assert.equal(b.text('operator-login-error'), 'This account is disabled. Ask the main admin to enable it.');
    const k = await b.ab.seed({ username: 'kebede', password: PW });
    b.ab.suspend(k.userId);
    await operatorSignIn(b, 'kebede', PW);
    await waitFor(() => /suspended/.test(b.text('operator-login-error')), 'suspended');
    assert.equal(b.text('operator-login-error'), 'This account\'s subscription is suspended. Contact the main admin.');
    assert.equal(b.s().sessionStatus, 'signed_out');
    assert.equal(b.handle.session.token(), null);
    b.nothingKept([PW, 'Wrong-Pass99x']);
  });

  test('a temporary password: only the change form and Log out; local and server refusals said; the change opens the dashboard', async () => {
    const b = await boot();
    const a = await b.ab.seed({ username: 'abebe.k', password: TEMP, mustChangePassword: true });
    await operatorSignIn(b, 'abebe.k', TEMP);
    await waitFor(() => b.role('forced-password-card') !== null, 'the forced change');
    assert.equal(b.role('tabs'), null, 'no navigation');
    assert.equal(b.text('forced-password-who'), 'Signed in as Abebe Kebede (abebe.k).');
    assert.equal(b.role('logout').disabled, false, 'Log out stays available');
    await settle(20);
    assert.deepEqual(nonAuthCalls(b), [], 'no session read, overview or stream before the change');
    const submit = (current, next, confirm) => {
      b.field('forced-password-current').value = current;
      b.field('forced-password-new').value = next;
      b.field('forced-password-confirm').value = confirm;
      b.role('forced-password-form').dispatch('submit');
      assert.deepEqual(['current', 'new', 'confirm'].map((f) => b.field(`forced-password-${f}`).value), ['', '', ''], 'all three emptied at once');
    };
    submit(TEMP, NEW_PW, `${NEW_PW}x`);
    await waitFor(() => b.text('forced-password-error') !== '', 'the mismatch');
    assert.equal(b.text('forced-password-error'), 'The two new passwords do not match. Type them again.');
    assert.equal(b.be.count('POST /auth/password'), 0, 'a mismatch sends nothing');
    submit('Not-The-Temp42x', NEW_PW, NEW_PW);
    await waitFor(() => /current password is wrong/.test(b.text('forced-password-error')), 'the wrong current password');
    submit(TEMP, 'Abebe.K-Pass42!', 'Abebe.K-Pass42!');
    await waitFor(() => /username/.test(b.text('forced-password-error')), 'the policy refusal');
    assert.equal(b.text('forced-password-error'), 'Nothing was changed: Password must not contain your username.');
    submit(TEMP, NEW_PW, NEW_PW);
    await waitFor(() => b.s().overview !== null, 'the dashboard');
    assert.equal(b.role('forced-password-card'), null);
    const tokens = b.ab.tokensOf(a.userId);
    assert.deepEqual(tokens.map((t) => t.ended), ['replaced', null], 'the old session ended, the new one is open');
    const sessionReads = b.ab.calls.filter((c) => c.key === 'GET /session');
    assert.ok(sessionReads.length >= 1 && sessionReads.every((c) => c.auth === `Bearer ${tokens[1].token}`), 'the dashboard uses the new token only');
    assert.match(b.messages(), /Password changed\./);
    assert.equal(b.ab.accounts()[0].mustChangePassword, false);
    b.nothingKept([TEMP, NEW_PW, 'Abebe.K-Pass42!']);
  });

  test('a Physical session ended elsewhere: reset, disabled, suspended or expired; signed out here with the reason', async () => {
    const b = await boot();
    const a = await b.ab.seed({ username: 'abebe.k', password: PW });
    const cases = [
      [() => b.ab.endSessions(a.userId, 'reset'), 'Signed out: Not authenticated. This session was ended: signed out elsewhere, its password was reset, or its account was changed. Sign in again.'],
      [() => b.ab.disableKeepingSessions(a.userId), 'Signed out: This account is disabled. Ask the main admin to enable it.'],
      [() => b.ab.suspendKeepingSessions(a.userId), 'Signed out: This account is suspended. Its subscription is suspended. Contact the main admin.'],
      [() => b.ab.expire(b.handle.session.token()), 'Signed out: Session expired'],
    ];
    for (const [end, words] of cases) {
      await operatorSignIn(b, 'abebe.k', PW);
      await waitFor(() => b.s().overview !== null, 'the overview');
      await end();
      await b.handle.loadOverview();
      await waitFor(() => b.s().sessionStatus === 'signed_out', words);
      await waitFor(() => b.messages().includes(words), words);
      assert.equal(b.handle.session.token(), null);
      b.ab.enable(a.userId);
      b.ab.reinstate(a.userId);
    }
  });

  test('the Account tab: a Physical operator changes the password; an admin-system session gets no password form', async () => {
    const b = await boot();
    const a = await b.ab.seed({ username: 'abebe.k', password: PW });
    await operatorSignIn(b, 'abebe.k', PW);
    await waitFor(() => b.s().overview !== null, 'the overview');
    b.click('tab-account');
    assert.equal(b.role('account-password-card').hidden, false);
    b.field('account-password-current').value = PW;
    b.field('account-password-new').value = NEW_PW;
    b.field('account-password-confirm').value = NEW_PW;
    b.role('account-password-form').dispatch('submit');
    await waitFor(() => /Password changed\./.test(b.messages()), 'the change');
    assert.deepEqual(b.ab.tokensOf(a.userId).map((t) => t.ended), ['replaced', null]);
    assert.equal(b.role('tabs') !== null, true, 'still signed in');
    await signOut(b);
    await adminSignIn(b);
    b.click('tab-account');
    assert.equal(b.role('account-password-card').hidden, true, 'the admin system keeps its own password');
    b.nothingKept([PW, NEW_PW]);
  });
});

describe('B3d Operator accounts for the main admin', () => {
  test('create: the exact body; the temporary password shown once in the section and nowhere else; the new account signs in with it', async () => {
    const b = await boot();
    await adminSignIn(b);
    await onAccounts(b);
    assert.ok(b.role('accounts-empty'), 'no accounts yet');
    createAccount(b);
    assert.equal(b.field('account-create-pin').value, '', 'the PIN is emptied at once');
    await idle(b);
    await waitFor(() => b.text('account-once-password') !== '', 'the temporary password');
    const temp = b.text('account-once-password');
    assert.equal(checkPasswordRules(temp, { username: 'abebe.k', phoneE164: '+251911223344' }).ok, true, 'it passes the policy');
    assert.equal(b.role('account-once').hidden, false);
    assert.equal(b.text('account-once-title'), 'Temporary password for the new account abebe.k');
    assert.deepEqual(b.be.calls.filter((c) => c.key === 'POST /operators/accounts').map((c) => c.body), [{ username: 'abebe.k', fullName: 'Abebe Kebede', phone: '0911 22 33 44', location: 'Bole, Addis Ababa', pin: PIN }]);
    await waitFor(() => /Must change password/.test(b.text('accounts-list') ?? ''), 'the list');
    assert.match(b.messages(), /Account abebe\.k created and added as an operator\./);
    const created = b.ab.accounts()[0];
    assert.deepEqual(b.ab.adminAudit.map((x) => [x.actorId, x.action]), [['u_admin', 'account.created']]);
    assert.ok(b.ab.active().includes(created.userId), 'on the allowlist');
    assert.deepEqual(['username', 'fullname', 'phone', 'location'].map((f) => b.field(`account-create-${f}`).value), ['', '', '', ''], 'emptied after the creation');
    // nowhere else: the store, the messages, the notification history, a URL (the page shows it once, in its own element)
    const elsewhere = JSON.stringify(b.s()) + JSON.stringify(b.handle.notices.list()) + b.messages() + b.be.calls.map((c) => c.url + JSON.stringify(c.body)).join();
    assert.equal(elsewhere.includes(temp), false);
    b.click('account-once-hide');
    assert.deepEqual([b.role('account-once').hidden, b.text('account-once-password')], [true, '']);
    assert.equal(texts(b.app).join(' ').includes(temp), false, 'gone from the page');
    await signOut(b);
    await operatorSignIn(b, 'abebe.k', temp);
    await waitFor(() => b.role('forced-password-card') !== null, 'the new account must change its password');
  });

  test('reset: a confirm form for that account; a new temporary password once; the operator\'s open session ends; tab exit, logout and pagehide hide it', async () => {
    const b = await boot();
    const a = await b.ab.seed({ username: 'almaz', password: PW });
    // almaz is signed in elsewhere
    const r = await b.ab.fetchImpl('http://localhost:4100/auth/login', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ username: 'almaz', password: PW }) });
    assert.equal(r.status, 200);
    await adminSignIn(b);
    await onAccounts(b);
    const resetButton = () => all(b.app).find((e) => e.getAttribute('aria-label') === 'Reset the password of almaz') ?? null;
    resetButton().dispatch('click');
    assert.match(b.text('account-reset-question'), /^Reset the password of almaz\? Their current password stops working at once and their open session ends\./);
    b.field('account-reset-pin').value = PIN;
    b.role('account-reset-form').dispatch('submit');
    assert.equal(b.field('account-reset-pin').value, '');
    await waitFor(() => b.text('account-once-password') !== '', 'the temporary password');
    const temp = b.text('account-once-password');
    assert.equal(b.text('account-once-title'), 'New temporary password for almaz');
    assert.deepEqual(b.ab.tokensOf(a.userId).map((t) => t.ended), ['reset'], 'the open session ended');
    assert.equal(b.ab.accounts()[0].mustChangePassword, true);
    assert.equal(b.role('account-reset-form'), null, 'the confirm form closed');
    assert.equal(JSON.stringify(b.handle.notices.list()).includes(temp), false);
    b.click('tab-overview');
    assert.equal(b.field('account-once-password').textContent, '', 'leaving the tab hides it');
    await onAccounts(b);
    resetButton().dispatch('click');
    b.field('account-reset-pin').value = PIN;
    b.role('account-reset-form').dispatch('submit');
    await waitFor(() => b.text('account-once-password') !== '', 'another temporary password');
    b.win.fire('pagehide');
    assert.equal(b.field('account-once-password').textContent, '', 'pagehide hides it');
    b.click('tab-overview');
    await onAccounts(b);
    resetButton().dispatch('click');
    b.field('account-reset-pin').value = PIN;
    b.role('account-reset-form').dispatch('submit');
    await waitFor(() => b.text('account-once-password') !== '', 'a third');
    await signOut(b);
    assert.equal(b.field('account-once-password').textContent, '', 'logout hides it');
  });

  test('refusals: a taken username, a field the backend refuses, a wrong PIN; nothing created; the typed fields kept, the PIN emptied', async () => {
    const b = await boot();
    await b.ab.seed({ username: 'abebe.k', password: PW, phoneE164: '+251922334455' });
    await adminSignIn(b);
    await onAccounts(b);
    createAccount(b);
    await waitFor(() => /already taken/.test(b.messages()), 'the taken username');
    assert.match(b.messages(), /Account not created: that username is already taken\. Choose another one\./);
    assert.equal(b.field('account-create-username').value, 'abebe.k', 'kept for review');
    createAccount(b, { username: 'kebede', phone: '0922 33 44 55' });
    await waitFor(() => /phone number is already used/.test(b.messages()), 'the taken phone');
    createAccount(b, { username: 'kebede', phone: '0811 22 33 44' });
    await waitFor(() => /Phone number has characters or a form that is not allowed/.test(b.messages()), 'the bad phone');
    createAccount(b, { username: 'kebede', pin: '314159' });
    await waitFor(() => /the PIN is wrong/.test(b.messages()), 'the wrong PIN');
    const creates = b.be.count('POST /operators/accounts');
    createAccount(b, { username: 'kebede', fullName: '   ' });
    await waitFor(() => b.text('account-create-error') !== '', 'the empty field');
    assert.equal(b.text('account-create-error'), 'Enter the full name.');
    assert.equal(b.be.count('POST /operators/accounts'), creates, 'an empty field: nothing sent');
    await idle(b);
    assert.equal(b.ab.accounts().length, 1, 'nothing created');
    assert.equal(b.role('account-once').hidden, true, 'no temporary password');
    assert.equal(b.field('account-create-pin').value, '');
  });

  test('permissions: an operator gets no Operator accounts section, and the backend refuses its requests', async () => {
    const b = await boot();
    await b.ab.seed({ username: 'abebe.k', password: PW });
    await operatorSignIn(b, 'abebe.k', PW);
    await waitFor(() => b.s().overview !== null, 'the overview');
    b.click('tab-settings');
    await settle(20);
    assert.equal(b.role('accounts-card'), null);
    assert.equal(b.ab.calls.filter((c) => c.key.includes('/operators/accounts') || c.key.endsWith('/password-reset')).length, 0, 'nothing sent');
    await assert.rejects(b.handle.api.operatorAccounts({}), (e) => e.status === 403);
    await assert.rejects(b.handle.api.createOperatorAccount({ username: 'x1y', fullName: 'X Y', phone: '0911000000', location: 'B' }, PIN, {}), (e) => e.status === 403);
    assert.equal(b.ab.accounts().length, 1);
  });
});
