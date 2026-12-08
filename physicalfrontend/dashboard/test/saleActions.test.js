// Stage S3d-2b: saleActions.js against a controllable fake api and the real store. What is kept (sellers as byMe only; never
// soldBy or the request ids of the sales); round selection (following the live round, a picked round stays); selling one attempt
// at a time with a request id made once and a frozen body; a definite refusal ends the attempt; an unknown outcome is never sent
// again by itself; check, send again (same id, same round), set aside (kept first, then loaded at once); the background checks of
// rounds holding sales set aside, which never change what is shown; a reset drops every late answer.
import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { createStore, withBusy } from '../store.js';
import { LIST_BUSY, ROUND_LIMIT, SALE_BUSY, makeSaleActions, outcomeUnknown, refusalMessage, saleStateOf, sellState, shownRoundId } from '../saleActions.js';
import { ROUND_BUSY } from '../roundActions.js';

const settle = async (n = 10) => { for (let i = 0; i < n; i += 1) await new Promise((r) => setImmediate(r)); };
const err = (code, status, message = `server says ${code}`, details = {}) => Object.assign(new Error(message), { code, status, details });

const ROUND = (o = {}) => ({ id: 'r_1', roundNumber: 1, state: 'selling', drawMode: 'manual-server', priceSantim: 1000, winnersBp: 8000, operatorBp: 1000, playerLimit: 100, orderCommitment: null, createdAt: 'x', createdBy: 'u1', startedAt: null, endedAt: null, cancelReason: null, version: 1, ...o });
const overview = (round) => ({
  overview: {
    generatedAt: 'x', day: { date: 'd', timeZone: 'Africa/Addis_Ababa', from: 'a', to: 'b' }, cartelas: { registered: 1, max: 400 },
    liveRound: round === null ? null : { round, drawCount: 0, remaining: 75, lastDraw: null, saleCount: 0, playerCount: 0, poolSantim: 0 },
    today: { roundsCreated: 1, roundsStarted: 0, roundsCancelled: 0, saleCount: 0, salesSantim: 0, cancelledSaleCount: 0, cancelledSalesSantim: 0 },
  },
  lastFive: [],
});
const { formatCartelaCode: CODE } = await import(new URL('../../../physicalbackend/src/domain/cartela.ts', import.meta.url).href);
const sale = (n, o = {}) => ({ id: `s_${n}`, cartelaNumber: n, cartelaCode: CODE(n), playerLabel: `Player Secret ${n}`, priceSantim: 1000, clientRequestId: `req_other_${n}`, soldBy: 'u_internal_other', soldAt: '2026-11-20T10:00:00.000Z', ...o });
const salesAnswer = (roundId, list) => ({ roundId, saleCount: list.length, playerCount: list.length, sales: list });
const SESSION = { userId: 'u_me_1', isMainAdmin: false, role: 'operator', actions: ['cartela.view', 'cartela.sell'], pinSet: true };

function fakeApi() {
  const pending = [];
  const sent = [];
  const api = {};
  for (const m of ['sales', 'sell', 'rounds']) {
    api[m] = (...args) => new Promise((resolve, reject) => {
      pending.push({ m, args: args.slice(0, -1), resolve, reject });
      sent.push({ m, args: args.slice(0, -1) });
    });
  }
  const take = (m, first) => {
    const i = pending.findIndex((p) => p.m === m && (first === undefined || p.args[0] === first));
    assert.ok(i >= 0, `a pending ${m} call${first ? ` for ${first}` : ''}`);
    return pending.splice(i, 1)[0];
  };
  return { api, pending, sent, take, count: (m, first) => sent.filter((p) => p.m === m && (first === undefined || p.args[0] === first)).length };
}

