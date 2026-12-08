// Stage S3d-1: round control (roundActions.js) against a controllable fake api and the real store. The ball letters and the keyed
// number check against the backend's own draw rules; the one shared lock; the store ticket that keeps an old request from
// clearing a newer action's lock or showing anything after a reset; the draw count that comes only from a draw list loaded
// after the last draw attempt; no retry, ever. P5-E: an auto round can be created and is never drawn by hand.
import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { createStore } from '../store.js';
import { OFFERED_DRAW_MODES } from '../rules.js';
import { DRAWS_BUSY, DRAW_HINT, ROUND_BUSY, actionMessage, ballLetter, drawState, makeRoundActions, parseKeyedBall } from '../roundActions.js';
import { firstEntry } from '../keyedEntry.js';

const BACKEND = new URL('../../../physicalbackend/src/', import.meta.url);
const { ballColumn, validateKeyedNumber } = await import(new URL('domain/draw.ts', BACKEND).href);

const settle = async (n = 10) => { for (let i = 0; i < n; i += 1) await new Promise((r) => setImmediate(r)); };
const err = (code, message = `server says ${code}`, details = {}) => Object.assign(new Error(message), { code, status: 409, details });

const ROUND = (o = {}) => ({ id: 'r_1', roundNumber: 1, state: 'drawing', drawMode: 'manual-server', priceSantim: 1000, winnersBp: 8000, operatorBp: 1000, playerLimit: 100, orderCommitment: null, createdAt: 'x', createdBy: 'u1', startedAt: null, endedAt: null, cancelReason: null, version: 1, ...o });
const overview = (round, drawCount = 3) => ({
  overview: {
    generatedAt: 'x', day: { date: 'd', timeZone: 'Africa/Addis_Ababa', from: 'a', to: 'b' }, cartelas: { registered: 1, max: 400 },
    liveRound: round === null ? null : { round, drawCount, remaining: 75 - drawCount, lastDraw: null, saleCount: 2, playerCount: 2, poolSantim: 2000 },
    today: { roundsCreated: 1, roundsStarted: 1, roundsCancelled: 0, saleCount: 2, salesSantim: 2000, cancelledSaleCount: 0, cancelledSalesSantim: 0 },
  },
  lastFive: [],
});
const list = (n, roundId = 'r_1', confirmed = true) => ({ roundId, drawCount: n, draws: Array.from({ length: n }, (_, i) => ({ sequence: i + 1, ball: i + 1, source: 'server', drawnBy: 'u1', drawnAt: 'x' })), confirmed });
const drawsAnswer = (n, roundId = 'r_1') => { const l = list(n, roundId); return { roundId: l.roundId, drawCount: l.drawCount, draws: l.draws }; };

/** Every api call stays pending until the test answers it. */
function fakeApi() {
  const pending = [];
  const api = {};
  for (const m of ['draws', 'createRound', 'startRound', 'pauseRound', 'resumeRound', 'drawNext', 'drawKeyed']) {
    api[m] = (...args) => new Promise((resolve, reject) => pending.push({ m, args: args.slice(0, -1), resolve, reject }));
  }
  const take = (m) => {
    const i = pending.findIndex((p) => p.m === m);
    assert.ok(i >= 0, `a pending ${m} call`);
    return pending.splice(i, 1)[0];
  };
  return { api, pending, take, calls: (m) => pending.filter((p) => p.m === m).length };
}

function setup(o = {}) {
  const f = fakeApi();
  const store = createStore();
  store.set({ sessionStatus: 'signed_in', overview: o.overview === undefined ? overview(ROUND()) : o.overview, draws: o.draws === undefined ? list(3) : o.draws });
  const said = [];
  let notAllowed = 0;
  let reloads = 0;
  const actions = makeRoundActions({ api: f.api, store, say: (kind, text) => said.push({ kind, text }), notAllowed: () => { notAllowed += 1; }, reloadOverview: async () => { reloads += 1; } });
  return { ...f, store, actions, said, notAllowedCount: () => notAllowed, reloadCount: () => reloads };
}
const busy = (t) => t.store.get().busy[ROUND_BUSY] === true;

