// The TV display's number announcements, against a fake audio element and mocked timers. Every ball maps to its file in
// ../sounds/ by the board's columns; only a ball the model has just accepted from a live draw is announced, never a snapshot, a
// replay after a reconnect or a repeat; a burst announces only the newest ball; latest wins; pause, cancel, a new round and a
// stream reset stop the sound and a resume replays nothing; a browser refusal shows the hint and a click or key turns sound on
// without playing the refused ball late.
import { afterEach, beforeEach, describe, mock, test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { SETTLE_MS, SOUND_BASE, audioAction, createAnnouncer, soundFile } from '../tvAudio.js';
import { COLUMNS, apply, initialState, labelOf } from '../tvModel.js';

const SOUNDS = join(dirname(fileURLToPath(import.meta.url)), '..', '..', 'sounds');
const snap = (id, round, drawnNumbers) => ({ id, type: 'game.snapshot', data: { round, drawnNumbers, lastNumber: drawnNumbers.at(-1) ?? null } });
const roundEv = (id, type, roundId, state) => ({ id, type, data: { roundId, state, drawMode: 'auto', drawnCount: 0 } });
const draw = (id, roundId, number, order) => ({ id, type: 'draw.number', data: { roundId, number, order, drawnCount: order, label: labelOf(number) } });
const R = 'round-1';
const drawingRound = { roundId: R, state: 'drawing', drawMode: 'auto', drawnCount: 0 };
const flush = () => new Promise((r) => setImmediate(r));

// A fake HTMLAudioElement: records every pause and play; each play() answers when the test settles it (or at once, by mode).
function fakeAudio(mode = 'resolve') {
  const log = [];
  const plays = [];
  const a = {
    src: '',
    muted: false,
    pause: () => log.push('pause'),
    play: () => {
      log.push(`play ${a.src.replace(SOUND_BASE, '')}${a.muted ? ' muted' : ''}`);
      if (mode === 'throw') throw new Error('no media');
      let resolve, reject;
      const p = new Promise((res, rej) => ((resolve = res), (reject = rej)));
      plays.push({ resolve, reject });
      if (mode === 'resolve') resolve();
      if (mode === 'refuse') reject(new DOMException('not allowed', 'NotAllowedError'));
      return p;
    },
  };
  return { a, log, plays, played: () => log.filter((l) => l.startsWith('play ')).map((l) => l.slice(5)) };
}

// The page's wiring: apply, then the sound action, as tv.js does in onMessage.
function page(mode) {
  const f = fakeAudio(mode);
  const states = [];
  const announcer = createAnnouncer({ audio: f.a, onState: (s) => states.push(s) });
  let state = initialState();
  const send = (...msgs) => {
    for (const msg of msgs) {
      const before = state;
      state = apply(state, msg);
      announcer.apply(audioAction(before, state, msg));
      if (state.resync) state = { ...initialState(), roundId: state.roundId, state: state.state, drawn: state.drawn };
    }
  };
  return { ...f, announcer, states, send };
}

beforeEach(() => mock.timers.enable({ apis: ['setTimeout'] }));
afterEach(() => mock.timers.reset());

describe('TV number sound', () => {
  test('every ball has its file in ../sounds/, named by the board column; nothing else is ever chosen', () => {
    assert.equal(SOUND_BASE, '../sounds/');
    const files = new Set(readdirSync(SOUNDS));
    for (let n = 1; n <= 75; n += 1) {
      const f = soundFile(n);
      const letter = COLUMNS[Math.floor((n - 1) / 15)][0];
      assert.equal(f, `${letter}${n}.mp3`);
      assert.ok(files.has(f) && existsSync(join(SOUNDS, f)), f);
    }
    assert.deepEqual([1, 15, 16, 30, 31, 45, 46, 60, 61, 75].map(soundFile), ['B1.mp3', 'B15.mp3', 'I16.mp3', 'I30.mp3', 'N31.mp3', 'N45.mp3', 'G46.mp3', 'G60.mp3', 'O61.mp3', 'O75.mp3']);
    for (const bad of [0, 76, 1.5, '7', null]) assert.throws(() => soundFile(bad), RangeError, String(bad));
  });

  test('audioAction: a live draw is announced; a snapshot, a replayed id, a repeat and a missing ball are not', () => {
    const s0 = apply(initialState(), snap(10, drawingRound, [5, 20]));
    assert.deepEqual(audioAction(initialState(), s0, snap(10, drawingRound, [5, 20])), { kind: 'reset' }, 'first snapshot: a round appears, nothing is announced');
    const again = snap(10, drawingRound, [5, 20, 33]);
    assert.deepEqual(audioAction(s0, apply(s0, again), again), { kind: 'stop' }, 'a snapshot that adds a ball is still not announced');
    const live = draw(11, R, 33, 3);
    const s1 = apply(s0, live);
    assert.deepEqual(audioAction(s0, s1, live), { kind: 'announce', roundId: R, number: 33 });
    assert.equal(audioAction(s1, apply(s1, live), live), null, 'the same id replayed');
    const repeat = draw(12, R, 33, 4);
    assert.equal(audioAction(s1, apply(s1, repeat), repeat), null, 'a repeated ball');
    const gap = draw(13, R, 70, 6);
    assert.deepEqual(audioAction(s1, apply(s1, gap), gap), { kind: 'stop' }, 'a missing ball: resync, stop');
    const other = draw(14, 'round-2', 9, 1);
    assert.equal(audioAction(s1, apply(s1, other), other), null, 'a draw of another round changes nothing');
  });

  test('audioAction: pause, cancel and the end of a round stop; a resume plays nothing; a new round resets', () => {
    const s0 = apply(initialState(), snap(10, drawingRound, [5]));
    const pause = roundEv(11, 'round.paused', R, 'paused');
    const sp = apply(s0, pause);
    assert.deepEqual(audioAction(s0, sp, pause), { kind: 'stop' });
    const resume = roundEv(12, 'round.resumed', R, 'drawing');
    assert.equal(audioAction(sp, apply(sp, resume), resume), null);
    const cancel = roundEv(13, 'round.cancelled', R, 'cancelled');
    assert.deepEqual(audioAction(s0, apply(s0, cancel), cancel), { kind: 'stop' });
    const won = snap(14, { ...drawingRound, state: 'won' }, [5]);
    assert.deepEqual(audioAction(s0, apply(s0, won), won), { kind: 'stop' });
    const next = roundEv(15, 'round.created', 'round-2', 'selling');
    assert.deepEqual(audioAction(s0, apply(s0, next), next), { kind: 'reset' });
    const none = snap(16, null, []);
    assert.deepEqual(audioAction(s0, apply(s0, none), none), { kind: 'reset' });
  });

  test('one live draw plays its file once, after the settle delay', async () => {
    const p = page();
    p.send(snap(1, drawingRound, [5, 20]));
    mock.timers.tick(SETTLE_MS);
    assert.deepEqual(p.played(), [], 'the snapshot balls are never announced');
    p.send(draw(2, R, 33, 3));
    mock.timers.tick(SETTLE_MS - 1);
    assert.deepEqual(p.played(), []);
    mock.timers.tick(1);
    assert.deepEqual(p.played(), ['N33.mp3']);
    await flush();
    assert.deepEqual(p.states, ['on']);
  });

  test('latest wins: a new ball stops the clip playing; the older clip answering late changes nothing', async () => {
    const p = page('manual');
    p.send(snap(1, drawingRound, []), draw(2, R, 7, 1));
    mock.timers.tick(SETTLE_MS);
    p.send(draw(3, R, 20, 2));
    mock.timers.tick(SETTLE_MS);
    assert.deepEqual(p.log, ['pause', 'play B7.mp3', 'pause', 'play I20.mp3']);
    p.plays[0].reject(new DOMException('interrupted', 'AbortError'));
    p.plays[1].resolve();
    await flush();
    assert.deepEqual(p.states, ['on']);
    p.plays[0].resolve(); // already settled; nothing moves
    await flush();
    assert.deepEqual(p.states, ['on']);
  });

  test('a late NotAllowedError from an older clip does not show the hint', async () => {
    const p = page('manual');
    p.send(snap(1, drawingRound, []), draw(2, R, 7, 1));
    mock.timers.tick(SETTLE_MS);
    p.send(draw(3, R, 20, 2));
    mock.timers.tick(SETTLE_MS);
    p.plays[1].resolve();
    p.plays[0].reject(new DOMException('not allowed', 'NotAllowedError'));
    await flush();
    assert.deepEqual(p.states, ['on']);
  });

  test('reconnect catch-up: a replay of missed draws announces only the newest; already-seen ids announce nothing', () => {
    const p = page();
    p.send(snap(1, drawingRound, []), draw(2, R, 7, 1));
    mock.timers.tick(SETTLE_MS);
    // the connection drops; on reconnect with Last-Event-ID 2 the server replays from 2 (one already seen) and what was missed
    p.send(draw(2, R, 7, 1), draw(3, R, 20, 2), draw(4, R, 33, 3), draw(5, R, 50, 4), draw(6, R, 64, 5));
    mock.timers.tick(SETTLE_MS);
    assert.deepEqual(p.played(), ['B7.mp3', 'O64.mp3']);
    // the same events delivered again (a second reconnect replaying them) announce nothing
    p.send(draw(3, R, 20, 2), draw(4, R, 33, 3), draw(5, R, 50, 4), draw(6, R, 64, 5));
    mock.timers.tick(SETTLE_MS * 4);
    assert.deepEqual(p.played(), ['B7.mp3', 'O64.mp3']);
  });

  test('a resync snapshot announces nothing, and a ball already announced is not announced again after it', () => {
    const p = page();
    p.send(snap(1, drawingRound, []), draw(2, R, 7, 1));
    mock.timers.tick(SETTLE_MS);
    p.send(draw(4, R, 33, 3)); // a ball is missing: the model asks for a fresh snapshot
    mock.timers.tick(SETTLE_MS);
    p.send(snap(4, drawingRound, [7, 20, 33]));
    mock.timers.tick(SETTLE_MS);
    assert.deepEqual(p.played(), ['B7.mp3']);
    // a fresh model (the page lost its session and came back) seeing a draw of a ball this round already announced
    const announcer = p.announcer;
    announcer.announce(R, 7);
    mock.timers.tick(SETTLE_MS);
    assert.deepEqual(p.played(), ['B7.mp3']);
    p.send(draw(5, R, 41, 4));
    mock.timers.tick(SETTLE_MS);
    assert.deepEqual(p.played(), ['B7.mp3', 'N41.mp3']);
  });

  test('pause stops the clip and drops a ball still settling; resume replays nothing', () => {
    const p = page('manual');
    p.send(snap(1, drawingRound, []), draw(2, R, 7, 1));
    mock.timers.tick(SETTLE_MS);
    p.send(draw(3, R, 20, 2), roundEv(4, 'round.paused', R, 'paused'));
    mock.timers.tick(SETTLE_MS * 4);
    assert.deepEqual(p.log, ['pause', 'play B7.mp3', 'pause']);
    p.send(roundEv(5, 'round.resumed', R, 'drawing'));
    mock.timers.tick(SETTLE_MS * 4);
    assert.deepEqual(p.played(), ['B7.mp3']);
    p.send(draw(6, R, 33, 3));
    mock.timers.tick(SETTLE_MS);
    assert.deepEqual(p.played(), ['B7.mp3', 'N33.mp3']);
  });

  test('cancel and a new round stop the sound; the new round may announce the same numbers again', () => {
    const p = page('manual');
    p.send(snap(1, drawingRound, []), draw(2, R, 7, 1));
    mock.timers.tick(SETTLE_MS);
    p.send(roundEv(3, 'round.cancelled', R, 'cancelled'));
    assert.equal(p.log.at(-1), 'pause');
    p.send(roundEv(4, 'round.created', 'round-2', 'selling'), roundEv(5, 'round.started', 'round-2', 'drawing'), draw(6, 'round-2', 7, 1));
    mock.timers.tick(SETTLE_MS);
    assert.deepEqual(p.played(), ['B7.mp3', 'B7.mp3']);
  });

  test('stream reset and session loss (stop, reset) cancel a ball still settling; stop when idle touches nothing', () => {
    const p = page();
    p.announcer.stop();
    p.announcer.reset();
    assert.deepEqual(p.log, [], 'nothing playing: no pause');
    p.send(snap(1, drawingRound, []), draw(2, R, 7, 1));
    p.announcer.stop(); // the page went to reconnecting before the ball settled
    mock.timers.tick(SETTLE_MS * 4);
    assert.deepEqual(p.played(), []);
    p.send(draw(3, R, 20, 2));
    p.announcer.reset(); // session ended
    mock.timers.tick(SETTLE_MS * 4);
    assert.deepEqual(p.played(), []);
  });

  test('autoplay refused: the hint state is blocked, the ball is dropped, a click or key turns sound on for the next ball', async () => {
    const f = fakeAudio('refuse');
    const states = [];
    const announcer = createAnnouncer({ audio: f.a, onState: (s) => states.push(s) });
    assert.equal(announcer.state, 'locked');
    announcer.announce(R, 7);
    mock.timers.tick(SETTLE_MS);
    await flush();
    assert.deepEqual(states, ['blocked']);
    assert.equal(announcer.state, 'blocked');
    // the viewer clicks: the element is started muted inside the click (unlocks per-element browsers), then paused
    f.a.play = () => {
      f.log.push(`play ${f.a.src.replace(SOUND_BASE, '')}${f.a.muted ? ' muted' : ''}`);
      return Promise.resolve();
    };
    announcer.unlock();
    assert.deepEqual(states, ['blocked', 'on']);
    await flush();
    assert.deepEqual(f.log, ['pause', 'play B7.mp3', 'play B1.mp3 muted', 'pause'], 'B7 is not played late; the unlock clip is muted');
    announcer.unlock(); // already on: nothing
    announcer.announce(R, 20);
    mock.timers.tick(SETTLE_MS);
    assert.deepEqual(f.played().at(-1), 'I20.mp3', 'the next ball plays unmuted');
    assert.equal(f.a.muted, false);
  });

  test('a click while a ball is settling does not play the unlock clip over it', () => {
    const f = fakeAudio();
    const announcer = createAnnouncer({ audio: f.a });
    announcer.announce(R, 7);
    announcer.unlock();
    mock.timers.tick(SETTLE_MS);
    assert.deepEqual(f.played(), ['B7.mp3']);
  });

  test('a missing or unreadable file (play throws or rejects otherwise) is skipped silently', async () => {
    const t = fakeAudio('throw');
    const states = [];
    const a1 = createAnnouncer({ audio: t.a, onState: (s) => states.push(s) });
    a1.announce(R, 7);
    assert.doesNotThrow(() => mock.timers.tick(SETTLE_MS));
    const m = fakeAudio('manual');
    const a2 = createAnnouncer({ audio: m.a, onState: (s) => states.push(s) });
    a2.announce(R, 7);
    mock.timers.tick(SETTLE_MS);
    m.plays[0].reject(new DOMException('no source', 'NotSupportedError'));
    await flush();
    assert.deepEqual(states, []);
  });
});

// W1e: "Checking a possible BINGO" plays nothing: the detection stops the number sound and no win sound exists yet.
describe('TV audio: a detected win (W1e)', () => {
  test('win.detected stops the sound; a draw is never announced while win_pending', () => {
    const s0 = apply(initialState(), snap(10, drawingRound, [5]));
    const win = { id: 11, type: 'win.detected', data: { roundId: R, state: 'win_pending', drawMode: 'auto', drawnCount: 1 } };
    const sw = apply(s0, win);
    assert.deepEqual(audioAction(s0, sw, win), { kind: 'stop' });
    const stray = draw(12, R, 33, 2);
    assert.notEqual(audioAction(sw, apply(sw, stray), stray)?.kind, 'announce');
  });
});
