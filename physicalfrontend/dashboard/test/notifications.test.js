// Redesign UI-2: the notification history (notifications.js) on its own. Newest first, at most 50; the unread count; Clear all;
// the copy in the tab's session storage (exactly type, message and time per record, under one key) that a new page reads back,
// so the history survives a refresh; anything malformed read back is dropped; a browser that refuses storage still works; the
// one success timer (5 seconds, cancellable); the Addis Ababa time format; the history keeps a safe version of each message (no
// raw operator id or cartela code; payment day counts stay).
import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { HISTORY_LIMIT, MASKED_CODE, MASKED_ID, STORAGE_KEY, SUCCESS_MS, createNotificationCenter, formatNoticeTime, historyText, parseHistory } from '../notifications.js';

function fakeStorage(init = {}) {
  const m = new Map(Object.entries(init));
  const keys = new Set();
  return {
    m,
    keys,
    getItem: (k) => { keys.add(k); return m.has(k) ? m.get(k) : null; },
    setItem: (k, v) => { keys.add(k); m.set(k, String(v)); },
    removeItem: (k) => { keys.add(k); m.delete(k); },
  };
}
function fakeTimers() {
  let n = 0;
  const pending = new Map();
  return {
    pending,
    set: (fn, ms) => { n += 1; pending.set(n, { fn, ms }); return n; },
    clear: (id) => { pending.delete(id); },
    /** Runs every pending timer of ms, as if that much time had passed. */
    elapse(ms) {
      for (const [id, t] of [...pending]) if (t.ms <= ms) { pending.delete(id); t.fn(); }
    },
  };
}
const T0 = Date.UTC(2026, 11, 3, 7, 59, 30); // 03 Dec 2026, 10:59 in Addis Ababa

