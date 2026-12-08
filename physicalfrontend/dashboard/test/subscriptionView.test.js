// The Subscriptions tab: subscriptionView.js on the fake DOM. An operator gets a note; a main admin whose backend does not offer
// subscriptions gets a note saying so (no request); the main admin gets the plans (a grid of cards), operators, payments and
// history as last loaded, each record as label and value rows; loading, a failed load (what it means), not loaded yet and an
// empty state in every list; the plan form and the confirm form bound to the entry and version they were opened for, closed
// when that entry changes; the PINs password fields, emptied on submit (valid or not) and by clear(); local checks send
// nothing; the payment filter with counts; every change control disabled while a change runs.
import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { buildSubscriptionPanel } from '../subscriptionView.js';
import { SUBSCRIPTIONS_BUSY, SUBSCRIPTION_BUSY } from '../subscriptionActions.js';
import { NOT_MAIN_ADMIN, NOT_OFFERED, PRICE_PROBLEM, REASON_PROBLEM } from '../subscriptionRules.js';
import { createStore, withBusy } from '../store.js';
import { all, byRole, fakeDocument, settle } from './fakeDom.js';

const PIN = '482915';
const T = '2026-12-02T09:00:00.000Z';
const ADMIN = { userId: 'u_admin', isMainAdmin: true, role: 'main_admin', actions: ['dashboard.view', 'subscription.manage'], pinSet: true };
const OLD_BACKEND_ADMIN = { userId: 'u_admin', isMainAdmin: true, role: 'main_admin', actions: ['dashboard.view', 'operator.manage', 'settings.change'], pinSet: true };
const OPERATOR = { userId: 'u_op', isMainAdmin: false, role: 'operator', actions: ['dashboard.view'], pinSet: true };
const SUB = { userId: 'u1', endsAt: '2026-12-09T09:00:00.000Z', suspendedAt: null, suspendedBy: null, suspendReason: null, version: 1, updatedBy: 'u_admin', updatedAt: T };
const PAY = (o = {}) => ({
  id: 'pay-1', userId: 'u2', planCode: '7d', days: 7, priceSantim: 10_000, provider: 'cash', transactionId: null, receiptId: null, status: 'pending', flagCodes: [],
  review: null, decisionReason: null, createdBy: 'u2', createdAt: T, expiresAt: '2026-12-03T09:00:00.000Z', decidedBy: null, decidedAt: null, version: 1, overdue: false, ...o,
});
const PLANS = [
  { code: '7d', days: 7, priceSantim: 10_000, active: true, version: 2, updatedBy: 'u_admin', updatedAt: T },
  { code: '15d', days: 15, priceSantim: null, active: false, version: 1, updatedBy: 'system', updatedAt: T },
  { code: '30d', days: 30, priceSantim: null, active: false, version: 1, updatedBy: 'system', updatedAt: T },
];
const DATA = (o = {}, history = [{ seq: 9, at: T, actorId: 'u_admin', action: 'payment.approved', payload: { paymentId: 'pay-0', userId: 'u1', days: 7, reason: 'cash' } }]) => ({
  overview: {
    now: T, gate: { enabled: false, version: 1 }, plans: PLANS,
    operators: [{ userId: 'u1', onAllowlist: true, status: 'active', subscription: SUB, lastPlanCode: '7d', lastPaidAt: T }, { userId: 'u2', onAllowlist: true, status: 'none', subscription: null, lastPlanCode: null, lastPaidAt: null }],
    payments: [PAY(), PAY({ id: 'pay-0', status: 'approved', review: 'manual', decisionReason: 'cash', decidedBy: 'u_admin', decidedAt: T, version: 2 })],
    ...o,
  },
  history,
  error: null,
});

function setup(o = {}) {
  const { doc } = fakeDocument();
  const store = createStore();
  store.set({ sessionStatus: 'signed_in', sessionInfo: o.info ?? ADMIN, overview: { overview: { day: { timeZone: 'UTC' } } } });
  if (o.data !== null) store.update((s) => ({ ...s, subscriptions: o.data ?? DATA() }));
  const sends = [];
  const field = (r) => all(panel.element).find((e) => e.getAttribute('data-role') === r) ?? null;
  const panel = buildSubscriptionPanel(doc, {
    onReload: async () => { sends.push({ op: 'reload' }); },
    onPlan: async (code, priceText, active, expectedVersion, pin) => { sends.push({ op: 'plan', code, priceText, active, expectedVersion, pin, pinFieldThen: field('plan-pin')?.value }); return { kind: 'done' }; },
    onDecide: async (verb, id, reason, expectedVersion, pin) => { sends.push({ op: verb, id, reason, expectedVersion, pin, pinFieldThen: field('subscription-pin')?.value }); return { kind: 'refused' }; },
    onSuspension: async (verb, userId, reason, expectedVersion, pin) => { sends.push({ op: verb, userId, reason, expectedVersion, pin }); return { kind: 'done' }; },
  });
  store.subscribe(panel.update);
  panel.update(store.get());
  const role = (r) => byRole(panel.element, r);
  const click = (r) => role(r).dispatch('click');
  return { store, panel, sends, role, field, click };
}

