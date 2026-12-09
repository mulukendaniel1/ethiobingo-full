// W1: the pure winner detection (src/domain/winDetection.ts). The rules are RULES.md "Winning patterns" and "Finding and declaring
// winners": the ball that completes a selected pattern on a sold card makes it a candidate; every card completed by that same ball is
// a candidate; a card counts once; a card completed before cannot exist (refused, never guessed). The random test compares the
// detection with a brute-force scan written here from the RULES.md cell table, not from src/domain/patterns.ts.
import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { generateCells, positionOfCell, seededRng, type Rng } from '../src/domain/cardDeck.ts';
import { PATTERN_IDS, type PatternId } from '../src/domain/patterns.ts';
import { WinDetectionError, candidateCartelas, detectWinners, winCheck, type SoldCard } from '../src/domain/winDetection.ts';

// RULES.md "Winning patterns", copied by hand. Cell 12 is the free centre.
const RULES_CELLS: Readonly<Record<PatternId, readonly number[]>> = {
  row1: [0, 1, 2, 3, 4], row2: [5, 6, 7, 8, 9], row3: [10, 11, 12, 13, 14], row4: [15, 16, 17, 18, 19], row5: [20, 21, 22, 23, 24],
  colB: [0, 5, 10, 15, 20], colI: [1, 6, 11, 16, 21], colN: [2, 7, 12, 17, 22], colG: [3, 8, 13, 18, 23], colO: [4, 9, 14, 19, 24],
  diag1: [0, 6, 12, 18, 24], diag2: [4, 8, 12, 16, 20], corners: [0, 4, 20, 24],
};
const ALL: readonly PatternId[] = PATTERN_IDS;

// The number at a position (0..24) of a card, null for the free centre.
function at(cells: readonly number[], pos: number): number | null {
  if (pos === 12) return null;
  const i = cells.findIndex((_, k) => positionOfCell(k) === pos);
  return cells[i]!;
}
const numbersOf = (cells: readonly number[], id: PatternId): number[] => RULES_CELLS[id].map((p) => at(cells, p)).filter((n): n is number => n !== null);

const card = (cartelaNumber: number, seed: number): SoldCard => ({ cartelaNumber, cells: generateCells(seededRng(seed)) });

function caught(fn: () => unknown): WinDetectionError {
  try {
    fn();
  } catch (err) {
    assert.ok(err instanceof WinDetectionError, String(err));
    return err;
  }
  assert.fail('expected a WinDetectionError');
}

describe('winner detection: one card', () => {
  const a = card(17, 1);

  test('the last number a selected pattern needs makes the card a candidate, with that pattern', () => {
    const [last, ...rest] = numbersOf(a.cells, 'row1');
    assert.deepEqual(detectWinners({ cards: [a], drawnBefore: rest, ball: last!, patterns: ['row1'] }), [{ cartelaNumber: 17, patterns: ['row1'] }]);
  });

  test('a ball that completes nothing gives no candidate', () => {
    const row = numbersOf(a.cells, 'row1');
    assert.deepEqual(detectWinners({ cards: [a], drawnBefore: row.slice(0, 3), ball: row[3]!, patterns: ['row1'] }), []);
  });

  test('the free centre counts as marked: row3, colN and both diagonals need 4 numbers', () => {
    for (const id of ['row3', 'colN', 'diag1', 'diag2'] as const) {
      const need = numbersOf(a.cells, id);
      assert.equal(need.length, 4, id);
      const r = detectWinners({ cards: [a], drawnBefore: need.slice(1), ball: need[0]!, patterns: [id] });
      assert.deepEqual(r, [{ cartelaNumber: 17, patterns: [id] }], id);
    }
  });

  test('a ball completing several patterns at once: one candidate, every completed pattern listed in canonical order', () => {
    // cell 0 is in row1, colB, diag1 and corners. Draw the rest of row1 and corners first, then cell 0.
    const corner = at(a.cells, 0)!;
    const before = [...new Set([...numbersOf(a.cells, 'row1'), ...numbersOf(a.cells, 'corners')])].filter((n) => n !== corner);
    const r = detectWinners({ cards: [a], drawnBefore: before, ball: corner, patterns: ALL });
    assert.deepEqual(r, [{ cartelaNumber: 17, patterns: ['row1', 'corners'] }]);
  });

  test('only the selected patterns count', () => {
    const [last, ...rest] = numbersOf(a.cells, 'row1');
    assert.deepEqual(detectWinners({ cards: [a], drawnBefore: rest, ball: last!, patterns: ['row2', 'colO'] }), []);
  });

  test('a card already complete before this ball is refused (a draw went unchecked), naming the cartela only', () => {
    const row = numbersOf(a.cells, 'row1');
    const other = Array.from({ length: 75 }, (_, i) => i + 1).find((n) => !a.cells.includes(n))!;
    const e = caught(() => detectWinners({ cards: [a], drawnBefore: row, ball: other, patterns: ['row1'] }));
    assert.equal(e.code, 'already_complete');
    assert.equal(e.cartelaNumber, 17);
    assert.equal(e.message.replace('cartela 17', '').match(/[0-9]/), null, 'no ball in the message');
  });
});

