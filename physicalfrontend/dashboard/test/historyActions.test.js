// Stage S3e-5: historyActions.js through the real api.js (frozen) and the real store, against a fetch the test answers by hand.
// Refusals are the backend's own (src/http/errors.ts). The exact requests (GET /rounds?limit=50 and GET /rounds/:id/draws, no
// body, never a change); nothing loads by itself; one list load at a time; the version never kept; a failure said and the
// rounds shown before kept; 403 not_operator signs out; nothing is sent again; an answer after a reset, another session, a
// newer details choice or a closed details view is dropped.
import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { createApi } from '../api.js';
import { createStore } from '../store.js';
import { HISTORY_BUSY, HISTORY_DRAWS_BUSY, historyDetailOf, historyStateOf, makeHistoryActions } from '../historyActions.js';

const BACKEND = new URL('../../../physicalbackend/src/', import.meta.url);
const { errorResponse, forbidden } = await import(new URL('http/errors.ts', BACKEND).href);
const { RoundInputError, RoundNotFoundError } = await import(new URL('services/roundService.ts', BACKEND).href);
const { actionsFor } = await import(new URL('domain/permissions.ts', BACKEND).href);

const QUIET_LOG = { error() {} };
const refuse = (e) => errorResponse(e, QUIET_LOG);
const json = (status, body) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
const settle = async (n = 10) => { for (let i = 0; i < n; i += 1) await new Promise((r) => setImmediate(r)); };

const INFO = (role = 'operator', actions = [...actionsFor(role)]) => ({ userId: 'u1', isMainAdmin: role === 'main_admin', role, actions, pinSet: true });
const ROUND = (n, o = {}) => ({
  id: `r_${n}`, roundNumber: n, state: 'cancelled', drawMode: 'manual-server', priceSantim: 1000, winnersBp: 8500, operatorBp: 1500, playerLimit: 100,
  orderCommitment: null, createdAt: '2026-11-20T08:00:00.000Z', createdBy: 'u1', startedAt: null, endedAt: '2026-11-20T09:00:00.000Z', cancelReason: 'power cut', version: 3, ...o,
});
const { version: _v, ...KEPT_3 } = ROUND(3);
const listed = (rounds) => json(200, { rounds });
const drawn = (id, balls) => json(200, { roundId: id, drawCount: balls.length, draws: balls.map((ball, i) => ({ sequence: i + 1, ball, source: 'server', drawnBy: 'u_secret_drawer', drawnAt: '2026-11-20T08:30:00.000Z' })) });

function fakeSession() {
  let epoch = 1;
  let ctrl = new AbortController();
  return {
    snapshot: () => ({ token: 'tok', epoch, signal: ctrl.signal }),
    isCurrent: (e) => e === epoch,
    expired() {},
    end() {
      ctrl.abort();
      ctrl = new AbortController();
      epoch += 1;
    },
  };
}

function setup(o = {}) {
  const pending = [];
  const sent = [];
  const fetchImpl = (url, init) => new Promise((resolve, reject) => {
    const u = new URL(url);
    const call = { method: init.method, path: u.pathname, search: u.search, body: init.body, resolve, reject };
    sent.push(call);
    pending.push(call);
    init.signal.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError')), { once: true });
  });
  const session = fakeSession();
  const api = createApi({ baseUrl: 'http://localhost:4100', session, fetchImpl });
  const store = createStore();
  store.set({ sessionStatus: o.status ?? 'signed_in', sessionInfo: o.info === undefined ? INFO() : o.info });
  let notAllowed = 0;
  const actions = makeHistoryActions({ api, store, notAllowed: () => { notAllowed += 1; } });
  const take = (method, path) => {
    const i = pending.findIndex((p) => p.method === method && p.path === path);
    assert.ok(i >= 0, `a pending ${method} ${path}; pending: ${pending.map((p) => `${p.method} ${p.path}`).join(', ')}`);
    return pending.splice(i, 1)[0];
  };
  const keys = () => sent.map((c) => `${c.method} ${c.path}${c.search}`);
  const h = () => historyStateOf(store.get());
  const d = () => historyDetailOf(store.get());
  return { session, store, actions, sent, pending, take, keys, h, d, notAllowedCount: () => notAllowed };
}
/** Shown, with rounds 3 and 2 loaded. */
async function loaded(o = {}) {
  const t = setup(o);
  const p = t.actions.show();
  t.take('GET', '/rounds').resolve(listed([ROUND(3), ROUND(2, { state: 'settled', cancelReason: null })]));
  assert.equal(await p, 'done');
  t.sent.length = 0;
  return t;
}

