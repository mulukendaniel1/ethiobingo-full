// Stage S3e-2: settingsActions.js through the real api.js (frozen) and the real store, against a fetch the test answers by hand.
// Refusals are the backend's own: its error classes turned into responses by src/http/errors.ts, so every status, code and safe
// detail is the backend's. The exact requests; one save at a time; no PIN or account id in the store or a message; each
// refusal's words; a version conflict reloads once (read only); an answer that never arrived reloads once and compares, never
// claiming this request saved it; nothing is ever sent again; a reset (store tickets) and another session (api.js epochs) drop
// every late answer.
import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { createApi } from '../api.js';
import { createStore } from '../store.js';
import { SETTINGS_BUSY, SETTING_SAVE_BUSY, makeSettingsActions, saveRefusalMessage, settingName, settingsStateOf } from '../settingsActions.js';
import { LIMIT_TEXT } from '../pinRules.js';

const BACKEND = new URL('../../../physicalbackend/src/', import.meta.url);
const { errorResponse, forbidden } = await import(new URL('http/errors.ts', BACKEND).href);
const { SettingInputError, SettingsServiceError } = await import(new URL('services/settingsService.ts', BACKEND).href);
const { PinLockedError, PinServiceError } = await import(new URL('services/pinService.ts', BACKEND).href);
const { PinAttemptsUnavailableError } = await import(new URL('lib/pinAttempts.ts', BACKEND).href);
const { RequestInputError } = await import(new URL('http/request.ts', BACKEND).href);

const QUIET_LOG = { error() {} };
const refuse = (e) => errorResponse(e, QUIET_LOG);
const json = (status, body, headers = {}) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json', ...headers } });
const settle = async (n = 10) => { for (let i = 0; i < n; i += 1) await new Promise((r) => setImmediate(r)); };

const NOW = Date.UTC(2026, 10, 20, 9, 0, 0); // 12:00 in Addis Ababa
const PIN = '482915';
const KEY = 'operator_commission_bp';
const PATH = `/settings/${KEY}`;
const OVERVIEW = { overview: { generatedAt: 'x', day: { date: '2026-11-20', timeZone: 'Africa/Addis_Ababa', from: 'a', to: 'b' }, cartelas: { registered: 0, max: 400 }, liveRound: null, today: {} }, lastFive: [] };
const INFO = (userId = 'u_admin_a') => ({ userId, isMainAdmin: true, role: 'main_admin', actions: ['dashboard.view', 'settings.change'], pinSet: true });

/** One setting as the backend shows it (services/settingsService.ts SettingView). */
const commission = (value, version, o = {}) => ({ key: KEY, value, approved: version > 0, version, min: 0, max: 5000, defaultValue: null, updatedBy: version > 0 ? 'u_secret_admin' : null, updatedAt: version > 0 ? '2026-11-20T10:00:00.000Z' : null, ...o });
const interval = () => ({ key: 'auto_draw_interval_ms', value: 4000, approved: false, version: 0, min: 1000, max: 60000, defaultValue: 4000, updatedBy: null, updatedAt: null });
const LIST = (value = 1000, version = 3) => json(200, { settings: [commission(value, version), interval()] });

/** A session as api.js sees it: end() is another session (sign-out, expiry, another account). */
function fakeSession() {
  let epoch = 1;
  let ctrl = new AbortController();
  return {
    snapshot: () => ({ token: 'tok', epoch, signal: ctrl.signal }),
    isCurrent: (e) => e === epoch,
    expired() {},
    end() {
      ctrl.abort();
      ctrl = new AbortController();
      epoch += 1;
    },
  };
}

