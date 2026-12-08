// P5-I: the TV winner display and the win sound. Only the main admin's confirmation (a live win.determined, or the snapshot of a
// won round) names winners, as cartela numbers; a detection (pending) or a rejection never does. The win sound plays once, only
// for a live confirmation of the round on screen: never for a snapshot (a reload, a reconnect too old for the replay), never for a
// replayed id, and never twice for one round, not even after a reset. Fake audio element and mocked timers, as tvAudio.test.js.
import { afterEach, beforeEach, describe, mock, test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { SETTLE_MS, SOUND_BASE, WIN_SOUND, audioAction, createAnnouncer } from '../tvAudio.js';
import { apply, initialState, labelOf, view, winnerText } from '../tvModel.js';

const R = 'round-1';
const snap = (id, round, drawnNumbers, winners) => ({ id, type: 'game.snapshot', data: { round, drawnNumbers, lastNumber: drawnNumbers.at(-1) ?? null, ...(winners === undefined ? {} : { winners }) } });
const roundEv = (id, type, roundId, state, extra = {}) => ({ id, type, data: { roundId, state, drawMode: 'auto', drawnCount: 3, ...extra } });
const determined = (id, winners, roundId = R) => roundEv(id, 'win.determined', roundId, 'won', winners === undefined ? {} : { winners });
const draw = (id, number, order) => ({ id, type: 'draw.number', data: { roundId: R, number, order, drawnCount: order, label: labelOf(number) } });
const run = (msgs, s = initialState()) => msgs.reduce(apply, s);
const drawing = () => run([snap(10, { roundId: R, state: 'drawing', drawMode: 'auto', drawnCount: 3 }, [5, 20, 33])]);
const pending = () => run([roundEv(11, 'win.detected', R, 'win_pending', { cartelas: [7, 31] })], drawing());

describe('P5-I: winners in the TV model', () => {
  test('pending: "Checking a possible BINGO", no winner; confirmed: "Bingo!" and the confirmed numbers; the board stays', () => {
    const p = view(pending());
    assert.deepEqual([p.status, p.winners, p.winnerLine], ['Checking a possible BINGO', [], '']);
    const s = run([determined(12, [7, 31])], pending());
    const v = view(s);
    assert.deepEqual([v.statusKey, v.status, v.winners, v.winnerLine], ['won', 'Bingo!', [7, 31], 'Winning cartelas 7 and 31']);
    assert.equal(v.count, 3, 'the board is kept');
    assert.equal(s.resync, false);
  });

  test('the words: one, two or more confirmed cartelas, numbers only', () => {
    assert.equal(winnerText([7]), 'Winning cartela 7');
    assert.equal(winnerText([3, 17]), 'Winning cartelas 3 and 17');
    assert.equal(winnerText([3, 17, 220]), 'Winning cartelas 3, 17 and 220');
    assert.equal(winnerText([]), '');
  });

  test('rejected: cancelled, no winner, even if a list is sent with it; the cartelas of the detection were never kept', () => {
    const s = run([roundEv(12, 'win.rejected', R, 'cancelled', { winners: [7], cartelas: [7] })], pending());
    const v = view(s);
    assert.deepEqual([v.status, v.winners, v.winnerLine], ['Round cancelled', [], '']);
    assert.doesNotMatch(JSON.stringify(s), /31/, 'the detected cartelas never entered the state');
  });

  test('closed: "Round finished", the winners cleared; a later round starts empty', () => {
    const won = run([determined(12, [7])], pending());
    const closed = run([roundEv(13, 'round.closed', R, 'settled')], won);
    assert.deepEqual([view(closed).status, view(closed).winners], ['Round finished', []]);
    const next = run([roundEv(14, 'round.created', 'round-2', 'selling')], closed);
    assert.deepEqual([next.roundId, next.winners, next.drawn], ['round-2', [], []]);
  });

  test('a broken or missing list: won without numbers, and a fresh snapshot is asked for; nothing invalid is shown', () => {
    for (const bad of [undefined, [], [31, 7], [7, 7], [0], [401], ['7'], [1.5]]) {
      const s = run([determined(12, bad)], pending());
      assert.deepEqual([s.state, s.winners, s.resync], ['won', [], true], JSON.stringify(bad));
    }
  });

  test('a confirmation of a round never seen: that round, empty, and a snapshot is asked for', () => {
    const s = run([determined(12, [7], 'round-9')], drawing());
    assert.deepEqual([s.roundId, s.state, s.drawn, s.winners, s.resync], ['round-9', 'won', [], [7], true]);
  });

  test('reconnect: the snapshot of a won round shows the same winners; any other state shows none, whatever it carries', () => {
    const s = run([snap(20, { roundId: R, state: 'won', drawMode: 'auto', drawnCount: 3 }, [5, 20, 33], [7, 31])]);
    assert.deepEqual(view(s).winners, [7, 31]);
    for (const state of ['drawing', 'paused', 'win_pending', 'cancelled', 'settled']) {
      const t = run([snap(20, { roundId: R, state, drawMode: 'auto', drawnCount: 3 }, [5, 20, 33], [7, 31])]);
      assert.deepEqual([t.winners, view(t).winnerLine], [[], ''], state);
    }
    const broken = run([snap(20, { roundId: R, state: 'won', drawMode: 'auto', drawnCount: 3 }, [5, 20, 33], [31, 7])]);
    assert.deepEqual(broken.winners, [], 'a broken list in a snapshot: Bingo! without numbers');
  });

  test('a replayed or old id changes nothing: the winners are not repeated or replaced', () => {
    const won = run([determined(12, [7])], pending());
    assert.equal(run([determined(12, [9])], won), won);
    assert.equal(run([determined(5, [9])], won), won);
  });
});

describe('P5-I: the win sound', () => {
  beforeEach(() => mock.timers.enable({ apis: ['setTimeout'] }));
  afterEach(() => mock.timers.reset());

  function fakeAudio() {
    const log = [];
    const a = {
      src: '',
      muted: false,
      pause: () => log.push('pause'),
      play: () => {
        log.push(`play ${a.src.replace(SOUND_BASE, '')}${a.muted ? ' muted' : ''}`);
        return Promise.resolve();
      },
    };
    return { a, played: () => log.filter((l) => l.startsWith('play ')).map((l) => l.slice(5)) };
  }

  // The page's wiring, as tv.js does it (the resync reset keeps the winners, as tv.js does).
  function page() {
    const f = fakeAudio();
    const announcer = createAnnouncer({ audio: f.a });
    let state = initialState();
    const send = (...msgs) => {
      for (const msg of msgs) {
        const before = state;
        state = apply(state, msg);
        announcer.apply(audioAction(before, state, msg));
        if (state.resync) state = { ...initialState(), roundId: state.roundId, state: state.state, drawn: state.drawn, winners: state.winners };
      }
    };
    return { ...f, announcer, send, state: () => state };
  }

  test('the file exists in ../sounds/', () => {
    assert.equal(WIN_SOUND, 'bingowin.mp3');
    assert.ok(existsSync(join(dirname(fileURLToPath(import.meta.url)), '..', '..', 'sounds', WIN_SOUND)));
  });

  test('audioAction: a live confirmation of the round on screen is the win; a snapshot, a detection, a rejection or a replay is not', () => {
    const p = pending();
    const won = apply(p, determined(12, [7]));
    assert.deepEqual(audioAction(p, won, determined(12, [7])), { kind: 'win', roundId: R });
    assert.deepEqual(audioAction(won, apply(won, determined(12, [7])), determined(12, [7])), { kind: 'stop' }, 'a replayed id: no win');
    const fromSnap = apply(p, snap(13, { roundId: R, state: 'won', drawMode: 'auto', drawnCount: 3 }, [5, 20, 33], [7]));
    assert.deepEqual(audioAction(p, fromSnap, snap(13, { roundId: R, state: 'won' }, [5, 20, 33], [7])), { kind: 'stop' }, 'a snapshot: no win');
    const d = drawing();
    assert.deepEqual(audioAction(d, pending(), roundEv(11, 'win.detected', R, 'win_pending')), { kind: 'stop' }, 'pending: no sound');
    const rej = apply(p, roundEv(12, 'win.rejected', R, 'cancelled'));
    assert.deepEqual(audioAction(p, rej, roundEv(12, 'win.rejected', R, 'cancelled')), { kind: 'stop' }, 'rejected: no sound');
    const noList = apply(p, determined(12, undefined));
    assert.deepEqual(audioAction(p, noList, determined(12, undefined)), { kind: 'stop' }, 'a broken list waits for the snapshot: no sound');
  });

  test('played once, at once; a ball waiting to be announced is dropped; the same confirmation again plays nothing', async () => {
    const t = page();
    t.send(snap(10, { roundId: R, state: 'drawing', drawMode: 'auto', drawnCount: 3 }, [5, 20, 33]), draw(11, 47, 4));
    t.send(roundEv(12, 'win.detected', R, 'win_pending'), determined(13, [7, 31]));
    mock.timers.tick(SETTLE_MS * 2);
    await Promise.resolve();
    assert.deepEqual(t.played(), [WIN_SOUND], 'the waiting ball 47 was stopped by the detection; the win plays');
    t.send(determined(13, [7, 31]), determined(14, [7, 31]));
    assert.deepEqual(t.played(), [WIN_SOUND], 'never twice');
  });

  test('reconnect and reload: a snapshot of the won round plays nothing; a reset does not let the same round play again', () => {
    const t = page();
    t.send(snap(10, { roundId: R, state: 'win_pending', drawMode: 'auto', drawnCount: 3 }, [5, 20, 33]), determined(11, [7]));
    assert.deepEqual(t.played(), [WIN_SOUND]);
    t.announcer.reset(); // the session was lost and found again
    t.send(snap(30, { roundId: R, state: 'won', drawMode: 'auto', drawnCount: 3 }, [5, 20, 33], [7]));
    t.announcer.apply({ kind: 'win', roundId: R }); // even asked directly
    assert.deepEqual(t.played(), [WIN_SOUND], 'once per round');
    assert.deepEqual(view(t.state()).winners, [7], 'the winners are shown again after the reconnect');
  });

  test('a fresh TV that opens on a won round (snapshot only) shows the winners and plays nothing', () => {
    const t = page();
    t.send(snap(30, { roundId: R, state: 'won', drawMode: 'auto', drawnCount: 3 }, [5, 20, 33], [7, 31]));
    assert.deepEqual(t.played(), []);
    assert.equal(view(t.state()).winnerLine, 'Winning cartelas 7 and 31');
  });

  test('a rejected claim plays nothing and shows no winner; the next round can still have its own win', () => {
    const t = page();
    t.send(snap(10, { roundId: R, state: 'win_pending', drawMode: 'auto', drawnCount: 3 }, [5, 20, 33]), roundEv(11, 'win.rejected', R, 'cancelled'));
    assert.deepEqual([t.played(), view(t.state()).winners], [[], []]);
    t.send(roundEv(12, 'round.created', 'round-2', 'selling'), roundEv(13, 'win.detected', 'round-2', 'win_pending'), determined(14, [12], 'round-2'));
    assert.deepEqual(t.played(), [WIN_SOUND]);
  });
});

// Owner decision D1 (2026-12-08): the TV shows each confirmed cartela number with its winning pattern; never a player name.
describe('D1: winning patterns on the TV', () => {
  test('a confirmation with patterns: each cartela with its patterns by name; a later round event clears them', () => {
    const s = run([roundEv(12, 'win.determined', R, 'won', { winners: [7, 31], winnerPatterns: [['row1'], ['colB', 'corners']] })], pending());
    assert.equal(view(s).winnerLine, 'Winning cartelas 7 (Row 1) and 31 (Column B, Four corners)');
    assert.deepEqual(s.winnerPatterns, [['row1'], ['colB', 'corners']]);
    const closed = run([roundEv(13, 'round.closed', R, 'settled')], s);
    assert.deepEqual([closed.winners, closed.winnerPatterns, view(closed).winnerLine], [[], [], '']);
  });

  test('the snapshot of a won round carries them; any other state never does', () => {
    const won = run([snap(20, { roundId: R, state: 'won', drawMode: 'auto', drawnCount: 3 }, [5, 20, 33], [9])].map((m) => ({ ...m, data: { ...m.data, winnerPatterns: [['diag1']] } })));
    assert.equal(view(won).winnerLine, 'Winning cartela 9 (Diagonal top-left to bottom-right)');
    const drawingSnap = run([snap(21, { roundId: R, state: 'drawing', drawMode: 'auto', drawnCount: 3 }, [5, 20, 33], [9])].map((m) => ({ ...m, data: { ...m.data, winnerPatterns: [['diag1']] } })));
    assert.deepEqual([drawingSnap.winners, drawingSnap.winnerPatterns], [[], []]);
  });

  test('patterns that are not valid are not shown; the winners still are', () => {
    for (const bad of [[['row1']], [['row1'], []], [['row1'], ['bogus']], [['row1'], ['row1', 'row1']], 'row1', [['row1'], [7]]]) {
      const s = run([roundEv(12, 'win.determined', R, 'won', { winners: [7, 31], winnerPatterns: bad })], pending());
      assert.equal(view(s).winnerLine, 'Winning cartelas 7 and 31', JSON.stringify(bad));
      assert.deepEqual(s.winnerPatterns, []);
    }
  });

  test('the words never name a player', () => {
    const s = run([roundEv(12, 'win.determined', R, 'won', { winners: [7], winnerPatterns: [['row1']], playerLabel: 'Abebe', players: ['Abebe'] })], pending());
    assert.doesNotMatch(JSON.stringify(s) + view(s).winnerLine, /Abebe|player/i);
  });
});