describe('notification history', () => {
  test('newest first; each record is exactly type, message and time; at most 50', () => {
    let t = T0;
    const c = createNotificationCenter({ now: () => t });
    c.record('success', 'one');
    t += 1000;
    c.record('error', 'two');
    assert.deepEqual(c.list(), [{ type: 'error', message: 'two', time: T0 + 1000 }, { type: 'success', message: 'one', time: T0 }]);
    for (let i = 0; i < 60; i += 1) c.record('info', `m${i}`);
    assert.equal(c.list().length, HISTORY_LIMIT);
    assert.equal(HISTORY_LIMIT, 50);
    assert.equal(c.list()[0].message, 'm59');
    assert.equal(c.list().at(-1).message, 'm10', 'the oldest beyond 50 are dropped');
    for (const r of c.list()) assert.deepEqual(Object.keys(r).sort(), ['message', 'time', 'type']);
  });

  test('the four types are kept; anything else is recorded as information; the text is text', () => {
    const c = createNotificationCenter({ now: () => T0 });
    for (const k of ['success', 'error', 'warning', 'info']) c.record(k, k);
    c.record(/** @type {any} */ ('alert'), 'odd');
    c.record('info', /** @type {any} */ ({ toString: () => '<b>x</b>' }));
    assert.deepEqual(c.list().map((r) => r.type), ['info', 'info', 'info', 'warning', 'error', 'success']);
    assert.equal(c.list()[0].message, '<b>x</b>');
  });

  test('unread: counted while the panel is closed, zero when it opens, not counted while it is open; Clear all empties both', () => {
    const c = createNotificationCenter({ now: () => T0 });
    let changes = 0;
    c.subscribe(() => { changes += 1; });
    c.record('info', 'a');
    c.record('error', 'b');
    assert.equal(c.unread(), 2);
    c.setOpen(true);
    assert.equal(c.unread(), 0);
    assert.equal(c.isOpen(), true);
    c.record('success', 'c');
    assert.equal(c.unread(), 0, 'seen as it arrives');
    c.setOpen(false);
    c.record('warning', 'd');
    assert.equal(c.unread(), 1);
    c.clear();
    assert.deepEqual([c.list().length, c.unread()], [0, 0]);
    assert.ok(changes >= 6, 'every change is told to the view');
  });

  test('persistence: one key in session storage, exactly the three fields; a new page (refresh) reads the history back', () => {
    const storage = fakeStorage();
    const win = { sessionStorage: storage };
    const a = createNotificationCenter({ win, now: () => T0 });
    a.record('success', 'Sold cartela 7.');
    a.record('error', 'Overview: boom');
    assert.deepEqual([...storage.keys], [STORAGE_KEY]);
    assert.deepEqual([...storage.m.keys()], [STORAGE_KEY]);
    assert.deepEqual(JSON.parse(storage.m.get(STORAGE_KEY)), [{ type: 'error', message: 'Overview: boom', time: T0 }, { type: 'success', message: 'Sold cartela 7.', time: T0 }]);
    const b = createNotificationCenter({ win, now: () => T0 }); // the page after a refresh
    assert.deepEqual(b.list(), a.list());
    assert.equal(b.unread(), 0, 'the unread count is not stored: a refresh starts at zero');
    b.clear();
    assert.equal(storage.m.has(STORAGE_KEY), false, 'Clear all removes the stored copy');
    assert.deepEqual(createNotificationCenter({ win }).list(), []);
  });

  test('read back: anything that is not a list of exact records is dropped', () => {
    const ok = { type: 'info', message: 'x', time: T0 };
    assert.deepEqual(parseHistory(JSON.stringify([ok])), [ok]);
    for (const raw of [null, undefined, '', 'not json', '{}', '"x"', '5']) assert.deepEqual(parseHistory(raw), [], String(raw));
    const bad = [
      { ...ok, type: 'alert' }, { ...ok, message: 5 }, { ...ok, time: 'now' }, { ...ok, time: Infinity }, { ...ok, token: 'abc' },
      { type: 'info', message: 'x' }, null, [], 'x', { ...ok, message: 'y'.repeat(2001) },
    ];
    assert.deepEqual(parseHistory(JSON.stringify([...bad, ok])), [ok], 'extra fields such as a token are refused, not kept');
    assert.equal(parseHistory(JSON.stringify(Array(80).fill(ok))).length, 50);
  });

  test('a browser that refuses storage: the history works in memory and nothing throws', () => {
    const refusing = { get sessionStorage() { throw new Error('SecurityError'); } };
    const full = { sessionStorage: { getItem: () => { throw new Error('x'); }, setItem: () => { throw new Error('QuotaExceeded'); }, removeItem: () => { throw new Error('x'); } } };
    for (const win of [refusing, full, {}, null, undefined]) {
      const c = createNotificationCenter({ win, now: () => T0 });
      c.record('info', 'kept in memory');
      assert.equal(c.list().length, 1);
      c.clear();
      assert.equal(c.list().length, 0);
    }
  });

  test('the success timer: 5 seconds, runs once, and every pending one is cancelled together', () => {
    const timers = fakeTimers();
    const c = createNotificationCenter({ setTimer: timers.set, clearTimer: timers.clear });
    const fired = [];
    c.autoClose(() => fired.push('a'));
    c.autoClose(() => fired.push('b'));
    assert.equal(SUCCESS_MS, 5000);
    assert.deepEqual([...timers.pending.values()].map((t) => t.ms), [5000, 5000]);
    assert.equal(c.pendingTimers(), 2);
    timers.elapse(4999);
    assert.deepEqual(fired, [], 'not before five seconds');
    timers.elapse(5000);
    assert.deepEqual(fired, ['a', 'b']);
    assert.equal(c.pendingTimers(), 0);
    c.autoClose(() => fired.push('c'));
    c.cancelTimers();
    assert.equal(timers.pending.size, 0);
    timers.elapse(5000);
    assert.deepEqual(fired, ['a', 'b']);
  });

  test('the safe version: cartela codes and the named operator ids are masked as whole tokens; day counts and numbers stay', () => {
    assert.equal(MASKED_CODE, '[cartela code]');
    assert.equal(MASKED_ID, '[operator id]');
    assert.equal(historyText('Sold cartela PB-007-3 (number 7) in round 3.'), 'Sold cartela [cartela code] (number 7) in round 3.');
    assert.equal(historyText('Already recorded: cartela pb-012-4 (number 12).'), 'Already recorded: cartela [cartela code] (number 12).', 'any case');
    assert.equal(historyText('Not sent: PB-007-3 and PB-400-9.'), 'Not sent: [cartela code] and [cartela code].');
    assert.equal(historyText('u1 added as an operator.', ['u1']), '[operator id] added as an operator.');
    assert.equal(historyText('Check with u1: u12 and xu1 and u1-b stay; u1.', ['u1']), 'Check with [operator id]: u12 and xu1 and u1-b stay; [operator id].', 'whole tokens only');
    assert.equal(historyText('a.b and axb', ['a.b']), '[operator id] and axb', 'the id is a literal, never a pattern');
    assert.equal(historyText('Payment request sent: 30 days, waiting for the main admin.'), 'Payment request sent: 30 days, waiting for the main admin.');
    assert.equal(historyText('Registered 3 cartelas: 1-3.'), 'Registered 3 cartelas: 1-3.');
    assert.equal(historyText('x', ['', /** @type {any} */ (5)]), 'x', 'empty or odd mask values are ignored');
  });

  test('recorded, stored and read back in the safe version only', () => {
    const storage = fakeStorage({ [STORAGE_KEY]: JSON.stringify([{ type: 'success', message: 'Sold cartela PB-001-5 (number 1).', time: T0 }]) });
    const win = { sessionStorage: storage };
    const c = createNotificationCenter({ win, now: () => T0 });
    assert.equal(c.list()[0].message, 'Sold cartela [cartela code] (number 1).', 'a copy written before masking is masked when read');
    c.record('success', 'u_new7 added as an operator.', ['u_new7']);
    c.record('success', 'Sold cartela PB-012-4 (number 12) in round 3.');
    const raw = storage.m.get(STORAGE_KEY);
    assert.equal(/u_new7|PB-\d/i.test(raw), false, raw);
    assert.deepEqual(c.list().slice(0, 2).map((r) => r.message), ['Sold cartela [cartela code] (number 12) in round 3.', '[operator id] added as an operator.']);
  });

  test('time: "03 Dec 2026, 10:59\" in Addis Ababa (UTC+3); "—" when missing or not a time', () => {
    assert.equal(formatNoticeTime(T0), '03 Dec 2026, 10:59');
    assert.equal(formatNoticeTime(Date.UTC(2026, 0, 1, 21, 5)), '02 Jan 2026, 00:05', 'past midnight in Addis Ababa');
    assert.equal(formatNoticeTime(Date.UTC(2026, 8, 9, 0, 0)), '09 Sep 2026, 03:00');
    for (const v of [undefined, null, NaN, Infinity, '2026-12-03', 8.64e15 + 1]) assert.equal(formatNoticeTime(v), '—', String(v));
  });
});
