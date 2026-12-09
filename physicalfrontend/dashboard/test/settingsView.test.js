// Stage S3e-2: settingsView.js on the fake DOM. The settings as text; the change form only for an account whose actions include
// settings.change (owner approval 2026-12-09: the interval too, see settingsInterval.test.js); any other key read only; the PIN a
// password field, emptied on submit (valid or not) and by
// clear(); local checks send nothing; the percentage kept for review after a conflict, emptied once it is saved; disabled while
// busy, each control checking it again; Reload on a click only; strings from the backend shown as text.
import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { buildSettingsPanel } from '../settingsView.js';
import { SETTINGS_BUSY, SETTING_SAVE_BUSY } from '../settingsActions.js';
import { createStore } from '../store.js';
import { all, byRole, fakeDocument, settle, texts } from './fakeDom.js';

const PIN = '482915';
const KEY = 'operator_commission_bp';
const OVERVIEW = { overview: { generatedAt: 'x', day: { date: '2026-11-20', timeZone: 'Africa/Addis_Ababa', from: 'a', to: 'b' }, cartelas: { registered: 0, max: 400 }, liveRound: null, today: {} }, lastFive: [] };
const ADMIN = { userId: 'u_admin', isMainAdmin: true, role: 'main_admin', actions: ['dashboard.view', 'settings.change'], pinSet: true };
const OPERATOR = { userId: 'u_op', isMainAdmin: false, role: 'operator', actions: ['dashboard.view'], pinSet: true };
const commission = (value, version) => ({ key: KEY, value, approved: version > 0, version, min: 0, max: 5000, defaultValue: null, updatedAt: version > 0 ? '2026-11-20T10:00:00.000Z' : null });
const interval = { key: 'auto_draw_interval_ms', value: 4000, approved: false, version: 0, min: 1000, max: 60000, defaultValue: 4000, updatedAt: null };

function setup(o = {}) {
  const { doc } = fakeDocument();
  const store = createStore();
  store.set({ sessionStatus: 'signed_in', sessionInfo: o.info ?? ADMIN, overview: OVERVIEW, settings: { list: o.list ?? [commission(1000, 3), interval] } });
  const saves = [];
  let reloads = 0;
  let next = o.outcome ?? { kind: 'saved' };
  const h = {
    onReload: async () => { reloads += 1; return { kind: 'done', list: [] }; },
    onSave: async (key, value, expectedVersion, pin) => {
      saves.push({ key, value, expectedVersion, pin, pinFieldThen: byRole(panel.element, 'commission-pin')?.value });
      return next;
    },
  };
  const panel = buildSettingsPanel(doc, h);
  store.subscribe(panel.update);
  panel.update(store.get());
  const role = (r) => byRole(panel.element, r);
  const text = (r) => role(r)?.textContent ?? null;
  const type = (percent, pin) => {
    role('commission-percent').value = percent;
    role('commission-percent').dispatch('input');
    role('commission-pin').value = pin;
  };
  const submit = () => role('commission-form').dispatch('submit');
  return { doc, store, panel, saves, role, text, type, submit, reloads: () => reloads, answer: (x) => { next = x; } };
}

