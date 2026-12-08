// B3d: the Physical operator sign-in of session.js. One POST of username and password to the physicalbackend's /auth/login (never to
// the admin login URL), without cookies; the token held in memory only; a sign-in with a temporary password says so (signed_in with
// passwordChange); every refusal keeps its code and says it in words (wrong password, lockout with its wait, disabled, suspended);
// kind() tells the two sign-ins apart; replaceToken swaps the token only in the epoch it was asked in; the TV getter sees the
// current token.
import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { createSession } from '../session.js';

const LOGIN = 'http://127.0.0.1:4599/api/admin/login';
const API = 'http://localhost:4100';
const PTOKEN = `pbs_${'A'.repeat(43)}`;
const PTOKEN2 = `pbs_${'B'.repeat(43)}`;
const ADMIN_TOKEN = 'eyJhbGciOiJIUzI1NiJ9.eyJ1c2VySWQiOiJhIn0.c2ln';
const PW = 'Temp-Pass42xyzAB';
const json = (status, body, headers = {}) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json', ...headers } });
const ok = (must = false) => json(200, { token: PTOKEN, session: { sessionId: 'ps_x', createdAt: 'a', expiresAt: 'b' }, account: { userId: 'pa_x', username: 'abebe.k', fullName: 'Abebe Kebede', location: 'Bole', mustChangePassword: must, version: 1 } });

function server(answer) {
  const calls = [];
  return {
    calls,
    fetchImpl: async (url, init) => {
      calls.push({ url, init, body: JSON.parse(init.body) });
      const r = typeof answer === 'function' ? answer(url, calls.length) : answer;
      return r.clone();
    },
  };
}

