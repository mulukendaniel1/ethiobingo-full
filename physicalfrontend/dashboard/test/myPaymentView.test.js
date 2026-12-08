// An operator's own payment requests: myPaymentView.js on the fake DOM. Only an operator gets the page ('pay'); an operator on an
// older backend gets a note; anyone else gets nothing here. The subscription, the plans offered (a grid of cards with the price,
// never typed), the form (Telebirr with its transaction id, or cash), the open request instead of the form, the overdue note, the
// last requests with the main admin's reason; loading, a failed load and empty states; no password field; clear() empties the form.
import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { buildMyPaymentPanel } from '../myPaymentView.js';
import { MY_PAYMENT_BUSY, MY_SUBSCRIPTION_BUSY } from '../myPaymentActions.js';
import { CASH_NOTE, PAY_NOT_OFFERED, TELEBIRR_NOTE } from '../myPaymentRules.js';
import { createStore, withBusy } from '../store.js';
import { all, byRole, fakeDocument, settle } from './fakeDom.js';

const T = '2026-12-02T09:00:00.000Z';
const OPERATOR = { userId: 'u_op', isMainAdmin: false, role: 'operator', actions: ['dashboard.view', 'subscription.pay'], pinSet: true };
const OLD_OPERATOR = { userId: 'u_op', isMainAdmin: false, role: 'operator', actions: ['dashboard.view'], pinSet: true };
const ADMIN = { userId: 'u_admin', isMainAdmin: true, role: 'main_admin', actions: ['dashboard.view', 'subscription.manage'], pinSet: true };
const PAY = (o = {}) => ({
  id: 'pay_1', planCode: '7d', days: 7, priceSantim: 10_000, provider: 'cash', transactionId: null, status: 'pending', decisionReason: null,
  createdAt: T, expiresAt: '2026-12-03T09:00:00.000Z', decidedAt: null, overdue: false, ...o,
});
const PLANS = [{ code: '7d', days: 7, priceSantim: 10_000 }, { code: '30d', days: 30, priceSantim: 35_000 }];
const MINE = (o = {}) => ({ mine: { now: T, userId: 'u_op', status: 'none', subscription: null, plans: PLANS, payments: [], ...o }, error: null });

function setup(o = {}) {
  const { doc } = fakeDocument();
  const store = createStore();
  store.set({ sessionStatus: 'signed_in', sessionInfo: o.info ?? OPERATOR, overview: { overview: { day: { timeZone: 'UTC' } } } });
  if (o.data !== null) store.update((s) => ({ ...s, mySubscription: o.data ?? MINE() }));
  const sends = [];
  const panel = buildMyPaymentPanel(doc, {
    onReload: async () => { sends.push({ op: 'reload' }); },
    onSubmit: async (plan, provider, transactionText, priceSantim) => { sends.push({ op: 'submit', plan, provider, transactionText, priceSantim }); return { kind: o.outcome ?? 'done' }; },
  });
  store.subscribe(panel.update);
  panel.update(store.get());
  const role = (r) => byRole(panel.element, r);
  const click = (r) => role(r).dispatch('click');
  return { store, panel, sends, role, click };
}