function setup(o = {}) {
  const pending = [];
  const sent = [];
  const fetchImpl = (url, init) => new Promise((resolve, reject) => {
    const u = new URL(url);
    const call = { method: init.method, path: u.pathname, search: u.search, raw: init.body, body: init.body === undefined ? undefined : JSON.parse(init.body), resolve, reject };
    sent.push(call);
    pending.push(call);
    init.signal.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError')), { once: true });
  });
  const session = fakeSession();
  const api = createApi({ baseUrl: 'http://localhost:4100', session, fetchImpl, ...(o.timeoutMs ? { timeoutMs: o.timeoutMs } : {}) });
  const store = createStore();
  store.set({ sessionStatus: 'signed_in', sessionInfo: INFO(), overview: OVERVIEW });
  const said = [];
  let notAllowed = 0;
  const actions = makeSettingsActions({ api, store, say: (kind, text) => said.push({ kind, text }), notAllowed: () => { notAllowed += 1; }, now: () => NOW });
  const take = (method, path) => {
    const i = pending.findIndex((p) => p.method === method && p.path === path);
    assert.ok(i >= 0, `a pending ${method} ${path}`);
    return pending.splice(i, 1)[0];
  };
  /** No PIN anywhere but the PATCH bodies, and no account id: not in the store, a message or a URL. */
  const noPin = () => {
    const seen = JSON.stringify(store.get()) + JSON.stringify(said) + sent.map((c) => c.path + c.search).join() + JSON.stringify(sent.filter((c) => c.method !== 'PATCH').map((c) => c.body));
    assert.equal(seen.includes(PIN), false, 'the PIN is kept or shown');
    assert.equal(seen.includes('u_secret_admin'), false, 'who changed it is kept or shown');
  };
  /** Loads the list first, as the tab does when it opens. */
  const loaded = async (value = 1000, version = 3) => {
    const p = actions.load();
    take('GET', '/settings').resolve(LIST(value, version));
    assert.equal((await p).kind, 'done');
    sent.length = 0;
  };
  return { api, session, store, actions, said, sent, pending, take, noPin, loaded, busy: (k) => store.get().busy[k] === true, notAllowedCount: () => notAllowed };
}

describe('GET /settings: read only', () => {
  test('no body, no PIN; the list is kept without who changed it; the flag is released', async () => {
    const t = setup();
    const p = t.actions.open();
    assert.equal(t.busy(SETTINGS_BUSY), true);
    const c = t.take('GET', '/settings');
    assert.equal(c.body, undefined);
    c.resolve(LIST());
    const o = await p;
    assert.equal(o.kind, 'done');
    assert.deepEqual(settingsStateOf(t.store.get()).list.map((r) => [r.key, r.value, r.version]), [[KEY, 1000, 3], ['auto_draw_interval_ms', 4000, 0]]);
    assert.equal(Object.hasOwn(settingsStateOf(t.store.get()).list[0], 'updatedBy'), false);
    assert.equal(t.busy(SETTINGS_BUSY), false);
    assert.deepEqual(t.said, []);
    t.noPin();
  });

  test('a failure says so; not_operator signs out quietly; an unreadable answer fails; a 401 says nothing here', async () => {
    const t = setup();
    let p = t.actions.load();
    t.take('GET', '/settings').resolve(json(500, { error: 'Internal server error', code: 'internal_error' }));
    assert.deepEqual(await p, { kind: 'failed' });
    assert.deepEqual(t.said, [{ kind: 'error', text: 'Settings: Internal server error' }]);
    p = t.actions.load();
    t.take('GET', '/settings').resolve(forbidden('not_operator', 'This account is not a physical bingo operator'));
    assert.deepEqual(await p, { kind: 'failed' });
    assert.equal(t.notAllowedCount(), 1);
    assert.equal(t.said.length, 1);
    p = t.actions.load();
    t.take('GET', '/settings').resolve(json(200, { settings: [{ ...commission(1000, 3), value: '10%' }] }));
    assert.deepEqual(await p, { kind: 'failed' });
    assert.match(t.said[1].text, /^Settings: The server sent an answer the dashboard cannot read\.$/);
    p = t.actions.load();
    t.take('GET', '/settings').resolve(json(401, { error: 'Session expired' }));
    assert.deepEqual(await p, { kind: 'failed' });
    assert.equal(t.said.length, 2);
    assert.equal(settingsStateOf(t.store.get()).list, null, 'nothing kept from a failed load');
  });

  test('a newer load makes the older one stale; only the newest releases the flag; signed out sends nothing', async () => {
    const t = setup();
    const a = t.actions.load();
    const b = t.actions.load();
    const [ca, cb] = [t.take('GET', '/settings'), t.take('GET', '/settings')];
    ca.resolve(LIST(1, 1));
    assert.deepEqual(await a, { kind: 'stale' });
    assert.equal(t.busy(SETTINGS_BUSY), true);
    cb.resolve(LIST(2, 2));
    assert.equal((await b).kind, 'done');
    assert.equal(settingsStateOf(t.store.get()).list[0].value, 2);
    assert.equal(t.busy(SETTINGS_BUSY), false);
    t.store.set({ sessionStatus: 'signed_out' });
    assert.deepEqual(await t.actions.load(), { kind: 'stale' });
    assert.equal(t.pending.length, 0);
  });
});

