// Stage S3e-5: historyView.js on the fake DOM. Only for an account with dashboard.view; nothing shown before Show round history;
// loading, empty, not loaded and failure said; the 50-round limit said; rows with number, status (data-state), created when
// and by whom, how it ended and the id; the status, date and search filters over the loaded rounds, their problems, no match
// and Clear filters; the details and the drawn balls (and an account without draw.history.view); no control that changes a
// round, no PIN or password field, no version; built once, rows rebuilt only when they change; filters forgotten for another
// session.
import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { buildHistorySection } from '../historyView.js';
import { HISTORY_BUSY, HISTORY_DRAWS_BUSY } from '../historyActions.js';
import { FILTER_PROBLEM } from '../historyRules.js';
import { createStore, withBusy } from '../store.js';
import { all, byRole, fakeDocument, texts } from './fakeDom.js';

const BACKEND = new URL('../../../physicalbackend/src/', import.meta.url);
const { actionsFor } = await import(new URL('domain/permissions.ts', BACKEND).href);

const INFO = (o = {}) => ({ userId: 'u1', isMainAdmin: false, role: 'operator', actions: [...actionsFor('operator')], pinSet: true, ...o });
const ROUND = (n, o = {}) => ({
  id: `r_${n}`, roundNumber: n, state: 'cancelled', drawMode: 'manual-server', priceSantim: 1000, winnersBp: 8500, operatorBp: 1500, playerLimit: 100,
  orderCommitment: null, createdAt: '2026-11-20T08:00:00.000Z', createdBy: 'u1', startedAt: null, endedAt: '2026-11-20T09:00:00.000Z', cancelReason: 'power cut', ...o,
});
const LIST = [
  ROUND(3, { state: 'selling', createdAt: '2026-11-21T08:00:00.000Z', endedAt: null, cancelReason: null, createdBy: 'u_admin' }),
  ROUND(2, { state: 'settled', cancelReason: null, startedAt: '2026-11-20T08:05:00.000Z' }),
  ROUND(1),
];
const overview = { overview: { day: { timeZone: 'Africa/Addis_Ababa' } } };

function setup(o = {}) {
  const { doc } = fakeDocument();
  const made = [];
  const create = doc.createElement.bind(doc);
  doc.createElement = (tag) => { const e = create(tag); made.push(e); return e; };
  const store = createStore();
  store.set({ sessionStatus: 'signed_in', sessionInfo: o.info ?? INFO(), overview, ...(o.rounds === undefined ? {} : { history: { shown: true, rounds: o.rounds, error: null } }) });
  const calls = [];
  const sec = buildHistorySection(doc, {
    onShow: () => calls.push(['show']),
    onHide: () => calls.push(['hide']),
    onReload: () => calls.push(['reload']),
    onSelect: (id) => calls.push(['select', id]),
    onCloseDetail: () => calls.push(['close']),
  });
  store.subscribe(sec.update);
  sec.update(store.get());
  const role = (r) => byRole(sec.element, r);
  const text = (r) => role(r)?.textContent ?? null;
  const rows = () => all(sec.element).filter((e) => e.getAttribute('data-role') === 'history-row');
  const titles = () => rows().map((r) => byRole(r, 'history-row-title').textContent);
  const history = (patch) => store.update((s) => ({ ...s, history: { shown: true, rounds: null, error: null, ...(/** @type {object | null} */ (s.history) ?? {}), ...patch } }));
  const type = (r, v) => {
    role(r).value = v;
    role(r).dispatch('input');
  };
  return { doc, made, store, sec, calls, role, text, rows, titles, history, type };
}

