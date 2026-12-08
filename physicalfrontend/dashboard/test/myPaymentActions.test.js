// An operator's own payment requests: myPaymentActions.js through the real api.js and the real store, against a fetch the test
// answers by hand with the backend's own DTOs (routes/subscriptions.ts mineDto, myPaymentDto) and refusals (src/http/errors.ts from
// SubscriptionServiceError). The exact requests (no operator id, no PIN, the price shown); a bad transaction id sends nothing; one
// request at a time; a refusal that means the tab is out of date loads it again; an answer that never arrived loads once; a main
// admin and an operator on an older backend send nothing; nothing is sent again by itself.
import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { createApi } from '../api.js';
import { createStore } from '../store.js';
import { MY_PAYMENT_BUSY, makeMyPaymentActions } from '../myPaymentActions.js';
import { TRANSACTION_PROBLEM } from '../myPaymentRules.js';

const BACKEND = new URL('../../../physicalbackend/src/', import.meta.url);
const { errorResponse } = await import(new URL('http/errors.ts', BACKEND).href);
const { SubscriptionServiceError } = await import(new URL('services/subscriptionService.ts', BACKEND).href);
const { mineDto, myPaymentDto } = await import(new URL('routes/subscriptions.ts', BACKEND).href);
const { actionsFor } = await import(new URL('domain/permissions.ts', BACKEND).href);

const refuse = (e) => errorResponse(e, { error() {} });
const json = (status, body) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
const T = '2026-12-02T09:00:00.000Z';
const OPERATOR = { userId: 'u_op', isMainAdmin: false, role: 'operator', actions: [...actionsFor('operator')], pinSet: true };
const ADMIN = { userId: 'u_admin', isMainAdmin: true, role: 'main_admin', actions: [...actionsFor('main_admin')], pinSet: true };
const STORED = (o = {}) => ({
  id: 'pay_1', userId: 'u_op', planCode: '7d', days: 7, priceSantim: 10_000, provider: 'cash', transactionId: null, receiptId: null, status: 'pending', flagCodes: [],
  review: null, decisionReason: null, createdBy: 'u_op', createdAt: T, expiresAt: '2026-12-03T09:00:00.000Z', decidedBy: null, decidedAt: null, version: 1, overdue: false, ...o,
});
const PLAN = { code: '7d', days: 7, priceSantim: 10_000, active: true, version: 2, updatedBy: 'u_admin', updatedAt: T };
const MINE = mineDto({ now: T, userId: 'u_op', status: 'none', subscription: null, plans: [PLAN], payments: [] });

function setup(o = {}) {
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
  const api = createApi({ baseUrl: 'http://localhost:4100', session: { snapshot: () => ({ token: 'tok', epoch: 1, signal: ctrl.signal }), isCurrent: (e) => e === 1, expired() {} }, fetchImpl });
  const store = createStore();
  store.set({ sessionStatus: 'signed_in', sessionInfo: o.info ?? OPERATOR, overview: { overview: { day: { timeZone: 'UTC' } } } });
  const said = [];
  const actions = makeMyPaymentActions({ api, store, say: (kind, text) => said.push({ kind, text }), notAllowed() {} });
  const take = (method, path) => {
    const i = pending.findIndex((p) => p.method === method && p.path === path);
    assert.ok(i >= 0, `a pending ${method} ${path}; pending: ${pending.map((p) => `${p.method} ${p.path}`).join(', ')}`);
    return pending.splice(i, 1)[0];
  };
  const settle = async () => { for (let i = 0; i < 10; i += 1) await new Promise((r) => setImmediate(r)); };
  return { store, actions, said, sent, pending, take, settle };
}

