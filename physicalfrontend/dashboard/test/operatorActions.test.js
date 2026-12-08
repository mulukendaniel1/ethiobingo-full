// Stage S3e-4: operatorActions.js through the real api.js (frozen) and the real store, against a fetch the test answers by hand.
// Refusals are the backend's own: its error classes turned into responses by src/http/errors.ts, so every status, code and safe
// detail is the backend's. The exact request of all four operations; one change at a time; no PIN in the store, a message, a URL
// or another request; each refusal's words; 403 not_operator signs out, 409 not_operator does not; 403 pin_not_set after a reset
// reads the own PIN status once and names whose PIN is missing; no reload after a PIN refusal or a local mistake; an add or a
// remove whose answer never arrived reads the list once and compares, never claiming this request made the change; a reset
// whose answer never arrived, or that answered pin_check_unavailable, is unconfirmed; nothing is ever sent again; a reset
// (store tickets) and another session (api.js epochs) drop every late answer; an older load answering first leaves the section
// loading, Reload operators disabled, until the newer one answers.
import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { createApi } from '../api.js';
import { createStore } from '../store.js';
import { OPERATORS_BUSY, OPERATOR_BUSY, makeOperatorActions, operatorRefusalMessage } from '../operatorActions.js';
import { CANNOT_MANAGE, ID_PROBLEM, OWN_ACCOUNT } from '../operatorRules.js';
import { LIMIT_TEXT } from '../pinRules.js';
import { buildOperatorSection } from '../operatorView.js';
import { all, byRole, fakeDocument } from './fakeDom.js';

const BACKEND = new URL('../../../physicalbackend/src/', import.meta.url);
const { errorResponse, forbidden } = await import(new URL('http/errors.ts', BACKEND).href);
const { OperatorServiceError } = await import(new URL('services/operatorService.ts', BACKEND).href);
const { PinLockedError, PinServiceError } = await import(new URL('services/pinService.ts', BACKEND).href);
const { PinAttemptsUnavailableError } = await import(new URL('lib/pinAttempts.ts', BACKEND).href);
const { RequestInputError } = await import(new URL('http/request.ts', BACKEND).href);
const { actionsFor } = await import(new URL('domain/permissions.ts', BACKEND).href);

const QUIET_LOG = { error() {} };
const refuse = (e) => errorResponse(e, QUIET_LOG);
const json = (status, body, headers = {}) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json', ...headers } });
const settle = async (n = 10) => { for (let i = 0; i < n; i += 1) await new Promise((r) => setImmediate(r)); };

const NOW = Date.UTC(2026, 10, 20, 9, 0, 0); // 12:00 in Addis Ababa
const PIN = '482915';
const ADMIN = (userId = 'u_admin') => ({ userId, isMainAdmin: true, role: 'main_admin', actions: [...actionsFor('main_admin')], pinSet: true });
const OPERATOR = () => ({ userId: 'u_op', isMainAdmin: false, role: 'operator', actions: [...actionsFor('operator')], pinSet: true });
const ENTRY = (userId, addedBy = 'u_admin', addedAt = '2026-11-20T08:00:00.000Z') => ({ userId, addedBy, addedAt });
const LIST = [ENTRY('u1'), ENTRY('u2', 'u_other_admin')];
const listed = (list) => json(200, { operators: list });
const overview = { overview: { day: { timeZone: 'Africa/Addis_Ababa' } } };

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
  store.set({ sessionStatus: 'signed_in', sessionInfo: o.info ?? ADMIN(), overview });
  if (o.list !== null) store.update((s) => ({ ...s, operators: { list: o.list ?? LIST } }));
  const said = [];
  let notAllowed = 0;
  const actions = makeOperatorActions({ api, store, say: (kind, text) => said.push({ kind, text }), notAllowed: () => { notAllowed += 1; }, now: () => NOW });
  const take = (method, path) => {
    const i = pending.findIndex((p) => p.method === method && p.path === path);
    assert.ok(i >= 0, `a pending ${method} ${path}; pending: ${pending.map((p) => `${p.method} ${p.path}`).join(', ')}`);
    return pending.splice(i, 1)[0];
  };
  const isChange = (c) => c.method === 'POST' && c.path.startsWith('/operators');
  /** The PIN only in the change bodies: not in the store, a message, a URL or a read. */
  const noPin = () => {
    const seen = JSON.stringify(store.get()) + JSON.stringify(said) + sent.map((c) => c.path + c.search).join() + JSON.stringify(sent.filter((c) => !isChange(c)).map((c) => c.body ?? null));
    assert.equal(seen.includes(PIN), false, 'the PIN is kept or shown');
  };
  const keys = () => sent.map((c) => `${c.method} ${c.path}`);
  return { session, store, actions, said, sent, pending, take, noPin, keys, busy: () => store.get().busy[OPERATOR_BUSY] === true, notAllowedCount: () => notAllowed };
}

