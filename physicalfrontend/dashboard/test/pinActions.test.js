// Stage S3e-1: pinActions.js through the real api.js (frozen) and the real store, against a fetch the test answers by hand.
// Refusals are the backend's own: its error classes turned into responses by src/http/errors.ts, so every status, code, safe
// detail and Retry-After is the backend's. The exact bodies; one PIN request at a time; no PIN in the store or a message;
// each refusal's words and the status it shows; an answer that never arrived is never sent again; 503 pin_check_unavailable
// is definite; a reset (store tickets) and another session (api.js epochs) drop every late answer, for any account.
import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { createApi } from '../api.js';
import { createStore } from '../store.js';
import { PIN_BUSY, PIN_STATUS_BUSY, makePinActions, outcomeUnknown, refusalMessage } from '../pinActions.js';
import { LIMIT_TEXT } from '../pinRules.js';

const BACKEND = new URL('../../../physicalbackend/src/', import.meta.url);
const { errorResponse } = await import(new URL('http/errors.ts', BACKEND).href);
const { PinFormatError, PinLockedError, PinServiceError } = await import(new URL('services/pinService.ts', BACKEND).href);
const { PinAttemptsUnavailableError } = await import(new URL('lib/pinAttempts.ts', BACKEND).href);
const { RequestInputError } = await import(new URL('http/request.ts', BACKEND).href);

const QUIET_LOG = { error() {} };
const refuse = (e) => errorResponse(e, QUIET_LOG);
const json = (status, body, headers = {}) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json', ...headers } });
const settle = async (n = 10) => { for (let i = 0; i < n; i += 1) await new Promise((r) => setImmediate(r)); };

const NOW = Date.UTC(2026, 10, 20, 9, 0, 0); // 12:00 in Addis Ababa
const PIN_A = '482915';
const PIN_B = '730264';
const OVERVIEW = { overview: { generatedAt: 'x', day: { date: '2026-11-20', timeZone: 'Africa/Addis_Ababa', from: 'a', to: 'b' }, cartelas: { registered: 0, max: 400 }, liveRound: null, today: {} }, lastFive: [] };
const INFO = (userId = 'u_account_a') => ({ userId, isMainAdmin: false, role: 'operator', actions: ['dashboard.view', 'round.cancel'], pinSet: false });

// the backend's own refusals
const ALREADY = () => new PinServiceError('pin_already_set', 'a PIN is already set: change it with the current PIN');
const NOT_SET = () => new PinServiceError('pin_not_set', 'no PIN is set: set one first');
const REJECTED = () => new PinServiceError('pin_rejected', 'wrong PIN');
const MOVED = () => new PinServiceError('pin_changed_concurrently', 'the PIN was changed or reset meanwhile: nothing was changed');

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
    const call = { method: init.method, path: u.pathname, search: u.search, body: init.body === undefined ? undefined : JSON.parse(init.body), resolve, reject };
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
  const actions = makePinActions({ api, store, say: (kind, text) => said.push({ kind, text }), notAllowed: () => { notAllowed += 1; }, now: () => NOW });
  const take = (method, path) => {
    const i = pending.findIndex((p) => p.method === method && p.path === path);
    assert.ok(i >= 0, `a pending ${method} ${path}`);
    return pending.splice(i, 1)[0];
  };
  /** No PIN anywhere but the request bodies: not in the store, a message or a URL. */
  const noPin = () => {
    const seen = JSON.stringify(store.get()) + JSON.stringify(said) + sent.map((c) => c.path + c.search).join();
    for (const p of [PIN_A, PIN_B]) assert.equal(seen.includes(p), false, `${p} is kept or shown`);
  };
  return { api, session, store, actions, said, sent, pending, take, noPin, busy: (k) => store.get().busy[k] === true, notAllowedCount: () => notAllowed };
}
/** The store without its busy flags and messages. */
const rest = (s) => JSON.stringify({ ...s, busy: undefined, messages: undefined });

