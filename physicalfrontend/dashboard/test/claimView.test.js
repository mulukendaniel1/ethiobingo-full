// W1e: claimView.js on the fake DOM. The detected win: candidate cartela numbers, codes and pattern names, the completing ball, the
// round and the time, its status badge; Confirm and Reject shown disabled and marked "available in W2". The check form only with
// claim.check while the round can be checked; a bad cartela sends nothing; disabled while a check runs; emptied by clear(), a
// new session and after an answer. The checks with their status badges and duplicate counts; never a player, a seller or a
// request id; text only.
import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { buildClaimCard } from '../claimView.js';
import { CLAIM_CHECK_BUSY } from '../claimActions.js';
import { createStore, withBusy } from '../store.js';
import { all, byRole, fakeDocument, texts } from './fakeDom.js';

const XSS = '<img src=x onerror=alert(1)>';
const OPERATOR = { userId: 'u_op', isMainAdmin: false, role: 'operator', actions: ['dashboard.view', 'claim.check'], pinSet: true };
const round = (o = {}) => ({ id: 'r_1', roundNumber: 7, state: 'win_pending', drawMode: 'manual-keyed', ...o });
const overviewOf = (r) => ({ overview: { generatedAt: 'x', day: { date: '2026-12-07', timeZone: 'Africa/Addis_Ababa', from: 'a', to: 'b' }, cartelas: { registered: 20, max: 400 }, liveRound: r === null ? null : { round: r, drawCount: 12, remaining: 63, lastDraw: null, saleCount: 2, playerCount: 2, poolSantim: 2000 }, today: {} }, lastFive: [] });
const check = (o = {}) => ({ id: 'chk_1', cartelaNumber: 1, cartelaCode: 'PB-001-5', drawCount: 12, state: 'win_pending', result: 'candidate', patterns: ['row1'], pendingConfirmation: true, checkedBy: 'u_op', checkedAt: '2026-12-07T09:00:00.000Z', status: 'pending', duplicates: 2, ...o });
const board = (o = {}) => ({
  round: { id: 'r_1', roundNumber: 7, state: 'win_pending', drawMode: 'manual-keyed', drawCount: 12 },
  detection: { status: 'pending', drawSeq: 12, ball: 42, detectedAt: '2026-12-07T08:59:00.000Z', cartelas: [{ cartelaNumber: 1, cartelaCode: 'PB-001-5', patterns: ['row1', 'corners'] }, { cartelaNumber: 9, cartelaCode: 'PB-009-2', patterns: ['diag1'] }] },
  claims: [check(), check({ id: 'chk_2', cartelaNumber: 5, cartelaCode: 'PB-005-8', result: 'not_sold', status: 'not_sold', pendingConfirmation: false, patterns: [], duplicates: 0 })],
  total: 2,
  ...o,
});
const DEFS = [{ id: 'row1', label: 'Top row', positions: [0, 1, 2, 3, 4], numbersNeeded: 5 }, { id: 'corners', label: 'Four corners', positions: [0, 4, 20, 24], numbersNeeded: 4 }];

function setup(o = {}) {
  const { doc } = fakeDocument();
  const store = createStore();
  store.set({
    sessionStatus: 'signed_in', sessionInfo: o.info ?? OPERATOR, overview: overviewOf(o.round === undefined ? round() : o.round),
    claims: { board: o.board === undefined ? board() : o.board, loadError: o.loadError ?? null, op: null },
    patterns: { defs: DEFS, current: null, op: null, loadError: null },
  });
  const sends = [];
  let reloads = 0;
  const card = buildClaimCard(doc, {
    onCheck: async (roundId, roundNumber, cartela) => { sends.push({ roundId, roundNumber, cartela }); return o.outcome ?? { kind: 'checked', duplicate: false }; },
    onReload: async () => { reloads += 1; },
    onDecide: async (roundId, roundNumber, what, pin) => { sends.push({ roundId, roundNumber, what, pin }); return o.decided ?? { kind: 'decided' }; }, // W2
  });
  store.subscribe(card.update);
  card.update(store.get());
  const role = (r) => byRole(card.element, r);
  const text = (r) => (role(r) === null ? null : texts(role(r)).join(''));
  const submit = (value) => {
    role('claim-cartela').value = value;
    role('claim-form').dispatch('submit');
  };
  return { store, card, sends, role, text, submit, reloads: () => reloads };
}