describe('GET /operators', () => {
  test('read only (no body); the list kept in the store as returned; loading shown meanwhile', async () => {
    const t = setup({ list: null });
    const p = t.actions.load();
    assert.equal(t.store.get().busy[OPERATORS_BUSY], true);
    const g = t.take('GET', '/operators');
    assert.equal(g.body, undefined);
    g.resolve(listed(LIST));
    assert.deepEqual(await p, { kind: 'done', list: LIST });
    assert.deepEqual(t.store.get().operators, { list: LIST });
    assert.equal(t.store.get().busy[OPERATORS_BUSY], undefined);
    assert.deepEqual(t.said, []);
  });

  test('open() loads for the main admin; an operator sends nothing at all', async () => {
    const a = setup({ list: null });
    const p = a.actions.open();
    a.take('GET', '/operators').resolve(listed([]));
    await p;
    assert.deepEqual(a.store.get().operators, { list: [] });
    const o = setup({ info: OPERATOR(), list: null });
    await o.actions.open();
    assert.deepEqual(await o.actions.load(), { kind: 'stale' });
    assert.deepEqual(await o.actions.add('u7', PIN), { kind: 'stale' });
    assert.deepEqual(await o.actions.remove('u1', PIN), { kind: 'stale' });
    assert.deepEqual(await o.actions.resetPin('u1', PIN), { kind: 'stale' });
    assert.deepEqual(o.sent, []);
  });

  test('a failed load is said; 403 not_operator signs out and says nothing; 403 main_admin_required is said', async () => {
    const t = setup({ list: null });
    let p = t.actions.load();
    t.take('GET', '/operators').resolve(json(503, { error: 'Authentication service unavailable' }, { 'Retry-After': '5' }));
    assert.deepEqual(await p, { kind: 'failed' });
    assert.deepEqual(t.said, [{ kind: 'error', text: 'Operators: Authentication service unavailable' }]);
    p = t.actions.load();
    t.take('GET', '/operators').resolve(forbidden('not_operator', 'This account is not a physical bingo operator'));
    await p;
    assert.equal(t.notAllowedCount(), 1);
    assert.equal(t.said.length, 1);
    p = t.actions.load();
    t.take('GET', '/operators').resolve(forbidden('main_admin_required', 'Only a main admin may do this'));
    await p;
    assert.deepEqual(t.said[1], { kind: 'error', text: 'Operators: Only a main admin may do this' });
    assert.equal(t.store.get().operators, null);
  });

  test('a late answer of an older load never replaces a newer one; after a store reset none is kept', async () => {
    const t = setup({ list: null });
    const first = t.actions.load();
    const second = t.actions.load();
    const [a, b] = [t.take('GET', '/operators'), t.take('GET', '/operators')];
    b.resolve(listed([ENTRY('u_new')]));
    assert.equal((await second).kind, 'done');
    a.resolve(listed([ENTRY('u_old')]));
    assert.deepEqual(await first, { kind: 'stale' });
    assert.deepEqual(t.store.get().operators, { list: [ENTRY('u_new')] });
    const third = t.actions.load();
    t.store.reset();
    t.store.set({ sessionStatus: 'signed_in', sessionInfo: ADMIN() });
    t.take('GET', '/operators').resolve(listed([ENTRY('u_late')]));
    assert.deepEqual(await third, { kind: 'stale' });
    assert.equal(t.store.get().operators, null);
  });

  test('an older load answering first, on the section: still loading and Reload operators disabled until the newer one answers; then its list', async () => {
    const t = setup({ list: null });
    const { doc } = fakeDocument();
    const sec = buildOperatorSection(doc, { onReload: () => t.actions.load(), onAdd: async () => ({ kind: 'busy' }), onRemove: async () => ({ kind: 'busy' }), onReset: async () => ({ kind: 'busy' }) });
    t.store.subscribe(sec.update);
    sec.update(t.store.get());
    const reload = byRole(sec.element, 'operators-reload');
    const loadLine = () => byRole(sec.element, 'operators-load').textContent;
    const ids = () => all(sec.element).filter((e) => e.getAttribute('data-role') === 'operator-id').map((e) => e.textContent);
    reload.dispatch('click'); // the older load
    assert.equal(reload.disabled, true);
    const second = t.actions.load(); // the newer one, while the older is still out
    const [older, newer] = [t.take('GET', '/operators'), t.take('GET', '/operators')];
    older.resolve(listed([ENTRY('u_old')]));
    await settle();
    assert.equal(t.store.get().busy[OPERATORS_BUSY], true, 'the older answer does not end the newer load');
    assert.equal(loadLine(), 'Loading operators…');
    assert.equal(reload.disabled, true, 'Reload operators stays disabled');
    assert.equal(sec.element.getAttribute('aria-busy'), 'true');
    assert.deepEqual(ids(), [], 'the older list is not shown');
    newer.resolve(listed([ENTRY('u_new')]));
    assert.equal((await second).kind, 'done');
    await settle();
    assert.equal(t.store.get().busy[OPERATORS_BUSY], undefined);
    assert.equal(loadLine(), '');
    assert.equal(reload.disabled, false, 'Reload operators enabled again');
    assert.equal(sec.element.getAttribute('aria-busy'), 'false');
    assert.deepEqual(ids(), ['u_new'], 'the newer list is shown');
    assert.equal(t.sent.length, 2, 'nothing sent again');
  });
});

