// P5-H: moneyActions.js through the real api.js and store, against a fetch the test answers by hand. Refusals are the backend's
// own (src/http/errors.ts turning its PaymentServiceError into a response). The exact requests; one write at a time; a replay
// said as such; an unknown outcome keeps its request id so the same record repeats exactly that request, while a refusal or a
// success drops it; nothing sent again by itself; the PIN in the body and nowhere else; an operator loads nothing.
import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { createApi } from '../api.js';
import { createStore } from '../store.js';
import { MONEY_WRITE_BUSY, makeMoneyActions, moneyStateOf } from '../moneyActions.js';

const BACKEND = new URL('../../../physicalbackend/src/', import.meta.url);
const { errorResponse, forbidden } = await import(new URL('http/errors.ts', BACKEND).href);
const { PaymentServiceError } = await import(new URL('services/paymentService.ts', BACKEND).href);
const refuse = (e) => errorResponse(e, { error() {} });
const json = (status, body) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
const settle = async (n = 10) => { for (let i = 0; i < n; i += 1) await new Promise((r) => setImmediate(r)); };

const PIN = '482915';
const ADMIN = { userId: 'u_admin', isMainAdmin: true, role: 'main_admin', actions: ['dashboard.view', 'payment.record', 'round.close'], pinSet: true };
const OPERATOR = { userId: 'u_op', isMainAdmin: false, role: 'operator', actions: ['dashboard.view'], pinSet: true };
const PAYOUT = { kind: 'payout', id: 'po-1', roundId: 'r_3', roundNumber: 3, cartelaNumber: 7, amountSantim: 1275, status: 'pending', cause: null, createdAt: 'c', paidAt: null };
const REFUND = { kind: 'refund', id: 'rf-1', roundId: 'r_2', roundNumber: 2, cartelaNumber: 9, amountSantim: 1000, status: 'pending', cause: 'round_cancelled', createdAt: 'c', paidAt: null };
const MONEY = {
  settlements: { rounds: 1, poolSantim: 3000, operatorFinalSantim: 450, winnersPoolSantim: 2550 },
  payouts: { pendingCount: 1, pendingSantim: 1275, paidCount: 0, paidSantim: 0 },
  refunds: { pendingCount: 1, pendingSantim: 1000, paidCount: 0, paidSantim: 0 },
  outstandingSantim: 2275, payoutRecords: [PAYOUT], refundRecords: [REFUND],
  rounds: [{ roundId: 'r_3', roundNumber: 3, state: 'won', poolSantim: 3000, operatorFinalSantim: 450, winnersPoolSantim: 2550, winnerCount: 2, perWinnerSantim: 1275 }],
};
const ROUND = { id: 'r_3', roundNumber: 3, state: 'settled', drawMode: 'manual-server', priceSantim: 1000, winnersBp: 8500, operatorBp: 1500, playerLimit: 100, orderCommitment: null, createdAt: 'a', createdBy: 'u_admin', startedAt: 'b', endedAt: 'c', cancelReason: null, version: 9 };

function fakeSession() {
  const ctrl = new AbortController();
  return { snapshot: () => ({ token: 'tok', epoch: 1, signal: ctrl.signal }), isCurrent: () => true, expired() {}, end() {} };
}

