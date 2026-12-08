// P5-B1: the pure card deck rules (src/domain/cardDeck.ts). The same rules in PostgreSQL are compared in test/pg.deck.test.ts.
import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import {
  CELL_COUNT,
  DECK_SIZE,
  FREE_POSITION,
  cardFingerprint,
  cellsToGrid,
  columnOfCell,
  columnRange,
  deckHash,
  deckLabel,
  fingerprintInput,
  generateCells,
  generateDeck,
  isValidCells,
  positionOfCell,
  seededRng,
  DeckGenerationError,
} from '../src/domain/cardDeck.ts';

// The approved test vector (P5-B preflight, section 10): deck 1, card 7, every column in ascending order.
const VECTOR = [1, 16, 31, 46, 61, 2, 17, 32, 47, 62, 3, 18, 48, 63, 4, 19, 33, 49, 64, 5, 20, 34, 50, 65];

describe('card layout', () => {
  test('24 cells, the free centre is position 12, cell i is position i before it and i + 1 after it', () => {
    assert.equal(CELL_COUNT, 24);
    assert.equal(FREE_POSITION, 12);
    assert.deepEqual(Array.from({ length: 24 }, (_, i) => positionOfCell(i)), [...Array.from({ length: 12 }, (_, i) => i), ...Array.from({ length: 12 }, (_, i) => i + 13)]);
  });

  test('columns B I N G O hold 1-15, 16-30, 31-45, 46-60, 61-75; N has 4 cells, the others 5', () => {
    assert.deepEqual([0, 1, 2, 3, 4].map(columnRange), [{ min: 1, max: 15 }, { min: 16, max: 30 }, { min: 31, max: 45 }, { min: 46, max: 60 }, { min: 61, max: 75 }]);
    const perColumn = [0, 0, 0, 0, 0];
    for (let i = 0; i < 24; i += 1) perColumn[columnOfCell(i)]! += 1;
    assert.deepEqual(perColumn, [5, 5, 4, 5, 5]);
  });

  test('isValidCells accepts the vector and refuses every broken card', () => {
    assert.equal(isValidCells(VECTOR), true);
    assert.equal(isValidCells(VECTOR.slice(0, 23)), false, '23 cells');
    assert.equal(isValidCells([...VECTOR, 70]), false, '25 cells');
    assert.equal(isValidCells(VECTOR.map((c, i) => (i === 0 ? 16 : c))), false, 'B holds an I number');
    assert.equal(isValidCells(VECTOR.map((c, i) => (i === 5 ? 1 : c))), false, 'a number twice');
    assert.equal(isValidCells(VECTOR.map((c, i) => (i === 3 ? 46.5 : c))), false, 'not a whole number');
    assert.equal(isValidCells(VECTOR.map((c, i) => (i === 3 ? '46' : c))), false, 'a string');
    assert.equal(isValidCells('1,2,3'), false);
    assert.equal(isValidCells(null), false);
  });

  test('cellsToGrid puts null in the centre and the cells around it in reading order', () => {
    const g = cellsToGrid(VECTOR);
    assert.deepEqual(g, [[1, 16, 31, 46, 61], [2, 17, 32, 47, 62], [3, 18, null, 48, 63], [4, 19, 33, 49, 64], [5, 20, 34, 50, 65]]);
  });
});