describe('B3d operator sign-in', () => {
  test('one POST of the trimmed username and the password to the backend /auth/login, without cookies; the token held; kind operator', async () => {
    const be = server(ok());
    const changes = [];
    const s = createSession({ adminLoginUrl: LOGIN, apiBase: API, fetchImpl: be.fetchImpl, onChange: (c) => changes.push(c) });
    assert.equal(s.kind(), null);
    assert.deepEqual(await s.loginOperator('  abebe.k ', PW), { ok: true });
    assert.equal(be.calls.length, 1);
    assert.equal(be.calls[0].url, `${API}/auth/login`);
    assert.deepEqual(be.calls[0].body, { username: 'abebe.k', password: PW });
    for (const [k, v] of Object.entries({ method: 'POST', credentials: 'omit', cache: 'no-store', redirect: 'error', referrerPolicy: 'no-referrer' })) assert.equal(be.calls[0].init[k], v);
    assert.equal(s.token(), PTOKEN);
    assert.equal(s.kind(), 'operator');
    assert.deepEqual(changes, [{ kind: 'signed_in' }], 'no password change required');
    assert.equal(JSON.stringify(Object.entries(s)).includes(PW), false, 'the password is not kept');
    const win = {};
    s.exposeToTv(win);
    assert.equal(win.physicalTvSession.token(), PTOKEN, 'the TV reads the operator token like any other');
  });

  test('a temporary password: signed_in carries the account that must change it first', async () => {
    const changes = [];
    const s = createSession({ adminLoginUrl: LOGIN, apiBase: API, fetchImpl: server(ok(true)).fetchImpl, onChange: (c) => changes.push(c) });
    assert.deepEqual(await s.loginOperator('abebe.k', PW), { ok: true });
    assert.deepEqual(changes, [{ kind: 'signed_in', passwordChange: { username: 'abebe.k', fullName: 'Abebe Kebede' } }]);
  });

  test('refusals keep their codes and say why: wrong password, lockout with its wait, disabled, suspended, unavailable, bad answers', async () => {
    const cases = [
      [json(401, { error: 'Username or password is incorrect', code: 'invalid_credentials' }), 'invalid_credentials', /^Username or password is incorrect$/],
      [json(429, { error: 'Too many failed sign-in attempts: try again later', code: 'login_locked' }, { 'Retry-After': '540' }), 'rate_limited', /try again in about 9 minutes/],
      [json(429, { error: 'x', code: 'login_locked' }, { 'Retry-After': '30' }), 'rate_limited', /about 1 minute\./],
      [json(429, { error: 'x', code: 'login_locked' }), 'rate_limited', /try again later/],
      [json(403, { error: 'This account is disabled', code: 'account_disabled' }), 'account_disabled', /disabled\. Ask the main admin/],
      [json(403, { error: 'This account is suspended', code: 'subscription_suspended' }), 'subscription_suspended', /subscription is suspended/],
      [json(503, { error: 'Login attempts cannot be checked', code: 'login_check_unavailable' }), 'unavailable', /not available/],
      [json(200, { token: 'not a token!', account: {} }), 'bad_response', /cannot use/],
      [json(200, { token: PTOKEN }), 'bad_response', /cannot use/],
    ];
    for (const [answer, code, words] of cases) {
      const changes = [];
      const s = createSession({ adminLoginUrl: LOGIN, apiBase: API, fetchImpl: server(answer).fetchImpl, onChange: (c) => changes.push(c) });
      const r = await s.loginOperator('abebe.k', PW);
      assert.equal(r.ok, false);
      assert.equal(r.code, code, code);
      assert.match(r.message, words);
      assert.equal(r.message.includes(PW), false);
      assert.equal(s.token(), null);
      assert.deepEqual(changes, []);
    }
    const down = createSession({ adminLoginUrl: LOGIN, apiBase: API, fetchImpl: async () => { throw new TypeError('fetch failed'); } });
    assert.equal((await down.loginOperator('abebe.k', PW)).code, 'unavailable');
    const empty = createSession({ adminLoginUrl: LOGIN, apiBase: API, fetchImpl: async () => { throw new Error('not called'); } });
    assert.equal((await empty.loginOperator('  ', PW)).code, 'invalid_input');
    assert.equal((await empty.loginOperator('abebe.k', '')).code, 'invalid_input');
    const unset = createSession({ adminLoginUrl: LOGIN, fetchImpl: async () => { throw new Error('not called'); } });
    assert.equal((await unset.loginOperator('abebe.k', PW)).code, 'unavailable', 'no API base: nothing sent');
  });

  test('the two sign-ins go to their own servers; kind follows the latest one', async () => {
    const be = server((url) => (url === LOGIN ? json(200, { token: ADMIN_TOKEN }) : ok()));
    const s = createSession({ adminLoginUrl: LOGIN, apiBase: API, fetchImpl: be.fetchImpl });
    await s.login('admin@physical-local.invalid', 'admin-pw');
    assert.equal(s.kind(), 'admin');
    await s.loginOperator('abebe.k', PW);
    assert.equal(s.kind(), 'operator');
    assert.deepEqual(be.calls.map((c) => [c.url, Object.keys(c.body).sort().join()]), [[LOGIN, 'email,password'], [`${API}/auth/login`, 'password,username']]);
  });

  test('replaceToken: only in the epoch it was asked in, only a bearer token; a new epoch (signed_in) and the same kind', async () => {
    const changes = [];
    const s = createSession({ adminLoginUrl: LOGIN, apiBase: API, fetchImpl: server(ok(true)).fetchImpl, onChange: (c) => changes.push(c) });
    await s.loginOperator('abebe.k', PW);
    const before = s.snapshot();
    assert.equal(s.replaceToken('not a token!', before.epoch), false);
    assert.equal(s.replaceToken(PTOKEN2, before.epoch + 1), false, 'another epoch');
    assert.equal(s.token(), PTOKEN);
    assert.equal(s.replaceToken(PTOKEN2, before.epoch), true);
    assert.equal(s.token(), PTOKEN2);
    assert.equal(s.kind(), 'operator');
    assert.equal(before.signal.aborted, true, 'every request of the old token is aborted');
    assert.notEqual(s.snapshot().epoch, before.epoch);
    assert.deepEqual(changes.at(-1), { kind: 'signed_in' }, 'no password change any more');
    await s.logout(async () => true);
    assert.equal(s.replaceToken(PTOKEN, s.snapshot()?.epoch ?? 0), false, 'signed out: nothing to replace');
    assert.equal(s.token(), null);
    assert.equal(s.kind(), null);
  });
});
