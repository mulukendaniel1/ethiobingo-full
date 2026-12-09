// Owner approval 2026-12-09: the main admin changes the automatic draw interval in the Settings tab. Seconds become milliseconds
// (4 -> 4000) by string arithmetic; the range is the backend's; the PIN is required, checked for format, never kept or shown and
// emptied at once; only an account with settings.change gets the form; the save is PATCH /settings/auto_draw_interval_ms with the
// version shown, so a change made meanwhile by another admin is refused (409 version_conflict) and the latest value is shown;
// the saved interval is shown with its version. The backend decides again (fresh check, PIN, range, version) and audits it.
import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { createApi } from '../api.js';
import { createStore } from '../store.js';
import { buildSettingsPanel } from '../settingsView.js';
import { makeSettingsActions, settingsStateOf } from '../settingsActions.js';
import { INTERVAL_KEY, checkIntervalInput, secondsToMs } from '../settingsRules.js';
import { all, byRole, fakeDocument, texts } from './fakeDom.js';

const BACKEND = new URL('../../../physicalbackend/src/', import.meta.url);
const { errorResponse } = await import(new URL('http/errors.ts', BACKEND).href);
const { SettingsServiceError } = await import(new URL('services/settingsService.ts', BACKEND).href);
const { SETTING_RULES } = await import(new URL('domain/settings.ts', BACKEND).href);
const { actionsFor } = await import(new URL('domain/permissions.ts', BACKEND).href);

const PIN = '482915';
const PATH = `/settings/${INTERVAL_KEY}`;
const OVERVIEW = { overview: { generatedAt: 'x', day: { date: '2026-12-09', timeZone: 'Africa/Addis_Ababa', from: 'a', to: 'b' }, cartelas: { registered: 0, max: 400 }, liveRound: null, today: {} }, lastFive: [] };
const ADMIN = { userId: 'u_admin', isMainAdmin: true, role: 'main_admin', actions: [...actionsFor('main_admin')], pinSet: true };
const OPERATOR = { userId: 'u_op', isMainAdmin: false, role: 'operator', actions: [...actionsFor('operator')], pinSet: true };
const commission = { key: 'operator_commission_bp', value: 2000, approved: true, version: 1, min: 0, max: 5000, defaultValue: null, updatedAt: '2026-12-09T05:00:00.000Z' };
const interval = (value = 2000, version = 0) => ({ key: INTERVAL_KEY, value, approved: version > 0, version, min: 1000, max: 60000, defaultValue: 2000, updatedAt: version > 0 ? '2026-12-09T06:00:00.000Z' : null });
const ROW = interval();

describe('seconds to milliseconds (settingsRules.js)', () => {
  test('4 seconds is 4000 ms; decimals by string arithmetic, at most three', () => {
    assert.deepEqual(secondsToMs('4'), { ok: true, ms: 4000 });
    assert.deepEqual(secondsToMs(' 4.0 '), { ok: true, ms: 4000 });
    assert.deepEqual(secondsToMs('2.5'), { ok: true, ms: 2500 });
    assert.deepEqual(secondsToMs('1.125'), { ok: true, ms: 1125 });
    for (const [x, reason] of [['', 'empty'], ['4,5', 'comma'], ['1.2345', 'decimals'], ['four', 'format'], ['-4', 'format'], ['4s', 'format'], [4, 'empty']]) {
      assert.deepEqual(secondsToMs(x), { ok: false, reason }, JSON.stringify(x));
    }
  });

  test('the range is the backend\'s (1 to 60 seconds); the value already approved is not sent again', () => {
    assert.deepEqual([SETTING_RULES.auto_draw_interval_ms.min, SETTING_RULES.auto_draw_interval_ms.max], [ROW.min, ROW.max]);
    assert.deepEqual(checkIntervalInput('4', ROW), { ok: true, ms: 4000 });
    assert.deepEqual(checkIntervalInput('2', ROW), { ok: true, ms: 2000 }, 'the default is not approved yet: it may be approved');
    for (const x of ['0.999', '0.5', '60.001', '61']) assert.deepEqual(checkIntervalInput(x, ROW), { ok: false, message: 'The interval must be from 1 second to 60 seconds.' }, x);
    assert.deepEqual(checkIntervalInput('4', interval(4000, 1)), { ok: false, message: 'The interval is already 4 seconds.' });
  });
});