function setup(o = {}) {
  const f = fakeApi();
  const store = createStore();
  store.set({ sessionStatus: 'signed_in', sessionInfo: o.sessionInfo === undefined ? SESSION : o.sessionInfo, overview: o.overview === undefined ? overview(ROUND()) : o.overview });
  const said = [];
  let notAllowed = 0;
  let ids = 0;
  const actions = makeSaleActions({ api: f.api, store, say: (kind, text) => said.push({ kind, text }), notAllowed: () => { notAllowed += 1; }, reloadOverview: async () => undefined, newRequestId: () => `req_mine_${(ids += 1)}` });
  return { ...f, store, actions, said, c: () => saleStateOf(store.get()), busy: (k) => store.get().busy[k] === true, notAllowedCount: () => notAllowed };
}

/** The shown round's sales loaded, so a sale can be sent. */
async function ready(t, list = []) {
  const p = t.actions.loadSales();
  t.take('sales', 'r_1').resolve(salesAnswer('r_1', list));
  assert.equal(await p, true);
}

/** An attempt whose answer never arrived. */
async function uncertain(t, cartela = '7', label = 'Abebe Kebede') {
  await ready(t);
  const p = t.actions.submit(cartela, label);
  t.take('sell').reject(err('timeout', 0, 'The server did not answer in time.'));
  assert.equal(await p, false);
  assert.equal(t.c().attempt.state, 'uncertain');
}

describe('what is kept', () => {
  test('sellers as byMe only; soldBy and request ids never reach the store', async () => {
    const t = setup();
    await ready(t, [sale(3, { soldBy: 'u_me_1' }), sale(5)]);
    assert.deepEqual(t.c().list.sales.map((x) => [x.cartelaNumber, x.byMe]), [[3, true], [5, false]]);
    const all = JSON.stringify(t.store.get());
    for (const secret of ['u_internal_other', 'req_other_']) assert.equal(all.includes(secret), false, secret);
    assert.equal(t.c().list.saleCount, 2);
  });

  test('a session that names no account: every seller null ("Operator")', async () => {
    for (const userId of ['', undefined]) {
      const t = setup({ sessionInfo: { ...SESSION, userId } });
      await ready(t, [sale(3, { soldBy: '' }), sale(5)]);
      assert.deepEqual(t.c().list.sales.map((x) => x.byMe), [null, null]);
    }
  });

  test('the round list: GET /rounds?limit=50, the facts needed only', async () => {
    const t = setup();
    const p = t.actions.loadRounds();
    const call = t.take('rounds');
    assert.deepEqual(call.args, [ROUND_LIMIT]);
    assert.equal(ROUND_LIMIT, 50);
    call.resolve([ROUND({ id: 'r_2', roundNumber: 2 }), ROUND({ state: 'cancelled' })]);
    assert.equal(await p, true);
    assert.deepEqual(t.c().rounds, [{ id: 'r_2', roundNumber: 2, state: 'selling', priceSantim: 1000, playerLimit: 100 }, { id: 'r_1', roundNumber: 1, state: 'cancelled', priceSantim: 1000, playerLimit: 100 }]);
  });

  test('failures: said, except the quiet ones; not_operator signs out', async () => {
    const t = setup();
    let p = t.actions.loadSales();
    t.take('sales').reject(err('database_unavailable', 503, 'The database is not available.'));
    assert.equal(await p, false);
    assert.match(t.said.at(-1).text, /^Sales: The database is not available/);
    p = t.actions.loadSales();
    t.take('sales').reject(err('stale_session', 0));
    await p;
    assert.equal(t.said.length, 1);
    p = t.actions.loadSales();
    t.take('sales').reject(err('not_operator', 403));
    await p;
    assert.equal(t.notAllowedCount(), 1);
  });
});

