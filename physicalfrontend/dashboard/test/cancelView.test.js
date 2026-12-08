// Stage S3e-3: cancelView.js on the fake DOM. The card only for an account that may cancel the live round in its state (a hint
// for an operator once drawing has started); two steps; the form bound to the round it was opened for, closed with both fields
// emptied when that round's id or state changes; the PIN a password field, emptied on submit (valid or not) and by clear();
// local checks send nothing; the reason counted in code points, with no maxlength; the reason kept for review after a refusal,
// emptied once the round is cancelled; disabled while the round lock is held, each control checking it again.
import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { buildCancelCard } from '../cancelView.js';
import { ROUND_BUSY } from '../roundActions.js';
import { REASON_PROBLEM } from '../cancelRules.js';
import { createStore, withBusy } from '../store.js';
import { all, byRole, fakeDocument, settle, texts } from './fakeDom.js';

const PIN = '482915';
const REASON = 'the price was set wrong';
const ADMIN = { userId: 'u_admin', isMainAdmin: true, role: 'main_admin', actions: ['dashboard.view', 'round.cancel'], pinSet: true };
const OPERATOR = { userId: 'u_op', isMainAdmin: false, role: 'operator', actions: ['dashboard.view', 'round.cancel'], pinSet: true };
const round = (o = {}) => ({ id: 'r_1', roundNumber: 7, state: 'selling', drawMode: 'manual-server', ...o });
const overviewOf = (r) => ({ overview: { generatedAt: 'x', day: { date: '2026-11-20', timeZone: 'Africa/Addis_Ababa', from: 'a', to: 'b' }, cartelas: { registered: 0, max: 400 }, liveRound: r === null ? null : { round: r, drawCount: 0, remaining: 75, lastDraw: null, saleCount: 3, playerCount: 3, poolSantim: 3000 }, today: {} }, lastFive: [] });

function setup(o = {}) {
  const { doc } = fakeDocument();
  const store = createStore();
  store.set({ sessionStatus: 'signed_in', sessionInfo: o.info ?? OPERATOR, overview: overviewOf(o.round === undefined ? round() : o.round) });
  const sends = [];
  let next = o.outcome ?? { kind: 'cancelled' };
  const card = buildCancelCard(doc, {
    onCancel: async (roundId, roundNumber, reason, pin) => {
      sends.push({ roundId, roundNumber, reason, pin, pinFieldThen: byRole(card.element, 'cancel-pin')?.value });
      return next;
    },
  });
  store.subscribe(card.update);
  card.update(store.get());
  const role = (r) => byRole(card.element, r);
  const text = (r) => role(r)?.textContent ?? null;
  const open = () => role('cancel-open').dispatch('click');
  const type = (reason, pin) => {
    role('cancel-reason').value = reason;
    role('cancel-reason').dispatch('input');
    role('cancel-pin').value = pin;
  };
  const submit = () => role('cancel-form').dispatch('submit');
  return { doc, store, card, sends, role, text, open, type, submit, answer: (x) => { next = x; } };
}

describe('who sees the card', () => {
  test('an operator while selling: "Cancel round 7…", no form until it is clicked', () => {
    const t = setup();
    assert.equal(t.text('cancel-open'), 'Cancel round 7…');
    assert.equal(t.role('cancel-form'), null);
    assert.equal(all(t.card.element).filter((e) => e.tagName === 'INPUT').length, 0, 'no field before the first step');
  });

  test('an operator once drawing has started: the hint, no button, no field', () => {
    for (const state of ['drawing', 'paused']) {
      const t = setup({ round: round({ state }) });
      assert.equal(t.text('cancel-hint'), 'Once drawing has started, only a main admin may cancel.');
      assert.equal(t.role('cancel-open'), null);
      assert.equal(all(t.card.element).filter((e) => e.tagName === 'INPUT' || e.tagName === 'BUTTON').length, 0);
    }
  });

  test('a main admin while selling, drawing or paused; nobody once won, settled or cancelled, or with no live round', () => {
    for (const state of ['selling', 'drawing', 'paused']) assert.equal(setup({ info: ADMIN, round: round({ state }) }).text('cancel-open'), 'Cancel round 7…', state);
    for (const state of ['won', 'settled', 'cancelled']) for (const info of [ADMIN, OPERATOR]) assert.equal(setup({ info, round: round({ state }) }).card.element.childNodes.length, 0, state);
    assert.equal(setup({ round: null }).card.element.childNodes.length, 0);
    assert.equal(setup({ info: { ...OPERATOR, actions: ['dashboard.view'] } }).card.element.childNodes.length, 0, 'without round.cancel');
  });
});