describe('the list', () => {
  test('nothing loads by itself: open() before Show sends nothing', async () => {
    const t = setup();
    assert.equal(await t.actions.open(), 'none');
    assert.deepEqual(t.sent, []);
    assert.deepEqual(t.h(), { shown: false, rounds: null, error: null });
  });

  test('Show: one GET /rounds?limit=50, no body; the rounds kept newest first as sent, without the version; loading meanwhile', async () => {
    const t = setup();
    const p = t.actions.show();
    assert.equal(t.h().shown, true);
    assert.equal(t.store.get().busy[HISTORY_BUSY], true);
    const g = t.take('GET', '/rounds');
    assert.equal(g.search, '?limit=50');
    assert.equal(g.body, undefined);
    g.resolve(listed([ROUND(3), ROUND(2)]));
    assert.equal(await p, 'done');
    assert.deepEqual(t.h().rounds?.map((r) => r.id), ['r_3', 'r_2']);
    assert.deepEqual(t.h().rounds?.[0], KEPT_3);
    assert.equal(JSON.stringify(t.store.get().history).includes('version'), false, 'the version is not kept');
    assert.equal(t.h().error, null);
    assert.equal(t.store.get().busy[HISTORY_BUSY], undefined);
    assert.deepEqual(t.keys(), ['GET /rounds?limit=50']);
  });

  test('an empty history', async () => {
    const t = setup();
    const p = t.actions.show();
    t.take('GET', '/rounds').resolve(listed([]));
    assert.equal(await p, 'done');
    assert.deepEqual(t.h().rounds, []);
  });

  test('one load at a time: Reload while loading sends nothing; the Round tab opening again while shown loads once more', async () => {
    const t = setup();
    const p = t.actions.show();
    assert.equal(await t.actions.load(), 'busy');
    assert.equal(await t.actions.open(), 'busy');
    assert.equal(t.sent.length, 1);
    t.take('GET', '/rounds').resolve(listed([ROUND(3)]));
    await p;
    const q = t.actions.open();
    t.take('GET', '/rounds').resolve(listed([ROUND(4), ROUND(3)]));
    assert.equal(await q, 'done');
    assert.deepEqual(t.h().rounds?.map((r) => r.roundNumber), [4, 3]);
    assert.equal(t.sent.length, 2);
  });

  test('a failure is said, the rounds shown before stay, nothing is sent again; the next load clears it', async () => {
    const t = await loaded();
    const p = t.actions.load();
    t.take('GET', '/rounds').resolve(refuse(new RoundInputError('limit', 'out_of_range', 'limit must be between 1 and 200')));
    assert.equal(await p, 'failed');
    assert.match(t.h().error ?? '', /^The round history could not be loaded: /);
    assert.deepEqual(t.h().rounds?.map((r) => r.id), ['r_3', 'r_2']);
    await settle();
    assert.equal(t.sent.length, 1, 'not sent again');
    assert.equal(t.notAllowedCount(), 0);
    const q = t.actions.load();
    t.take('GET', '/rounds').resolve(listed([ROUND(3)]));
    await q;
    assert.equal(t.h().error, null);
  });

  test('a network failure and a server error are said too', async () => {
    for (const fail of [(g) => g.reject(new TypeError('fetch failed')), (g) => g.resolve(json(500, { error: 'boom' }))]) {
      const t = setup();
      const p = t.actions.show();
      fail(t.take('GET', '/rounds'));
      assert.equal(await p, 'failed');
      assert.match(t.h().error ?? '', /could not be loaded/);
      assert.equal(t.h().rounds, null);
      assert.equal(t.store.get().busy[HISTORY_BUSY], undefined);
    }
  });

  test('403 not_operator: this account signs out; nothing is said here', async () => {
    const t = setup();
    const p = t.actions.show();
    t.take('GET', '/rounds').resolve(forbidden('not_operator', 'This account is not a physical bingo operator'));
    assert.equal(await p, 'stale');
    assert.equal(t.notAllowedCount(), 1);
    assert.equal(t.h().error, null);
  });

  test('another 403 (no dashboard.view upstream) is said, without a sign-out', async () => {
    const t = setup();
    const p = t.actions.show();
    t.take('GET', '/rounds').resolve(forbidden('forbidden', 'Not allowed'));
    assert.equal(await p, 'failed');
    assert.equal(t.notAllowedCount(), 0);
    assert.match(t.h().error ?? '', /could not be loaded/);
  });

  test('an account without dashboard.view, or not signed in, sends nothing', async () => {
    const op = [...actionsFor('operator')].filter((a) => a !== 'dashboard.view');
    for (const t of [setup({ info: INFO('operator', op) }), setup({ status: 'signed_out', info: null })]) {
      assert.equal(await t.actions.show(), 'none');
      assert.equal(await t.actions.load(), 'none');
      assert.equal(t.h().shown, false);
      assert.deepEqual(t.sent, []);
    }
  });

  test('Hide: nothing sent, list and details hidden', async () => {
    const t = await loaded();
    const p = t.actions.select('r_3');
    t.take('GET', '/rounds/r_3/draws').resolve(drawn('r_3', [5]));
    await p;
    t.actions.hide();
    assert.equal(t.h().shown, false);
    assert.equal(t.d(), null);
    assert.deepEqual(t.sent.map((c) => c.path), ['/rounds/r_3/draws']);
    assert.equal(await t.actions.open(), 'none');
  });
});