describe('the shown round', () => {
  test('follows the live round; a picked older round stays whatever the live round does; the live round picked means following', async () => {
    const t = setup();
    assert.equal(shownRoundId(t.store.get()), 'r_1');
    let p = t.actions.selectRound('r_0');
    assert.deepEqual(t.c().selection, { followLiveRound: false, roundId: 'r_0' });
    t.take('sales', 'r_0').resolve(salesAnswer('r_0', [sale(1)]));
    await p;
    t.store.set({ overview: overview(ROUND({ id: 'r_2', roundNumber: 2 })) }); // a new live round
    assert.equal(shownRoundId(t.store.get()), 'r_0', 'a manual pick is not replaced');
    assert.equal(sellState(t.store.get()).reason, 'An older round is shown: it is read-only.');
    p = t.actions.selectRound('r_2');
    assert.deepEqual(t.c().selection, { followLiveRound: true, roundId: null });
    t.take('sales', 'r_2').resolve(salesAnswer('r_2', []));
    await p;
    p = t.actions.selectRound('r_0');
    t.take('sales', 'r_0').resolve(salesAnswer('r_0', []));
    await p;
    p = t.actions.followLive();
    assert.equal(shownRoundId(t.store.get()), 'r_2');
    t.take('sales', 'r_2').resolve(salesAnswer('r_2', []));
    await p;
  });

  test('a load for a round no longer shown is dropped, and so is an older load', async () => {
    const t = setup();
    const p1 = t.actions.loadSales();
    const p2 = t.actions.selectRound('r_0');
    t.take('sales', 'r_1').resolve(salesAnswer('r_1', [sale(9)]));
    assert.equal(await p1, false);
    assert.equal(t.c().list, null);
    assert.equal(t.busy(LIST_BUSY), true, 'the newer load still runs');
    t.take('sales', 'r_0').resolve(salesAnswer('r_0', [sale(2)]));
    assert.equal(await p2, true);
    assert.equal(t.c().list.roundId, 'r_0');
    assert.equal(t.busy(LIST_BUSY), false);
  });

  test('no live round: nothing to load, nothing to sell', async () => {
    const t = setup({ overview: overview(null) });
    assert.equal(await t.actions.loadSales(), true);
    assert.equal(t.count('sales'), 0);
    assert.equal(sellState(t.store.get()).allowed, false);
  });
});

describe('when a sale can be sent', () => {
  test('every reason', async () => {
    const t = setup();
    assert.equal(sellState(t.store.get()).reason, "Loading this round's sales…");
    await ready(t);
    assert.deepEqual(sellState(t.store.get()), { allowed: true, reason: '' });
    t.store.update((s) => withBusy(s, ROUND_BUSY, true));
    assert.equal(sellState(t.store.get()).reason, 'A round action is running.');
    t.store.update((s) => withBusy(s, ROUND_BUSY, false));
    t.store.update((s) => withBusy(s, SALE_BUSY, true));
    assert.equal(sellState(t.store.get()).allowed, false);
    t.store.update((s) => withBusy(s, SALE_BUSY, false));
    t.store.set({ sessionInfo: { ...SESSION, actions: ['cartela.view'] } });
    assert.equal(sellState(t.store.get()).reason, 'This account cannot sell cartelas.');
    t.store.set({ sessionInfo: SESSION, overview: overview(ROUND({ state: 'drawing' })) });
    assert.equal(sellState(t.store.get()).reason, 'Round 1 is not selling cartelas.');
    t.store.set({ sessionStatus: 'signed_out' });
    assert.equal(sellState(t.store.get()).allowed, false);
  });

  test('submit refuses before sending: not allowed, bad input, a cartela the list shows sold', async () => {
    const t = setup();
    assert.equal(await t.actions.submit('7', 'Abebe'), false);
    await ready(t, [sale(7)]);
    assert.equal(await t.actions.submit('401', 'Abebe'), false);
    assert.match(t.said.at(-1).text, /from 1 to 400/);
    assert.equal(await t.actions.submit('7', '<b>'), false);
    assert.equal(await t.actions.submit('7', 'Abebe Kebede'), false);
    assert.equal(t.said.at(-1).text, `Not sent: cartela ${CODE(7)} (number 7) in round 1 is already sold.`);
    assert.equal(t.count('sell'), 0);
    for (const m of t.said) assert.equal(/Abebe|<b>/.test(m.text), false, 'no player label in a message');
  });
});