function setup(o = {}) {
  const pending = [];
  const sent = [];
  const fetchImpl = (url, init) => new Promise((resolve, reject) => {
    const call = { method: init.method, path: new URL(url).pathname, raw: init.body, body: init.body === undefined ? undefined : JSON.parse(init.body), resolve, reject };
    sent.push(call);
    pending.push(call);
  });
  const api = createApi({ baseUrl: 'http://localhost:4100', session: fakeSession(), fetchImpl });
  const store = createStore();
  store.set({ sessionStatus: 'signed_in', sessionInfo: o.info ?? ADMIN, connection: o.connection ?? 'reconnecting' });
  const said = [];
  let notAllowed = 0;
  let reloads = 0;
  let ids = 0;
  const actions = makeMoneyActions({
    api, store, say: (kind, text) => said.push({ kind, text }), notAllowed: () => { notAllowed += 1; },
    reloadOverview: () => { reloads += 1; return Promise.resolve(); }, newRequestId: () => `req-${String((ids += 1)).padStart(8, '0')}`,
  });
  const take = (method, path) => {
    const i = pending.findIndex((p) => p.method === method && p.path === path);
    assert.ok(i >= 0, `a pending ${method} ${path}`);
    return pending.splice(i, 1)[0];
  };
  const noPin = () => {
    const seen = JSON.stringify(store.get()) + JSON.stringify(said) + sent.map((c) => c.path).join();
    assert.equal(seen.includes(PIN), false, 'the PIN is kept, shown or put in a URL');
  };
  return { store, actions, said, sent, pending, take, noPin, reloads: () => reloads, notAllowed: () => notAllowed };
}

describe('GET /money', () => {
  test('the main admin: one request, kept field by field', async () => {
    const t = setup();
    const p = t.actions.load();
    t.take('GET', '/money').resolve(json(200, MONEY));
    assert.equal(await p, true);
    assert.deepEqual(moneyStateOf(t.store.get()).overview, MONEY);
  });

  test('an operator: nothing is sent and nothing is kept', async () => {
    const t = setup({ info: OPERATOR });
    assert.equal(await t.actions.load(), true);
    assert.equal(t.sent.length, 0);
    assert.equal(moneyStateOf(t.store.get()).overview, null);
  });

  test('a load error is shown; not_operator signs out', async () => {
    const t = setup();
    const p = t.actions.load();
    t.take('GET', '/money').resolve(json(500, { error: 'internal_error', message: 'x' }));
    assert.equal(await p, false);
    assert.notEqual(moneyStateOf(t.store.get()).loadError, null);
    const q = t.actions.load();
    t.take('GET', '/money').resolve(forbidden('not_operator', 'This account is not a physical bingo operator'));
    await q;
    assert.equal(t.notAllowed(), 1);
  });
});

