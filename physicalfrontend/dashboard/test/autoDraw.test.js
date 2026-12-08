// P5-E: the automatic drawing controller (autoDraw.js) against a controllable fake api and fake workers (test/fakeWorker.js).
// It runs one worker only while signed in with draw.auto and a live auto round in drawing; each beat sends at most one heartbeat;
// it reads each answer as the plan says (200 shown, 409 and 404 stop it and read the round once, 401 stops it, 429 is ignored, no
// answer is Connection lost); it stops on sign-out, pagehide, a round change and a pause; the worker never gets anything.
// T5.1: one status read waiting at most, whichever path asks (no second read when the board reload beats the read after a 409);
// a failed read is read again by one retry timer (5 s doubled up to 60 s, a fake timer driven by the test), even with a quiet
// board, and the timer is cancelled by a stop, a sign-out, a round change or a manual round, and at once by a new version (T5.1c).
import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { initialState } from '../store.js';
import { createAutoDrawControl, STATUS_RETRY_FIRST_MS, STATUS_RETRY_MAX_MS } from '../autoDraw.js';
import { fakeWorkers } from './fakeWorker.js';

const BACKEND = new URL('../../../physicalbackend/src/', import.meta.url);
const { actionsFor } = await import(new URL('domain/permissions.ts', BACKEND).href);
const OPERATOR = [...actionsFor('operator')];

const settle = async (n = 10) => { for (let i = 0; i < n; i += 1) await new Promise((r) => setImmediate(r)); };
const apiErr = (status, code) => Object.assign(new Error(`server says ${code}`), { status, code, details: {} });

const ROUND = (o = {}) => ({ id: 'r_1', roundNumber: 1, state: 'drawing', drawMode: 'auto', priceSantim: 1000, winnersBp: 8000, operatorBp: 1000, playerLimit: 100, orderCommitment: 'a'.repeat(64), createdAt: 'x', createdBy: 'u1', startedAt: 'x', endedAt: null, cancelReason: null, version: 2, ...o });
const BLOCK = (o = {}) => ({ state: 'running', reason: null, pauseCause: null, intervalMs: 4000, graceMs: 30000, ...o });
const S = (round, o = {}) => ({
  ...initialState(),
  sessionStatus: 'signed_in',
  sessionInfo: { userId: 'u1', isMainAdmin: false, role: 'operator', actions: OPERATOR, pinSet: true },
  overview: round === null ? { overview: { liveRound: null }, lastFive: [] } : { overview: { liveRound: { round, drawCount: 0, remaining: 75, lastDraw: null, saleCount: 1, playerCount: 1, poolSantim: 1000 } }, lastFive: [] },
  ...o,
});

/** Every api call stays pending until the test answers it. */
function setup() {
  const pending = [];
  const calls = { autoHeartbeat: 0, roundStatus: 0 }; // every call made, answered or not
  let clock = 0;
  let timers = []; // the fake retry timer: { at, ms, fn, id }
  let nextId = 1;
  const timer = {
    set: (fn, ms) => { const id = nextId; nextId += 1; timers.push({ at: clock + ms, ms, fn, id }); return id; },
    clear: (id) => { timers = timers.filter((x) => x.id !== id); },
  };
  /** Moves the clock on, firing each timer that falls due, in order. */
  const advance = (ms) => {
    const end = clock + ms;
    for (;;) {
      const due = timers.filter((x) => x.at <= end).sort((a, b) => a.at - b.at)[0];
      if (due === undefined) break;
      timers = timers.filter((x) => x !== due);
      clock = due.at;
      due.fn();
    }
    clock = end;
  };
  const api = {
    autoHeartbeat: (...args) => { calls.autoHeartbeat += 1; return new Promise((resolve, reject) => pending.push({ m: 'autoHeartbeat', args, resolve, reject })); },
    roundStatus: (...args) => { calls.roundStatus += 1; return new Promise((resolve, reject) => pending.push({ m: 'roundStatus', args, resolve, reject })); },
  };
  const take = (m) => {
    const i = pending.findIndex((p) => p.m === m);
    assert.ok(i >= 0, `a pending ${m} call`);
    return pending.splice(i, 1)[0];
  };
  const workers = fakeWorkers();
  let changes = 0;
  let reloads = 0;
  const c = createAutoDrawControl({ api, createWorker: workers.createWorker, onChange: () => { changes += 1; }, reloadOverview: async () => { reloads += 1; }, timer });
  return { c, api, pending, take, workers, count: (m) => pending.filter((p) => p.m === m).length, calls: (m) => calls[m], advance, timers: () => timers.map((x) => x.ms), changes: () => changes, reloads: () => reloads };
}
/** Answers the status read the controller makes for a drawing round. */
const answerStatus = (t, round = ROUND(), block = BLOCK()) => t.take('roundStatus').resolve({ round, autoDraw: block });

