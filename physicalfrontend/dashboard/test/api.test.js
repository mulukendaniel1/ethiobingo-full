
// Stage S3a: the dashboard's HTTP client against fake servers. The token goes in the Authorization header only; no session means
// no request; every error becomes an ApiError with the backend's code; malformed answers are refused and undocumented fields are
// dropped; requests are cancelled with their session, by the caller or by the timeout; an answer that arrives after a sign-out
// or another sign-in is dropped; and every wrapper reaches only an audited route that the backend really mounts. P5-E: the
// heartbeat is sent with no body at all and its answer, like GET /rounds/:id's autoDraw block, is checked and copied.
import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { ApiError, ROUTES, createApi } from '../api.js';
import { createSession } from '../session.js';

const TOKEN = 'eyJhbGciOiJIUzI1NiJ9.eyJ1c2VySWQiOiJhIn0.c2ln';
const BASE = 'http://localhost:4100';
const RID = '7f0c2a4e-1b2c-4d5e-8f90-123456789abc';

const json = (status, body, headers = {}) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json', ...headers } });

function fakeSession(token = TOKEN) {
  let epoch = 1;
  let ctrl = new AbortController();
  let current = token;
  const expiredCalls = [];
  return {
    expiredCalls,
    snapshot: () => (current === null ? null : { token: current, epoch, signal: ctrl.signal }),
    isCurrent: (e) => e === epoch && current !== null,
    expired(message, e) {
      expiredCalls.push({ message, e });
    },
    end() {
      ctrl.abort();
      ctrl = new AbortController();
      epoch += 1;
      current = null;
    },
  };
}

function server(answer) {
  const calls = [];
  const fetchImpl = async (url, init) => {
    calls.push({ url, init, body: init.body === undefined ? undefined : JSON.parse(init.body) });
    return typeof answer === 'function' ? answer(url, init) : answer.clone();
  };
  return { calls, fetchImpl };
}

// A server that answers only when told to, and rejects like fetch when the request is aborted.
function heldServer() {
  const pending = [];
  const fetchImpl = (url, init) => new Promise((resolve, reject) => {
    pending.push({ url, init, resolve });
    init.signal.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError')), { once: true });
  });
  return { pending, fetchImpl };
}

const ROUND = { id: RID, roundNumber: 3, state: 'selling', drawMode: 'manual-server', priceSantim: 1000, winnersBp: 8000, operatorBp: 2000, playerLimit: 20, orderCommitment: null, createdAt: '2026-11-19T08:00:00.000Z', createdBy: 'u1', startedAt: null, endedAt: null, cancelReason: null, version: 1 };
const DRAW = { sequence: 1, ball: 42, source: 'server', drawnBy: 'u1', drawnAt: '2026-11-19T08:05:00.000Z' };
const DECK = { id: 2, label: 'D2', status: 'active', cardCount: 400, deckHash: 'a'.repeat(64), createdAt: '2026-11-25T08:00:00.000Z', createdBy: 'admin', activatedAt: '2026-11-25T08:01:00.000Z', retiredAt: null };

const rejects = async (p, code, status) => {
  const err = await p.then(() => assert.fail('expected an ApiError'), (e) => e);
  assert.ok(err instanceof ApiError, String(err));
  assert.equal(err.code, code);
  if (status !== undefined) assert.equal(err.status, status);
  return err;
};