describe('the exact change requests', () => {
  test('POST /operators { userId, pin }: the id trimmed; 201 says added and loads the list once; the PIN in the body only', async () => {
    const t = setup();
    const p = t.actions.add('  u7  ', PIN);
    assert.equal(t.busy(), true, 'the change lock is held');
    const c = t.take('POST', '/operators');
    assert.equal(c.raw, JSON.stringify({ userId: 'u7', pin: PIN }));
    c.resolve(json(201, { added: true }));
    assert.deepEqual(await p, { kind: 'changed_ok' });
    assert.deepEqual(t.said, [{ kind: 'success', text: 'u7 added as an operator.' }]);
    assert.equal(t.busy(), false);
    t.take('GET', '/operators').resolve(listed([...LIST, ENTRY('u7')]));
    await settle(20);
    assert.deepEqual(t.keys(), ['POST /operators', 'GET /operators'], 'one reload; nothing sent again');
    assert.deepEqual(t.store.get().operators.list.map((o) => o.userId), ['u1', 'u2', 'u7']);
    t.noPin();
  });

  test('POST /operators/u1/remove { pin }: 200 says removed and loads the list once', async () => {
    const t = setup();
    const p = t.actions.remove('u1', PIN);
    const c = t.take('POST', '/operators/u1/remove');
    assert.equal(c.raw, JSON.stringify({ pin: PIN }));
    c.resolve(json(200, { removed: true }));
    assert.deepEqual(await p, { kind: 'changed_ok' });
    assert.deepEqual(t.said, [{ kind: 'success', text: 'u1 removed. They can no longer use the physical bingo dashboard.' }]);
    t.take('GET', '/operators').resolve(listed([ENTRY('u2', 'u_other_admin')]));
    await settle(20);
    assert.deepEqual(t.keys(), ['POST /operators/u1/remove', 'GET /operators']);
    t.noPin();
  });

  test('POST /operators/u2/pin-reset { pin }: 200 says reset; the list is not loaded (a reset does not change it)', async () => {
    const t = setup();
    const p = t.actions.resetPin('u2', PIN);
    const c = t.take('POST', '/operators/u2/pin-reset');
    assert.equal(c.raw, JSON.stringify({ pin: PIN }));
    c.resolve(json(200, { reset: true }));
    assert.deepEqual(await p, { kind: 'changed_ok' });
    assert.deepEqual(t.said, [{ kind: 'success', text: 'The PIN of u2 was reset. They set a new PIN before their next protected action.' }]);
    await settle(20);
    assert.deepEqual(t.keys(), ['POST /operators/u2/pin-reset']);
    t.noPin();
  });

  test('ids with _ and - go into the path as they are', async () => {
    const t = setup({ list: [ENTRY('op_A-1')] });
    const p = t.actions.remove('op_A-1', PIN);
    t.take('POST', '/operators/op_A-1/remove').resolve(json(200, { removed: true }));
    await p;
  });
});

