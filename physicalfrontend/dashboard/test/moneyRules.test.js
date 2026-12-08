// P5-H: moneyRules.js. Who sees the Money tab (payment.record) and may close (round.close); which won rounds can be closed; the
// pending and paid lists; the words: numbers only, and one sentence for every refusal the backend gives.
import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { causeText, mayCloseRounds, mayRecordPayments, moneyRefusalMessage, paidOf, pendingOf, recordLabel, roundsToClose } from '../moneyRules.js';
import { createStore } from '../store.js';

const ADMIN = { userId: 'u_admin', isMainAdmin: true, role: 'main_admin', actions: ['dashboard.view', 'payment.record', 'round.close'], pinSet: true };
const OPERATOR = { userId: 'u_op', isMainAdmin: false, role: 'operator', actions: ['dashboard.view', 'round.cancel'], pinSet: true };
const stateOf = (info) => {
  const s = createStore();
  s.set({ sessionStatus: 'signed_in', sessionInfo: info });
  return s.get();
};
const rec = (o = {}) => ({ kind: 'payout', id: 'po-1', roundId: 'r_3', roundNumber: 3, cartelaNumber: 7, amountSantim: 1275, status: 'pending', cause: null, createdAt: 'c', paidAt: null, ...o });
const won = (o = {}) => ({ roundId: 'r_3', roundNumber: 3, state: 'won', poolSantim: 3000, operatorFinalSantim: 450, winnersPoolSantim: 2550, winnerCount: 2, perWinnerSantim: 1275, ...o });
const overview = (o = {}) => ({
  settlements: { rounds: 1, poolSantim: 3000, operatorFinalSantim: 450, winnersPoolSantim: 2550 },
  payouts: { pendingCount: 0, pendingSantim: 0, paidCount: 0, paidSantim: 0 },
  refunds: { pendingCount: 0, pendingSantim: 0, paidCount: 0, paidSantim: 0 },
  outstandingSantim: 0, payoutRecords: [], refundRecords: [], rounds: [], ...o,
});

describe('who', () => {
  test('the main admin records and closes; an operator neither; no session neither', () => {
    assert.equal(mayRecordPayments(stateOf(ADMIN)), true);
    assert.equal(mayCloseRounds(stateOf(ADMIN)), true);
    assert.equal(mayRecordPayments(stateOf(OPERATOR)), false);
    assert.equal(mayCloseRounds(stateOf(OPERATOR)), false);
    assert.equal(mayRecordPayments(createStore().get()), false);
  });
});

describe('the lists', () => {
  test('a won round can be closed only when none of its payouts is pending; settled rounds are not offered', () => {
    const m = overview({
      rounds: [won(), won({ roundId: 'r_2', roundNumber: 2 }), won({ roundId: 'r_1', roundNumber: 1, state: 'settled' })],
      payoutRecords: [rec(), rec({ id: 'po-2', cartelaNumber: 9 }), rec({ id: 'po-3', roundId: 'r_2', roundNumber: 2, status: 'paid', paidAt: 'p' })],
    });
    assert.deepEqual(roundsToClose(m), [
      { roundId: 'r_3', roundNumber: 3, pendingPayouts: 2, closable: false },
      { roundId: 'r_2', roundNumber: 2, pendingPayouts: 0, closable: true },
    ]);
  });

  test('pending payouts and refunds apart; the paid ones together, newest first', () => {
    const m = overview({
      payoutRecords: [rec(), rec({ id: 'po-2', status: 'paid', paidAt: '2026-12-08T10:00:00Z' })],
      refundRecords: [rec({ kind: 'refund', id: 'rf-1', cause: 'round_cancelled' }), rec({ kind: 'refund', id: 'rf-2', cause: 'win_rejected', status: 'paid', paidAt: '2026-12-08T11:00:00Z' })],
    });
    assert.deepEqual(pendingOf(m).payouts.map((r) => r.id), ['po-1']);
    assert.deepEqual(pendingOf(m).refunds.map((r) => r.id), ['rf-1']);
    assert.deepEqual(paidOf(m).map((r) => r.id), ['rf-2', 'po-2']);
  });
});

describe('the words', () => {
  test('numbers only: the round, the cartela, the amount in ETB; the cause in plain words', () => {
    assert.equal(recordLabel(rec()), 'Payout: round 3, cartela 7, 12.75 ETB');
    assert.equal(recordLabel(rec({ kind: 'refund', amountSantim: 1000 })), 'Refund: round 3, cartela 7, 10.00 ETB');
    assert.equal(causeText(rec()), 'Winner');
    assert.equal(causeText(rec({ kind: 'refund', cause: 'round_cancelled' })), 'Round cancelled');
    assert.equal(causeText(rec({ kind: 'refund', cause: 'win_rejected' })), 'BINGO rejected');
  });

  test('every refusal the payment service gives has its own sentence, and each says nothing was changed', async () => {
    const { PaymentServiceError } = await import(new URL('../../../physicalbackend/src/services/paymentService.ts', import.meta.url).href);
    for (const code of ['already_paid', 'request_id_reused', 'round_not_won', 'payouts_pending', 'payout_not_found', 'refund_not_found']) {
      const words = moneyRefusalMessage(new PaymentServiceError(code, 'backend words'));
      assert.doesNotMatch(words, /backend words/, code);
      assert.match(words, /nothing was changed/, code);
    }
    assert.equal(moneyRefusalMessage(Object.assign(new Error('x'), { code: 'pin_rejected' })), 'The PIN is not correct: nothing was changed.');
    assert.equal(moneyRefusalMessage(new Error('odd')), 'Not recorded: odd');
    assert.equal(moneyRefusalMessage(null), 'Not recorded.');
  });
});