describe('recording paid', () => {
  test('a payout: { clientRequestId, pin } only; 201 is done; the tab and (no live stream) the overview reload; the PIN nowhere else', async () => {
    const t = setup();
    const p = t.actions.pay(PAYOUT, PIN);
    assert.equal(t.store.get().busy[MONEY_WRITE_BUSY], true);
    const c = t.take('POST', '/payouts/po-1/paid');
    assert.equal(c.raw, JSON.stringify({ clientRequestId: 'req-00000001', pin: PIN }));
    c.resolve(json(201, { replay: false, record: { ...PAYOUT, status: 'paid', paidAt: 'p' } }));
    assert.deepEqual(await p, { kind: 'done' });
    assert.deepEqual(t.said, [{ kind: 'success', text: 'Round 3, cartela 7: the payout of 12.75 ETB is recorded as paid.' }]);
    assert.equal(t.reloads(), 1);
    t.take('GET', '/money');
    assert.equal(t.store.get().busy[MONEY_WRITE_BUSY], undefined, 'the lock is released');
    await settle();
    assert.equal(t.sent.length, 2, 'nothing sent again');
    t.noPin();
  });

  test('a refund goes to /refunds/:id/paid; a live stream means no overview reload; a replay is said as one', async () => {
    const t = setup({ connection: 'live' });
    const p = t.actions.pay(REFUND, PIN);
    t.take('POST', '/refunds/rf-1/paid').resolve(json(200, { replay: true, record: { ...REFUND, status: 'paid', paidAt: 'p' } }));
    assert.deepEqual(await p, { kind: 'done' });
    assert.match(t.said[0].text, /refund of 10\.00 ETB is recorded as paid\. \(It had already been recorded\.\)$/);
    assert.equal(t.reloads(), 0);
  });

  test('one write at a time: a second recording while one is out sends nothing', async () => {
    const t = setup();
    const p = t.actions.pay(PAYOUT, PIN);
    assert.deepEqual(await t.actions.pay(REFUND, PIN), { kind: 'busy' });
    assert.deepEqual(await t.actions.close('r_3', 3, PIN), { kind: 'busy' });
    assert.equal(t.sent.length, 1);
    t.take('POST', '/payouts/po-1/paid').resolve(json(201, { replay: false, record: { ...PAYOUT, status: 'paid', paidAt: 'p' } }));
    await p;
  });

  test('the backend refusals: their own words; the next attempt is a new request', async () => {
    for (const [code, words] of [['already_paid', /already recorded as paid/], ['request_id_reused', /already used/], ['round_not_won', /not waiting/]]) {
      const t = setup();
      const p = t.actions.pay(PAYOUT, PIN);
      t.take('POST', '/payouts/po-1/paid').resolve(refuse(new PaymentServiceError(code, 'x')));
      assert.deepEqual(await p, { kind: 'refused' }, code);
      assert.match(t.said[0].text, words, code);
      t.take('GET', '/money');
      const q = t.actions.pay(PAYOUT, PIN);
      assert.equal(t.take('POST', '/payouts/po-1/paid').body.clientRequestId, 'req-00000002', `${code}: a new request`);
      void q;
      t.noPin();
    }
  });

  test('an unknown outcome (5xx) keeps its request id: recording the same record again repeats it; another record gets a new one', async () => {
    const t = setup();
    const p = t.actions.pay(PAYOUT, PIN);
    t.take('POST', '/payouts/po-1/paid').resolve(json(502, { error: 'bad_gateway', message: 'x' }));
    assert.deepEqual(await p, { kind: 'unknown' });
    assert.match(t.said[0].text, /the outcome is not known/);
    assert.match(t.said[0].text, /Nothing is sent again by itself/);
    t.take('GET', '/money');
    await settle();
    assert.equal(t.pending.length, 0, 'nothing sent again by itself');
    const q = t.actions.pay(PAYOUT, PIN);
    const again = t.take('POST', '/payouts/po-1/paid');
    assert.equal(again.body.clientRequestId, 'req-00000001', 'the same request');
    again.resolve(json(200, { replay: true, record: { ...PAYOUT, status: 'paid', paidAt: 'p' } }));
    assert.deepEqual(await q, { kind: 'done' });
    t.take('GET', '/money');
    const r = t.actions.pay(PAYOUT, PIN);
    assert.equal(t.take('POST', '/payouts/po-1/paid').body.clientRequestId, 'req-00000002', 'answered: the next one is new');
    void r;
  });
});

describe('POST /rounds/:id/close', () => {
  test('{ pin } only; done; a payouts_pending refusal is said', async () => {
    const t = setup();
    const p = t.actions.close('r_3', 3, PIN);
    const c = t.take('POST', '/rounds/r_3/close');
    assert.equal(c.raw, JSON.stringify({ pin: PIN }));
    c.resolve(json(201, { replay: false, round: ROUND }));
    assert.deepEqual(await p, { kind: 'done' });
    assert.equal(t.said[0].text, 'Round 3 is closed. The next round can be created.');
    t.take('GET', '/money');
    const q = t.actions.close('r_3', 3, PIN);
    t.take('POST', '/rounds/r_3/close').resolve(refuse(new PaymentServiceError('payouts_pending', 'x')));
    assert.deepEqual(await q, { kind: 'refused' });
    assert.match(t.said[1].text, /^Round 3: Record every payout of the round as paid before closing it/);
    t.noPin();
  });

  test('signed out: nothing is sent', async () => {
    const t = setup();
    t.store.set({ sessionStatus: 'signed_out' });
    assert.deepEqual(await t.actions.close('r_3', 3, PIN), { kind: 'stale' });
    assert.deepEqual(await t.actions.pay(PAYOUT, PIN), { kind: 'stale' });
    assert.equal(await t.actions.load(), false);
    assert.equal(t.sent.length, 0);
  });
});
