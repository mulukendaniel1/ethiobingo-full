// Stage S3e-1: the Account tab (accountView.js) on the fake DOM. The role in words; the PIN status from GET /pin only (the
// sign-in value only as an unconfirmed guess); no form until the status is known; set or change by status; every PIN field a
// password field, emptied at once on submit (valid or not) and by clear(); a local mistake never shows the value; disabled
// while busy; an uncertain first PIN offers Check PIN status and nothing else; text only.
import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { initialState } from '../store.js';
import { PIN_BUSY, PIN_STATUS_BUSY } from '../pinActions.js';
import { buildAccountPanel } from '../accountView.js';
import { all, fakeDocument, settle, tags, texts } from './fakeDom.js';

const BACKEND = new URL('../../../physicalbackend/src/', import.meta.url);
const { actionsFor } = await import(new URL('domain/permissions.ts', BACKEND).href);
const HOSTILE = '<img src=x onerror=alert(1)><script>alert(2)</script>';
const PIN_A = '482915';
const PIN_B = '730264';
const FIELDS = ['set-pin-new', 'set-pin-repeat', 'change-pin-current', 'change-pin-new', 'change-pin-repeat'];

const INFO = (o = {}) => ({ userId: 'u_internal_1', isMainAdmin: false, role: 'operator', actions: [...actionsFor('operator')], pinSet: true, ...o });
const SESSION = INFO();
const state = (o = {}) => ({ ...initialState(), sessionStatus: 'signed_in', sessionInfo: SESSION, ...o });

function panel() {
  const { doc } = fakeDocument();
  const made = []; // every element the view builds, shown or not: a form that is not shown still holds its fields
  const create = doc.createElement.bind(doc);
  doc.createElement = (tag) => { const e = create(tag); made.push(e); return e; };
  const got = { load: 0, set: [], change: [] };
  /** answers the test gives: a function per call, or a pending promise */
  const next = { load: [], set: [], change: [] };
  const answer = (k) => next[k].shift() ?? new Promise(() => undefined);
  const p = buildAccountPanel(doc, {
    onLoadStatus: () => { got.load += 1; return answer('load'); },
    onSetPin: (newPin) => { got.set.push(newPin); return answer('set'); },
    onChangePin: (currentPin, newPin) => { got.change.push([currentPin, newPin]); return answer('change'); },
  });
  const role = (r) => made.find((e) => e.getAttribute('data-role') === r) ?? null;
  const shown = (r) => all(p.element).some((e) => e.getAttribute('data-role') === r);
  const text = () => texts(p.element).join(' ');
  const fill = (values) => { for (const [r, v] of Object.entries(values)) role(r).value = v; };
  const values = () => FIELDS.map((r) => role(r).value);
  return { doc, p, got, next, role, shown, text, fill, values };
}
/** The panel with the status loaded as given. */
async function loaded(set, s = state()) {
  const t = panel();
  t.p.update(s);
  t.next.load.push(Promise.resolve({ kind: 'done', set }));
  t.p.open();
  await settle();
  return t;
}
const fieldsOf = (t) => FIELDS.map((r) => t.role(r));

