// An operator's own payment requests: myPaymentRules.js. Transaction ids checked as the backend's normalizeTransactionId checks
// them; days left from the backend's time; the open request and whether a new one can be sent (an overdue pending one does not
// block); the label and value rows of the subscription and of each request, with the main admin's reason; a failed load and a
// refused request in plain words.
import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { cellText } from '../components.js';
const flat = (stats) => stats.map(([l, v]) => [l, cellText(v)]); // redesign UI-3: cells read as text
import {
  MY_PAYMENT_LIMIT, PROVIDERS, TRANSACTION_PROBLEM, canRequest, checkTransactionId, daysLeft, myLoadErrorText, myPaymentRow, myPlanCard, mySubscriptionStats,
  openPayment, submitRefusalMessage,
} from '../myPaymentRules.js';

const BACKEND = new URL('../../../physicalbackend/src/', import.meta.url);
const domain = await import(new URL('domain/subscription.ts', BACKEND).href);
const service = await import(new URL('services/subscriptionService.ts', BACKEND).href);

const NOW = '2026-12-02T09:00:00.000Z';
const PAY = (o = {}) => ({
  id: 'pay_1', planCode: '7d', days: 7, priceSantim: 10_000, provider: 'cash', transactionId: null, status: 'pending', decisionReason: null,
  createdAt: '2026-12-02T08:00:00.000Z', expiresAt: '2026-12-03T08:00:00.000Z', decidedAt: null, overdue: false, ...o,
});