describe('PATCH /settings/:key: the exact request', () => {
  test('{ value, expectedVersion, pin } only, in that order; 200 is saved; the list shows the new version; the PIN is in the body and nowhere else', async () => {
    const t = setup();
    await t.loaded(1000, 3);
    const p = t.actions.save(KEY, 1250, 3, PIN);
    assert.equal(t.busy(SETTING_SAVE_BUSY), true);
    const c = t.take('PATCH', PATH);
    assert.equal(c.raw, JSON.stringify({ value: 1250, expectedVersion: 3, pin: PIN }));
    assert.equal(c.search, '');
    c.resolve(json(200, { setting: commission(1250, 4, { updatedBy: 'u_admin_a' }) }));
    assert.deepEqual(await p, { kind: 'saved' });
    assert.deepEqual(t.said, [{ kind: 'success', text: 'The operator commission is saved: 12.5% (1250 basis points). Version 4.' }]);
    const list = settingsStateOf(t.store.get()).list;
    assert.deepEqual(list.map((r) => [r.key, r.value, r.version]), [[KEY, 1250, 4], ['auto_draw_interval_ms', 4000, 0]]);
    assert.equal(JSON.stringify(list).includes('u_admin_a'), false, 'who changed it is not kept');
    assert.equal(t.busy(SETTING_SAVE_BUSY), false);
    await settle(20);
    assert.equal(t.sent.length, 1, 'one request, nothing after it');
    t.noPin();
  });

  test('a first value: expectedVersion 0', async () => {
    const t = setup();
    await t.loaded(null, 0);
    const p = t.actions.save(KEY, 0, 0, PIN);
    const c = t.take('PATCH', PATH);
    assert.deepEqual(c.body, { value: 0, expectedVersion: 0, pin: PIN });
    c.resolve(json(200, { setting: commission(0, 1) }));
    assert.deepEqual(await p, { kind: 'saved' });
    assert.equal(t.said[0].text, 'The operator commission is saved: 0% (0 basis points). Version 1.');
  });

  test('one save at a time: a second one while the first runs is not sent', async () => {
    const t = setup();
    await t.loaded();
    const first = t.actions.save(KEY, 1250, 3, PIN);
    assert.deepEqual(await t.actions.save(KEY, 1300, 3, PIN), { kind: 'busy' });
    assert.equal(t.sent.length, 1);
    t.take('PATCH', PATH).resolve(json(200, { setting: commission(1250, 4) }));
    assert.deepEqual(await first, { kind: 'saved' });
  });

  test('signed out: nothing is sent', async () => {
    const t = setup();
    t.store.set({ sessionStatus: 'signed_out' });
    assert.deepEqual(await t.actions.save(KEY, 1250, 3, PIN), { kind: 'stale' });
    assert.equal(t.sent.length, 0);
  });
});