describe('local mistakes: nothing is sent', () => {
  test('add: an empty id, inner whitespace, . or :, 65 characters', async () => {
    const t = setup();
    for (const [typed, code] of [['', 'empty'], ['   ', 'empty'], ['u 7', 'invalid'], ['a.b', 'invalid'], ['svc:1', 'invalid'], ['x'.repeat(65), 'invalid']]) {
      assert.deepEqual(await t.actions.add(typed, PIN), { kind: 'invalid' });
      assert.deepEqual(t.said.at(-1), { kind: 'error', text: ID_PROBLEM[code] });
    }
    assert.deepEqual(t.sent, []);
  });

  test('remove and reset: an id the page cannot send, and the current admin\'s own account', async () => {
    const t = setup({ list: [ENTRY('a.b'), ENTRY('u_admin', 'u_other_admin')] });
    for (const go of [() => t.actions.remove('a.b', PIN), () => t.actions.resetPin('svc:1', PIN)]) {
      assert.deepEqual(await go(), { kind: 'invalid' });
      assert.deepEqual(t.said.at(-1), { kind: 'error', text: CANNOT_MANAGE });
    }
    for (const go of [() => t.actions.remove('u_admin', PIN), () => t.actions.resetPin('u_admin', PIN)]) {
      assert.deepEqual(await go(), { kind: 'invalid' });
      assert.deepEqual(t.said.at(-1), { kind: 'error', text: OWN_ACCOUNT });
    }
    assert.deepEqual(t.sent, []);
  });

  test('signed out: nothing is sent', async () => {
    const t = setup();
    t.store.set({ sessionStatus: 'signed_out' });
    assert.deepEqual(await t.actions.add('u7', PIN), { kind: 'stale' });
    assert.deepEqual(await t.actions.load(), { kind: 'stale' });
    assert.deepEqual(t.sent, []);
  });
});

describe('one change at a time', () => {
  test('a second add, remove or reset while one runs is refused and sends nothing; a load may still run', async () => {
    const t = setup();
    const p = t.actions.add('u7', PIN);
    assert.deepEqual(await t.actions.add('u7', PIN), { kind: 'busy' });
    assert.deepEqual(await t.actions.remove('u1', PIN), { kind: 'busy' });
    assert.deepEqual(await t.actions.resetPin('u1', PIN), { kind: 'busy' });
    const l = t.actions.load();
    t.take('GET', '/operators').resolve(listed(LIST));
    assert.equal((await l).kind, 'done');
    t.take('POST', '/operators').resolve(json(201, { added: true }));
    await p;
    t.take('GET', '/operators').resolve(listed(LIST));
    await settle(20);
    assert.deepEqual(t.keys(), ['POST /operators', 'GET /operators', 'GET /operators']);
  });

  test('the lock is released after a refusal too, and the next change can be sent', async () => {
    const t = setup();
    const p = t.actions.remove('u1', PIN);
    t.take('POST', '/operators/u1/remove').resolve(refuse(new PinServiceError('pin_rejected', 'wrong PIN')));
    await p;
    assert.equal(t.busy(), false);
    const q = t.actions.remove('u1', PIN);
    t.take('POST', '/operators/u1/remove').resolve(json(200, { removed: true }));
    assert.deepEqual(await q, { kind: 'changed_ok' });
  });
});