describe('operator payment rules', () => {
  test('transaction ids: trimmed, upper-cased, 6 to 32 letters and digits, exactly as the backend', () => {
    for (const t of ['CHK1234567', ' chk1234567 ', 'ab12', 'AB-123456', 'A'.repeat(32), 'A'.repeat(33), '', '   ', '\u00C4BC1234']) {
      const mine = checkTransactionId(t);
      assert.equal(mine.ok ? mine.id : null, domain.normalizeTransactionId(t), JSON.stringify(t));
    }
    assert.deepEqual([checkTransactionId('').ok, checkTransactionId('  ')], [false, { ok: false, code: 'empty' }]);
    assert.deepEqual(checkTransactionId('AB-12'), { ok: false, code: 'invalid' });
    assert.match(TRANSACTION_PROBLEM.empty, /transaction id/);
    assert.deepEqual(PROVIDERS.map((p) => p.id), [...domain.PAYMENT_PROVIDERS]);
    assert.equal(MY_PAYMENT_LIMIT, service.MY_PAYMENT_LIMIT);
  });

  test('one request at a time: a pending or flagged one blocks, unless it is pending and past its window', () => {
    assert.equal(openPayment([]), null);
    assert.equal(canRequest([]), true);
    assert.equal(canRequest([PAY({ status: 'approved' }), PAY({ status: 'rejected' }), PAY({ status: 'expired' })]), true);
    assert.equal(canRequest([PAY()]), false);
    assert.equal(canRequest([PAY({ status: 'flagged' })]), false);
    assert.equal(canRequest([PAY({ status: 'flagged', overdue: true })]), false, 'only a pending one is expired');
    assert.equal(canRequest([PAY({ overdue: true })]), true);
    assert.equal(openPayment([PAY({ status: 'approved', id: 'a' }), PAY({ id: 'b' })])?.id, 'b');
  });

  test('the subscription rows: status, expiry, days left from the backend time, suspension', () => {
    const m = (o) => ({ now: NOW, userId: 'u1', status: 'active', subscription: { endsAt: '2026-12-09T09:00:00.000Z', suspendedAt: null, suspendReason: null }, plans: [], payments: [], ...o });
    assert.deepEqual(flat(mySubscriptionStats(m({}), 'UTC')), [['Status', 'Active'], ['Expires', '09 Dec 2026, 12:00'], ['Days left', '7']]);
    assert.deepEqual(flat(mySubscriptionStats(m({ status: 'none', subscription: null }), 'UTC')), [['Status', 'No subscription yet'], ['Expires', 'Never paid'], ['Days left', '—']]);
    assert.deepEqual(flat(mySubscriptionStats(m({ status: 'suspended', subscription: { endsAt: NOW, suspendedAt: NOW, suspendReason: 'late' } }), 'UTC')).slice(2),
      [['Days left', '0'], ['Suspended', '02 Dec 2026, 12:00: late']]);
    assert.equal(daysLeft('2026-12-02T09:00:01.000Z', NOW), 1);
    assert.equal(daysLeft('x', NOW), null);
  });

  test('plans and requests in plain words: the price shown, the reference, the status, the reason for a rejection', () => {
    assert.deepEqual(myPlanCard({ code: '15d', days: 15, priceSantim: 20_000 }), { code: '15d', title: '15-day plan', priceText: '200.00 ETB', days: 15, priceSantim: 20_000 });
    const open = myPaymentRow(PAY(), 'UTC');
    assert.equal(open.title, '7-day plan, 100.00 ETB');
    assert.deepEqual(flat(open.stats), [['Plan', '7-day plan'], ['Amount', '100.00 ETB'], ['Method', 'Cash'], ['Reference', 'None (cash)'], ['Status', 'Pending'],
      ['Requested', '02 Dec 2026, 11:00'], ['Waiting until', '03 Dec 2026, 11:00']]);
    assert.deepEqual(flat(myPaymentRow(PAY({ overdue: true }), 'UTC').stats)[6], ['Window ended', '03 Dec 2026, 11:00']);
    const rejected = myPaymentRow(PAY({ provider: 'telebirr', transactionId: 'CHK1234567', status: 'rejected', decidedAt: NOW, decisionReason: 'no such transaction' }), 'UTC');
    assert.deepEqual(flat(rejected.stats).slice(2), [['Method', 'Telebirr'], ['Reference', 'Transaction CHK1234567'], ['Status', 'Rejected'], ['Requested', '02 Dec 2026, 11:00'],
      ['Decided', '02 Dec 2026, 12:00'], ['Reason for rejection', 'no such transaction']]);
    assert.deepEqual(flat(myPaymentRow(PAY({ status: 'approved', decidedAt: NOW, decisionReason: 'cash counted' }), 'UTC').stats).slice(4), [['Status', 'Approved'], ['Requested', '02 Dec 2026, 11:00'], ['Decided', '02 Dec 2026, 12:00'], ['Main admin note', 'cash counted']]);
    assert.deepEqual(flat(myPaymentRow(PAY({ status: 'expired', decidedAt: NOW }), 'UTC').stats).slice(4), [['Status', 'Expired'], ['Requested', '02 Dec 2026, 11:00'], ['Expired', '02 Dec 2026, 12:00']]);
    assert.equal(flat(myPaymentRow(PAY({ status: 'flagged' }), 'UTC').stats)[4]?.[1], 'Pending (under review)');
    assert.deepEqual(myPaymentRow(PAY({ status: 'flagged' }), 'UTC').stats[4]?.[1], { kind: 'badge', tone: 'warn', text: 'Pending (under review)' }, 'a status is a badge');
  });

  test('a failed load and a refused request in plain words', () => {
    assert.match(myLoadErrorText({ status: 404, code: 'not_found', message: 'x' }), /does not have the payment routes/);
    assert.match(myLoadErrorText({ status: 500, code: 'internal_error', message: 'x' }), /could not read your subscription \(internal_error\)/);
    assert.match(myLoadErrorText({ status: 403, code: 'not_authorized', message: 'x' }), /Only an operator/);
    assert.match(myLoadErrorText({ status: 0, code: 'timeout', message: 'x' }), /could not be reached/);
    assert.equal(myLoadErrorText({ status: 400, code: 'x', message: 'bad' }), 'Could not load your subscription: bad');
    for (const [code, words] of [['payment_open', /already have a request waiting/], ['transaction_in_use', /already used/], ['price_changed', /price of this plan changed/],
      ['plan_not_offered', /not offered any more/], ['not_authorized', /only an operator/], ['weird', /refused the request \(weird\)/]]) {
      assert.match(submitRefusalMessage({ code }), words, String(code));
    }
    assert.equal(submitRefusalMessage({ code: 'invalid_input', details: { field: 'transactionId' } }), 'Payment request not sent: the server refused the value of transactionId.');
    assert.equal(submitRefusalMessage({ code: 'invalid_input', details: { field: 'plan', reason: 'invalid' } }), 'Payment request not sent: the server refused the value of plan.');
  });

  test('the backend refusals of a transaction id, each in its own words (paymentRequestOf: missing, invalid, not_allowed)', () => {
    const refusal = (plan, provider, tx) => {
      try {
        service.paymentRequestOf(plan, provider, tx, 10_000);
      } catch (e) {
        return e;
      }
      assert.fail('refused');
    };
    const missing = refusal('7d', 'telebirr', undefined);
    const invalid = refusal('7d', 'telebirr', 'AB-1');
    const cash = refusal('7d', 'cash', 'CHK1234567');
    assert.deepEqual([missing, invalid, cash].map((e) => [e.code, e.field, e.reason]),
      [['invalid_input', 'transactionId', 'missing'], ['invalid_input', 'transactionId', 'invalid'], ['invalid_input', 'transactionId', 'not_allowed']]);
    const shown = (reason) => submitRefusalMessage({ code: 'invalid_input', details: { field: 'transactionId', reason } });
    assert.equal(shown('missing'), `Payment request not sent: a Telebirr payment needs its transaction id. ${TRANSACTION_PROBLEM.empty}`);
    assert.equal(shown('invalid'), `Payment request not sent: the Telebirr transaction id is not valid. ${TRANSACTION_PROBLEM.invalid}`);
    assert.match(shown('not_allowed'), /^Payment request not sent: a cash payment has no transaction id\./);
  });
});
