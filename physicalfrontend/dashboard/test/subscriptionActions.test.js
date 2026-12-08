// The Subscriptions tab: subscriptionActions.js through the real api.js and the real store, against a fetch the test answers by
// hand. Answers are the backend's own: overviewDto and the other DTOs of routes/subscriptions.ts, and refusals made by
// src/http/errors.ts from SubscriptionServiceError and the PIN errors. The exact requests; one change at a time; no PIN in the
// store, a message, a URL or a read; local mistakes send nothing; a refusal that means the tab is out of date loads it again; an
// answer that never arrived is unconfirmed and loads once; an operator sends nothing; nothing is sent again by itself.
import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { createApi } from '../api.js';
import { createStore } from '../store.js';
import { SUBSCRIPTION_BUSY, makeSubscriptionActions } from '../subscriptionActions.js';
import { PRICE_PROBLEM, REASON_PROBLEM } from '../subscriptionRules.js';

const BACKEND = new URL('../../../physicalbackend/src/', import.meta.url);
const { errorResponse } = await import(new URL('http/errors.ts', BACKEND).href);
const { SubscriptionServiceError } = await import(new URL('services/subscriptionService.ts', BACKEND).href);
const { PinServiceError } = await import(new URL('services/pinService.ts', BACKEND).href);
const { overviewDto, planDto, paymentDto, subscriptionDto, historyDto } = await import(new URL('routes/subscriptions.ts', BACKEND).href);
const { actionsFor } = await import(new URL('domain/permissions.ts', BACKEND).href);

const QUIET_LOG = { error() {} };
const refuse = (e) => errorResponse(e, QUIET_LOG);
const json = (status, body) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
const PIN = '482915';
const T = '2026-12-02T09:00:00.000Z';
const ADMIN = { userId: 'u_admin', isMainAdmin: true, role: 'main_admin', actions: [...actionsFor('main_admin')], pinSet: true };
const OPERATOR = { userId: 'u_op', isMainAdmin: false, role: 'operator', actions: [...actionsFor('operator')], pinSet: true };
const PLAN = { code: '7d', days: 7, priceSantim: 10_000, active: true, version: 2, updatedBy: 'u_admin', updatedAt: T };
const SUB = { userId: 'u1', endsAt: '2026-12-09T09:00:00.000Z', suspendedAt: null, suspendedBy: null, suspendReason: null, version: 1, updatedBy: 'u_admin', updatedAt: T };
const PAYMENT = {
  id: 'pay-1', userId: 'u1', planCode: '7d', days: 7, priceSantim: 10_000, provider: 'cash', transactionId: null, receiptId: null, status: 'pending', flagCodes: [],
  review: null, decisionReason: null, createdBy: 'u1', createdAt: T, expiresAt: '2026-12-03T09:00:00.000Z', decidedBy: null, decidedAt: null, version: 1, overdue: false,
};
const OVERVIEW = overviewDto({
  now: T, gate: { enabled: false, version: 1, updatedBy: 'system', updatedAt: T }, plans: [PLAN],
  operators: [{ userId: 'u1', onAllowlist: true, status: 'none', subscription: null, lastPlanCode: null, lastPaidAt: null }], payments: [PAYMENT],
});
const HISTORY = [historyDto({ seq: 4, at: T, actorId: 'u1', action: 'payment.created', payload: { paymentId: 'pay-1' } })];

function fakeSession() {
  const ctrl = new AbortController();
  return { snapshot: () => ({ token: 'tok', epoch: 1, signal: ctrl.signal }), isCurrent: (e) => e === 1, expired() {} };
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
  const api = createApi({ baseUrl: 'http://localhost:4100', session: fakeSession(), fetchImpl });
  const store = createStore();
  store.set({ sessionStatus: 'signed_in', sessionInfo: o.info ?? ADMIN, overview: { overview: { day: { timeZone: 'Africa/Addis_Ababa' } } } });
  const said = [];
  const actions = makeSubscriptionActions({ api, store, say: (kind, text) => said.push({ kind, text }), notAllowed() {}, now: () => Date.parse(T) });
  const take = (method, path) => {
    const i = pending.findIndex((p) => p.method === method && p.path === path);
    assert.ok(i >= 0, `a pending ${method} ${path}; pending: ${pending.map((p) => `${p.method} ${p.path}`).join(', ')}`);
    return pending.splice(i, 1)[0];
  };
  const answerLoad = () => {
    take('GET', '/subscriptions').resolve(json(200, OVERVIEW));
    take('GET', '/subscriptions/history').resolve(json(200, { records: HISTORY }));
  };
  const noPin = () => {
    const isChange = (c) => c.method !== 'GET';
    const seen = JSON.stringify(store.get()) + JSON.stringify(said) + sent.map((c) => c.path + c.search).join() + JSON.stringify(sent.filter((c) => !isChange(c)).map((c) => c.body ?? null));
    assert.equal(seen.includes(PIN), false, 'the PIN is kept or shown');
  };
  const settle = async () => { for (let i = 0; i < 10; i += 1) await new Promise((r) => setImmediate(r)); };
  return { store, actions, said, sent, pending, take, answerLoad, noPin, settle };
}

