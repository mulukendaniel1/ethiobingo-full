// Stage S3e-5: historyRules.js. Who sees the history (dashboard.view) and the drawn balls (draw.history.view), from the
// backend's own permissions.ts; the fields kept of a round (never the version); the date check; the filters (status, the
// creation day in the venue's time zone, round number or id) and their problems; the row and detail texts.
import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { FILTER_PROBLEM, HISTORY_LIMIT, NO_FILTERS, QUERY_MAX, STATUS_FILTERS, STATUS_IDS, ballsText, canSeeDraws, checkDate, checkFilters, dayOf, detailRows, endText, filterRounds, historyChoice, historyRound, historyRow, matchesRound } from '../historyRules.js';
import { createStore } from '../store.js';

const BACKEND = new URL('../../../physicalbackend/src/', import.meta.url);
const { actionsFor } = await import(new URL('domain/permissions.ts', BACKEND).href);
const { ROUND_STATES: BACKEND_STATES } = await import(new URL('domain/roundStateMachine.ts', BACKEND).href);
const { LIST_LIMIT_DEFAULT, LIST_LIMIT_MAX } = await import(new URL('db/roundRepository.ts', BACKEND).href);

const ZONE = 'Africa/Addis_Ababa'; // UTC+3
const R = (o = {}) => ({
  id: 'r_7', roundNumber: 7, state: 'cancelled', drawMode: 'manual-server', priceSantim: 1000, winnersBp: 8500, operatorBp: 1500, playerLimit: 100,
  orderCommitment: null, createdAt: '2026-11-20T08:00:00.000Z', createdBy: 'u1', startedAt: null, endedAt: '2026-11-20T09:30:00.000Z',
  cancelReason: 'power cut', ...o,
});
const F = (o = {}) => ({ ...NO_FILTERS, ...o });
const state = (info, status = 'signed_in') => {
  const s = createStore();
  s.set({ sessionStatus: status, sessionInfo: info });
  return s.get();
};
const info = (role, actions = [...actionsFor(role)]) => ({ userId: 'u1', isMainAdmin: role === 'main_admin', role, actions, pinSet: true });

describe('who', () => {
  test('an operator and the main admin see the history and the drawn balls, as permissions.ts gives them', () => {
    for (const role of ['operator', 'main_admin']) {
      assert.equal(historyChoice(state(info(role))), 'view', role);
      assert.equal(canSeeDraws(state(info(role))), true, role);
    }
  });

  test('without dashboard.view: nothing; without draw.history.view: no drawn balls; not signed in: nothing', () => {
    const op = [...actionsFor('operator')];
    assert.equal(historyChoice(state(info('operator', op.filter((a) => a !== 'dashboard.view')))), 'none');
    assert.equal(canSeeDraws(state(info('operator', op.filter((a) => a !== 'draw.history.view')))), false);
    assert.equal(historyChoice(state(info('operator', op.filter((a) => a !== 'draw.history.view')))), 'view');
    for (const st of ['signed_out', 'signing_in', 'checking']) {
      assert.equal(historyChoice(state(info('operator'), st)), 'none', st);
      assert.equal(canSeeDraws(state(info('operator'), st)), false, st);
    }
    assert.equal(historyChoice(state(null)), 'none');
    assert.equal(canSeeDraws(state(null)), false);
  });
});

describe('what is kept', () => {
  test('the limit is the owner decision (50), the backend default and within its maximum', () => {
    assert.equal(HISTORY_LIMIT, 50);
    assert.equal(HISTORY_LIMIT, LIST_LIMIT_DEFAULT);
    assert.equal(HISTORY_LIMIT <= LIST_LIMIT_MAX, true);
  });

  test('historyRound keeps the shown fields and drops the version and anything else', () => {
    const kept = historyRound({ ...R(), version: 9, ballOrder: [1, 2], orderSalt: 'secret' });
    assert.deepEqual(kept, R());
    assert.equal('version' in kept, false);
    assert.equal(JSON.stringify(kept).includes('secret'), false);
  });

  test('the status filters: all, then every backend state with its label', () => {
    assert.deepEqual(STATUS_IDS, ['all', 'selling', 'drawing', 'paused', 'win_pending', 'won', 'settled', 'cancelled']); // W1e: win_pending
    assert.deepEqual(STATUS_IDS.slice(1), [...BACKEND_STATES], 'the backend states, in its order');
    assert.deepEqual(STATUS_FILTERS.map((f) => f.label), ['All statuses', 'Selling cartelas', 'Drawing', 'Paused', 'Possible BINGO: waiting for the main admin', 'Won', 'Settled', 'Cancelled']);
  });
});