function panel(o = {}) {
  const { doc } = fakeDocument();
  const store = createStore();
  store.set({ sessionStatus: 'signed_in', sessionInfo: o.info ?? ADMIN, overview: OVERVIEW, settings: { list: o.list ?? [commission, ROW] } });
  const saves = [];
  let next = o.outcome ?? { kind: 'saved' };
  const p = buildSettingsPanel(doc, {
    onReload: async () => ({ kind: 'done', list: [] }),
    onSave: async (key, value, expectedVersion, pin) => {
      saves.push({ key, value, expectedVersion, pin, pinFieldThen: byRole(p.element, 'interval-pin')?.value });
      return next;
    },
  });
  store.subscribe(p.update);
  p.update(store.get());
  const role = (r) => byRole(p.element, r);
  const type = (seconds, pin) => {
    role('interval-seconds').value = seconds;
    role('interval-seconds').dispatch('input');
    role('interval-pin').value = pin;
  };
  const submit = async () => {
    role('interval-form').dispatch('submit');
    for (let i = 0; i < 5; i += 1) await new Promise((r) => setImmediate(r));
  };
  return { p, store, saves, role, type, submit, answer: (x) => { next = x; } };
}

describe('the interval form (settingsView.js)', () => {
  test('the main admin saves 4 seconds: PATCH value 4000 ms with the version shown; the PIN field is emptied before the save; the seconds emptied once saved', async () => {
    const t = panel();
    t.type('4', PIN);
    assert.equal(t.role('interval-preview').textContent, '= 4000 ms (now 2 seconds)');
    await t.submit();
    assert.deepEqual(t.saves, [{ key: INTERVAL_KEY, value: 4000, expectedVersion: 0, pin: PIN, pinFieldThen: '' }]);
    assert.equal(t.role('interval-pin').value, '');
    assert.equal(t.role('interval-seconds').value, '');
    assert.equal(texts(t.p.element).join(' ').includes(PIN), false, 'the PIN is never shown');
  });

  test('PIN validation: no PIN, or a PIN of the wrong format, sends nothing, says why, and the PIN field is emptied anyway', async () => {
    const t = panel();
    t.type('4', '');
    await t.submit();
    assert.equal(t.role('interval-form-error').textContent, 'Enter your PIN to save.');
    for (const bad of ['12', 'abcdef', '12345678']) {
      t.type('4', bad);
      await t.submit();
      assert.match(t.role('interval-form-error').textContent, /^The PIN /, bad);
      assert.equal(t.role('interval-pin').value, '', `${bad}: emptied`);
      assert.equal(texts(t.p.element).join(' ').includes(bad), false, `${bad}: never shown`);
    }
    assert.equal(t.saves.length, 0);
  });

  test('a value outside 1 to 60 seconds, or not a number, sends nothing and says why', async () => {
    const t = panel();
    for (const [x, msg] of [['0.5', /from 1 second to 60 seconds/], ['61', /from 1 second to 60 seconds/], ['4,5', /Use a point/], ['x', /in seconds/]]) {
      t.type(x, PIN);
      await t.submit();
      assert.match(t.role('interval-form-error').textContent, msg, x);
    }
    assert.equal(t.saves.length, 0);
  });

  test('permission: an operator sees the interval read only, with no form, no field and no PIN field for it', () => {
    const t = panel({ info: OPERATOR });
    assert.equal(t.role('interval-form'), null);
    assert.equal(t.role('interval-seconds'), null);
    assert.equal(t.role('interval-pin'), null);
    assert.equal(t.role('interval-read-only').textContent, 'Only the main admin can change settings.');
    assert.equal(all(t.p.element).filter((e) => e.tagName === 'INPUT').length, 0);
    assert.equal(t.role('interval-value').textContent, '2 seconds (default, not approved).');
  });

  test('changed meanwhile by another admin: not saved, the typed seconds kept for review and the card says so', async () => {
    const t = panel({ outcome: { kind: 'conflict' } });
    t.type('4', PIN);
    await t.submit();
    assert.equal(t.role('interval-seconds').value, '4');
    assert.equal(t.role('interval-notice').textContent, 'This request was not saved. The latest settings are shown; the interval you typed is kept for review.');
    assert.equal(t.role('interval-pin').value, '');
  });

  test('the saved interval is shown clearly: its seconds, approved, its version and when; a started round keeps its own', () => {
    const t = panel({ list: [commission, interval(4000, 1)] });
    assert.match(t.role('interval-value').textContent, /^4 seconds \(approved, version 1, last changed .+\)\.$/);
    assert.equal(t.role('interval-range').textContent, 'Allowed: 1 second to 60 seconds, at most three decimals.');
    assert.equal(t.role('interval-rule').textContent, 'A change applies to automatic rounds started after it; a round that has started keeps its interval.');
  });

  test('clear() empties the seconds and the PIN', () => {
    const t = panel();
    t.type('4', PIN);
    t.p.clear();
    assert.equal(t.role('interval-seconds').value, '');
    assert.equal(t.role('interval-pin').value, '');
  });
});