describe('definite refusals: nothing was saved; the words; nothing is sent again', () => {
  const cases = [
    ['pin_rejected', () => refuse(new PinServiceError('pin_rejected', 'wrong PIN')), `Not saved: the PIN is wrong. ${LIMIT_TEXT}`],
    ['pin_locked (14 min 1 s)', () => refuse(new PinLockedError(14 * 60000 + 1000)), 'Not saved: too many wrong PINs. PIN use is locked for about 15 minutes (until 12:14).'],
    ['pin_not_set', () => refuse(new PinServiceError('pin_not_set', 'no PIN is set: set one first')), 'Not saved: this account has no PIN. Set one on the Account tab first.'],
    ['pin_required', () => forbidden('pin_required', 'Enter your PIN to do this'), 'Not saved: enter your PIN.'],
    ['503 pin_check_unavailable (the limiter)', () => refuse(new PinAttemptsUnavailableError()), 'Not saved: PIN checks are unavailable right now. Try again shortly.'],
    ['main_admin_required', () => forbidden('main_admin_required', 'Only a main admin may do this'), 'Not saved: only the main admin can change settings.'],
    ['value out_of_range', () => refuse(new SettingInputError('value', 'out_of_range', 'operator_commission_bp must be a whole number from 0 to 5000')), 'Not saved: the value is outside the allowed range.'],
    ['value not_an_integer', () => refuse(new SettingInputError('value', 'not_an_integer', 'operator_commission_bp must be a whole number from 0 to 5000')), 'Not saved: the value is outside the allowed range.'],
    ['expectedVersion invalid', () => refuse(new SettingInputError('expectedVersion', 'invalid', 'expectedVersion must be the version shown (0 when never approved)')), 'Not saved: reload the settings and try again.'],
    ['key unknown', () => refuse(new SettingInputError('key', 'unknown', 'setting must be one of: operator_commission_bp, auto_draw_interval_ms')), 'Not saved: setting must be one of: operator_commission_bp, auto_draw_interval_ms'],
    ['unknown_field', () => refuse(new RequestInputError(400, 'unknown_field', 'the body has a field this request does not accept', 'x')), 'Not saved: the body has a field this request does not accept'],
    ['invalid_parameter', () => refuse(new RequestInputError(400, 'invalid_parameter', 'key must be 1 to 64 characters: letters, digits, _ . : -', 'key')), 'Not saved: key must be 1 to 64 characters: letters, digits, _ . : -'],
  ];
  for (const [name, answer, words] of cases) {
    test(name, async () => {
      const t = setup();
      await t.loaded();
      const before = JSON.stringify(settingsStateOf(t.store.get()));
      const p = t.actions.save(KEY, 1250, 3, PIN);
      t.take('PATCH', PATH).resolve(answer());
      assert.deepEqual(await p, { kind: 'refused' });
      assert.equal(t.said.length, 1);
      assert.equal(t.said[0].kind, 'error');
      if (typeof words === 'string') assert.equal(t.said[0].text, words);
      else assert.match(t.said[0].text, words);
      assert.equal(JSON.stringify(settingsStateOf(t.store.get())), before, 'the list is unchanged');
      await settle(20);
      assert.equal(t.sent.length, 1, 'nothing sent again, nothing reloaded');
      assert.equal(t.busy(SETTING_SAVE_BUSY), false);
      t.noPin();
    });
  }

  test('not_operator signs out; a 401 is the session ending: neither says anything here', async () => {
    const t = setup();
    let p = t.actions.save(KEY, 1250, 3, PIN);
    t.take('PATCH', PATH).resolve(forbidden('not_operator', 'This account is not a physical bingo operator'));
    assert.deepEqual(await p, { kind: 'stale' });
    assert.equal(t.notAllowedCount(), 1);
    p = t.actions.save(KEY, 1250, 3, PIN);
    t.take('PATCH', PATH).resolve(json(401, { error: 'Session expired' }));
    assert.deepEqual(await p, { kind: 'stale' });
    assert.deepEqual(t.said, []);
    assert.equal(t.sent.length, 2);
  });

  test('saveRefusalMessage reads only safe details; a setting it does not know is named by its key', () => {
    const err = Object.assign(new Error('x'), { code: 'invalid_input', details: { field: 'pin', value: PIN } });
    assert.equal(saveRefusalMessage(err, NOW, 'Africa/Addis_Ababa'), 'Not saved: x');
    assert.equal(saveRefusalMessage({}, NOW, undefined), 'Not saved: Something went wrong.');
    assert.equal(settingName('auto_draw_interval_ms'), 'The automatic draw interval');
    assert.equal(settingName('later_key'), 'The setting later_key');
  });
});