describe('the two steps', () => {
  test('the form names the round and what cancelling does; Keep the round closes it and empties both fields', () => {
    const t = setup();
    t.open();
    assert.equal(t.text('cancel-question'), 'Cancel round 7? This cannot be undone. Selling stops; the cartelas sold stay recorded. Nothing is refunded or paid out by this page.');
    assert.equal(t.text('cancel-submit'), 'Cancel round 7');
    assert.equal(t.text('cancel-keep'), 'Keep the round');
    t.type(REASON, PIN);
    t.role('cancel-keep').dispatch('click');
    assert.equal(t.role('cancel-form'), null);
    assert.equal(t.text('cancel-open'), 'Cancel round 7…');
    t.open();
    assert.equal(t.role('cancel-reason').value, '');
    assert.equal(t.role('cancel-pin').value, '');
    assert.equal(t.sends.length, 0);
  });

  test('the PIN is a password field this page never fills in; the reason has no maxlength (a browser counts UTF-16 units)', () => {
    const t = setup();
    t.open();
    const pin = t.role('cancel-pin');
    assert.equal(pin.getAttribute('type'), 'password');
    assert.equal(pin.getAttribute('autocomplete'), 'current-password');
    assert.equal(pin.value, '');
    assert.equal(t.role('cancel-reason').getAttribute('maxlength'), null);
    assert.equal(t.role('cancel-reason').getAttribute('type'), 'text');
    assert.equal(all(t.card.element).filter((e) => e.getAttribute('type') === 'password').length, 1);
  });

  test('the counter counts code points of the trimmed reason, as the backend does', () => {
    const t = setup();
    t.open();
    assert.equal(t.text('cancel-count'), '0 of 500 characters');
    t.type(`  ${'\u{1F600}'.repeat(3)}\u1230 `, '');
    assert.equal(t.text('cancel-count'), '4 of 500 characters');
    t.type('\u{1F600}'.repeat(500), '');
    assert.equal(t.text('cancel-count'), '500 of 500 characters');
  });
});

describe('submit', () => {
  test('a valid cancel: the PIN field is emptied before the handler runs; the round it was opened for; the reason as typed', async () => {
    const t = setup();
    t.open();
    t.type(`  ${REASON} `, PIN);
    const reason = t.role('cancel-reason');
    const pin = t.role('cancel-pin');
    t.submit();
    await settle();
    assert.deepEqual(t.sends, [{ roundId: 'r_1', roundNumber: 7, reason: `  ${REASON} `, pin: PIN, pinFieldThen: '' }]);
    assert.equal(t.role('cancel-form'), null, 'cancelled: the form closes');
    assert.equal(reason.value, '');
    assert.equal(pin.value, '');
  });

  test('local mistakes send nothing; the PIN field is emptied every time; no text holds the PIN or the reason', async () => {
    const t = setup();
    t.open();
    const cases = [
      ['', PIN, REASON_PROBLEM.empty],
      ['   ', PIN, REASON_PROBLEM.empty],
      ['a\u0000b', PIN, REASON_PROBLEM.invalid],
      ['\u{1F600}'.repeat(501), PIN, REASON_PROBLEM.too_long],
      [REASON, '', 'Enter your PIN to cancel the round.'],
      [REASON, '12345', 'The PIN must be exactly 6 digits.'],
      [REASON, '12a456', 'The PIN must be exactly 6 digits.'],
      [REASON, '111111', /^The PIN /],
    ];
    for (const [reason, pin, words] of cases) {
      t.type(reason, pin);
      t.submit();
      assert.equal(t.role('cancel-pin').value, '', 'emptied');
      if (typeof words === 'string') assert.equal(t.text('cancel-form-error'), words);
      else assert.match(t.text('cancel-form-error'), words);
      assert.equal(texts(t.card.element).join(' ').includes('12a456'), false);
    }
    await settle();
    assert.equal(t.sends.length, 0);
    assert.equal(texts(t.card.element).join(' ').includes(PIN), false);
    assert.equal(texts(t.card.element).join(' ').includes('price was set'), false);
  });

  test('a refusal keeps the reason for review; the PIN stays empty; changed and not_cancelled too', async () => {
    for (const kind of ['refused', 'changed', 'not_cancelled', 'invalid', 'busy', 'stale']) {
      const t = setup({ outcome: { kind } });
      t.open();
      t.type(REASON, PIN);
      t.submit();
      await settle();
      assert.ok(t.role('cancel-form'), kind);
      assert.equal(t.role('cancel-reason').value, REASON, kind);
      assert.equal(t.role('cancel-pin').value, '', kind);
    }
  });

  test('cancelled, matches, cancelled by another or no longer live: the form closes and both fields are emptied', async () => {
    for (const kind of ['cancelled', 'matches', 'other_reason', 'gone']) {
      const t = setup({ outcome: { kind } });
      t.open();
      t.type(REASON, PIN);
      const reason = t.role('cancel-reason');
      t.submit();
      await settle();
      assert.equal(t.role('cancel-form'), null, kind);
      assert.equal(reason.value, '', kind);
    }
  });

  test('an outcome that could not be confirmed: the card says so and sends nothing again', async () => {
    const t = setup({ outcome: { kind: 'uncertain' } });
    t.open();
    t.type(REASON, PIN);
    t.submit();
    await settle();
    assert.equal(t.text('cancel-notice'), 'The last cancel could not be confirmed. Nothing is sent again by itself: use Reload the board to check.');
    await settle(20);
    assert.equal(t.sends.length, 1);
  });
});