describe('definite refusals: nothing was changed', () => {
  const pinRefusals = {
    'pin_rejected': [() => new PinServiceError('pin_rejected', 'wrong PIN'), (n) => `${n}: the PIN is wrong. ${LIMIT_TEXT}`],
    'pin_locked': [() => new PinLockedError(15 * 60_000), (n) => `${n}: too many wrong PINs. PIN use is locked for about 15 minutes (until 12:15).`],
    'pin_required (403, before any attempt)': [null, (n) => `${n}: enter your PIN.`],
  };
  const ops = {
    add: { go: (t) => t.actions.add('u7', PIN), path: '/operators', not: 'Not added' },
    remove: { go: (t) => t.actions.remove('u1', PIN), path: '/operators/u1/remove', not: 'Not removed' },
    reset: { go: (t) => t.actions.resetPin('u1', PIN), path: '/operators/u1/pin-reset', not: 'PIN not reset' },
  };
  for (const [opName, op] of Object.entries(ops)) {
    for (const [name, [make, words]] of Object.entries(pinRefusals)) {
      test(`${opName}: ${name}: said; no reload, no other read; the lock released`, async () => {
        const t = setup();
        const p = op.go(t);
        const c = t.take('POST', op.path);
        c.resolve(make === null ? forbidden('pin_required', 'Enter your PIN to do this') : refuse(make()));
        assert.deepEqual(await p, { kind: 'refused' });
        assert.deepEqual(t.said, [{ kind: 'error', text: words(op.not) }]);
        await settle(20);
        assert.deepEqual(t.keys(), [`POST ${op.path}`]);
        assert.equal(t.busy(), false);
        t.noPin();
      });
    }
  }

  for (const opName of ['add', 'remove']) {
    test(`${opName}: 403 pin_not_set is this account's own PIN (no target PIN is involved); 503 pin_check_unavailable is before any work`, async () => {
      const t = setup();
      const op = ops[opName];
      let p = op.go(t);
      t.take('POST', op.path).resolve(refuse(new PinServiceError('pin_not_set', 'no PIN is set: set one first')));
      assert.deepEqual(await p, { kind: 'refused' });
      assert.deepEqual(t.said.at(-1), { kind: 'error', text: `${op.not}: this account has no PIN. Set one on the Account tab first.` });
      p = op.go(t);
      t.take('POST', op.path).resolve(refuse(new PinAttemptsUnavailableError()));
      assert.deepEqual(await p, { kind: 'refused' });
      assert.deepEqual(t.said.at(-1), { kind: 'error', text: `${op.not}: PIN checks are unavailable right now. Try again shortly.` });
      await settle(20);
      assert.deepEqual(t.keys(), [`POST ${op.path}`, `POST ${op.path}`], 'no reload, no read, nothing sent again');
    });
  }

  test('409 already_operator: said, the list loaded once, no sign-out', async () => {
    const t = setup();
    const p = t.actions.add('u1', PIN);
    t.take('POST', '/operators').resolve(refuse(new OperatorServiceError('already_operator', 'u1 is already an operator')));
    assert.deepEqual(await p, { kind: 'changed' });
    assert.deepEqual(t.said, [{ kind: 'error', text: 'Not added: u1 is already an operator.' }]);
    t.take('GET', '/operators').resolve(listed(LIST));
    await settle(20);
    assert.equal(t.notAllowedCount(), 0);
  });

  test('409 not_operator (the account to remove is not on the allowlist): said, the list loaded once, NO sign-out', async () => {
    const t = setup();
    const p = t.actions.remove('u1', PIN);
    const r = refuse(new OperatorServiceError('not_operator', 'u1 is not an operator'));
    assert.equal(r.status, 409);
    t.take('POST', '/operators/u1/remove').resolve(r);
    assert.deepEqual(await p, { kind: 'changed' });
    assert.deepEqual(t.said, [{ kind: 'error', text: 'Not removed: u1 is not an operator.' }]);
    t.take('GET', '/operators').resolve(listed([ENTRY('u2')]));
    await settle(20);
    assert.equal(t.notAllowedCount(), 0);
  });

  test('403 not_operator (this account is not on the allowlist): signed out, nothing said, no reload', async () => {
    for (const go of [(t) => t.actions.add('u7', PIN), (t) => t.actions.remove('u1', PIN), (t) => t.actions.resetPin('u1', PIN)]) {
      const t = setup();
      const p = go(t);
      t.pending[0].resolve(forbidden('not_operator', 'This account is not a physical bingo operator'));
      t.pending.splice(0, 1);
      assert.deepEqual(await p, { kind: 'stale' });
      assert.equal(t.notAllowedCount(), 1);
      assert.deepEqual(t.said, []);
      await settle(20);
      assert.equal(t.sent.length, 1);
      assert.equal(t.busy(), false);
    }
  });

  test('403 main_admin_required: said, no reload', async () => {
    const t = setup();
    const p = t.actions.add('u7', PIN);
    t.take('POST', '/operators').resolve(forbidden('main_admin_required', 'Only a main admin may do this'));
    assert.deepEqual(await p, { kind: 'refused' });
    assert.deepEqual(t.said, [{ kind: 'error', text: 'Not added: only a main admin may manage operators.' }]);
    await settle(20);
    assert.equal(t.sent.length, 1);
  });

  test('400 invalid_parameter and unknown_field: said in the page\'s words', async () => {
    const t = setup();
    let p = t.actions.add('u7', PIN);
    t.take('POST', '/operators').resolve(refuse(new RequestInputError(400, 'invalid_parameter', 'userId must be 1 to 64 characters', 'userId')));
    await p;
    p = t.actions.add('u7', PIN);
    t.take('POST', '/operators').resolve(refuse(new RequestInputError(400, 'unknown_field', 'the body has a field this request does not accept', 'x')));
    await p;
    assert.deepEqual(t.said.map((s) => s.text), ['Not added: the user id is not valid.', 'Not added: the server refused the request (unknown_field).']);
  });
});