describe('409 version_conflict: this request was not saved; the latest settings are loaded once', () => {
  test('reloaded (GET, no PIN); the new value and version are named; the PATCH is not sent again', async () => {
    const t = setup();
    await t.loaded(1000, 3);
    const p = t.actions.save(KEY, 1250, 3, PIN);
    t.take('PATCH', PATH).resolve(refuse(new SettingsServiceError('version_conflict', 'operator_commission_bp was changed meanwhile: reload and try again')));
    await settle();
    const g = t.take('GET', '/settings');
    assert.equal(g.body, undefined);
    g.resolve(LIST(1100, 4));
    assert.deepEqual(await p, { kind: 'conflict' });
    assert.deepEqual(t.said, [{ kind: 'error', text: 'Not saved: the operator commission was changed meanwhile. Now 11% (1100 basis points) (version 4). Check it and save again.' }]);
    assert.equal(settingsStateOf(t.store.get()).list[0].version, 4, 'the next save uses the new version');
    await settle(20);
    assert.deepEqual(t.sent.map((c) => c.method), ['PATCH', 'GET']);
    assert.equal(t.busy(SETTING_SAVE_BUSY), false);
    assert.equal(t.busy(SETTINGS_BUSY), false);
    t.noPin();
  });

  test('the reload fails: still not saved, and the page says to reload', async () => {
    const t = setup();
    await t.loaded(1000, 3);
    const p = t.actions.save(KEY, 1250, 3, PIN);
    t.take('PATCH', PATH).resolve(refuse(new SettingsServiceError('version_conflict', 'changed meanwhile')));
    await settle();
    t.take('GET', '/settings').reject(new TypeError('fetch failed'));
    assert.deepEqual(await p, { kind: 'conflict' });
    assert.deepEqual(t.said, [{ kind: 'error', text: 'Not saved: the operator commission was changed meanwhile. Reload the settings, check it and save again.' }]);
    await settle(20);
    assert.equal(t.sent.length, 2);
  });
});