describe('the role and the status', () => {
  test('the role in words; the status loading until GET /pin answers; no form meanwhile', () => {
    const t = panel();
    t.p.update(state());
    t.p.open();
    assert.equal(t.got.load, 1);
    assert.equal(t.role('account-role').textContent, 'Signed in as: Operator.');
    assert.equal(t.role('pin-status').textContent, 'Checking your PIN status…');
    assert.equal(t.shown('set-pin-form') || t.shown('change-pin-form') || t.shown('pin-check-status'), false);
    t.p.update(state({ sessionInfo: INFO({ role: 'main_admin', isMainAdmin: true, actions: [...actionsFor('main_admin')] }) }));
    assert.equal(t.role('account-role').textContent, 'Signed in as: Main admin.');
    assert.equal(t.text().includes('u_internal_1'), false, 'no account id here (the header has it)');
  });

  test('no PIN yet: the set form; a PIN: the change form', async () => {
    let t = await loaded(false);
    assert.equal(t.role('pin-status').textContent, 'No PIN is set for this account.');
    assert.equal(t.shown('set-pin-form'), true);
    assert.equal(t.shown('change-pin-form'), false);
    t = await loaded(true);
    assert.equal(t.role('pin-status').textContent, 'A PIN is set for this account.');
    assert.equal(t.shown('change-pin-form'), true);
    assert.equal(t.shown('set-pin-form'), false);
  });

  test('the sign-in value is never taken as the status: a failed load shows it as a guess with Check PIN status', async () => {
    const t = panel();
    t.p.update(state({ sessionInfo: INFO({ pinSet: true }) }));
    t.next.load.push(Promise.resolve({ kind: 'failed' }));
    t.p.open();
    await settle();
    assert.equal(t.role('pin-status').textContent, 'Your PIN status could not be loaded. At sign-in a PIN was set (not confirmed).');
    assert.equal(t.shown('pin-check-status'), true);
    assert.equal(t.shown('change-pin-form') || t.shown('set-pin-form'), false);
    t.next.load.push(Promise.resolve({ kind: 'done', set: true }));
    t.role('pin-check-status').dispatch('click');
    assert.equal(t.got.load, 2);
    await settle();
    assert.equal(t.shown('change-pin-form'), true);
  });

  test('a stale or busy answer changes nothing', async () => {
    const t = await loaded(true);
    t.next.load.push(Promise.resolve({ kind: 'stale' }));
    t.p.open();
    await settle();
    assert.equal(t.role('pin-status').textContent, 'Checking your PIN status…', 'a stale load leaves the newer one to answer');
    const u = await loaded(true);
    u.next.change.push(Promise.resolve({ kind: 'busy' }));
    u.fill({ 'change-pin-current': PIN_A, 'change-pin-new': PIN_B, 'change-pin-repeat': PIN_B });
    u.role('change-pin-form').dispatch('submit');
    await settle();
    assert.equal(u.role('pin-status').textContent, 'A PIN is set for this account.');
  });

  test('what the PIN is for, from this account\'s actions only; the attempt rules without a count', async () => {
    let t = await loaded(true);
    assert.equal(t.role('pin-uses').textContent, 'The backend asks for this PIN before cancelling a round.');
    t = await loaded(true, state({ sessionInfo: INFO({ role: 'main_admin', actions: [...actionsFor('main_admin')] }) }));
    assert.equal(t.role('pin-uses').textContent, 'The backend asks for this PIN before cancelling a round, changing settings, managing operators and their PINs.');
    t = await loaded(true, state({ sessionInfo: INFO({ actions: ['dashboard.view'] }) }));
    assert.equal(t.role('pin-uses').textContent, 'The backend asks for this PIN before actions that need it.');
    assert.equal(t.role('pin-limits').textContent, 'After 5 wrong PINs within 15 minutes, PIN use is locked for 15 minutes. The number of attempts left is not shown.');
  });
});