describe('who and when', () => {
  test('an account without dashboard.view, or signed out: nothing', () => {
    const t = setup({ info: INFO({ actions: [...actionsFor('operator')].filter((a) => a !== 'dashboard.view') }) });
    assert.equal(t.sec.element.childNodes.length, 0);
    t.store.set({ sessionInfo: INFO(), sessionStatus: 'signed_out' });
    assert.equal(t.sec.element.childNodes.length, 0);
  });

  test('the main admin and an operator: the section, with only Show round history until it is asked for', () => {
    for (const info of [INFO(), INFO({ userId: 'u_admin', role: 'main_admin', isMainAdmin: true, actions: [...actionsFor('main_admin')] })]) {
      const t = setup({ info });
      assert.equal(t.role('history-section') !== null, true);
      assert.equal(t.role('history-show') !== null, true);
      assert.equal(t.role('history-reload') === null, true, 'no Reload before Show');
      assert.equal(t.role('history-list') === null, true);
      assert.match(t.text('history-intro') ?? '', /at most the newest 50\. Read only/);
      t.role('history-show').dispatch('click');
      assert.deepEqual(t.calls, [['show']]);
    }
  });

  test('hidden again with rounds still in the store: no list, no filters, no details, nothing said', () => {
    const t = setup({ rounds: LIST });
    t.store.update((s) => ({ ...s, history: { shown: false, rounds: LIST, error: null }, historyDetail: { round: LIST[0], balls: [1], drawCount: 1, error: null } }));
    assert.equal(t.role('history-show') !== null, true);
    assert.equal(t.role('history-body').childNodes.length, 0);
    assert.equal(t.role('history-list') === null, true);
    assert.equal(t.role('history-filters') === null, true);
    assert.equal(t.role('history-detail') === null, true);
    assert.equal(t.text('history-load'), '');
  });

  test('shown: Hide and Reload; Show gone; the handlers called once each', () => {
    const t = setup({ rounds: LIST });
    assert.equal(t.role('history-show') === null, true);
    t.role('history-reload').dispatch('click');
    t.role('history-hide').dispatch('click');
    assert.deepEqual(t.calls, [['reload'], ['hide']]);
  });
});

describe('the states', () => {
  test('loading: said, Reload disabled and saying so, aria-busy; a click sends nothing', () => {
    const t = setup();
    t.history({});
    t.store.update((s) => withBusy(s, HISTORY_BUSY, true));
    assert.equal(t.text('history-load'), 'Loading the round history…');
    assert.equal(t.role('history-reload').disabled, true);
    assert.equal(t.text('history-reload'), 'Loading…');
    assert.equal(t.role('history-section').getAttribute('aria-busy'), 'true');
    t.role('history-reload').dispatch('click');
    assert.deepEqual(t.calls, []);
    t.store.update((s) => withBusy(s, HISTORY_BUSY, false));
    assert.equal(t.role('history-section').getAttribute('aria-busy'), 'false');
    assert.equal(t.text('history-load'), 'The round history is not loaded. Use Reload history.');
  });

  test('empty: "No rounds yet." as an empty state (redesign UI-3), no filters, no list', () => {
    const t = setup({ rounds: [] });
    assert.equal(t.text('history-load'), '');
    assert.match(t.text('history-empty') ?? '', /^No rounds yet\./);
    assert.equal(t.role('history-filters') === null, true);
    assert.equal(t.role('history-list') === null, true);
  });

  test('a failure: said in the section, with Retry (redesign UI-3); the rounds shown before stay', () => {
    const t = setup({ rounds: LIST });
    t.history({ error: 'The round history could not be loaded: Server error.' });
    assert.equal(t.text('history-load'), '');
    assert.equal(t.text('history-error-text'), 'The round history could not be loaded: Server error.');
    assert.equal(t.role('history-error').hidden, false);
    assert.equal(t.role('history-error').getAttribute('role'), 'alert');
    assert.match(t.text('history-error') ?? '', /^Round history/, 'the section is named');
    const before = t.calls.length;
    t.role('history-error-retry').dispatch('click');
    assert.deepEqual(t.calls.slice(before), [['reload']], 'Retry: the same reload, once');
    assert.equal(t.rows().length, 3);
  });

  test('fewer than 50: all of them; 50: the older rounds are not shown, said', () => {
    const t = setup({ rounds: LIST });
    assert.equal(t.text('history-load'), 'All 3 rounds.');
    t.history({ rounds: [ROUND(1)] });
    assert.equal(t.text('history-load'), 'All 1 round.');
    t.history({ rounds: Array.from({ length: 50 }, (_, i) => ROUND(60 - i)) });
    assert.equal(t.text('history-load'), 'The newest 50 rounds. Older rounds are not shown: the server sends at most 50 here.');
    assert.equal(t.rows().length, 50);
  });
});

