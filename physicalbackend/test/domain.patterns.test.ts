// P5-C: the 13 winning patterns, selection validation and the completion checker (src/domain/patterns.ts). No I/O.
// The SQL copy of the same definitions (migration 0009) is compared in test/pg.pattern.test.ts.
import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { FREE_POSITION, cellsToGrid, generateCells, positionOfCell, seededRng } from '../src/domain/cardDeck.ts';
import {
  PATTERNS,
  PATTERN_COUNT,
  PATTERN_IDS,
  cellOfPosition,
  completedPatterns,
  isCanonicalSelection,
  isPatternId,
  numbersNeeded,
  patternById,
  validateSelection,
  type PatternId,
} from '../src/domain/patterns.ts';

describe('the 13 patterns', () => {
  test('exactly the approved ids, in canonical order, with their labels', () => {
    assert.deepEqual([...PATTERN_IDS], ['row1', 'row2', 'row3', 'row4', 'row5', 'colB', 'colI', 'colN', 'colG', 'colO', 'diag1', 'diag2', 'corners']);
    assert.equal(PATTERN_COUNT, 13);
    assert.deepEqual(PATTERNS.map((p) => p.id), [...PATTERN_IDS]);
    assert.deepEqual(PATTERNS.map((p) => p.label), [
      'Row 1', 'Row 2', 'Row 3', 'Row 4', 'Row 5', 'Column B', 'Column I', 'Column N', 'Column G', 'Column O',
      'Diagonal top-left to bottom-right', 'Diagonal top-right to bottom-left', 'Four corners',
    ]);
  });

  test('positions: rows, columns, both diagonals and the four corners of the 5 x 5 card', () => {
    assert.deepEqual(patternById('row1').positions, [0, 1, 2, 3, 4]);
    assert.deepEqual(patternById('row3').positions, [10, 11, 12, 13, 14]);
    assert.deepEqual(patternById('row5').positions, [20, 21, 22, 23, 24]);
    assert.deepEqual(patternById('colB').positions, [0, 5, 10, 15, 20]);
    assert.deepEqual(patternById('colN').positions, [2, 7, 12, 17, 22]);
    assert.deepEqual(patternById('colO').positions, [4, 9, 14, 19, 24]);
    assert.deepEqual(patternById('diag1').positions, [0, 6, 12, 18, 24]);
    assert.deepEqual(patternById('diag2').positions, [4, 8, 12, 16, 20]);
    assert.deepEqual(patternById('corners').positions, [0, 4, 20, 24]);
    for (const p of PATTERNS) {
      assert.deepEqual([...p.positions], [...p.positions].sort((a, b) => a - b), `${p.id} ascending`);
      assert.equal(new Set(p.positions).size, p.positions.length, `${p.id} distinct`);
      for (const pos of p.positions) assert.ok(Number.isInteger(pos) && pos >= 0 && pos <= 24, `${p.id} ${pos}`);
    }
  });

  test('numbers needed: 4 when the free centre is part of the pattern, otherwise every position', () => {
    const needs = Object.fromEntries(PATTERN_IDS.map((id) => [id, numbersNeeded(id)]));
    assert.deepEqual(needs, { row1: 5, row2: 5, row3: 4, row4: 5, row5: 5, colB: 5, colI: 5, colN: 4, colG: 5, colO: 5, diag1: 4, diag2: 4, corners: 4 });
  });

  test('the definitions are frozen', () => {
    assert.ok(Object.isFrozen(PATTERNS));
    for (const p of PATTERNS) {
      assert.ok(Object.isFrozen(p), p.id);
      assert.ok(Object.isFrozen(p.positions), p.id);
    }
    assert.throws(() => (PATTERNS as unknown as unknown[]).push('x'), TypeError);
  });

  test('isPatternId accepts the 13 ids only', () => {
    for (const id of PATTERN_IDS) assert.ok(isPatternId(id), id);
    for (const v of ['ROW1', 'row6', 'col b', 'diag', '', ' row1', null, 1, undefined, {}]) assert.ok(!isPatternId(v), String(v));
  });
});