describe('dashboard api client', () => {
  test('the token goes in the Authorization header only; no cookies, no cache, no redirects, no referrer', async () => {
    const s = server(json(200, { round: ROUND }));
    const api = createApi({ baseUrl: BASE, session: fakeSession(), fetchImpl: s.fetchImpl });
    await api.round(RID);
    await api.cancelRound(RID, 'wrong cartelas', '135790');
    const [get, post] = s.calls;
    assert.equal(get.url, `${BASE}/rounds/${RID}`);
    assert.equal(get.url.includes(TOKEN), false);
    assert.deepEqual(get.init.headers, { Authorization: `Bearer ${TOKEN}`, Accept: 'application/json' }, 'no Content-Type without a body');
    for (const k of ['credentials', 'cache', 'redirect', 'referrerPolicy']) assert.equal(get.init[k], { credentials: 'omit', cache: 'no-store', redirect: 'error', referrerPolicy: 'no-referrer' }[k]);
    assert.equal(post.init.method, 'POST');
    assert.equal(post.init.headers['Content-Type'], 'application/json');
    assert.deepEqual(post.body, { reason: 'wrong cartelas', pin: '135790' });
    assert.equal(JSON.stringify(post.body).includes(TOKEN), false);
  });

  test('no session: no request at all', async () => {
    const s = server(json(200, {}));
    const session = fakeSession(null);
    const api = createApi({ baseUrl: BASE, session, fetchImpl: s.fetchImpl });
    await rejects(api.overview(), 'no_session', 0);
    assert.equal(s.calls.length, 0);
  });

  test('backend errors keep their status, code and message; only documented extras pass', async () => {
    const answers = [
      [json(409, { error: 'cartela 7 is already sold in this round', code: 'already_sold' }), 409, 'already_sold'],
      [json(403, { error: 'Forbidden' }), 403, 'forbidden'],
      [json(400, { error: 'refused', code: 'invalid_input', invalid: [{ index: 2, reason: 'out_of_range' }], field: 'cartelas', secret: 'x' }), 400, 'invalid_input'],
      [json(409, { error: 'already registered', code: 'already_registered', numbers: [3, 4] }), 409, 'already_registered'],
      [json(404, { error: 'nope', code: 'Bad Code!' }), 404, 'not_found'],
      [new Response('<html>gateway</html>', { status: 502, headers: { 'Content-Type': 'text/html' } }), 502, 'server_error'],
      [json(503, { error: 'database busy', code: 'database_busy' }, { 'Retry-After': '5' }), 503, 'database_busy'],
    ];
    for (const [res, status, code] of answers) {
      const api = createApi({ baseUrl: BASE, session: fakeSession(), fetchImpl: server(res).fetchImpl });
      const err = await rejects(api.overview(), code, status);
      if (code === 'invalid_input') assert.deepEqual(err.details, { field: 'cartelas', invalid: [{ index: 2, reason: 'out_of_range' }] });
      if (code === 'already_registered') assert.deepEqual(err.details, { numbers: [3, 4] });
      if (code === 'database_busy') assert.equal(err.retryAfterMs, 5000);
      if (status === 502) assert.equal(err.message, 'Server problem. Try again.', 'no HTML from a proxy page');
    }
  });

  test('error text is bounded plain text: control characters removed, markup passed on as text, never interpreted here', async () => {
    const hostile = '<img src=x onerror=alert(1)>\u0000\r\nX-Injected: 1' + 'a'.repeat(500);
    const api = createApi({ baseUrl: BASE, session: fakeSession(), fetchImpl: server(json(409, { error: hostile, code: 'stale' })).fetchImpl });
    const err = await rejects(api.overview(), 'stale', 409);
    assert.equal(typeof err.message, 'string');
    assert.equal(/[\u0000-\u001f]/.test(err.message), false);
    assert.ok(err.message.startsWith('<img src=x onerror=alert(1)>'), 'kept as text; the views render with textContent only');
    assert.ok(err.message.length <= 200);
  });

  test('401 is a session failure: reported to the session with its epoch, then ApiError session_ended', async () => {
    const session = fakeSession();
    const api = createApi({ baseUrl: BASE, session, fetchImpl: server(json(401, { error: 'Session expired' }, { 'WWW-Authenticate': 'Bearer' })).fetchImpl });
    await rejects(api.session(), 'session_ended', 401);
    assert.deepEqual(session.expiredCalls, [{ message: 'Session expired', e: 1 }]);
  });

  test('malformed answers are refused: not JSON, broken JSON, not an object, a missing or mistyped field, an out-of-range value', async () => {
    const malformed = [
      new Response('ok', { status: 200, headers: { 'Content-Type': 'text/plain' } }),
      new Response('{"round":', { status: 200, headers: { 'Content-Type': 'application/json' } }),
      json(200, [ROUND]),
      json(200, { round: { ...ROUND, version: undefined } }),
      json(200, { round: { ...ROUND, roundNumber: '3' } }),
      json(200, { round: { ...ROUND, state: 'exploded' } }),
      json(200, { round: { ...ROUND, priceSantim: -1 } }),
      json(200, { round: { ...ROUND, priceSantim: 10.5 } }),
      json(200, {}),
    ];
    for (const res of malformed) {
      const api = createApi({ baseUrl: BASE, session: fakeSession(), fetchImpl: server(res).fetchImpl });
      await rejects(api.round(RID), 'bad_response');
    }
    for (const bad of [{ ...DRAW, ball: 76 }, { ...DRAW, ball: 0 }, { ...DRAW, source: 'magic' }]) {
      const api = createApi({ baseUrl: BASE, session: fakeSession(), fetchImpl: server(json(201, { draw: bad, drawCount: 1, remaining: 74 })).fetchImpl });
      await rejects(api.drawNext(RID, 0), 'bad_response');
    }
    const sell = createApi({ baseUrl: BASE, session: fakeSession(), fetchImpl: server(json(201, { replayed: 'no', sale: {} })).fetchImpl });
    await rejects(sell.sell(RID, { cartela: 7, playerLabel: 'A', clientRequestId: 'abcdefgh12' }), 'bad_response');
    const logout = createApi({ baseUrl: BASE, session: fakeSession(), fetchImpl: server(json(200, { ok: true })).fetchImpl });
    await rejects(logout.logout(), 'bad_response', 200);
  });

  test('an unread body whose cancellation never finishes does not hold the request: it completes at once', async () => {
    const cancels = [];
    const stuck = (status) => new Response(new ReadableStream({ cancel: () => { cancels.push(status); return new Promise(() => {}); } }), { status, headers: { 'Content-Type': 'text/html' } });
    const within = (p) => Promise.race([p.then(() => 'resolved', (e) => e), new Promise((r) => setTimeout(() => r('still pending'), 500))]);
    for (const [status, code] of [[200, 'bad_response'], [502, 'server_error'], [401, 'session_ended']]) {
      const api = createApi({ baseUrl: BASE, session: fakeSession(), fetchImpl: async () => stuck(status), timeoutMs: 60_000 });
      const out = await within(api.overview());
      assert.ok(out instanceof ApiError, `${status}: ${String(out)}`);
      assert.equal(out.code, code);
    }
    assert.deepEqual(cancels, [200, 502, 401], 'each unread body was still cancelled');
  });

  test('only documented fields are passed on: a field the documentation does not name is dropped', async () => {
    const leaky = { ...ROUND, ballOrder: [1, 2, 3], salt: 'secret' };
    const api = createApi({ baseUrl: BASE, session: fakeSession(), fetchImpl: server(json(200, { round: leaky, extra: 1 })).fetchImpl });
    const r = await api.round(RID);
    assert.deepEqual(Object.keys(r).sort(), Object.keys(ROUND).sort());
    assert.equal('ballOrder' in r || 'salt' in r, false);
    const live = createApi({ baseUrl: BASE, session: fakeSession(), fetchImpl: server(json(200, { round: null })).fetchImpl });
    assert.equal(await live.liveRound(), null);
  });

  test('cancellation: the caller can abort, the timeout aborts, a network failure is reported as such', async () => {
    const held = heldServer();
    const api = createApi({ baseUrl: BASE, session: fakeSession(), fetchImpl: held.fetchImpl });
    const ctrl = new AbortController();
    const p = api.overview({ signal: ctrl.signal });
    ctrl.abort();
    await rejects(p, 'cancelled', 0);
    const slow = createApi({ baseUrl: BASE, session: fakeSession(), fetchImpl: heldServer().fetchImpl, timeoutMs: 20 });
    await rejects(slow.overview(), 'timeout', 0);
    const down = createApi({ baseUrl: BASE, session: fakeSession(), fetchImpl: async () => { throw new TypeError('Failed to fetch'); } });
    await rejects(down.overview(), 'network', 0);
  });

  test('stale answers: a request in flight when the session ends is aborted, and a late answer never reaches the caller', async () => {
    const held = heldServer();
    const session = fakeSession();
    const api = createApi({ baseUrl: BASE, session, fetchImpl: held.fetchImpl });
    const p = api.overview();
    session.end(); // sign-out, expiry or another sign-in
    await rejects(p, 'stale_session', 0);
    assert.equal(held.pending[0].init.signal.aborted, true, 'the request itself was aborted');

    // a fetch that ignores the abort and still answers, even with a 401: dropped, and the new session is not touched
    const session2 = fakeSession();
    let release;
    const late = createApi({ baseUrl: BASE, session: session2, fetchImpl: () => new Promise((r) => { release = r; }) });
    const q = late.session();
    session2.end();
    release(json(401, { error: 'Session expired' }));
    await rejects(q, 'stale_session', 0);
    assert.deepEqual(session2.expiredCalls, [], 'a 401 of an ended session does not end the current one');
  });

  test('with the real session: logout and an account change drop the answers of the old session', async () => {
    const held = heldServer();
    let n = 0;
    const loginFetch = async () => json(200, { token: `${TOKEN}${++n}` });
    const session = createSession({ adminLoginUrl: 'http://127.0.0.1:4599/api/admin/login', fetchImpl: loginFetch });
    const api = createApi({ baseUrl: BASE, session, fetchImpl: held.fetchImpl });
    assert.deepEqual(await session.login('a@physical-local.invalid', 'pw'), { ok: true });
    const first = api.overview();
    assert.deepEqual(await session.login('b@physical-local.invalid', 'pw'), { ok: true }); // another account
    await rejects(first, 'stale_session');
    const second = api.sales(RID);
    assert.equal(held.pending[1].init.headers.Authorization, `Bearer ${TOKEN}2`);
    const out = session.logout(() => Promise.resolve());
    await rejects(second, 'stale_session');
    assert.deepEqual(await out, { serverConfirmed: true });
    await rejects(api.overview(), 'no_session');
    assert.equal(held.pending.length, 2, 'nothing was sent after the sign-out');
  });

  test('request bodies carry exactly the documented fields', async () => {
    const answers = { '/rounds': json(201, { round: ROUND }), sales: json(201, { replayed: false, sale: { id: 's', cartelaNumber: 7, cartelaCode: 'PB-007-4', playerLabel: 'Abebe', priceSantim: 1000, clientRequestId: 'abcdefgh12', soldBy: 'u1', soldAt: 'now' }, newPlayer: true, playerCount: 1 }) };
    const s = server((url) => (url.endsWith('/sales') ? answers.sales.clone() : url.endsWith('/draws') || url.endsWith('/keyed') ? json(201, { draw: DRAW, drawCount: 1, remaining: 74 }) : url.endsWith('/cartelas') ? json(201, { numbers: [1, 2], codes: ['PB-001-x', 'PB-002-y'] }) : answers['/rounds'].clone()));
    const api = createApi({ baseUrl: BASE, session: fakeSession(), fetchImpl: s.fetchImpl });
    await api.createRound('manual-keyed');
    await api.sell(RID, /** @type {any} */ ({ cartela: 7, playerLabel: 'Abebe', clientRequestId: 'abcdefgh12', priceSantim: 1, soldBy: 'me' }));
    await api.drawNext(RID, 0);
    await api.drawKeyed(RID, 1, 12, 21); // P5-D: both entries, as typed; the backend compares them
    await api.registerCartelas('1-2');
    await api.startRound(RID);
    assert.deepEqual(s.calls.map((c) => c.body), [
      { drawMode: 'manual-keyed' },
      { cartela: 7, playerLabel: 'Abebe', clientRequestId: 'abcdefgh12' }, // price and seller are never sent
      { expectedDrawCount: 0 },
      { expectedDrawCount: 1, ball: 12, ballConfirm: 21 },
      { list: '1-2' },
      undefined,
    ]);
    const SALE = { id: 's', cartelaNumber: 7, cartelaCode: 'PB-007-4', playerLabel: 'Abebe', priceSantim: 1000, clientRequestId: 'abcdefgh12', soldBy: 'u1', soldAt: 'now' };
    const sold = await createApi({ baseUrl: BASE, session: fakeSession(), fetchImpl: server(json(200, { replayed: true, sale: SALE })).fetchImpl }).sell(RID, { cartela: 7, playerLabel: 'Abebe', clientRequestId: 'abcdefgh12' });
    assert.equal(sold.replayed, true, 'a replay of the same request is reported as already recorded');
  });

  test('P5-B1: deck calls send exactly { clientRequestId, pin }, parse the documented fields and drop the rest', async () => {
    const s = server((url) => (url.endsWith('/activate') ? json(200, { replayed: false, deck: { ...DECK, extra: 1 }, previousDeckId: 1 })
      : url.endsWith('/decks') && s.calls.at(-1)?.init.method === 'POST' ? json(201, { replayed: false, deck: { ...DECK, id: 3, label: 'D3', status: 'pending', activatedAt: null } })
      : json(200, { activeDeckId: 2, decks: [DECK], secret: 'x' })));
    const api = createApi({ baseUrl: BASE, session: fakeSession(), fetchImpl: s.fetchImpl });
    assert.deepEqual(await api.decks(), { activeDeckId: 2, decks: [DECK] });
    const made = await api.createDeck('deck-req-0001', '482916');
    assert.deepEqual([made.replayed, made.deck.id, made.deck.status], [false, 3, 'pending']);
    const act = await api.activateDeck(2, 'deck-act-0001', '482916');
    assert.deepEqual(Object.keys(act.deck).sort(), Object.keys(DECK).sort());
    assert.equal(act.previousDeckId, 1);
    assert.deepEqual(s.calls.map((c) => [c.init.method, new URL(c.url).pathname, c.body]), [
      ['GET', '/decks', undefined],
      ['POST', '/decks', { clientRequestId: 'deck-req-0001', pin: '482916' }],
      ['POST', '/decks/2/activate', { clientRequestId: 'deck-act-0001', pin: '482916' }],
    ]);
    const none = createApi({ baseUrl: BASE, session: fakeSession(), fetchImpl: server(json(200, { activeDeckId: null, decks: [] })).fetchImpl });
    assert.deepEqual(await none.decks(), { activeDeckId: null, decks: [] });
    for (const bad of [{ ...DECK, status: 'lost' }, { ...DECK, id: 0 }, { ...DECK, cardCount: -1 }, { ...DECK, label: 2 }]) {
      const b = createApi({ baseUrl: BASE, session: fakeSession(), fetchImpl: server(json(200, { activeDeckId: 2, decks: [bad] })).fetchImpl });
      await rejects(b.decks(), 'bad_response');
    }
    const p = server(json(200, {}));
    const guarded = createApi({ baseUrl: BASE, session: fakeSession(), fetchImpl: p.fetchImpl });
    for (const bad of [0, -1, 1.5, '2', '../x', null]) await rejects(Promise.resolve().then(() => guarded.activateDeck(/** @type {any} */ (bad), 'deck-act-0001', '1')), 'invalid_input', 0);
    assert.equal(p.calls.length, 0, 'a bad deck id never reaches the network');
  });

  test('P5-C: pattern calls send exactly the documented fields, parse the documented answer, and copy previous only when present', async () => {
    const SEL = { roundId: RID, roundNumber: 3, revision: 1, patterns: ['row1', 'corners'], setBy: 'admin', setAt: '2026-11-25T08:00:00.000Z', locked: false };
    const DEF = { id: 'row3', label: 'Row 3', positions: [10, 11, 12, 13, 14], numbersNeeded: 4 };
    let answer = { ...SEL, previous: { roundNumber: 2, patterns: ['row2'] }, extra: 'x' };
    const s = server((url, init) => (url.endsWith('/patterns') && !url.includes('/rounds/') ? json(200, { patterns: [DEF, { ...DEF, id: 'row4', secret: 1 }] })
      : init.method === 'POST' ? json(201, { replayed: false, ...SEL, revision: 2 }) : json(200, answer)));
    const api = createApi({ baseUrl: BASE, session: fakeSession(), fetchImpl: s.fetchImpl });
    assert.deepEqual(await api.patterns(), [DEF, { ...DEF, id: 'row4' }]);
    assert.deepEqual(await api.roundPatterns(RID), { selection: SEL, previous: { roundNumber: 2, patterns: ['row2'] } });
    answer = { ...SEL, previous: null };
    assert.deepEqual(await api.roundPatterns(RID), { selection: SEL, previous: null });
    answer = { ...SEL };
    const op = await api.roundPatterns(RID);
    assert.equal('previous' in op, false, 'an answer without the key (an operator) gives none');
    const saved = await api.savePatterns(RID, { patterns: ['row1', 'corners'], expectedRevision: 1, clientRequestId: 'pat-req-0001' }, '482916');
    assert.deepEqual(saved, { replayed: false, selection: { ...SEL, revision: 2 } });
    const post = s.calls.find((c) => c.init.method === 'POST');
    assert.equal(new URL(post.url).pathname, `/rounds/${RID}/patterns`);
    assert.deepEqual(JSON.parse(post.init.body), { patterns: ['row1', 'corners'], expectedRevision: 1, clientRequestId: 'pat-req-0001', pin: '482916' });
    for (const bad of [{ ...SEL, patterns: ['row9'] }, { ...SEL, revision: -1 }, { ...SEL, locked: 'no' }, { ...SEL, setBy: 3 }, { ...SEL, previous: { roundNumber: 2, patterns: ['x'] } }]) {
      answer = bad;
      await rejects(api.roundPatterns(RID), 'bad_response');
    }
    const b = createApi({ baseUrl: BASE, session: fakeSession(), fetchImpl: server(json(200, { patterns: [{ ...DEF, positions: [25] }] })).fetchImpl });
    await rejects(b.patterns(), 'bad_response');
  });

  test('P5-C: the dashboard pattern ids are the backend PATTERNS ids, in order; a round answer keeps drawIntervalMs only when it has it', async () => {
    const { PATTERNS } = await import(new URL('../../../physicalbackend/src/domain/patterns.ts', import.meta.url).href);
    const src = readFileSync(new URL('../api.js', import.meta.url), 'utf8');
    const ids = JSON.parse((/const PATTERN_IDS = (\[[^\]]*\]);/.exec(src)?.[1] ?? '[]').replaceAll("'", '"'));
    assert.deepEqual(ids, PATTERNS.map((p) => p.id));
    let answer = { round: { ...ROUND, drawIntervalMs: 4000 } };
    const api = createApi({ baseUrl: BASE, session: fakeSession(), fetchImpl: server(() => json(200, answer)).fetchImpl });
    assert.equal((await api.round(RID)).drawIntervalMs, 4000);
    answer = { round: { ...ROUND, drawIntervalMs: null } };
    assert.equal((await api.round(RID)).drawIntervalMs, null);
    answer = { round: ROUND };
    assert.deepEqual(await api.round(RID), ROUND);
    answer = { round: { ...ROUND, drawIntervalMs: -1 } };
    await rejects(api.round(RID), 'bad_response');
  });

  test('P5-E: the heartbeat sends no body and no Content-Type; its answer and the round status are checked and copied', async () => {
    const BLOCK = { state: 'running', reason: null, pauseCause: null, intervalMs: 4000, graceMs: 30000 };
    const s = server((url, init) => (init.method === 'POST' ? json(200, { autoDraw: { ...BLOCK, extra: 'x' }, other: 1 }) : json(200, { round: { ...ROUND, state: 'paused', drawMode: 'auto', drawIntervalMs: 4000 }, autoDraw: { ...BLOCK, state: 'idle', pauseCause: 'auto_heartbeat_lost' } })));
    const api = createApi({ baseUrl: BASE, session: fakeSession(), fetchImpl: s.fetchImpl });
    assert.deepEqual(await api.autoHeartbeat(RID), { autoDraw: BLOCK }, 'only the documented fields');
    const hb = s.calls[0];
    assert.equal(hb.url, `${BASE}/rounds/${RID}/auto/heartbeat`);
    assert.equal(hb.init.method, 'POST');
    assert.equal(hb.init.body, undefined, 'no body at all: the backend refuses one byte');
    assert.equal(hb.init.headers['Content-Type'], undefined);
    const st = await api.roundStatus(RID);
    assert.equal(s.calls[1].url, `${BASE}/rounds/${RID}`);
    assert.equal(s.calls[1].init.method, 'GET');
    assert.equal(st.round.drawIntervalMs, 4000);
    assert.deepEqual(st.autoDraw, { ...BLOCK, state: 'idle', pauseCause: 'auto_heartbeat_lost' });
    const manual = await createApi({ baseUrl: BASE, session: fakeSession(), fetchImpl: server(json(200, { round: ROUND, autoDraw: null })).fetchImpl }).roundStatus(RID);
    assert.equal(manual.autoDraw, null, 'a manual round has no block');
    for (const bad of [{ ...BLOCK, state: 'drawing' }, { ...BLOCK, graceMs: -1 }, { ...BLOCK, intervalMs: '4000' }, { ...BLOCK, pauseCause: 'Not A Code' }, { ...BLOCK, reason: 7 }, null]) {
      const a = createApi({ baseUrl: BASE, session: fakeSession(), fetchImpl: server(json(200, { autoDraw: bad })).fetchImpl });
      await rejects(a.autoHeartbeat(RID), 'bad_response', 200);
    }
    const refused = createApi({ baseUrl: BASE, session: fakeSession(), fetchImpl: server(json(409, { error: 'round is not drawing', code: 'round_not_drawing' })).fetchImpl });
    await rejects(refused.autoHeartbeat(RID), 'round_not_drawing', 409);
    const limited = createApi({ baseUrl: BASE, session: fakeSession(), fetchImpl: server(json(429, { error: 'One heartbeat per second per session', code: 'too_many_heartbeats' })).fetchImpl });
    await rejects(limited.autoHeartbeat(RID), 'too_many_heartbeats', 429);
    await rejects(Promise.resolve().then(() => api.autoHeartbeat('../x')), 'invalid_input', 0);
  });

  test('path parameters are checked before any request: no path traversal, no query smuggling', async () => {
    const s = server(json(200, {}));
    const api = createApi({ baseUrl: BASE, session: fakeSession(), fetchImpl: s.fetchImpl });
    for (const bad of ['../dashboard', 'a/b', 'x?limit=1', '', 'a'.repeat(65)]) await rejects(Promise.resolve().then(() => api.round(bad)), 'invalid_input', 0);
    for (const bad of ['7/../x', '7?', 'DROP TABLE', '12345']) await rejects(Promise.resolve().then(() => api.cartela(bad)), 'invalid_input', 0);
    await rejects(Promise.resolve().then(() => api.rounds(-1)), 'invalid_input', 0);
    assert.equal(s.calls.length, 0);
  });

  test('an operator payment request names no operator: plan, method, the price shown, and a transaction id only for Telebirr; both answers checked', async () => {
    const pay = { id: 'pay_1', planCode: '7d', days: 7, priceSantim: 10000, provider: 'cash', transactionId: null, status: 'pending', decisionReason: null,
      createdAt: 'a', expiresAt: 'b', decidedAt: null, overdue: false };
    const s = server(() => json(201, { payment: pay, expired: null }));
    const api = createApi({ baseUrl: BASE, session: fakeSession(), fetchImpl: s.fetchImpl });
    assert.deepEqual(await api.submitPayment({ plan: '7d', provider: 'cash', transactionId: null, priceSantim: 10000 }, {}), { payment: pay, expired: null });
    await api.submitPayment({ plan: '15d', provider: 'telebirr', transactionId: 'CHK1234567', priceSantim: 20000 }, {});
    assert.deepEqual(s.calls.map((c) => [c.init.method, new URL(c.url).pathname, c.body]), [
      ['POST', '/subscriptions/payments', { plan: '7d', provider: 'cash', priceSantim: 10000 }],
      ['POST', '/subscriptions/payments', { plan: '15d', provider: 'telebirr', priceSantim: 20000, transactionId: 'CHK1234567' }],
    ]);
    const mine = { now: 'n', userId: 'u1', status: 'none', subscription: null, plans: [{ code: '7d', days: 7, priceSantim: 10000 }], payments: [pay] };
    const g = server(() => json(200, mine));
    assert.deepEqual(await createApi({ baseUrl: BASE, session: fakeSession(), fetchImpl: g.fetchImpl }).mySubscription({}), mine);
    const bad = server(() => json(200, { ...mine, plans: [{ code: '9d', days: 9, priceSantim: 1 }] }));
    await assert.rejects(createApi({ baseUrl: BASE, session: fakeSession(), fetchImpl: bad.fetchImpl }).mySubscription({}), (e) => e instanceof ApiError);
  });

  // W2: the confirmation request contains cartela numbers and PIN only.
  test('W2: confirmWin sends only cartela numbers and the PIN', async () => {
    const s = server(json(409, {
      error: 'Win is not pending',
      code: 'win_not_pending',
    }));

    const api = createApi({
      baseUrl: BASE,
      session: fakeSession(),
      fetchImpl: s.fetchImpl,
    });

    await rejects(
      api.confirmWin(RID, [1, 9], '135790'),
      'win_not_pending',
      409
    );

    assert.equal(s.calls.length, 1);
    assert.equal(s.calls[0].url, `${BASE}/rounds/${RID}/win/confirm`);
    assert.deepEqual(s.calls[0].body, {
      cartelas: [1, 9],
      pin: '135790',
    });
    assert.equal(JSON.stringify(s.calls[0].body).includes('fingerprint'), false);
  });

  test('every wrapper reaches an audited route, and every audited route is mounted by the backend (read only)', async () => {
    const seen = new Set();
    const s = server(() => json(599, {}));
    const api = createApi({ baseUrl: BASE, session: fakeSession(), fetchImpl: s.fetchImpl });
    const args = { roundWin: [RID], roundPayments: [RID], reveal: [RID], claimBoard: [RID], winCheck: [RID], checkClaim: [RID, { cartela: 7, clientRequestId: 'claim-req-0001' }], setSubscriptionGate: [true, 1, '1'], autoHeartbeat: [RID], roundStatus: [RID], roundPatterns: [RID], savePatterns: [RID, { patterns: ['row1'], expectedRevision: 0, clientRequestId: 'pat-req-0001' }, '1'], activateDeck: [2, 'deck-act-0001', '1'], createDeck: ['deck-req-0001', '1'], round: [RID], startRound: [RID], pauseRound: [RID], resumeRound: [RID], cancelRound: [RID, 'r', '1'], draws: [RID], drawNext: [RID, 0], drawKeyed: [RID, 0, 1, 1], sales: [RID], sell: [RID, { cartela: 1, playerLabel: 'a', clientRequestId: 'abcdefgh' }], cartela: ['7'], registerCartelas: ['1'], removeOperator: ['u1', '1'], resetOperatorPin: ['u1', '1'], addOperator: ['u1', '1'], changeSetting: ['operator_commission_bp', 1, 1, '1'], setPin: ['1'], changePin: ['1', '2'], createRound: ['manual-server'], rounds: [5], subscriptionHistory: [50], changePlan: ['7d', { priceSantim: 100, active: true, expectedVersion: 1 }, '1'], approvePayment: ['p1', 'r', 1, '1'], rejectPayment: ['p1', 'r', 1, '1'], suspendSubscription: ['u1', 'r', 1, '1'], reinstateSubscription: ['u1', 'r', 1, '1'], submitPayment: [{ plan: '7d', provider: 'cash', transactionId: null, priceSantim: 100 }], changePassword: ['a', 'b', 'b'], createOperatorAccount: [{ username: 'abebe', fullName: 'Abebe Kebede', phone: '0911223344', location: 'Bole' }, '1'], resetOperatorPassword: ['u1', '1'], confirmWin: [RID, [7], '1'], rejectWin: [RID, 'paper does not match', '1'], payPayout: ['po-1', 'pay-req-0001', '1'], payRefund: ['rf-1', 'refund-req-0001', '1'], closeRound: [RID, '1'] }; // B3d: the account wrappers; W2: the win decision; P5-H: the money calls
    for (const [name, fn] of Object.entries(api)) await fn(...(args[name] ?? [])).catch(() => undefined);
    for (const c of s.calls) {
      const path = new URL(c.url).pathname.replace(RID, ':roundId').replace(/^\/decks\/2\//, '/decks/:deckId/').replace(/\/operators\/u1/, '/operators/:userId').replace(/\/cartelas\/7$/, '/cartelas/:cartela').replace(/\/settings\/operator_commission_bp$/, '/settings/:key').replace(/\/plans\/7d$/, '/plans/:planCode').replace(/\/payments\/p1\//, '/payments/:paymentId/').replace(/^\/payouts\/po-1\//, '/payouts/:payoutId/').replace(/^\/refunds\/rf-1\//, '/refunds/:refundId/');
      seen.add(`${c.init.method} ${path}`);
    }
    assert.equal(s.calls.length, Object.keys(api).length, 'each wrapper sends one request');
    assert.deepEqual([...seen].sort(), [...ROUTES].sort(), 'the wrappers use exactly the audited routes');

    const httpDir = new URL('../../../physicalbackend/src/http/', import.meta.url);
    const mounted = new Set();
    for (const f of readdirSync(httpDir).filter((x) => x.endsWith('.ts'))) {
      for (const m of readFileSync(new URL(f, httpDir), 'utf8').matchAll(/\.(get|post|patch|put|delete)\(\s*'(\/[^']*)'/g)) mounted.add(`${m[1].toUpperCase()} ${m[2]}`);
    }
    for (const r of ROUTES) assert.ok(mounted.has(r), `${r} is mounted by the backend`);
    assert.equal(ROUTES.some((r) => /settle|void/i.test(r)), false, 'no route for what the backend does not offer');
    assert.deepEqual(ROUTES.filter((r) => /payout|refund|money|close/i.test(r)), ['GET /money', 'POST /payouts/:payoutId/paid', 'POST /refunds/:refundId/paid', 'POST /rounds/:roundId/close'], 'P5-H: only the money calls of the main admin');
    assert.deepEqual(ROUTES.filter((r) => /win/i.test(r)), ['GET /rounds/:roundId/win-check', 'POST /rounds/:roundId/win/confirm', 'POST /rounds/:roundId/win/reject', 'GET /rounds/:roundId/win'], 'W2: only the decision of the main admin; P5-J: and the read of it; WIN CHECK: a read');
    assert.deepEqual(ROUTES.filter((r) => /reveal|integrity|^GET \/rounds\/:roundId\/payments$/.test(r)), ['GET /rounds/:roundId/payments', 'GET /rounds/:roundId/reveal', 'GET /integrity'], 'P5-J: three more reads, all GET');
    assert.deepEqual(ROUTES.filter((r) => /auto/i.test(r)), ['POST /rounds/:roundId/auto/heartbeat'], 'P5-E: the one automatic drawing route is the heartbeat');
  });
});

// P5-H: the Money tab. Only the documented fields are copied (never who paid or the request); a recording sends only its request id
// and the PIN.
describe('dashboard api client: money (P5-H)', () => {
  const PAYOUT = { kind: 'payout', id: 'po-1', roundId: RID, roundNumber: 3, cartelaNumber: 7, amountSantim: 1275, status: 'pending', cause: null, createdAt: 'c', paidAt: null };
  const REFUND = { kind: 'refund', id: 'rf-1', roundId: RID, roundNumber: 2, cartelaNumber: 9, amountSantim: 1000, status: 'paid', cause: 'win_rejected', createdAt: 'c', paidAt: 'p' };
  const TOTALS = { pendingCount: 1, pendingSantim: 1275, paidCount: 0, paidSantim: 0 };
  const MONEY = {
    settlements: { rounds: 1, poolSantim: 3000, operatorFinalSantim: 450, winnersPoolSantim: 2550 },
    payouts: TOTALS, refunds: { pendingCount: 0, pendingSantim: 0, paidCount: 1, paidSantim: 1000 }, outstandingSantim: 1275,
    payoutRecords: [PAYOUT], refundRecords: [REFUND],
    rounds: [{ roundId: RID, roundNumber: 3, state: 'won', poolSantim: 3000, operatorFinalSantim: 450, winnersPoolSantim: 2550, winnerCount: 2, perWinnerSantim: 1275 }],
  };

  test('GET /money is copied field by field; an extra field is dropped; a wrong status or cause is refused', async () => {
    const g = server(() => json(200, { ...MONEY, payoutRecords: [{ ...PAYOUT, paidBy: 'admin-1', clientRequestId: 'x' }] }));
    assert.deepEqual(await createApi({ baseUrl: BASE, session: fakeSession(), fetchImpl: g.fetchImpl }).money({}), MONEY);
    for (const bad of [{ ...MONEY, payoutRecords: [{ ...PAYOUT, status: 'void' }] }, { ...MONEY, refundRecords: [{ ...REFUND, cause: null }] }, { ...MONEY, outstandingSantim: -1 }]) {
      const b = server(() => json(200, bad));
      await assert.rejects(createApi({ baseUrl: BASE, session: fakeSession(), fetchImpl: b.fetchImpl }).money({}), (e) => e instanceof ApiError && e.code === 'bad_response');
    }
  });

  test('a recording sends only the clientRequestId and the PIN; the close only the PIN', async () => {
    const s = server(() => json(201, { replay: false, record: { ...PAYOUT, status: 'paid', paidAt: 'p' } }));
    const api = createApi({ baseUrl: BASE, session: fakeSession(), fetchImpl: s.fetchImpl });
    const r = await api.payPayout('po-1', 'pay-req-0001', '135790', {});
    assert.equal(r.record.status, 'paid');
    assert.deepEqual(JSON.parse(String(s.calls[0].init.body)), { clientRequestId: 'pay-req-0001', pin: '135790' });
    await api.payRefund('rf-1', 'refund-req-0001', '135790', {}).catch(() => undefined);
    assert.deepEqual(JSON.parse(String(s.calls[1].init.body)), { clientRequestId: 'refund-req-0001', pin: '135790' });
    await api.closeRound(RID, '135790', {}).catch(() => undefined);
    assert.deepEqual(JSON.parse(String(s.calls[2].init.body)), { pin: '135790' });
    await assert.rejects(async () => api.payPayout('po/1', 'pay-req-0001', '135790', {}), (e) => e instanceof ApiError && e.code === 'invalid_input');
  });
});

// W1e: the claim board and the claim check. Results and statuses are the backend's own lists; only numbers, codes and patterns
// are kept (never a player, a seller or the request id); the check sends the cartela and the request id only.
describe('dashboard api client: claims (W1e)', () => {
  const CHECK = { id: 'c-1', cartelaNumber: 7, cartelaCode: 'AB-007-3', drawCount: 12, state: 'win_pending', result: 'candidate', patterns: ['row1'], pendingConfirmation: true, checkedBy: 'u1', checkedAt: '2026-12-07T08:00:00.000Z' };
  const BOARD = {
    round: { id: RID, roundNumber: 3, state: 'win_pending', drawMode: 'manual-keyed', drawCount: 12 },
    detection: { status: 'pending', drawSeq: 12, ball: 42, detectedAt: '2026-12-07T07:59:00.000Z', cartelas: [{ cartelaNumber: 7, cartelaCode: 'AB-007-3', patterns: ['row1'] }] },
    claims: [{ ...CHECK, status: 'pending', duplicates: 2 }],
    total: 1,
  };

  test('the result and status lists are the backend lists, in order; win_pending is a round state', async () => {
    const claim = await import(new URL('../../../physicalbackend/src/domain/claim.ts', import.meta.url).href);
    const { ROUND_STATES } = await import(new URL('../../../physicalbackend/src/domain/roundStateMachine.ts', import.meta.url).href);
    const src = readFileSync(new URL('../api.js', import.meta.url), 'utf8');
    const listOf = (name) => JSON.parse((src.split(`\nconst ${name} = `)[1] ?? '[];').split(';')[0].replaceAll("'", '"'));
    assert.deepEqual(listOf('CLAIM_RESULTS'), [...claim.CLAIM_RESULTS]);
    assert.deepEqual(listOf('DETECTION_STATUSES'), [...claim.DETECTION_STATUSES]);
    assert.deepEqual([...listOf('DETECTION_STATUSES'), 'not_won', 'not_sold', 'not_registered'], [...claim.CLAIM_STATUSES]);
    assert.deepEqual(listOf('ROUND_STATES'), [...ROUND_STATES]);
  });

  test('claimBoard: GET, checked and copied; extra fields are dropped; a bad answer is refused', async () => {
    let answer = { ...BOARD, extra: 1, claims: [{ ...BOARD.claims[0], playerLabel: 'Abebe', clientRequestId: 'claim-req-0001', soldBy: 'u2' }] };
    const s = server(() => json(200, answer));
    const api = createApi({ baseUrl: BASE, session: fakeSession(), fetchImpl: s.fetchImpl });
    const b = await api.claimBoard(RID);
    assert.deepEqual(b, BOARD);
    assert.doesNotMatch(JSON.stringify(b), /Abebe|claim-req|u2|extra/);
    assert.deepEqual([s.calls[0].init.method, new URL(s.calls[0].url).pathname, s.calls[0].body], ['GET', `/rounds/${RID}/claims`, undefined]);
    answer = { ...BOARD, detection: null, claims: [], total: 0 };
    assert.deepEqual(await api.claimBoard(RID), answer);
    for (const bad of [
      { ...BOARD, round: { ...BOARD.round, state: 'won_maybe' } },
      { ...BOARD, detection: { ...BOARD.detection, status: 'winner' } },
      { ...BOARD, detection: { ...BOARD.detection, ball: 76 } },
      { ...BOARD, claims: [{ ...BOARD.claims[0], status: 'winner' }] },
      { ...BOARD, claims: [{ ...BOARD.claims[0], result: 'won' }] }, // W2: winner is a result now; won is not
      { ...BOARD, claims: [{ ...BOARD.claims[0], duplicates: -1 }] },
      { ...BOARD, total: undefined },
    ]) {
      answer = bad;
      await rejects(api.claimBoard(RID), 'bad_response');
    }
    await assert.rejects(async () => api.claimBoard('../x'), (e) => e instanceof ApiError && e.code === 'invalid_input');
  });

  test('checkClaim: POST of the cartela and the request id only; the answer is checked', async () => {
    let answer = { replayed: false, duplicate: false, claim: CHECK };
    const s = server(() => json(201, answer));
    const api = createApi({ baseUrl: BASE, session: fakeSession(), fetchImpl: s.fetchImpl });
    const sent = { cartela: '7', clientRequestId: 'claim-req-0001', result: 'candidate', patterns: ['row1'] };
    assert.deepEqual(await api.checkClaim(RID, sent), { replayed: false, duplicate: false, claim: CHECK });
    assert.deepEqual([s.calls[0].init.method, new URL(s.calls[0].url).pathname, s.calls[0].body], ['POST', `/rounds/${RID}/claims`, { cartela: '7', clientRequestId: 'claim-req-0001' }]);
    answer = { replayed: false, duplicate: true, claim: CHECK };
    assert.equal((await api.checkClaim(RID, sent)).duplicate, true);
    answer = { replayed: false, claim: CHECK };
    await rejects(api.checkClaim(RID, sent), 'bad_response');
  });
});