describe('a reset refused with 403 pin_not_set: whose PIN is missing is read once (GET /session)', () => {
  const sessionOf = (pinSet) => json(200, { ...ADMIN(), pinSet });
  test('this account has a PIN: the account to reset has none (none set, or already reset)', async () => {
    const t = setup();
    const p = t.actions.resetPin('u1', PIN);
    t.take('POST', '/operators/u1/pin-reset').resolve(refuse(new PinServiceError('pin_not_set', 'u1 has no PIN to reset')));
    await settle();
    const g = t.take('GET', '/session');
    assert.equal(g.body, undefined, 'read only: no body, no PIN');
    g.resolve(sessionOf(true));
    assert.deepEqual(await p, { kind: 'refused' });
    assert.deepEqual(t.said, [{ kind: 'error', text: 'PIN not reset: u1 has no PIN to reset (none was set, or it was already reset).' }]);
    await settle(20);
    assert.deepEqual(t.keys(), ['POST /operators/u1/pin-reset', 'GET /session'], 'no list load, nothing sent again');
    assert.equal(t.store.get().sessionInfo.pinSet, true, 'sessionInfo is not replaced');
    t.noPin();
  });

  test('this account has no PIN: that is said', async () => {
    const t = setup();
    const p = t.actions.resetPin('u1', PIN);
    t.take('POST', '/operators/u1/pin-reset').resolve(refuse(new PinServiceError('pin_not_set', 'no PIN is set: set one first')));
    await settle();
    t.take('GET', '/session').resolve(sessionOf(false));
    await p;
    assert.deepEqual(t.said, [{ kind: 'error', text: 'PIN not reset: this account has no PIN. Set one on the Account tab first.' }]);
  });

  test('the status cannot be read: both are named, neither is claimed', async () => {
    const t = setup();
    const p = t.actions.resetPin('u1', PIN);
    t.take('POST', '/operators/u1/pin-reset').resolve(refuse(new PinServiceError('pin_not_set', 'x')));
    await settle();
    t.take('GET', '/session').reject(new TypeError('fetch failed'));
    assert.deepEqual(await p, { kind: 'refused' });
    assert.match(t.said[0].text, /either on this account or on u1; this account's PIN status could not be read/);
  });

  test('the read answers 403 not_operator: signed out, nothing said', async () => {
    const t = setup();
    const p = t.actions.resetPin('u1', PIN);
    t.take('POST', '/operators/u1/pin-reset').resolve(refuse(new PinServiceError('pin_not_set', 'x')));
    await settle();
    t.take('GET', '/session').resolve(forbidden('not_operator', 'This account is not a physical bingo operator'));
    assert.deepEqual(await p, { kind: 'stale' });
    assert.equal(t.notAllowedCount(), 1);
    assert.deepEqual(t.said, []);
  });
});

describe('a reset whose outcome is not known: unconfirmed, never claimed; nothing is read or sent again', () => {
  const answers = {
    '503 pin_check_unavailable (attempts.clear failed after the commit, or the limiter before the check)': (c) => c.resolve(refuse(new PinAttemptsUnavailableError())),
    'lost connection': (c) => c.reject(new TypeError('fetch failed')),
    '500 internal_error': (c) => c.resolve(json(500, { error: 'Internal server error', code: 'internal_error' })),
    '503 without a code (the fresh online check)': (c) => c.resolve(json(503, { error: 'Authentication service unavailable' }, { 'Retry-After': '5' })),
    '503 database_unavailable': (c) => c.resolve(json(503, { error: 'Database unavailable', code: 'database_unavailable' }, { 'Retry-After': '5' })),
    'an unreadable success': (c) => c.resolve(json(200, { reset: 'yes' })),
  };
  for (const [name, answer] of Object.entries(answers)) {
    test(name, async () => {
      const t = setup();
      const p = t.actions.resetPin('u1', PIN);
      answer(t.take('POST', '/operators/u1/pin-reset'));
      assert.deepEqual(await p, { kind: 'uncertain' });
      assert.deepEqual(t.said, [{ kind: 'error', text: 'The PIN reset of u1 could not be confirmed: it may or may not have been made. Nothing is sent again. Before resetting again, check with u1: if they have already set a new PIN, another reset would remove it.' }]);
      assert.doesNotMatch(t.said[0].text, /was reset\.|not reset:/);
      await settle(30);
      assert.deepEqual(t.keys(), ['POST /operators/u1/pin-reset'], 'never sent again; nothing read');
      assert.equal(t.busy(), false);
      t.noPin();
    });
  }

  test('a timeout', async () => {
    const t = setup({ timeoutMs: 20 });
    const p = t.actions.resetPin('u1', PIN);
    assert.deepEqual(await p, { kind: 'uncertain' });
    assert.equal(t.sent.length, 1);
  });
});

describe('an add or a remove whose outcome is not known: the list is read once and compared; nothing is sent again', () => {
  const answers = {
    'lost connection': (c) => c.reject(new TypeError('fetch failed')),
    '500 internal_error': (c) => c.resolve(json(500, { error: 'Internal server error', code: 'internal_error' })),
    '503 without a code': (c) => c.resolve(json(503, { error: 'Authentication service unavailable' }, { 'Retry-After': '5' })),
    '503 database_busy': (c) => c.resolve(json(503, { error: 'Database busy: try again', code: 'database_busy' }, { 'Retry-After': '1' })),
    'an unreadable success': (c) => c.resolve(json(201, { added: 1 })),
  };
  for (const [name, answer] of Object.entries(answers)) {
    test(`add, ${name}: listed: "is now an operator", never "you added"`, async () => {
      const t = setup();
      const p = t.actions.add('u7', PIN);
      answer(t.take('POST', '/operators'));
      await settle();
      t.take('GET', '/operators').resolve(listed([...LIST, ENTRY('u7')]));
      assert.deepEqual(await p, { kind: 'matches' });
      assert.deepEqual(t.said, [{ kind: 'info', text: 'u7 is now an operator.' }]);
      await settle(30);
      assert.deepEqual(t.keys(), ['POST /operators', 'GET /operators']);
      t.noPin();
    });
  }

  test('add: not listed: not an operator as of this check', async () => {
    const t = setup();
    const p = t.actions.add('u7', PIN);
    t.take('POST', '/operators').reject(new TypeError('fetch failed'));
    await settle();
    t.take('GET', '/operators').resolve(listed(LIST));
    assert.deepEqual(await p, { kind: 'not_done' });
    assert.deepEqual(t.said, [{ kind: 'error', text: 'u7 is not an operator as of this check. Nothing was sent again: check the list before trying again.' }]);
  });

  test('remove: gone from the list: no longer an operator; still listed: still an operator', async () => {
    let t = setup();
    let p = t.actions.remove('u1', PIN);
    t.take('POST', '/operators/u1/remove').reject(new TypeError('fetch failed'));
    await settle();
    t.take('GET', '/operators').resolve(listed([ENTRY('u2')]));
    assert.deepEqual(await p, { kind: 'matches' });
    assert.deepEqual(t.said, [{ kind: 'info', text: 'u1 is no longer an operator.' }]);
    t = setup();
    p = t.actions.remove('u1', PIN);
    t.take('POST', '/operators/u1/remove').resolve(json(500, { error: 'x', code: 'internal_error' }));
    await settle();
    t.take('GET', '/operators').resolve(listed(LIST));
    assert.deepEqual(await p, { kind: 'not_done' });
    assert.deepEqual(t.said, [{ kind: 'error', text: 'u1 is still an operator as of this check. Nothing was sent again: check the list before trying again.' }]);
  });

  test('the list cannot be read either: may or may not; nothing sent again', async () => {
    for (const [what, go, path] of [['added', (t) => t.actions.add('u7', PIN), '/operators'], ['removed', (t) => t.actions.remove('u1', PIN), '/operators/u1/remove']]) {
      const t = setup();
      const p = go(t);
      t.take('POST', path).reject(new TypeError('fetch failed'));
      await settle();
      t.take('GET', '/operators').reject(new TypeError('fetch failed'));
      assert.deepEqual(await p, { kind: 'uncertain' });
      assert.equal(t.said.length, 1, 'the failed load is not said on its own');
      assert.match(t.said[0].text, new RegExp(`^u\\d may or may not have been ${what}: the answer did not arrive and the list could not be read\\. Nothing is sent again\\.`));
      await settle(30);
      assert.equal(t.sent.length, 2);
    }
  });
});

describe('late answers: another session, a store reset', () => {
  test('another session while a change runs: its answer is dropped, nothing said, the lock released', async () => {
    const t = setup();
    const p = t.actions.add('u7', PIN);
    const c = t.take('POST', '/operators');
    t.session.end();
    c.resolve(json(201, { added: true }));
    assert.deepEqual(await p, { kind: 'stale' });
    assert.deepEqual(t.said, []);
    assert.equal(t.busy(), false);
    assert.equal(t.sent.length, 1);
  });

  test('a store reset (sign-out, expiry, another account): nothing said, no reload; the next account starts unlocked', async () => {
    for (const answer of [(c) => c.resolve(json(201, { added: true })), (c) => c.reject(new TypeError('fetch failed')), (c) => c.resolve(refuse(new PinServiceError('pin_rejected', 'wrong PIN')))]) {
      const t = setup();
      const p = t.actions.add('u7', PIN);
      const c = t.take('POST', '/operators');
      t.store.reset();
      t.store.set({ sessionStatus: 'signed_in', sessionInfo: ADMIN('u_admin_b') });
      answer(c);
      assert.deepEqual(await p, { kind: 'stale' });
      await settle(20);
      assert.deepEqual(t.said, []);
      assert.equal(t.sent.length, 1, 'no list load for the old change');
      assert.equal(t.busy(), false);
    }
  });

  test('a reset during the check of an uncertain add: nothing compared or said', async () => {
    const t = setup();
    const p = t.actions.add('u7', PIN);
    t.take('POST', '/operators').reject(new TypeError('fetch failed'));
    await settle();
    const g = t.take('GET', '/operators');
    t.store.reset();
    t.store.set({ sessionStatus: 'signed_in', sessionInfo: ADMIN() });
    g.resolve(listed([ENTRY('u7')]));
    assert.deepEqual(await p, { kind: 'stale' });
    assert.deepEqual(t.said, []);
    assert.equal(t.store.get().operators, null);
  });

  test('a reset during the own PIN read after pin_not_set: nothing said', async () => {
    const t = setup();
    const p = t.actions.resetPin('u1', PIN);
    t.take('POST', '/operators/u1/pin-reset').resolve(refuse(new PinServiceError('pin_not_set', 'x')));
    await settle();
    const g = t.take('GET', '/session');
    t.store.reset();
    g.resolve(json(200, { ...ADMIN(), pinSet: true }));
    assert.deepEqual(await p, { kind: 'stale' });
    assert.deepEqual(t.said, []);
  });
});

describe('operatorRefusalMessage', () => {
  test('the page\'s words; the backend message is not repeated', () => {
    const e = (code, status = 403, message = 'u7 server words') => Object.assign(new Error(message), { code, status, details: {} });
    assert.equal(operatorRefusalMessage(e('not_operator', 409), 'remove', 'u7', NOW, 'UTC'), 'Not removed: u7 is not an operator.');
    assert.equal(operatorRefusalMessage(e('already_operator', 409), 'add', 'u7', NOW, 'UTC'), 'Not added: u7 is already an operator.');
    assert.equal(operatorRefusalMessage(e('not_authorized'), 'reset', 'u7', NOW, 'UTC'), 'PIN not reset: only a main admin may manage operators.');
    assert.equal(operatorRefusalMessage(e('something_new', 418), 'add', 'u7', NOW, 'UTC'), 'Not added: the server refused the request (something_new).');
    assert.equal(operatorRefusalMessage({}, 'add', 'u7', NOW, 'UTC'), 'Not added: the server refused the request (unknown).');
    for (const c of ['not_operator', 'already_operator', 'something_new']) assert.doesNotMatch(operatorRefusalMessage(e(c, 409), 'add', 'u7', NOW, 'UTC'), /server words/);
  });
});