describe('GET /pin: the status, read only', () => {
  test('no body, no PIN; the status is returned and nothing is put in the store', async () => {
    const t = setup();
    const before = rest(t.store.get());
    const p = t.actions.loadStatus();
    assert.equal(t.busy(PIN_STATUS_BUSY), true);
    const c = t.take('GET', '/pin');
    assert.equal(c.body, undefined);
    c.resolve(json(200, { set: true }));
    assert.deepEqual(await p, { kind: 'done', set: true });
    assert.equal(t.busy(PIN_STATUS_BUSY), false);
    assert.equal(rest(t.store.get()), before, 'sessionInfo and every slot unchanged');
    assert.deepEqual(t.said, []);
  });

  test('a failure says so and returns failed; not_operator signs out quietly; an unreadable answer fails', async () => {
    const t = setup();
    let p = t.actions.loadStatus();
    t.take('GET', '/pin').resolve(json(503, { error: 'Database unavailable', code: 'database_unavailable' }, { 'Retry-After': '5' }));
    assert.deepEqual(await p, { kind: 'failed' });
    assert.deepEqual(t.said, [{ kind: 'error', text: 'PIN status: Database unavailable' }]);
    p = t.actions.loadStatus();
    t.take('GET', '/pin').resolve(json(200, { set: 'yes' }));
    assert.deepEqual(await p, { kind: 'failed' });
    p = t.actions.loadStatus();
    t.take('GET', '/pin').resolve(json(403, { error: 'not an operator', code: 'not_operator' }));
    assert.deepEqual(await p, { kind: 'failed' });
    assert.equal(t.notAllowedCount(), 1);
    assert.equal(t.said.length, 2, 'not_operator says nothing itself');
    assert.equal(t.sent.length, 3, 'nothing loaded again by itself');
  });

  test('a newer load makes the older one stale; only the newest releases the flag', async () => {
    const t = setup();
    const p1 = t.actions.loadStatus();
    const p2 = t.actions.loadStatus();
    const [c1, c2] = [t.take('GET', '/pin'), t.take('GET', '/pin')];
    c1.resolve(json(200, { set: false }));
    assert.deepEqual(await p1, { kind: 'stale' });
    assert.equal(t.busy(PIN_STATUS_BUSY), true, 'the newer load still runs');
    c2.resolve(json(200, { set: true }));
    assert.deepEqual(await p2, { kind: 'done', set: true });
    assert.equal(t.busy(PIN_STATUS_BUSY), false);
  });
});

describe('POST /pin and POST /pin/change: the exact requests', () => {
  test('set: POST /pin {newPin} only; 201 {set: true} is done; the PIN is in the body and nowhere else', async () => {
    const t = setup();
    const p = t.actions.setPin(PIN_A);
    assert.equal(t.busy(PIN_BUSY), true);
    t.noPin();
    const c = t.take('POST', '/pin');
    assert.deepEqual(c.body, { newPin: PIN_A });
    assert.equal(c.search, '');
    c.resolve(json(201, { set: true }));
    assert.deepEqual(await p, { kind: 'done', set: true });
    assert.deepEqual(t.said, [{ kind: 'success', text: 'Your PIN is set.' }]);
    assert.equal(t.busy(PIN_BUSY), false);
    t.noPin();
  });

  test('change: POST /pin/change {currentPin, newPin} only; 200 {changed: true} is done', async () => {
    const t = setup();
    const p = t.actions.changePin(PIN_A, PIN_B);
    const c = t.take('POST', '/pin/change');
    assert.deepEqual(c.body, { currentPin: PIN_A, newPin: PIN_B });
    assert.deepEqual(Object.keys(c.body), ['currentPin', 'newPin']);
    t.noPin();
    c.resolve(json(200, { changed: true }));
    assert.deepEqual(await p, { kind: 'done', set: true });
    assert.deepEqual(t.said, [{ kind: 'success', text: 'Your PIN is changed.' }]);
    t.noPin();
  });

  test('one PIN request at a time: a second one while the first runs is not sent', async () => {
    const t = setup();
    const p1 = t.actions.setPin(PIN_A);
    assert.deepEqual(await t.actions.changePin(PIN_A, PIN_B), { kind: 'busy' });
    assert.deepEqual(await t.actions.setPin(PIN_B), { kind: 'busy' });
    assert.equal(t.sent.length, 1);
    t.take('POST', '/pin').resolve(json(201, { set: true }));
    await p1;
    assert.equal(t.busy(PIN_BUSY), false);
  });

  test('signed out: nothing is sent', async () => {
    const t = setup();
    t.store.set({ sessionStatus: 'signed_out' });
    assert.deepEqual(await t.actions.setPin(PIN_A), { kind: 'stale' });
    assert.deepEqual(await t.actions.loadStatus(), { kind: 'stale' });
    assert.equal(t.sent.length, 0);
  });
});