describe('subscription actions', () => {
  test('open(): GET /subscriptions and GET /subscriptions/history?limit=100, read only; both kept in the store as answered', async () => {
    const t = setup();
    const p = t.actions.open();
    await t.settle();
    assert.deepEqual(t.sent.map((c) => [c.method, c.path, c.search, c.body]), [['GET', '/subscriptions', '', undefined], ['GET', '/subscriptions/history', '?limit=100', undefined]]);
    t.answerLoad();
    await p;
    const kept = /** @type {any} */ (t.store.get().subscriptions);
    assert.deepEqual(kept.overview.plans, [PLAN]);
    assert.deepEqual(kept.overview.payments, [PAYMENT]);
    assert.deepEqual(kept.history, HISTORY);
    assert.equal(kept.overview.gate.enabled, false);
  });

  test('a failed load is kept on the tab (status, code, the safe message), next to the data loaded before; a later load clears it', async () => {
    const t = setup();
    const first = t.actions.load();
    await t.settle();
    t.take('GET', '/subscriptions').resolve(json(404, { error: 'Not found' })); // a backend without the subscription routes
    t.take('GET', '/subscriptions/history').resolve(json(404, { error: 'Not found' }));
    assert.deepEqual(await first, { kind: 'failed' });
    assert.deepEqual(t.store.get().subscriptions, { error: { status: 404, code: 'not_found', message: 'Not found' } });
    assert.deepEqual(t.said, [], 'said on the tab, not as a message');
    const second = t.actions.load();
    await t.settle();
    t.answerLoad();
    await second;
    const third = t.actions.load();
    await t.settle();
    t.take('GET', '/subscriptions').resolve(json(500, { error: 'Internal server error', code: 'internal_error' })); // tables missing: 42P01 -> 500
    t.take('GET', '/subscriptions/history').resolve(json(500, { error: 'Internal server error', code: 'internal_error' }));
    await third;
    const kept = /** @type {any} */ (t.store.get().subscriptions);
    assert.deepEqual([kept.error.status, kept.error.code], [500, 'internal_error']);
    assert.deepEqual(kept.overview.plans, [PLAN], 'the data loaded before stays, marked as older by the view');
  });

  test('an operator sends nothing at all', async () => {
    const t = setup({ info: OPERATOR });
    await t.actions.open();
    assert.deepEqual(await t.actions.load(), { kind: 'stale' });
    assert.deepEqual(await t.actions.changePlan('7d', '100', true, 2, PIN), { kind: 'stale' });
    assert.deepEqual(await t.actions.decide('approve', 'pay-1', 'cash', 1, PIN), { kind: 'stale' });
    assert.deepEqual(await t.actions.suspension('suspend', 'u1', 'late', 1, PIN), { kind: 'stale' });
    assert.deepEqual(t.sent, []);
  });

  test('the exact change requests: the price in santim, the trimmed reason, the version shown, the PIN only in the body; then the tab is loaded again', async () => {
    const t = setup();
    const cases = [
      [() => t.actions.changePlan('7d', ' 350.50 ', false, 2, PIN), 'PATCH', '/subscriptions/plans/7d', { priceSantim: 35_050, active: false, expectedVersion: 2, pin: PIN }, { plan: planDto({ ...PLAN, priceSantim: 35_050, active: false, version: 3 }) }],
      [() => t.actions.decide('approve', 'pay-1', '  cash counted  ', 1, PIN), 'POST', '/subscriptions/payments/pay-1/approve', { reason: 'cash counted', expectedVersion: 1, pin: PIN },
        { payment: paymentDto({ ...PAYMENT, status: 'approved', review: 'manual', decisionReason: 'cash counted', decidedBy: 'u_admin', decidedAt: T, version: 2 }), subscription: subscriptionDto(SUB) }],
      [() => t.actions.decide('reject', 'pay-1', 'not received', 1, PIN), 'POST', '/subscriptions/payments/pay-1/reject', { reason: 'not received', expectedVersion: 1, pin: PIN },
        { payment: paymentDto({ ...PAYMENT, status: 'rejected', review: 'manual', decisionReason: 'not received', decidedBy: 'u_admin', decidedAt: T, version: 2 }) }],
      [() => t.actions.suspension('suspend', 'u1', 'late rent', 1, PIN), 'POST', '/subscriptions/operators/u1/suspend', { reason: 'late rent', expectedVersion: 1, pin: PIN }, { subscription: subscriptionDto({ ...SUB, suspendedAt: T, suspendedBy: 'u_admin', suspendReason: 'late rent', version: 2 }) }],
      [() => t.actions.suspension('reinstate', 'u1', 'settled', 2, PIN), 'POST', '/subscriptions/operators/u1/reinstate', { reason: 'settled', expectedVersion: 2, pin: PIN }, { subscription: subscriptionDto({ ...SUB, version: 3 }) }],
    ];
    for (const [run, method, path, body, answer] of cases) {
      const p = run();
      await t.settle();
      assert.equal(t.store.get().busy[SUBSCRIPTION_BUSY], true);
      const c = t.take(method, path);
      assert.deepEqual(c.body, body);
      c.resolve(json(200, answer));
      assert.deepEqual(await p, { kind: 'done' });
      await t.settle();
      t.answerLoad();
      await t.settle();
    }
    assert.equal(t.said.filter((m) => m.kind === 'success').length, 5);
    assert.match(t.said[1]?.text ?? '', /approved: the subscription was extended/);
    assert.equal(t.pending.length, 0, 'nothing else was sent');
    t.noPin();
  });

  test('local mistakes send nothing: a bad price, an empty or too long reason, an id the page cannot send', async () => {
    const t = setup();
    assert.deepEqual(await t.actions.changePlan('7d', '0.5', true, 2, PIN), { kind: 'invalid' });
    assert.deepEqual(await t.actions.decide('approve', 'pay-1', '   ', 1, PIN), { kind: 'invalid' });
    assert.deepEqual(await t.actions.decide('reject', 'pay-1', 'x'.repeat(501), 1, PIN), { kind: 'invalid' });
    assert.deepEqual(await t.actions.decide('approve', 'pay.1', 'ok', 1, PIN), { kind: 'invalid' });
    assert.deepEqual(await t.actions.suspension('suspend', 'svc:x', 'ok', 1, PIN), { kind: 'invalid' });
    assert.deepEqual(t.sent, []);
    assert.deepEqual(t.said.map((m) => m.text).slice(0, 3), [PRICE_PROBLEM.range, REASON_PROBLEM.empty, REASON_PROBLEM.long]);
  });

  test('one change at a time: a second one while the first runs is busy and sends nothing', async () => {
    const t = setup();
    const first = t.actions.decide('approve', 'pay-1', 'ok', 1, PIN);
    await t.settle();
    assert.deepEqual(await t.actions.decide('reject', 'pay-1', 'no', 1, PIN), { kind: 'busy' });
    assert.equal(t.sent.length, 1);
    t.take('POST', '/subscriptions/payments/pay-1/approve').resolve(refuse(new PinServiceError('pin_rejected', 'PIN rejected')));
    assert.deepEqual(await first, { kind: 'refused' });
    assert.equal(t.store.get().busy[SUBSCRIPTION_BUSY], undefined, 'the lock is released');
  });

  test('refusals: a PIN refusal reloads nothing; version_conflict, payment_final and already_suspended load the tab again; the words name what happened', async () => {
    const t = setup();
    const cases = [
      [new PinServiceError('pin_rejected', 'PIN rejected'), /Not approved: the PIN is wrong\./, false],
      [new SubscriptionServiceError('transaction_required', 'x'), /a Telebirr payment without a transaction id cannot be approved/, false],
      [new SubscriptionServiceError('payment_overdue', 'x'), /It can only be rejected/, false],
      [new SubscriptionServiceError('version_conflict', 'x'), /changed meanwhile/, true],
      [new SubscriptionServiceError('payment_final', 'x'), /already decided/, true],
    ];
    for (const [err, words, reload] of cases) {
      const p = t.actions.decide('approve', 'pay-1', 'ok', 1, PIN);
      await t.settle();
      t.take('POST', '/subscriptions/payments/pay-1/approve').resolve(refuse(err));
      assert.deepEqual(await p, { kind: 'refused' });
      assert.match(t.said.at(-1)?.text ?? '', words);
      await t.settle();
      assert.equal(t.pending.length, reload ? 2 : 0, `${err.code}: ${reload ? 'loaded again' : 'nothing loaded'}`);
      if (reload) t.answerLoad();
      await t.settle();
    }
    const s = t.actions.suspension('suspend', 'u1', 'late', 1, PIN);
    await t.settle();
    t.take('POST', '/subscriptions/operators/u1/suspend').resolve(refuse(new SubscriptionServiceError('already_suspended', 'x')));
    assert.deepEqual(await s, { kind: 'refused' });
    assert.match(t.said.at(-1)?.text ?? '', /^Not suspended: the subscription is already suspended/);
    t.noPin();
  });

  test('an answer that never arrived is unconfirmed: said so, the tab loaded once, nothing sent again', async () => {
    const t = setup();
    const p = t.actions.decide('approve', 'pay-1', 'ok', 1, PIN);
    await t.settle();
    t.take('POST', '/subscriptions/payments/pay-1/approve').resolve(json(502, { error: 'bad gateway' }));
    assert.deepEqual(await p, { kind: 'uncertain' });
    assert.match(t.said.at(-1)?.text ?? '', /may or may not have been approved\. Nothing is sent again\./);
    await t.settle();
    t.answerLoad();
    await t.settle();
    assert.equal(t.sent.filter((c) => c.method === 'POST').length, 1, 'the approval was sent once');
  });
});