describe('the date check', () => {
  test('empty, or a real calendar date', () => {
    assert.equal(checkDate(''), '');
    assert.equal(checkDate('   '), '');
    assert.equal(checkDate('2026-11-20'), '2026-11-20');
    assert.equal(checkDate(' 2026-11-20 '), '2026-11-20');
    assert.equal(checkDate('2024-02-29'), '2024-02-29');
    for (const bad of ['2026-02-29', '2026-13-01', '2026-11-31', '2026-00-10', '2026-11-00', '20-11-2026', '2026/11/20', '2026-1-2', 'today', '2026-11-20T00:00']) assert.equal(checkDate(bad), null, bad);
    assert.equal(checkDate(undefined), null);
    assert.equal(checkDate(20261120), null);
  });

  test('checkFilters: each problem, in order; the search trimmed; an unknown status is all', () => {
    assert.deepEqual(checkFilters(F({ from: 'x' })), { ok: false, problem: FILTER_PROBLEM.from });
    assert.deepEqual(checkFilters(F({ from: 'x', to: 'y' })), { ok: false, problem: FILTER_PROBLEM.from });
    assert.deepEqual(checkFilters(F({ to: '2026-02-30' })), { ok: false, problem: FILTER_PROBLEM.to });
    assert.deepEqual(checkFilters(F({ from: '2026-11-21', to: '2026-11-20' })), { ok: false, problem: FILTER_PROBLEM.order });
    assert.deepEqual(checkFilters(F({ from: '2026-11-20', to: '2026-11-20' })), { ok: true, filters: F({ from: '2026-11-20', to: '2026-11-20' }) });
    assert.deepEqual(checkFilters(F({ query: 'x'.repeat(QUERY_MAX + 1) })), { ok: false, problem: FILTER_PROBLEM.query });
    assert.deepEqual(checkFilters(F({ query: `  ${'x'.repeat(QUERY_MAX)}  ` })), { ok: true, filters: F({ query: 'x'.repeat(QUERY_MAX) }) });
    assert.deepEqual(checkFilters(F({ status: 'deleted' })), { ok: true, filters: F() });
    assert.deepEqual(checkFilters(F({ status: 'won' })), { ok: true, filters: F({ status: 'won' }) });
  });
});

describe('the filters', () => {
  const LIST = [
    R({ id: 'r_12', roundNumber: 12, state: 'selling', createdAt: '2026-11-21T20:59:00.000Z', endedAt: null, cancelReason: null }), // 23:59 on the 21st there
    R({ id: 'r_11', roundNumber: 11, state: 'cancelled', createdAt: '2026-11-21T21:00:00.000Z' }), // 00:00 on the 22nd there
    R({ id: 'r_2', roundNumber: 2, state: 'cancelled', createdAt: '2026-11-20T08:00:00.000Z' }),
    R({ id: 'abc-XYZ-1', roundNumber: 1, state: 'won', createdAt: '2026-11-19T08:00:00.000Z', endedAt: null, cancelReason: null }),
  ];
  const ids = (f, zone = ZONE) => filterRounds(LIST, f, zone).map((r) => r.id);

  test('no filter: every round, in the order loaded', () => {
    assert.deepEqual(ids(F()), ['r_12', 'r_11', 'r_2', 'abc-XYZ-1']);
  });

  test('status: only that state', () => {
    assert.deepEqual(ids(F({ status: 'cancelled' })), ['r_11', 'r_2']);
    assert.deepEqual(ids(F({ status: 'won' })), ['abc-XYZ-1']);
    assert.deepEqual(ids(F({ status: 'paused' })), []);
  });

  test('the dates: the creation day in the venue time zone, both ends included', () => {
    assert.equal(dayOf('2026-11-21T21:00:00.000Z', ZONE), '2026-11-22');
    assert.equal(dayOf('2026-11-21T21:00:00.000Z', undefined), '2026-11-21', 'UTC without a time zone');
    assert.equal(dayOf('not a time', ZONE), null);
    assert.deepEqual(ids(F({ from: '2026-11-22' })), ['r_11']);
    assert.deepEqual(ids(F({ to: '2026-11-21' })), ['r_12', 'r_2', 'abc-XYZ-1']);
    assert.deepEqual(ids(F({ from: '2026-11-20', to: '2026-11-21' })), ['r_12', 'r_2']);
    assert.deepEqual(ids(F({ from: '2026-11-20', to: '2026-11-20' })), ['r_2']);
    assert.deepEqual(ids(F({ from: '2026-11-22' }), null), [], 'in UTC (no time zone) both late rounds are on the 21st');
    assert.equal(matchesRound(R({ createdAt: 'garbage' }), F({ from: '2000-01-01' }), ZONE), false, 'an unreadable time matches no date');
    assert.equal(matchesRound(R({ createdAt: 'garbage' }), F(), ZONE), true, 'and every round without a date filter');
  });

  test('the search: a round number exactly (a # allowed), else part of the id, any case', () => {
    assert.deepEqual(ids(F({ query: '2' })), ['r_2'], 'number 2, not 12');
    assert.deepEqual(ids(F({ query: '#12' })), ['r_12']);
    assert.deepEqual(ids(F({ query: '012' })), ['r_12']);
    assert.deepEqual(ids(F({ query: '99' })), []);
    assert.deepEqual(ids(F({ query: 'r_1' })), ['r_12', 'r_11']);
    assert.deepEqual(ids(F({ query: 'xyz' })), ['abc-XYZ-1']);
    assert.deepEqual(ids(F({ query: 'ABC-xyz' })), ['abc-XYZ-1']);
    assert.deepEqual(ids(F({ query: '#' })), []);
  });

  test('all filters together', () => {
    assert.deepEqual(ids(F({ status: 'cancelled', from: '2026-11-20', query: 'r_' })), ['r_11', 'r_2']);
    assert.deepEqual(ids(F({ status: 'cancelled', from: '2026-11-21', query: '2' })), []);
  });
});