describe('pure helpers', () => {
  test('ballLetter is the backend column rule for every ball; anything else is ?', () => {
    for (let b = 1; b <= 75; b += 1) assert.equal(ballLetter(b), ballColumn(b), `ball ${b}`);
    for (const v of [0, 76, -1, 1.5, '7', null, undefined, NaN]) assert.equal(ballLetter(v), '?');
  });

  test('parseKeyedBall: one or two digits, 1 to 75; it never accepts what the backend refuses', () => {
    for (const [t, ball] of [['1', 1], ['75', 75], ['7', 7], ['07', 7], [' 7 ', 7], ['42', 42]]) assert.deepEqual(parseKeyedBall(t), { ok: true, ball }, t);
    for (const t of ['0', '00', '76', '99', '7.0', '-1', '', '   ', 'b7', '1e1', '007', '+7', '0x1']) assert.equal(parseKeyedBall(t).ok, false, `'${t}'`);
    for (const v of [7, null, undefined, {}]) assert.equal(parseKeyedBall(v).ok, false);
    for (let n = 0; n <= 100; n += 1) {
      const p = parseKeyedBall(String(n));
      if (p.ok) assert.equal(validateKeyedNumber(p.ball, []).ok, true, `${n} accepted here and by the backend`);
      else assert.equal(validateKeyedNumber(n, []).ok, false, `${n} refused here and by the backend`);
    }
  });

  test('actionMessage: the operator words for each backend code; quiet codes say nothing', () => {
    assert.match(actionMessage(err('stale'), 'draw'), /^Another draw was recorded first, so nothing was drawn\. The board is reloading/);
    for (const code of ['timeout', 'network', 'bad_response', 'server_error']) assert.match(actionMessage(err(code, 'No answer.'), 'draw'), /^The draw may or may not have been recorded: No answer\. The board is reloading: check the last ball/, code);
    assert.equal(actionMessage(err('transition_refused', 'x', { reason: 'no_sales' }), 'start'), 'Sell at least one cartela before starting the round.');
    assert.equal(actionMessage(err('transition_refused', 'cannot pause a round that is selling', { reason: 'invalid_transition' }), 'pause'), 'Pause: cannot pause a round that is selling');
    assert.match(actionMessage(err('commission_not_approved'), 'create'), /main admin must approve the operator commission/);
    assert.match(actionMessage(err('all_balls_drawn'), 'draw'), /All 75 balls have been drawn\. In this version a round ends only by cancelling it\. Once drawing has started, only a main admin may cancel\./);
    assert.match(actionMessage(err('commitment_mismatch'), 'draw'), /^Drawing is stopped/);
    assert.match(actionMessage(err('writes_stopped'), 'create'), /^Create round: the server is not accepting changes/);
    assert.equal(actionMessage(err('already_drawn', 'ball 7 has already been drawn in this round'), 'draw'), 'Draw: ball 7 has already been drawn in this round');
    assert.equal(actionMessage(err('stale', 'x'), 'start'), 'Start: x', 'stale wording is for draws only');
    assert.equal(actionMessage(err('timeout', 'No answer.'), 'pause'), 'Pause: No answer.');
    for (const code of ['stale_session', 'cancelled', 'session_ended', 'no_session']) assert.equal(actionMessage(err(code), 'draw'), null, code);
  });

  test('drawState: only from a confirmed draw list of the live round while it is drawing', () => {
    const at = (o, d) => { const s = createStore(); s.set({ overview: o, draws: d }); return drawState(s.get()); };
    assert.deepEqual(at(overview(null), null), { ok: false, why: 'no_round' });
    assert.deepEqual(at(null, null), { ok: false, why: 'no_round' });
    assert.deepEqual(at(overview(ROUND({ state: 'selling' })), list(0)), { ok: false, why: 'not_drawing' });
    assert.deepEqual(at(overview(ROUND({ state: 'paused' })), list(3)), { ok: false, why: 'paused' });
    assert.deepEqual(at(overview(ROUND()), null), { ok: false, why: 'loading' });
    assert.deepEqual(at(overview(ROUND()), list(3, 'r_0')), { ok: false, why: 'loading' }, 'a list of another round');
    assert.deepEqual(at(overview(ROUND()), list(3, 'r_1', false)), { ok: false, why: 'unconfirmed' });
    assert.deepEqual(at(overview(ROUND(), 9), list(3)), { ok: true, roundId: 'r_1', expectedDrawCount: 3, kind: 'next' }, 'the count of the draw list, not the overview');
    assert.equal(at(overview(ROUND({ drawMode: 'manual-keyed' })), list(3)).kind, 'keyed');
    assert.deepEqual(at(overview(ROUND({ drawMode: 'auto' })), list(3)), { ok: false, why: 'automatic' }, 'P5-E: an auto round is never drawn by hand');
    for (const state of ['selling', 'paused']) assert.deepEqual(at(overview(ROUND({ drawMode: 'auto', state })), list(3)), { ok: false, why: 'automatic' }, state);
    for (const why of ['no_round', 'not_drawing', 'paused', 'loading', 'unconfirmed', 'automatic']) assert.equal(typeof DRAW_HINT[why], 'string');
  });
});

