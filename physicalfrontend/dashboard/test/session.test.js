// Stage S3a: the operator session. Sign-in against a fake admin API; the token lives in memory only; every sign-in, sign-out and
// expiry starts a new epoch and aborts the old one; a 401 of an old epoch is ignored; logout asks the server first and always
// drops the token; and the TV getter works through the frozen S2 tv/tvSession.js exactly as the TV reads it.
import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { TOKEN_MAX_LENGTH, createSession, isBearerToken, safeMessage } from '../session.js';
import { TOKEN_MAX_LENGTH as TV_TOKEN_MAX_LENGTH, readOperatorToken } from '../../tv/tvSession.js';

const LOGIN = 'http://127.0.0.1:4599/api/admin/login';
const TOKEN = 'eyJhbGciOiJIUzI1NiJ9.eyJ1c2VySWQiOiJhIn0.c2ln';
const json = (status, body) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });

function admin(answer) {
  const calls = [];
  return {
    calls,
    fetchImpl: async (url, init) => {
      calls.push({ url, init, body: JSON.parse(init.body) });
      return typeof answer === 'function' ? answer(calls.length) : answer.clone();
    },
  };
}

describe('dashboard session', () => {
  test('sign-in: one POST of email and password to the admin login URL, without cookies; the token is then held', async () => {
    const a = admin(json(200, { token: TOKEN, user: { id: 'u1', email: 'x' } }));
    const changes = [];
    const s = createSession({ adminLoginUrl: LOGIN, fetchImpl: a.fetchImpl, onChange: (c) => changes.push(c) });
    assert.equal(s.token(), null);
    assert.equal(s.snapshot(), null);
    assert.deepEqual(await s.login('  operator@physical-local.invalid ', 'secret-pw'), { ok: true });
    assert.equal(a.calls.length, 1);
    assert.equal(a.calls[0].url, LOGIN);
    assert.deepEqual(a.calls[0].body, { email: 'operator@physical-local.invalid', password: 'secret-pw' });
    for (const [k, v] of Object.entries({ method: 'POST', credentials: 'omit', cache: 'no-store', redirect: 'error', referrerPolicy: 'no-referrer' })) assert.equal(a.calls[0].init[k], v);
    assert.equal(s.token(), TOKEN);
    assert.equal(s.snapshot()?.token, TOKEN);
    assert.deepEqual(changes, [{ kind: 'signed_in' }]);
    assert.equal(JSON.stringify(Object.entries(s)).includes('secret-pw'), false, 'the password is not kept on the object');
  });

  test('refused sign-ins: empty fields (no request), wrong credentials, rate limit, server error, network, malformed answers', async () => {
    const none = admin(json(200, { token: TOKEN }));
    const s0 = createSession({ adminLoginUrl: LOGIN, fetchImpl: none.fetchImpl });
    for (const [e, p] of [['', 'x'], ['  ', 'x'], ['a@b', ''], [undefined, 'x'], ['a@b', 42]]) assert.equal((await s0.login(e, p)).code, 'invalid_input');
    assert.equal(none.calls.length, 0);

    const cases = [
      [json(401, { error: 'Invalid credentials' }), 'invalid_credentials', 'Invalid credentials'],
      [json(400, { error: 'Email and password required' }), 'invalid_credentials', 'Email and password required'],
      [json(429, { error: 'Too many login attempts. Please try again later.' }), 'rate_limited', 'Too many login attempts. Please try again later.'],
      [json(500, { error: 'Internal server error: stack at x.js' }), 'unavailable', 'The sign-in service is not available. Try again.'],
      [new Response('<html>', { status: 200, headers: { 'Content-Type': 'text/html' } }), 'bad_response', null],
      [new Response('{"token":', { status: 200, headers: { 'Content-Type': 'application/json' } }), 'bad_response', null],
      [json(200, { user: {} }), 'bad_response', null],
      [json(200, { token: 'two words' }), 'bad_response', null],
      [json(200, { token: 'a\r\nX-Other: 1' }), 'bad_response', null],
      [json(200, { token: 'a'.repeat(TOKEN_MAX_LENGTH + 1) }), 'bad_response', null],
      [json(200, { token: 42 }), 'bad_response', null],
    ];
    for (const [res, code, message] of cases) {
      const s = createSession({ adminLoginUrl: LOGIN, fetchImpl: admin(res).fetchImpl });
      const r = await s.login('a@b', 'pw');
      assert.equal(r.ok, false);
      assert.equal(r.code, code);
      if (message !== null) assert.equal(r.message, message);
      assert.equal(s.token(), null);
    }
    const down = createSession({ adminLoginUrl: LOGIN, fetchImpl: async () => { throw new TypeError('Failed to fetch'); } });
    assert.equal((await down.login('a@b', 'pw')).code, 'unavailable');
    const slow = createSession({ adminLoginUrl: LOGIN, loginTimeoutMs: 20, fetchImpl: (_u, init) => new Promise((_r, reject) => init.signal.addEventListener('abort', () => reject(new DOMException('t', 'TimeoutError')))) });
    assert.equal((await slow.login('a@b', 'pw')).code, 'unavailable', 'a sign-in that times out');
  });

  test('a second sign-in while the first runs: the first answers cancelled and its token is never used', async () => {
    const releases = [];
    const s = createSession({ adminLoginUrl: LOGIN, fetchImpl: (_u, init) => new Promise((resolve, reject) => {
      releases.push(resolve);
      init.signal.addEventListener('abort', () => reject(new DOMException('a', 'AbortError')));
    }) });
    const first = s.login('a@b', 'pw');
    const second = s.login('c@d', 'pw');
    releases[1](json(200, { token: 'second.token' }));
    assert.equal((await first).code, 'cancelled');
    assert.deepEqual(await second, { ok: true });
    assert.equal(s.token(), 'second.token');
  });

  test('epochs: each sign-in aborts the signal of the previous session; isCurrent follows it', async () => {
    let n = 0;
    const s = createSession({ adminLoginUrl: LOGIN, fetchImpl: async () => json(200, { token: `t${++n}` }) });
    await s.login('a@b', 'pw');
    const one = s.snapshot();
    assert.ok(one && s.isCurrent(one.epoch));
    await s.login('c@d', 'pw'); // another account
    const two = s.snapshot();
    assert.equal(one.signal.aborted, true);
    assert.equal(s.isCurrent(one.epoch), false);
    assert.ok(two && s.isCurrent(two.epoch) && two.token === 't2');
  });

  test('expiry: acted on only for the current epoch; a late 401 of an old session changes nothing', async () => {
    let n = 0;
    const changes = [];
    const s = createSession({ adminLoginUrl: LOGIN, fetchImpl: async () => json(200, { token: `t${++n}` }), onChange: (c) => changes.push(c) });
    await s.login('a@b', 'pw');
    const old = s.snapshot();
    await s.login('a@b', 'pw');
    s.expired('Session expired', old.epoch);
    assert.equal(s.token(), 't2', 'the old epoch is ignored');
    const cur = s.snapshot();
    s.expired('Duplicate session detected\r\n', cur.epoch);
    assert.equal(s.token(), null);
    assert.equal(cur.signal.aborted, true);
    assert.deepEqual(changes.at(-1), { kind: 'expired', message: 'Duplicate session detected' });
    s.expired('again', cur.epoch);
    assert.equal(changes.filter((c) => c.kind === 'expired').length, 1);
  });

  test('logout: POST /logout runs while the token is held, then the token is dropped in every case', async () => {
    const make = async (onChange) => {
      const s = createSession({ adminLoginUrl: LOGIN, fetchImpl: async () => json(200, { token: TOKEN }), onChange });
      await s.login('a@b', 'pw');
      return s;
    };
    const changes = [];
    const ok = await make((c) => changes.push(c));
    let heldDuring = null;
    assert.deepEqual(await ok.logout(async () => { heldDuring = ok.token(); }), { serverConfirmed: true });
    assert.equal(heldDuring, TOKEN);
    assert.equal(ok.token(), null);
    assert.deepEqual(changes.at(-1), { kind: 'signed_out', serverConfirmed: true });

    const failing = await make();
    assert.deepEqual(await failing.logout(async () => { throw Object.assign(new Error('x'), { code: 'network' }); }), { serverConfirmed: false });
    assert.equal(failing.token(), null, 'dropped even when the server could not be reached');

    const c2 = [];
    const revoked = await make((c) => c2.push(c));
    const e = revoked.snapshot().epoch;
    const r = await revoked.logout(async () => {
      revoked.expired('Not authenticated', e); // the 401 of POST /logout itself, as api.js reports it
      throw Object.assign(new Error('x'), { code: 'session_ended' });
    });
    assert.deepEqual(r, { serverConfirmed: true }, 'a 401 means the server no longer accepts the token');
    assert.deepEqual(c2.map((c) => c.kind), ['signed_in', 'signed_out'], 'reported once, as a sign-out, not as an expiry');

    const idle = createSession({ adminLoginUrl: LOGIN, fetchImpl: async () => json(200, { token: TOKEN }) });
    let called = false;
    assert.deepEqual(await idle.logout(async () => { called = true; }), { serverConfirmed: false });
    assert.equal(called, false, 'no session: nothing to send');
  });

  test('logout cancels a sign-in that is still running', async () => {
    let release;
    const s = createSession({ adminLoginUrl: LOGIN, fetchImpl: (_u, init) => new Promise((resolve, reject) => {
      release = resolve;
      init.signal.addEventListener('abort', () => reject(new DOMException('a', 'AbortError')));
    }) });
    const p = s.login('a@b', 'pw');
    await s.logout(async () => undefined);
    release(json(200, { token: TOKEN }));
    assert.equal((await p).code, 'cancelled');
    assert.equal(s.token(), null);
  });

  test('the TV getter: frozen, not writable, not configurable, no `this`, and read by the frozen S2 readOperatorToken', async () => {
    let n = 0;
    const s = createSession({ adminLoginUrl: LOGIN, fetchImpl: async () => json(200, { token: n++ === 0 ? TOKEN : 'other.account' }) });
    const dashboardWindow = { closed: false };
    s.exposeToTv(dashboardWindow);
    const tvWindow = { opener: dashboardWindow };
    assert.equal(readOperatorToken(tvWindow), null, 'signed out: the TV sees no session');
    await s.login('a@b', 'pw');
    assert.equal(readOperatorToken(tvWindow), TOKEN);
    await s.login('c@d', 'pw');
    assert.equal(readOperatorToken(tvWindow), 'other.account', 'another account reaches the TV by itself');
    await s.logout(async () => undefined);
    assert.equal(readOperatorToken(tvWindow), null);

    const d = Object.getOwnPropertyDescriptor(dashboardWindow, 'physicalTvSession');
    assert.equal(d.writable, false);
    assert.equal(d.configurable, false);
    assert.equal(d.enumerable, false);
    assert.ok(Object.isFrozen(d.value));
    assert.deepEqual(Object.keys(d.value), ['token']);
    assert.throws(() => { 'use strict'; dashboardWindow.physicalTvSession = { token: () => 'x' }; }, TypeError);
    assert.throws(() => { d.value.token = () => 'x'; }, TypeError);
    assert.throws(() => s.exposeToTv(dashboardWindow), TypeError, 'defined once');
    const getToken = d.value.token;
    assert.equal(getToken(), null, 'works called on its own');
  });

  test('the token rule is the TV rule: the same limit, and every token the dashboard accepts the TV accepts', () => {
    assert.equal(TOKEN_MAX_LENGTH, TV_TOKEN_MAX_LENGTH);
    for (const t of [TOKEN, 'abc~+/._-==', 'a'.repeat(TOKEN_MAX_LENGTH)]) {
      assert.equal(isBearerToken(t), true);
      assert.equal(readOperatorToken({ opener: { closed: false, physicalTvSession: { token: () => t } } }), t);
    }
    for (const t of ['', 'a b', 'a\nb', '\u00e9', 'a'.repeat(TOKEN_MAX_LENGTH + 1), null, 1]) assert.equal(isBearerToken(t), false);
  });

  test('safeMessage: plain bounded text, a fallback for anything else', () => {
    assert.equal(safeMessage('  Session expired \r\n', 'f'), 'Session expired');
    assert.equal(safeMessage('\u2028\u0000', 'fallback'), 'fallback');
    assert.equal(safeMessage({ toString: () => 'x' }, 'fallback'), 'fallback');
    assert.equal(safeMessage('x'.repeat(1000), 'f').length, 200);
  });

  test('S3a source rules: no storage, cookie, message channel, logging, markup injection or timers that draw', () => {
    for (const f of ['api.js', 'config.js', 'rules.js', 'session.js', 'store.js']) {
      const code = readFileSync(new URL(`../${f}`, import.meta.url), 'utf8').replace(/\/\*[\s\S]*?\*\/|\/\/[^\n]*/g, '');
      assert.doesNotMatch(code, /localStorage|sessionStorage|indexedDB|document\.cookie|postMessage|BroadcastChannel|console\.|innerHTML|outerHTML|insertAdjacentHTML|document\.write|eval\(|new Function|setInterval|setTimeout/, f);
      assert.doesNotMatch(code, /location\.(search|hash|href\s*=)|history\.(push|replace)State/, f);
    }
    const fetchers = ['api.js', 'session.js'];
    for (const f of ['config.js', 'rules.js', 'store.js']) assert.doesNotMatch(readFileSync(new URL(`../${f}`, import.meta.url), 'utf8'), /fetch\(/, `${f} sends no request`);
    for (const f of fetchers) assert.match(readFileSync(new URL(`../${f}`, import.meta.url), 'utf8'), /credentials: 'omit'/);
  });
});
