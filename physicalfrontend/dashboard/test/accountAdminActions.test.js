// B3d: accountAdminActions.js and passwordActions.js against a real store and a scripted api. The account actions: only the main
// admin sends anything; one change at a time; the temporary password goes back to the caller and nowhere else (not the store, not a
// message); refusals said once, with the field; an answer that never arrived is never sent again and the list is loaded once; a
// stale answer (the session changed) drops the temporary password; 403 not_operator signs out. The password actions: only a
// Physical operator session; local mistakes send nothing; the new token replaces the old one only in the same epoch.
import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { ACCOUNT_BUSY, makeAccountAdminActions } from '../accountAdminActions.js';
import { PASSWORD_BUSY, makePasswordActions } from '../passwordActions.js';
import { createStore } from '../store.js';
import { sessionInfo } from './fakeBackend.js';

const TEMP = 'Temp-Start42Pass';
const PIN = '271828';
const ACC = { userId: 'pa_aaaaaaaaaaaaaaaaaaaaaaaaaa', username: 'abebe.k', fullName: 'Abebe Kebede', phone: '+251911223344', location: 'Bole', mustChangePassword: true, version: 1, createdAt: '2026-12-06T07:00:00.000Z', createdBy: 'u_admin', onAllowlist: true, suspended: false };
const RAW = { username: ' abebe.k ', fullName: 'Abebe Kebede', phone: '0911223344', location: 'Bole' };
const fail = (status, code, extra = {}) => Object.assign(new Error(extra.message ?? `refused ${code}`), { status, code, details: extra.details ?? {} });
const deferred = () => {
  let resolve;
  const promise = new Promise((r) => { resolve = r; });
  return { promise, resolve };
};

function setup(o = {}) {
  const store = createStore();
  const admin = sessionInfo({ userId: 'u_admin', role: 'main_admin', isMainAdmin: true, actions: ['operator.manage'] });
  store.set({ sessionStatus: 'signed_in', sessionInfo: o.session ?? admin });
  const said = [];
  const calls = [];
  let signedOut = 0;
  const api = {
    operatorAccounts: async () => { calls.push(['list']); return o.list ?? [ACC]; },
    createOperatorAccount: async (v, pin) => { calls.push(['create', v, pin]); return o.create ? o.create() : { account: ACC, temporaryPassword: TEMP }; },
    resetOperatorPassword: async (id, pin) => { calls.push(['reset', id, pin]); return o.reset ? o.reset() : { account: ACC, temporaryPassword: TEMP }; },
  };
  const a = makeAccountAdminActions({ api, store, say: (k, t) => said.push([k, t]), notAllowed: () => { signedOut += 1; }, now: () => Date.UTC(2026, 11, 6, 9) });
  return { a, store, said, calls, signedOut: () => signedOut };
}
const nothingKept = (t) => {
  const all = JSON.stringify(t.store.get()) + JSON.stringify(t.said);
  assert.equal(all.includes(TEMP), false, 'the temporary password is kept or said');
  assert.equal(all.includes(PIN), false, 'the PIN is kept or said');
};

