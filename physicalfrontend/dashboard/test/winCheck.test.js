// WIN CHECK (owner approval 2026-12-09): winCheck.js and the gold button beside Resume (roundView.js). The text names cartela
// numbers, codes and patterns only; several winners are all listed; no winner and a fault say so; a mismatch with the stored win is
// reported, never hidden; the check runs only when pressed, one at a time, only for operators and main admins and only for a round
// with balls drawn that has not ended; an answer for another round is not shown; 403 not_operator signs out.
import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { initialState, createStore } from '../store.js';
import { buildRoundPanel } from '../roundView.js';
import { WIN_CHECK_BUSY, WIN_CHECK_LABEL, makeWinCheckActions, mayWinCheck, patternName, winCheckLines, winCheckStateOf } from '../winCheck.js';
import { byRole, fakeDocument, settle } from './fakeDom.js';

const BACKEND = new URL('../../../physicalbackend/src/', import.meta.url);
const { actionsFor } = await import(new URL('domain/permissions.ts', BACKEND).href);

const RESULT = (o = {}) => ({
  round: { id: 'r_1', roundNumber: 4, state: 'win_pending', drawCount: 12 }, soldCount: 20, patterns: ['row1', 'corners'],
  winners: [{ cartelaNumber: 7, cartelaCode: 'PB-007-3', patterns: ['row1'] }, { cartelaNumber: 31, cartelaCode: 'PB-031-5', patterns: ['row1', 'corners'] }],
  fault: null, matchesDetection: true, ...o,
});
const err = (status, code, message = code) => Object.assign(new Error(message), { status, code });

describe('winCheckLines', () => {
  test('several winners: each cartela with its code and every completed pattern by name; drawing has stopped, the main admin decides', () => {
    const l = winCheckLines(RESULT());
    assert.equal(l.heading, 'WIN CHECK: 2 winning cartelas');
    assert.deepEqual(l.winners, ['Cartela 7 (PB-007-3): Row 1', 'Cartela 31 (PB-031-5): Row 1, Four corners']);
    assert.equal(l.note, '20 sold cartelas checked on 12 balls drawn. Drawing has stopped. Compare the paper cards; the main admin confirms or rejects the win.');
  });

  test('one winner; no winner; a mismatch with the stored win is said, never hidden; a fault names the cartela and changes nothing', () => {
    assert.equal(winCheckLines(RESULT({ winners: [RESULT().winners[0]] })).heading, 'WIN CHECK: 1 winning cartela');
    const none = winCheckLines(RESULT({ round: { id: 'r_1', roundNumber: 4, state: 'drawing', drawCount: 1 }, soldCount: 1, winners: [] }));
    assert.deepEqual(none, { heading: 'WIN CHECK: no winning cartela', winners: [], note: '1 sold cartela checked on 1 ball drawn.' });
    assert.match(winCheckLines(RESULT({ matchesDetection: false })).note, /does not match the win the draws recorded\. Tell the main admin; nothing was changed\.$/);
    assert.match(winCheckLines(RESULT({ winners: [], matchesDetection: false })).note, /does not match/);
    const fault = winCheckLines(RESULT({ winners: [], fault: { code: 'already_complete', cartelaNumber: 7 }, matchesDetection: false }));
    assert.deepEqual(fault, { heading: 'WIN CHECK could not decide', winners: [], note: 'The server found a problem (cartela 7): already_complete. Nothing was changed. Tell the main admin.' });
  });

  test('every pattern has a name; an unknown id is shown as it came', () => {
    for (const id of ['row1', 'row5', 'colB', 'colO', 'diag1', 'diag2', 'corners']) assert.notEqual(patternName(id), id, id);
    assert.equal(patternName('x'), 'x');
  });
});