describe('the stale answers', () => {
  test('a reset (sign-out) while loading: the answer is dropped, the lock is not touched', async () => {
    const t = setup();
    const p = t.actions.show();
    const g = t.take('GET', '/rounds');
    t.store.reset();
    g.resolve(listed([ROUND(3)]));
    assert.equal(await p, 'stale');
    assert.equal(t.store.get().history, null);
    assert.equal(t.store.get().busy[HISTORY_BUSY], undefined);
  });

  test('a reset while loading, then the old request fails: nothing said, nothing kept', async () => {
    const t = setup();
    const p = t.actions.show();
    const g = t.take('GET', '/rounds');
    t.store.reset();
    g.resolve(json(500, { error: 'boom' }));
    assert.equal(await p, 'stale');
    assert.equal(t.store.get().history, null, 'no error put into the new state');
  });

  test('a reset while loading and a new load: the old answer, ok or failed, leaves the new load running', async () => {
    for (const answer of [(g) => g.resolve(listed([ROUND(9)])), (g) => g.resolve(json(500, { error: 'boom' }))]) {
      const t = setup();
      const p1 = t.actions.show();
      const g1 = t.take('GET', '/rounds');
      t.store.reset();
      t.store.set({ sessionStatus: 'signed_in', sessionInfo: INFO() });
      const p2 = t.actions.show();
      const g2 = t.take('GET', '/rounds');
      answer(g1);
      assert.equal(await p1, 'stale');
      assert.equal(t.store.get().busy[HISTORY_BUSY], true, 'the new load still holds the lock');
      assert.equal(await t.actions.load(), 'busy', 'and nothing more is sent');
      g2.resolve(listed([ROUND(3)]));
      assert.equal(await p2, 'done');
      assert.deepEqual(t.h().rounds?.map((r) => r.id), ['r_3']);
      assert.equal(t.store.get().busy[HISTORY_BUSY], undefined);
    }
  });

  test('another session (api.js epoch) while loading: dropped, nothing said', async () => {
    const t = setup();
    const p = t.actions.show();
    const g = t.take('GET', '/rounds');
    t.session.end();
    g.resolve(listed([ROUND(3)]));
    assert.equal(await p, 'stale');
    assert.equal(t.h().rounds, null);
    assert.equal(t.h().error, null);
  });
});