describe('B3d account actions', () => {
  test('create: the trimmed fields and the PIN sent once; issued carries the temporary password; the list loaded again; nothing kept', async () => {
    const t = setup();
    const o = await t.a.create(RAW, PIN);
    assert.deepEqual(o, { kind: 'issued', what: 'create', userId: ACC.userId, username: 'abebe.k', temporaryPassword: TEMP });
    assert.deepEqual(t.calls[0], ['create', { username: 'abebe.k', fullName: 'Abebe Kebede', phone: '0911223344', location: 'Bole' }, PIN]);
    await new Promise((r) => setImmediate(r));
    assert.deepEqual(t.calls.map((c) => c[0]), ['create', 'list']);
    assert.deepEqual(t.store.get().operatorAccounts, { list: [ACC] });
    assert.deepEqual(t.said.map((s) => s[0]), ['success']);
    assert.equal(t.store.get().busy[ACCOUNT_BUSY], undefined, 'the lock released');
    nothingKept(t);
  });

  test('only the main admin: an operator or a signed-out page sends nothing', async () => {
    const t = setup({ session: sessionInfo() });
    assert.deepEqual(await t.a.create(RAW, PIN), { kind: 'stale' });
    assert.deepEqual(await t.a.resetPassword(ACC.userId, 'abebe.k', PIN), { kind: 'stale' });
    await t.a.open();
    assert.deepEqual(t.calls, []);
  });

  test('one change at a time; an empty field or a bad id sends nothing', async () => {
    const d = deferred();
    const t = setup({ create: () => d.promise });
    const first = t.a.create(RAW, PIN);
    assert.deepEqual(await t.a.resetPassword(ACC.userId, 'abebe.k', PIN), { kind: 'busy' });
    d.resolve({ account: ACC, temporaryPassword: TEMP });
    assert.equal((await first).kind, 'issued');
    const u = setup();
    assert.deepEqual(await u.a.create({ ...RAW, location: '  ' }, PIN), { kind: 'invalid', field: 'location', message: 'Enter the location.' });
    assert.equal((await u.a.resetPassword('bad id/../x', 'x', PIN)).kind, 'invalid');
    assert.deepEqual(u.calls, []);
  });

  test('refusals: said once with the field; a missing account reloads the list; 403 not_operator signs out', async () => {
    const t = setup({ create: () => { throw fail(400, 'invalid_input', { details: { field: 'phone', reason: 'format' } }); } });
    assert.deepEqual(await t.a.create(RAW, PIN), { kind: 'refused', field: 'phone' });
    assert.match(t.said[0][1], /^Account not created: Phone number/);
    const u = setup({ create: () => { throw fail(409, 'username_taken'); } });
    assert.deepEqual(await u.a.create(RAW, PIN), { kind: 'refused', field: 'username' });
    const v = setup({ reset: () => { throw fail(404, 'account_not_found'); } });
    assert.deepEqual(await v.a.resetPassword(ACC.userId, 'abebe.k', PIN), { kind: 'refused' });
    await new Promise((r) => setImmediate(r));
    assert.deepEqual(v.calls.map((c) => c[0]), ['reset', 'list']);
    const w = setup({ reset: () => { throw fail(403, 'not_operator'); } });
    assert.deepEqual(await w.a.resetPassword(ACC.userId, 'abebe.k', PIN), { kind: 'stale' });
    assert.equal(w.signedOut(), 1);
    assert.deepEqual(w.said, []);
    for (const x of [t, u, v, w]) nothingKept(x);
  });

  test('an answer that never arrived: uncertain, never sent again, the list loaded once', async () => {
    const t = setup({ create: () => { throw fail(0, 'network'); } });
    assert.deepEqual(await t.a.create(RAW, PIN), { kind: 'uncertain' });
    await new Promise((r) => setImmediate(r));
    assert.deepEqual(t.calls.map((c) => c[0]), ['create', 'list']);
    assert.match(t.said[0][1], /may or may not have been created/);
  });

  test('a stale answer: the session changed meanwhile; the temporary password dropped, nothing said', async () => {
    const d = deferred();
    const t = setup({ reset: () => d.promise });
    const p = t.a.resetPassword(ACC.userId, 'abebe.k', PIN);
    t.store.reset();
    d.resolve({ account: ACC, temporaryPassword: TEMP });
    assert.deepEqual(await p, { kind: 'stale' });
    assert.deepEqual(t.said, []);
    nothingKept(t);
  });
});

describe('B3d password actions', () => {
  function pw(o = {}) {
    const store = createStore();
    let epoch = 1;
    let token = 'pbs_old';
    const said = [];
    const calls = [];
    const session = {
      snapshot: () => (token === null ? null : { epoch }),
      kind: () => o.kind ?? 'operator',
      replaceToken: (tk, e) => {
        if (e !== epoch) return false;
        token = tk;
        epoch += 1;
        return true;
      },
    };
    const api = { changePassword: async (c, n, r) => { calls.push([c, n, r]); if (o.before) o.before(); return o.answer ? o.answer() : { token: 'pbs_new', account: { username: 'abebe.k', mustChangePassword: false } }; } };
    const p = makePasswordActions({ api, session, store, say: (k, t) => said.push([k, t]) });
    return { p, store, said, calls, token: () => token, bump: () => { epoch += 1; } };
  }

  test('a change: sent once; the new token replaces the old one; success said; nothing kept', async () => {
    const t = pw();
    assert.deepEqual(await t.p.change('Old-Pass42abc', 'Blue-Nile42Morning', 'Blue-Nile42Morning'), { ok: true });
    assert.deepEqual(t.calls, [['Old-Pass42abc', 'Blue-Nile42Morning', 'Blue-Nile42Morning']]);
    assert.equal(t.token(), 'pbs_new');
    assert.deepEqual(t.said, [['success', 'Password changed. Use the new password the next time you sign in.']]);
    assert.equal(JSON.stringify(t.store.get()).includes('Blue-Nile42Morning'), false);
    assert.equal(t.store.get().busy[PASSWORD_BUSY], undefined);
  });

  test('local mistakes and an admin-system session send nothing', async () => {
    const t = pw();
    assert.deepEqual(await t.p.change('c', 'Blue-Nile42Morning', 'other'), { ok: false, message: 'The two new passwords do not match. Type them again.' });
    const a = pw({ kind: 'admin' });
    assert.match((await a.p.change('c', 'n', 'n')).message, /operator account/);
    assert.deepEqual([...t.calls, ...a.calls], []);
  });

  test('refused by the backend: its words; the session changed meanwhile: the token not replaced, nothing said', async () => {
    const t = pw({ answer: () => { throw fail(403, 'current_password_incorrect'); } });
    assert.match((await t.p.change('wrong', 'Blue-Nile42Morning', 'Blue-Nile42Morning')).message, /^The current password is wrong\./);
    const v = pw({ before: () => v.bump() });
    assert.deepEqual(await v.p.change('Old-Pass42abc', 'Blue-Nile42Morning', 'Blue-Nile42Morning'), { ok: false, message: '' });
    assert.equal(v.token(), 'pbs_old');
    assert.deepEqual(v.said, []);
  });
});
