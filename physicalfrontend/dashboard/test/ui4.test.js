// Redesign UI-4: the subscription pages. The operator's page: the subscription at the top (badge colour, headline, what it means,
// the last approval), the steps to start or renew with their rules, the plans as plan cards, each payment request with its status
// badge and the main admin's reason for a rejection. The main admin's page: the figures at the top (payments to review, operators by
// status), the payment requests before the operators and the plans. Nothing here sends anything; the rules are the backend's.
import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { buildMyPaymentPanel } from '../myPaymentView.js';
import { buildSubscriptionPanel } from '../subscriptionView.js';
import { RENEWAL_RULES, RENEWAL_STEPS, lastApprovedAt, renewalTitle, subscriptionHeadline } from '../myPaymentRules.js';
import { adminSummary } from '../subscriptionRules.js';
import { createStore } from '../store.js';
import { all, byRole, fakeDocument } from './fakeDom.js';

const T = '2026-12-02T09:00:00.000Z';
const OPERATOR = { userId: 'u_op', isMainAdmin: false, role: 'operator', actions: ['dashboard.view', 'subscription.pay'], pinSet: true };
const ADMIN = { userId: 'u_admin', isMainAdmin: true, role: 'main_admin', actions: ['dashboard.view', 'subscription.manage'], pinSet: true };
const MY_PAY = (o = {}) => ({
  id: 'pay_1', planCode: '7d', days: 7, priceSantim: 10_000, provider: 'telebirr', transactionId: 'CHK1234567', status: 'pending', decisionReason: null,
  createdAt: T, expiresAt: '2026-12-03T09:00:00.000Z', decidedAt: null, overdue: false, ...o,
});
const PLANS = [{ code: '7d', days: 7, priceSantim: 10_000 }, { code: '15d', days: 15, priceSantim: 20_000 }, { code: '30d', days: 30, priceSantim: 35_000 }];
const MINE = (o = {}) => ({ now: T, userId: 'u_op', status: 'none', subscription: null, plans: PLANS, payments: [], ...o });
const SUB = (endsAt) => ({ endsAt, suspendedAt: null, suspendReason: null });

function myPage(mine) {
  const { doc } = fakeDocument();
  const store = createStore();
  store.set({ sessionStatus: 'signed_in', sessionInfo: OPERATOR, overview: { overview: { day: { timeZone: 'UTC' } } } });
  store.update((s) => ({ ...s, mySubscription: { mine, error: null } }));
  const sends = [];
  const panel = buildMyPaymentPanel(doc, { onReload: async () => { sends.push('reload'); }, onSubmit: async () => { sends.push('submit'); return { kind: 'done' }; } });
  panel.update(store.get());
  return { panel, sends, role: (r) => byRole(panel.element, r) };
}

