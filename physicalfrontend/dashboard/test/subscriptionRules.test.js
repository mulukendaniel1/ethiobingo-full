// The Subscriptions tab: subscriptionRules.js. Who sees the tab (the backend's own actionsFor), including a main admin whose
// backend does not offer subscriptions yet; what a failed load means; prices typed in ETB and sent in santim within the
// backend's range; reasons trimmed and counted in code points as the backend's parseReason counts them; days left from the
// backend's time; the label and value rows of plans, operators and payments; which decisions a payment offers (overdue,
// Telebirr without a transaction id, an id the page cannot send); history lines in plain words.
import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { createStore } from '../store.js';
import { cellText } from '../components.js';
const flat = (stats) => stats.map(([l, v]) => [l, cellText(v)]); // redesign UI-3: cells read as text
import {
  NOT_MAIN_ADMIN, NOT_OFFERED, PRICE_MAX_SANTIM, PRICE_MIN_SANTIM, REASON_MAX, checkReason, daysLeft, etbFieldText, historyLine, loadErrorText, operatorSubscriptionRow,
  parseEtb, paymentCounts, paymentRow, paymentShown, planRow, subscriptionChoice,
} from '../subscriptionRules.js';

const BACKEND = new URL('../../../physicalbackend/src/', import.meta.url);
const { actionsFor } = await import(new URL('domain/permissions.ts', BACKEND).href);
const domain = await import(new URL('domain/subscription.ts', BACKEND).href);

const NOW = '2026-12-02T09:00:00.000Z';
const PAY = (o = {}) => ({
  id: 'pay-1', userId: 'u1', planCode: '7d', days: 7, priceSantim: 10_000, provider: 'cash', transactionId: null, receiptId: null, status: 'pending', flagCodes: [],
  review: null, decisionReason: null, createdBy: 'u1', createdAt: '2026-12-02T08:00:00.000Z', expiresAt: '2026-12-03T08:00:00.000Z', decidedBy: null, decidedAt: null,
  version: 1, overdue: false, ...o,
});

