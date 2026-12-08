// Stage S3b: the TV window control. It opens exactly /tv/index.html named physical-tv on this origin, never with noopener; a
// window already open is focused, not opened again; a blocked pop-up is reported; a closed window is noticed; and the status
// describes only the browser window, never a confirmed TV connection. The opened window reads the session through its opener.
import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { TV_FEATURES, TV_URL, TV_WINDOW_NAME, WATCH_MS, createTvControl, tvWindowLabel } from '../tvControl.js';
import { createSession } from '../session.js';
import { readOperatorToken } from '../../tv/tvSession.js';

function fakeWindow(answer = () => ({ closed: false, focused: 0, focus() { this.focused += 1; } })) {
  const opens = [];
  return { opens, open: (url, name, features) => { opens.push({ url, name, features }); return answer(); } };
}

function fakeTimers() {
  const timers = new Map();
  let id = 0;
  return {
    timers,
    setTimer: (fn, ms) => { timers.set(++id, { fn, ms }); return id; },
    clearTimer: (i) => { timers.delete(i); },
    tick: () => { for (const t of [...timers.values()]) t.fn(); },
  };
}

describe('TV window control', () => {
  test('opens exactly the TV page on this origin, by name, as a pop-up window, without noopener', () => {
    const win = fakeWindow();
    const states = [];
    const tv = createTvControl({ win, onChange: (s) => states.push(s), ...fakeTimers() });
    assert.equal(tv.status(), 'not_opened');
    assert.equal(tv.open(), 'open');
    assert.deepEqual(win.opens, [{ url: '/tv/index.html', name: 'physical-tv', features: 'popup=yes,width=1280,height=720' }]);
    assert.equal(TV_URL.startsWith('/') && !TV_URL.startsWith('//'), true, 'same origin');
    assert.equal(TV_WINDOW_NAME, 'physical-tv');
    assert.doesNotMatch(TV_FEATURES, /noopener|noreferrer/);
    assert.deepEqual(states, ['open']);
  });

  test('a TV window that is still open is focused, not opened again', () => {
    const w = { closed: false, focused: 0, focus() { this.focused += 1; } };
    const win = fakeWindow(() => w);
    const tv = createTvControl({ win, ...fakeTimers() });
    tv.open();
    tv.open();
    tv.open();
    assert.equal(win.opens.length, 1);
    assert.equal(w.focused, 2);
  });

  test('blocked: window.open answers null or throws', () => {
    for (const answer of [() => null, () => undefined, () => { throw new Error('blocked'); }]) {
      const states = [];
      const tv = createTvControl({ win: fakeWindow(answer), onChange: (s) => states.push(s), ...fakeTimers() });
      assert.equal(tv.open(), 'blocked');
      assert.deepEqual(states, ['blocked']);
    }
  });

  test('a closed TV window is noticed by the watch, which then stops; opening again opens a new window', () => {
    const w = { closed: false, focus() {} };
    const win = fakeWindow(() => w);
    const t = fakeTimers();
    const states = [];
    const tv = createTvControl({ win, onChange: (s) => states.push(s), ...t });
    tv.open();
    assert.equal(t.timers.size, 1);
    assert.equal([...t.timers.values()][0].ms, WATCH_MS);
    t.tick();
    assert.equal(tv.status(), 'open');
    w.closed = true;
    t.tick();
    assert.equal(tv.status(), 'closed');
    assert.equal(t.timers.size, 0, 'the watch stops');
    w.closed = false;
    tv.open();
    assert.equal(win.opens.length, 2);
    assert.deepEqual(states, ['open', 'closed', 'open']);
    tv.dispose();
    assert.equal(t.timers.size, 0);
  });

  test('a window whose state cannot be read counts as closed; check() works without the timer', () => {
    const w = { get closed() { throw new Error('gone'); }, focus() {} };
    const tv = createTvControl({ win: fakeWindow(() => w), ...fakeTimers() });
    tv.open();
    tv.check();
    assert.equal(tv.status(), 'closed');
  });

  test('the labels describe the browser window only, never a confirmed TV connection', () => {
    for (const s of ['not_opened', 'open', 'closed', 'blocked']) {
      const label = tvWindowLabel(s);
      assert.match(label, /^TV window: /);
      assert.doesNotMatch(label, /\bconnected\b|\bonline\b|\bon screen\b|\bshowing\b/i, label);
    }
    assert.match(tvWindowLabel('open'), /the TV page shows its own connection/);
    assert.match(tvWindowLabel('blocked'), /Allow pop-ups/);
  });

  test('the opened window finds the session through its opener (S2), and nothing is sent to it', async () => {
    const dashboardWindow = { closed: false, open: () => tvWindow };
    const tvWindow = { opener: dashboardWindow, closed: false, focus() {} };
    const session = createSession({ adminLoginUrl: 'http://127.0.0.1:4599/api/admin/login', fetchImpl: async () => new Response(JSON.stringify({ token: 'a.b.c' }), { status: 200, headers: { 'Content-Type': 'application/json' } }) });
    session.exposeToTv(dashboardWindow);
    const tv = createTvControl({ win: dashboardWindow, ...fakeTimers() });
    tv.open();
    assert.equal(readOperatorToken(tvWindow), null);
    await session.login('a@b', 'pw');
    assert.equal(readOperatorToken(tvWindow), 'a.b.c');
    assert.deepEqual(Object.keys(tvWindow).sort(), ['closed', 'focus', 'opener'], 'nothing written to the TV window');
  });
});