describe('the operator page: rules', () => {
  test('subscriptionHeadline: active with its end and days left; expired with its end and how to renew; none; suspended needs the main admin', () => {
    assert.deepEqual(subscriptionHeadline(MINE({ status: 'active', subscription: SUB('2026-12-09T09:00:00.000Z') })),
      { tone: 'ok', headline: 'Active until 09 Dec 2026, 12:00', detail: '7 days left.' });
    assert.deepEqual(subscriptionHeadline(MINE({ status: 'active', subscription: SUB('2026-12-03T08:00:00.000Z') })).detail, '1 day left.');
    assert.deepEqual(subscriptionHeadline(MINE({ status: 'expired', subscription: SUB('2026-11-20T09:00:00.000Z') })),
      { tone: 'bad', headline: 'Expired on 20 Nov 2026, 12:00', detail: 'Renew it below: choose a plan and send a payment request.' });
    assert.equal(subscriptionHeadline(MINE()).headline, 'No subscription yet');
    const s = subscriptionHeadline(MINE({ status: 'suspended', subscription: { ...SUB('2026-12-09T09:00:00.000Z'), suspendedAt: T, suspendReason: 'late' } }));
    assert.equal(s.tone, 'warn');
    assert.match(s.detail, /A new payment does not lift a suspension: ask the main admin to reinstate it\./);
  });

  test('lastApprovedAt: the newest approved decision; a pending, rejected or expired request is not an approval', () => {
    assert.equal(lastApprovedAt(MINE()), null);
    assert.equal(lastApprovedAt(MINE({ payments: [MY_PAY(), MY_PAY({ id: 'r', status: 'rejected', decidedAt: T })] })), null);
    const a = MINE({ payments: [MY_PAY({ id: 'a', status: 'approved', decidedAt: '2026-11-01T09:00:00.000Z' }), MY_PAY({ id: 'b', status: 'approved', decidedAt: '2026-11-25T09:00:00.000Z' })] });
    assert.equal(lastApprovedAt(a), '2026-11-25T09:00:00.000Z');
  });

  test('the steps and rules: approval alone activates; the gate rule says a running round may finish; the page stays after expiry', () => {
    assert.equal(RENEWAL_STEPS.length, 4);
    assert.match(RENEWAL_STEPS[0], /7-, 15- or 30-day plan/);
    assert.match(RENEWAL_STEPS[1], /Telebirr.*transaction id.*cash/);
    assert.match(RENEWAL_STEPS[3], /starts only then: a request alone never activates it\.$/);
    assert.match(RENEWAL_RULES.join(' '), /When the main admin turns the subscription gate on, an operator without an active subscription cannot create rounds or sell cartelas; a round already running may finish\./);
    assert.match(RENEWAL_RULES.join(' '), /stay available after your subscription expires/);
    assert.deepEqual(['expired', 'none', 'suspended', 'active'].map((status) => renewalTitle(MINE({ status }))),
      ['Your subscription has expired: how to renew', 'How to start your subscription', 'How payments work', 'How to renew']);
  });
});

describe('the operator page: view', () => {
  test('expired: the headline in the bad tone, the renewal guide, the three plans as plan cards; nothing sent', () => {
    const t = myPage(MINE({ status: 'expired', subscription: SUB('2026-11-20T09:00:00.000Z'), payments: [MY_PAY({ status: 'approved', decidedAt: '2026-11-13T09:00:00.000Z' })] }));
    assert.equal(t.role('my-subscription-card').getAttribute('data-state'), 'bad');
    assert.equal(t.role('my-subscription-headline').textContent, 'Expired on 20 Nov 2026, 12:00');
    assert.equal(t.role('my-subscription-approved').textContent, 'Last payment approved 13 Nov 2026, 12:00.');
    assert.equal(t.role('my-renewal-title').textContent, 'Your subscription has expired: how to renew');
    assert.equal(t.role('my-renewal-steps').childNodes.length, 4);
    for (const code of ['7d', '15d', '30d']) assert.equal(t.role(`my-plan-${code}`).getAttribute('class'), 'card plan-card');
    assert.deepEqual(t.sends, []);
  });

  test('payment history: each request with its status badge; a rejection shows the main admin\'s reason', () => {
    const t = myPage(MINE({ payments: [
      MY_PAY({ id: 'p_rej', status: 'rejected', decisionReason: 'amount did not arrive', decidedAt: T }),
      MY_PAY({ id: 'p_ok', status: 'approved', decidedAt: T }),
      MY_PAY({ id: 'p_exp', status: 'expired', decidedAt: T }),
      MY_PAY({ id: 'p_flag', status: 'flagged' }),
    ] }));
    const badge = (id) => all(t.role(`my-payment-${id}`)).find((e) => e.getAttribute('data-role') === 'status-badge');
    assert.deepEqual(['p_rej', 'p_ok', 'p_exp', 'p_flag'].map((id) => [badge(id).textContent, badge(id).getAttribute('data-state')]),
      [['Rejected', 'bad'], ['Approved', 'ok'], ['Expired', 'muted'], ['Pending', 'warn']]);
    assert.equal(t.role('my-payment-p_rej').getAttribute('data-state'), 'rejected');
    assert.match(t.role('my-payment-p_rej').textContent, /Reason for rejectionamount did not arrive/);
  });
});