describe('definite refusals: the words and the status they show', () => {
  const cases = [
    { name: 'set: invalid_pin (field pin, too_simple)', run: (a) => a.setPin(PIN_A), path: '/pin', answer: () => refuse(new PinFormatError('pin', 'too_simple')),
      outcome: { kind: 'refused' }, text: 'Set PIN: nothing was saved. The new PIN is too simple: avoid six identical digits, 123456 and 654321.' },
    { name: 'set: invalid_pin (wrong_length)', run: (a) => a.setPin(PIN_A), path: '/pin', answer: () => refuse(new PinFormatError('pin', 'wrong_length')),
      outcome: { kind: 'refused' }, text: 'Set PIN: nothing was saved. The new PIN must be exactly 6 digits.' },
    { name: 'set: pin_already_set', run: (a) => a.setPin(PIN_A), path: '/pin', answer: () => refuse(ALREADY()),
      outcome: { kind: 'refused', set: true }, text: 'A PIN is already set for this account. Use Change your PIN.' },
    { name: 'change: invalid_pin (field newPin)', run: (a) => a.changePin(PIN_A, PIN_B), path: '/pin/change', answer: () => refuse(new PinFormatError('newPin', 'not_digits')),
      outcome: { kind: 'refused' }, text: 'Change PIN: nothing was saved. The new PIN must be exactly 6 digits.' },
    { name: 'change: pin_not_set', run: (a) => a.changePin(PIN_A, PIN_B), path: '/pin/change', answer: () => refuse(NOT_SET()),
      outcome: { kind: 'refused', set: false }, text: 'No PIN is set for this account (a main admin may have reset it). Set a new one.' },
    { name: 'change: pin_rejected', run: (a) => a.changePin(PIN_A, PIN_B), path: '/pin/change', answer: () => refuse(REJECTED()),
      outcome: { kind: 'refused', set: true }, text: `The current PIN is wrong. Nothing was changed. ${LIMIT_TEXT}` },
    { name: 'change: pin_locked (Retry-After 841 s)', run: (a) => a.changePin(PIN_A, PIN_B), path: '/pin/change', answer: () => refuse(new PinLockedError(14 * 60000 + 1)),
      outcome: { kind: 'refused', set: true }, text: 'Too many wrong PINs. PIN use is locked for about 15 minutes (until 12:14). Nothing was changed.' },
    { name: 'change: 503 pin_check_unavailable (the limiter)', run: (a) => a.changePin(PIN_A, PIN_B), path: '/pin/change', answer: () => refuse(new PinAttemptsUnavailableError()),
      outcome: { kind: 'refused' }, text: 'PIN checks are unavailable right now. Nothing was changed. Try again shortly.' },
    { name: 'change: unknown_field', run: (a) => a.changePin(PIN_A, PIN_B), path: '/pin/change', answer: () => refuse(new RequestInputError(400, 'unknown_field', 'the body has a field this request does not accept', 'x')),
      outcome: { kind: 'refused' }, text: 'Change PIN: the body has a field this request does not accept' },
  ];
  for (const c of cases) {
    test(c.name, async () => {
      const t = setup();
      const p = c.run(t.actions);
      t.take('POST', c.path).resolve(c.answer());
      assert.deepEqual(await p, c.outcome);
      assert.deepEqual(t.said, [{ kind: 'error', text: c.text }]);
      assert.equal(t.busy(PIN_BUSY), false);
      await settle();
      assert.equal(t.sent.length, 1, 'nothing sent again');
      t.noPin();
    });
  }

  test('pin_changed_concurrently: nothing changed; the status is read again (GET /pin, no PIN), and it shows that', async () => {
    const t = setup();
    const p = t.actions.changePin(PIN_A, PIN_B);
    t.take('POST', '/pin/change').resolve(refuse(MOVED()));
    await settle();
    assert.equal(t.busy(PIN_BUSY), true, 'the lock is held until the status is known');
    const g = t.take('GET', '/pin');
    assert.equal(g.body, undefined);
    g.resolve(json(200, { set: false }));
    assert.deepEqual(await p, { kind: 'refused', set: false });
    assert.deepEqual(t.said, [{ kind: 'error', text: 'Your PIN was changed or reset meanwhile. Nothing was changed.' }]);
    assert.equal(t.busy(PIN_BUSY), false);
    assert.deepEqual(t.sent.map((c) => `${c.method} ${c.path}`), ['POST /pin/change', 'GET /pin']);
  });

  test('pin_changed_concurrently with a status that cannot be loaded: refused, status not known', async () => {
    const t = setup();
    const p = t.actions.changePin(PIN_A, PIN_B);
    t.take('POST', '/pin/change').resolve(refuse(MOVED()));
    await settle();
    t.take('GET', '/pin').resolve(json(500, { error: 'Internal server error', code: 'internal_error' }));
    assert.deepEqual(await p, { kind: 'refused' });
  });

  test('the attempts left are never named: the backend does not give them', async () => {
    const t = setup();
    for (let i = 0; i < 3; i += 1) {
      const p = t.actions.changePin(PIN_A, PIN_B);
      t.take('POST', '/pin/change').resolve(refuse(REJECTED()));
      await p;
    }
    for (const m of t.said) assert.doesNotMatch(m.text, /\b[0-46-9]\b|attempts? left:|remaining/i, m.text);
  });

  test('not_operator signs out; a 401 is the session ending: neither says anything here', async () => {
    const t = setup();
    let p = t.actions.setPin(PIN_A);
    t.take('POST', '/pin').resolve(json(403, { error: 'not an operator', code: 'not_operator' }));
    assert.deepEqual(await p, { kind: 'stale' });
    assert.equal(t.notAllowedCount(), 1);
    p = t.actions.changePin(PIN_A, PIN_B);
    t.take('POST', '/pin/change').resolve(json(401, { error: 'Session expired' }));
    assert.deepEqual(await p, { kind: 'stale' });
    assert.deepEqual(t.said, []);
    assert.equal(t.busy(PIN_BUSY), false);
  });
});