describe('creating and moving a round', () => {
  test('only the offered modes are ever sent (P5-E: automatic too)', async () => {
    const t = setup({ overview: overview(null), draws: null });
    for (const mode of ['AUTO', 'Auto', 'auto ', 'manual', '', null, 7, 'manual-server ']) assert.equal(await t.actions.create(mode), false);
    assert.equal(t.pending.length, 0);
    assert.deepEqual([...OFFERED_DRAW_MODES], ['manual-server', 'manual-keyed', 'auto']);
    for (const mode of OFFERED_DRAW_MODES) {
      const p = t.actions.create(mode);
      const c = t.take('createRound');
      assert.deepEqual(c.args, [mode]);
      c.resolve(ROUND({ state: 'selling', drawMode: mode }));
      assert.equal(await p, true);
    }
    assert.equal(t.reloadCount(), 3);
    assert.match(t.said[0].text, /^Round 1 created \(Manual \(server draws\)\)\. Sell cartelas, then start it\.$/);
    assert.equal(t.said[2].text, 'Round 1 created (Automatic: the server draws while an operator dashboard is connected). Sell cartelas, then start it.');
  });

  test('start, pause and resume call their route with the live round; anything else is refused without a request', async () => {
    const t = setup();
    for (const [name, m] of [['start', 'startRound'], ['pause', 'pauseRound'], ['resume', 'resumeRound']]) {
      const p = t.actions.command(name);
      const c = t.take(m);
      assert.deepEqual(c.args, ['r_1']);
      c.resolve(ROUND());
      assert.equal(await p, true);
    }
    for (const name of ['cancel', 'declare_win', 'settle', '', null]) assert.equal(await t.actions.command(name), false);
    assert.equal(t.pending.length, 0);
    const none = setup({ overview: overview(null) });
    assert.equal(await none.actions.command('start'), false);
    assert.equal(none.pending.length, 0);
  });

  test('a refusal: the message, a reload, the lock released', async () => {
    const t = setup();
    const p = t.actions.command('start');
    t.take('startRound').reject(err('transition_refused', 'x', { reason: 'no_sales' }));
    assert.equal(await p, false);
    assert.equal(busy(t), false);
    assert.deepEqual(t.said, [{ kind: 'error', text: 'Sell at least one cartela before starting the round.' }]);
    assert.equal(t.reloadCount(), 1);
  });

  test('403 not_operator on an action signs out (S3d-0); other refusals only say so', async () => {
    const t = setup();
    let p = t.actions.command('pause');
    t.take('pauseRound').reject(Object.assign(new Error('not an operator'), { code: 'not_operator', status: 403 }));
    await p;
    assert.equal(t.notAllowedCount(), 1);
    assert.equal(t.said.length, 0);
    p = t.actions.command('pause');
    t.take('pauseRound').reject(Object.assign(new Error('Only a main admin may do this'), { code: 'main_admin_required', status: 403 }));
    await p;
    assert.equal(t.notAllowedCount(), 1);
    assert.deepEqual(t.said, [{ kind: 'error', text: 'Pause: Only a main admin may do this' }]);
    p = t.actions.command('pause');
    t.take('pauseRound').reject(Object.assign(new Error('not allowed while the round is drawing (not_authorized)'), { code: 'permission_denied', status: 403 }));
    assert.equal(await p, false);
    assert.equal(t.notAllowedCount(), 1, 'permission_denied does not sign out');
    assert.deepEqual(t.said.at(-1), { kind: 'error', text: 'Pause: not allowed while the round is drawing (not_authorized)' });
    assert.equal(t.store.get().busy[ROUND_BUSY], undefined, 'the lock is released');
  });
});