describe('selling', () => {
  test('201: the exact body with a new request id, to the live round; the list reloads; no label in the message', async () => {
    const t = setup();
    await ready(t);
    const p = t.actions.submit(' 7 ', '  Abebe   Kebede ');
    assert.equal(t.c().attempt.state, 'sending');
    assert.equal(sellState(t.store.get()).allowed, false, 'one attempt at a time');
    const call = t.take('sell');
    assert.deepEqual(call.args, ['r_1', { cartela: 7, playerLabel: '  Abebe   Kebede ', clientRequestId: 'req_mine_1' }]);
    assert.equal(Object.isFrozen(call.args[1]), true);
    call.resolve({ replayed: false, sale: sale(7, { soldBy: 'u_me_1', clientRequestId: 'req_mine_1' }), newPlayer: true, playerCount: 1 });
    assert.equal(await p, true);
    assert.equal(t.c().attempt, null);
    assert.equal(t.said.at(-1).text, `Sold cartela ${CODE(7)} (number 7) in round 1.`);
    assert.equal(t.count('sales', 'r_1'), 2, 'reloaded');
    assert.equal(t.busy(SALE_BUSY), false);
  });

  test('200 replay counts as recorded', async () => {
    const t = setup();
    await ready(t);
    const p = t.actions.submit('7', 'Abebe');
    t.take('sell').resolve({ replayed: true, sale: sale(7), newPlayer: false, playerCount: null });
    assert.equal(await p, true);
    assert.equal(t.said.at(-1).text, `Already recorded: cartela ${CODE(7)} (number 7) in round 1.`);
  });

  test('definite refusals end the attempt; already_sold reloads; nothing is sent again; no label in any message', async () => {
    const cases = [
      [err('already_sold', 409), /is already sold/, true],
      [err('round_not_selling', 409), /no longer selling/, false],
      [err('player_limit_reached', 409), /player limit/, false],
      [err('not_registered', 404), /is not registered/, false],
      [err('idempotency_conflict', 409), /already used/, false],
      [err('invalid_input', 400, 'x', { field: 'playerLabel', reason: 'invalid_characters' }), /player label was refused \(invalid characters\)/, false],
      [err('round_not_found', 404), /was not found/, false],
    ];
    for (const [e, re, reloads] of cases) {
      const t = setup();
      await ready(t);
      const p = t.actions.submit('7', 'Abebe Kebede');
      t.take('sell').reject(e);
      assert.equal(await p, false);
      assert.equal(t.c().attempt, null, e.code);
      assert.match(t.said.at(-1).text, re);
      assert.equal(t.said.at(-1).text.includes('Abebe'), false);
      assert.equal(t.count('sales'), reloads ? 2 : 1, e.code);
      assert.equal(t.count('sell'), 1);
    }
  });

  test('unknown outcomes: timeout, network, bad_response, any 5xx; the attempt stays and nothing is sent again by itself', async () => {
    for (const e of [err('timeout', 0), err('network', 0), err('bad_response', 201), err('database_busy', 503), err('internal_error', 500), err('writes_stopped', 503)]) {
      assert.equal(outcomeUnknown(e), true, e.code);
      const t = setup();
      await ready(t);
      const p = t.actions.submit('7', 'Abebe');
      t.take('sell').reject(e);
      assert.equal(await p, false);
      assert.equal(t.c().attempt.state, 'uncertain');
      assert.match(t.said.at(-1).text, /may or may not have been recorded/);
      await settle();
      assert.equal(t.count('sell'), 1);
      assert.equal(sellState(t.store.get()).reason, 'Settle the sale below first.');
    }
    assert.equal(outcomeUnknown(err('already_sold', 409)), false);
  });

  test('not_operator signs out and drops the attempt; quiet codes drop it silently', async () => {
    let t = setup();
    await ready(t);
    let p = t.actions.submit('7', 'Abebe');
    t.take('sell').reject(err('not_operator', 403));
    await p;
    assert.equal(t.notAllowedCount(), 1);
    assert.equal(t.c().attempt, null);
    t = setup();
    await ready(t);
    p = t.actions.submit('7', 'Abebe');
    t.take('sell').reject(err('stale_session', 0));
    await p;
    assert.equal(t.said.length, 0);
  });

  test('refusalMessage never holds the label, whatever the server says', () => {
    const a = { cartelaNumber: 7, cartelaCode: CODE(7), roundNumber: 1 };
    assert.equal(refusalMessage(err('already_sold', 409), a), `Not sold: cartela ${CODE(7)} (number 7) in round 1 is already sold.`);
    assert.match(refusalMessage(err('invalid_input', 400, 'x', { field: 'cartela', reason: 'out_of_range' }), a), /cartela was refused \(out of range\)/);
  });
});