describe('an answer that never arrived: reloaded once and compared; nothing is sent again', () => {
  const answers = {
    'lost connection': (c) => c.reject(new TypeError('fetch failed')),
    '500 internal_error': (c) => c.resolve(json(500, { error: 'Internal server error', code: 'internal_error' })),
    '503 without a code (the fresh online check)': (c) => c.resolve(json(503, { error: 'Authentication service unavailable' }, { 'Retry-After': '5' })),
    '503 database_unavailable': (c) => c.resolve(json(503, { error: 'Database unavailable', code: 'database_unavailable' }, { 'Retry-After': '5' })),
    '502 without a body': (c) => c.resolve(new Response('', { status: 502 })),
    'an unreadable success': (c) => c.resolve(json(200, { setting: { ...commission(1250, 4), version: 'four' } })),
  };
  for (const [name, answer] of Object.entries(answers)) {
    test(`${name}: the setting matches the value submitted, one version later: neutral words, never "you saved it"`, async () => {
      const t = setup();
      await t.loaded(1000, 3);
      const p = t.actions.save(KEY, 1250, 3, PIN);
      answer(t.take('PATCH', PATH));
      await settle();
      t.take('GET', '/settings').resolve(LIST(1250, 4));
      assert.deepEqual(await p, { kind: 'matches' });
      assert.deepEqual(t.said, [{ kind: 'info', text: 'The setting now matches the value you submitted. Latest version: 4.' }]);
      assert.doesNotMatch(t.said[0].text, /saved|you changed|your change/i);
      await settle(30);
      assert.deepEqual(t.sent.map((c) => c.method), ['PATCH', 'GET'], 'never sent again');
      assert.equal(t.busy(SETTING_SAVE_BUSY), false);
      t.noPin();
    });
  }

  test('unchanged (the same version): not saved; nothing is sent again by itself', async () => {
    const t = setup();
    await t.loaded(1000, 3);
    const p = t.actions.save(KEY, 1250, 3, PIN);
    t.take('PATCH', PATH).reject(new TypeError('fetch failed'));
    await settle();
    t.take('GET', '/settings').resolve(LIST(1000, 3));
    assert.deepEqual(await p, { kind: 'not_saved' });
    assert.deepEqual(t.said, [{ kind: 'error', text: 'Not saved: the operator commission is unchanged (version 3). Nothing is sent again by itself.' }]);
    await settle(30);
    assert.equal(t.sent.length, 2);
  });

  test('another value one version later: changed meanwhile, named; not claimed as this request', async () => {
    const t = setup();
    await t.loaded(1000, 3);
    const p = t.actions.save(KEY, 1250, 3, PIN);
    t.take('PATCH', PATH).reject(new TypeError('fetch failed'));
    await settle();
    t.take('GET', '/settings').resolve(LIST(1300, 4));
    assert.deepEqual(await p, { kind: 'differs' });
    assert.deepEqual(t.said, [{ kind: 'error', text: 'The operator commission was changed meanwhile: now 13% (1300 basis points) (version 4). Check it before saving again.' }]);
  });

  test('the value submitted but two versions later: changed meanwhile, not "matches"', async () => {
    const t = setup();
    await t.loaded(1000, 3);
    const p = t.actions.save(KEY, 1250, 3, PIN);
    t.take('PATCH', PATH).reject(new TypeError('fetch failed'));
    await settle();
    t.take('GET', '/settings').resolve(LIST(1250, 5));
    assert.deepEqual(await p, { kind: 'differs' });
    assert.match(t.said[0].text, /^The operator commission was changed meanwhile: now 12\.5% \(1250 basis points\) \(version 5\)\./);
  });

  test('the reload fails too: may or may not; only Reload settings, on a click', async () => {
    const t = setup();
    await t.loaded(1000, 3);
    const p = t.actions.save(KEY, 1250, 3, PIN);
    t.take('PATCH', PATH).reject(new TypeError('fetch failed'));
    await settle();
    t.take('GET', '/settings').resolve(json(500, { error: 'Internal server error', code: 'internal_error' }));
    assert.deepEqual(await p, { kind: 'uncertain' });
    assert.deepEqual(t.said, [{ kind: 'error', text: 'The operator commission may or may not have been saved: the answer did not arrive and the settings could not be loaded. Nothing is sent again. Use Reload settings to check.' }]);
    await settle(30);
    assert.equal(t.sent.length, 2, 'no further request by itself');
    assert.equal(t.busy(SETTING_SAVE_BUSY), false);
    assert.equal(t.busy(SETTINGS_BUSY), false);
  });

  test('a timeout', async () => {
    const t = setup({ timeoutMs: 30 });
    await t.loaded(1000, 3);
    const p = t.actions.save(KEY, 1250, 3, PIN);
    const end = Date.now() + 2000;
    while (!t.pending.some((c) => c.method === 'GET') && Date.now() < end) await new Promise((r) => setTimeout(r, 1)); // the PATCH times out
    t.take('GET', '/settings').resolve(LIST(1000, 3)); // the reload, answered at once
    assert.deepEqual(await p, { kind: 'not_saved' });
    assert.equal(t.sent.filter((c) => c.method === 'PATCH').length, 1);
  });
});