describe('the PIN fields', () => {
  test('five password fields, numeric, six long, never filled by the page, autocomplete kept apart', () => {
    const t = panel();
    for (const f of fieldsOf(t)) {
      assert.equal(f.tagName, 'INPUT');
      assert.equal(f.getAttribute('type'), 'password');
      assert.equal(f.getAttribute('inputmode'), 'numeric');
      assert.equal(f.getAttribute('maxlength'), '6');
      assert.equal(f.getAttribute('spellcheck'), 'false');
      assert.equal(f.getAttribute('value'), null);
      assert.equal(f.value, '');
    }
    assert.equal(t.role('change-pin-current').getAttribute('autocomplete'), 'current-password');
    for (const r of ['set-pin-new', 'set-pin-repeat', 'change-pin-new', 'change-pin-repeat']) assert.equal(t.role(r).getAttribute('autocomplete'), 'new-password');
  });

  test('set: the fields are empty the moment the form is submitted, and the PIN goes to the handler once', async () => {
    const t = await loaded(false);
    let during = null;
    t.next.set.push(new Promise((r) => { during = r; }));
    t.fill({ 'set-pin-new': PIN_A, 'set-pin-repeat': PIN_A });
    t.role('set-pin-form').dispatch('submit');
    assert.deepEqual(t.values(), ['', '', '', '', ''], 'empty before any answer');
    assert.deepEqual(t.got.set, [PIN_A]);
    during({ kind: 'done', set: true });
    await settle();
    assert.equal(t.shown('change-pin-form'), true);
    assert.equal(t.text().includes(PIN_A), false);
  });

  test('change: emptied at once; both PINs to the handler once', async () => {
    const t = await loaded(true);
    t.next.change.push(Promise.resolve({ kind: 'done', set: true }));
    t.fill({ 'change-pin-current': PIN_A, 'change-pin-new': PIN_B, 'change-pin-repeat': PIN_B });
    t.role('change-pin-form').dispatch('submit');
    assert.deepEqual(t.values(), ['', '', '', '', '']);
    assert.deepEqual(t.got.change, [[PIN_A, PIN_B]]);
    await settle();
    for (const p of [PIN_A, PIN_B]) assert.equal(t.text().includes(p), false);
  });

  test('a local mistake: emptied too, nothing sent, the reason shown without the value', async () => {
    const t = await loaded(true);
    const tries = [
      [{ 'change-pin-current': '48291', 'change-pin-new': PIN_B, 'change-pin-repeat': PIN_B }, 'The current PIN must be exactly 6 digits.'],
      [{ 'change-pin-current': PIN_A, 'change-pin-new': '777777', 'change-pin-repeat': '777777' }, 'The new PIN is too simple: avoid six identical digits, 123456 and 654321.'],
      [{ 'change-pin-current': PIN_A, 'change-pin-new': PIN_B, 'change-pin-repeat': '730265' }, 'The two new PINs do not match.'],
      [{ 'change-pin-current': PIN_A, 'change-pin-new': PIN_A, 'change-pin-repeat': PIN_A }, 'The new PIN must differ from the current PIN.'],
    ];
    for (const [values, message] of tries) {
      t.fill(values);
      t.role('change-pin-form').dispatch('submit');
      assert.deepEqual(t.values(), ['', '', '', '', '']);
      assert.equal(t.role('pin-form-error').textContent, message);
      for (const v of Object.values(values)) assert.equal(t.text().includes(v), false, `${v} shown`);
    }
    assert.deepEqual(t.got.change, []);
    const u = await loaded(false);
    u.fill({ 'set-pin-new': '12345a', 'set-pin-repeat': '12345a' });
    u.role('set-pin-form').dispatch('submit');
    assert.deepEqual(u.values(), ['', '', '', '', '']);
    assert.equal(u.role('pin-form-error').textContent, 'The new PIN must be exactly 6 digits.');
    assert.deepEqual(u.got.set, []);
  });

  test('clear() empties every field and the error; a new session empties them on the next update', async () => {
    const t = await loaded(true);
    t.fill(Object.fromEntries(FIELDS.map((r) => [r, PIN_A])));
    t.role('pin-form-error').textContent = 'x';
    t.p.clear();
    assert.deepEqual(t.values(), ['', '', '', '', '']);
    assert.equal(t.role('pin-form-error').textContent, '');
    t.fill(Object.fromEntries(FIELDS.map((r) => [r, PIN_B])));
    t.p.update(state({ sessionInfo: INFO({ userId: 'u_other' }) }));
    assert.deepEqual(t.values(), ['', '', '', '', '']);
    assert.equal(t.role('pin-status').textContent, 'Checking your PIN status…', 'the last session\'s status does not stay');
  });

  test('busy: the fields and buttons are disabled; a submit of a disabled form sends nothing', async () => {
    for (const key of [PIN_BUSY, PIN_STATUS_BUSY]) {
      const t = await loaded(true);
      t.p.update(state({ busy: { [key]: true } }));
      for (const f of fieldsOf(t)) assert.equal(f.disabled, true);
      assert.equal(t.role('change-pin-submit').disabled, true);
      assert.equal(t.p.element.getAttribute('aria-busy'), 'true');
      t.fill({ 'change-pin-current': PIN_A, 'change-pin-new': PIN_B, 'change-pin-repeat': PIN_B });
      t.role('change-pin-form').dispatch('submit');
      assert.deepEqual(t.got.change, []);
      t.p.update(state());
      assert.equal(t.role('change-pin-submit').disabled, false);
    }
    for (const key of [PIN_BUSY, PIN_STATUS_BUSY]) {
      const t = await loaded(false);
      t.p.update(state({ busy: { [key]: true } }));
      assert.equal(t.role('set-pin-submit').disabled, true);
      t.fill({ 'set-pin-new': PIN_A, 'set-pin-repeat': PIN_A });
      t.role('set-pin-form').dispatch('submit');
      assert.deepEqual(t.got.set, [], 'a disabled set form sends nothing');
    }
    const u = panel();
    u.p.update(state({ busy: { [PIN_STATUS_BUSY]: true } }));
    u.next.load.push(Promise.resolve({ kind: 'failed' }));
    u.p.open();
    await settle();
    u.role('pin-check-status').dispatch('click');
    assert.equal(u.got.load, 1, 'a disabled Check PIN status does nothing');
  });
});