describe('an answer that never arrived: the outcome is unknown and nothing is sent again', () => {
  const SET_UNKNOWN = 'Your PIN may or may not have been saved: the answer did not arrive. Nothing is sent again. Use Check PIN status to find out.';
  const CHANGE_UNKNOWN = `Your PIN may or may not have been changed: the answer did not arrive. Nothing is sent again. Use the new PIN next time; if it is refused, the old one may still be valid. ${LIMIT_TEXT}`;
  const answers = {
    'lost connection': (c) => c.reject(new TypeError('fetch failed')),
    '500 internal_error': (c) => c.resolve(json(500, { error: 'Internal server error', code: 'internal_error' })),
    '503 database_unavailable': (c) => c.resolve(json(503, { error: 'Database unavailable', code: 'database_unavailable' }, { 'Retry-After': '5' })),
    '502 without a body': (c) => c.resolve(new Response('', { status: 502 })),
    'an unreadable success': (c) => c.resolve(json(201, { set: 'yes' })),
    'a success that is not JSON': (c) => c.resolve(new Response('ok', { status: 200 })),
  };
  for (const [name, answer] of Object.entries(answers)) {
    test(`set: ${name}`, async () => {
      const t = setup();
      const p = t.actions.setPin(PIN_A);
      answer(t.take('POST', '/pin'));
      assert.deepEqual(await p, { kind: 'uncertain' });
      assert.deepEqual(t.said, [{ kind: 'error', text: SET_UNKNOWN }]);
      await settle(30);
      assert.equal(t.sent.length, 1, 'never sent again, and no status read by itself');
      assert.equal(t.busy(PIN_BUSY), false);
      t.noPin();
    });
    test(`change: ${name}`, async () => {
      const t = setup();
      const p = t.actions.changePin(PIN_A, PIN_B);
      answer(t.take('POST', '/pin/change'));
      assert.deepEqual(await p, { kind: 'uncertain' });
      assert.deepEqual(t.said, [{ kind: 'error', text: CHANGE_UNKNOWN }]);
      await settle(30);
      assert.equal(t.sent.length, 1, 'never sent again: checking would spend an attempt');
      t.noPin();
    });
  }

  test('a timeout', async () => {
    const t = setup({ timeoutMs: 30 });
    const p = t.actions.setPin(PIN_A);
    assert.deepEqual(await p, { kind: 'uncertain' });
    assert.deepEqual(t.said, [{ kind: 'error', text: SET_UNKNOWN }]);
    await new Promise((r) => setTimeout(r, 60));
    assert.equal(t.sent.length, 1);
  });

  test('outcomeUnknown: 5xx and lost answers, except pin_check_unavailable, which is refused before any work', () => {
    const e = (status, code) => ({ status, code });
    assert.equal(outcomeUnknown(e(503, 'pin_check_unavailable')), false);
    assert.equal(outcomeUnknown(e(503, 'database_unavailable')), true);
    assert.equal(outcomeUnknown(e(500, 'internal_error')), true);
    assert.equal(outcomeUnknown(e(0, 'timeout')), true);
    assert.equal(outcomeUnknown(e(0, 'network')), true);
    assert.equal(outcomeUnknown(e(201, 'bad_response')), true);
    for (const c of ['pin_rejected', 'pin_locked', 'pin_not_set']) assert.equal(outcomeUnknown(e(403, c)), false, c);
    for (const c of ['pin_already_set', 'pin_changed_concurrently']) assert.equal(outcomeUnknown(e(409, c)), false, c);
    assert.equal(outcomeUnknown(e(400, 'invalid_pin')), false);
  });

  test('refusalMessage reads only safe details: an unknown reason is not echoed', () => {
    const err = Object.assign(new Error('x'), { code: 'invalid_pin', details: { field: 'pin', reason: 'something_new' } });
    assert.equal(refusalMessage(err, 'Set PIN', NOW, 'Africa/Addis_Ababa'), 'Set PIN: nothing was saved. The new PIN is not valid.');
    const proto = Object.assign(new Error('x'), { code: 'invalid_pin', details: { reason: 'toString' } });
    assert.equal(refusalMessage(proto, 'Set PIN', NOW, 'Africa/Addis_Ababa'), 'Set PIN: nothing was saved. The new PIN is not valid.');
    const lockNoTime = Object.assign(new Error('x'), { code: 'pin_locked', retryAfterMs: 0 });
    assert.equal(refusalMessage(lockNoTime, 'Change PIN', NOW, 'UTC'), 'Too many wrong PINs. PIN use is locked for a while. Try again later. Nothing was changed.');
  });
});