describe('the list', () => {
  test('each row: number and status, created when and by whom, how it ended, the id, a Details button; data-state the status', () => {
    const t = setup({ rounds: LIST });
    assert.deepEqual(t.titles(), ['Round 3: Selling cartelas', 'Round 2: Settled', 'Round 1: Cancelled']);
    assert.deepEqual(t.rows().map((r) => r.getAttribute('data-state')), ['selling', 'settled', 'cancelled']);
    const [r3, r2, r1] = t.rows();
    assert.equal(byRole(r3, 'history-row-created').textContent, 'Created 21 Nov 2026, 11:00 by u_admin.');
    assert.equal(byRole(r1, 'history-row-created').textContent, 'Created 20 Nov 2026, 11:00 by You.');
    assert.deepEqual([r3, r2, r1].map((r) => byRole(r, 'history-row-end').textContent), ['Not started.', 'Ended 20 Nov 2026, 12:00.', 'Cancelled 20 Nov 2026, 12:00.']);
    assert.equal(byRole(r2, 'history-row-id').textContent, 'Round id r_2');
    assert.equal(byRole(r2, 'history-details').getAttribute('aria-label'), 'Details of Round 2');
    byRole(r2, 'history-details').dispatch('click');
    assert.deepEqual(t.calls, [['select', 'r_2']]);
    assert.equal(t.text('history-result'), '3 of 3 rounds shown.');
  });

  test('rows are built again only when what they show changes', () => {
    const t = setup({ rounds: LIST });
    const before = t.rows()[0];
    t.store.update((s) => withBusy(s, HISTORY_BUSY, true));
    t.store.update((s) => withBusy(s, HISTORY_BUSY, false));
    assert.equal(t.rows()[0] === before, true, 'an unchanged update keeps the same row element');
    t.history({ rounds: [ROUND(4), ...LIST] });
    assert.equal(t.rows()[0] === before, false);
    assert.equal(t.rows().length, 4);
  });
});

describe('the filters', () => {
  test('status: the chosen one disabled and "(shown)"; only its rounds', () => {
    const t = setup({ rounds: LIST });
    assert.equal(t.role('history-status-all').disabled, true);
    assert.equal(t.text('history-status-all'), 'All statuses (shown)');
    t.role('history-status-cancelled').dispatch('click');
    assert.deepEqual(t.titles(), ['Round 1: Cancelled']);
    assert.equal(t.role('history-status-cancelled').disabled, true);
    assert.equal(t.text('history-status-cancelled'), 'Cancelled (shown)');
    assert.equal(t.role('history-status-all').disabled, false);
    assert.equal(t.text('history-result'), '1 of 3 rounds shown.');
    t.role('history-status-won').dispatch('click');
    assert.equal(t.text('history-result'), 'No round matches these filters.');
    assert.equal(t.role('history-list') === null, true);
    assert.deepEqual(t.calls, [], 'a filter sends nothing');
  });

  test('the dates: labelled date fields; the venue day; a bad date or From after To said, nothing filtered by it', () => {
    const t = setup({ rounds: LIST });
    assert.equal(t.role('history-from').getAttribute('type'), 'date');
    assert.equal(t.role('history-to').getAttribute('type'), 'date');
    assert.equal(texts(t.role('history-filters')).includes('Created from (date)'), true);
    t.type('history-from', '2026-11-21');
    assert.deepEqual(t.titles(), ['Round 3: Selling cartelas']);
    t.type('history-to', '2026-11-20');
    assert.equal(t.text('history-filter-problem'), FILTER_PROBLEM.order);
    assert.equal(t.rows().length, 3);
    assert.equal(t.text('history-result'), '3 rounds shown: the filters above are not applied.');
    t.type('history-from', '2026-02-30');
    assert.equal(t.text('history-filter-problem'), FILTER_PROBLEM.from);
    t.type('history-from', '2026-11-20');
    assert.equal(t.text('history-filter-problem'), '');
    assert.deepEqual(t.titles(), ['Round 2: Settled', 'Round 1: Cancelled']);
    t.role('history-to').value = '';
    t.role('history-to').dispatch('change');
    assert.equal(t.rows().length, 3);
  });

  test('the dates are the venue day: a round created at 00:30 there is on that day, not the UTC day before', () => {
    const late = ROUND(4, { createdAt: '2026-11-21T21:30:00.000Z' }); // 00:30 on the 22nd in Addis Ababa
    const t = setup({ rounds: [late, ...LIST] });
    t.type('history-from', '2026-11-22');
    assert.deepEqual(t.titles(), ['Round 4: Cancelled']);
    t.type('history-from', '');
    t.type('history-to', '2026-11-21');
    assert.deepEqual(t.titles(), ['Round 3: Selling cartelas', 'Round 2: Settled', 'Round 1: Cancelled']);
  });

  test('the search: a round number, or part of an id; Clear filters empties everything', () => {
    const t = setup({ rounds: LIST });
    t.type('history-search', ' 2 ');
    assert.deepEqual(t.titles(), ['Round 2: Settled']);
    t.type('history-search', '#3');
    assert.deepEqual(t.titles(), ['Round 3: Selling cartelas']);
    t.type('history-search', 'r_');
    assert.equal(t.rows().length, 3);
    t.role('history-status-settled').dispatch('click');
    t.type('history-from', '2026-11-20');
    t.role('history-clear').dispatch('click');
    assert.deepEqual([t.role('history-search').value, t.role('history-from').value, t.role('history-to').value], ['', '', '']);
    assert.equal(t.role('history-status-all').disabled, true);
    assert.equal(t.rows().length, 3);
    assert.equal(t.text('history-filter-scope'), 'Filters apply to the rounds loaded here, not to older ones.');
  });

  test('another session: the filters are forgotten', () => {
    const t = setup({ rounds: LIST });
    t.type('history-search', '2');
    t.role('history-status-settled').dispatch('click');
    t.store.set({ sessionInfo: INFO({ userId: 'u2' }) });
    assert.equal(t.role('history-search').value, '');
    assert.equal(t.role('history-status-all').disabled, true);
    assert.equal(t.rows().length, 3);
  });
});