describe('claims card (W1e)', () => {
  test('the detected win: badge, round, completing ball, time, every candidate with its code and pattern names', () => {
    const t = setup();
    assert.equal(t.text('win-badge'), 'Pending: waiting for the main admin');
    assert.equal(t.role('win-badge').childNodes[0].getAttribute('data-state'), 'warn');
    assert.equal(t.text('win-round'), 'Round 7, detected 07 Dec 2026, 11:59');
    assert.equal(t.text('win-ball'), 'Completed by ball 12: N-42');
    const cards = all(t.card.element).filter((e) => e.getAttribute('data-role') === 'win-cartela').map((e) => texts(e).join(''));
    assert.deepEqual(cards, ['Cartela 1 PB-001-5: Top row, Four corners', 'Cartela 9 PB-009-2: diag1']);
    assert.match(t.text('win-tv'), /Checking a possible BINGO/);
  });

  test('W2: an operator sees Confirm and Reject disabled; clicking them opens nothing and sends nothing', () => {
    const t = setup();
    for (const r of ['win-confirm', 'win-reject']) {
      const b = t.role(r);
      assert.equal(b.disabled, true, r);
      b.dispatch('click');
    }
    assert.equal(t.role('win-decide-form'), null);
    assert.match(t.text('win-decision'), /^Only the main admin confirms or rejects this BINGO/);
    assert.equal(t.sends.length, 0);
  });

  test('W2: the main admin confirms with one fingerprint per candidate and the PIN; both are emptied at once; a bad fingerprint sends nothing', async () => {
    const ADMIN = { userId: 'u_a', isMainAdmin: true, role: 'main_admin', actions: ['dashboard.view', 'claim.check', 'win.declare'], pinSet: true };
    const t = setup({ info: ADMIN });
    assert.equal(t.role('win-confirm').disabled, false);
    t.role('win-confirm').dispatch('click');
    const fields = all(t.card.element).filter((e) => e.getAttribute?.('data-role') === 'win-fingerprint');
    assert.deepEqual(fields.map((f) => f.getAttribute('name')), ['win-fp-1', 'win-fp-9'], 'one field per candidate');
    fields[0].value = '0A1B2C3D';
    fields[1].value = 'nothex!!';
    t.role('win-pin').value = '271828';
    t.role('win-decide-form').dispatch('submit');
    assert.equal(t.sends.length, 0);
    assert.match(t.text('win-decide-error'), /cartela 9/);
    assert.deepEqual([fields[0].value, fields[1].value, t.role('win-pin').value], ['', '', ''], 'emptied at once');
    fields[0].value = ' 0a1b2c3d ';
    fields[1].value = 'FFFF0000';
    t.role('win-pin').value = '271828';
    t.role('win-decide-form').dispatch('submit');
    await Promise.resolve();
    assert.deepEqual(t.sends, [{ roundId: 'r_1', roundNumber: 7, what: { kind: 'confirm', cards: [{ cartela: 1, fingerprint: '0a1b2c3d' }, { cartela: 9, fingerprint: 'ffff0000' }] }, pin: '271828' }]);
    assert.doesNotMatch(texts(t.card.element).join(''), /271828|0a1b2c3d|ffff0000/i, 'nothing typed is shown');
  });

  test('W2: the main admin rejects with a reason of 5 to 500 characters and the PIN', async () => {
    const ADMIN = { userId: 'u_a', isMainAdmin: true, role: 'main_admin', actions: ['dashboard.view', 'claim.check', 'win.declare'], pinSet: true };
    const t = setup({ info: ADMIN });
    t.role('win-reject').dispatch('click');
    t.role('win-reason').value = 'abc';
    t.role('win-pin').value = '271828';
    t.role('win-decide-form').dispatch('submit');
    assert.equal(t.sends.length, 0);
    assert.match(t.text('win-decide-error'), /5 to 500 characters/);
    t.role('win-reason').value = '  the paper card does not match  ';
    t.role('win-pin').value = '271828';
    t.role('win-decide-form').dispatch('submit');
    await Promise.resolve();
    assert.deepEqual(t.sends, [{ roundId: 'r_1', roundNumber: 7, what: { kind: 'reject', reason: 'the paper card does not match' }, pin: '271828' }]);
  });

  test('verified and rejected detections show their own badge; no detection, no win panel', () => {
    for (const [status, tone, words] of [['verified', 'ok', 'Verified'], ['rejected', 'bad', 'Rejected']]) {
      const t = setup({ board: board({ detection: { ...board().detection, status } }) });
      assert.equal(t.text('win-badge'), words);
      assert.equal(t.role('win-badge').childNodes[0].getAttribute('data-state'), tone);
    }
    const t = setup({ board: board({ detection: null }), round: round({ state: 'drawing' }) });
    assert.equal(t.role('win-panel'), null);
  });

  test('the checks: status badges, duplicate counts, newest first; never a player, a seller or a request id', () => {
    const t = setup();
    const items = all(t.card.element).filter((e) => e.getAttribute('data-role') === 'claim-item');
    assert.deepEqual(items.map((e) => e.getAttribute('data-kind')), ['pending', 'not_sold']);
    assert.match(texts(items[0]).join(''), /^Cartela 1 PB-001-5, after 12 balls Pending: waiting for the main admin Duplicate: checked 2 more times 07 Dec 2026, 12:00$/);
    assert.doesNotMatch(texts(items[1]).join(''), /Duplicate/);
    assert.equal(t.text('claim-status'), '2 cartelas checked in round 7.');
    const words = texts(t.card.element).join(' ');
    assert.doesNotMatch(words, /u_op|claim-req|chk_|player|seller/i);
  });

  test('more checks than shown are said; none at all is the empty state', () => {
    let t = setup({ board: board({ total: 150 }) });
    assert.equal(t.text('claim-more'), 'Showing the newest 2 of 150 checks.');
    t = setup({ board: board({ claims: [], total: 0, detection: null }), round: round({ state: 'drawing' }) });
    assert.match(t.text('claim-empty'), /No claim checked/);
  });

  test('the form: a number or code is sent as checked; a bad one is said and sends nothing; emptied after an answer', async () => {
    const t = setup({ round: round({ state: 'drawing' }), board: board({ detection: null, round: { ...board().round, state: 'drawing' } }) });
    t.submit('401');
    assert.match(t.text('claim-form-error'), /1 to 400/);
    t.submit('');
    assert.match(t.text('claim-form-error'), /Enter a cartela/);
    assert.equal(t.sends.length, 0);
    t.submit(' pb-001-5 ');
    await new Promise((r) => setImmediate(r));
    assert.deepEqual(t.sends, [{ roundId: 'r_1', roundNumber: 7, cartela: 'PB-001-5' }]);
    assert.equal(t.role('claim-cartela').value, '');
    assert.equal(t.text('claim-form-error'), '');
  });

  test('an outcome that is not known keeps the typed cartela; a check running disables the form', async () => {
    const t = setup({ outcome: { kind: 'unknown' } });
    t.submit('7');
    await new Promise((r) => setImmediate(r));
    assert.equal(t.role('claim-cartela').value, '7');
    t.store.update((s) => withBusy(s, CLAIM_CHECK_BUSY, true));
    assert.equal(t.role('claim-submit').disabled, true);
    assert.equal(t.role('claim-cartela').disabled, true);
    assert.equal(t.role('claim-submit').textContent, 'Checking…');
    t.submit('8');
    assert.equal(t.sends.length, 1, 'nothing while busy');
  });

  test('who: W2 a won round can be checked; no card without claim.check or a live round; a rejected round stays readable', () => {
    assert.notEqual(setup({ round: round({ state: 'won' }), board: board({ round: { ...board().round, state: 'won' }, detection: { ...board().detection, status: 'verified' } }) }).role('claim-form'), null);
    const ended = setup({ round: null, board: board({ round: { ...board().round, state: 'cancelled' }, detection: { ...board().detection, status: 'rejected' } }) });
    assert.notEqual(ended.role('claim-card'), null, 'W2: the cancelled round\'s board stays');
    assert.equal(ended.text('win-badge'), 'Rejected');
    assert.equal(ended.role('claim-form'), null, 'no check in a cancelled round');
    assert.equal(ended.role('win-confirm').disabled, true);
    assert.equal(setup({ info: { ...OPERATOR, actions: ['dashboard.view'] } }).role('claim-card'), null);
    assert.equal(setup({ round: null, board: null }).role('claim-card'), null);
  });

  test('clear() and a new session empty the field; a failed load is said with Retry', () => {
    const t = setup({ loadError: 'Database unavailable.' });
    assert.match(t.text('claim-load-error'), /The claims could not be loaded: Database unavailable\./);
    t.role('claim-load-error-retry').dispatch('click');
    assert.equal(t.reloads(), 1);
    t.role('claim-cartela').value = '12';
    t.card.clear();
    assert.equal(t.role('claim-cartela').value, '');
    t.role('claim-cartela').value = '13';
    t.store.set({ sessionInfo: { ...OPERATOR } });
    assert.equal(t.role('claim-cartela').value, '');
  });

  test('text only: an XSS code or pattern id is text', () => {
    const t = setup({ board: board({ detection: { ...board().detection, cartelas: [{ cartelaNumber: 1, cartelaCode: XSS, patterns: [XSS] }] } }) });
    assert.ok(texts(t.card.element).join('').includes(XSS));
    assert.equal(all(t.card.element).some((e) => e.tagName === 'IMG'), false);
  });
});
