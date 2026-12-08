// P5-J: recordView.js on the fake DOM. Nothing for a round whose details are not open; a live round says the record comes once it
// ends; an ended round shows the winners (cartela numbers and patterns, no player), the reconciliation (a failed check marked),
// the payouts and refunds, and the reveal with the server's checks; a keyed round says it has no order; integrity only for the main
// admin, its button disabled while checking; no input, no form, no PIN field.
import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { buildRecordSection } from '../recordView.js';
import { INTEGRITY_BUSY } from '../recordActions.js';
import { createStore, withBusy } from '../store.js';
import { all, byRole, fakeDocument, texts } from './fakeDom.js';

const BACKEND = new URL('../../../physicalbackend/src/', import.meta.url);
const { actionsFor } = await import(new URL('domain/permissions.ts', BACKEND).href);

const INFO = (role) => ({ userId: 'u1', isMainAdmin: role === 'main_admin', role, actions: [...actionsFor(role)], pinSet: true });
const ROUND = (o = {}) => ({
  id: 'r_1', roundNumber: 1, state: 'settled', drawMode: 'manual-server', priceSantim: 1000, winnersBp: 8500, operatorBp: 1500, playerLimit: 100,
  orderCommitment: 'c'.repeat(64), createdAt: '2026-12-08T08:00:00.000Z', createdBy: 'u1', startedAt: '2026-12-08T08:05:00.000Z', endedAt: '2026-12-08T09:00:00.000Z', cancelReason: null, ...o,
});
const SETTLEMENT = { poolSantim: 2000, operatorBp: 1500, operatorBaseSantim: 300, winnersPoolSantim: 1700, winnerCount: 1, perWinnerSantim: 1700, leftoverSantim: 0, operatorFinalSantim: 300 };
const WIN = (o = {}) => ({
  round: { id: 'r_1', roundNumber: 1, state: 'settled' }, decision: 'confirmed', wins: [{ cartelaNumber: 7, patterns: ['row1'] }], settlement: SETTLEMENT,
  payouts: [{ id: 'po_1', cartelaNumber: 7, amountSantim: 1700, status: 'paid' }], refunds: [], reason: null, ...o,
});
const REVEAL = { round: {}, commitment: 'c'.repeat(64), order: Array.from({ length: 75 }, (_, i) => i + 1), salt: 'a'.repeat(64), commitmentValid: true, drawn: [1, 2, 3], drawnMatchOrder: true };
const RECORD = (o = {}) => ({ roundId: 'r_1', ended: true, win: null, payments: null, reveal: null, noReveal: null, errors: { win: null, payments: null, reveal: null }, integrity: null, integrityError: null, ...o });

function setup(role = 'operator') {
  const { doc } = fakeDocument();
  const store = createStore();
  const calls = [];
  const sec = buildRecordSection(doc, { onCheckIntegrity: () => calls.push('integrity') });
  const show = (o = {}) => {
    store.set({ sessionStatus: 'signed_in', sessionInfo: INFO(role), ...o });
    sec.update(store.get());
  };
  return { doc, store, sec, show, calls, text: () => texts(sec.element).join(' ') };
}

describe('P5-J: recordView.js', () => {
  test('nothing for a round whose details are not open; an operator sees no integrity control', () => {
    const t = setup('operator');
    t.show();
    assert.equal(all(t.sec.element).length, 0);
    t.show({ historyDetail: { round: ROUND(), balls: null, drawCount: null, error: null }, record: RECORD({ roundId: 'r_other' }) });
    assert.equal(all(t.sec.element).length, 0, 'the record of another round is not shown');
  });

  test('a live round: the record comes once it ends', () => {
    const t = setup();
    t.show({ historyDetail: { round: ROUND({ state: 'drawing' }), balls: null, drawCount: null, error: null }, record: RECORD({ ended: false }) });
    assert.match(t.text(), /shown once this round has ended/);
  });

  test('an ended round: winners with patterns, reconciliation, payouts, and the reveal with its checks; no player', () => {
    const t = setup();
    t.show({ historyDetail: { round: ROUND(), balls: null, drawCount: null, error: null }, record: RECORD({ win: WIN(), reveal: REVEAL }) });
    const text = t.text();
    assert.match(text, /BINGO confirmed/);
    assert.match(text, /Cartela 7: row1/);
    assert.match(text, /Reconciliation: all checks pass/);
    assert.match(text, /Payout: cartela 7, 17\.00 ETB, paid/);
    assert.match(text, /OK: Commitment: The order and salt give the commitment/);
    assert.match(text, /Ball order: B-1, B-2/);
    assert.doesNotMatch(text, /Player|playerLabel/);
    assert.equal(byRole(t.sec.element, 'record-integrity'), null);
    assert.equal(all(t.sec.element).some((e) => ['input', 'form', 'textarea'].includes(e.tagName.toLowerCase())), false, 'no field, no form');
  });

  test('a failed check is marked FAILED with data-state failed', () => {
    const t = setup();
    t.show({ historyDetail: { round: ROUND(), balls: null, drawCount: null, error: null }, record: RECORD({ win: WIN({ settlement: { ...SETTLEMENT, operatorFinalSantim: 299 } }) }) });
    assert.match(t.text(), /Reconciliation: a check FAILED/);
    assert.ok(all(byRole(t.sec.element, 'record-reconcile')).some((e) => e.getAttribute('data-state') === 'failed'));
  });

  test('a keyed round says it has no order; a round ended before its start says why', () => {
    const t = setup();
    t.show({ historyDetail: { round: ROUND({ drawMode: 'manual-keyed' }), balls: null, drawCount: null, error: null }, record: RECORD({ win: WIN() }) });
    assert.match(t.text(), /keyed from the ball machine/);
    t.show({ historyDetail: { round: ROUND({ state: 'cancelled' }), balls: null, drawCount: null, error: null }, record: RECORD({ noReveal: 'no_ball_order', win: WIN({ decision: 'none', settlement: null, payouts: [] }) }) });
    assert.match(t.text(), /No server ball order/);
  });

  test('integrity: main admin only; the button asks, is disabled while checking; the result marks a broken chain', () => {
    const t = setup('main_admin');
    t.show();
    const button = byRole(t.sec.element, 'record-integrity-check');
    assert.ok(button);
    button.dispatch('click');
    assert.deepEqual(t.calls, ['integrity']);
    t.show({ busy: withBusy(t.store.get(), INTEGRITY_BUSY, true).busy });
    assert.equal(byRole(t.sec.element, 'record-integrity-check').disabled, true);
    t.show({ busy: {}, record: RECORD({ roundId: null, integrity: { checkedAt: '2026-12-08T10:00:00.000Z', audit: { ok: false, seq: 4, reason: 'hash mismatch' }, rounds: { checked: 2, damaged: null }, boot: null } }) });
    assert.match(t.text(), /FAILED: Audit chain: Broken at record 4/);
    assert.match(t.text(), /OK: Round histories: 2 rounds checked/);
  });
});
