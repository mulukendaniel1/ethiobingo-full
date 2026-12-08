// P5-E: the heartbeat worker (heartbeatWorker.js), run as written in an empty node:vm context (test/fakeWorker.js runWorker):
// 'beat' every 5000 ms (the backend's HEARTBEAT_EVERY_MS), no request, no import and no token, only 'stop' accepted, and 'stop'
// ends the timer.
import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { runWorker } from './fakeWorker.js';

const BACKEND = new URL('../../../physicalbackend/src/', import.meta.url);
const { HEARTBEAT_EVERY_MS } = await import(new URL('services/autoDrawHeartbeats.ts', BACKEND).href);

const code = (src) => src.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:'"`\\])\/\/[^\n]*/g, '$1');

describe('the heartbeat worker', () => {
  test('AK1: one interval of 5000 ms (the backend HEARTBEAT_EVERY_MS); each one posts exactly one beat', () => {
    assert.equal(HEARTBEAT_EVERY_MS, 5000);
    const w = runWorker();
    assert.equal(w.timers.size, 1, 'one interval');
    assert.equal([...w.timers.values()][0].ms, HEARTBEAT_EVERY_MS);
    assert.deepEqual(w.posted, [], 'nothing before the first interval');
    w.advance(4999);
    assert.deepEqual(w.posted, []);
    w.advance(1);
    assert.deepEqual(w.posted, ['beat']);
    w.advance(10 * 60 * 1000); // a page hidden for ten minutes: the worker's clock is not slowed
    assert.equal(w.posted.length, 1 + 120);
    assert.ok(w.posted.every((m) => m === 'beat'));
  });

  test('AK2: no request, no import, no storage and no token: the worker only posts the word beat', () => {
    const w = runWorker(); // in a context with nothing but self and the two timer functions: a fetch would throw
    const c = code(w.source);
    assert.match(w.source, /^\/\/ @ts-check\n/);
    assert.equal(w.source.includes('\r'), false, 'LF only');
    assert.doesNotMatch(c, /\bfetch\b|XMLHttpRequest|EventSource|WebSocket|sendBeacon|importScripts|\bimport\b|\brequire\(/);
    assert.doesNotMatch(c, /token|Bearer|Authorization|localStorage|sessionStorage|indexedDB|caches|cookie/i);
    assert.doesNotMatch(c, /setTimeout|requestAnimationFrame|onmessage|\.on[a-z]+\s*=(?!=)/);
    assert.deepEqual(c.match(/postMessage\([^)]*\)/g), ["postMessage('beat')"], 'one message, a constant word');
    assert.equal((c.match(/setInterval\(/g) ?? []).length, 1);
    w.advance(5000);
    assert.deepEqual(w.posted, ['beat']);
  });

  test("AK3: only 'stop' is accepted: any other message changes nothing", () => {
    const w = runWorker();
    assert.deepEqual(w.listeners.map((l) => l.type), ['message'], 'one message listener');
    for (const m of ['STOP', 'stop ', 'beat', '', null, undefined, 1, { stop: true }, ['stop'], 'Bearer x']) w.message(m);
    assert.equal(w.timers.size, 1, 'still running');
    w.advance(5000);
    assert.deepEqual(w.posted, ['beat']);
  });

  test("AK4: 'stop' clears the interval: no beat after it", () => {
    const w = runWorker();
    w.advance(5000);
    w.message('stop');
    assert.equal(w.timers.size, 0);
    w.advance(60_000);
    assert.deepEqual(w.posted, ['beat']);
    w.message('stop'); // a second stop is harmless
    assert.equal(w.timers.size, 0);
  });
});