describe('one lock for every round action', () => {
  test('while one action runs, every round action sends nothing; the lock is released after success and after failure', async () => {
    const t = setup();
    const first = t.actions.command('pause');
    assert.equal(busy(t), true);
    assert.equal(await t.actions.command('pause'), false);
    assert.equal(await t.actions.command('resume'), false);
    assert.equal(await t.actions.create('manual-server'), false);
    assert.equal(await t.actions.nextBall(), false);
    assert.equal(await t.actions.keyedBall({ held: firstEntry('7', { roundId: 'r_1', drawCount: 3 }).held, second: '7' }), false);
    assert.equal(t.pending.length, 1, 'one request only');
    t.take('pauseRound').resolve(ROUND({ state: 'paused' }));
    assert.equal(await first, true);
    assert.equal(busy(t), false);
    const second = t.actions.command('resume');
    assert.equal(busy(t), true);
    t.take('resumeRound').reject(err('round_not_found'));
    assert.equal(await second, false);
    assert.equal(busy(t), false);
  });

  test('a reset (sign-out, expiry, another account) drops the old answer: no message, no reload, and it cannot release a newer lock', async () => {
    const t = setup();
    const old = t.actions.command('pause');
    const oldCall = t.take('pauseRound');
    t.store.reset(); // the session changed
    t.store.set({ sessionStatus: 'signed_in', overview: overview(ROUND()), draws: list(3) });
    assert.equal(busy(t), false, 'the reset released the old lock');
    const fresh = t.actions.command('resume');
    assert.equal(busy(t), true);
    oldCall.resolve(ROUND({ state: 'paused' }));
    assert.equal(await old, false);
    assert.equal(busy(t), true, 'the old answer did not release the newer lock');
    assert.equal(t.said.length, 0);
    assert.equal(t.reloadCount(), 0);
    t.take('resumeRound').resolve(ROUND());
    assert.equal(await fresh, true);
    assert.equal(busy(t), false);
    assert.equal(t.said.length, 1);
  });

  test('an old failure after a reset is not shown either, and signed out nothing starts', async () => {
    const t = setup();
    const old = t.actions.nextBall();
    const c = t.take('drawNext');
    t.store.reset();
    c.reject(err('timeout', 'No answer.'));
    assert.equal(await old, false);
    assert.equal(t.said.length, 0);
    assert.equal(t.calls('draws'), 0, 'no reload for the old session');
    assert.equal(await t.actions.command('start'), false, 'signed out: nothing is sent');
    assert.equal(t.pending.length, 0);
  });
});