describe('the main admin page', () => {
  const SUBA = { userId: 'u1', endsAt: '2026-12-09T09:00:00.000Z', suspendedAt: null, suspendedBy: null, suspendReason: null, version: 1, updatedBy: 'u_admin', updatedAt: T };
  const PAY = (o = {}) => ({
    id: 'pay-1', userId: 'u2', planCode: '7d', days: 7, priceSantim: 10_000, provider: 'cash', transactionId: null, receiptId: null, status: 'pending', flagCodes: [],
    review: null, decisionReason: null, createdBy: 'u2', createdAt: T, expiresAt: '2026-12-03T09:00:00.000Z', decidedBy: null, decidedAt: null, version: 1, overdue: false, ...o,
  });
  const OVERVIEW = {
    now: T, gate: { enabled: false, version: 1 },
    plans: [{ code: '7d', days: 7, priceSantim: 10_000, active: true, version: 2, updatedBy: 'u_admin', updatedAt: T }],
    operators: [
      { userId: 'u1', onAllowlist: true, status: 'active', subscription: SUBA, lastPlanCode: '7d', lastPaidAt: T },
      { userId: 'u2', onAllowlist: true, status: 'none', subscription: null, lastPlanCode: null, lastPaidAt: null },
      { userId: 'u3', onAllowlist: true, status: 'expired', subscription: { ...SUBA, userId: 'u3', endsAt: '2026-11-20T09:00:00.000Z' }, lastPlanCode: '7d', lastPaidAt: T },
    ],
    payments: [PAY(), PAY({ id: 'pay-2', status: 'flagged' }), PAY({ id: 'pay-0', status: 'approved', decidedBy: 'u_admin', decidedAt: T, version: 2 })],
  };

  test('adminSummary: payments to review (pending and flagged), operators by status', () => {
    assert.deepEqual(adminSummary(OVERVIEW).map((x) => [x.label, x.value, x.tone]),
      [['Payments to review', 2, 'warn'], ['Active', 1, 'ok'], ['Expired', 1, 'bad'], ['Suspended', 0, 'warn'], ['No subscription', 1, 'muted']]);
  });

  test('the view: the figures first, then the payment requests before the operators and the plans; records carry their status', () => {
    const { doc } = fakeDocument();
    const store = createStore();
    store.set({ sessionStatus: 'signed_in', sessionInfo: ADMIN, overview: { overview: { day: { timeZone: 'UTC' } } } });
    store.update((s) => ({ ...s, subscriptions: { overview: OVERVIEW, history: [], error: null } }));
    const sends = [];
    const panel = buildSubscriptionPanel(doc, { onReload: async () => { sends.push('reload'); }, onPlan: async () => ({ kind: 'done' }), onDecide: async () => ({ kind: 'done' }), onSuspension: async () => ({ kind: 'done' }) });
    panel.update(store.get());
    const role = (r) => byRole(panel.element, r);
    assert.equal(role('summary-to-review').textContent, '2Payments to review');
    assert.equal(role('summary-expired').getAttribute('data-state'), 'bad');
    const order = all(role('subscriptions-sections')).map((e) => e.getAttribute('data-role')).filter((r) => ['subscriptions-summary', 'payments-card', 'operator-subscriptions-card', 'plans-card', 'subscription-history-card'].includes(r));
    assert.deepEqual(order, ['subscriptions-summary', 'payments-card', 'operator-subscriptions-card', 'plans-card', 'subscription-history-card']);
    assert.equal(role('payment-pay-1').getAttribute('data-state'), 'pending');
    assert.equal(role('operator-subscription-u3').getAttribute('data-state'), 'expired');
    assert.equal(role('plan-7d').getAttribute('class'), 'card plan-card');
    assert.match(role('payments-card').textContent, /A subscription starts or is extended only when you approve a payment; a request alone never does\./);
    assert.deepEqual(sends, []);
  });
});
