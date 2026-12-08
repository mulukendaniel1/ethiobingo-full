// P5-J: recordRules.js. Who may read which part (from the backend's own permissions); the decision and the winners (cartela
// numbers and patterns, never a player); the reconciliation in the application (owner decision D2): every check passes for a
// consistent settlement and for refunds at the ticket price, and each kind of inconsistency is reported as a failed check, never
// hidden; the payment lines with when they were paid; the reveal with the server's checks; the integrity lines.
import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import {
  allOk, decisionText, hasServerOrder, integrityLines, isEnded, mayCheckIntegrity, maySeePaymentTimes, maySeeReveal, maySeeWinners,
  noRevealText, paymentLines, reconcile, revealLines, winnerLines,
} from '../recordRules.js';

const BACKEND = new URL('../../../physicalbackend/src/', import.meta.url);
const { actionsFor } = await import(new URL('domain/permissions.ts', BACKEND).href);

const signedIn = (role) => ({ sessionStatus: 'signed_in', sessionInfo: { userId: 'u1', isMainAdmin: role === 'main_admin', role, actions: [...actionsFor(role)], pinSet: true } });
const ROUND = { id: 'r_1', state: 'settled', drawMode: 'manual-server', priceSantim: 1000 };
// pool 3000 (3 sales of 10 ETB), operator 15 %: base 450, winners pool 2550, 2 winners: 1275 each, no leftover.
const SETTLEMENT = { poolSantim: 3000, operatorBp: 1500, operatorBaseSantim: 450, winnersPoolSantim: 2550, winnerCount: 2, perWinnerSantim: 1275, leftoverSantim: 0, operatorFinalSantim: 450 };
const WIN = (o = {}) => ({
  round: { id: 'r_1', roundNumber: 1, state: 'settled' }, decision: 'confirmed',
  wins: [{ cartelaNumber: 3, patterns: ['row1'] }, { cartelaNumber: 9, patterns: ['row1', 'diag1'] }],
  settlement: SETTLEMENT,
  payouts: [{ id: 'po_1', cartelaNumber: 3, amountSantim: 1275, status: 'paid' }, { id: 'po_2', cartelaNumber: 9, amountSantim: 1275, status: 'paid' }],
  refunds: [], reason: null, ...o,
});

