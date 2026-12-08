// Stage S3e-1: the Account tab end to end: startDashboard on the fake DOM, the fake backend with the PIN routes of
// test/fakeAccessBackend.js (the real PinService, attempt limiter, hashing, body check and errors). A first PIN, then a change;
// five wrong PINs lock PIN use (the backend's minutes, no attempt count); the limiter down; a reset or another tab elsewhere;
// a lost answer is never sent again (a first PIN is settled by Check PIN status, on a click only); every PIN field is emptied
// on submit, on tab exit, on pagehide, on logout, on expiry and for another account; a late answer of an old session says
// nothing in the next one; no PIN anywhere but the request bodies.
import { afterEach, describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { startDashboard } from '../dashboard.js';
import { validateConfig } from '../config.js';
import { PIN_BUSY, PIN_STATUS_BUSY } from '../pinActions.js';
import { byRole, fakeDocument, fakeWindow, settle, texts } from './fakeDom.js';
import { fakeBackend, json, sessionInfo } from './fakeBackend.js';
import { withAccess } from './fakeAccessBackend.js';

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
const OLD = '271828'; // fakeAccessBackend's seeded PIN
const PIN_A = '482915';
const PIN_B = '730264';
const FIELDS = ['set-pin-new', 'set-pin-repeat', 'change-pin-current', 'change-pin-new', 'change-pin-repeat'];
const ALL_PINS = [OLD, PIN_A, PIN_B, '000000'];

async function boot(o = {}) {
  const { doc, app } = fakeDocument();
  const made = []; // every element built, shown or not: the fields of a form that is not shown are checked too
  const create = doc.createElement.bind(doc);
  doc.createElement = (tag) => { const e = create(tag); made.push(e); return e; };
  const be = fakeBackend({ session: sessionInfo({ pinSet: false }) });
  const ab = await withAccess(be, { pinSetFor: o.pinSetFor ?? [] });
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
  const messages = () => text('messages') ?? '';
  const values = () => FIELDS.map((r) => field(r).value);
  const idle = () => waitFor(() => handle.store.get().busy[PIN_BUSY] !== true && handle.store.get().busy[PIN_STATUS_BUSY] !== true, 'the PIN request to end');
  const count = (key) => be.calls.filter((c) => c.key === key).length;
  /** No PIN anywhere but the PIN request bodies: not in the store, the page, a URL or another request. */
  const noPin = () => {
    const seen = JSON.stringify(handle.store.get()) + JSON.stringify(handle.notices.list()) + texts(app).join(' ') + be.calls.map((c) => c.url).join()
      + JSON.stringify(be.calls.filter((c) => !['POST /pin', 'POST /pin/change'].includes(c.key)).map((c) => c.body)) + JSON.stringify(ab.audit);
    for (const p of ALL_PINS) assert.equal(seen.includes(p), false, `${p} is kept or shown`);
  };
  return { doc, app, be, ab, win, handle, role, field, text, click, messages, values, idle, count, noPin, s: () => handle.store.get() };
}
async function signIn(b) {
  byRole(b.app, 'login-email').value = 'operator@physical-local.invalid';
  byRole(b.app, 'login-password').value = 'pw-123';
  byRole(b.app, 'login-form').dispatch('submit');
  await settle();
  await waitFor(() => b.s().overview !== null, 'the overview');
}
const STATUS_SET = 'A PIN is set for this account.';
const STATUS_NOT_SET = 'No PIN is set for this account.';
async function onTab(o = {}) {
  const b = await boot(o);
  await signIn(b);
  b.click('tab-account');
  await waitFor(() => [STATUS_SET, STATUS_NOT_SET].includes(b.text('pin-status')), 'the PIN status');
  return b;
}
const fill = (b, values) => { for (const [r, v] of Object.entries(values)) b.field(r).value = v; };
const submitChange = (b, current, next, repeat = next) => {
  fill(b, { 'change-pin-current': current, 'change-pin-new': next, 'change-pin-repeat': repeat });
  b.role('change-pin-form').dispatch('submit');
};
const submitSet = (b, next, repeat = next) => {
  fill(b, { 'set-pin-new': next, 'set-pin-repeat': repeat });
  b.role('set-pin-form').dispatch('submit');
};

describe('Account tab: setting and changing the PIN', () => {
  test('the tab is there for an operator; opening it reads GET /pin; the sign-in value is not taken as the status', async () => {
    const b = await boot({ pinSetFor: ['u1'] });
    b.be.state.session = sessionInfo({ pinSet: false }); // GET /session answers from the table anyway
    await signIn(b);
    assert.equal(b.s().sessionInfo.pinSet, true);
    const before = b.count('GET /pin');
    b.click('tab-account');
    await waitFor(() => b.text('pin-status') === STATUS_SET, 'the status');
    assert.equal(b.count('GET /pin'), before + 1);
    assert.equal(b.text('account-role'), 'Signed in as: Operator.');
    assert.ok(b.role('change-pin-form'));
    assert.equal(b.role('set-pin-form'), null);
  });

  test('a first PIN, then a change: the fields empty at once, the exact bodies, the backend records each', async () => {
    const b = await onTab();
    assert.equal(b.text('pin-status'), STATUS_NOT_SET);
    const sessionInfoBefore = b.s().sessionInfo;
    submitSet(b, PIN_A);
    assert.deepEqual(b.values(), ['', '', '', '', ''], 'emptied before the answer');
    await waitFor(() => b.text('pin-status') === STATUS_SET, 'the change form');
    assert.match(b.messages(), /Your PIN is set\./);
    assert.deepEqual(b.be.calls.filter((c) => c.key === 'POST /pin').map((c) => c.body), [{ newPin: PIN_A }]);
    assert.equal(b.ab.isSet('u1'), true);
    assert.deepEqual(b.ab.audit.map((a) => a.action), ['pin.set']);
    await b.idle();
    submitChange(b, PIN_A, PIN_B);
    assert.deepEqual(b.values(), ['', '', '', '', '']);
    await waitFor(() => /Your PIN is changed\./.test(b.messages()), 'the change');
    assert.deepEqual(b.be.calls.filter((c) => c.key === 'POST /pin/change').map((c) => c.body), [{ currentPin: PIN_A, newPin: PIN_B }]);
    assert.equal(b.ab.version('u1'), 2);
    assert.deepEqual(b.ab.audit.map((a) => a.action), ['pin.set', 'pin.verified', 'pin.changed']);
    assert.equal(b.s().sessionInfo, sessionInfoBefore, 'sessionInfo is never replaced');
    b.noPin();
  });

  test('local mistakes send nothing: a wrong length, too simple, a mismatch, the same PIN', async () => {
    const b = await onTab({ pinSetFor: ['u1'] });
    const sent = b.be.calls.length;
    submitChange(b, '27182', PIN_A);
    submitChange(b, OLD, '000000');
    submitChange(b, OLD, PIN_A, PIN_B);
    submitChange(b, OLD, OLD);
    await settle();
    assert.equal(b.be.calls.length, sent, 'no request, no attempt spent');
    assert.equal(b.text('pin-form-error'), 'The new PIN must differ from the current PIN.');
    assert.deepEqual(b.values(), ['', '', '', '', '']);
    b.noPin();
  });
});

describe('Account tab: refusals', () => {
  test('five wrong PINs lock PIN use for the backend\'s minutes; the right PIN is refused until the lock ends; no count shown', async () => {
    const b = await onTab({ pinSetFor: ['u1'] });
    for (let i = 1; i <= 4; i += 1) {
      submitChange(b, PIN_A, PIN_B);
      await waitFor(() => b.count('POST /pin/change') === i, `wrong PIN ${i}`);
      await b.idle();
    }
    // redesign UI-2: the newest three are shown; all four are in the notification history
    assert.equal((b.messages().match(/The current PIN is wrong\. Nothing was changed\./g) ?? []).length, 3);
    assert.equal(b.handle.notices.list().filter((r) => r.message.includes('The current PIN is wrong. Nothing was changed.')).length, 4);
    submitChange(b, PIN_A, PIN_B);
    await waitFor(() => /Too many wrong PINs\./.test(b.messages()), 'the lock');
    assert.match(b.messages(), /Too many wrong PINs\. PIN use is locked for about 15 minutes \(until \d\d:\d\d\)\. Nothing was changed\./);
    await b.idle();
    submitChange(b, OLD, PIN_B); // the right PIN, while locked
    await waitFor(() => (b.messages().match(/Too many wrong PINs/g) ?? []).length === 2, 'locked again');
    assert.equal(b.ab.version('u1'), 1, 'nothing changed');
    assert.equal(b.text('pin-status'), STATUS_SET);
    assert.doesNotMatch(b.messages(), /attempts? left:|\b[1-4] (more )?attempts?\b|remaining/i);
    b.ab.advance(15 * 60000 + 1);
    await b.idle();
    submitChange(b, OLD, PIN_B);
    await waitFor(() => /Your PIN is changed\./.test(b.messages()), 'after the lock');
    assert.equal(b.ab.version('u1'), 2);
    assert.equal(b.count('POST /pin/change'), 7, 'one request per submit, never one more');
    b.noPin();
  });

  test('the limiter down: refused, nothing changed, no attempt spent; then it works', async () => {
    const b = await onTab({ pinSetFor: ['u1'] });
    b.ab.control.limiterDown = true;
    submitChange(b, OLD, PIN_B);
    await waitFor(() => /PIN checks are unavailable right now\. Nothing was changed\. Try again shortly\./.test(b.messages()), 'the refusal');
    assert.deepEqual(b.ab.audit, [], 'nothing compared or audited');
    assert.equal(b.text('pin-status'), STATUS_SET);
    assert.equal(b.count('POST /pin/change'), 1);
    b.ab.control.limiterDown = false;
    await b.idle();
    submitChange(b, OLD, PIN_B);
    await waitFor(() => /Your PIN is changed\./.test(b.messages()), 'the change');
  });

  test('reset by a main admin meanwhile: pin_not_set, and the set form is shown', async () => {
    const b = await onTab({ pinSetFor: ['u1'] });
    await b.ab.resetPin('u1');
    submitChange(b, OLD, PIN_B);
    await waitFor(() => b.text('pin-status') === STATUS_NOT_SET, 'the set form');
    assert.match(b.messages(), /No PIN is set for this account \(a main admin may have reset it\)\. Set a new one\./);
    assert.ok(b.role('set-pin-form'));
  });

  test('set from another tab meanwhile: pin_already_set, and the change form is shown', async () => {
    const b = await onTab();
    await b.ab.setElsewhere('u1', PIN_B);
    submitSet(b, PIN_A);
    await waitFor(() => b.text('pin-status') === STATUS_SET, 'the change form');
    assert.match(b.messages(), /A PIN is already set for this account\. Use Change your PIN\./);
    assert.equal(b.count('POST /pin'), 1);
  });

  test('not on the allowlist any more: signed out with the allowlist message', async () => {
    const b = await onTab();
    b.ab.control.notOperator = true;
    submitSet(b, PIN_A);
    await waitFor(() => b.s().sessionStatus === 'signed_out', 'the sign-out');
    await waitFor(() => /not on the operator allowlist/.test(b.messages()), 'the message');
    assert.equal(b.ab.isSet('u1'), false);
    assert.deepEqual(b.values(), ['', '', '', '', '']);
  });
});

describe('Account tab: answers that never arrived', () => {
  test('a first PIN: may or may not; only Check PIN status, on a click; then the change form', async () => {
    const b = await onTab();
    b.be.loseAnswer('POST /pin');
    submitSet(b, PIN_A);
    await waitFor(() => /Your PIN may or may not have been saved/.test(b.messages()), 'the message');
    assert.ok(b.role('pin-check-status'));
    assert.equal(b.role('set-pin-form'), null);
    assert.equal(b.role('change-pin-form'), null);
    const reads = b.count('GET /pin');
    await pause(50);
    assert.equal(b.count('POST /pin'), 1, 'never sent again');
    assert.equal(b.count('GET /pin'), reads, 'no status read by itself');
    await b.idle();
    b.click('pin-check-status');
    await waitFor(() => b.text('pin-status') === STATUS_SET, 'the status');
    assert.equal(b.count('GET /pin'), reads + 1);
    assert.equal(b.count('POST /pin'), 1);
    b.noPin();
  });

  test('a change: may or may not; never sent again (checking would spend an attempt)', async () => {
    const b = await onTab({ pinSetFor: ['u1'] });
    b.be.loseAnswer('POST /pin/change');
    submitChange(b, OLD, PIN_B);
    await waitFor(() => /Your PIN may or may not have been changed/.test(b.messages()), 'the message');
    await pause(50);
    assert.equal(b.count('POST /pin/change'), 1);
    assert.equal(b.ab.version('u1'), 2, 'the backend made the change');
    assert.ok(b.role('change-pin-form'), 'a PIN is set either way');
  });
});

describe('Account tab: every PIN field is emptied', () => {
  const typeAll = (b) => { for (const r of FIELDS) b.field(r).value = PIN_A; };

  test('when the tab is left', async () => {
    const b = await onTab({ pinSetFor: ['u1'] });
    typeAll(b);
    b.click('tab-overview');
    assert.deepEqual(b.values(), ['', '', '', '', '']);
  });

  test('on pagehide', async () => {
    const b = await onTab({ pinSetFor: ['u1'] });
    typeAll(b);
    b.win.fire('pagehide', { persisted: true });
    assert.deepEqual(b.values(), ['', '', '', '', '']);
  });

  test('on logout, and the next account starts with its own status', async () => {
    const b = await onTab({ pinSetFor: ['u1'] });
    typeAll(b);
    b.click('logout');
    await waitFor(() => b.s().sessionStatus === 'signed_out', 'the sign-out');
    assert.deepEqual(b.values(), ['', '', '', '', '']);
    b.be.state.session = sessionInfo({ userId: 'u2', pinSet: false });
    await signIn(b);
    assert.equal(b.role('pin-status'), null, 'every session starts on the overview');
    b.click('tab-account');
    await waitFor(() => b.text('pin-status') === STATUS_NOT_SET, 'account B: no PIN');
    assert.deepEqual(b.values(), ['', '', '', '', '']);
  });

  test('on expiry', async () => {
    const b = await onTab({ pinSetFor: ['u1'] });
    typeAll(b);
    b.be.over['GET /pin'] = () => json(401, { error: 'Session expired' });
    b.click('tab-overview');
    typeAll(b); // typed into the hidden fields: the expiry still empties them
    b.click('tab-account');
    await waitFor(() => b.s().sessionStatus === 'signed_out', 'the expiry');
    assert.deepEqual(b.values(), ['', '', '', '', '']);
    assert.match(b.messages(), /Signed out: Session expired/);
  });
});

describe('Account tab: a late answer of an old session', () => {
  test('a set held until after a sign-out and another sign-in: never sent, nothing said to account B', async () => {
    const b = await onTab();
    const gate = b.be.hold('POST /pin');
    submitSet(b, PIN_A);
    await settle();
    b.click('logout');
    await waitFor(() => b.s().sessionStatus === 'signed_out', 'the sign-out');
    b.be.state.session = sessionInfo({ userId: 'u2', pinSet: false });
    await signIn(b);
    gate.release();
    await settle(40);
    assert.doesNotMatch(b.messages(), /Your PIN is set|may or may not/);
    assert.equal(b.ab.isSet('u1'), false, 'the old request was dropped before the backend saw it');
    assert.equal(b.ab.isSet('u2'), false);
    assert.deepEqual(b.s().busy, {});
    b.noPin();
  });
});