describe('operator payment actions', () => {
  test('open loads GET /subscriptions/mine into the slot; a main admin and an operator on an older backend send nothing', async () => {
    const t = setup();
    const p = t.actions.open();
    await t.settle();
    t.take('GET', '/subscriptions/mine').resolve(json(200, MINE));
    await p;
    assert.deepEqual(t.store.get().mySubscription, { mine: MINE, error: null });
    for (const info of [ADMIN, { ...OPERATOR, actions: OPERATOR.actions.filter((a) => a !== 'subscription.pay') }]) {
      const o = setup({ info });
      await o.actions.open();
      assert.deepEqual([o.sent, await o.actions.submit('7d', 'cash', '', 10_000)], [[], { kind: 'stale' }]);
    }
  });

  test('a failed load is kept on the tab next to the data before; it is said nowhere else', async () => {
    const t = setup();
    const p = t.actions.load();
    await t.settle();
    t.take('GET', '/subscriptions/mine').resolve(json(404, { error: 'Not found' }));
    assert.deepEqual(await p, { kind: 'failed' });
    assert.deepEqual(t.store.get().mySubscription, { error: { status: 404, code: 'not_found', message: 'Not found' } });
    assert.deepEqual(t.said, []);
  });

  test('cash: plan, method and the price shown; no operator id, no transaction id, no PIN; success says it waits for the main admin and reloads', async () => {
    const t = setup();
    const p = t.actions.submit('7d', 'cash', 'ignored for cash', 10_000);
    await t.settle();
    assert.equal(t.store.get().busy[MY_PAYMENT_BUSY], true);
    const c = t.take('POST', '/subscriptions/payments');
    assert.deepEqual(c.body, { plan: '7d', provider: 'cash', priceSantim: 10_000 });
    c.resolve(json(201, { payment: myPaymentDto(STORED()), expired: null }));
    assert.deepEqual(await p, { kind: 'done' });
    assert.deepEqual(t.said, [{ kind: 'success', text: 'Payment request sent: 7 days, waiting for the main admin.' }]);
    await t.settle();
    t.take('GET', '/subscriptions/mine').resolve(json(200, MINE));
    await t.settle();
    assert.equal(t.store.get().busy[MY_PAYMENT_BUSY], undefined, 'the lock released');
  });

  test('telebirr: the transaction id checked first (nothing sent when missing or malformed), then sent upper-cased; an expired earlier request is said', async () => {
    const t = setup();
    assert.deepEqual(await t.actions.submit('7d', 'telebirr', '  ', 10_000), { kind: 'invalid' });
    assert.deepEqual(await t.actions.submit('7d', 'telebirr', 'AB-1', 10_000), { kind: 'invalid' });
    assert.deepEqual(t.said.map((x) => x.text), [TRANSACTION_PROBLEM.empty, TRANSACTION_PROBLEM.invalid]);
    assert.deepEqual(t.sent, []);
    const p = t.actions.submit('7d', 'telebirr', ' chk1234567 ', 10_000);
    await t.settle();
    const c = t.take('POST', '/subscriptions/payments');
    assert.deepEqual(c.body, { plan: '7d', provider: 'telebirr', priceSantim: 10_000, transactionId: 'CHK1234567' });
    c.resolve(json(201, { payment: myPaymentDto(STORED({ provider: 'telebirr', transactionId: 'CHK1234567' })), expired: myPaymentDto(STORED({ id: 'pay_0', status: 'expired', overdue: true })) }));
    await p;
    assert.match(t.said.at(-1)?.text ?? '', /earlier request had waited past its window and is now marked expired/);
  });

  test('refusals: payment_open, transaction_in_use, price_changed and plan_not_offered are said and reload; one request at a time', async () => {
    for (const code of ['payment_open', 'transaction_in_use', 'price_changed', 'plan_not_offered']) {
      const t = setup();
      const p = t.actions.submit('7d', 'cash', '', 10_000);
      await t.settle();
      assert.deepEqual(await t.actions.submit('7d', 'cash', '', 10_000), { kind: 'busy' }, 'a second click while the first is out');
      t.take('POST', '/subscriptions/payments').resolve(refuse(new SubscriptionServiceError(code, 'x')));
      assert.deepEqual(await p, { kind: 'refused' });
      assert.equal(t.said.at(-1)?.kind, 'error');
      assert.match(t.said.at(-1)?.text ?? '', /^Payment request not sent: /);
      await t.settle();
      t.take('GET', '/subscriptions/mine');
      assert.equal(t.sent.filter((c) => c.method === 'POST').length, 1, `${code}: sent once`);
    }
  });

  test('the backend refusing a transaction id (missing, invalid, given for cash) is said in its own words through api.js; nothing reloads', async () => {
    const { paymentRequestOf } = await import(new URL('services/subscriptionService.ts', BACKEND).href);
    const refusalOf = (provider, tx) => {
      try {
        paymentRequestOf('7d', provider, tx, 10_000);
      } catch (e) {
        return e;
      }
      assert.fail('refused');
    };
    for (const [provider, tx, words] of [
      ['telebirr', undefined, /a Telebirr payment needs its transaction id\. Enter the Telebirr transaction id from your payment SMS\.$/],
      ['telebirr', 'AB-1', /the Telebirr transaction id is not valid\. A Telebirr transaction id is 6 to 32 letters and digits/],
      ['cash', 'CHK1234567', /a cash payment has no transaction id\./],
    ]) {
      const t = setup();
      const p = t.actions.submit('7d', 'cash', '', 10_000);
      await t.settle();
      const res = refuse(refusalOf(provider, tx));
      assert.equal(res.status, 400);
      t.take('POST', '/subscriptions/payments').resolve(res);
      assert.deepEqual(await p, { kind: 'refused' });
      assert.equal(t.said.at(-1)?.kind, 'error');
      assert.match(t.said.at(-1)?.text ?? '', words, `${provider} ${String(tx)}`);
      await t.settle();
      assert.deepEqual(t.pending, [], 'nothing loaded again: the tab is not out of date');
    }
  });

  test('an answer that never arrived is unconfirmed: nothing is sent again, the tab is loaded once', async () => {
    const t = setup();
    const p = t.actions.submit('15d', 'cash', '', 20_000);
    await t.settle();
    t.take('POST', '/subscriptions/payments').resolve(json(502, { error: 'bad gateway' }));
    assert.deepEqual(await p, { kind: 'uncertain' });
    assert.match(t.said.at(-1)?.text ?? '', /may or may not have been sent\. Nothing is sent again\./);
    await t.settle();
    t.take('GET', '/subscriptions/mine');
    assert.equal(t.sent.filter((c) => c.method === 'POST').length, 1);
  });
});
