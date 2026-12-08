// P5-H: moneyView.js on the fake DOM. An operator sees a hint and no figures; the main admin sees the totals, what is waiting, the
// won rounds to close and the recently paid. Two steps: a button opens one form bound to its record or round; the PIN is a
// password field emptied on submit (valid or not) and by clear(); a local PIN mistake sends nothing; the form closes once its
// record is paid; a round can be closed only once every payout is paid; nothing shows who paid or a request id.
import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { buildMoneyPanel } from '../moneyView.js';
import { MONEY_WRITE_BUSY } from '../moneyActions.js';
import { createStore, withBusy } from '../store.js';
import { byRole, fakeDocument, settle, texts } from './fakeDom.js';

const PIN = '482915';
const ADMIN = { userId: 'u_admin', isMainAdmin: true, role: 'main_admin', actions: ['dashboard.view', 'payment.record', 'round.close'], pinSet: true };
const OPERATOR = { userId: 'u_op', isMainAdmin: false, role: 'operator', actions: ['dashboard.view'], pinSet: true };
const PAYOUT = { kind: 'payout', id: 'po-1', roundId: 'r_3', roundNumber: 3, cartelaNumber: 7, amountSantim: 1275, status: 'pending', cause: null, createdAt: 'c', paidAt: null };
const REFUND = { kind: 'refund', id: 'rf-1', roundId: 'r_2', roundNumber: 2, cartelaNumber: 9, amountSantim: 1000, status: 'paid', cause: 'win_rejected', createdAt: 'c', paidAt: '2026-12-08T10:00:00Z' };
const WON = { roundId: 'r_3', roundNumber: 3, state: 'won', poolSantim: 3000, operatorFinalSantim: 450, winnersPoolSantim: 2550, winnerCount: 2, perWinnerSantim: 1275 };
const money = (o = {}) => ({
  settlements: { rounds: 1, poolSantim: 3000, operatorFinalSantim: 450, winnersPoolSantim: 2550 },
  payouts: { pendingCount: 1, pendingSantim: 1275, paidCount: 0, paidSantim: 0 },
  refunds: { pendingCount: 0, pendingSantim: 0, paidCount: 1, paidSantim: 1000 },
  outstandingSantim: 1275, payoutRecords: [PAYOUT], refundRecords: [REFUND], rounds: [WON], ...o,
});

function setup(o = {}) {
  const { doc } = fakeDocument();
  const store = createStore();
  store.set({ sessionStatus: 'signed_in', sessionInfo: o.info ?? ADMIN });
  store.update((s) => ({ ...s, money: { overview: o.overview === undefined ? money() : o.overview, loadError: null } }));
  const sends = [];
  let next = { kind: 'done' };
  const panel = buildMoneyPanel(doc, {
    onReload: async () => undefined,
    onPay: async (record, pin) => { sends.push({ what: 'pay', id: record.id, pin, fieldThen: byRole(panel.element, 'money-pin').value }); return next; },
    onClose: async (roundId, roundNumber, pin) => { sends.push({ what: 'close', roundId, roundNumber, pin }); return next; },
  });
  store.subscribe(panel.update);
  panel.update(store.get());
  const role = (r) => byRole(panel.element, r);
  const typeAndSubmit = (pin) => { role('money-pin').value = pin; role('money-form').dispatch('submit'); };
  return { store, panel, sends, role, typeAndSubmit, answer: (x) => { next = x; }, all: () => texts(panel.element).join(' ') };
}

describe('who sees what', () => {
  test('an operator: the hint, no figures, no form', () => {
    const t = setup({ info: OPERATOR });
    assert.equal(t.role('money-hint').textContent, 'Only the main admin records payouts and refunds and closes won rounds.');
    assert.equal(t.role('money-figures').hidden, true);
    assert.equal(t.role('money-form').hidden, true);
    assert.doesNotMatch(t.all(), /ETB/);
  });

  test('the main admin: the totals, what is waiting, the round to close and the recently paid; never who paid', () => {
    const t = setup();
    assert.equal(t.role('money-figures').hidden, false);
    const totals = texts(t.role('money-totals')).join('|');
    for (const s of ['Still owed|12.75 ETB', 'Payouts waiting|1, 12.75 ETB', 'Refunds paid|1, 10.00 ETB', 'Sales of won rounds|30.00 ETB', "Winners' share|25.50 ETB", 'Operator share|4.50 ETB']) assert.ok(totals.includes(s), s);
    assert.match(t.role('money-pending').textContent, /Payout: round 3, cartela 7, 12\.75 ETB \(Winner\)/);
    assert.match(t.role('money-paid').textContent, /Refund: round 2, cartela 9, 10\.00 ETB \(BINGO rejected\), paid 2026-12-08T10:00:00Z/);
    assert.doesNotMatch(t.all(), /u_admin|req-/);
  });
});

