// Stage S3e-4: operator management end to end: startDashboard on the fake DOM, the fake backend with the operator routes of
// test/fakeOperatorBackend.js (the real route handlers and their order of checks, access with the fresh online check, the real
// OperatorService with the allowlist read on every request, the real PinService, body checks and errors). The main admin adds,
// removes and resets a PIN on the Settings tab; the audit records hold the user id and never a PIN; the list is loaded again
// once; an operator gets no section and the backend refuses a request sent anyway; a wrong PIN loads nothing and keeps the id;
// a 409 not_operator does not sign out; a reset target without a PIN, or an admin without one, is named after one read of the
// own PIN status; a main admin demoted meanwhile is refused (403 main_admin_required) before any PIN check and stays signed in;
// the fresh online check down and a lost answer read the list once; a reset that answers pin_check_unavailable, after its
// commit (the pin.reset record is kept) or before any work (the PIN is kept), is unconfirmed; nothing is ever sent again; the PINs and the typed id are emptied on submit (the PIN), tab exit, pagehide, logout,
// expiry and for another account; a change held until after a sign-out and another sign-in changes nothing and says nothing.
import { afterEach, describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { startDashboard } from '../dashboard.js';
import { validateConfig } from '../config.js';
import { OPERATOR_BUSY } from '../operatorActions.js';
import { CANNOT_MANAGE, OWN_ACCOUNT } from '../operatorRules.js';
import { all, byRole, fakeDocument, fakeWindow, settle, texts } from './fakeDom.js';
import { fakeBackend, json, sessionInfo } from './fakeBackend.js';
import { withOperators } from './fakeOperatorBackend.js';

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
const WRONG = '482915';
const ADMIN = (o = {}) => sessionInfo({ userId: 'u_admin', role: 'main_admin', isMainAdmin: true, ...o });
const LIST = 'GET /operators';
// The section's notice after an unconfirmed reset of u1: no pointer to Reload operators, which cannot show a PIN status.
const RESET_NOTICE_U1 = 'The PIN reset of u1 could not be confirmed: it may or may not have been made. Nothing is sent again by itself. Do not send another reset blindly: Reload operators cannot confirm it, as the list shows no PIN status. Check with u1 first: if they have already set a new PIN, another reset would remove it.';

async function boot(o = {}) {
  const { doc, app } = fakeDocument();
  const made = []; // every element built, shown or not: the fields of a form that is not shown are checked too
  const create = doc.createElement.bind(doc);
  doc.createElement = (tag) => { const e = create(tag); made.push(e); return e; };
  const be = fakeBackend({ session: o.session ?? ADMIN() });
  const ob = await withOperators(be, { pinSetFor: o.pinSetFor ?? ['u1', 'u_admin'], operators: o.operators ?? ['u1'] });
  be.calls.length = 0;
  const win = fakeWindow();
  const handle = startDashboard({ doc, win, config: LOCAL, fetchImpl: be.fetchImpl, setTimer: () => 1, clearTimer: () => undefined });
  HANDLES.add(handle);
  const role = (r) => byRole(app, r);
  const field = (r) => made.find((e) => e.getAttribute('data-role') === r);
  const text = (r) => role(r)?.textContent ?? null;
  const click = (r) => {
    const e = role(r);
    assert.ok(e, `${r} is shown`);
    e.dispatch('click');
  };
  const rowButton = (what, userId) => all(app).find((e) => e.getAttribute('data-role') === `operator-${what}` && e.getAttribute('aria-label') === `${what === 'remove' ? 'Remove' : 'Reset the PIN of'} ${userId}`) ?? null;
  const ids = () => all(app).filter((e) => e.getAttribute('data-role') === 'operator-id').map((e) => e.textContent);
  const messages = () => text('messages') ?? '';
  const values = () => [field('operator-add-id').value, field('operator-add-pin').value, field('operator-confirm-pin').value];
  const idle = () => waitFor(() => handle.store.get().busy[OPERATOR_BUSY] !== true, 'the change to end');
  const count = (key) => be.calls.filter((c) => c.key === key).length;
  const isChange = (c) => c.key.startsWith('POST /operators') || c.key === 'POST /api/admin/login';
  /** No PIN anywhere but the change bodies: not in the store, the page, a URL, another request or an audit record. */
  const noPin = () => {
    const seen = JSON.stringify(handle.store.get()) + texts(app).join(' ') + be.calls.map((c) => c.url).join()
      + JSON.stringify(be.calls.filter((c) => !isChange(c)).map((c) => c.body)) + JSON.stringify(ob.audit) + JSON.stringify(ob.operatorAudit);
    for (const p of [PIN, WRONG]) assert.equal(seen.includes(p), false, `${p} is kept or shown`);
  };
  return { doc, app, be, ob, win, handle, role, field, text, click, rowButton, ids, messages, values, idle, count, noPin, s: () => handle.store.get() };
}
async function signIn(b) {
  byRole(b.app, 'login-email').value = 'admin@physical-local.invalid';
  byRole(b.app, 'login-password').value = 'pw-123';
  byRole(b.app, 'login-form').dispatch('submit');
  await settle();
  await waitFor(() => b.s().overview !== null, 'the overview');
}
async function onSettings(o = {}) {
  const b = await boot(o);
  await signIn(b);
  b.click('tab-settings');
  await waitFor(() => b.s().settings !== null, 'the settings');
  if ((o.session ?? ADMIN()).role === 'main_admin') await waitFor(() => b.s().operators !== null && b.s().busy.operators === undefined, 'the operator list');
  return b;
}
const add = (b, typed, pin = PIN) => {
  b.field('operator-add-id').value = typed;
  b.field('operator-add-pin').value = pin;
  b.role('operator-add-form').dispatch('submit');
};
const confirm = (b, what, userId, pin = PIN) => {
  const btn = b.rowButton(what, userId);
  assert.ok(btn, `${what} ${userId} is offered`);
  btn.dispatch('click');
  b.field('operator-confirm-pin').value = pin;
  b.role('operator-confirm-form').dispatch('submit');
};

describe('Settings tab: managing operators as the main admin', () => {
  test('the list, below the settings; an operator added: the exact body, one audit record, the list loaded once more', async () => {
    const b = await onSettings();
    assert.ok(b.role('settings-panel'), 'the settings panel stays');
    assert.deepEqual(b.ids(), ['u1']);
    assert.match(b.role('operators-list').textContent, /Added by u_main_admin\./);
    const lists = b.count(LIST);
    add(b, '  u7 ');
    assert.deepEqual(b.values(), ['  u7 ', '', ''], 'the PIN is emptied at once');
    await waitFor(() => /u7 added as an operator\./.test(b.messages()), 'the add');
    await waitFor(() => b.ids().includes('u7'), 'the list');
    assert.deepEqual(b.be.calls.filter((c) => c.key === 'POST /operators').map((c) => c.body), [{ userId: 'u7', pin: PIN }]);
    assert.deepEqual(b.ob.operatorAudit.map((a) => [a.actorId, a.action, a.payload]), [['u_admin', 'operator.added', { userId: 'u7' }]]);
    assert.deepEqual(b.ob.active(), ['u1', 'u7']);
    await settle(30);
    assert.equal(b.count(LIST) - lists, 1, 'loaded once');
    assert.match(b.role('operators-list').textContent, /u7Added [0-9]{2} [A-Z][a-z]{2} [0-9]{4}, [0-9:]+\. Added by You\./);
    assert.deepEqual(b.values(), ['', '', '']);
    b.noPin();
  });

  test('an operator removed: the row gone, the audit record; the removed account is no longer on the allowlist', async () => {
    const b = await onSettings({ operators: ['u1', 'u2'] });
    confirm(b, 'remove', 'u1');
    await waitFor(() => /u1 removed\./.test(b.messages()), 'the remove');
    await waitFor(() => !b.ids().includes('u1'), 'the list');
    assert.deepEqual(b.ob.operatorAudit.map((a) => [a.actorId, a.action, a.payload]), [['u_admin', 'operator.removed', { userId: 'u1' }]]);
    assert.equal(await b.ob.operators.roleFor({ userId: 'u1', isMainAdmin: false }), null, 'u1 is refused (403 not_operator) on its next request');
    assert.equal(b.role('operator-confirm-form') === null, true, 'the confirm form is closed');
    b.noPin();
  });

  test('a PIN reset: the PIN is gone, the audit record names the account; the list is not loaded again', async () => {
    const b = await onSettings();
    const lists = b.count(LIST);
    confirm(b, 'reset', 'u1');
    await waitFor(() => /The PIN of u1 was reset\./.test(b.messages()), 'the reset');
    assert.equal(b.ob.isSet('u1'), false);
    assert.deepEqual(b.ob.audit.filter((a) => a.action === 'pin.reset').map((a) => [a.actorId, a.payload]), [['u_admin', { userId: 'u1' }]]);
    await settle(30);
    assert.equal(b.count(LIST), lists);
    b.noPin();
  });

  test('the own entry and an id with . get no buttons, with the reason', async () => {
    const b = await onSettings({ operators: ['u1', 'u_admin'] });
    await b.ob.addElsewhere('svc.x');
    b.click('operators-reload');
    await waitFor(() => b.ids().includes('svc.x'), 'the list');
    assert.equal(b.rowButton('remove', 'u_admin') === null, true, 'the own account shows no Remove');
    assert.equal(b.rowButton('reset', 'u_admin') === null, true, 'the own account shows no Reset PIN');
    assert.equal(b.rowButton('remove', 'svc.x') === null, true, 'an unmanageable id shows no Remove');
    const notes = all(b.app).filter((e) => e.getAttribute('data-role') === 'operator-note').map((e) => e.textContent);
    assert.deepEqual(notes, [OWN_ACCOUNT, CANNOT_MANAGE]);
  });
});

describe('refusals', () => {
  test('an operator: no section and no GET /operators; a request sent anyway is refused (403 main_admin_required)', async () => {
    const b = await onSettings({ session: sessionInfo(), operators: ['u1'] });
    assert.equal(b.role('operators-card') === null, true, 'no operators section');
    assert.equal(b.count(LIST), 0);
    await assert.rejects(b.handle.api.addOperator('u7', PIN, {}), (e) => e.status === 403 && e.code === 'main_admin_required');
    assert.deepEqual(b.ob.active(), ['u1']);
  });

  test('a wrong PIN: not added, no reload, the id kept and the PIN emptied; then the right PIN adds', async () => {
    const b = await onSettings();
    const lists = b.count(LIST);
    add(b, 'u7', WRONG);
    await waitFor(() => /Not added: the PIN is wrong\./.test(b.messages()), 'the refusal');
    await b.idle();
    await settle(30);
    assert.equal(b.count(LIST), lists, 'no reload');
    assert.deepEqual(b.values(), ['u7', '', '']);
    b.field('operator-add-pin').value = PIN;
    b.role('operator-add-form').dispatch('submit');
    await waitFor(() => /u7 added as an operator\./.test(b.messages()), 'the add');
    b.noPin();
  });

  test('added elsewhere meanwhile: 409 already_operator, said, the list loaded once', async () => {
    const b = await onSettings();
    await b.ob.addElsewhere('u7');
    add(b, 'u7');
    await waitFor(() => /Not added: u7 is already an operator\./.test(b.messages()), 'the refusal');
    await waitFor(() => b.ids().includes('u7'), 'the list');
  });

  test('removed elsewhere meanwhile: 409 not_operator is said, the list loaded once, and this admin stays signed in', async () => {
    const b = await onSettings({ operators: ['u1', 'u2'] });
    await b.ob.removeElsewhere('u1');
    confirm(b, 'remove', 'u1');
    await waitFor(() => /Not removed: u1 is not an operator\./.test(b.messages()), 'the refusal');
    await waitFor(() => !b.ids().includes('u1'), 'the list');
    await settle(30);
    assert.equal(b.s().sessionStatus, 'signed_in');
    assert.equal(b.count('POST /logout'), 0, 'not signed out');
  });

  test('a reset target without a PIN (403 pin_not_set, as for an own missing PIN): one read of the own status names it', async () => {
    const b = await onSettings({ operators: ['u1', 'u2'] });
    const sessions = b.count('GET /session');
    confirm(b, 'reset', 'u2');
    await waitFor(() => /PIN not reset: u2 has no PIN to reset \(none was set, or it was already reset\)\./.test(b.messages()), 'the refusal');
    assert.equal(b.count('GET /session') - sessions, 1);
    assert.equal(b.count('POST /operators/u2/pin-reset'), 1);
  });

  test('an admin without a PIN resets (403 pin_not_set from the own PIN check): one read of the own status names this account; the target keeps its PIN', async () => {
    const b = await onSettings({ pinSetFor: ['u1'] });
    const sessions = b.count('GET /session');
    confirm(b, 'reset', 'u1');
    await waitFor(() => /PIN not reset: this account has no PIN\. Set one on the Account tab first\./.test(b.messages()), 'the refusal');
    await b.idle();
    await settle(30);
    assert.equal(b.count('GET /session') - sessions, 1, 'one read of the own PIN status');
    assert.equal(b.count('POST /operators/u1/pin-reset'), 1, 'nothing sent again');
    assert.equal(b.ob.isSet('u1'), true, 'the target keeps its PIN');
    assert.deepEqual(b.ob.audit.map((a) => a.action), [], 'no pin.reset and no PIN check: the stored PIN is missing before any attempt');
    b.noPin();
  });

  test('a main admin demoted meanwhile, still on the allowlist: the reset is refused with 403 main_admin_required before any PIN check; still signed in', async () => {
    const b = await onSettings({ operators: ['u1', 'u_admin'] });
    const key = 'POST /operators/u1/pin-reset';
    const route = b.be.over[key];
    const answers = [];
    b.be.over[key] = async (c) => {
      const res = await route(c);
      answers.push([res.status, (await res.clone().json()).code]);
      return res;
    };
    let verifies = 0;
    const verify = b.ob.pins.verify.bind(b.ob.pins);
    b.ob.pins.verify = (cmd) => { verifies += 1; return verify(cmd); };
    const sessions = b.count('GET /session');
    b.ob.demote('u_admin');
    confirm(b, 'reset', 'u1');
    await waitFor(() => /PIN not reset: only a main admin may manage operators\./.test(b.messages()), 'the refusal');
    await b.idle();
    await settle(30);
    assert.deepEqual(answers, [[403, 'main_admin_required']]);
    assert.equal(verifies, 0, 'no PIN attempt: the role is refused before the PIN check');
    assert.deepEqual(b.ob.audit.map((a) => a.action), [], 'no pin.verified, pin.failed or pin.reset record');
    assert.equal(b.ob.isSet('u1'), true, 'the target keeps its PIN');
    assert.equal(b.s().sessionStatus, 'signed_in');
    assert.equal(b.count('POST /logout'), 0, 'not signed out');
    assert.equal(b.count('GET /session'), sessions, 'the session is not read again (the accepted S3e-4 behavior)');
    assert.equal(b.count(key), 1, 'nothing sent again');
    b.noPin();
  });
});

describe('outcomes that are not known: read once, never claimed, never sent again', () => {
  test('the fresh online check down: the add is not known and the list cannot be read either: may or may not', async () => {
    const b = await onSettings();
    b.ob.control.freshDown = true;
    const lists = b.count(LIST);
    add(b, 'u7');
    await waitFor(() => /u7 may or may not have been added: the answer did not arrive and the list could not be read\./.test(b.messages()), 'the check');
    await b.idle();
    await settle(30);
    assert.equal(b.count('POST /operators'), 1);
    assert.equal(b.count(LIST) - lists, 1);
    assert.deepEqual(b.ob.active(), ['u1'], 'in fact nothing was added');
    assert.match(b.text('operators-notice'), /could not be confirmed/);
  });

  test('a lost answer: the add was made; the list read once: neutral words', async () => {
    const b = await onSettings();
    b.be.loseAnswer('POST /operators');
    add(b, 'u7');
    await waitFor(() => /u7 is now an operator\./.test(b.messages()), 'the check');
    assert.doesNotMatch(b.messages(), /u7 added as an operator/);
    await settle(30);
    assert.equal(b.count('POST /operators'), 1);
    assert.deepEqual(b.values(), ['', '', '']);
  });

  test('a lost answer: the remove was made; neutral words', async () => {
    const b = await onSettings({ operators: ['u1', 'u2'] });
    b.be.loseAnswer('POST /operators/u1/remove');
    confirm(b, 'remove', 'u1');
    await waitFor(() => /u1 is no longer an operator\./.test(b.messages()), 'the check');
    await settle(30);
    assert.equal(b.count('POST /operators/u1/remove'), 1);
  });

  test('a reset committed, then pin_check_unavailable (attempts.clear failed): unconfirmed, never "was reset" or "not reset"; nothing read or sent again', async () => {
    const b = await onSettings();
    b.ob.control.clearDown = true;
    const lists = b.count(LIST);
    const sessions = b.count('GET /session');
    confirm(b, 'reset', 'u1');
    await waitFor(() => /The PIN reset of u1 could not be confirmed: it may or may not have been made\./.test(b.messages()), 'the outcome');
    assert.equal(b.ob.isSet('u1'), false, 'in fact the reset was made');
    assert.deepEqual(b.ob.audit.filter((a) => a.action === 'pin.reset').map((a) => [a.actorId, a.payload]), [['u_admin', { userId: 'u1' }]], 'the pin.reset record was committed with the reset');
    assert.doesNotMatch(b.messages(), /The PIN of u1 was reset|PIN not reset/);
    await b.idle();
    await settle(30);
    assert.equal(b.count('POST /operators/u1/pin-reset'), 1);
    assert.equal(b.count(LIST), lists);
    assert.equal(b.count('GET /session'), sessions);
    assert.equal(b.text('operators-notice'), RESET_NOTICE_U1);
    b.noPin();
  });

  test('the admin\'s PIN check unavailable before any work (503 pin_check_unavailable): unconfirmed in the same words; in fact the target keeps its PIN', async () => {
    const b = await onSettings();
    b.ob.control.limiterDown = true;
    const lists = b.count(LIST);
    const sessions = b.count('GET /session');
    confirm(b, 'reset', 'u1');
    await waitFor(() => /The PIN reset of u1 could not be confirmed: it may or may not have been made\./.test(b.messages()), 'the outcome');
    await b.idle();
    await settle(30);
    assert.equal(b.ob.isSet('u1'), true, 'in fact nothing was reset');
    assert.deepEqual(b.ob.audit.filter((a) => a.action === 'pin.reset'), [], 'no pin.reset record');
    assert.doesNotMatch(b.messages(), /The PIN of u1 was reset|PIN not reset/);
    assert.equal(b.count('POST /operators/u1/pin-reset'), 1);
    assert.equal(b.count(LIST), lists);
    assert.equal(b.count('GET /session'), sessions);
    assert.equal(b.text('operators-notice'), RESET_NOTICE_U1);
    b.noPin();
  });

  test('a lost reset answer: unconfirmed in the same words', async () => {
    const b = await onSettings();
    b.be.loseAnswer('POST /operators/u1/pin-reset');
    confirm(b, 'reset', 'u1');
    await waitFor(() => /The PIN reset of u1 could not be confirmed/.test(b.messages()), 'the outcome');
    await b.idle();
    await settle(30);
    assert.equal(b.count('POST /operators/u1/pin-reset'), 1);
    assert.equal(b.text('operators-notice'), RESET_NOTICE_U1);
  });
});

describe('the Settings tab stays in place', () => {
  test('updates do not re-attach the tab: a typed id keeps its text and its focus across a reload', async () => {
    const b = await onSettings();
    const main = b.role('main');
    const tab = b.role('settings-tab');
    let detached = 0;
    const original = main.removeChild.bind(main);
    main.removeChild = (n) => { if (n === tab) detached += 1; return original(n); };
    const id = b.field('operator-add-id');
    id.value = 'u7';
    id.focus();
    b.click('operators-reload');
    await waitFor(() => b.s().busy.operators === undefined, 'reloaded');
    b.click('settings-reload');
    await waitFor(() => b.s().busy.settings === undefined, 'reloaded');
    assert.equal(detached, 0, 'the tab stays in place while the page updates');
    assert.equal(b.doc.activeElement === id && id.value === 'u7', true);
  });
});

describe('the PINs and the typed id are emptied', () => {
  const typeAll = (b) => {
    b.field('operator-add-id').value = 'u7';
    b.field('operator-add-pin').value = PIN;
    b.rowButton('remove', 'u1').dispatch('click');
    b.field('operator-confirm-pin').value = PIN;
  };

  test('when the tab is left; the form is closed on return', async () => {
    const b = await onSettings();
    typeAll(b);
    b.click('tab-overview');
    assert.deepEqual(b.values(), ['', '', '']);
    b.click('tab-settings');
    await waitFor(() => b.role('operators-card') !== null, 'the section');
    assert.equal(b.role('operator-confirm-form') === null, true, 'the confirm form is closed');
  });

  test('on pagehide', async () => {
    const b = await onSettings();
    typeAll(b);
    b.win.fire('pagehide', { persisted: true });
    assert.deepEqual(b.values(), ['', '', '']);
  });

  test('on logout, and an operator signing in next gets no section and nothing typed', async () => {
    const b = await onSettings();
    typeAll(b);
    b.click('logout');
    await waitFor(() => b.s().sessionStatus === 'signed_out', 'the sign-out');
    assert.deepEqual(b.values(), ['', '', '']);
    b.be.state.session = sessionInfo();
    await signIn(b);
    b.click('tab-settings');
    await waitFor(() => b.s().settings !== null, 'the settings');
    assert.equal(b.role('operators-card') === null, true, 'no operators section');
    assert.deepEqual(b.values(), ['', '', '']);
  });

  test('on expiry', async () => {
    const b = await onSettings();
    typeAll(b);
    b.be.over[LIST] = () => json(401, { error: 'Session expired' });
    b.click('operators-reload');
    await waitFor(() => b.s().sessionStatus === 'signed_out', 'the expiry');
    assert.deepEqual(b.values(), ['', '', '']);
    assert.match(b.messages(), /Signed out: Session expired/);
  });

  test('a change held until after a sign-out and another sign-in: nothing changed, nothing said to the next account', async () => {
    const b = await onSettings();
    const gate = b.be.hold('POST /operators');
    add(b, 'u7');
    await waitFor(() => b.s().busy[OPERATOR_BUSY] === true, 'the add to be sent');
    b.click('logout');
    await waitFor(() => b.s().sessionStatus === 'signed_out', 'the sign-out');
    b.be.state.session = ADMIN({ userId: 'u_admin' });
    await signIn(b);
    b.click('tab-settings');
    await waitFor(() => b.role('operators-card') !== null && b.s().operators !== null, 'the next account');
    const said = b.messages();
    gate.release();
    await settle(30);
    await pause(20);
    assert.equal(b.messages(), said, 'nothing said to the next account');
    assert.deepEqual(b.ob.active(), ['u1'], 'nothing added');
    assert.deepEqual(b.ob.operatorAudit, []);
    assert.equal(b.s().busy[OPERATOR_BUSY], undefined);
    b.noPin();
  });
});