describe('winner detection: several cards', () => {
  test('every card completed by the same ball is a candidate, ascending by cartela number; others are not', () => {
    const a = card(300, 2);
    const b: SoldCard = { cartelaNumber: 9, cells: [...a.cells] }; // holds the same row1 as a, so the same ball completes both
    const c = card(55, 3);
    const [last, ...rest] = numbersOf(a.cells, 'row1');
    assert.notDeepEqual([...numbersOf(c.cells, 'row1')].sort(), [last!, ...rest].sort(), 'c does not share the row');
    const r = detectWinners({ cards: [a, c, b], drawnBefore: rest, ball: last!, patterns: ['row1'] });
    assert.deepEqual(r.map((x) => x.cartelaNumber), [9, 300]);
    assert.deepEqual(candidateCartelas(r), [9, 300]);
  });

  test('no cards sold: no candidate', () => {
    assert.deepEqual(detectWinners({ cards: [], drawnBefore: [], ball: 1, patterns: ALL }), []);
  });
});

describe('winner detection: inputs are refused, never guessed', () => {
  const a = card(1, 4);
  const ok = { cards: [a], drawnBefore: [] as number[], ball: 1, patterns: ['row1'] as PatternId[] };
  const cases: ReadonlyArray<[string, Partial<Parameters<typeof detectWinners>[0]>, string]> = [
    ['no pattern', { patterns: [] }, 'invalid_patterns'],
    ['patterns out of canonical order', { patterns: ['colB', 'row1'] }, 'invalid_patterns'],
    ['an unknown pattern', { patterns: ['row6' as PatternId] }, 'invalid_patterns'],
    ['ball 0', { ball: 0 }, 'invalid_ball'],
    ['ball 76', { ball: 76 }, 'invalid_ball'],
    ['ball 1.5', { ball: 1.5 }, 'invalid_ball'],
    ['a ball already drawn', { drawnBefore: [1], ball: 1 }, 'ball_already_drawn'],
    ['a history with a repeated ball', { drawnBefore: [2, 2], ball: 3 }, 'invalid_history'],
    ['a history with ball 80', { drawnBefore: [80], ball: 3 }, 'invalid_history'],
    ['a card with 23 numbers', { cards: [{ cartelaNumber: 1, cells: a.cells.slice(1) }] }, 'invalid_card'],
    ['a card with a number in the wrong column', { cards: [{ cartelaNumber: 1, cells: [75, ...a.cells.slice(1)] }] }, 'invalid_card'],
    ['cartela 0', { cards: [{ cartelaNumber: 0, cells: a.cells }] }, 'invalid_card'],
    ['cartela 401', { cards: [{ cartelaNumber: 401, cells: a.cells }] }, 'invalid_card'],
    ['the same cartela twice', { cards: [a, a] }, 'duplicate_card'],
  ];
  for (const [name, change, code] of cases) {
    test(name, () => assert.equal(caught(() => detectWinners({ ...ok, ...change })).code, code));
  }
  test('every 75th ball: refused when 75 balls are already drawn', () => {
    const all = Array.from({ length: 75 }, (_, i) => i + 1);
    assert.equal(caught(() => detectWinners({ ...ok, cards: [], drawnBefore: all, ball: 1 })).code, 'invalid_history');
  });
});

// Brute force from the RULES.md table: the cards completed by ball k and by no earlier ball, the first k with any.
function bruteForce(cards: readonly SoldCard[], order: readonly number[], patterns: readonly PatternId[]): { k: number; winners: Map<number, PatternId[]> } | null {
  const doneAt = (c: SoldCard, upto: number): PatternId[] => {
    const drawn = new Set(order.slice(0, upto));
    return ALL.filter((id) => patterns.includes(id) && numbersOf(c.cells, id).every((n) => drawn.has(n)));
  };
  for (let k = 1; k <= order.length; k += 1) {
    const winners = new Map<number, PatternId[]>();
    for (const c of cards) if (doneAt(c, k - 1).length === 0 && doneAt(c, k).length > 0) winners.set(c.cartelaNumber, doneAt(c, k));
    if (winners.size > 0) return { k, winners };
  }
  return null;
}

function shuffled(rng: Rng): number[] {
  const a = Array.from({ length: 75 }, (_, i) => i + 1);
  for (let i = a.length - 1; i > 0; i -= 1) {
    const j = rng(i + 1);
    [a[i], a[j]] = [a[j]!, a[i]!];
  }
  return a;
}

