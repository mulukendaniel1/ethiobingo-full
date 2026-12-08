// Stage S3e-3: cancelActions.js through the real api.js (frozen) and the real store, against a fetch the test answers by hand.
// Refusals are the backend's own: its error classes turned into responses by src/http/errors.ts, so every status, code and safe
// detail is the backend's. The exact request; one cancel at a time, and never beside a round action (the shared round lock);
// no PIN or typed reason in the store or a message; each refusal's words; no reload after a PIN refusal or a local mistake;
// one reload, only while the stream is not live, after a success, a refusal that means the round may have changed, or an
// uncertain outcome; an answer that never arrived reads the round once and compares, never claiming this request cancelled it;
// nothing is ever sent again; a reset (store tickets) and another session (api.js epochs) drop every late answer.
import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { createApi } from '../api.js';
import { createStore } from '../store.js';
import { CANCEL_BUSY, cancelRefusalMessage, makeCancelActions } from '../cancelActions.js';
import { ROUND_BUSY, makeRoundActions } from '../roundActions.js';
import { LIMIT_TEXT } from '../pinRules.js';
import { REASON_PROBLEM } from '../cancelRules.js';

const BACKEND = new URL('../../../physicalbackend/src/', import.meta.url);
const { errorResponse, forbidden } = await import(new URL('http/errors.ts', BACKEND).href);
const { RoundInputError, RoundNotFoundError, RoundPermissionError, RoundTransitionError } = await import(new URL('services/roundService.ts', BACKEND).href);
const { PinLockedError, PinServiceError } = await import(new URL('services/pinService.ts', BACKEND).href);
const { PinAttemptsUnavailableError } = await import(new URL('lib/pinAttempts.ts', BACKEND).href);
const { RequestInputError } = await import(new URL('http/request.ts', BACKEND).href);

const QUIET_LOG = { error() {} };
const refuse = (e) => errorResponse(e, QUIET_LOG);
const json = (status, body, headers = {}) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json', ...headers } });
const settle = async (n = 10) => { for (let i = 0; i < n; i += 1) await new Promise((r) => setImmediate(r)); };

const NOW = Date.UTC(2026, 10, 20, 9, 0, 0); // 12:00 in Addis Ababa
const PIN = '482915';
const REASON = 'the price was set wrong';
const PATH = '/rounds/r_1/cancel';
const INFO = (userId = 'u_op_a', role = 'operator') => ({ userId, isMainAdmin: role === 'main_admin', role, actions: ['dashboard.view', 'round.start', 'round.pause', 'round.resume', 'round.cancel', 'draw.manual'], pinSet: true });

/** A round as the backend returns it (routes/rounds.ts roundDto). */
const round = (o = {}) => ({
  id: 'r_1', roundNumber: 7, state: 'selling', drawMode: 'manual-server', priceSantim: 1000, winnersBp: 8000, operatorBp: 2000, playerLimit: 100,
  orderCommitment: null, createdAt: '2026-11-20T08:00:00.000Z', createdBy: 'u_op_a', startedAt: null, endedAt: null, cancelReason: null, version: 1, ...o,
});
const CANCELLED = (reason = REASON) => round({ state: 'cancelled', endedAt: '2026-11-20T09:00:00.000Z', cancelReason: reason, version: 2 });
/** The overview as dashboard.js keeps it, with the live round. */
const overviewOf = (r) => ({
  overview: {
    generatedAt: 'x', day: { date: '2026-11-20', timeZone: 'Africa/Addis_Ababa', from: 'a', to: 'b' }, cartelas: { registered: 40, max: 400 },
    liveRound: r === null ? null : { round: r, drawCount: 0, remaining: 75, lastDraw: null, saleCount: 3, playerCount: 3, poolSantim: 3000 },
    today: {},
  },
  lastFive: [],
});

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
  store.set({ sessionStatus: 'signed_in', sessionInfo: o.info ?? INFO(), overview: overviewOf(o.round === undefined ? round() : o.round), connection: o.connection ?? 'reconnecting' });
  const said = [];
  let notAllowed = 0;
  let reloads = 0;
  const deps = { api, store, say: (kind, text) => said.push({ kind, text }), notAllowed: () => { notAllowed += 1; }, reloadOverview: () => { reloads += 1; return Promise.resolve(); } };
  const actions = makeCancelActions({ ...deps, now: () => NOW });
  const rounds = makeRoundActions(deps);
  const take = (method, path) => {
    const i = pending.findIndex((p) => p.method === method && p.path === path);
    assert.ok(i >= 0, `a pending ${method} ${path}`);
    return pending.splice(i, 1)[0];
  };
  /** No PIN anywhere but the cancel bodies; the typed reason in no message; not in the store or a URL either. */
  const noPin = () => {
    const seen = JSON.stringify(store.get()) + JSON.stringify(said) + sent.map((c) => c.path + c.search).join() + JSON.stringify(sent.filter((c) => c.path !== PATH).map((c) => c.body));
    assert.equal(seen.includes(PIN), false, 'the PIN is kept or shown');
    assert.equal(JSON.stringify(said).includes('price was set'), false, 'the typed reason is said');
    assert.equal(JSON.stringify(store.get()).includes('price was set'), false, 'the typed reason is kept');
  };
  return { api, session, store, actions, rounds, said, sent, pending, take, noPin, busy: () => store.get().busy[ROUND_BUSY] === true, notAllowedCount: () => notAllowed, reloads: () => reloads };
}