describe('mayWinCheck', () => {
  const s = (role) => ({ ...initialState(), sessionStatus: 'signed_in', sessionInfo: { userId: 'u1', isMainAdmin: role === 'main_admin', role, actions: [...actionsFor(role)], pinSet: true } });
  test('operators and main admins, for a round that is drawing, paused or waiting for a decision; not while selling or after it ended', () => {
    for (const role of ['operator', 'main_admin']) {
      for (const state of ['drawing', 'paused', 'win_pending']) assert.equal(mayWinCheck(s(role), { id: 'r_1', state }), true, `${role} ${state}`);
      for (const state of ['selling', 'won', 'settled', 'cancelled']) assert.equal(mayWinCheck(s(role), { id: 'r_1', state }), false, `${role} ${state}`);
    }
    assert.equal(mayWinCheck({ ...s('operator'), sessionInfo: { ...s('operator').sessionInfo, actions: [] } }, { id: 'r_1', state: 'drawing' }), false, 'without claim.check');
    assert.equal(mayWinCheck(s('operator'), null), false, 'no live round');
  });
});

describe('makeWinCheckActions', () => {
  function setup(role = 'operator', answer = RESULT()) {
    const store = createStore();
    store.set({ sessionStatus: 'signed_in', sessionInfo: { userId: 'u1', isMainAdmin: role === 'main_admin', role, actions: [...actionsFor(role)], pinSet: true } });
    const calls = [];
    let release = () => {};
    let held = false;
    const api = {
      winCheck: (id) => {
        calls.push(id);
        if (held) return new Promise((r) => { release = () => r(answer); });
        return answer instanceof Error ? Promise.reject(answer) : Promise.resolve(answer);
      },
    };
    let signedOut = 0;
    const a = makeWinCheckActions({ api, store, notAllowed: () => { signedOut += 1; } });
    return { store, calls, a, hold: () => { held = true; }, release: () => release(), signedOut: () => signedOut };
  }
  const LIVE = { id: 'r_1', state: 'win_pending' };

  test('one GET for the live round when pressed; the answer kept for that round; the busy flag released', async () => {
    const t = setup();
    assert.equal(await t.a.check(LIVE), 'done');
    assert.deepEqual(t.calls, ['r_1']);
    assert.deepEqual(winCheckStateOf(t.store.get()), { roundId: 'r_1', result: RESULT(), error: null });
    assert.notEqual(t.store.get().busy[WIN_CHECK_BUSY], true);
  });

  test('one check at a time: a second press while the first is out sends nothing', async () => {
    const t = setup();
    t.hold();
    const first = t.a.check(LIVE);
    assert.equal(await t.a.check(LIVE), 'busy');
    t.release();
    assert.equal(await first, 'done');
    assert.equal(t.calls.length, 1);
  });

  test('nothing is sent while selling, after the round ended, with no live round, or signed out', async () => {
    const t = setup();
    for (const r of [{ id: 'r_1', state: 'selling' }, { id: 'r_1', state: 'settled' }, null]) assert.equal(await t.a.check(r), 'none');
    t.store.set({ sessionStatus: 'signed_out' });
    assert.equal(await t.a.check(LIVE), 'none');
    assert.equal(t.calls.length, 0);
  });

  test('a failure is said; 403 not_operator signs out; a quiet cancellation says nothing; clear() drops it all', async () => {
    const failed = setup('operator', err(503, 'unavailable', 'The service is busy.'));
    assert.equal(await failed.a.check(LIVE), 'failed');
    assert.equal(winCheckStateOf(failed.store.get()).error, 'WIN CHECK could not be run: The service is busy.');
    const out = setup('operator', err(403, 'not_operator'));
    assert.equal(await out.a.check(LIVE), 'stale');
    assert.equal(out.signedOut(), 1);
    const quiet = setup('operator', err(0, 'cancelled'));
    assert.equal(await quiet.a.check(LIVE), 'stale');
    assert.equal(winCheckStateOf(quiet.store.get()).error, null);
    failed.a.clear();
    assert.deepEqual(winCheckStateOf(failed.store.get()), { roundId: null, result: null, error: null });
  });
});