describe('when the worker runs', () => {
  test('AW1: no worker unless signed in, with draw.auto, and a live auto round in drawing', () => {
    const t = setup();
    t.c.sync({ ...initialState() });
    t.c.sync(S(ROUND(), { sessionStatus: 'signing_in' }));
    t.c.sync(S(null));
    for (const mode of ['manual-server', 'manual-keyed']) t.c.sync(S(ROUND({ drawMode: mode })));
    for (const state of ['selling', 'paused', 'won', 'cancelled']) t.c.sync(S(ROUND({ state })));
    t.c.sync(S(ROUND(), { sessionInfo: { userId: 'u1', isMainAdmin: false, role: 'operator', actions: OPERATOR.filter((a) => a !== 'draw.auto'), pinSet: true } }));
    assert.equal(t.workers.made.length, 0);
    assert.equal(t.count('autoHeartbeat'), 0);
    assert.ok(OPERATOR.includes('draw.auto'), 'an operator has draw.auto (backend actionsFor)');
  });

  test('AW2: a drawing auto round: exactly one worker, whatever the number of updates; the round is read once for its interval', async () => {
    const t = setup();
    for (let i = 0; i < 5; i += 1) t.c.sync(S(ROUND()));
    assert.equal(t.workers.made.length, 1);
    assert.equal(t.workers.running().length, 1);
    assert.equal(t.c.view().connection, 'connecting');
    assert.equal(t.count('roundStatus'), 1, 'one status read per version');
    assert.deepEqual(t.take('roundStatus').args, ['r_1', {}]);
    t.c.sync(S(ROUND()));
    assert.equal(t.count('roundStatus'), 0, 'not read again for the same version');
  });
});