describe('POST /rounds/:id/cancel: the exact request', () => {
  test('{ reason, pin } only, in that order, the reason trimmed; 200 is cancelled; one reload while the stream is not live; the PIN is in the body and nowhere else', async () => {
    const t = setup();
    const p = t.actions.cancel('r_1', 7, `  ${REASON}  `, PIN);
    assert.equal(t.busy(), true, 'the round lock is held');
    const c = t.take('POST', PATH);
    assert.equal(c.raw, JSON.stringify({ reason: REASON, pin: PIN }));
    assert.deepEqual(Object.keys(c.body), ['reason', 'pin']);
    c.resolve(json(200, { round: CANCELLED() }));
    assert.deepEqual(await p, { kind: 'cancelled' });
    assert.deepEqual(t.said, [{ kind: 'success', text: 'Round 7 cancelled.' }]);
    assert.equal(t.reloads(), 1);
    assert.equal(t.busy(), false);
    await settle(20);
    assert.equal(t.sent.length, 1, 'nothing sent again');
    t.noPin();
  });

  test('while the stream is live its round.cancelled event reloads the page: no reload here', async () => {
    const t = setup({ connection: 'live' });
    const p = t.actions.cancel('r_1', 7, REASON, PIN);
    t.take('POST', PATH).resolve(json(200, { round: CANCELLED() }));
    assert.deepEqual(await p, { kind: 'cancelled' });
    assert.equal(t.reloads(), 0);
  });

  test('every status that is not live reloads once: connecting, reconnecting, stopped, blocked, no stream', async () => {
    for (const connection of ['connecting', 'reconnecting', 'stopped', 'blocked', 'no_session', 'closed']) {
      const t = setup({ connection });
      const p = t.actions.cancel('r_1', 7, REASON, PIN);
      t.take('POST', PATH).resolve(json(200, { round: CANCELLED() }));
      await p;
      assert.equal(t.reloads(), 1, connection);
    }
  });

  test('a local mistake sends nothing and reloads nothing: the reason as the backend checks it', async () => {
    const t = setup();
    for (const [reason, code] of [['', 'empty'], ['   ', 'empty'], ['a\u0000b', 'invalid'], ['\u{1F600}'.repeat(501), 'too_long']]) {
      assert.deepEqual(await t.actions.cancel('r_1', 7, reason, PIN), { kind: 'invalid' });
      assert.equal(t.said.at(-1)?.text, REASON_PROBLEM[code]);
    }
    assert.equal(t.sent.length, 0);
    assert.equal(t.reloads(), 0);
    assert.equal(t.busy(), false);
    assert.deepEqual((await (async () => { const p = t.actions.cancel('r_1', 7, '\u{1F600}'.repeat(500), PIN); t.take('POST', PATH).resolve(json(200, { round: CANCELLED('\u{1F600}'.repeat(500)) })); return p; })()), { kind: 'cancelled' });
  });

  test('the round is no longer the live round, or there is none: nothing is sent', async () => {
    const t = setup({ round: round({ id: 'r_2', roundNumber: 8 }) });
    assert.deepEqual(await t.actions.cancel('r_1', 7, REASON, PIN), { kind: 'gone' });
    assert.deepEqual(t.said, [{ kind: 'error', text: 'Not cancelled: round 7 is no longer the live round.' }]);
    const u = setup({ round: null });
    assert.deepEqual(await u.actions.cancel('r_1', 7, REASON, PIN), { kind: 'gone' });
    assert.equal(t.sent.length + u.sent.length, 0);
    assert.equal(t.reloads() + u.reloads(), 0);
  });

  test('signed out: nothing is sent', async () => {
    const t = setup();
    t.store.set({ sessionStatus: 'signed_out' });
    assert.deepEqual(await t.actions.cancel('r_1', 7, REASON, PIN), { kind: 'stale' });
    assert.equal(t.sent.length, 0);
  });

  test('one cancel at a time: a second one while the first runs is not sent', async () => {
    const t = setup();
    const p = t.actions.cancel('r_1', 7, REASON, PIN);
    assert.deepEqual(await t.actions.cancel('r_1', 7, REASON, PIN), { kind: 'busy' });
    assert.equal(t.sent.length, 1);
    t.take('POST', PATH).resolve(json(200, { round: CANCELLED() }));
    assert.deepEqual(await p, { kind: 'cancelled' });
  });
});