describe('drawing', () => {
  test('the exact count of the confirmed draw list; after the attempt the list is unconfirmed until a new load returns', async () => {
    const t = setup();
    const p = t.actions.nextBall();
    const c = t.take('drawNext');
    assert.deepEqual(c.args, ['r_1', 3]);
    c.resolve({ draw: { sequence: 4, ball: 22, source: 'server', drawnBy: 'u1', drawnAt: 'x' }, drawCount: 4, remaining: 71 });
    assert.equal(await p, true);
    assert.deepEqual(t.said, [{ kind: 'success', text: 'Ball I 22 drawn (4 of 75).' }]);
    assert.deepEqual(drawState(t.store.get()), { ok: false, why: 'unconfirmed' });
    assert.equal(t.store.get().busy[DRAWS_BUSY], true);
    assert.equal(t.reloadCount(), 1);
    assert.equal(await t.actions.nextBall(), false, 'no draw from the old list');
    const load = t.take('draws');
    assert.deepEqual(load.args, ['r_1']);
    load.resolve(drawsAnswer(4));
    await settle();
    assert.deepEqual(drawState(t.store.get()), { ok: true, roundId: 'r_1', expectedDrawCount: 4, kind: 'next' });
    void t.actions.nextBall();
    assert.deepEqual(t.take('drawNext').args, ['r_1', 4], 'the freshly loaded count');
  });

  for (const [code, text] of [['stale', /^Another draw was recorded first/], ['timeout', /^The draw may or may not have been recorded/], ['network', /^The draw may or may not have been recorded/]]) {
    test(`${code}: never retried; the list is unconfirmed and reloaded; drawing waits for that load`, async () => {
      const t = setup();
      const p = t.actions.nextBall();
      t.take('drawNext').reject(err(code, 'No answer.'));
      assert.equal(await p, false);
      await settle();
      assert.equal(t.pending.filter((x) => x.m === 'drawNext').length, 0, 'no retry');
      assert.match(t.said[0].text, text);
      assert.deepEqual(drawState(t.store.get()), { ok: false, why: 'unconfirmed' });
      assert.equal(await t.actions.nextBall(), false);
      assert.equal(t.calls('drawNext'), 0);
      assert.equal(busy(t), false);
      t.take('draws').resolve(drawsAnswer(code === 'stale' ? 4 : 3));
      await settle();
      assert.equal(drawState(t.store.get()).ok, true);
      void t.actions.nextBall();
      assert.deepEqual(t.take('drawNext').args, ['r_1', code === 'stale' ? 4 : 3]);
    });
  }

  test('the reload after a failure fails too: drawing stays off; a later successful load turns it on', async () => {
    const t = setup();
    const p = t.actions.nextBall();
    t.take('drawNext').reject(err('network', 'The server cannot be reached.'));
    await p;
    t.take('draws').reject(err('network', 'The server cannot be reached.'));
    await settle();
    assert.deepEqual(drawState(t.store.get()), { ok: false, why: 'unconfirmed' });
    assert.equal(t.store.get().busy[DRAWS_BUSY], undefined);
    assert.equal(await t.actions.nextBall(), false);
    t.actions.reload();
    assert.equal(t.reloadCount(), 2);
    t.take('draws').resolve(drawsAnswer(4));
    await settle();
    assert.deepEqual(drawState(t.store.get()), { ok: true, roundId: 'r_1', expectedDrawCount: 4, kind: 'next' });
  });

  test('a draw-list load started before the attempt cannot confirm the list after it', async () => {
    const t = setup();
    void t.actions.loadDraws(); // e.g. a draws event, still on its way
    const before = t.take('draws');
    const p = t.actions.nextBall();
    t.take('drawNext').resolve({ draw: { sequence: 4, ball: 9, source: 'server', drawnBy: 'u1', drawnAt: 'x' }, drawCount: 4, remaining: 71 });
    await p;
    const after = t.take('draws');
    before.resolve(drawsAnswer(3)); // the old answer, read before the draw
    await settle();
    assert.deepEqual(drawState(t.store.get()), { ok: false, why: 'unconfirmed' }, 'the older load did not commit');
    assert.equal(t.store.get().busy[DRAWS_BUSY], true, 'and did not clear the newer load\'s flag');
    after.resolve(drawsAnswer(4));
    await settle();
    assert.equal(drawState(t.store.get()).expectedDrawCount, 4);
  });

  // P5-D: the keyed pair. The held first entry comes from the Round tab (keyedEntry.firstEntry); both go in one request.
  const hold = (text, roundId = 'r_1', drawCount = 3) => {
    const r = firstEntry(text, { roundId, drawCount });
    assert.equal(r.ok, true);
    return r.held;
  };

  test('keyed: the pair is checked before sending; both entries go in one request, never compared here; a drawn ball resolves true', async () => {
    const t = setup({ overview: overview(ROUND({ drawMode: 'manual-keyed' })) });
    assert.equal(await t.actions.nextBall(), false, 'a keyed round has no next ball');
    assert.equal(await t.actions.keyedBall({ held: hold('7'), second: '76' }), false);
    assert.deepEqual(t.said.pop(), { kind: 'error', text: 'The ball number must be from 1 to 75.' });
    assert.equal(await t.actions.keyedBall({ held: hold('7'), second: 'x' }), false);
    for (const bad of ['7', null, undefined, {}, { second: '7' }, { held: { ball: 7, roundId: 'r_1', drawCount: 3 }, second: '7' }]) {
      assert.equal(await t.actions.keyedBall(bad), false, 'no held entry made by firstEntry');
    }
    assert.equal(t.said.pop().text, 'Enter the ball number first.');
    assert.equal(t.pending.length, 0, 'nothing sent');
    const p = t.actions.keyedBall({ held: hold(' 07 '), second: '8' });
    const c = t.take('drawKeyed');
    assert.deepEqual(c.args, ['r_1', 3, 7, 8], 'the two entries as typed; the backend compares them');
    c.resolve({ draw: { sequence: 4, ball: 7, source: 'keyed', drawnBy: 'u1', drawnAt: 'x' }, drawCount: 4, remaining: 71 });
    assert.equal(await p, true);
    assert.equal(t.said.pop().text, 'Ball B 7 drawn (4 of 75).');
    t.take('draws').resolve(drawsAnswer(4));
  });

  test('keyed: a held entry for another round or an older draw count is refused before sending', async () => {
    const t = setup({ overview: overview(ROUND({ drawMode: 'manual-keyed' })) });
    for (const held of [hold('7', 'r_1', 2), hold('7', 'r_1', 4), hold('7', 'r_2', 3)]) {
      assert.equal(await t.actions.keyedBall({ held, second: '7' }), false);
      assert.equal(t.said.pop().text, 'Another ball was recorded or the round changed, so the first entry was cleared. Enter the ball again.');
    }
    assert.equal(t.pending.length, 0);
  });

  test('keyed: keyed_mismatch, already_drawn, stale and a lost answer resolve false with their message; the board reloads; never a retry', async () => {
    for (const [code, message, text] of [
      ['keyed_mismatch', 'the two entries are different, so nothing was recorded: read the ball again and enter it twice', /^The two entries were different, so nothing was recorded\. Read the ball again and enter it twice\.$/],
      ['already_drawn', 'ball 7 has already been drawn in this round', /^Draw: ball 7 has already been drawn in this round$/],
      ['stale', 'x', /^Another draw was recorded first/],
      ['network', 'The server cannot be reached.', /^The draw may or may not have been recorded/],
      ['server_error', 'Internal error.', /^The draw may or may not have been recorded/],
    ]) {
      const t = setup({ overview: overview(ROUND({ drawMode: 'manual-keyed' })) });
      const p = t.actions.keyedBall({ held: hold('7'), second: code === 'keyed_mismatch' ? '8' : '7' });
      t.take('drawKeyed').reject(Object.assign(err(code, message), { status: code === 'keyed_mismatch' ? 422 : 409 }));
      assert.equal(await p, false, code);
      assert.match(t.said.pop().text, text, code);
      t.take('draws').resolve(drawsAnswer(3));
      await settle();
      assert.equal(t.calls('drawKeyed'), 0, `${code}: never retried`);
    }
  });

  test('keyed: not_operator signs out; nothing is resent', async () => {
    const t = setup({ overview: overview(ROUND({ drawMode: 'manual-keyed' })) });
    const p = t.actions.keyedBall({ held: hold('7'), second: '7' });
    t.take('drawKeyed').reject(Object.assign(err('not_operator', 'not an operator'), { status: 403 }));
    assert.equal(await p, false);
    assert.equal(t.notAllowedCount(), 1);
    await settle();
    assert.equal(t.calls('drawKeyed'), 0);
  });

  test('loadDraws with no live round clears the list and its busy flag', async () => {
    const t = setup({ overview: overview(null) });
    await t.actions.loadDraws();
    assert.equal(t.store.get().draws, null);
    assert.equal(t.store.get().busy[DRAWS_BUSY], undefined);
    assert.equal(t.pending.length, 0);
  });
});
