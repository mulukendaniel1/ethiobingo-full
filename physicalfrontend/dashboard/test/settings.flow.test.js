// Stage S3e-2: the Settings tab end to end: startDashboard on the fake DOM, the fake backend with the settings routes of
// test/fakeSettingsBackend.js (the real route handlers, access checks, PinService, attempt limiter, SettingsService, body check and
// errors). A main admin approves a first commission, then changes it; an operator reads only, and the backend refuses its PATCH;
// wrong PINs lock PIN use; no PIN set; the limiter down; the fresh online check down; another main admin meanwhile (409); a lost
// answer reloaded and compared; nothing is ever sent again; the PIN and the percentage are emptied on submit (the PIN), tab exit,
// pagehide, logout, expiry and for another account; a late answer of an old session says nothing; no PIN anywhere but the PATCH
// bodies; the automatic draw interval is never sent.
import { afterEach, describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { startDashboard } from '../dashboard.js';
import { validateConfig } from '../config.js';
import { SETTINGS_BUSY, SETTING_SAVE_BUSY } from '../settingsActions.js';
import { byRole, fakeDocument, fakeWindow, settle, texts } from './fakeDom.js';
import { MAIN_ADMIN_ACTIONS, fakeBackend, json, sessionInfo } from './fakeBackend.js';
import { withSettings } from './fakeSettingsBackend.js';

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
const KEY = 'operator_commission_bp';
const PATCH = `PATCH /settings/${KEY}`;
const ADMIN = (o = {}) => sessionInfo({ role: 'main_admin', isMainAdmin: true, actions: [...MAIN_ADMIN_ACTIONS], ...o });

async function boot(o = {}) {
  const { doc, app } = fakeDocument();
  const made = []; // every element built, shown or not: the fields of a form that is not shown are checked too
  const create = doc.createElement.bind(doc);
  doc.createElement = (tag) => { const e = create(tag); made.push(e); return e; };
  const be = fakeBackend({ session: o.session ?? ADMIN() });
  const sb = await withSettings(be, { pinSetFor: o.pinSetFor ?? ['u1'], ...(o.commissionBp !== undefined ? { commissionBp: o.commissionBp } : {}) });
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
  const values = () => [field('commission-percent').value, field('commission-pin').value];
  const idle = () => waitFor(() => handle.store.get().busy[SETTING_SAVE_BUSY] !== true && handle.store.get().busy[SETTINGS_BUSY] !== true, 'the settings request to end');
  const count = (key) => be.calls.filter((c) => c.key === key).length;
  /** No PIN anywhere but the PATCH bodies: not in the store, the page, a URL, another request or an audit record. */
  const noPin = () => {
    const seen = JSON.stringify(handle.store.get()) + texts(app).join(' ') + be.calls.map((c) => c.url).join()
      + JSON.stringify(be.calls.filter((c) => !c.key.startsWith('PATCH /settings/')).map((c) => c.body)) + JSON.stringify(sb.audit) + JSON.stringify(sb.settingsAudit);
    for (const p of [PIN, WRONG]) assert.equal(seen.includes(p), false, `${p} is kept or shown`);
    assert.equal(JSON.stringify(handle.store.get()).includes('u_main_admin'), false, 'who changed a setting is not kept');
  };
  return { doc, app, be, sb, win, handle, role, field, text, click, messages, values, idle, count, noPin, s: () => handle.store.get() };
}
async function signIn(b) {
  byRole(b.app, 'login-email').value = 'admin@physical-local.invalid';
  byRole(b.app, 'login-password').value = 'pw-123';
  byRole(b.app, 'login-form').dispatch('submit');
  await settle();
  await waitFor(() => b.s().overview !== null, 'the overview');
}
async function onTab(o = {}) {
  const b = await boot(o);
  await signIn(b);
  b.click('tab-settings');
  await waitFor(() => b.role('commission-value') !== null, 'the settings');
  await b.idle();
  return b;
}
const save = (b, percent, pin = PIN) => {
  b.field('commission-percent').value = percent;
  b.field('commission-pin').value = pin;
  b.role('commission-form').dispatch('submit');
};

describe('Settings tab: reading and changing the commission', () => {
  test('a main admin approves a first commission (version 0 -> 1), then changes it (1 -> 2): the exact bodies, the backend records each', async () => {
    const b = await onTab();
    assert.equal(b.count('GET /settings'), 1, 'opening the tab reads GET /settings');
    assert.equal(b.text('commission-value'), 'Not approved yet: rounds cannot be created until the main admin approves a commission.');
    assert.equal(b.text('interval-value'), '2 seconds (default, not approved).');
    save(b, '10');
    assert.deepEqual(b.values(), ['10', ''], 'the PIN is emptied at once');
    await waitFor(() => /The operator commission is saved: 10% \(1000 basis points\)\. Version 1\./.test(b.messages()), 'the first value');
    assert.equal(b.text('commission-value'), 'Commission: 10% (1000 basis points).');
    assert.deepEqual(b.values(), ['', '']);
    await b.idle();
    save(b, '12.5');
    await waitFor(() => /The operator commission is saved: 12\.5% \(1250 basis points\)\. Version 2\./.test(b.messages()), 'the change');
    assert.deepEqual(b.be.calls.filter((c) => c.key === PATCH).map((c) => c.body), [{ value: 1000, expectedVersion: 0, pin: PIN }, { value: 1250, expectedVersion: 1, pin: PIN }]);
    assert.equal(b.sb.row(KEY).value, 1250);
    assert.equal(b.sb.row(KEY).version, 2);
    assert.deepEqual(b.sb.settingsAudit.map((a) => [a.action, a.payload.from, a.payload.to, a.payload.version]), [['settings.changed', null, 1000, 1], ['settings.changed', 1000, 1250, 2]]);
    assert.match(b.text('commission-status'), /^approved, version 2, last changed 20 Nov 2026, 12:00\.$/);
    assert.equal(b.count('PATCH /settings/auto_draw_interval_ms'), 0, 'the interval is never sent');
    b.noPin();
  });

  test('an operator reads every setting, gets no form; a PATCH sent anyway is refused by the backend and changes nothing', async () => {
    const b = await onTab({ session: sessionInfo(), commissionBp: 1000 });
    assert.equal(b.text('commission-value'), 'Commission: 10% (1000 basis points).');
    assert.equal(b.text('commission-read-only'), 'Only the main admin can change settings.');
    assert.equal(b.role('commission-form'), null);
    await assert.rejects(b.handle.api.changeSetting(KEY, 1250, 1, PIN, {}), (e) => e.status === 403 && e.code === 'main_admin_required');
    assert.equal(b.sb.row(KEY).value, 1000);
    assert.deepEqual(b.sb.settingsAudit, []);
  });

  test('local mistakes send nothing and spend no PIN attempt', async () => {
    const b = await onTab({ commissionBp: 1000 });
    const sent = b.be.calls.length;
    for (const [p, pin] of [['12,5', PIN], ['12.345', PIN], ['50.01', PIN], ['10', PIN], ['12.5', ''], ['12.5', '12345']]) save(b, p, pin);
    await settle();
    assert.equal(b.be.calls.length, sent);
    assert.equal(b.text('commission-form-error'), 'The PIN must be exactly 6 digits.');
    assert.equal(b.field('commission-pin').value, '');
  });
});

describe('Settings tab: PIN refusals and services down', () => {
  test('five wrong PINs lock PIN use; the right PIN is refused until the lock ends; nothing is saved meanwhile', async () => {
    const b = await onTab({ commissionBp: 1000 });
    for (let i = 0; i < 5; i += 1) {
      save(b, '12.5', WRONG);
      await waitFor(() => b.count(PATCH) === i + 1 && b.s().busy[SETTING_SAVE_BUSY] !== true, `wrong PIN ${i + 1}`);
    }
    assert.match(b.messages(), /Not saved: the PIN is wrong\./);
    save(b, '12.5', PIN);
    await waitFor(() => /Not saved: too many wrong PINs\./.test(b.messages()), 'the lock');
    assert.equal(b.sb.row(KEY).value, 1000);
    await b.idle();
    b.sb.advance(15 * 60000 + 1);
    save(b, '12.5', PIN);
    await waitFor(() => /The operator commission is saved: 12\.5%/.test(b.messages()), 'after the lock');
    assert.equal(b.count(PATCH), 7, 'one request per submit, never again by itself');
    b.noPin();
  });

  test('no PIN set for this account: refused, set one on the Account tab', async () => {
    const b = await onTab({ commissionBp: 1000, pinSetFor: [] });
    save(b, '12.5');
    await waitFor(() => /Not saved: this account has no PIN\. Set one on the Account tab first\./.test(b.messages()), 'the refusal');
    assert.equal(b.sb.row(KEY).version, 1);
  });

  test('the attempt limiter down: refused (503 pin_check_unavailable), no reload, nothing saved; then it works', async () => {
    const b = await onTab({ commissionBp: 1000 });
    b.sb.control.limiterDown = true;
    const reads = b.count('GET /settings');
    save(b, '12.5');
    await waitFor(() => /Not saved: PIN checks are unavailable right now\. Try again shortly\./.test(b.messages()), 'the refusal');
    assert.equal(b.count('GET /settings'), reads, 'definite: no reload');
    assert.equal(b.field('commission-percent').value, '12.5', 'kept to try again');
    b.sb.control.limiterDown = false;
    await b.idle();
    save(b, '12.5');
    await waitFor(() => /saved: 12\.5%/.test(b.messages()), 'the save');
  });

  test('the fresh online check down (503 without a code): reloaded once, unchanged, not saved; never sent again', async () => {
    const b = await onTab({ commissionBp: 1000 });
    b.sb.control.freshDown = true;
    const reads = b.count('GET /settings');
    save(b, '12.5');
    await waitFor(() => /Not saved: the operator commission is unchanged \(version 1\)\. Nothing is sent again by itself\./.test(b.messages()), 'the comparison');
    assert.equal(b.count('GET /settings'), reads + 1);
    await pause(50);
    assert.equal(b.count(PATCH), 1);
    assert.equal(b.sb.row(KEY).value, 1000);
  });

  test('not on the allowlist any more: signed out with the allowlist message; the fields are emptied', async () => {
    const b = await onTab({ commissionBp: 1000 });
    b.sb.control.notOperator = true;
    save(b, '12.5');
    await waitFor(() => b.s().sessionStatus === 'signed_out', 'the sign-out');
    await waitFor(() => /not on the operator allowlist/.test(b.messages()), 'the message');
    assert.deepEqual(b.values(), ['', '']);
    assert.equal(b.sb.row(KEY).value, 1000);
  });
});

describe('Settings tab: another main admin meanwhile, and answers that never arrived', () => {
  test('409: this request was not saved; the latest value is loaded and named; the percentage is kept, the PIN is not; a second save uses the new version', async () => {
    const b = await onTab({ commissionBp: 1000 });
    await b.sb.setElsewhere(KEY, 1100);
    save(b, '12.5');
    await waitFor(() => /Not saved: the operator commission was changed meanwhile\. Now 11% \(1100 basis points\) \(version 2\)\./.test(b.messages()), 'the conflict');
    assert.equal(b.text('commission-value'), 'Commission: 11% (1100 basis points).');
    assert.deepEqual(b.values(), ['12.5', '']);
    assert.match(b.text('commission-notice'), /This request was not saved\./);
    assert.equal(b.count(PATCH), 1, 'not sent again');
    await b.idle();
    b.field('commission-pin').value = PIN;
    b.role('commission-form').dispatch('submit');
    await waitFor(() => /saved: 12\.5% \(1250 basis points\)\. Version 3\./.test(b.messages()), 'the second save');
    assert.deepEqual(b.be.calls.filter((c) => c.key === PATCH).map((c) => c.body.expectedVersion), [1, 2]);
    b.noPin();
  });

  test('a lost answer: reloaded once; the setting matches the value submitted: neutral words; never sent again', async () => {
    const b = await onTab({ commissionBp: 1000 });
    b.be.loseAnswer(PATCH);
    save(b, '12.5');
    await waitFor(() => /The setting now matches the value you submitted\. Latest version: 2\./.test(b.messages()), 'the comparison');
    assert.doesNotMatch(b.messages(), /is saved/);
    await pause(50);
    assert.equal(b.count(PATCH), 1);
    assert.equal(b.sb.row(KEY).value, 1250, 'the backend made the change');
    assert.deepEqual(b.values(), ['', '']);
  });

  test('a lost answer and the reload fails: may or may not; Reload settings, on a click only', async () => {
    const b = await onTab({ commissionBp: 1000 });
    b.be.loseAnswer(PATCH);
    b.be.loseAnswer('GET /settings');
    save(b, '12.5');
    await waitFor(() => /may or may not have been saved/.test(b.messages()), 'the message');
    assert.match(b.text('commission-notice'), /use Reload settings to check/);
    const reads = b.count('GET /settings');
    await pause(50);
    assert.equal(b.count('GET /settings'), reads, 'no reload by itself');
    assert.equal(b.count(PATCH), 1);
    await b.idle();
    b.click('settings-reload');
    await waitFor(() => b.text('commission-value') === 'Commission: 12.5% (1250 basis points).', 'the reload');
    assert.equal(b.text('commission-notice'), '');
  });
});

describe('Settings tab: the PIN and the percentage are emptied', () => {
  const type = (b) => {
    b.field('commission-percent').value = '12.5';
    b.field('commission-pin').value = PIN;
  };

  test('when the tab is left', async () => {
    const b = await onTab({ commissionBp: 1000 });
    type(b);
    b.click('tab-overview');
    assert.deepEqual(b.values(), ['', '']);
  });

  test('on pagehide', async () => {
    const b = await onTab({ commissionBp: 1000 });
    type(b);
    b.win.fire('pagehide', { persisted: true });
    assert.deepEqual(b.values(), ['', '']);
  });

  test('on logout, and the next account (an operator) starts with nothing typed and no form', async () => {
    const b = await onTab({ commissionBp: 1000 });
    type(b);
    b.click('logout');
    await waitFor(() => b.s().sessionStatus === 'signed_out', 'the sign-out');
    assert.deepEqual(b.values(), ['', '']);
    b.be.state.session = sessionInfo({ userId: 'u2' });
    await signIn(b);
    b.click('tab-settings');
    await waitFor(() => b.role('commission-read-only') !== null, 'account B: read only');
    assert.deepEqual(b.values(), ['', '']);
  });

  test('on expiry', async () => {
    const b = await onTab({ commissionBp: 1000 });
    type(b);
    b.be.over['GET /settings'] = () => json(401, { error: 'Session expired' });
    b.click('tab-overview');
    type(b); // typed into the hidden fields: the expiry still empties them
    b.click('tab-settings');
    await waitFor(() => b.s().sessionStatus === 'signed_out', 'the expiry');
    assert.deepEqual(b.values(), ['', '']);
    assert.match(b.messages(), /Signed out: Session expired/);
  });
});

describe('Settings tab: a late answer of an old session', () => {
  test('a save held until after a sign-out and another sign-in: dropped, nothing said to account B, nothing saved', async () => {
    const b = await onTab({ commissionBp: 1000 });
    const gate = b.be.hold(PATCH);
    save(b, '12.5');
    await settle();
    b.click('logout');
    await waitFor(() => b.s().sessionStatus === 'signed_out', 'the sign-out');
    b.be.state.session = ADMIN({ userId: 'u2' });
    await signIn(b);
    gate.release();
    await settle(40);
    assert.doesNotMatch(b.messages(), /saved|matches|may or may not|changed meanwhile/);
    assert.equal(b.sb.row(KEY).value, 1000, 'the old request was dropped before the backend saw it');
    assert.deepEqual(b.s().busy, {});
    b.noPin();
  });
});