describe('cellOfPosition', () => {
  test('is the inverse of the card layout (positionOfCell), and the centre has no cell', () => {
    for (let i = 0; i < 24; i++) assert.equal(cellOfPosition(positionOfCell(i)), i);
    assert.equal(cellOfPosition(FREE_POSITION), null);
    assert.equal(cellOfPosition(11), 11);
    assert.equal(cellOfPosition(13), 12);
    for (const bad of [-1, 25, 1.5, Number.NaN]) assert.throws(() => cellOfPosition(bad), RangeError, String(bad));
  });
});

describe('validateSelection', () => {
  test('1 to 13 known, distinct ids, in any order, come back in canonical order', () => {
    assert.deepEqual(validateSelection(['corners', 'row1']), { ok: true, patterns: ['row1', 'corners'] });
    assert.deepEqual(validateSelection(['diag2']), { ok: true, patterns: ['diag2'] });
    assert.deepEqual(validateSelection([...PATTERN_IDS].reverse()), { ok: true, patterns: [...PATTERN_IDS] });
  });

  test('every refusal has its own reason', () => {
    const cases: Array<[unknown, string]> = [
      ['row1', 'not_a_list'], [null, 'not_a_list'], [{ 0: 'row1', length: 1 }, 'not_a_list'],
      [[], 'empty'],
      [[...PATTERN_IDS, 'row1'], 'too_many'],
      [['row1', 7], 'not_a_string'], [[null], 'not_a_string'],
      [['row1', 'row6'], 'unknown'], [['Row1'], 'unknown'],
      [['row1', 'row1'], 'duplicate'],
    ];
    for (const [value, reason] of cases) assert.deepEqual(validateSelection(value), { ok: false, reason }, JSON.stringify(value));
  });

  test('isCanonicalSelection: valid and already in canonical order', () => {
    assert.ok(isCanonicalSelection(['row1', 'corners']));
    assert.ok(isCanonicalSelection([...PATTERN_IDS]));
    assert.ok(!isCanonicalSelection(['corners', 'row1']), 'out of order');
    assert.ok(!isCanonicalSelection([]));
    assert.ok(!isCanonicalSelection(['row1', 'row1']));
    assert.ok(!isCanonicalSelection('row1'));
  });
});

describe('completedPatterns', () => {
  const cells = generateCells(seededRng(42));
  const grid = cellsToGrid(cells);
  const numbersAt = (positions: readonly number[]) => positions.map((p) => grid[Math.floor(p / 5)]![p % 5]).filter((n): n is number => n !== null);

  test('a pattern is complete when every position except the free centre holds a drawn number', () => {
    for (const p of PATTERNS) {
      const need = numbersAt(p.positions);
      assert.equal(need.length, numbersNeeded(p.id), p.id);
      assert.deepEqual(completedPatterns(cells, need, [p.id]), [p.id], p.id);
      assert.deepEqual(completedPatterns(cells, need.slice(1), [p.id]), [], `${p.id} one number short`);
    }
  });

  test('only selected patterns count, in canonical order; several completed patterns are all listed', () => {
    const drawn = numbersAt([...patternById('row1').positions, ...patternById('colB').positions]);
    assert.deepEqual(completedPatterns(cells, drawn, ['colB', 'row1', 'corners']), ['row1', 'colB']);
    assert.deepEqual(completedPatterns(cells, drawn, ['row2']), []);
    assert.deepEqual(completedPatterns(cells, drawn, []), []);
  });

  test('numbers that are not on the card change nothing; a card must have 24 numbers', () => {
    const others = Array.from({ length: 75 }, (_, i) => i + 1).filter((n) => !cells.includes(n));
    assert.deepEqual(completedPatterns(cells, others, [...PATTERN_IDS]), []);
    assert.throws(() => completedPatterns(cells.slice(1), [], ['row1']), RangeError);
  });
});

describe('plan v4 patternCells', () => {
  test('the positions the winning patterns cover, ascending, each once', async () => {
    const { patternCells } = await import('../src/domain/patterns.ts');
    assert.deepEqual(patternCells(['row1']), [0, 1, 2, 3, 4]);
    assert.deepEqual(patternCells(['corners']), [0, 4, 20, 24]);
    assert.deepEqual(patternCells(['row1', 'colB']), [0, 1, 2, 3, 4, 5, 10, 15, 20]);
    assert.deepEqual(patternCells(['diag1', 'diag2']), [0, 4, 6, 8, 12, 16, 18, 20, 24]);
    assert.deepEqual(patternCells([]), []);
  });
});