describe('the round lock: a cancel and a round action never run together', () => {
  test('while a round action runs, a cancel is not sent', async () => {
    const t = setup();
    const start = t.rounds.command('start');
    assert.equal(t.busy(), true);
    assert.deepEqual(await t.actions.cancel('r_1', 7, REASON, PIN), { kind: 'busy' });
    assert.deepEqual(t.sent.map((c) => c.path), ['/rounds/r_1/start']);
    t.take('POST', '/rounds/r_1/start').resolve(json(200, { round: round({ state: 'drawing', version: 2 }) }));
    assert.equal(await start, true);
    assert.equal(t.busy(), false, "the round action's own ticket released it");
  });

  test('while a cancel runs, no round action is sent; afterwards they work again', async () => {
    const t = setup();
    const p = t.actions.cancel('r_1', 7, REASON, PIN);
    assert.equal(await t.rounds.command('start'), false);
    assert.equal(await t.rounds.command('pause'), false);
    assert.equal(await t.rounds.create('manual-server'), false);
    assert.equal(await t.rounds.nextBall(), false);
    assert.deepEqual(t.sent.map((c) => c.path), [PATH]);
    t.take('POST', PATH).resolve(refuse(new PinServiceError('pin_rejected', 'wrong PIN')));
    assert.deepEqual(await p, { kind: 'refused' });
    assert.equal(t.busy(), false);
    const start = t.rounds.command('start');
    t.take('POST', '/rounds/r_1/start').resolve(json(200, { round: round({ state: 'drawing', version: 2 }) }));
    assert.equal(await start, true);
  });

  test("the cancel has its own ticket key: a newer cancel ticket never takes a round action's place", () => {
    assert.equal(CANCEL_BUSY, 'round-cancel');
    assert.notEqual(CANCEL_BUSY, ROUND_BUSY);
  });
});

