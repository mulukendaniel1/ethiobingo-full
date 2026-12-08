// Operator subscriptions P1 unit tests (src/domain/subscription.ts). No database. The PostgreSQL side is
// test/pg.subscriptionSchema.test.ts.
import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import {
  canTransition, DAY_MS, FLAG_CODES, isFinalPayment, isPaymentOverdue, isSubscriptionActive, normalizeName, normalizeTransactionId,
  parsePlanCode, parsePriceSantim, parseReason, PAYMENT_STATUSES, PAYMENT_WINDOW_MS, paymentExpiresAt, PLAN_CODES, PLAN_DAYS,
  PLAN_PRICE_MAX_SANTIM, PLAN_PRICE_MIN_SANTIM, receiptFlags, RECEIPT_EARLY_ALLOWANCE_MS, renewedEnd, subscriptionGate,
  type PaymentStatus,
} from '../src/domain/subscription.ts';

const T0 = new Date('2026-12-02T08:00:00.000Z');
const at = (ms: number) => new Date(T0.getTime() + ms);

describe('plans, prices, transaction ids and reasons', () => {
  test('three plans: 7, 15 and 30 days', () => {
    assert.deepEqual([...PLAN_CODES], ['7d', '15d', '30d']);
    assert.deepEqual(PLAN_CODES.map((c) => PLAN_DAYS[c]), [7, 15, 30]);
    for (const c of PLAN_CODES) assert.equal(parsePlanCode(c), c);
    for (const v of ['7', '7D', '30days', '', null, 7, '1d']) assert.equal(parsePlanCode(v), null, String(v));
  });

  test('a price is a whole number of santim from 1 ETB to 1 000 000 ETB', () => {
    assert.deepEqual([PLAN_PRICE_MIN_SANTIM, PLAN_PRICE_MAX_SANTIM], [100, 100_000_000]);
    for (const v of [100, 35_000, 100_000_000]) assert.equal(parsePriceSantim(v), v);
    for (const v of [99, 0, -100, 100_000_001, 350.5, Number.NaN, Infinity, '35000', null]) assert.equal(parsePriceSantim(v), null, String(v));
  });

  test('a transaction id is trimmed and upper-cased; only 6 to 32 letters and digits pass', () => {
    assert.equal(normalizeTransactionId(' cl12ab34cd '), 'CL12AB34CD');
    assert.equal(normalizeTransactionId('ABC123'), 'ABC123');
    assert.equal(normalizeTransactionId('A'.repeat(32)), 'A'.repeat(32));
    for (const v of ['ABC12', 'A'.repeat(33), 'CL12-AB34', 'CL12 AB34', 'ÇL12AB34CD', '', 1234567, null]) {
      assert.equal(normalizeTransactionId(v), null, String(v));
    }
  });

  test('a reason is 1 to 500 code points after trimming', () => {
    assert.equal(parseReason('  cash at the venue  '), 'cash at the venue');
    assert.equal(parseReason('ብ'.repeat(500)), 'ብ'.repeat(500));
    for (const v of ['', '   ', 'x'.repeat(501), 'ብ'.repeat(501), null, 5]) assert.equal(parseReason(v), null, String(v).slice(0, 10));
  });
});

describe('payment statuses', () => {
  test('pending and flagged are open; approved, rejected and expired are final', () => {
    const final = PAYMENT_STATUSES.filter((s) => isFinalPayment(s));
    assert.deepEqual(final, ['approved', 'rejected', 'expired']);
  });

  test('the only moves: open to anything allowed, flagged never back to pending, nothing out of a final status', () => {
    const allowed: Array<[PaymentStatus, PaymentStatus]> = [];
    for (const from of PAYMENT_STATUSES) for (const to of PAYMENT_STATUSES) if (canTransition(from, to)) allowed.push([from, to]);
    assert.deepEqual(allowed.map(([a, b]) => `${a}>${b}`), [
      'pending>pending', 'pending>flagged', 'pending>approved', 'pending>rejected', 'pending>expired',
      'flagged>flagged', 'flagged>approved', 'flagged>rejected', 'flagged>expired',
    ]);
  });

  test('a payment waits 24 hours, and is overdue from that instant', () => {
    assert.equal(PAYMENT_WINDOW_MS, 86_400_000);
    const exp = paymentExpiresAt(T0);
    assert.equal(exp.toISOString(), '2026-12-03T08:00:00.000Z');
    assert.equal(isPaymentOverdue(exp, at(PAYMENT_WINDOW_MS - 1)), false);
    assert.equal(isPaymentOverdue(exp, exp), true);
  });
});