describe('the form belongs to one round', () => {
  test('the state changes (another operator starts it): the form closes, both fields emptied', () => {
    const t = setup({ info: ADMIN });
    t.open();
    t.type(REASON, PIN);
    t.store.set({ overview: overviewOf(round({ state: 'drawing' })) });
    assert.equal(t.role('cancel-form'), null);
    assert.equal(t.text('cancel-open'), 'Cancel round 7…');
    t.open();
    assert.equal(t.role('cancel-reason').value, '');
    assert.equal(t.role('cancel-pin').value, '');
    assert.match(t.text('cancel-question'), /Drawing stops/);
  });

  test('another live round, none, or no longer allowed: closed and emptied', () => {
    for (const change of [{ overview: overviewOf(round({ id: 'r_2', roundNumber: 8 })) }, { overview: overviewOf(null) }, { overview: overviewOf(round({ state: 'drawing' })) }, { sessionInfo: { ...OPERATOR, actions: ['dashboard.view'] } }]) {
      const t = setup();
      t.open();
      t.type(REASON, PIN);
      const reason = t.role('cancel-reason');
      const pin = t.role('cancel-pin');
      t.store.set(change);
      assert.equal(t.role('cancel-form'), null);
      assert.equal(reason.value, '');
      assert.equal(pin.value, '');
    }
  });

  test('an update of the same round in the same state keeps the form and what is typed', () => {
    const t = setup();
    t.open();
    t.type(REASON, PIN);
    t.store.set({ overview: overviewOf(round({ version: 3 })) });
    assert.ok(t.role('cancel-form'));
    assert.equal(t.role('cancel-reason').value, REASON);
    assert.equal(t.role('cancel-pin').value, PIN);
  });
});

describe('busy, clear() and another session', () => {
  test('while the round lock is held: every control is disabled, and each one checks it again', async () => {
    const t = setup();
    t.store.update((s) => withBusy(s, ROUND_BUSY, true));
    assert.equal(t.role('cancel-open').disabled, true);
    t.open();
    assert.equal(t.role('cancel-form'), null, 'a disabled button does nothing');
    t.store.update((s) => withBusy(s, ROUND_BUSY, false));
    t.open();
    t.type(REASON, PIN);
    t.store.update((s) => withBusy(s, ROUND_BUSY, true));
    for (const r of ['cancel-reason', 'cancel-pin', 'cancel-submit', 'cancel-keep']) assert.equal(t.role(r).disabled, true, r);
    assert.equal(t.text('cancel-submit'), 'Cancelling…');
    assert.equal(t.card.element.getAttribute('aria-busy'), 'true');
    t.submit();
    t.role('cancel-keep').dispatch('click');
    await settle();
    assert.equal(t.sends.length, 0);
    assert.ok(t.role('cancel-form'), 'Keep the round did nothing either');
  });

  test('clear() closes the form and empties the PIN, the reason and what the card said', async () => {
    const t = setup({ outcome: { kind: 'uncertain' } });
    t.open();
    t.type(REASON, PIN);
    t.submit();
    await settle();
    t.role('cancel-pin').value = PIN;
    const reason = t.role('cancel-reason');
    const pin = t.role('cancel-pin');
    t.card.clear();
    t.card.update(t.store.get());
    assert.equal(reason.value, '');
    assert.equal(pin.value, '');
    assert.equal(t.role('cancel-form'), null);
    assert.equal(t.text('cancel-notice'), '');
  });

  test('another session (a new sessionInfo) empties both fields and closes the form on the next update', () => {
    const t = setup({ info: ADMIN });
    t.open();
    t.type(REASON, PIN);
    const reason = t.role('cancel-reason');
    const pin = t.role('cancel-pin');
    t.store.set({ sessionInfo: { ...ADMIN } });
    assert.equal(reason.value, '');
    assert.equal(pin.value, '');
    assert.equal(t.role('cancel-form'), null);
  });
});