describe('subscription rules', () => {
  test('the tab: manage or unavailable for a main admin, pay or pay_unavailable for an operator (by what the backend offers), none signed out', () => {
    const s = createStore();
    assert.equal(subscriptionChoice(s.get()), 'none', 'signed out');
    s.set({ sessionStatus: 'signed_in', sessionInfo: { userId: 'a', isMainAdmin: true, role: 'main_admin', actions: [...actionsFor('main_admin')], pinSet: true } });
    assert.equal(subscriptionChoice(s.get()), 'manage');
    // what a backend started before the subscription feature answers on GET /session: main_admin without subscription.manage
    s.set({ sessionInfo: { userId: 'a', isMainAdmin: true, role: 'main_admin', actions: actionsFor('main_admin').filter((x) => x !== 'subscription.manage'), pinSet: true } });
    assert.equal(subscriptionChoice(s.get()), 'unavailable');
    assert.match(NOT_OFFERED, /^Subscription management is not available from this backend yet\./);
    s.set({ sessionInfo: { userId: 'o', isMainAdmin: false, role: 'operator', actions: [...actionsFor('operator')], pinSet: true } });
    assert.equal(subscriptionChoice(s.get()), 'pay', 'the backend offers operators subscription.pay');
    assert.equal(actionsFor('operator').includes('subscription.manage'), false);
    assert.equal(actionsFor('main_admin').includes('subscription.pay'), false, 'a main admin never pays');
    // an operator on a backend started before subscription.pay
    s.set({ sessionInfo: { userId: 'o', isMainAdmin: false, role: 'operator', actions: actionsFor('operator').filter((x) => x !== 'subscription.pay'), pinSet: true } });
    assert.equal(subscriptionChoice(s.get()), 'pay_unavailable');
  });

  test('a failed load in plain words: routes missing (404), tables possibly missing (5xx), not allowed, unreachable, anything else', () => {
    assert.match(loadErrorText({ status: 404, code: 'not_found', message: 'x' }), /does not have the subscription routes/);
    assert.match(loadErrorText({ status: 500, code: 'internal_error', message: 'x' }), /migration 0011 may not be applied/);
    assert.match(loadErrorText({ status: 503, code: 'database_unavailable', message: 'x' }), /\(database_unavailable\)/);
    assert.equal(loadErrorText({ status: 403, code: 'main_admin_required', message: 'x' }), NOT_MAIN_ADMIN);
    assert.match(loadErrorText({ status: 0, code: 'timeout', message: 'x' }), /could not be reached \(timeout\)/);
    assert.equal(loadErrorText({ status: 400, code: 'invalid_parameter', message: 'limit is bad' }), 'Could not load subscriptions: limit is bad');
  });

  test('prices: ETB with at most two decimals, sent in santim within the backend\'s range', () => {
    assert.deepEqual([PRICE_MIN_SANTIM, PRICE_MAX_SANTIM], [domain.PLAN_PRICE_MIN_SANTIM, domain.PLAN_PRICE_MAX_SANTIM]);
    assert.deepEqual(parseEtb('350'), { ok: true, santim: 35_000 });
    assert.deepEqual(parseEtb(' 350.5 '), { ok: true, santim: 35_050 });
    assert.deepEqual(parseEtb('1,000.25'), { ok: true, santim: 100_025 });
    assert.deepEqual(parseEtb('1'), { ok: true, santim: 100 });
    assert.deepEqual(parseEtb('1000000'), { ok: true, santim: 100_000_000 });
    for (const bad of ['', '  ']) assert.deepEqual(parseEtb(bad), { ok: false, code: 'empty' });
    for (const bad of ['3.555', '-5', '1e3', 'abc', '0x10', '.5']) assert.deepEqual(parseEtb(bad), { ok: false, code: 'invalid' }, bad);
    for (const bad of ['0.99', '0', '1000000.01']) assert.deepEqual(parseEtb(bad), { ok: false, code: 'range' }, bad);
    for (const t of ['350', '0.99', '1000000.01', '12.34']) {
      const p = parseEtb(t);
      if (p.ok) assert.equal(domain.parsePriceSantim(p.santim), p.santim, `${t}: the backend takes it`);
    }
    assert.deepEqual([etbFieldText(35_000), etbFieldText(105), etbFieldText(null)], ['350.00', '1.05', '']);
  });

  test('reasons: trimmed, 1 to 500 code points, exactly as the backend\'s parseReason', () => {
    assert.equal(domain.parseReason('a'.repeat(REASON_MAX)), 'a'.repeat(REASON_MAX));
    assert.equal(domain.parseReason('a'.repeat(REASON_MAX + 1)), null, 'the same limit as the backend');
    const face = String.fromCodePoint(0x1f600); // one code point, two UTF-16 units
    for (const r of ['', '   ', 'ok', '  cash received  ', 'a'.repeat(500), 'a'.repeat(501), face.repeat(500), face.repeat(501)]) {
      const mine = checkReason(r);
      const theirs = domain.parseReason(r);
      assert.equal(mine.ok ? mine.reason : null, theirs, JSON.stringify(r.slice(0, 8)));
    }
  });

  test('days left: from the backend\'s time, rounded up, 0 once ended', () => {
    assert.equal(daysLeft('2026-12-09T09:00:00.000Z', NOW), 7);
    assert.equal(daysLeft('2026-12-02T09:00:01.000Z', NOW), 1);
    assert.equal(daysLeft(NOW, NOW), 0);
    assert.equal(daysLeft('2026-11-01T00:00:00.000Z', NOW), 0);
    assert.equal(daysLeft('nonsense', NOW), null);
  });

  test('operators: user id, plan, status, expiry, days left, suspension; the change offered (none without a row or a sendable id)', () => {
    const sub = (o = {}) => ({ userId: 'u1', endsAt: '2026-12-09T09:00:00.000Z', suspendedAt: null, suspendedBy: null, suspendReason: null, version: 3, updatedBy: 'a', updatedAt: NOW, ...o });
    const row = (o) => operatorSubscriptionRow({ userId: 'u1', onAllowlist: true, status: 'active', subscription: sub(), lastPlanCode: '7d', lastPaidAt: NOW, ...o }, NOW, 'UTC');
    const a = row({});
    assert.equal(cellText(a.title), 'Operator u1');
    assert.deepEqual(a.stats[1]?.[1], { kind: 'badge', tone: 'ok', text: 'Active' }, 'a status is a badge');
    assert.deepEqual(flat(a.stats), [['Plan', '7-day plan (last paid 02 Dec 2026, 12:00)'], ['Status', 'Active'], ['Expires', '09 Dec 2026, 12:00'], ['Days left', '7'], ['Suspension', 'Not suspended']]);
    assert.deepEqual([a.action, a.version], ['suspend', 3]);
    const s = row({ status: 'suspended', subscription: sub({ suspendedAt: NOW, suspendedBy: 'a', suspendReason: 'rent' }) });
    assert.deepEqual([flat(s.stats)[1], flat(s.stats)[4], s.action], [['Status', 'Suspended'], ['Suspension', 'Suspended 02 Dec 2026, 12:00 by a: rent'], 'reinstate']);
    const n = row({ status: 'none', subscription: null, lastPlanCode: null, lastPaidAt: null });
    assert.deepEqual([flat(n.stats), n.action], [[['Plan', '—'], ['Status', 'No subscription'], ['Expires', 'Never paid'], ['Days left', '—'], ['Suspension', 'Not suspended']], null]);
    assert.equal(cellText(row({ status: 'expired', subscription: sub({ endsAt: '2026-11-01T00:00:00.000Z' }) }).stats[3]?.[1] ?? ''), '0');
    assert.equal(row({ userId: 'svc.x' }).action, null, 'an id the page cannot send');
    assert.equal(cellText(row({ onAllowlist: false }).title), 'Operator u1 (no longer an operator)');
  });

  test('payments: open ones offer approve and reject; overdue, Telebirr without a transaction id and an unsendable id say why; the reference and decision shown', () => {
    const open = paymentRow(PAY(), 'UTC');
    assert.deepEqual([open.canApprove, open.canReject, open.blocked, cellText(open.title)], [true, true, '', 'Payment pay-1']);
    assert.deepEqual(open.stats[0], ['Operator', { kind: 'id', id: 'u1' }], 'an id is an id');
    assert.deepEqual(flat(open.stats), [['Operator', 'u1'], ['Plan', '7-day plan'], ['Amount', '100.00 ETB'], ['Method', 'Cash'], ['Reference', 'None (cash)'], ['Status', 'Pending'],
      ['Requested', '02 Dec 2026, 11:00'], ['Open until', '03 Dec 2026, 11:00']]);
    const late = paymentRow(PAY({ overdue: true }), 'UTC');
    assert.deepEqual([late.canApprove, late.canReject], [false, true]);
    assert.match(late.blocked, /only be rejected/);
    const noTx = paymentRow(PAY({ provider: 'telebirr' }), 'UTC');
    assert.deepEqual([noTx.canApprove, noTx.canReject, flat(noTx.stats)[4]], [false, true, ['Reference', 'No transaction id']]);
    assert.match(noTx.blocked, /without a transaction id/);
    const tx = paymentRow(PAY({ provider: 'telebirr', transactionId: 'CHK1234567', receiptId: 4 }), 'UTC');
    assert.deepEqual([tx.canApprove, flat(tx.stats)[3], flat(tx.stats)[4]], [true, ['Method', 'Telebirr'], ['Reference', 'Transaction CHK1234567, receipt 4']]);
    const odd = paymentRow(PAY({ id: 'pay.1' }), 'UTC');
    assert.deepEqual([odd.canApprove, odd.canReject], [false, false]);
    const done = paymentRow(PAY({ status: 'rejected', review: 'manual', decisionReason: 'not received', decidedBy: 'a', decidedAt: NOW, version: 2 }), 'UTC');
    assert.deepEqual([done.canApprove, done.canReject], [false, false]);
    assert.deepEqual(flat(done.stats).slice(5), [['Status', 'Rejected'], ['Requested', '02 Dec 2026, 11:00'], ['Decided', '02 Dec 2026, 12:00 by a (by hand)'], ['Reason', 'not received']]);
    assert.deepEqual(['open', 'approved', 'rejected', 'all'].map((f) => paymentShown(PAY({ status: 'flagged' }), f)), [true, false, false, true]);
    assert.deepEqual(paymentCounts([PAY(), PAY({ status: 'approved' }), PAY({ status: 'expired' })]), { open: 1, approved: 1, rejected: 0, all: 3 });
  });

  test('plans and history lines in plain words', () => {
    const plan = planRow({ code: '15d', days: 15, priceSantim: null, active: false, version: 1, updatedBy: 'system', updatedAt: NOW }, 'UTC');
    assert.deepEqual({ ...plan, stats: flat(plan.stats) },
      { code: '15d', title: '15-day plan', stats: [['Price', 'No price set'], ['Status', 'Inactive'], ['Version', '1'], ['Last changed', '02 Dec 2026, 12:00 by system']] });
    assert.deepEqual(planRow({ code: '7d', days: 7, priceSantim: 35_000, active: true, version: 2, updatedBy: 'a', updatedAt: NOW }, 'UTC').stats.slice(0, 2), [['Price', '350.00 ETB'], ['Status', 'Active (offered)']]);
    const line = (action, payload) => cellText(historyLine({ seq: 1, at: NOW, actorId: 'a', action, payload }, 'UTC'));
    assert.equal(line('subscription.plan.changed', { plan: '7d', days: 7, to: { priceSantim: 35_000, active: true } }), '02 Dec 2026, 12:00  Plan changed (plan 7d; 350.00 ETB, offered), by a');
    assert.equal(line('payment.approved', { paymentId: 'p1', userId: 'u1', days: 7, priceSantim: 10_000, reason: 'cash' }), '02 Dec 2026, 12:00  Payment approved (operator u1; payment p1; 7 days; 100.00 ETB; reason: cash), by a');
    assert.equal(line('subscription.extended', { userId: 'u1', days: 7, to: '2026-12-09T09:00:00.000Z' }), '02 Dec 2026, 12:00  Subscription extended (operator u1; 7 days; now ends 09 Dec 2026, 12:00), by a');
    assert.equal(line('payment.created', { paymentId: 'p1' }), '02 Dec 2026, 12:00  Payment requested (payment p1), by a');
  });
});