describe('definite refusals: not cancelled; the words; nothing is sent again', () => {
  // No reload: the round and the right to cancel it are what they were (a PIN refusal, a body the backend refused).
  const still = [
    ['pin_rejected', () => refuse(new PinServiceError('pin_rejected', 'wrong PIN')), `Not cancelled: the PIN is wrong. ${LIMIT_TEXT}`],
    ['pin_locked (14 min 1 s)', () => refuse(new PinLockedError(14 * 60000 + 1000)), 'Not cancelled: too many wrong PINs. PIN use is locked for about 15 minutes (until 12:14).'],
    ['pin_not_set', () => refuse(new PinServiceError('pin_not_set', 'no PIN is set: set one first')), 'Not cancelled: this account has no PIN. Set one on the Account tab first.'],
    ['pin_required', () => forbidden('pin_required', 'Enter your PIN to do this'), 'Not cancelled: enter your PIN.'],
    ['503 pin_check_unavailable (the limiter)', () => refuse(new PinAttemptsUnavailableError()), 'Not cancelled: PIN checks are unavailable right now. Try again shortly.'],
    ['reason empty', () => refuse(new RoundInputError('reason', 'empty', 'a cancel reason is required')), `Not cancelled: ${REASON_PROBLEM.empty}`],
    ['reason too_long', () => refuse(new RoundInputError('reason', 'too_long', 'a cancel reason is at most 500 characters')), `Not cancelled: ${REASON_PROBLEM.too_long}`],
    ['reason invalid (NUL)', () => refuse(new RoundInputError('reason', 'invalid', 'a cancel reason cannot contain a NUL character')), `Not cancelled: ${REASON_PROBLEM.invalid}`],
    ['roundId invalid', () => refuse(new RoundInputError('roundId', 'invalid', 'round id must be 1 to 64 characters: letters, digits, _ . : -')), 'Not cancelled: round id must be 1 to 64 characters: letters, digits, _ . : -'],
    ['unknown_field', () => refuse(new RequestInputError(400, 'unknown_field', 'the body has a field this request does not accept', 'x')), 'Not cancelled: the body has a field this request does not accept'],
  ];
  for (const [name, answer, words] of still) {
    test(`${name}: no reload`, async () => {
      const t = setup();
      const before = JSON.stringify(t.store.get().overview);
      const p = t.actions.cancel('r_1', 7, REASON, PIN);
      t.take('POST', PATH).resolve(answer());
      assert.deepEqual(await p, { kind: 'refused' });
      assert.deepEqual(t.said, [{ kind: 'error', text: words }]);
      assert.equal(JSON.stringify(t.store.get().overview), before);
      await settle(20);
      assert.equal(t.sent.length, 1, 'nothing sent again, nothing read');
      assert.equal(t.reloads(), 0, 'no reload');
      assert.equal(t.busy(), false);
      t.noPin();
    });
  }

  // The round, or the right to cancel it, may have changed: the page is brought up to date once.
  const changed = [
    ['403 main_admin_required (the route, on the state it read)', () => forbidden('main_admin_required', 'Only a main admin may do this'), 'Not cancelled: drawing has started, so only a main admin may cancel now.'],
    ['403 permission_denied main_admin_required (the locked row)', () => refuse(new RoundPermissionError('main_admin_required', 'drawing')), 'Not cancelled: drawing has started, so only a main admin may cancel now.'],
    ['403 not_authorized (already cancelled)', () => forbidden('not_authorized', 'You are not allowed to do this'), 'Not cancelled: this round can no longer be cancelled (it is already cancelled or finished).'],
    ['403 permission_denied not_authorized (cancelled first by another)', () => refuse(new RoundPermissionError('not_authorized', 'cancelled')), 'Not cancelled: this round can no longer be cancelled (it is already cancelled or finished).'],
    ['404 round_not_found', () => refuse(new RoundNotFoundError('r_1')), 'Not cancelled: the round no longer exists.'],
    ['409 transition_refused', () => refuse(new RoundTransitionError('invalid_transition', 'cancelled', 'cancel', 'cannot cancel a cancelled round')), 'Not cancelled: cannot cancel a cancelled round'],
  ];
  for (const [name, answer, words] of changed) {
    test(`${name}: one reload while the stream is not live, none while it is live`, async () => {
      const t = setup();
      const p = t.actions.cancel('r_1', 7, REASON, PIN);
      t.take('POST', PATH).resolve(answer());
      assert.deepEqual(await p, { kind: 'changed' });
      assert.deepEqual(t.said, [{ kind: 'error', text: words }]);
      assert.equal(t.reloads(), 1);
      await settle(20);
      assert.equal(t.sent.length, 1, 'nothing sent again');
      assert.equal(t.busy(), false);
      t.noPin();
      const u = setup({ connection: 'live' });
      const q = u.actions.cancel('r_1', 7, REASON, PIN);
      u.take('POST', PATH).resolve(answer());
      assert.deepEqual(await q, { kind: 'changed' });
      assert.equal(u.reloads(), 0);
    });
  }

  test('not_operator signs out; a 401 is the session ending: neither says or reloads anything here', async () => {
    const t = setup();
    let p = t.actions.cancel('r_1', 7, REASON, PIN);
    t.take('POST', PATH).resolve(forbidden('not_operator', 'This account is not a physical bingo operator'));
    assert.deepEqual(await p, { kind: 'stale' });
    assert.equal(t.notAllowedCount(), 1);
    p = t.actions.cancel('r_1', 7, REASON, PIN);
    t.take('POST', PATH).resolve(json(401, { error: 'Session expired' }));
    assert.deepEqual(await p, { kind: 'stale' });
    assert.deepEqual(t.said, []);
    assert.equal(t.reloads(), 0);
    assert.equal(t.sent.length, 2);
  });

  test('cancelRefusalMessage reads only safe details', () => {
    const e = Object.assign(new Error('x'), { code: 'permission_denied', details: { reason: 'main_admin_required', pin: PIN } });
    assert.equal(cancelRefusalMessage(e, NOW, 'Africa/Addis_Ababa'), 'Not cancelled: drawing has started, so only a main admin may cancel now.');
    assert.equal(cancelRefusalMessage(Object.assign(new Error(''), { code: 'something_new' }), NOW, 'UTC'), 'Not cancelled: Something went wrong.');
    assert.equal(cancelRefusalMessage({ code: 'invalid_input', details: { field: 'reason', reason: 'weird' } }, NOW, 'UTC'), 'Not cancelled: Something went wrong.');
  });
});