describe('the settings, as text', () => {
  test('a main admin: the commission as a percentage with its basis points, its version and time; the change form', () => {
    const t = setup();
    assert.equal(t.text('commission-value'), 'Commission: 10% (1000 basis points).');
    assert.equal(t.text('commission-status'), 'approved, version 3, last changed 20 Nov 2026, 13:00.');
    assert.equal(t.text('commission-range'), 'Allowed: 0% to 50%, at most two decimals.');
    assert.match(t.text('commission-rule'), /applies to rounds created after it/);
    assert.ok(t.role('commission-form'));
    assert.equal(t.role('commission-read-only'), null);
    assert.equal(t.text('interval-value'), '4 seconds (default, not approved).');
    assert.equal(t.panel.element.getAttribute('aria-busy'), 'false');
  });

  test('an operator sees every setting and gets no form, no field', () => {
    const t = setup({ info: OPERATOR });
    assert.equal(t.text('commission-value'), 'Commission: 10% (1000 basis points).');
    assert.equal(t.text('commission-read-only'), 'Only the main admin can change settings.');
    assert.equal(t.role('commission-form'), null);
    assert.equal(all(t.panel.element).filter((e) => e.tagName === 'INPUT' || e.tagName === 'FORM').length, 0);
  });

  test('a main admin gets a form for the commission and one for the interval (owner approval 2026-12-09); a commission not approved yet says so', () => {
    const t = setup({ list: [commission(null, 0), interval] });
    assert.equal(t.text('commission-value'), 'Not approved yet: rounds cannot be created until the main admin approves a commission.');
    assert.equal(t.text('commission-status'), 'not approved, no default.');
    const inputs = all(t.panel.element).filter((e) => e.tagName === 'INPUT').map((e) => e.getAttribute('data-role'));
    assert.deepEqual(inputs, ['commission-percent', 'commission-pin', 'interval-seconds', 'interval-pin'], 'each form its own PIN field');
    assert.match(texts(t.role('interval-card')).join(' '), /a round that has started keeps its interval/);
  });

  test('a setting this page does not know is shown read only, as text', () => {
    const t = setup({ list: [commission(1000, 3), interval, { key: '<b onclick=x>', value: 7, approved: true, version: 2, min: 0, max: 9, defaultValue: null, updatedAt: null }] });
    assert.deepEqual(texts(t.role('other-settings')), ['<b onclick=x>: 7 (approved, version 2)']);
    assert.equal(all(t.panel.element).some((e) => e.tagName === 'B'), false);
  });

  test('loading and not loaded', () => {
    const t = setup();
    t.store.set({ settings: null, busy: { [SETTINGS_BUSY]: true } });
    assert.equal(t.text('settings-load'), 'Loading the settings…');
    assert.equal(t.role('commission-card'), null);
    assert.equal(t.panel.element.getAttribute('aria-busy'), 'true');
    t.store.set({ busy: {} });
    assert.equal(t.text('settings-load'), 'The settings are not loaded. Use Reload settings.');
  });
});

describe('the PIN field and the form', () => {
  test('the PIN is a password field this page never fills in', () => {
    const t = setup();
    const f = t.role('commission-pin');
    assert.equal(f.getAttribute('type'), 'password');
    assert.equal(f.getAttribute('inputmode'), 'numeric');
    assert.equal(f.getAttribute('autocomplete'), 'current-password');
    assert.equal(f.getAttribute('maxlength'), '6');
    assert.equal(f.value, '');
  });

  test('a valid save: the PIN field is emptied before the handler runs; basis points and the version shown are sent', async () => {
    const t = setup();
    t.type('12.5', PIN);
    assert.equal(t.text('commission-preview'), '= 1250 basis points (now 10%)');
    t.submit();
    assert.deepEqual(t.saves, [{ key: KEY, value: 1250, expectedVersion: 3, pin: PIN, pinFieldThen: '' }]);
    assert.equal(t.role('commission-pin').value, '');
    await settle();
    assert.equal(t.role('commission-percent').value, '', 'saved: the percentage is emptied too');
    assert.equal(texts(t.panel.element).join(' ').includes(PIN), false);
  });

  test('local mistakes send nothing; the PIN field is emptied every time; no message holds the PIN', () => {
    const t = setup();
    const cases = [
      ['', PIN, 'Enter the commission as a percentage, such as 12.5.'],
      ['12,5', PIN, 'Use a point for decimals, such as 12.5.'],
      ['12.345', PIN, 'At most two decimals: 1 basis point is 0.01%.'],
      ['50.01', PIN, 'The commission must be from 0% to 50%.'],
      ['10', PIN, 'The commission is already 10%.'],
      ['12.5', '', 'Enter your PIN to save.'],
      ['12.5', '48291', 'The PIN must be exactly 6 digits.'],
      ['12.5', '48291a', 'The PIN must be exactly 6 digits.'],
      ['12.5', '111111', 'The PIN is too simple: avoid six identical digits, 123456 and 654321.'],
    ];
    for (const [percent, pin, words] of cases) {
      t.type(percent, pin);
      t.submit();
      assert.equal(t.text('commission-form-error'), words, `${percent} / ${pin.length} digits`);
      assert.equal(t.role('commission-pin').value, '', 'emptied');
      if (pin !== '') assert.equal(texts(t.panel.element).join(' ').includes(pin), false, 'no PIN in the page');
    }
    assert.deepEqual(t.saves, []);
  });

  test('a first value: the version shown (0) is sent', () => {
    const t = setup({ list: [commission(null, 0), interval] });
    t.type('0', PIN);
    assert.equal(t.text('commission-preview'), '= 0 basis points (now not approved)');
    t.submit();
    assert.deepEqual(t.saves.map((s) => [s.value, s.expectedVersion]), [[0, 0]]);
  });

  test('a conflict keeps the percentage for review and says this request was not saved; the PIN is empty', async () => {
    const t = setup({ outcome: { kind: 'conflict' } });
    t.type('12.5', PIN);
    t.submit();
    await settle();
    assert.equal(t.role('commission-percent').value, '12.5');
    assert.equal(t.role('commission-pin').value, '');
    assert.equal(t.text('commission-notice'), 'This request was not saved. The latest settings are shown; the percentage you typed is kept for review.');
  });

  test('a match empties the percentage; a refusal or an unchanged one keeps it; an unconfirmed one points to Reload settings', async () => {
    const t = setup({ outcome: { kind: 'matches' } });
    t.type('12.5', PIN);
    t.submit();
    await settle();
    assert.equal(t.role('commission-percent').value, '');
    for (const kind of ['refused', 'not_saved', 'differs', 'stale']) {
      t.answer({ kind });
      t.type('12.5', PIN);
      t.submit();
      await settle();
      assert.equal(t.role('commission-percent').value, '12.5', kind);
      assert.equal(t.role('commission-pin').value, '', kind);
      assert.equal(t.text('commission-notice'), '', kind);
    }
    t.answer({ kind: 'uncertain' });
    t.type('12.5', PIN);
    t.submit();
    await settle();
    assert.equal(t.text('commission-notice'), 'The last save could not be confirmed. Nothing is sent again by itself: use Reload settings to check.');
    assert.equal(t.saves.length, 6, 'one handler call per submit, none by itself');
  });
});