describe('the details', () => {
  test('select: the round from the loaded list, its drawn balls read once (no body); only the ball numbers kept', async () => {
    const t = await loaded();
    const p = t.actions.select('r_3');
    assert.deepEqual(t.d(), { round: KEPT_3, balls: null, drawCount: null, error: null });
    assert.equal(t.store.get().busy[HISTORY_DRAWS_BUSY], true);
    const g = t.take('GET', '/rounds/r_3/draws');
    assert.equal(g.body, undefined);
    g.resolve(drawn('r_3', [7, 18, 75]));
    assert.equal(await p, 'done');
    assert.deepEqual(t.d(), { round: KEPT_3, balls: [7, 18, 75], drawCount: 3, error: null });
    assert.equal(JSON.stringify(t.store.get()).includes('u_secret_drawer'), false, 'who drew is not kept');
    assert.equal(t.store.get().busy[HISTORY_DRAWS_BUSY], undefined);
    assert.deepEqual(t.keys(), ['GET /rounds/r_3/draws']);
  });

  test('a round not in the loaded list sends nothing; nor does a second select of the round loading', async () => {
    const t = await loaded();
    assert.equal(await t.actions.select('r_99'), 'none');
    assert.equal(t.d(), null);
    const p = t.actions.select('r_3');
    assert.equal(await t.actions.select('r_3'), 'busy');
    assert.equal(t.sent.length, 1);
    t.take('GET', '/rounds/r_3/draws').resolve(drawn('r_3', []));
    await p;
    assert.deepEqual(t.d()?.balls, []);
  });

  test('without draw.history.view: the details, no request', async () => {
    const t = await loaded({ info: INFO('operator', [...actionsFor('operator')].filter((a) => a !== 'draw.history.view')) });
    assert.equal(await t.actions.select('r_3'), 'done');
    assert.deepEqual(t.d(), { round: KEPT_3, balls: null, drawCount: null, error: null });
    assert.deepEqual(t.sent, []);
  });

  test('another round chosen while the first loads: the first answer is dropped, whichever answers first', async () => {
    const t = await loaded();
    const p1 = t.actions.select('r_3');
    const g1 = t.take('GET', '/rounds/r_3/draws');
    const p2 = t.actions.select('r_2');
    const g2 = t.take('GET', '/rounds/r_2/draws');
    g2.resolve(drawn('r_2', [1, 2]));
    assert.equal(await p2, 'done');
    g1.resolve(drawn('r_3', [9]));
    assert.equal(await p1, 'stale');
    assert.equal(t.d()?.round.id, 'r_2');
    assert.deepEqual(t.d()?.balls, [1, 2]);
    assert.equal(t.store.get().busy[HISTORY_DRAWS_BUSY], undefined);
  });

  test('another round chosen while the first loads, the first answering first: still loading until the newer answer', async () => {
    const t = await loaded();
    const p1 = t.actions.select('r_3');
    const g1 = t.take('GET', '/rounds/r_3/draws');
    const p2 = t.actions.select('r_2');
    const g2 = t.take('GET', '/rounds/r_2/draws');
    g1.resolve(drawn('r_3', [9]));
    assert.equal(await p1, 'stale');
    assert.equal(t.store.get().busy[HISTORY_DRAWS_BUSY], true, 'the newer load still holds the lock');
    assert.equal(t.d()?.balls, null);
    g2.resolve(drawn('r_2', [1, 2]));
    assert.equal(await p2, 'done');
    assert.deepEqual(t.d()?.balls, [1, 2]);
    assert.equal(t.store.get().busy[HISTORY_DRAWS_BUSY], undefined);
  });

  test('closed while loading: the answer is dropped and nothing reopens', async () => {
    const t = await loaded();
    const p = t.actions.select('r_3');
    const g = t.take('GET', '/rounds/r_3/draws');
    t.actions.closeDetail();
    g.resolve(drawn('r_3', [9]));
    assert.equal(await p, 'stale');
    assert.equal(t.d(), null);
    assert.equal(t.store.get().busy[HISTORY_DRAWS_BUSY], undefined);
  });

  test('a failure is said on the details; not sent again; 404 too; 403 not_operator signs out', async () => {
    const t = await loaded();
    const p = t.actions.select('r_3');
    t.take('GET', '/rounds/r_3/draws').resolve(refuse(new RoundNotFoundError('r_3')));
    assert.equal(await p, 'failed');
    assert.match(t.d()?.error ?? '', /^The drawn balls could not be loaded: /);
    assert.equal(t.d()?.balls, null);
    await settle();
    assert.equal(t.sent.length, 1);
    const q = t.actions.select('r_2');
    t.take('GET', '/rounds/r_2/draws').resolve(forbidden('not_operator', 'This account is not a physical bingo operator'));
    assert.equal(await q, 'stale');
    assert.equal(t.notAllowedCount(), 1);
    assert.equal(t.d()?.error, null);
  });

  test('a reload of the list shows the open round as now loaded, and keeps its balls', async () => {
    const t = await loaded();
    const p = t.actions.select('r_3');
    t.take('GET', '/rounds/r_3/draws').resolve(drawn('r_3', [4]));
    await p;
    const q = t.actions.load();
    t.take('GET', '/rounds').resolve(listed([ROUND(3, { cancelReason: 'changed later' })]));
    await q;
    assert.equal(t.d()?.round.cancelReason, 'changed later');
    assert.deepEqual(t.d()?.balls, [4]);
  });

  test('no request is ever a change: every request of this module is a GET', async () => {
    const t = await loaded();
    const p = t.actions.select('r_3');
    t.take('GET', '/rounds/r_3/draws').resolve(drawn('r_3', [4]));
    await p;
    const q = t.actions.load();
    t.take('GET', '/rounds').resolve(listed([]));
    await q;
    t.actions.hide();
    assert.deepEqual([...new Set(t.sent.map((c) => c.method))], ['GET']);
  });
});