describe('beats and heartbeats', () => {
  test('AW3: a beat sends one heartbeat for the live round; a beat while one is waiting sends nothing', async () => {
    const t = setup();
    t.c.sync(S(ROUND()));
    answerStatus(t);
    t.workers.beat();
    assert.equal(t.count('autoHeartbeat'), 1);
    assert.deepEqual(t.pending.find((p) => p.m === 'autoHeartbeat').args, ['r_1', {}]);
    t.workers.beat();
    t.workers.beat();
    assert.equal(t.count('autoHeartbeat'), 1, 'at most one heartbeat waiting');
    t.take('autoHeartbeat').resolve({ autoDraw: BLOCK() });
    await settle();
    t.workers.beat();
    assert.equal(t.count('autoHeartbeat'), 1, 'the next beat sends the next one');
  });

  test('AW4: 200: Connected, and the scheduler state of the answer is shown', async () => {
    const t = setup();
    t.c.sync(S(ROUND()));
    t.workers.beat();
    t.take('autoHeartbeat').resolve({ autoDraw: BLOCK({ state: 'stopped', reason: 'pause_failed' }) });
    await settle();
    assert.equal(t.c.view().connection, 'connected');
    assert.equal(t.c.view().block.state, 'stopped');
    assert.equal(t.c.view().blockVersion, 2);
    assert.ok(t.changes() >= 2);
  });

  test('AW5: 409: the worker stops, the round is read once, the board reloads, and the same version never starts again', async () => {
    const t = setup();
    t.c.sync(S(ROUND()));
    answerStatus(t);
    await settle();
    t.workers.beat();
    t.take('autoHeartbeat').reject(apiErr(409, 'round_not_drawing'));
    await settle();
    assert.equal(t.workers.running().length, 0);
    assert.equal(t.c.view().connection, null);
    assert.equal(t.count('roundStatus'), 1, 'one read of the round');
    assert.equal(t.reloads(), 1);
    t.take('roundStatus').resolve({ round: ROUND({ state: 'paused', version: 3 }), autoDraw: BLOCK({ state: 'idle', pauseCause: 'auto_heartbeat_lost' }) });
    await settle();
    assert.equal(t.c.view().block.pauseCause, 'auto_heartbeat_lost');
    t.c.sync(S(ROUND())); // the board still shows the old drawing version until it reloads
    assert.equal(t.workers.made.length, 1, 'no new worker for the refused version');
    t.c.sync(S(ROUND({ state: 'paused', version: 3 })));
    assert.equal(t.count('roundStatus'), 0, 'the paused version was already read');
    t.c.sync(S(ROUND({ version: 4 }))); // resumed: a new version
    assert.equal(t.workers.running().length, 1);
    assert.equal(t.workers.made.length, 2);
  });

  test('AW6: 404: the same as 409 (the round is gone)', async () => {
    const t = setup();
    t.c.sync(S(ROUND()));
    answerStatus(t);
    t.workers.beat();
    t.take('autoHeartbeat').reject(apiErr(404, 'round_not_found'));
    await settle();
    assert.equal(t.workers.running().length, 0);
    assert.equal(t.count('roundStatus'), 1);
    assert.equal(t.reloads(), 1);
    t.workers.made[0].beat(); // a late beat of the terminated worker
    assert.equal(t.count('autoHeartbeat'), 0);
  });

  test('AW7: 401: the worker stops and nothing more is sent (api.js has already signed out)', async () => {
    const t = setup();
    t.c.sync(S(ROUND()));
    answerStatus(t);
    t.workers.beat();
    t.take('autoHeartbeat').reject(apiErr(401, 'session_ended'));
    await settle();
    assert.equal(t.workers.running().length, 0);
    assert.equal(t.count('roundStatus'), 0, 'no read');
    assert.equal(t.reloads(), 0);
  });

  test('AW8: 429 is ignored: the worker keeps beating and the connection text is unchanged', async () => {
    const t = setup();
    t.c.sync(S(ROUND()));
    answerStatus(t);
    t.workers.beat();
    t.take('autoHeartbeat').resolve({ autoDraw: BLOCK() });
    await settle();
    t.workers.beat();
    t.take('autoHeartbeat').reject(apiErr(429, 'too_many_heartbeats'));
    await settle();
    assert.equal(t.c.view().connection, 'connected');
    assert.equal(t.workers.running().length, 1);
    t.workers.beat();
    assert.equal(t.count('autoHeartbeat'), 1);
  });

  test('AW9: no answer (network, timeout, server error): Connection lost, the beats go on, and a 200 connects again', async () => {
    const t = setup();
    t.c.sync(S(ROUND()));
    answerStatus(t);
    for (const [status, code] of [[0, 'network'], [0, 'timeout'], [503, 'unavailable'], [500, 'server_error']]) {
      t.workers.beat();
      t.take('autoHeartbeat').reject(apiErr(status, code));
      await settle();
      assert.equal(t.c.view().connection, 'lost', code);
      assert.equal(t.workers.running().length, 1, code);
    }
    t.workers.beat();
    t.take('autoHeartbeat').resolve({ autoDraw: BLOCK() });
    await settle();
    assert.equal(t.c.view().connection, 'connected');
  });
});