describe('winner detection: generated rounds against a brute-force scan of RULES.md', () => {
  test('200 rounds: random cards, random ball order, random pattern selection; detection stops at the first completing ball', () => {
    const rng = seededRng(20261207);
    for (let round = 0; round < 200; round += 1) {
      const count = 1 + rng(40);
      const cards = Array.from({ length: count }, (_, i) => ({ cartelaNumber: 1 + i * 7 + rng(7), cells: generateCells(rng) }));
      const patterns = ALL.filter(() => rng(3) === 0);
      if (patterns.length === 0) patterns.push(ALL[rng(ALL.length)]!);
      const order = shuffled(rng);
      const want = bruteForce(cards, order, patterns);
      let got: { k: number; winners: Map<number, readonly PatternId[]> } | null = null;
      for (let k = 1; k <= 75 && got === null; k += 1) {
        const r = detectWinners({ cards, drawnBefore: order.slice(0, k - 1), ball: order[k - 1]!, patterns });
        if (r.length > 0) got = { k, winners: new Map(r.map((c) => [c.cartelaNumber, c.patterns])) };
      }
      assert.deepEqual(got === null ? null : { k: got.k, winners: [...got.winners] }, want === null ? null : { k: want.k, winners: [...want.winners].sort((x, y) => x[0] - y[0]) }, `round ${round}`);
    }
  });
});

// WIN CHECK (owner approval 2026-12-09): detectWinners with the last ball drawn, over every sold card. Read only.
describe('WIN CHECK: every sold card on the balls drawn so far', () => {
  const a = card(17, 1);
  const b = card(31, 2);
  const row1 = numbersOf(a.cells, 'row1');
  const others = (exclude: readonly number[], n: number) => { // n balls that are on neither card, so they complete nothing
    const on = new Set([...a.cells, ...b.cells, ...exclude]);
    return Array.from({ length: 75 }, (_, i) => i + 1).filter((x) => !on.has(x)).slice(0, n);
  };

  test('a card whose selected pattern the last ball completed is a winner, with the pattern', () => {
    const drawn = [...others(row1, 3), ...row1];
    assert.deepEqual(winCheck({ cards: [a, b], drawn, patterns: ['row1'] }), { ok: true, winners: [{ cartelaNumber: 17, patterns: ['row1'] }] }, 'cartela 31 is sold too, not complete');
  });

  test('a card that completes no selected pattern is not a winner; a pattern that is not selected does not count', () => {
    const drawn = [...others(row1, 3), ...row1];
    assert.deepEqual(winCheck({ cards: [b], drawn, patterns: ['row1'] }), { ok: true, winners: [] }, 'cartela 31 alone: no winner');
    assert.deepEqual(winCheck({ cards: [a], drawn, patterns: ['colB'] }), { ok: true, winners: [] }, 'row1 complete, but only colB selected');
    assert.deepEqual(winCheck({ cards: [a], drawn: row1.slice(0, 4), patterns: ['row1'] }), { ok: true, winners: [] }, 'one number short');
  });

  test('several cards completed by the same last ball are all winners, ascending, each once with all its patterns', () => {
    const twin: SoldCard = { cartelaNumber: 5, cells: a.cells }; // the same numbers on another cartela: both complete together
    const drawn = [...others(row1, 2), ...row1];
    const r = winCheck({ cards: [a, twin], drawn, patterns: ['row1', 'colB'] });
    assert.deepEqual(r, { ok: true, winners: [{ cartelaNumber: 5, patterns: ['row1'] }, { cartelaNumber: 17, patterns: ['row1'] }] });
  });

  test('no draw, no sold card: no winner; sold cards with no selection: a reported fault, not a guess', () => {
    assert.deepEqual(winCheck({ cards: [a], drawn: [], patterns: ['row1'] }), { ok: true, winners: [] });
    assert.deepEqual(winCheck({ cards: [], drawn: row1, patterns: ['row1'] }), { ok: true, winners: [] });
    assert.deepEqual(winCheck({ cards: [a], drawn: row1, patterns: null }), { ok: false, fault: 'invalid_patterns', cartelaNumber: null });
  });

  test('a card already complete before the last ball (a draw went unchecked) is reported as a fault with its cartela, never as a winner', () => {
    const drawn = [...row1, ...others(row1, 1)];
    assert.deepEqual(winCheck({ cards: [a], drawn, patterns: ['row1'] }), { ok: false, fault: 'already_complete', cartelaNumber: 17 });
    assert.deepEqual(winCheck({ cards: [a, { ...a }], drawn: row1, patterns: ['row1'] }), { ok: false, fault: 'duplicate_card', cartelaNumber: 17 }, 'a cartela listed twice');
  });

  test('the same input always gives the same answer (a repeated check changes nothing)', () => {
    const drawn = [...others(row1, 3), ...row1];
    const input = { cards: [a, b], drawn, patterns: ['row1'] as PatternId[] };
    assert.deepEqual(winCheck(input), winCheck(input));
  });
});