describe('recording paid', () => {
  test('two steps: the form names the record; the PIN is sent and the field emptied at once; done closes the form', async () => {
    const t = setup();
    assert.equal(t.role('money-form').hidden, true);
    t.role('money-pay-payout').dispatch('click');
    assert.equal(t.role('money-form').hidden, false);
    assert.match(t.role('money-question').textContent, /^Record as paid: Payout: round 3, cartela 7, 12\.75 ETB\./);
    assert.equal(t.role('money-pin').getAttribute('type'), 'password');
    t.typeAndSubmit(PIN);
    await settle();
    assert.deepEqual(t.sends, [{ what: 'pay', id: 'po-1', pin: PIN, fieldThen: '' }]);
    assert.equal(t.role('money-form').hidden, true);
    assert.doesNotMatch(t.all(), new RegExp(PIN));
  });

  test('a PIN in the wrong form sends nothing and says why; the field is emptied anyway', async () => {
    const t = setup();
    t.role('money-pay-payout').dispatch('click');
    t.typeAndSubmit('12');
    await settle();
    assert.equal(t.sends.length, 0);
    assert.match(t.role('money-form-error').textContent, /^The PIN /);
    assert.equal(t.role('money-pin').value, '');
  });

  test('a refusal keeps the form open for another try; once the record is paid the form closes by itself', async () => {
    const t = setup();
    t.answer({ kind: 'refused' });
    t.role('money-pay-payout').dispatch('click');
    t.typeAndSubmit(PIN);
    await settle();
    assert.equal(t.role('money-form').hidden, false);
    t.store.update((s) => ({ ...s, money: { overview: money({ payoutRecords: [{ ...PAYOUT, status: 'paid', paidAt: 'p' }] }), loadError: null } }));
    assert.equal(t.role('money-form').hidden, true);
  });

  test('while a write is out every control is disabled; clear() closes the form and empties the PIN', () => {
    const t = setup();
    t.role('money-pay-payout').dispatch('click');
    t.role('money-pin').value = '4829';
    t.store.update((s) => withBusy(s, MONEY_WRITE_BUSY, true));
    assert.equal(t.role('money-submit').disabled, true);
    assert.equal(t.role('money-pin').disabled, true);
    t.store.update((s) => withBusy(s, MONEY_WRITE_BUSY, false));
    t.panel.clear();
    assert.equal(t.role('money-pin').value, '');
    assert.equal(t.role('money-form').hidden, true);
  });
});

describe('closing a won round', () => {
  test('not while a payout is pending; once every payout is paid, two steps and the PIN', async () => {
    const t = setup();
    assert.match(t.role('money-close').textContent, /Round 3: 1 payout still to pay\./);
    assert.equal(t.role('money-close-open').disabled, true);
    t.store.update((s) => ({ ...s, money: { overview: money({ payoutRecords: [{ ...PAYOUT, status: 'paid', paidAt: 'p' }] }), loadError: null } }));
    assert.match(t.role('money-close').textContent, /Round 3: every payout is paid\./);
    assert.equal(t.role('money-close-open').disabled, false);
    t.role('money-close-open').dispatch('click');
    assert.match(t.role('money-question').textContent, /^Close round 3: every payout is paid\./);
    t.typeAndSubmit(PIN);
    await settle();
    assert.deepEqual(t.sends, [{ what: 'close', roundId: 'r_3', roundNumber: 3, pin: PIN }]);
  });

  test('no won round: nothing to close', () => {
    const t = setup({ overview: money({ rounds: [{ ...WON, state: 'settled' }] }) });
    assert.equal(t.role('money-close-open'), null);
    assert.match(t.role('money-close').textContent, /No won round is waiting to be closed\./);
  });
});