describe('a reset or another session drops every late answer', () => {
  test('sign-out during a set (store reset and api epoch): stale, nothing said, the next session untouched', async () => {
    const t = setup();
    const old = t.actions.setPin(PIN_A);
    const oldCall = t.take('POST', '/pin');
    t.session.end(); // what session.js does first
    t.store.reset();
    t.store.set({ sessionStatus: 'signed_in', sessionInfo: INFO('u_account_b'), overview: OVERVIEW });
    const mine = t.actions.setPin(PIN_B); // the next account's own request
    assert.equal(t.busy(PIN_BUSY), true);
    const before = rest(t.store.get());
    oldCall.resolve(json(201, { set: true }));
    assert.deepEqual(await old, { kind: 'stale' });
    assert.deepEqual(t.said, []);
    assert.equal(t.busy(PIN_BUSY), true, "the new session's lock is left alone");
    assert.equal(rest(t.store.get()), before);
    t.take('POST', '/pin').resolve(json(201, { set: true }));
    assert.deepEqual(await mine, { kind: 'done', set: true });
    assert.equal(t.busy(PIN_BUSY), false);
  });

  test('a store reset alone (the ticket) drops a late refusal of an old account in the next one', async () => {
    const t = setup();
    const old = t.actions.changePin(PIN_A, PIN_B);
    const oldCall = t.take('POST', '/pin/change');
    t.store.reset(); // the api epoch is not moved: only the store ticket protects here
    t.store.set({ sessionStatus: 'signed_in', sessionInfo: INFO('u_account_b'), overview: OVERVIEW });
    const before = JSON.stringify(t.store.get());
    oldCall.resolve(refuse(NOT_SET()));
    assert.deepEqual(await old, { kind: 'stale' });
    assert.deepEqual(t.said, [], 'no pin_not_set message for account B');
    assert.equal(JSON.stringify(t.store.get()), before, "account B's state unchanged");
    assert.equal(t.store.get().sessionInfo.userId, 'u_account_b');
  });

  test('a store reset alone (the ticket) drops a late success of an old account: no success message, no outcome', async () => {
    const t = setup();
    const old = t.actions.setPin(PIN_A);
    const oldCall = t.take('POST', '/pin');
    t.store.reset(); // the api epoch is not moved: only the store ticket protects here
    t.store.set({ sessionStatus: 'signed_in', sessionInfo: INFO('u_account_b'), overview: OVERVIEW });
    const before = JSON.stringify(t.store.get());
    oldCall.resolve(json(201, { set: true }));
    assert.deepEqual(await old, { kind: 'stale' });
    assert.deepEqual(t.said, [], 'no "Your PIN is set." for account B');
    assert.equal(JSON.stringify(t.store.get()), before, "account B's state unchanged");
  });

  test('a late lost answer after a reset: no "may or may not" message in the next session', async () => {
    const t = setup();
    const old = t.actions.setPin(PIN_A);
    const oldCall = t.take('POST', '/pin');
    t.store.reset();
    t.store.set({ sessionStatus: 'signed_in', sessionInfo: INFO('u_account_b'), overview: OVERVIEW });
    oldCall.reject(new TypeError('fetch failed'));
    assert.deepEqual(await old, { kind: 'stale' });
    assert.deepEqual(t.said, []);
  });

  test('a late status answer after a reset is stale; the status read of a concurrent change stops at the reset', async () => {
    const t = setup();
    const st = t.actions.loadStatus();
    const ch = t.actions.changePin(PIN_A, PIN_B);
    const g = t.take('GET', '/pin');
    t.take('POST', '/pin/change').resolve(refuse(MOVED()));
    await settle();
    t.store.reset();
    g.resolve(json(200, { set: true }));
    assert.deepEqual(await st, { kind: 'stale' });
    t.take('GET', '/pin').resolve(json(200, { set: true }));
    assert.deepEqual(await ch, { kind: 'stale' });
    assert.deepEqual(t.store.get().busy, {});
  });
});