describe('fingerprint and deck hash', () => {
  test('the approved test vector: deck 1, card 7 -> ae4167c8', () => {
    assert.equal(fingerprintInput(1, 7, VECTOR), '1|7|1,16,31,46,61,2,17,32,47,62,3,18,48,63,4,19,33,49,64,5,20,34,50,65');
    assert.equal(createHash('sha256').update(fingerprintInput(1, 7, VECTOR), 'ascii').digest('hex'), 'ae4167c8368a43736b2e398994550525c7d19505f9a59b6fe02c13b9d6898596');
    assert.equal(cardFingerprint(1, 7, VECTOR), 'ae4167c8');
  });

  test('the fingerprint depends on the deck id and the card number, not only on the cells', () => {
    assert.notEqual(cardFingerprint(2, 7, VECTOR), cardFingerprint(1, 7, VECTOR));
    assert.notEqual(cardFingerprint(1, 8, VECTOR), cardFingerprint(1, 7, VECTOR));
    assert.match(cardFingerprint(1, 7, VECTOR), /^[0-9a-f]{8}$/);
  });

  test('deck hash: SHA-256 over "<number>|<cells>" lines in number order joined by a line feed', () => {
    const cards = [VECTOR, [...VECTOR].reverse().map((_, i) => VECTOR[i]!)];
    const text = `1|${cards[0]!.join(',')}\n2|${cards[1]!.join(',')}`;
    assert.equal(deckHash(cards), createHash('sha256').update(text, 'ascii').digest('hex'));
  });

  test('deckLabel is D and the id', () => {
    assert.equal(deckLabel(1), 'D1');
    assert.equal(deckLabel(12), 'D12');
  });
});

describe('generation', () => {
  test('a generated card is valid, and the numbers of a column are not always ascending (random order, P-2)', () => {
    const rng = seededRng(42);
    let unordered = 0;
    for (let k = 0; k < 50; k += 1) {
      const c = generateCells(rng);
      assert.equal(isValidCells(c), true);
      const b = [0, 5, 10, 14, 19].map((i) => c[i]!);
      if (b.some((v, i) => i > 0 && v < b[i - 1]!)) unordered += 1;
    }
    assert.ok(unordered > 0);
  });

  test('a deck: 400 cards numbered 1 to 400, 400 different grids and fingerprints, the hash matches the cards', () => {
    const d = generateDeck(3, seededRng(1));
    assert.equal(d.cards.length, DECK_SIZE);
    assert.deepEqual(d.cards.map((c) => c.number), Array.from({ length: 400 }, (_, i) => i + 1));
    assert.equal(new Set(d.cards.map((c) => c.cells.join(','))).size, 400);
    assert.equal(new Set(d.cards.map((c) => c.fingerprint)).size, 400);
    for (const c of d.cards) {
      assert.equal(isValidCells(c.cells), true);
      assert.equal(c.fingerprint, cardFingerprint(3, c.number, c.cells));
    }
    assert.equal(d.deckHash, deckHash(d.cards.map((c) => c.cells)));
  });

  test('a seeded generator is reproducible; another seed gives another deck', () => {
    assert.equal(generateDeck(1, seededRng(7)).deckHash, generateDeck(1, seededRng(7)).deckHash);
    assert.notEqual(generateDeck(1, seededRng(7)).deckHash, generateDeck(1, seededRng(8)).deckHash);
  });

  test('a repeated grid is drawn again', () => {
    // An rng that gives the same card twice, then fresh draws: card 2 must not repeat card 1.
    const recorded: number[] = [];
    const source = seededRng(5);
    const first = generateCells((n) => {
      const v = source(n);
      recorded.push(v);
      return v;
    });
    const k = recorded.length;
    const fresh = seededRng(6);
    let calls = 0;
    const rng = (n: number) => {
      calls += 1;
      return calls <= 2 * k ? recorded[(calls - 1) % k]! : fresh(n);
    };
    const d = generateDeck(1, rng);
    assert.deepEqual(d.cards[0]!.cells, first);
    assert.notDeepEqual(d.cards[1]!.cells, first);
  });

  test('an rng that can never give a new grid stops with DeckGenerationError', () => {
    assert.throws(() => generateDeck(1, () => 0), DeckGenerationError);
  });

  test('a bad deck id or an rng outside its range is refused', () => {
    assert.throws(() => generateDeck(0), RangeError);
    assert.throws(() => generateDeck(1.5), RangeError);
    assert.throws(() => generateCells(() => 99), RangeError);
  });
});