describe('the save through api.js (settingsActions.js)', () => {
  function setup() {
    const pending = [];
    const sent = [];
    const fetchImpl = (url, init) => new Promise((resolve, reject) => {
      const u = new URL(url);
      const call = { method: init.method, path: u.pathname, body: init.body === undefined ? undefined : JSON.parse(init.body), resolve, reject };
      sent.push(call);
      pending.push(call);
      init.signal.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError')), { once: true });
    });
    const ctrl = new AbortController();
    const session = { snapshot: () => ({ token: 'tok', epoch: 1, signal: ctrl.signal }), isCurrent: (e) => e === 1, expired() {} };
    const api = createApi({ baseUrl: 'http://localhost:4100', session, fetchImpl });
    const store = createStore();
    store.set({ sessionStatus: 'signed_in', sessionInfo: ADMIN, overview: OVERVIEW, settings: { list: [commission, ROW] } });
    const said = [];
    const actions = makeSettingsActions({ api, store, say: (kind, text) => said.push({ kind, text }), notAllowed: () => {} });
    const take = (method, path) => {
      const i = pending.findIndex((p) => p.method === method && p.path === path);
      assert.ok(i >= 0, `a pending ${method} ${path}`);
      return pending.splice(i, 1)[0];
    };
    return { store, actions, said, sent, take };
  }
  const json = (status, body) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
  const view = (s) => ({ ...s, updatedBy: s.approved ? 'u_secret_admin' : null });

  test('PATCH /settings/auto_draw_interval_ms { value: 4000, expectedVersion: 0, pin }; the saved row replaces the old one and is said', async () => {
    const t = setup();
    const p = t.actions.save(INTERVAL_KEY, 4000, 0, PIN);
    const c = t.take('PATCH', PATH);
    assert.deepEqual(c.body, { value: 4000, expectedVersion: 0, pin: PIN });
    c.resolve(json(200, { setting: view(interval(4000, 1)) }));
    assert.equal((await p).kind, 'saved');
    assert.deepEqual(settingsStateOf(t.store.get()).list?.find((r) => r.key === INTERVAL_KEY), interval(4000, 1));
    assert.deepEqual(t.said, [{ kind: 'success', text: 'The automatic draw interval is saved: 4 seconds. Version 1.' }]);
    assert.equal(JSON.stringify(t.store.get()).includes(PIN), false, 'the PIN is never kept');
    assert.equal(JSON.stringify(t.store.get()).includes('u_secret_admin'), false, 'who changed it is never kept');
  });

  test('changed meanwhile by another admin: 409 version_conflict, nothing overwritten; the latest settings loaded once and said', async () => {
    const t = setup();
    const p = t.actions.save(INTERVAL_KEY, 4000, 0, PIN);
    t.take('PATCH', PATH).resolve(errorResponse(new SettingsServiceError('version_conflict', 'auto_draw_interval_ms was changed meanwhile: reload and try again'), { error() {} }));
    await new Promise((r) => setImmediate(r));
    t.take('GET', '/settings').resolve(json(200, { settings: [view(commission), view(interval(3000, 1))] }));
    assert.equal((await p).kind, 'conflict');
    assert.deepEqual(t.said, [{ kind: 'error', text: 'Not saved: the automatic draw interval was changed meanwhile. Now 3 seconds (version 1). Check it and save again.' }]);
    assert.equal(t.sent.filter((c) => c.method === 'PATCH').length, 1, 'never sent again');
  });
});