describe('a reset or another session drops every late answer', () => {
  test('sign-out during a save (store reset and api epoch): stale, nothing said, the next session untouched', async () => {
    const t = setup();
    await t.loaded();
    const p = t.actions.save(KEY, 1250, 3, PIN);
    t.session.end();
    t.store.reset();
    assert.deepEqual(await p, { kind: 'stale' });
    assert.deepEqual(t.said, []);
    assert.deepEqual(t.store.get().busy, {});
    assert.equal(t.store.get().settings, null);
  });

  test('a store reset alone (the ticket) drops a late success of an old account: no message, no list for account B', async () => {
    const t = setup();
    await t.loaded();
    const p = t.actions.save(KEY, 1250, 3, PIN);
    const c = t.take('PATCH', PATH);
    t.store.reset(); // the api epoch is not moved: only the store ticket protects here
    t.store.set({ sessionStatus: 'signed_in', sessionInfo: INFO('u_admin_b'), overview: OVERVIEW });
    const before = JSON.stringify(t.store.get());
    c.resolve(json(200, { setting: commission(1250, 4) }));
    assert.deepEqual(await p, { kind: 'stale' });
    assert.deepEqual(t.said, []);
    assert.equal(JSON.stringify(t.store.get()), before, "account B's state unchanged");
  });

  test('a late answer of an old save does not release the lock of a newer save: a third save is still refused', async () => {
    const t = setup();
    await t.loaded();
    const old = t.actions.save(KEY, 1250, 3, PIN);
    const oldCall = t.take('PATCH', PATH);
    t.store.reset(); // the api epoch is not moved: only the store ticket protects here
    t.store.set({ sessionStatus: 'signed_in', sessionInfo: INFO('u_admin_b'), overview: OVERVIEW });
    const newer = t.actions.save(KEY, 1300, 3, PIN);
    assert.equal(t.busy(SETTING_SAVE_BUSY), true);
    oldCall.resolve(json(200, { setting: commission(1250, 4) }));
    assert.deepEqual(await old, { kind: 'stale' });
    assert.equal(t.busy(SETTING_SAVE_BUSY), true, 'the newer save still holds the lock');
    assert.deepEqual(await t.actions.save(KEY, 1400, 3, PIN), { kind: 'busy' });
    assert.equal(t.sent.length, 2, 'no third request');
    t.take('PATCH', PATH).resolve(json(200, { setting: commission(1300, 4) }));
    assert.deepEqual(await newer, { kind: 'saved' });
    assert.equal(t.busy(SETTING_SAVE_BUSY), false);
  });

  test('a late conflict or lost answer after a reset: no reload, no message in the next session', async () => {
    for (const answer of [(c) => c.resolve(refuse(new SettingsServiceError('version_conflict', 'changed'))), (c) => c.reject(new TypeError('fetch failed'))]) {
      const t = setup();
      await t.loaded();
      const p = t.actions.save(KEY, 1250, 3, PIN);
      const c = t.take('PATCH', PATH);
      t.store.reset();
      t.store.set({ sessionStatus: 'signed_in', sessionInfo: INFO('u_admin_b'), overview: OVERVIEW });
      answer(c);
      assert.deepEqual(await p, { kind: 'stale' });
      await settle(20);
      assert.deepEqual(t.said, []);
      assert.equal(t.sent.length, 1, 'no reload for the old account');
    }
  });

  test('a reset during the reload of a conflict or a lost answer: stale, nothing said, nothing kept', async () => {
    for (const answer of [(c) => c.resolve(refuse(new SettingsServiceError('version_conflict', 'changed'))), (c) => c.reject(new TypeError('fetch failed'))]) {
      const t = setup();
      await t.loaded();
      const p = t.actions.save(KEY, 1250, 3, PIN);
      answer(t.take('PATCH', PATH));
      await settle();
      const g = t.take('GET', '/settings');
      t.store.reset();
      t.store.set({ sessionStatus: 'signed_in', sessionInfo: INFO('u_admin_b'), overview: OVERVIEW });
      g.resolve(LIST(1250, 4));
      assert.deepEqual(await p, { kind: 'stale' });
      assert.deepEqual(t.said, []);
      assert.equal(t.store.get().settings, null, "the old account's list is not kept for account B");
      assert.deepEqual(t.store.get().busy, {});
    }
  });

  test('another session (api epoch) drops a late answer before it is read', async () => {
    const t = setup();
    await t.loaded();
    const p = t.actions.save(KEY, 1250, 3, PIN);
    const c = t.take('PATCH', PATH);
    t.session.end();
    c.resolve(json(200, { setting: commission(1250, 4) }));
    assert.deepEqual(await p, { kind: 'stale' });
    assert.deepEqual(t.said, []);
  });
});