describe('the details', () => {
  const open = (t, d) => t.store.update((s) => ({ ...s, historyDetail: { round: LIST[2], balls: null, drawCount: null, error: null, ...d } }));

  test('the round, labelled; the drawn balls in order; Close details', () => {
    const t = setup({ rounds: LIST });
    open(t, { balls: [7, 18, 75], drawCount: 3 });
    assert.equal(t.text('history-detail-title'), 'Round 1: details');
    assert.equal(t.role('history-detail').getAttribute('data-state'), 'cancelled');
    assert.equal(t.text('history-detail-reason'), 'power cut');
    assert.equal(t.text('history-detail-by'), 'You');
    assert.equal(t.text('history-detail-price'), '10.00 ETB');
    assert.equal(t.text('history-balls'), '3 drawn, in order: B-7, I-18, O-75.');
    t.role('history-close').dispatch('click');
    assert.deepEqual(t.calls, [['close']]);
    t.store.update((s) => ({ ...s, historyDetail: null }));
    assert.equal(t.role('history-detail') === null, true);
  });

  test('loading, none drawn, a failure, and an account without draw.history.view', () => {
    const t = setup({ rounds: LIST });
    open(t, {});
    t.store.update((s) => withBusy(s, HISTORY_DRAWS_BUSY, true));
    assert.equal(t.text('history-balls'), 'Loading the drawn balls…');
    t.store.update((s) => withBusy(s, HISTORY_DRAWS_BUSY, false));
    assert.equal(t.text('history-balls'), 'The drawn balls are not loaded. Use Details to try again.');
    open(t, { balls: [] });
    assert.equal(t.text('history-balls'), 'No ball was drawn in this round.');
    open(t, { error: 'The drawn balls could not be loaded: Round not found.' });
    assert.equal(t.text('history-balls'), 'The drawn balls could not be loaded: Round not found. Use Details to try again.');
    const n = setup({ rounds: LIST, info: INFO({ actions: [...actionsFor('operator')].filter((a) => a !== 'draw.history.view') }) });
    open(n, {});
    assert.equal(n.text('history-balls'), 'This account may not see the drawn balls.');
  });
});

describe('read only, nothing sensitive', () => {
  test('no control changes a round; no password or PIN field; no version shown; only the five handlers', () => {
    const t = setup({ rounds: LIST.map((r) => ({ ...r, version: 987654 })) });
    t.store.update((s) => ({ ...s, historyDetail: { round: { ...LIST[0], version: 987654 }, balls: [1], drawCount: 1, error: null } }));
    const words = texts(t.sec.element).join(' ');
    assert.doesNotMatch(words, /987654/);
    assert.doesNotMatch(words, /\b(Cancel round|Start|Pause|Resume|Draw next|Sell|Delete|Void|Settle|Declare|Pay)\b/);
    assert.deepEqual(t.made.filter((e) => e.tagName === 'INPUT').map((e) => e.getAttribute('type')).sort(), ['date', 'date', 'text']);
    assert.equal(t.made.some((e) => e.tagName === 'FORM'), false, 'no form to submit');
    const buttons = t.made.filter((e) => e.tagName === 'BUTTON').map((e) => e.textContent);
    for (const b of buttons) assert.match(b, /^(|Retry|Show round history|Hide round history|Reload history|Loading…|Clear filters|Close details|Details|All statuses|Selling cartelas|Drawing|Paused|Possible BINGO: waiting for the main admin|Won|Settled|Cancelled)( \(shown\))?$/, b); // W1e: win_pending
  });
});
