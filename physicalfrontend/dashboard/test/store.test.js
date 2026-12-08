// Stage S3a: the dashboard state. Plain data replaced on every change; subscribers run after each one and a failing one does not
// stop the others; only the newest load of a key is applied; a reset (sign-out, expiry, another sign-in) makes every
// outstanding load stale; and the state never holds a token, password or PIN.
import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { MESSAGE_LIMIT, createStore, initialState, withBusy, withMessage, withoutMessages } from '../store.js';

describe('dashboard store', () => {
  test('the initial state is signed out, empty, and has no place for a secret', () => {
    const s = initialState();
    assert.equal(s.sessionStatus, 'signed_out');
    assert.equal(s.connection, 'no_session');
    assert.equal(s.tvWindow, 'not_opened');
    assert.deepEqual(s.busy, {});
    assert.deepEqual(s.messages, []);
    assert.equal(Object.keys(s).some((k) => /token|password|pin(?!g)|secret/i.test(k) && k !== 'pinSet'), false);
    assert.notEqual(initialState(), initialState(), 'a fresh object each time');
  });

  test('set and update replace the state and notify every subscriber; unsubscribe stops it; a failing one does not stop others', () => {
    const store = createStore();
    const seen = [];
    store.subscribe(() => { throw new Error('broken view'); });
    const off = store.subscribe((s) => seen.push(s.cartelaFilter));
    const before = store.get();
    store.set({ cartelaFilter: '7' });
    assert.notEqual(store.get(), before);
    assert.equal(before.cartelaFilter, '', 'the old state is not mutated');
    store.update((s) => ({ ...s, cartelaFilter: s.cartelaFilter + '0' }));
    off();
    store.set({ cartelaFilter: 'x' });
    assert.deepEqual(seen, ['7', '70']);
  });

  test('pure helpers: busy flags, the newest messages only, clearing messages', () => {
    let s = initialState();
    s = withBusy(s, 'draw', true);
    s = withBusy(s, 'sell', true);
    s = withBusy(s, 'draw', false);
    assert.deepEqual(s.busy, { sell: true });
    for (let i = 0; i < MESSAGE_LIMIT + 3; i += 1) s = withMessage(s, 'info', `m${i}`);
    assert.equal(s.messages.length, MESSAGE_LIMIT);
    assert.equal(s.messages.at(-1).text, `m${MESSAGE_LIMIT + 2}`);
    assert.deepEqual(withoutMessages(s).messages, []);
    assert.equal(withMessage(s, 'error', /** @type {any} */ ({ toString: () => '<b>x</b>' })).messages.at(-1).text, '<b>x</b>', 'text, as text');
  });

  test('stale loads: an older answer that arrives last is dropped', () => {
    const store = createStore();
    const first = store.begin('overview');
    const second = store.begin('overview');
    assert.equal(store.commit(second, { overview: 'new' }), true);
    assert.equal(store.commit(first, { overview: 'old' }), false);
    assert.equal(store.get().overview, 'new');
    const other = store.begin('sales');
    assert.equal(store.isLatest(other), true, 'keys are independent');
  });

  test('stale loads: after a reset (sign-out, expiry, another account) no outstanding answer lands', () => {
    const store = createStore();
    store.set({ sessionStatus: 'signed_in', sales: ['old account sale'] });
    const t = store.begin('sales');
    store.reset();
    assert.equal(store.get().sales, null);
    assert.equal(store.commit(t, { sales: ['late'] }), false);
    assert.equal(store.get().sales, null);
    const fresh = store.begin('sales');
    assert.equal(fresh.n, 1);
    assert.equal(store.commit(fresh, { sales: ['new'] }), true);
  });
});