describe('matching a receipt to a payment', () => {
  const payment = { transactionId: 'CL12AB34CD', priceSantim: 35_000, createdAt: T0, expiresAt: paymentExpiresAt(T0) };
  const expect = { receiverName: 'Physical Bingo Venue', smsSenders: ['127'] };
  const good = { transactionId: 'CL12AB34CD', amountSantim: 35_000, receiverName: 'Physical Bingo Venue', smsSender: '127', paidAt: at(60_000) };

  test('a clean receipt raises no flag', () => {
    assert.deepEqual(receiptFlags(payment, good, expect), []);
    assert.deepEqual(receiptFlags(payment, { ...good, receiverName: '  physical   BINGO venue ' }, expect), [], 'case and spaces only');
  });

  test('the amount must be exact: one santim off is flagged, either way', () => {
    for (const a of [34_999, 35_001, 3_500, 350_000]) assert.deepEqual(receiptFlags(payment, { ...good, amountSantim: a }, expect), ['amount_mismatch'], String(a));
  });

  test('the receiver must match exactly: no partial match, and an empty name never matches', () => {
    for (const r of ['Physical Bingo', 'Physical Bingo Venue Ltd', 'Bingo Venue', '', '   ', 'Online Bingo']) {
      assert.deepEqual(receiptFlags(payment, { ...good, receiverName: r }, expect), ['receiver_mismatch'], JSON.stringify(r));
    }
  });

  test('the sender must be one of the expected senders exactly', () => {
    for (const s of ['1270', '0127', 'telebirr', '12', '']) assert.deepEqual(receiptFlags(payment, { ...good, smsSender: s }, expect), ['sender_mismatch'], s);
    assert.deepEqual(receiptFlags(payment, { ...good, smsSender: ' 127 ' }, expect), []);
  });

  test('the receipt must be dated inside the window, from 10 minutes before creation to the expiry', () => {
    assert.equal(RECEIPT_EARLY_ALLOWANCE_MS, 600_000);
    for (const ms of [-RECEIPT_EARLY_ALLOWANCE_MS, 0, PAYMENT_WINDOW_MS]) assert.deepEqual(receiptFlags(payment, { ...good, paidAt: at(ms) }, expect), [], String(ms));
    for (const ms of [-RECEIPT_EARLY_ALLOWANCE_MS - 1, PAYMENT_WINDOW_MS + 1, -DAY_MS]) {
      assert.deepEqual(receiptFlags(payment, { ...good, paidAt: at(ms) }, expect), ['outside_window'], String(ms));
    }
    assert.deepEqual(receiptFlags(payment, { ...good, paidAt: new Date(Number.NaN) }, expect), ['outside_window'], 'an unreadable date');
  });

  test('another transaction id is flagged; several failures are all reported, in a fixed order', () => {
    assert.deepEqual(receiptFlags(payment, { ...good, transactionId: 'CL12AB34CE' }, expect), ['transaction_mismatch']);
    const all = receiptFlags(payment, { transactionId: 'XX', amountSantim: 1, receiverName: '', smsSender: 'x', paidAt: at(-DAY_MS) }, expect);
    assert.deepEqual(all, [...FLAG_CODES]);
  });

  test('names: NFC, trimmed, one space, lower case', () => {
    assert.equal(normalizeName('  Abebe\t\nKebede '), 'abebe kebede');
    assert.equal(normalizeName('é'), normalizeName('é'));
  });
});

describe('subscriptions and the gate', () => {
  const live = { endsAt: at(DAY_MS), suspended: false };

  test('active while not suspended and before the end; grace is zero', () => {
    assert.equal(isSubscriptionActive(null, T0), false, 'never paid');
    assert.equal(isSubscriptionActive(live, T0), true);
    assert.equal(isSubscriptionActive(live, at(DAY_MS - 1)), true);
    assert.equal(isSubscriptionActive(live, at(DAY_MS)), false, 'the end itself is already inactive');
    assert.equal(isSubscriptionActive({ ...live, suspended: true }, T0), false);
  });

  test('a renewal counts from the later of now and the old end', () => {
    assert.equal(renewedEnd(null, T0, 7).toISOString(), '2026-12-09T08:00:00.000Z', 'first payment');
    assert.equal(renewedEnd(at(3 * DAY_MS), T0, 7).getTime(), at(10 * DAY_MS).getTime(), 'early renewal keeps the 3 days left');
    assert.equal(renewedEnd(at(-5 * DAY_MS), T0, 30).getTime(), at(30 * DAY_MS).getTime(), 'a lapsed subscription starts again from now');
  });

  test('suspension does not pause expiry: the end date stays where it was', () => {
    const suspended = { ...live, suspended: true };
    assert.equal(isSubscriptionActive({ ...suspended, suspended: false }, at(2 * DAY_MS)), false, 'reinstated after the end: still expired');
  });

  test('gate off: everyone passes', () => {
    for (const role of ['operator', 'main_admin'] as const) {
      assert.deepEqual(subscriptionGate({ gateEnabled: false, role, subscription: null, now: T0 }), { allowed: true });
    }
  });

  test('gate on: the main admin always passes; an operator needs an active, unsuspended subscription', () => {
    assert.deepEqual(subscriptionGate({ gateEnabled: true, role: 'main_admin', subscription: null, now: T0 }), { allowed: true });
    assert.deepEqual(subscriptionGate({ gateEnabled: true, role: 'operator', subscription: live, now: T0 }), { allowed: true });
    assert.deepEqual(subscriptionGate({ gateEnabled: true, role: 'operator', subscription: null, now: T0 }), { allowed: false, code: 'subscription_inactive' });
    assert.deepEqual(subscriptionGate({ gateEnabled: true, role: 'operator', subscription: live, now: at(DAY_MS) }), { allowed: false, code: 'subscription_inactive' });
    assert.deepEqual(subscriptionGate({ gateEnabled: true, role: 'operator', subscription: { ...live, suspended: true }, now: T0 }),
      { allowed: false, code: 'subscription_suspended' });
  });
});
