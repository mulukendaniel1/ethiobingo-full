// Stage 4K-b: the TV display state. Board, current ball, the five before it and the status after a snapshot and after draws; a new
// round resets the board; old ids, other rounds and repeated balls are ignored; a missing ball or bad data asks for a resync;
// fields the screen does not show are never kept.
import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { COLUMNS, apply, initialState, isBall, labelOf, view } from '../tvModel.js';

const snap = (id, round, drawnNumbers) => ({ id, type: 'game.snapshot', data: { round, drawnNumbers, lastNumber: drawnNumbers.at(-1) ?? null } });
const round = (id, type, roundId, state) => ({ id, type, data: { roundId, state, drawMode: 'auto', drawnCount: 0 } });
const draw = (id, roundId, number, order) => ({ id, type: 'draw.number', data: { roundId, number, order, drawnCount: order, label: labelOf(number) } });
const run = (msgs, s = initialState()) => msgs.reduce(apply, s);

describe('TV model', () => {
  test('labels and the board: five columns of fifteen, B-I-N-G-O', () => {
    assert.deepEqual(COLUMNS.map(([l, first]) => `${l}${first}`), ['B1', 'I16', 'N31', 'G46', 'O61']);
    assert.deepEqual([1, 15, 16, 30, 31, 45, 46, 60, 61, 75].map(labelOf), ['B-1', 'B-15', 'I-16', 'I-30', 'N-31', 'N-45', 'G-46', 'G-60', 'O-61', 'O-75']);
    for (const bad of [0, 76, 1.5, '7', null, Number.NaN]) assert.equal(isBall(bad), false, String(bad));
    assert.throws(() => labelOf(0));
  });

  test('no round: waiting, an empty board', () => {
    const v = view(run([snap(4, null, [])]));
    assert.deepEqual([v.statusKey, v.status, v.current, v.previous, v.count], ['none', 'Waiting for the next round', null, [], 0]);
  });

  test('snapshot then draws: current ball, the five before it (most recent first), the drawn set and the status', () => {
    const balls = [5, 20, 33, 47, 62, 9, 71];
    let s = run([snap(10, { roundId: 'r-1', state: 'drawing', drawMode: 'auto', drawnCount: 3 }, balls.slice(0, 3))]);
    s = run(balls.slice(3).map((b, i) => draw(11 + i, 'r-1', b, 4 + i)), s);
    const v = view(s);
    assert.deepEqual(v.current, { number: 71, label: 'O-71' });
    assert.deepEqual(v.previous.map((b) => b.number), [9, 62, 47, 33, 20]);
    assert.deepEqual([...v.drawn].sort((a, b) => a - b), [...balls].sort((a, b) => a - b));
    assert.deepEqual([v.statusKey, v.status, v.count], ['drawing', 'Drawing', 7]);
    assert.equal(s.lastId, 14);
    const two = view(run([snap(1, { roundId: 'r-1', state: 'drawing' }, [8, 40])]));
    assert.deepEqual([two.current?.number, two.previous.map((b) => b.number)], [40, [8]]);
  });

  test('round events: status changes; a new round id starts an empty board', () => {
    let s = run([snap(3, { roundId: 'r-1', state: 'drawing' }, [1, 2])]);
    s = run([round(4, 'round.paused', 'r-1', 'paused')], s);
    assert.deepEqual([view(s).status, view(s).count], ['Paused', 2]);
    s = run([round(5, 'round.cancelled', 'r-1', 'cancelled'), round(6, 'round.created', 'r-2', 'selling')], s);
    assert.deepEqual([view(s).status, view(s).count, s.roundId], ['Selling cartelas', 0, 'r-2']);
    s = run([round(7, 'round.started', 'r-2', 'drawing'), draw(8, 'r-2', 75, 1)], s);
    assert.deepEqual([view(s).status, view(s).current?.label], ['Drawing', 'O-75']);
  });

  test('replayed ids, repeated balls and draws of another round are ignored', () => {
    let s = run([snap(3, { roundId: 'r-1', state: 'drawing' }, [1]), draw(4, 'r-1', 2, 2)]);
    const before = s;
    s = run([draw(4, 'r-1', 9, 3), draw(2, 'r-1', 9, 3)], s);
    assert.equal(s, before, 'an id already seen changes nothing');
    s = run([draw(5, 'r-1', 2, 2), draw(6, 'r-9', 30, 1)], s);
    assert.deepEqual([s.drawn, s.resync, s.lastId], [[1, 2], false, 6]);
  });

  test('a missing ball, a draw before any round or a bad snapshot asks for a resync; a later snapshot clears it', () => {
    assert.equal(run([snap(3, { roundId: 'r-1', state: 'drawing' }, [1]), draw(4, 'r-1', 5, 3)]).resync, true, 'order 2 is missing');
    assert.equal(run([draw(1, 'r-1', 5, 1)]).resync, true, 'a draw of a round never seen');
    for (const bad of [[0], [76], [3, 3], ['4'], Array.from({ length: 76 }, (_, i) => i + 1)]) {
      assert.equal(run([snap(2, { roundId: 'r-1', state: 'drawing' }, bad)]).resync, true, JSON.stringify(bad).slice(0, 20));
    }
    assert.equal(run([snap(2, { roundId: '<img src=x>', state: 'drawing' }, [])]).resync, true);
    assert.equal(run([snap(2, { roundId: 'r-1', state: 'hacked' }, [])]).resync, true);
    const s = run([draw(1, 'r-1', 5, 1), snap(1, { roundId: 'r-1', state: 'drawing' }, [5])]);
    assert.deepEqual([s.resync, s.drawn], [false, [5]], 'a snapshot applies even at an id already seen');
  });

  test('invalid draws and unknown events change nothing but the id', () => {
    const base = run([snap(3, { roundId: 'r-1', state: 'drawing' }, [1])]);
    const bad = [
      { id: 4, type: 'draw.number', data: { roundId: 'r-1', number: 0, order: 2 } },
      { id: 5, type: 'draw.number', data: { roundId: 'r-1', number: 7.5, order: 2 } },
      { id: 6, type: 'draw.number', data: { roundId: 'r-1', number: 7, order: 0 } },
      { id: 7, type: 'draw.number', data: null },
      { id: 8, type: 'sales.changed', data: { roundId: 'r-1', soldCount: 9 } },
      { id: 9, type: 'round.paused', data: { roundId: 'r-1', state: 'nope' } },
    ];
    const s = run(bad, base);
    assert.deepEqual({ ...s, lastId: 3 }, base);
    assert.equal(s.lastId, 9);
  });

  test('only what the screen shows is kept: extra fields never enter the state', () => {
    const s = run([
      snap(3, { roundId: 'r-1', state: 'drawing', soldCount: 12, priceSantim: 1000, playerLabel: 'Abebe' }, [1]),
      { id: 4, type: 'draw.number', data: { roundId: 'r-1', number: 2, order: 2, source: 'keyed', salt: 'x' } },
    ]);
    assert.deepEqual(Object.keys(s).sort(), ['drawn', 'lastId', 'resync', 'roundId', 'state', 'winnerPatterns', 'winners']); // P5-I: winners; D1: their patterns
    assert.doesNotMatch(JSON.stringify(s), /soldCount|priceSantim|Abebe|keyed|salt/);
  });
});