describe('the texts', () => {
  test('a row: number, status, created when and by whom ("You" for this account), how it ended', () => {
    assert.deepEqual(historyRow(R(), 'u1', ZONE), { id: 'r_7', title: 'Round 7', state: 'cancelled', stateText: 'Cancelled', createdText: 'Created 20 Nov 2026, 11:00 by You', created: ['Created 20 Nov 2026, 11:00 by ', 'You'], endText: 'Cancelled 20 Nov 2026, 12:30' });
    assert.equal(historyRow(R(), 'u_admin', ZONE).createdText, 'Created 20 Nov 2026, 11:00 by u1');
    assert.equal(historyRow(R(), null, ZONE).createdText, 'Created 20 Nov 2026, 11:00 by u1');
    assert.equal(historyRow(R(), 'u1', undefined).createdText, 'Created 20 Nov 2026, 11:00 by You');
    assert.equal(historyRow(R({ createdAt: 'x' }), 'u1', ZONE).createdText, 'Created — by You');
    assert.equal(historyRow(R({ state: 'weird' }), 'u1', ZONE).stateText, 'Unknown state');
  });

  test('how it ended', () => {
    assert.equal(endText(R(), ZONE), 'Cancelled 20 Nov 2026, 12:30');
    assert.equal(endText(R({ endedAt: null }), ZONE), 'Cancelled');
    assert.equal(endText(R({ state: 'settled', cancelReason: null }), ZONE), 'Ended 20 Nov 2026, 12:30');
    assert.equal(endText(R({ state: 'drawing', endedAt: null, startedAt: '2026-11-20T08:10:00.000Z' }), ZONE), 'Started 20 Nov 2026, 11:10, not ended');
    assert.equal(endText(R({ state: 'selling', endedAt: null }), ZONE), 'Not started');
  });

  test('the details: every shown field, labelled; the cancel reason only when there is one; never the version', () => {
    const rows = detailRows(R({ startedAt: '2026-11-20T08:10:00.000Z' }), 'u1', ZONE);
    assert.deepEqual(rows.map((r) => [r.label, r.text]), [
      ['Round number', '7'], ['Round id', 'r_7'], ['Status', 'Cancelled'], ['Draw mode', 'Manual (server draws)'],
      ['Created', '20 Nov 2026, 11:00'], ['Created by', 'You'], ['Started', '20 Nov 2026, 11:10'], ['Cancelled', '20 Nov 2026, 12:30'],
      ['Ticket price', '10.00 ETB'], ['Winners share', '85%'], ['Operator share', '15%'], ['Player limit', '100'],
      ['Order commitment', 'Not published: the round was not started with a server drawn order'], ['Cancel reason', 'power cut'],
    ]);
    assert.equal(new Set(rows.map((r) => r.role)).size, rows.length, 'one role each');
    const won = detailRows(R({ state: 'won', endedAt: null, cancelReason: null, orderCommitment: 'a'.repeat(64), winnersBp: 8750, operatorBp: 1250 }), 'u2', ZONE);
    assert.deepEqual(won.map((r) => r.label).slice(-6), ['Ended', 'Ticket price', 'Winners share', 'Operator share', 'Player limit', 'Order commitment']);
    assert.deepEqual(won.filter((r) => ['Ended', 'Created by', 'Started', 'Order commitment', 'Winners share', 'Operator share'].includes(r.label)).map((r) => r.text), ['u1', 'Not started', 'Not ended', '87.5%', '12.5%', 'a'.repeat(64)]);
    assert.equal(JSON.stringify(detailRows({ ...R(), version: 4 }, 'u1', ZONE)).includes('"4"'), false);
  });

  test('the drawn balls with their letters, in the order given', () => {
    assert.equal(ballsText([7, 18, 75, 31, 46]), 'B-7, I-18, O-75, N-31, G-46');
    assert.equal(ballsText([]), '');
  });
});

describe('P5-J: every ended round is in the history, whatever its draw mode', () => {
  test('ended rounds of every draw mode pass the default filters and their own status filter', () => {
    const list = [];
    for (const drawMode of ['manual-keyed', 'manual-server', 'auto']) {
      for (const st of ['cancelled', 'won', 'settled']) list.push(R({ id: `r_${drawMode}_${st}`, state: st, drawMode }));
    }
    assert.deepEqual(filterRounds(list, F(), ZONE).map((r) => r.id), list.map((r) => r.id));
    for (const st of ['cancelled', 'won', 'settled']) {
      assert.deepEqual(filterRounds(list, F({ status: st }), ZONE).map((r) => r.drawMode), ['manual-keyed', 'manual-server', 'auto'], st);
    }
  });
});