describe('P5-J: recordRules.js', () => {
  test('who may read what: the backend permissions decide; integrity and payment times are the main admin only', () => {
    const op = signedIn('operator');
    const boss = signedIn('main_admin');
    assert.deepEqual([maySeeWinners(op), maySeeReveal(op), maySeePaymentTimes(op), mayCheckIntegrity(op)], [true, true, false, false]);
    assert.deepEqual([maySeeWinners(boss), maySeeReveal(boss), maySeePaymentTimes(boss), mayCheckIntegrity(boss)], [true, true, true, true]);
    assert.equal(maySeeWinners({ sessionStatus: 'signed_out', sessionInfo: null }), false);
    assert.deepEqual(['selling', 'drawing', 'paused', 'win_pending', 'won', 'settled', 'cancelled'].map((state) => isEnded({ state })), [false, false, false, false, true, true, true]);
    assert.deepEqual(['auto', 'manual-server', 'manual-keyed'].map((drawMode) => hasServerOrder({ drawMode })), [true, true, false]);
  });

  test('the decision and the winners: cartela numbers and patterns only', () => {
    assert.match(decisionText('confirmed', 'settled'), /confirmed/);
    assert.match(decisionText('rejected', 'cancelled'), /rejected.*refunded/);
    assert.match(decisionText('none', 'cancelled'), /cancelled/);
    assert.deepEqual(winnerLines(WIN()), ['Cartela 3: row1', 'Cartela 9: row1, diag1']);
    assert.deepEqual(winnerLines(WIN({ wins: [{ cartelaNumber: 4, patterns: [] }] })), ['Cartela 4: no pattern recorded']);
  });

  test('a consistent settled round: every check passes, with its figures', () => {
    const checks = reconcile(ROUND, WIN());
    assert.deepEqual(checks.map((c) => c.label), ['Split', 'Winners pool', 'Operator final', 'Winners', 'Payout amounts', 'Pool', 'Outstanding']);
    assert.equal(allOk(checks), true, JSON.stringify(checks));
    assert.match(checks.find((c) => c.label === 'Pool').text, /Payouts 25\.50 ETB \+ operator final 4\.50 ETB = pool 30\.00 ETB/);
    assert.match(checks.find((c) => c.label === 'Winners').text, /2 confirmed cartelas, 2 payouts, settlement for 2/);
  });

  test('each inconsistency is a failed check', () => {
    const bad = (o, label) => {
      const c = reconcile(ROUND, WIN(o)).find((x) => x.label === label);
      assert.equal(c.ok, false, `${label}: ${JSON.stringify(o)}`);
    };
    bad({ settlement: { ...SETTLEMENT, operatorBaseSantim: 451 } }, 'Split');
    bad({ settlement: { ...SETTLEMENT, perWinnerSantim: 1274 } }, 'Winners pool');
    bad({ settlement: { ...SETTLEMENT, operatorFinalSantim: 449 } }, 'Operator final');
    bad({ wins: [{ cartelaNumber: 3, patterns: ['row1'] }] }, 'Winners');
    bad({ payouts: [{ id: 'po_1', cartelaNumber: 3, amountSantim: 1275, status: 'paid' }, { id: 'po_2', cartelaNumber: 9, amountSantim: 1300, status: 'paid' }] }, 'Payout amounts');
    bad({ payouts: [{ id: 'po_1', cartelaNumber: 3, amountSantim: 1275, status: 'paid' }, { id: 'po_2', cartelaNumber: 9, amountSantim: 1300, status: 'paid' }] }, 'Pool');
    bad({ payouts: [{ id: 'po_1', cartelaNumber: 3, amountSantim: 1275, status: 'paid' }, { id: 'po_2', cartelaNumber: 9, amountSantim: 1275, status: 'pending' }] }, 'Outstanding');
    assert.equal(allOk(reconcile(ROUND, WIN({ settlement: { ...SETTLEMENT, operatorBaseSantim: 451 } }))), false);
  });

  test('a won round with a pending payout is not a fault; it says what is still to pay', () => {
    const w = WIN({ payouts: [{ id: 'po_1', cartelaNumber: 3, amountSantim: 1275, status: 'paid' }, { id: 'po_2', cartelaNumber: 9, amountSantim: 1275, status: 'pending' }] });
    const c = reconcile({ ...ROUND, state: 'won' }, w).find((x) => x.label === 'Outstanding');
    assert.deepEqual(c, { label: 'Outstanding', ok: true, text: '1 still to pay: 12.75 ETB' });
  });

  test('a cancelled or rejected round: no settlement; each refund is the ticket price', () => {
    const refunds = [{ id: 'rf_1', cartelaNumber: 3, amountSantim: 1000, cause: 'win_rejected', status: 'paid' }, { id: 'rf_2', cartelaNumber: 9, amountSantim: 1000, cause: 'win_rejected', status: 'pending' }];
    const w = WIN({ decision: 'rejected', wins: [], settlement: null, payouts: [], refunds, reason: 'paper does not match' });
    const checks = reconcile({ ...ROUND, state: 'cancelled' }, w);
    assert.deepEqual(checks.map((c) => [c.label, c.ok]), [['Refunds', true], ['Outstanding', true]]);
    assert.match(checks[0].text, /2 refunds, 20\.00 ETB; each is the ticket price 10\.00 ETB/);
    const wrong = reconcile({ ...ROUND, state: 'cancelled' }, WIN({ ...w, refunds: [{ ...refunds[0], amountSantim: 900 }] }));
    assert.equal(wrong[0].ok, false);
  });

  test('payment lines: status, and when paid only from the main admin record', () => {
    assert.deepEqual(paymentLines(WIN(), null), ['Payout: cartela 3, 12.75 ETB, paid', 'Payout: cartela 9, 12.75 ETB, paid']);
    const p = { payouts: [{ id: 'po_1', paidAt: '2026-12-08T10:00:00.000Z' }], refunds: [] };
    assert.equal(paymentLines(WIN(), /** @type {any} */ (p))[0], 'Payout: cartela 3, 12.75 ETB, paid 2026-12-08T10:00:00.000Z');
    const r = WIN({ payouts: [], refunds: [{ id: 'rf_1', cartelaNumber: 5, amountSantim: 1000, cause: 'round_cancelled', status: 'pending' }] });
    assert.deepEqual(paymentLines(r, null), ['Refund (round cancelled): cartela 5, 10.00 ETB, pending']);
  });

  test('the reveal: both server checks said first, a failure in capitals; the order with letters', () => {
    const order = Array.from({ length: 75 }, (_, i) => 75 - i);
    const ok = revealLines({ round: {}, commitment: 'c'.repeat(64), order, salt: 'a'.repeat(64), commitmentValid: true, drawn: [75, 74], drawnMatchOrder: true });
    assert.deepEqual(ok.slice(0, 2).map((l) => l.ok), [true, true]);
    assert.match(ok.find((l) => l.label === 'Ball order').text, /^O-75, O-74, /);
    const bad = revealLines({ round: {}, commitment: 'c', order, salt: 's', commitmentValid: false, drawn: [1], drawnMatchOrder: false });
    assert.deepEqual(bad.slice(0, 2).map((l) => [l.ok, /NOT/.test(l.text)]), [[false, true], [false, true]]);
    assert.match(noRevealText('no_ball_order'), /keyed from the ball machine|ended before it started/);
    assert.match(noRevealText('round_not_ended'), /after the round ends/);
  });

  test('integrity lines: a broken chain and a damaged round are failures, said with where', () => {
    const good = integrityLines({ checkedAt: 'x', audit: { ok: true, records: 12, lastSeq: 12 }, rounds: { checked: 3, damaged: null }, boot: { auditRecords: 10, lastSeq: 10, roundsValidated: 3, recovered: [] } });
    assert.deepEqual(good.map((l) => l.ok), [true, true, true]);
    assert.match(good[0].text, /12 records verified, last 12/);
    const bad = integrityLines({ checkedAt: 'x', audit: { ok: false, seq: 4, reason: 'hash mismatch' }, rounds: { checked: 3, damaged: { roundId: 'r_2', code: 'draw_gap', at: 'draw' } }, boot: null });
    assert.deepEqual(bad.map((l) => l.ok), [false, false]);
    assert.match(bad[0].text, /Broken at record 4/);
    assert.match(bad[1].text, /r_2/);
  });
});