describe('stopping', () => {
  test('AW10: stop() (sign-out, pagehide) terminates at once; a late answer shows nothing; nothing starts until allow()', async () => {
    const t = setup();
    t.c.sync(S(ROUND()));
    answerStatus(t);
    t.workers.beat();
    t.c.stop();
    assert.equal(t.workers.running().length, 0);
    assert.equal(t.c.view(), null);
    t.take('autoHeartbeat').resolve({ autoDraw: BLOCK() });
    await settle();
    assert.equal(t.c.view(), null, 'the late answer is dropped');
    t.c.sync(S(ROUND()));
    assert.equal(t.workers.made.length, 1, 'stopped: no worker');
    t.c.allow();
    t.c.sync(S(ROUND()));
    assert.equal(t.workers.running().length, 1, 'allowed again: a new worker');
  });

  test('AW11: a round change, a pause or a sign-out in the store ends the worker; a new round gets its own', async () => {
    const t = setup();
    t.c.sync(S(ROUND()));
    t.c.sync(S(ROUND({ id: 'r_2', roundNumber: 2 })));
    assert.deepEqual(t.workers.made.map((w) => w.terminated), [true, false], 'another round: the old worker ends');
    t.c.sync(S(ROUND({ id: 'r_2', state: 'paused', version: 3 })));
    assert.equal(t.workers.running().length, 0, 'paused');
    t.c.sync(S(ROUND({ id: 'r_2', version: 4 })));
    assert.equal(t.workers.running().length, 1, 'resumed');
    t.c.sync(S(ROUND({ id: 'r_2', version: 4 }), { sessionStatus: 'signed_out' }));
    assert.equal(t.workers.running().length, 0, 'signed out');
    assert.equal(t.c.view(), null);
    t.c.sync(S(ROUND({ id: 'r_2', drawMode: 'manual-server', version: 4 })));
    assert.equal(t.workers.running().length, 0);
  });

  test('AW12: the worker gets nothing from the page: no token, no message; only the word beat is acted on', async () => {
    const t = setup();
    t.c.sync(S(ROUND()));
    const w = t.workers.made[0];
    assert.deepEqual(w.extraArgs, [], 'the factory gets the message callback only');
    for (const m of ['BEAT', 'beat ', { beat: true }, 1, null, 'stop', 'Bearer x']) w.send(m);
    assert.equal(t.count('autoHeartbeat'), 0, 'only beat');
    const src = readFileSync(new URL('../autoDraw.js', import.meta.url), 'utf8').replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:'"`\\])\/\/[^\n]*/g, '$1');
    assert.doesNotMatch(src, /postMessage|token|Bearer|Authorization|setInterval|requestAnimationFrame|\bfetch\(|localStorage|sessionStorage|'auto'|autoDraw\(/);
    assert.equal((src.match(/setTimeout\(/g) ?? []).length, 1, 'T5.1: one timer, the retry of a failed status read');
    assert.equal((src.match(/clearTimeout\(/g) ?? []).length, 1);
    assert.deepEqual(src.match(/new Worker\([^)]*\)/g), ['new Worker(HEARTBEAT_WORKER_URL)'], 'one worker, the fixed script');
    assert.match(src, /export const HEARTBEAT_WORKER_URL = 'heartbeatWorker\.js';/);
  });
});

describe('status reads (T5.1)', () => {
  const PAUSED = ROUND({ state: 'paused', version: 3 });
  const LOST = BLOCK({ state: 'idle', pauseCause: 'auto_heartbeat_lost' });
  const failRead = async (t) => {
    t.take('roundStatus').reject(apiErr(0, 'network'));
    await settle();
  };

  test('AW13: the race: after a 409 the board reload lands before the status answer: still exactly one read, and the cause is shown', async () => {
    const t = setup();
    t.c.sync(S(ROUND()));
    answerStatus(t);
    await settle();
    t.workers.beat();
    t.take('autoHeartbeat').reject(apiErr(409, 'round_not_drawing'));
    await settle();
    assert.equal(t.calls('roundStatus'), 2, 'the read after the 409');
    for (let i = 0; i < 3; i += 1) t.c.sync(S(PAUSED)); // the reload commits the paused version first
    await settle();
    assert.equal(t.calls('roundStatus'), 2, 'no second read while the first is waiting');
    t.take('roundStatus').resolve({ round: PAUSED, autoDraw: LOST });
    await settle();
    t.c.sync(S(PAUSED));
    assert.equal(t.calls('roundStatus'), 2, 'the paused version is covered by that answer');
    assert.equal(t.c.view().block.pauseCause, 'auto_heartbeat_lost');
    assert.equal(t.c.view().blockVersion, 3);
  });

  test('AW14: a genuinely new version is still read, also one that arrived while another read was waiting', async () => {
    const t = setup();
    t.c.sync(S(PAUSED));
    t.c.sync(S(ROUND({ state: 'paused', version: 5 }))); // a newer version while the read of 3 waits
    assert.equal(t.calls('roundStatus'), 1);
    t.take('roundStatus').resolve({ round: PAUSED, autoDraw: LOST });
    await settle();
    assert.equal(t.calls('roundStatus'), 2, 'version 5 is read as soon as the read of 3 answers');
    t.take('roundStatus').resolve({ round: ROUND({ state: 'paused', version: 5 }), autoDraw: BLOCK({ state: 'idle', pauseCause: 'operator' }) });
    await settle();
    assert.equal(t.c.view().block.pauseCause, 'operator');
    t.c.sync(S(ROUND({ state: 'paused', version: 5 })));
    assert.equal(t.calls('roundStatus'), 2, 'and only once');
  });

  test('AW15: retry timing: a failed read is retried by its timer after exactly 5 s, with no board update and no heartbeat; the answer is shown', async () => {
    const t = setup();
    t.c.sync(S(PAUSED));
    await failRead(t);
    assert.equal(t.c.view().block, null, 'the panel keeps waiting for the reason');
    assert.deepEqual(t.timers(), [STATUS_RETRY_FIRST_MS], 'one retry timer, 5 s');
    t.advance(STATUS_RETRY_FIRST_MS - 1);
    assert.equal(t.calls('roundStatus'), 1, 'not before 5 s');
    t.advance(1);
    assert.equal(t.calls('roundStatus'), 2, 'read again at 5 s by the timer alone');
    assert.deepEqual(t.timers(), [], 'the timer has fired');
    t.take('roundStatus').resolve({ round: PAUSED, autoDraw: LOST });
    await settle();
    assert.equal(t.c.view().block.pauseCause, 'auto_heartbeat_lost');
    t.advance(STATUS_RETRY_MAX_MS * 10);
    t.c.sync(S(PAUSED));
    assert.equal(t.calls('roundStatus'), 2, 'a read that succeeded is not repeated, and no timer is left');
    assert.deepEqual(t.timers(), []);
  });

  test('AW16: maximum delay: reads that keep failing, on a quiet board, are retried 5, 10, 20, 40, then every 60 s; never more than one timer', async () => {
    const t = setup();
    t.c.sync(S(PAUSED));
    const at = [];
    let maxTimers = 0;
    for (let ms = 0; ms <= 400_000; ms += 1000) {
      if (t.count('roundStatus') > 0) {
        at.push(ms);
        await failRead(t);
      }
      maxTimers = Math.max(maxTimers, t.timers().length);
      t.advance(1000);
    }
    assert.deepEqual(at, [0, 5_000, 15_000, 35_000, 75_000, 135_000, 195_000, 255_000, 315_000, 375_000]);
    assert.equal(maxTimers, 1, 'one retry timer at most');
    assert.ok(t.timers().every((ms) => ms === STATUS_RETRY_MAX_MS), 'the wait stays at 60 s');
  });

  test('AW17: board updates and heartbeats never read a failed version before its timer; the heartbeats go on undisturbed', async () => {
    const t = setup();
    t.c.sync(S(ROUND()));
    await failRead(t);
    for (let ms = 0; ms < STATUS_RETRY_FIRST_MS; ms += 1000) {
      t.c.sync(S(ROUND()));
      t.workers.beat();
      t.take('autoHeartbeat').resolve({ autoDraw: BLOCK() });
      await settle();
      t.advance(1000);
    }
    assert.equal(t.calls('roundStatus'), 2, 'only the timer read it again, once, at 5 s');
    assert.equal(t.calls('autoHeartbeat'), 5, 'a failed read never stops the heartbeats');
    assert.equal(t.workers.running().length, 1);
    assert.equal(t.c.view().connection, 'connected');
    t.c.sync(S(ROUND()));
    assert.equal(t.calls('roundStatus'), 2, 'no second read while the retry is waiting');
  });

  test('AW18: cancellation: a stop, a sign-out in the store, a round change and a manual round each cancel the retry timer', async () => {
    const cases = [
      ['stop()', (t) => t.c.stop(), 0],
      ['signed out in the store', (t) => t.c.sync(S(PAUSED, { sessionStatus: 'signed_out' })), 0],
      ['another round', (t) => t.c.sync(S(ROUND({ id: 'r_2', roundNumber: 2, state: 'paused', version: 1 }))), 1],
      ['a manual round', (t) => t.c.sync(S(ROUND({ id: 'r_2', roundNumber: 2, drawMode: 'manual-server' }))), 0],
    ];
    for (const [name, act, newReads] of cases) {
      const t = setup();
      t.c.sync(S(PAUSED));
      await failRead(t);
      assert.equal(t.timers().length, 1, name);
      act(t);
      assert.deepEqual(t.timers(), [], `${name}: the timer is cancelled`);
      assert.equal(t.calls('roundStatus'), 1 + newReads, `${name}: only a new round is read`);
      t.advance(STATUS_RETRY_MAX_MS * 3);
      assert.equal(t.calls('roundStatus'), 1 + newReads, `${name}: r_1 is never read again`);
    }
  });

  test('AW19: a failure answered after a stop or a round change sets no timer; after allow() the version is read at once', async () => {
    const t = setup();
    t.c.sync(S(PAUSED));
    t.c.stop();
    await failRead(t); // the read made before the stop fails late
    assert.deepEqual(t.timers(), [], 'dropped: no timer');
    t.c.allow();
    t.c.sync(S(PAUSED));
    assert.equal(t.calls('roundStatus'), 2, 'a new session reads once, at once');
    const late = t.take('roundStatus'); // that read of r_1 is still waiting
    t.c.sync(S(ROUND({ id: 'r_2', roundNumber: 2, state: 'paused', version: 1 })));
    assert.deepEqual(t.take('roundStatus').args, ['r_2', {}], 'r_2 is read at once, not held by the read of r_1');
    late.reject(apiErr(0, 'network')); // the late failure of r_1
    await settle();
    assert.deepEqual(t.timers(), [], 'dropped: no timer for r_1');
    assert.equal(t.calls('roundStatus'), 3);
  });

  test('AW20: no duplicate reads: a retry timer of a version no longer shown reads nothing; the 409 read failing is retried only while its version is shown', async () => {
    const t = setup();
    t.c.sync(S(ROUND()));
    answerStatus(t);
    await settle();
    t.workers.beat();
    t.take('autoHeartbeat').reject(apiErr(409, 'round_not_drawing'));
    await settle();
    await failRead(t); // the read after the 409 (asked for version 2) fails
    assert.deepEqual(t.timers(), [STATUS_RETRY_FIRST_MS]);
    t.c.sync(S(PAUSED)); // the reload shows version 3: a new version, read at once
    assert.equal(t.calls('roundStatus'), 3);
    t.take('roundStatus').resolve({ round: PAUSED, autoDraw: LOST });
    await settle();
    assert.deepEqual(t.timers(), [], 'the success cancels the old timer');
    t.advance(STATUS_RETRY_MAX_MS * 3);
    t.c.sync(S(PAUSED));
    assert.equal(t.calls('roundStatus'), 3, 'nothing more: version 3 is read, version 2 is no longer shown');
    assert.equal(t.c.view().block.pauseCause, 'auto_heartbeat_lost');
  });

  test('AW21: a new version of the same round cancels the old version\'s retry timer at once, keeps the new version\'s read, and the old timer never sends anything', async () => {
    const t = setup();
    t.c.sync(S(PAUSED));
    await failRead(t);
    assert.deepEqual(t.timers(), [STATUS_RETRY_FIRST_MS], 'version 3: one retry timer');
    t.c.sync(S(PAUSED));
    assert.deepEqual(t.timers(), [STATUS_RETRY_FIRST_MS], 'the same version again: the timer is kept');
    t.c.sync(S(ROUND({ state: 'paused', version: 4 })));
    assert.deepEqual(t.timers(), [], 'version 4 shown: the version 3 timer is cancelled at once, before any time passes');
    assert.equal(t.calls('roundStatus'), 2, 'the read of version 4 is sent');
    assert.equal(t.count('roundStatus'), 1, 'and stays waiting (not cancelled)');
    t.advance(STATUS_RETRY_MAX_MS * 3);
    t.c.sync(S(ROUND({ state: 'paused', version: 4 })));
    assert.equal(t.calls('roundStatus'), 2, 'no stale request, no second read while version 4 waits');
    await failRead(t); // the version 4 read fails: its own retry starts from 5 s, not doubled from version 3
    assert.deepEqual(t.timers(), [STATUS_RETRY_FIRST_MS]);
    t.advance(STATUS_RETRY_FIRST_MS);
    assert.equal(t.calls('roundStatus'), 3, 'version 4 is retried by its own timer');
    t.take('roundStatus').resolve({ round: ROUND({ state: 'paused', version: 4 }), autoDraw: BLOCK({ state: 'idle', pauseCause: 'operator' }) });
    await settle();
    assert.equal(t.c.view().block.pauseCause, 'operator');
    assert.deepEqual(t.timers(), []);
  });
});
