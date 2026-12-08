// P5-E: the words of automatic drawing (autoDrawRules.js). Every pause cause the backend can name has its text; an unknown or
// missing cause gets the generic text; the 30 seconds are the backend's HEARTBEAT_GRACE_MS; stopped and all balls drawn have
// their own text; the panel lines follow the round state. Pure functions: no I/O, no timer.
import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { AUTO_TEXT, GRACE_SECONDS, autoPanelText, connectionText, pauseCauseText, schedulerText } from '../autoDrawRules.js';

const BACKEND = new URL('../../../physicalbackend/src/', import.meta.url);
const { HEARTBEAT_GRACE_MS } = await import(new URL('services/autoDrawHeartbeats.ts', BACKEND).href);
const roundsSource = readFileSync(new URL('routes/rounds.ts', BACKEND), 'utf8');
const BACKEND_CAUSES = /export type PauseCause = ([^;]+);/.exec(roundsSource)[1].split('|').map((x) => x.trim().replace(/'/g, ''));

const block = (o = {}) => ({ state: 'running', reason: null, pauseCause: null, intervalMs: 4000, graceMs: HEARTBEAT_GRACE_MS, ...o });

describe('automatic drawing texts', () => {
  test('AD1: the cause texts, word for word', () => {
    assert.equal(pauseCauseText('auto_heartbeat_lost'), 'Paused automatically: no operator dashboard was connected for 30 seconds.');
    assert.equal(pauseCauseText('auto_late_tick'), 'Paused automatically: the server timer was delayed.');
    assert.equal(pauseCauseText('auto_slow_draw'), 'Paused automatically: a ball took too long to record.');
    assert.equal(pauseCauseText('auto_draw_failed'), 'Paused automatically: a ball could not be drawn.');
    assert.equal(pauseCauseText('restart'), 'Paused: the server restarted.');
    assert.equal(pauseCauseText('operator'), 'Paused by an operator.');
  });

  test('AD2: every cause the backend can name (PauseCause in src/routes/rounds.ts) has its own text', () => {
    assert.deepEqual(BACKEND_CAUSES.sort(), ['auto_draw_failed', 'auto_heartbeat_lost', 'auto_late_tick', 'auto_slow_draw', 'operator', 'restart']);
    const texts = BACKEND_CAUSES.map(pauseCauseText);
    for (const t of texts) assert.notEqual(t, AUTO_TEXT.pausedUnknown);
    assert.equal(new Set(texts).size, texts.length, 'no two causes share a text');
  });

  test('AD3: stopped: pause and resume', () => {
    assert.equal(schedulerText('stopped'), 'Automatic drawing stopped: pause and resume.');
    assert.equal(AUTO_TEXT.stopped, 'Automatic drawing stopped: pause and resume.');
  });

  test('AD4: all balls drawn', () => {
    assert.equal(schedulerText('all_balls_drawn'), 'All 75 balls drawn.');
    for (const s of ['running', 'idle', undefined, null, 'x']) assert.equal(schedulerText(s), AUTO_TEXT.drawing, String(s));
  });

  test('AD5: the connection-lost text names the 30 s, which are the backend HEARTBEAT_GRACE_MS', () => {
    assert.equal(HEARTBEAT_GRACE_MS, 30_000);
    assert.equal(GRACE_SECONDS * 1000, HEARTBEAT_GRACE_MS);
    assert.equal(connectionText('lost'), 'Connection lost: the round pauses 30 s after the last heartbeat');
    assert.equal(connectionText('connected'), 'Connected');
    assert.equal(connectionText('connecting'), 'Connecting…');
    for (const v of [null, undefined, '', 'other']) assert.equal(connectionText(v), '');
  });

  test('AD6: an unknown or missing cause gets the generic text, never a raw code', () => {
    for (const c of ['auto_something_new', 'toString', '__proto__', 'constructor', '', null, undefined, 7, {}]) assert.equal(pauseCauseText(c), 'Paused. The reason is not known.', String(c));
  });

  test('AD7: the interval line: every N s once known; before the start it is fixed later; while reading it says so', () => {
    assert.equal(autoPanelText({ roundState: 'drawing', connection: 'connected', block: block(), current: true }).interval, 'The server draws a ball every 4 s.');
    assert.equal(autoPanelText({ roundState: 'drawing', connection: 'connected', block: block({ intervalMs: 2500 }), current: true }).interval, 'The server draws a ball every 2.5 s.');
    assert.equal(autoPanelText({ roundState: 'selling', connection: null, block: null, current: false }).interval, 'The interval is fixed when the round starts.');
    assert.equal(autoPanelText({ roundState: 'drawing', connection: 'connecting', block: null, current: false }).interval, 'Reading the interval…');
  });

  test('AD8: drawing: the scheduler state and the connection', () => {
    assert.deepEqual(autoPanelText({ roundState: 'drawing', connection: 'connected', block: block(), current: true }), { interval: 'The server draws a ball every 4 s.', status: 'The server is drawing the balls.', connection: 'Connected' });
    assert.equal(autoPanelText({ roundState: 'drawing', connection: 'lost', block: block(), current: true }).connection, AUTO_TEXT.lost);
    assert.equal(autoPanelText({ roundState: 'drawing', connection: 'connected', block: block({ state: 'stopped' }), current: true }).status, AUTO_TEXT.stopped);
    assert.equal(autoPanelText({ roundState: 'drawing', connection: 'connected', block: block({ state: 'all_balls_drawn' }), current: true }).status, AUTO_TEXT.allDrawn);
  });

  test('AD9: paused: the cause only from a block read for this version of the round; no connection line', () => {
    const p = autoPanelText({ roundState: 'paused', connection: null, block: block({ state: 'idle', pauseCause: 'restart' }), current: true });
    assert.deepEqual(p, { interval: 'The server draws a ball every 4 s.', status: 'Paused: the server restarted.', connection: '' });
    assert.equal(autoPanelText({ roundState: 'paused', connection: null, block: block({ pauseCause: 'restart' }), current: false }).status, 'Paused. Reading the reason…', 'an older block: no cause');
    assert.equal(autoPanelText({ roundState: 'paused', connection: 'connected', block: null, current: false }).connection, '');
    assert.equal(autoPanelText({ roundState: 'paused', connection: null, block: block({ pauseCause: null }), current: true }).status, AUTO_TEXT.pausedUnknown);
  });

  test('AD10: pure: no import but rules.js, no timer, no request, no storage; the interval key is not named', () => {
    const src = readFileSync(new URL('../autoDrawRules.js', import.meta.url), 'utf8');
    assert.match(src, /^\/\/ @ts-check\n/);
    assert.equal(src.includes('\r'), false);
    const c = src.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:'"`\\])\/\/[^\n]*/g, '$1');
    assert.deepEqual(c.match(/^import .*$/gm), ["import { formatSeconds } from './rules.js';"]);
    assert.doesNotMatch(c, /setTimeout|setInterval|requestAnimationFrame|\bfetch\(|Worker|postMessage|localStorage|sessionStorage|auto_draw_interval|'auto'/);
    assert.deepEqual(autoPanelText({ roundState: 'selling', connection: null, block: null, current: false }), { interval: AUTO_TEXT.noIntervalYet, status: AUTO_TEXT.selling, connection: '' });
    for (const s of ['won', 'settled', 'cancelled']) assert.deepEqual(autoPanelText({ roundState: s, connection: null, block: null, current: false }).status, '');
  });
});