describe('the WIN CHECK button and its answer in the round panel', () => {
  const ROUND = { id: 'r_1', roundNumber: 4, state: 'drawing', drawMode: 'manual-server', priceSantim: 1000, winnersBp: 8000, operatorBp: 1000, playerLimit: 100, orderCommitment: null, createdAt: 'x', createdBy: 'u1', startedAt: 'x', endedAt: null, cancelReason: null };
  const state = (round, o = {}) => ({
    ...initialState(), sessionStatus: 'signed_in',
    sessionInfo: { userId: 'u1', isMainAdmin: false, role: 'operator', actions: [...actionsFor('operator')], pinSet: true },
    overview: {
      overview: {
        generatedAt: 'x', day: { date: 'd', timeZone: 'Africa/Addis_Ababa', from: 'a', to: 'b' }, cartelas: { registered: 1, max: 400 },
        liveRound: { round, drawCount: 3, remaining: 72, lastDraw: { sequence: 3, ball: 61, source: 'server', drawnBy: 'u1', drawnAt: 'x' }, saleCount: 2, playerCount: 2, poolSantim: 2000 },
        today: { roundsCreated: 1, roundsStarted: 1, roundsCancelled: 0, saleCount: 2, salesSantim: 2000, cancelledSaleCount: 0, cancelledSalesSantim: 0 },
      },
      lastFive: [],
    },
    draws: null,
    ...o,
  });
  function panel(withHandler = true) {
    const { doc } = fakeDocument();
    let pressed = 0;
    const p = buildRoundPanel(doc, {
      onCreate: () => {}, onCommand: () => {}, onDrawNext: () => {}, onDrawKeyed: async () => true, onReload: () => {},
      ...(withHandler ? { onWinCheck: () => { pressed += 1; } } : {}),
    });
    doc.body.appendChild(p.element);
    return { p, role: (r) => byRole(p.element, r), pressed: () => pressed };
  }

  test('beside Resume, labelled WIN CHECK, gold (the standard button: no secondary or ghost class); pressing it only calls the handler', async () => {
    const t = panel();
    t.p.update(state(ROUND));
    const b = t.role('round-win-check');
    assert.ok(b !== null);
    assert.equal(b.textContent, WIN_CHECK_LABEL);
    assert.equal(b.getAttribute('class'), null, 'the default gold button');
    const kids = [...t.role('round-commands').childNodes].map((c) => c.getAttribute('data-role'));
    assert.equal(kids.at(-1), 'round-win-check');
    assert.equal(kids.at(-2), 'round-resume', 'right after Resume');
    b.dispatch('click');
    await settle();
    assert.equal(t.pressed(), 1);
  });

  test('shown while drawing, paused or waiting for a decision; not while selling; not without a handler; disabled while a check is out', () => {
    const t = panel();
    for (const st of ['drawing', 'paused', 'win_pending']) {
      t.p.update(state({ ...ROUND, state: st }));
      assert.ok(t.role('round-win-check') !== null, st);
    }
    t.p.update(state({ ...ROUND, state: 'selling', startedAt: null }));
    assert.equal(t.role('round-win-check'), null, 'selling');
    t.p.update(state(ROUND, { busy: { [WIN_CHECK_BUSY]: true } }));
    assert.equal(t.role('round-win-check').disabled, true);
    const none = panel(false);
    none.p.update(state(ROUND));
    assert.equal(none.role('round-win-check'), null);
  });

  test('the answer for the live round lists every winning cartela with its patterns; another round\'s answer is not shown; an error is said', () => {
    const t = panel();
    t.p.update(state({ ...ROUND, state: 'win_pending' }, { winCheck: { roundId: 'r_1', result: RESULT(), error: null } }));
    assert.equal(t.role('win-check-heading').textContent, 'WIN CHECK: 2 winning cartelas');
    assert.deepEqual([...t.role('win-check-winners').childNodes].map((li) => li.textContent), ['Cartela 7 (PB-007-3): Row 1', 'Cartela 31 (PB-031-5): Row 1, Four corners']);
    assert.match(t.role('win-check-note').textContent, /the main admin confirms or rejects the win/);
    assert.doesNotMatch(t.role('win-check-result').textContent, /Player|label/i, 'no player name in the answer');
    t.p.update(state({ ...ROUND, id: 'r_2' }, { winCheck: { roundId: 'r_1', result: RESULT(), error: null } }));
    assert.equal(t.role('win-check-heading'), null, 'another round');
    t.p.update(state(ROUND, { winCheck: { roundId: 'r_1', result: null, error: 'WIN CHECK could not be run: busy' } }));
    assert.equal(t.role('win-check-error').textContent, 'WIN CHECK could not be run: busy');
  });
});