describe('outcomes', () => {
  test('an uncertain first PIN: no form, only Check PIN status, which reads the status and sends no PIN', async () => {
    const t = await loaded(false);
    t.next.set.push(Promise.resolve({ kind: 'uncertain' }));
    t.fill({ 'set-pin-new': PIN_A, 'set-pin-repeat': PIN_A });
    t.role('set-pin-form').dispatch('submit');
    await settle();
    assert.equal(t.role('pin-status').textContent, 'Your PIN may or may not have been saved. Nothing is sent again by itself: use Check PIN status.');
    assert.equal(t.shown('pin-check-status'), true);
    assert.equal(t.shown('set-pin-form') || t.shown('change-pin-form'), false);
    assert.equal(t.got.load, 1, 'nothing read by itself');
    t.next.load.push(Promise.resolve({ kind: 'done', set: true }));
    t.role('pin-check-status').dispatch('click');
    assert.equal(t.got.load, 2);
    assert.deepEqual(t.got.set, [PIN_A], 'no PIN sent again');
    await settle();
    assert.equal(t.shown('change-pin-form'), true);
  });

  test('an uncertain change keeps the change form (a PIN is set either way)', async () => {
    const t = await loaded(true);
    t.next.change.push(Promise.resolve({ kind: 'uncertain' }));
    t.fill({ 'change-pin-current': PIN_A, 'change-pin-new': PIN_B, 'change-pin-repeat': PIN_B });
    t.role('change-pin-form').dispatch('submit');
    await settle();
    assert.equal(t.shown('change-pin-form'), true);
    assert.equal(t.got.load, 1);
  });

  test('a refusal that shows the status moves the form: pin_not_set to set, pin_already_set to change', async () => {
    const t = await loaded(true);
    t.next.change.push(Promise.resolve({ kind: 'refused', set: false }));
    t.fill({ 'change-pin-current': PIN_A, 'change-pin-new': PIN_B, 'change-pin-repeat': PIN_B });
    t.role('change-pin-form').dispatch('submit');
    await settle();
    assert.equal(t.shown('set-pin-form'), true);
    t.next.set.push(Promise.resolve({ kind: 'refused', set: true }));
    t.fill({ 'set-pin-new': PIN_A, 'set-pin-repeat': PIN_A });
    t.role('set-pin-form').dispatch('submit');
    await settle();
    assert.equal(t.shown('change-pin-form'), true);
    t.next.change.push(Promise.resolve({ kind: 'refused' }));
    t.fill({ 'change-pin-current': PIN_A, 'change-pin-new': PIN_B, 'change-pin-repeat': PIN_B });
    t.role('change-pin-form').dispatch('submit');
    await settle();
    assert.equal(t.shown('change-pin-form'), true, 'a refusal without a status keeps the form');
  });

  test('text only: a hostile role or action is shown as text, nothing is built from it', async () => {
    const t = await loaded(true, state({ sessionInfo: INFO({ role: HOSTILE, actions: [HOSTILE] }) }));
    assert.equal(t.role('account-role').textContent, 'Signed in as: Unknown role.');
    assert.equal(t.text().includes('<img'), false);
    for (const tag of tags(t.p.element)) assert.ok(['SECTION', 'DIV', 'H2', 'H3', 'ARTICLE', 'P', 'FORM', 'LABEL', 'INPUT', 'BUTTON'].includes(tag), tag);
  });
});