describe('the Subscriptions tab of an operator', () => {
  test('only an operator offered subscription.pay gets the page; an operator on an older backend gets a note; a main admin nothing here', () => {
    assert.ok(setup().role('my-subscription-page'));
    const old = setup({ info: OLD_OPERATOR });
    assert.deepEqual([old.role('my-subscription-note')?.textContent, old.role('my-subscription-page')], [PAY_NOT_OFFERED, null]);
    assert.equal(setup({ info: ADMIN }).panel.element.childNodes.length, 0);
    assert.equal(all(setup().panel.element).some((e) => e.getAttribute('type') === 'password'), false, 'no PIN here');
  });

  test('the subscription, the plans offered as a grid with their price, and the empty request list', () => {
    const t = setup();
    assert.match(t.role('my-subscription-card').textContent, /StatusNo subscription yetExpiresNever paidDays left—/);
    assert.equal(t.role('my-plans-list').getAttribute('class'), 'grid');
    assert.match(t.role('my-plan-7d').textContent, /^7-day planPrice100\.00 ETBDays7Choose…$/);
    assert.match(t.role('my-plan-30d').textContent, /Price350\.00 ETB/);
    assert.equal(t.role('my-plan-15d'), null, 'a plan not offered is not shown');
    assert.equal(t.role('my-payments-empty').textContent, 'You have not requested a payment yet.');
    assert.ok(t.role('my-payment-hint'));
    const none = setup({ data: MINE({ plans: [] }) });
    assert.match(none.role('my-plans-empty').textContent, /^No plan is offered at the moment\./);
  });

  test('the form: the price shown not typed; Telebirr needs the transaction id field; cash has none; sent with the price shown', async () => {
    const t = setup();
    t.click('my-plan-choose-30d');
    assert.equal(t.role('my-payment-form-title').textContent, 'Request the 30-day plan');
    assert.equal(t.role('my-payment-amount').textContent, 'Amount: 350.00 ETB (the plan price; it is not typed).');
    assert.equal(t.role('my-payment-method-note').textContent, TELEBIRR_NOTE);
    assert.ok(t.role('my-payment-transaction'));
    t.role('my-payment-transaction').value = 'chk1234567';
    t.role('my-payment-form').dispatch('submit');
    await settle();
    t.click('my-plan-choose-7d');
    t.click('my-payment-method-cash');
    assert.deepEqual([t.role('my-payment-transaction'), t.role('my-payment-method-note').textContent], [null, CASH_NOTE]);
    t.role('my-payment-form').dispatch('submit');
    await settle();
    assert.deepEqual(t.sends, [
      { op: 'submit', plan: '30d', provider: 'telebirr', transactionText: 'chk1234567', priceSantim: 35_000 },
      { op: 'submit', plan: '7d', provider: 'cash', transactionText: '', priceSantim: 10_000 },
    ]);
    assert.ok(t.role('my-payment-hint'), 'done: the form closes');
  });

  test('a waiting request replaces the form; once overdue the form comes back and says the old one will be expired', () => {
    const t = setup({ data: MINE({ payments: [PAY()] }) });
    assert.match(t.role('my-payment-open').textContent, /is waiting for the main admin/);
    assert.equal(t.role('my-plan-choose-7d').disabled, true);
    assert.match(t.role('my-payment-1'.replace('1', 'pay_1')).textContent, /StatusPendingRequested.*Waiting until/);
    t.store.update((s) => ({ ...s, mySubscription: MINE({ payments: [PAY({ overdue: true })] }) }));
    assert.equal(t.role('my-plan-choose-7d').disabled, false);
    t.click('my-plan-choose-7d');
    assert.match(t.role('my-payment-overdue-note').textContent, /sending this one marks it expired/);
  });

  test('requests: approved, rejected with the reason, expired; the subscription active with days left', () => {
    const t = setup({ data: MINE({ status: 'active', subscription: { endsAt: '2026-12-09T09:00:00.000Z', suspendedAt: null, suspendReason: null },
      payments: [PAY({ id: 'pay_3', status: 'rejected', decidedAt: T, decisionReason: 'no such transaction' }), PAY({ id: 'pay_2', status: 'approved', decidedAt: T, decisionReason: 'ok' }), PAY({ id: 'pay_0', status: 'expired', decidedAt: T })] }) });
    assert.match(t.role('my-subscription-card').textContent, /StatusActiveExpires09 Dec 2026, 12:00Days left7/);
    assert.match(t.role('my-payment-pay_3').textContent, /StatusRejected.*Reason for rejectionno such transaction$/);
    assert.match(t.role('my-payment-pay_2').textContent, /StatusApproved/);
    assert.match(t.role('my-payment-pay_0').textContent, /StatusExpired/);
  });

  test('loading, not loaded yet and a failed load; busy disables the form; clear() empties it', () => {
    const t = setup({ data: null });
    assert.equal(t.role('my-subscription-load').textContent, 'Not loaded yet. Use Reload.');
    t.click('my-subscription-reload');
    assert.deepEqual(t.sends, [{ op: 'reload' }]);
    t.store.update((s) => withBusy(s, MY_SUBSCRIPTION_BUSY, true));
    assert.equal(t.role('my-subscription-load').textContent, 'Loading your subscription…');
    t.store.update((s) => ({ ...withBusy(s, MY_SUBSCRIPTION_BUSY, false), mySubscription: { error: { status: 404, code: 'not_found', message: 'x' } } }));
    assert.match(t.role('my-subscription-error').textContent, /does not have the payment routes/);
    t.store.update((s) => ({ ...s, mySubscription: { ...MINE(), error: { status: 503, code: 'database_unavailable', message: 'x' } } }));
    assert.match(t.role('my-subscription-load').textContent, /\(the last load failed: this is older data\)\.$/);
    t.click('my-plan-choose-7d');
    t.role('my-payment-transaction').value = 'CHK1234567';
    t.store.update((s) => withBusy(s, MY_PAYMENT_BUSY, true));
    assert.deepEqual([t.role('my-payment-submit').disabled, t.role('my-plan-choose-30d').disabled], [true, true]);
    t.store.update((s) => withBusy(s, MY_PAYMENT_BUSY, false));
    t.panel.clear();
    t.panel.update(t.store.get());
    assert.equal(t.role('my-payment-transaction'), null, 'the form closed');
    t.click('my-plan-choose-7d');
    assert.equal(t.role('my-payment-transaction').value, '', 'and its field emptied');
  });
});