describe('an unsettled attempt', () => {
  test('check: found by its own id means sold', async () => {
    const t = setup();
    await uncertain(t);
    const p = t.actions.check();
    assert.equal(t.c().attempt.state, 'checking');
    t.take('sales', 'r_1').resolve(salesAnswer('r_1', [sale(7, { clientRequestId: 'req_mine_1' })]));
    assert.equal(await p, true);
    assert.equal(t.c().attempt, null);
    assert.match(t.said.at(-1).text, /^Sold cartela .*found in the round's sales/);
  });

  test('check: the cartela sold by another request means not sold by this one', async () => {
    const t = setup();
    await uncertain(t);
    const p = t.actions.check();
    t.take('sales', 'r_1').resolve(salesAnswer('r_1', [sale(7)]));
    assert.equal(await p, false);
    assert.equal(t.c().attempt, null);
    assert.match(t.said.at(-1).text, /was sold by another sale/);
  });

  test('check: neither means not_found; a failed check keeps the attempt as it was', async () => {
    const t = setup();
    await uncertain(t);
    let p = t.actions.check();
    t.take('sales', 'r_1').reject(err('network', 0, 'The server could not be reached.'));
    await p;
    assert.equal(t.c().attempt.state, 'uncertain');
    p = t.actions.check();
    t.take('sales', 'r_1').resolve(salesAnswer('r_1', []));
    await p;
    assert.equal(t.c().attempt.state, 'not_found');
    assert.equal(t.count('sell'), 1);
  });

  test('check is always of the attempt\'s own round, even when the live round moved on', async () => {
    const t = setup();
    await uncertain(t);
    t.store.set({ overview: overview(ROUND({ id: 'r_2', roundNumber: 2 })) });
    const p = t.actions.check();
    t.take('sales', 'r_1').resolve(salesAnswer('r_1', []));
    await p;
    assert.equal(t.c().attempt.roundId, 'r_1');
  });

  test('retry: on a click only, the same frozen body and id, to the original round', async () => {
    const t = setup();
    await uncertain(t);
    t.store.set({ overview: overview(ROUND({ id: 'r_2', roundNumber: 2 })) });
    const first = t.sent.find((x) => x.m === 'sell').args;
    const p = t.actions.retry();
    const call = t.take('sell');
    assert.equal(call.args[0], 'r_1');
    assert.equal(call.args[1], first[1], 'the very same body');
    call.reject(err('round_not_selling', 409));
    await p;
    assert.equal(t.c().attempt, null);
  });

  test('set aside: only after a check found nothing; kept first, then the round loaded at once', async () => {
    const t = setup();
    await uncertain(t);
    assert.equal(await t.actions.setAside(), false, 'not before a check');
    let p = t.actions.check();
    t.take('sales', 'r_1').resolve(salesAnswer('r_1', []));
    await p;
    await settle();
    t.pending.splice(0); // the shown round's own reload after the check
    p = t.actions.setAside();
    assert.equal(t.c().attempt, null);
    assert.deepEqual(t.c().discarded, [{ id: 'req_mine_1', roundId: 'r_1', roundNumber: 1, cartelaNumber: 7, cartelaCode: CODE(7), announced: false }], 'kept before the load is sent');
    t.take('sales', 'r_1').resolve(salesAnswer('r_1', [sale(7, { clientRequestId: 'req_mine_1' })]));
    await p;
    const notes = t.said.filter((m) => /^A sale you set aside/.test(m.text));
    assert.deepEqual(notes.map((m) => m.text), [`A sale you set aside was recorded after all: cartela ${CODE(7)} (number 7) in round 1.`]);
    // a second load says nothing more
    p = t.actions.loadSales();
    t.take('sales', 'r_1').resolve(salesAnswer('r_1', [sale(7, { clientRequestId: 'req_mine_1' })]));
    await p;
    assert.equal(t.said.filter((m) => /^A sale you set aside/.test(m.text)).length, 1);
    for (const m of t.said) assert.equal(/Abebe|u_me_1/.test(m.text), false);
  });
});

describe('background checks of sales set aside', () => {
  /** A sale set aside in round 4 while round 4 was live; then round 7 is live and shown. */
  async function round4SetAside() {
    const t = setup({ overview: overview(ROUND({ id: 'r_4', roundNumber: 4 })) });
    let p = t.actions.loadSales();
    t.take('sales', 'r_4').resolve(salesAnswer('r_4', []));
    await p;
    p = t.actions.submit('12', 'Almaz');
    t.take('sell').reject(err('timeout', 0));
    await p;
    p = t.actions.check();
    t.take('sales', 'r_4').resolve(salesAnswer('r_4', []));
    await p;
    await settle();
    t.take('sales', 'r_4').resolve(salesAnswer('r_4', []));
    p = t.actions.setAside();
    t.take('sales', 'r_4').resolve(salesAnswer('r_4', [sale(3)]));
    await p;
    await settle();
    t.store.set({ overview: overview(ROUND({ id: 'r_7', roundNumber: 7 })) });
    p = t.actions.loadSales();
    t.take('sales', 'r_7').resolve(salesAnswer('r_7', [sale(5)]));
    await p;
    assert.equal(t.pending.length, 0);
    return t;
  }

  test('viewing round 7: a sales refresh loads round 4 in the background, announces once, and round 7 stays as shown', async () => {
    const t = await round4SetAside();
    const before = JSON.stringify({ selection: t.c().selection, list: t.c().list });
    assert.equal(t.said.some((m) => /^A sale you set aside/.test(m.text)), false, 'nothing before the late sale');
    const p = t.actions.checkDiscarded(true);
    assert.equal(t.count('sales', 'r_7'), 1, 'the shown round is reloaded by the tab itself, not here');
    t.take('sales', 'r_4').resolve(salesAnswer('r_4', [sale(3), sale(12, { clientRequestId: 'req_mine_1' })]));
    await p;
    assert.deepEqual(t.said.filter((m) => /^A sale you set aside/.test(m.text)).map((m) => m.text), [`A sale you set aside was recorded after all: cartela ${CODE(12)} (number 12) in round 4.`]);
    assert.equal(JSON.stringify({ selection: t.c().selection, list: t.c().list }), before, 'selection and list unchanged');
    assert.equal(shownRoundId(t.store.get()), 'r_7');
    // announced: no more background loads for round 4
    const loads = t.count('sales', 'r_4');
    await t.actions.checkDiscarded(true);
    assert.equal(t.count('sales', 'r_4'), loads);
  });

  test('every unannounced id of every round is checked; a failed check is quiet and keeps them', async () => {
    const t = await round4SetAside();
    t.store.update((s) => ({ ...s, sales: { ...saleStateOf(s), discarded: [...saleStateOf(s).discarded, { id: 'req_x_2', roundId: 'r_4', roundNumber: 4, cartelaNumber: 13, cartelaCode: CODE(13), announced: false }, { id: 'req_x_3', roundId: 'r_5', roundNumber: 5, cartelaNumber: 14, cartelaCode: CODE(14), announced: false }] } }));
    const saidBefore = t.said.length;
    let p = t.actions.checkDiscarded(false);
    assert.equal(t.pending.filter((x) => x.m === 'sales').length, 2, 'one load per round');
    t.take('sales', 'r_4').reject(err('network', 0));
    t.take('sales', 'r_5').reject(err('database_busy', 503));
    await p;
    assert.equal(t.said.length, saidBefore, 'quiet');
    assert.equal(t.c().discarded.every((d) => !d.announced), true);
    p = t.actions.checkDiscarded(false);
    t.take('sales', 'r_4').resolve(salesAnswer('r_4', [sale(12, { clientRequestId: 'req_mine_1' }), sale(13, { clientRequestId: 'req_x_2' })]));
    t.take('sales', 'r_5').resolve(salesAnswer('r_5', [sale(14, { clientRequestId: 'req_x_3' })]));
    await p;
    assert.equal(t.said.filter((m) => /^A sale you set aside/.test(m.text)).length, 3);
    assert.equal(t.c().discarded.every((d) => d.announced), true);
  });

  test('the shown round with sales set aside is not loaded twice: the tab reloads it, the background check skips it', async () => {
    const t = setup();
    await uncertain(t);
    let p = t.actions.check();
    t.take('sales', 'r_1').resolve(salesAnswer('r_1', []));
    await p;
    await settle();
    t.pending.splice(0);
    p = t.actions.setAside();
    t.take('sales', 'r_1').resolve(salesAnswer('r_1', []));
    await p;
    assert.deepEqual(await t.actions.checkDiscarded(true), []);
    assert.equal(t.pending.length, 0, 'skipped: the tab reloads it');
    p = t.actions.checkDiscarded(false);
    t.take('sales', 'r_1').resolve(salesAnswer('r_1', [sale(7, { clientRequestId: 'req_mine_1' })]));
    await p;
    assert.equal(t.said.filter((m) => /^A sale you set aside/.test(m.text)).length, 1);
  });

  test('a newer load of the shown round does not make a background check stale', async () => {
    const t = await round4SetAside();
    const p = t.actions.checkDiscarded(true);
    const q = t.actions.loadSales();
    t.take('sales', 'r_4').resolve(salesAnswer('r_4', [sale(12, { clientRequestId: 'req_mine_1' })]));
    t.take('sales', 'r_7').resolve(salesAnswer('r_7', [sale(5)]));
    await Promise.all([p, q]);
    assert.equal(t.said.filter((m) => /^A sale you set aside/.test(m.text)).length, 1);
    assert.equal(t.busy(LIST_BUSY), false);
  });

  test('two background checks answered out of order still announce once', async () => {
    const t = await round4SetAside();
    const p1 = t.actions.checkDiscarded(true);
    const p2 = t.actions.checkDiscarded(true);
    const late = salesAnswer('r_4', [sale(12, { clientRequestId: 'req_mine_1' })]);
    t.take('sales', 'r_4').resolve(late);
    t.take('sales', 'r_4').resolve(late);
    await Promise.all([p1, p2]);
    assert.equal(t.said.filter((m) => /^A sale you set aside/.test(m.text)).length, 1);
  });

  test('a reset drops a background answer of the old session', async () => {
    const t = await round4SetAside();
    const p = t.actions.checkDiscarded(true);
    t.store.reset();
    t.store.set({ sessionStatus: 'signed_in', sessionInfo: SESSION });
    t.take('sales', 'r_4').resolve(salesAnswer('r_4', [sale(12, { clientRequestId: 'req_mine_1' })]));
    await p;
    assert.equal(t.said.some((m) => /^A sale you set aside/.test(m.text)), false);
    assert.equal(t.c().discarded.length, 0, 'a reset forgets every discarded id');
  });

  test("an old session's late background answer holding an id the next account set aside in the same round is dropped", async () => {
    const t = await round4SetAside(); // account A (u_me_1), a sale set aside in round 4, round 7 shown
    const p = t.actions.checkDiscarded(true);
    const old = t.take('sales', 'r_4');
    t.store.reset();
    const B = { ...SESSION, userId: 'u_account_b' };
    t.store.set({ sessionStatus: 'signed_in', sessionInfo: B, overview: overview(ROUND({ id: 'r_7', roundNumber: 7 })) });
    const q = t.actions.loadSales();
    t.take('sales', 'r_7').resolve(salesAnswer('r_7', [sale(5, { soldBy: 'u_account_b' })]));
    assert.equal(await q, true);
    const mineB = { id: 'req_b_1', roundId: 'r_4', roundNumber: 4, cartelaNumber: 13, cartelaCode: CODE(13), announced: false };
    t.store.update((s) => ({ ...s, sales: { ...saleStateOf(s), discarded: [mineB] } })); // account B set a round 4 sale aside
    const before = { selection: t.c().selection, list: t.c().list, discarded: t.c().discarded, session: t.store.get().sessionInfo, status: t.store.get().sessionStatus, busy: t.store.get().busy };
    const saidBefore = t.said.length;
    old.resolve(salesAnswer('r_4', [sale(12, { clientRequestId: 'req_mine_1' }), sale(13, { clientRequestId: 'req_b_1' })])); // answered late
    assert.deepEqual(await p, [false], 'the old check is stale');
    assert.equal(t.said.length, saidBefore, 'no notice');
    assert.deepEqual(t.c().discarded, [mineB], "account B's entry stays unannounced");
    assert.deepEqual({ selection: t.c().selection, list: t.c().list, discarded: t.c().discarded, session: t.store.get().sessionInfo, status: t.store.get().sessionStatus, busy: t.store.get().busy }, before, "account B's selection, list and session unchanged");
    assert.equal(t.c().list.sales[0].byMe, true, "account B's own sale judged against account B");
  });

  test('not signed in: no background loads', async () => {
    const t = await round4SetAside();
    t.store.set({ sessionStatus: 'signed_out' });
    assert.deepEqual(await t.actions.checkDiscarded(true), []);
    assert.equal(t.pending.length, 0);
  });
});

describe('a reset', () => {
  test('drops a late sale answer and the attempt', async () => {
    const t = setup();
    await ready(t);
    const p = t.actions.submit('7', 'Abebe');
    t.store.reset();
    t.store.set({ sessionStatus: 'signed_in', sessionInfo: SESSION, overview: overview(ROUND()) });
    t.take('sell').resolve({ replayed: false, sale: sale(7), newPlayer: true, playerCount: 1 });
    assert.equal(await p, false);
    assert.equal(t.c().attempt, null);
    assert.equal(t.said.length, 0);
    assert.equal(t.busy(SALE_BUSY), false);
  });

  test('a late answer of the old session does not release the lock of a sale of the new one', async () => {
    const t = setup();
    await ready(t);
    const old = t.actions.submit('7', 'Abebe');
    t.store.reset();
    t.store.set({ sessionStatus: 'signed_in', sessionInfo: SESSION, overview: overview(ROUND()) });
    await ready(t);
    const now = t.actions.submit('9', 'Almaz');
    assert.equal(t.busy(SALE_BUSY), true);
    t.take('sell').resolve({ replayed: false, sale: sale(7), newPlayer: true, playerCount: 1 }); // the old session's sale
    await old;
    assert.equal(t.busy(SALE_BUSY), true, 'still sending the new sale');
    assert.equal(t.c().attempt.cartelaNumber, 9);
    t.take('sell').resolve({ replayed: false, sale: sale(9), newPlayer: true, playerCount: 1 });
    assert.equal(await now, true);
    assert.equal(t.busy(SALE_BUSY), false);
  });
});