describe('an answer that never arrived: the round is read once and compared; nothing is sent again', () => {
  const answers = {
    'lost connection': (c) => c.reject(new TypeError('fetch failed')),
    '500 internal_error': (c) => c.resolve(json(500, { error: 'Internal server error', code: 'internal_error' })),
    '503 without a code (the fresh online check)': (c) => c.resolve(json(503, { error: 'Authentication service unavailable' }, { 'Retry-After': '5' })),
    '503 database_unavailable': (c) => c.resolve(json(503, { error: 'Database unavailable', code: 'database_unavailable' }, { 'Retry-After': '5' })),
    '502 without a body': (c) => c.resolve(new Response('', { status: 502 })),
    'an unreadable success': (c) => c.resolve(json(200, { round: { ...CANCELLED(), version: 'two' } })),
  };
  for (const [name, answer] of Object.entries(answers)) {
    test(`${name}: cancelled with the reason submitted: neutral words, never "you cancelled it"`, async () => {
      const t = setup();
      const p = t.actions.cancel('r_1', 7, `  ${REASON} `, PIN);
      answer(t.take('POST', PATH));
      await settle();
      const g = t.take('GET', '/rounds/r_1');
      assert.equal(g.body, undefined, 'read only: no body, no PIN');
      g.resolve(json(200, { round: CANCELLED() }));
      assert.deepEqual(await p, { kind: 'matches' });
      assert.deepEqual(t.said, [{ kind: 'info', text: 'Round 7 is now cancelled with the reason you submitted.' }]);
      assert.doesNotMatch(t.said[0].text, /you cancelled|your cancel|cancelled by you/i);
      await settle(30);
      assert.deepEqual(t.sent.map((c) => `${c.method} ${c.path}`), [`POST ${PATH}`, 'GET /rounds/r_1'], 'never sent again');
      assert.equal(t.reloads(), 1);
      assert.equal(t.busy(), false);
      t.noPin();
    });
  }

  test('cancelled with another reason: cancelled meanwhile by another request', async () => {
    const t = setup();
    const p = t.actions.cancel('r_1', 7, REASON, PIN);
    t.take('POST', PATH).reject(new TypeError('fetch failed'));
    await settle();
    t.take('GET', '/rounds/r_1').resolve(json(200, { round: CANCELLED('the hall closed early') }));
    assert.deepEqual(await p, { kind: 'other_reason' });
    assert.deepEqual(t.said, [{ kind: 'info', text: 'Round 7 was cancelled meanwhile by another request.' }]);
    assert.equal(JSON.stringify(t.said).includes('hall closed'), false, "another account's reason is not shown");
  });

  test('not cancelled: still selling, or drawing, as of the check; nothing is sent again by itself', async () => {
    for (const [state, words] of [['selling', 'selling cartelas'], ['drawing', 'drawing'], ['paused', 'paused']]) {
      const t = setup();
      const p = t.actions.cancel('r_1', 7, REASON, PIN);
      t.take('POST', PATH).reject(new TypeError('fetch failed'));
      await settle();
      t.take('GET', '/rounds/r_1').resolve(json(200, { round: round({ state }) }));
      assert.deepEqual(await p, { kind: 'not_cancelled' });
      assert.deepEqual(t.said, [{ kind: 'error', text: `Round 7 is still ${words} as of this check. Nothing was sent again: check the board before trying again.` }]);
      await settle(30);
      assert.equal(t.sent.length, 2);
      assert.equal(t.reloads(), 1);
    }
  });

  test('the check fails too: may or may not; nothing sent again; one reload while the stream is not live', async () => {
    const t = setup();
    const p = t.actions.cancel('r_1', 7, REASON, PIN);
    t.take('POST', PATH).reject(new TypeError('fetch failed'));
    await settle();
    t.take('GET', '/rounds/r_1').reject(new TypeError('fetch failed'));
    assert.deepEqual(await p, { kind: 'uncertain' });
    assert.deepEqual(t.said, [{ kind: 'error', text: 'Round 7 may or may not have been cancelled: the answer did not arrive and the round could not be read. Nothing is sent again. Use Reload the board, then check before trying again.' }]);
    await settle(30);
    assert.equal(t.sent.length, 2);
    assert.equal(t.reloads(), 1);
    assert.equal(t.busy(), false);
  });

  test('while the stream is live: the check, then no reload here', async () => {
    const t = setup({ connection: 'live' });
    const p = t.actions.cancel('r_1', 7, REASON, PIN);
    t.take('POST', PATH).reject(new TypeError('fetch failed'));
    await settle();
    t.take('GET', '/rounds/r_1').resolve(json(200, { round: CANCELLED() }));
    assert.deepEqual(await p, { kind: 'matches' });
    assert.equal(t.reloads(), 0);
  });

  test('the check says not_operator: signed out, nothing more said', async () => {
    const t = setup();
    const p = t.actions.cancel('r_1', 7, REASON, PIN);
    t.take('POST', PATH).reject(new TypeError('fetch failed'));
    await settle();
    t.take('GET', '/rounds/r_1').resolve(forbidden('not_operator', 'This account is not a physical bingo operator'));
    assert.deepEqual(await p, { kind: 'stale' });
    assert.equal(t.notAllowedCount(), 1);
    assert.deepEqual(t.said, []);
  });

  test('a timeout', async () => {
    const t = setup({ timeoutMs: 30 });
    const p = t.actions.cancel('r_1', 7, REASON, PIN);
    const end = Date.now() + 2000;
    while (!t.pending.some((c) => c.method === 'GET') && Date.now() < end) await new Promise((r) => setTimeout(r, 1)); // the cancel times out
    t.take('GET', '/rounds/r_1').resolve(json(200, { round: round() }));
    assert.deepEqual(await p, { kind: 'not_cancelled' });
    assert.equal(t.sent.filter((c) => c.method === 'POST').length, 1);
  });
});

