// P5-J: recordActions.js. A live round loads nothing; an ended round loads the winners and money (dashboard.view), the payment
// record (main admin only) and the ball order (server-drawn rounds only); a round without an order says why; a failed part is
// said for that part; an answer for details no longer open is dropped; integrity only for the main admin, one check at a time,
// kept when the details close; 403 not_operator signs out; a reset drops everything.
import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { INTEGRITY_BUSY, makeRecordActions, recordStateOf } from '../recordActions.js';
import { createStore } from '../store.js';
import { settle } from './fakeDom.js';

const BACKEND = new URL('../../../physicalbackend/src/', import.meta.url);
const { actionsFor } = await import(new URL('domain/permissions.ts', BACKEND).href);

const err = (status, code, message = code) => Object.assign(new Error(message), { status, code });
const ROUND = (o = {}) => ({ id: 'r_1', state: 'settled', drawMode: 'manual-server', priceSantim: 1000, ...o });
const WIN = { round: { id: 'r_1', roundNumber: 1, state: 'settled' }, decision: 'none', wins: [], settlement: null, payouts: [], refunds: [], reason: null };

function setup(role = 'main_admin', answers = {}) {
  const store = createStore();
  store.set({ sessionStatus: 'signed_in', sessionInfo: { userId: 'u1', isMainAdmin: role === 'main_admin', role, actions: [...actionsFor(role)], pinSet: true } });
  const calls = [];
  const gates = {};
  const answer = (name, ...args) => {
    calls.push([name, ...args.filter((a) => typeof a === 'string')]);
    if (gates[name]) return gates[name].promise;
    const a = answers[name];
    return a instanceof Error ? Promise.reject(a) : Promise.resolve(a ?? { name });
  };
  const api = {
    roundWin: (id) => answer('roundWin', id),
    roundPayments: (id) => answer('roundPayments', id),
    reveal: (id) => answer('reveal', id),
    integrity: () => answer('integrity'),
  };
  let signedOut = 0;
  const actions = makeRecordActions({ api, store, notAllowed: () => { signedOut += 1; } });
  const gate = (name) => {
    let resolve;
    const promise = new Promise((r) => { resolve = r; });
    gates[name] = { promise, resolve };
    return (v) => resolve(v);
  };
  return { store, calls, actions, gate, signedOut: () => signedOut };
}

describe('P5-J: recordActions.js', () => {
  test('a live round loads nothing; an ended round loads its three parts for the main admin', async () => {
    const t = setup('main_admin', { roundWin: WIN });
    assert.equal(await t.actions.load(ROUND({ state: 'drawing' })), 'none');
    assert.deepEqual(t.calls, []);
    assert.equal(recordStateOf(t.store.get()).ended, false);
    assert.equal(await t.actions.load(ROUND()), 'done');
    assert.deepEqual(t.calls, [['roundWin', 'r_1'], ['roundPayments', 'r_1'], ['reveal', 'r_1']]);
    const r = recordStateOf(t.store.get());
    assert.deepEqual([r.roundId, r.ended, r.win, r.payments, r.reveal], ['r_1', true, WIN, { name: 'roundPayments' }, { name: 'reveal' }]);
  });

  test('an operator: no payment record; a manual-keyed round: no reveal request', async () => {
    const t = setup('operator');
    await t.actions.load(ROUND({ drawMode: 'manual-keyed' }));
    assert.deepEqual(t.calls, [['roundWin', 'r_1']]);
    assert.equal(recordStateOf(t.store.get()).payments, null);
  });

  test('no ball order: the backend reason is kept, not an error; another failure is said for its part only', async () => {
    const t = setup('main_admin', { reveal: err(409, 'no_ball_order'), roundPayments: err(500, 'internal', 'boom') });
    await t.actions.load(ROUND({ state: 'cancelled' }));
    const r = recordStateOf(t.store.get());
    assert.equal(r.noReveal, 'no_ball_order');
    assert.deepEqual(r.errors, { win: null, payments: 'The payment record could not be loaded: boom', reveal: null });
    assert.notEqual(r.win, null);
  });

  test('an answer for details that closed is dropped', async () => {
    const t = setup('operator');
    const release = t.gate('roundWin');
    const p = t.actions.load(ROUND());
    t.actions.clear();
    release(WIN);
    assert.equal(await p, 'stale');
    assert.equal(recordStateOf(t.store.get()).win, null);
    assert.equal(recordStateOf(t.store.get()).roundId, null);
  });

  test('403 not_operator signs this account out', async () => {
    const t = setup('operator', { roundWin: err(403, 'not_operator') });
    await t.actions.load(ROUND());
    assert.equal(t.signedOut(), 1);
    assert.equal(recordStateOf(t.store.get()).errors.win, null);
  });

  test('integrity: main admin only, one at a time, kept when the details close; a failure is said', async () => {
    const op = setup('operator');
    assert.equal(await op.actions.checkIntegrity(), 'none');
    assert.deepEqual(op.calls, []);

    const t = setup('main_admin');
    const release = t.gate('integrity');
    const first = t.actions.checkIntegrity();
    assert.equal(t.store.get().busy[INTEGRITY_BUSY], true);
    assert.equal(await t.actions.checkIntegrity(), 'busy');
    release({ checkedAt: 'now' });
    assert.equal(await first, 'done');
    assert.deepEqual(t.calls, [['integrity']]);
    await t.actions.load(ROUND());
    t.actions.clear();
    assert.deepEqual(recordStateOf(t.store.get()).integrity, { checkedAt: 'now' });

    const f = setup('main_admin', { integrity: err(503, 'integrity_unavailable', 'not available') });
    assert.equal(await f.actions.checkIntegrity(), 'failed');
    assert.equal(recordStateOf(f.store.get()).integrityError, 'The integrity checks could not be run: not available');
  });

  test('a reset drops the record and makes a pending answer stale', async () => {
    const t = setup('operator');
    const release = t.gate('roundWin');
    const p = t.actions.load(ROUND());
    t.store.reset();
    release(WIN);
    assert.equal(await p, 'stale');
    await settle();
    assert.equal(recordStateOf(t.store.get()).roundId, null);
  });
});