describe('busy, Reload and clearing', () => {
  test('while a save or a load runs: every control is disabled, and each one checks it again', () => {
    for (const flag of [SETTING_SAVE_BUSY, SETTINGS_BUSY]) {
      const t = setup();
      t.store.set({ busy: { [flag]: true } });
      for (const r of ['commission-percent', 'commission-pin', 'commission-submit', 'settings-reload']) assert.equal(t.role(r).disabled, true, `${flag}: ${r}`);
      if (flag === SETTING_SAVE_BUSY) assert.equal(t.text('commission-submit'), 'Saving…');
      t.type('12.5', PIN);
      t.submit();
      t.role('settings-reload').dispatch('click');
      assert.deepEqual(t.saves, [], `${flag}: a disabled form sends nothing`);
      assert.equal(t.reloads(), 0, `${flag}: a disabled Reload sends nothing`);
      t.store.set({ busy: {} });
      assert.equal(t.text('commission-submit'), 'Save commission');
    }
  });

  test('Reload settings on a click; a done load clears the notice', async () => {
    const t = setup({ outcome: { kind: 'uncertain' } });
    t.type('12.5', PIN);
    t.submit();
    await settle();
    assert.notEqual(t.text('commission-notice'), '');
    t.role('settings-reload').dispatch('click');
    await settle();
    assert.equal(t.reloads(), 1);
    assert.equal(t.text('commission-notice'), '');
  });

  test('clear() empties the PIN, the percentage and what the form said; another session does too', () => {
    const t = setup({ outcome: { kind: 'conflict' } });
    t.type('12.5', PIN);
    t.panel.clear();
    assert.equal(t.role('commission-pin').value, '');
    assert.equal(t.role('commission-percent').value, '');
    assert.equal(t.text('commission-preview'), '');
    t.type('12.5', PIN);
    t.store.set({ sessionInfo: { ...ADMIN, userId: 'u_admin_b' } }); // another account: a new sessionInfo
    assert.equal(t.role('commission-pin').value, '');
    assert.equal(t.role('commission-percent').value, '');
  });

  test('an account that loses settings.change gets no form, and its fields are emptied', () => {
    const t = setup();
    t.type('12.5', PIN);
    t.store.update((s) => ({ ...s, sessionInfo: s.sessionInfo })); // same session
    assert.equal(t.role('commission-percent').value, '12.5');
    const info = t.store.get().sessionInfo;
    info.actions = ['dashboard.view']; // the same object: not a new session
    t.store.set({ settings: { list: [commission(1000, 3), interval] } });
    assert.equal(t.role('commission-form'), null);
    const fields = all(t.panel.element).filter((e) => e.tagName === 'INPUT');
    assert.deepEqual(fields, []);
  });
});