// W1e (owner decision, approved P5-I wording): a detected win shows "Checking a possible BINGO"; the TV never learns a cartela.
describe('TV model: a detected win (W1e)', () => {
  test('win.detected and a win_pending snapshot show "Checking a possible BINGO"; the board stays; a cartela sent anyway is never kept', () => {
    const base = run([snap(3, { roundId: 'r-1', state: 'drawing' }, [1, 2])]);
    const s = run([{ id: 4, type: 'win.detected', data: { roundId: 'r-1', state: 'win_pending', drawMode: 'auto', drawnCount: 2, cartelas: [7, 31] } }], base);
    assert.deepEqual([view(s).statusKey, view(s).status, view(s).count, s.lastId], ['win_pending', 'Checking a possible BINGO', 2, 4]);
    assert.doesNotMatch(JSON.stringify(s), /cartelas|31\b/);
    const late = view(run([snap(9, { roundId: 'r-1', state: 'win_pending' }, [1, 2])]));
    assert.deepEqual([late.statusKey, late.status, late.count], ['win_pending', 'Checking a possible BINGO', 2]);
    assert.equal(view(run([round(5, 'round.cancelled', 'r-1', 'cancelled')], s)).status, 'Round cancelled', 'a rejected win shows the round as cancelled');
    assert.equal(run([{ id: 4, type: 'win.detected', data: { roundId: 'r-1', state: 'won' } }], base).state, 'won', 'its state comes from the event, as for round events');
  });
});