describe('the Subscriptions tab', () => {
  test('an operator gets nothing of this panel (their page is myPaymentView.js); signed out is a note; a main admin on an older backend sees why; no request', () => {
    const o = setup({ info: OPERATOR });
    assert.deepEqual([o.panel.element.childNodes.length, o.role('plans-card'), o.role('subscriptions-note')], [0, null, null]);
    o.store.set({ sessionStatus: 'signed_out', sessionInfo: null });
    assert.equal(o.role('subscriptions-note')?.textContent, NOT_MAIN_ADMIN);
    const old = setup({ info: OLD_BACKEND_ADMIN, data: null });
    assert.equal(old.role('subscriptions-note')?.textContent, NOT_OFFERED);
    assert.equal(old.role('subscriptions-reload'), null);
    assert.deepEqual([...o.sends, ...old.sends], []);
  });

  test('the main admin: the plans grid, operators, payments and history, each record as label and value rows', () => {
    const a = setup();
    for (const r of ['plans-card', 'operator-subscriptions-card', 'payments-card', 'subscription-history-card']) assert.ok(a.role(r), r);
    assert.equal(a.role('plans-list').getAttribute('class'), 'grid', 'the dashboard grid: 4, 2 or 1 columns by width');
    assert.match(a.role('subscriptions-gate').textContent, /^Subscription gate: off\./);
    assert.match(a.role('plan-7d').textContent, /^7-day planPrice100\.00 ETBStatusActive \(offered\)Version2/);
    assert.match(a.role('plan-15d').textContent, /PriceNo price setStatusInactive/);
    assert.ok(a.role('plan-30d'));
    assert.equal(a.role('plan-hint').getAttribute('data-role'), 'plan-hint', 'how to change a plan');
    assert.match(a.role('operator-subscription-u1').textContent, /^Operator u1Plan7-day plan \(last paid .*\)StatusActiveExpires09 Dec 2026, 12:00Days left7SuspensionNot suspended/);
    assert.ok(a.role('subscription-suspend-u1'));
    assert.equal(a.role('subscription-suspend-u2'), null, 'never paid: nothing to suspend');
    assert.match(a.role('payment-pay-1').textContent, /Operatoru2Plan7-day planAmount100\.00 ETBMethodCashReferenceNone \(cash\)StatusPending/);
    assert.match(a.role('subscription-history-9').textContent, /Payment approved \(operator u1; payment pay-0; 7 days; reason: cash\), by u_admin$/);
  });

  test('the payment filter with counts: Pending by default; All shows every payment; an empty filter says so', () => {
    const t = setup();
    assert.deepEqual(['open', 'approved', 'rejected', 'all'].map((f) => t.role(`payments-filter-${f}`).textContent), ['Pending (1)', 'Approved (1)', 'Rejected (0)', 'All (2)']);
    assert.ok(t.role('payment-pay-1'));
    assert.equal(t.role('payment-pay-0'), null);
    assert.equal(t.role('payments-filter-open').disabled, true);
    t.click('payments-filter-all');
    assert.ok(t.role('payment-pay-0'));
    assert.match(t.role('payment-pay-0').textContent, /DecidedReasoncash|Decided.*by u_admin \(by hand\)Reasoncash/);
    assert.equal(t.role('payment-approve-pay-0'), null, 'a decided payment has no buttons');
    t.click('payments-filter-rejected');
    assert.equal(t.role('payments-empty').textContent, 'No rejected payments.');
  });

  test('empty states: no operators, no payments, no history', () => {
    const t = setup({ data: DATA({ operators: [], payments: [] }, []) });
    assert.match(t.role('operator-subscriptions-empty').textContent, /^No operators and no subscriptions yet\./);
    assert.equal(t.role('payments-empty').textContent, 'No payment requests yet. Operators send them; none has been made.');
    assert.equal(t.role('subscription-history-empty').textContent, 'No subscription or payment decisions recorded yet.');
    assert.ok(t.role('plan-7d'), 'the three plans are always there');
  });

  test('loading, not loaded yet, and a failed load: said on the tab with what it means; older data kept and marked', () => {
    const t = setup({ data: null });
    assert.equal(t.role('subscriptions-load').textContent, 'Not loaded yet. Use Reload subscriptions.');
    assert.equal(t.role('plans-list'), null);
    t.click('subscriptions-reload');
    assert.deepEqual(t.sends, [{ op: 'reload' }]);
    t.store.update((s) => withBusy(s, SUBSCRIPTIONS_BUSY, true));
    assert.equal(t.role('subscriptions-load').textContent, 'Loading subscriptions…');
    assert.equal(t.role('subscriptions-reload').disabled, true);
    t.store.update((s) => ({ ...withBusy(s, SUBSCRIPTIONS_BUSY, false), subscriptions: { error: { status: 404, code: 'not_found', message: 'x' } } }));
    assert.match(t.role('subscriptions-error').textContent, /does not have the subscription routes/);
    assert.equal(t.role('plans-list'), null);
    t.store.update((s) => ({ ...s, subscriptions: { error: { status: 500, code: 'internal_error', message: 'x' } } }));
    assert.match(t.role('subscriptions-error').textContent, /migration 0011 may not be applied/);
    t.store.update((s) => ({ ...s, subscriptions: { ...DATA(), error: { status: 503, code: 'database_unavailable', message: 'x' } } }));
    assert.match(t.role('subscriptions-load').textContent, /\(the last load failed: this is older data\)\.$/);
    assert.ok(t.role('plan-7d'));
  });

  test('approve: the confirm form for that payment and version; the PIN emptied at once; a missing reason or a bad PIN sends nothing', async () => {
    const t = setup();
    t.click('payment-approve-pay-1');
    assert.match(t.role('subscription-confirm-question').textContent, /^Approve payment pay-1\?/);
    t.field('subscription-reason').value = '  ';
    t.field('subscription-pin').value = PIN;
    t.role('subscription-confirm-form').dispatch('submit');
    assert.equal(t.field('subscription-pin').value, '', 'emptied even when nothing is sent');
    assert.equal(t.role('subscription-confirm-error').textContent, REASON_PROBLEM.empty);
    t.field('subscription-reason').value = 'cash counted';
    t.field('subscription-pin').value = '12';
    t.role('subscription-confirm-form').dispatch('submit');
    assert.match(t.role('subscription-confirm-error').textContent, /^The PIN /);
    assert.deepEqual(t.sends, []);
    t.field('subscription-pin').value = PIN;
    t.role('subscription-confirm-form').dispatch('submit');
    await settle();
    assert.deepEqual(t.sends, [{ op: 'approve', id: 'pay-1', reason: 'cash counted', expectedVersion: 1, pin: PIN, pinFieldThen: '' }]);
    assert.ok(t.role('subscription-confirm-form'), 'a refusal keeps the form open');
    t.store.update((s) => ({ ...s, subscriptions: DATA({ payments: [PAY({ version: 2 })] }) }));
    assert.equal(t.role('subscription-confirm-form'), null, 'the payment changed meanwhile: the form closes');
  });

  test('plan edit: the price field starts with the plan; a bad price sends nothing; the version shown is sent', async () => {
    const t = setup();
    t.click('plan-edit-7d');
    assert.equal(t.role('plan-form-title').textContent, 'Change the 7d plan');
    assert.equal(t.field('plan-price').value, '100.00');
    assert.equal(t.field('plan-active').checked, true);
    t.field('plan-price').value = '0.10';
    t.field('plan-pin').value = PIN;
    t.role('plan-form').dispatch('submit');
    assert.equal(t.field('plan-pin').value, '');
    assert.equal(t.role('plan-error').textContent, PRICE_PROBLEM.range);
    t.field('plan-price').value = '350';
    t.field('plan-active').checked = false;
    t.field('plan-pin').value = PIN;
    t.role('plan-form').dispatch('submit');
    await settle();
    assert.deepEqual(t.sends, [{ op: 'plan', code: '7d', priceText: '350', active: false, expectedVersion: 2, pin: PIN, pinFieldThen: '' }]);
    assert.equal(t.role('plan-form'), null, 'done: the form closes');
    assert.ok(t.role('plan-hint'));
  });

  test('suspend with a reason; busy disables every change control; clear() empties every field', async () => {
    const t = setup();
    t.click('subscription-suspend-u1');
    t.field('subscription-reason').value = 'late';
    t.store.update((s) => withBusy(s, SUBSCRIPTION_BUSY, true));
    for (const r of ['subscription-confirm-submit', 'subscription-suspend-u1', 'payment-approve-pay-1', 'plan-edit-7d']) assert.equal(t.role(r).disabled, true, r);
    t.store.update((s) => withBusy(s, SUBSCRIPTION_BUSY, false));
    t.field('subscription-pin').value = PIN;
    t.role('subscription-confirm-form').dispatch('submit');
    await settle();
    assert.deepEqual(t.sends, [{ op: 'suspend', userId: 'u1', reason: 'late', expectedVersion: 1, pin: PIN }]);
    t.click('payment-reject-pay-1');
    t.field('subscription-reason').value = 'typed';
    t.field('subscription-pin').value = PIN;
    t.panel.clear();
    assert.deepEqual([t.field('subscription-reason').value, t.field('subscription-pin').value], ['', '']);
  });
});