describe('a reset or another session drops every late answer', () => {
  test('sign-out during a cancel (store reset and api epoch): stale, nothing said or reloaded', async () => {
    const t = setup();
    const p = t.actions.cancel('r_1', 7, REASON, PIN);
    t.session.end();
    t.store.reset();
    assert.deepEqual(await p, { kind: 'stale' });
    assert.deepEqual(t.said, []);
    assert.deepEqual(t.store.get().busy, {});
    assert.equal(t.reloads(), 0);
  });

  test('a store reset alone (the ticket) drops a late success of an old account: no message, no reload, account B untouched', async () => {
    const t = setup();
    const p = t.actions.cancel('r_1', 7, REASON, PIN);
    const c = t.take('POST', PATH);
    t.store.reset(); // the api epoch is not moved: only the store ticket protects here
    t.store.set({ sessionStatus: 'signed_in', sessionInfo: INFO('u_op_b'), overview: overviewOf(round()) });
    const before = JSON.stringify(t.store.get());
    c.resolve(json(200, { round: CANCELLED() }));
    assert.deepEqual(await p, { kind: 'stale' });
    assert.deepEqual(t.said, []);
    assert.equal(t.reloads(), 0);
    assert.equal(JSON.stringify(t.store.get()), before, "account B's state unchanged");
  });

  test('a late answer of an old cancel does not release the round lock of a newer round action: a cancel is still refused', async () => {
    const t = setup();
    const old = t.actions.cancel('r_1', 7, REASON, PIN);
    const oldCall = t.take('POST', PATH);
    t.store.reset(); // the api epoch is not moved: only the store ticket protects here
    t.store.set({ sessionStatus: 'signed_in', sessionInfo: INFO('u_op_b'), overview: overviewOf(round()) });
    const start = t.rounds.command('start');
    assert.equal(t.busy(), true);
    oldCall.resolve(refuse(new PinServiceError('pin_rejected', 'wrong PIN')));
    assert.deepEqual(await old, { kind: 'stale' });
    assert.equal(t.busy(), true, 'the round action still holds the lock');
    assert.deepEqual(await t.actions.cancel('r_1', 7, REASON, PIN), { kind: 'busy' });
    assert.equal(t.sent.length, 2, 'no third request');
    t.take('POST', '/rounds/r_1/start').resolve(json(200, { round: round({ state: 'drawing', version: 2 }) }));
    assert.equal(await start, true);
    assert.equal(t.busy(), false);
  });

  test('a late answer of an old cancel does not release the lock of a newer cancel', async () => {
    const t = setup();
    const old = t.actions.cancel('r_1', 7, REASON, PIN);
    const oldCall = t.take('POST', PATH);
    t.store.reset();
    t.store.set({ sessionStatus: 'signed_in', sessionInfo: INFO('u_op_b'), overview: overviewOf(round()) });
    const newer = t.actions.cancel('r_1', 7, 'another reason', PIN);
    oldCall.resolve(json(200, { round: CANCELLED() }));
    assert.deepEqual(await old, { kind: 'stale' });
    assert.equal(t.busy(), true, 'the newer cancel still holds the lock');
    assert.equal(await t.rounds.command('start'), false);
    t.take('POST', PATH).resolve(json(200, { round: CANCELLED('another reason') }));
    assert.deepEqual(await newer, { kind: 'cancelled' });
    assert.equal(t.busy(), false);
  });

  test('a late lost answer after a reset: no check, no message, no reload in the next session', async () => {
    const t = setup();
    const p = t.actions.cancel('r_1', 7, REASON, PIN);
    const c = t.take('POST', PATH);
    t.store.reset();
    t.store.set({ sessionStatus: 'signed_in', sessionInfo: INFO('u_op_b'), overview: overviewOf(round()) });
    c.reject(new TypeError('fetch failed'));
    assert.deepEqual(await p, { kind: 'stale' });
    await settle(20);
    assert.equal(t.sent.length, 1, 'no GET');
    assert.deepEqual(t.said, []);
    assert.equal(t.reloads(), 0);
  });

  test('a reset during the check of a lost answer: stale, nothing said or reloaded', async () => {
    for (const late of ['answered', 'lost']) {
      const t = setup();
      const p = t.actions.cancel('r_1', 7, REASON, PIN);
      t.take('POST', PATH).reject(new TypeError('fetch failed'));
      await settle();
      const g = t.take('GET', '/rounds/r_1');
      t.store.reset();
      t.store.set({ sessionStatus: 'signed_in', sessionInfo: INFO('u_op_b'), overview: overviewOf(round()) });
      if (late === 'answered') g.resolve(json(200, { round: CANCELLED() }));
      else g.reject(new TypeError('fetch failed'));
      assert.deepEqual(await p, { kind: 'stale' }, late);
      assert.deepEqual(t.said, []);
      assert.equal(t.reloads(), 0);
      assert.equal(t.busy(), false);
    }
  });

  test('another session (api epoch) drops a late answer before it is read', async () => {
    const t = setup();
    const p = t.actions.cancel('r_1', 7, REASON, PIN);
    const c = t.take('POST', PATH);
    t.session.end(); // the request is aborted; a late answer is never read
    c.resolve(json(200, { round: CANCELLED() }));
    assert.deepEqual(await p, { kind: 'stale' });
    assert.deepEqual(t.said, []);
    assert.equal(t.reloads(), 0);
    assert.equal(t.sent.length, 1);
  });
});
