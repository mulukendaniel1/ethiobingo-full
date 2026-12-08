// Card decks (P5-B1). Pure functions: the card layout, generation of a deck of 400 cards, the fingerprint and the deck hash.
// Migration 0008 (physical_card_cells_valid, physical_card_fingerprint, physical_deck_hash) checks the same rules and computes the
// same values; test/domain.cardDeck.test.ts and test/pg.deck.test.ts compare the two.
//
// Layout (owner approval P5-B1). 25 positions in reading order, position = 5 x row + column, columns B I N G O. Position 12 (row 3,
// column N) is the free centre and holds no number. A card is stored as 24 cells c0..c23: c_i is position i for i = 0..11 and position
// i + 1 for i = 12..23. Column ranges B 1-15, I 16-30, N 31-45, G 46-60, O 61-75. B, I, G and O hold 5 numbers, N holds 4. Within a
// column the numbers are in random order (decision P-2).
//
// The fingerprint identifies a printed card. It is not a secret and not an authentication: it grants nothing.
import { createHash, randomInt } from 'node:crypto';
import { CARTELA_MAX } from './cartela.ts';

export const DECK_SIZE = CARTELA_MAX; // 400 cards, numbered 1 to 400
export const CELL_COUNT = 24;
export const FREE_POSITION = 12;
export const COLUMN_LETTERS = ['B', 'I', 'N', 'G', 'O'] as const;
export const COLUMN_SIZE = 15;
export const FINGERPRINT_LENGTH = 8;
const MAX_ATTEMPTS = 1000; // per card, before generation gives up (never reached in practice)

export type Rng = (maxExclusive: number) => number;

// Position (0..24) of cell i (0..23).
export function positionOfCell(i: number): number {
  return i < FREE_POSITION ? i : i + 1;
}

// Column (0..4, B..O) of cell i.
export function columnOfCell(i: number): number {
  return positionOfCell(i) % 5;
}

// The inclusive number range of a column.
export function columnRange(column: number): { readonly min: number; readonly max: number } {
  return { min: column * COLUMN_SIZE + 1, max: column * COLUMN_SIZE + COLUMN_SIZE };
}

// True when the cells form a valid card: 24 integers, each in its column range, all different.
export function isValidCells(cells: unknown): cells is readonly number[] {
  if (!Array.isArray(cells) || cells.length !== CELL_COUNT) return false;
  const seen = new Set<number>();
  for (let i = 0; i < CELL_COUNT; i += 1) {
    const c: unknown = cells[i];
    if (typeof c !== 'number' || !Number.isInteger(c)) return false;
    const r = columnRange(columnOfCell(i));
    if (c < r.min || c > r.max || seen.has(c)) return false;
    seen.add(c);
  }
  return true;
}

// The card as a 5 x 5 grid by rows, with null in the free centre.
export function cellsToGrid(cells: readonly number[]): (number | null)[][] {
  const grid: (number | null)[][] = [];
  for (let row = 0; row < 5; row += 1) {
    const line: (number | null)[] = [];
    for (let col = 0; col < 5; col += 1) {
      const p = row * 5 + col;
      line.push(p === FREE_POSITION ? null : cells[p < FREE_POSITION ? p : p - 1]!);
    }
    grid.push(line);
  }
  return grid;
}

// The ASCII text the fingerprint is computed over: '<deckId>|<number>|<c0>,...,<c23>'.
export function fingerprintInput(deckId: number, cardNumber: number, cells: readonly number[]): string {
  return `${deckId}|${cardNumber}|${cells.join(',')}`;
}

export function cardFingerprint(deckId: number, cardNumber: number, cells: readonly number[]): string {
  return createHash('sha256').update(fingerprintInput(deckId, cardNumber, cells), 'ascii').digest('hex').slice(0, FINGERPRINT_LENGTH);
}

// SHA-256 hex over the lines '<number>|<c0>,...,<c23>' in number order, joined by '\n'. `cards[k]` is card number k + 1.
export function deckHash(cards: readonly (readonly number[])[]): string {
  return createHash('sha256').update(cards.map((cells, k) => `${k + 1}|${cells.join(',')}`).join('\n'), 'ascii').digest('hex');
}

// One random card. Each column takes distinct numbers from its range in random order.
export function generateCells(rng: Rng = randomInt): number[] {
  const columns: number[][] = [];
  for (let col = 0; col < 5; col += 1) {
    const { min } = columnRange(col);
    const pool: number[] = [];
    for (let k = 0; k < COLUMN_SIZE; k += 1) pool.push(min + k);
    const need = col === 2 ? 4 : 5;
    const picked: number[] = [];
    for (let k = 0; k < need; k += 1) {
      const j = rng(pool.length);
      if (!Number.isInteger(j) || j < 0 || j >= pool.length) throw new RangeError('rng returned a value outside [0, maxExclusive)');
      picked.push(pool.splice(j, 1)[0]!);
    }
    columns.push(picked);
  }
  const next = [0, 0, 0, 0, 0];
  const cells: number[] = [];
  for (let i = 0; i < CELL_COUNT; i += 1) {
    const col = columnOfCell(i);
    cells.push(columns[col]![next[col]!]!);
    next[col]! += 1;
  }
  return cells;
}

export class DeckGenerationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'DeckGenerationError';
  }
}

export interface GeneratedCard {
  readonly number: number;
  readonly cells: readonly number[];
  readonly fingerprint: string;
}

export interface GeneratedDeck {
  readonly deckId: number;
  readonly cards: readonly GeneratedCard[]; // card numbers 1 to 400, in order
  readonly deckHash: string;
}

// 400 cards with 400 different grids and 400 different fingerprints for this deck id. A card that repeats an earlier grid or
// fingerprint is drawn again.
export function generateDeck(deckId: number, rng: Rng = randomInt): GeneratedDeck {
  if (!Number.isSafeInteger(deckId) || deckId < 1) throw new RangeError('deck id must be a whole number from 1');
  const grids = new Set<string>();
  const prints = new Set<string>();
  const cards: GeneratedCard[] = [];
  for (let n = 1; n <= DECK_SIZE; n += 1) {
    let card: GeneratedCard | null = null;
    for (let attempt = 0; attempt < MAX_ATTEMPTS && card === null; attempt += 1) {
      const cells = generateCells(rng);
      const key = cells.join(',');
      const fingerprint = cardFingerprint(deckId, n, cells);
      if (!grids.has(key) && !prints.has(fingerprint)) {
        grids.add(key);
        prints.add(fingerprint);
        card = { number: n, cells, fingerprint };
      }
    }
    if (card === null) throw new DeckGenerationError(`card ${n}: no new grid after ${MAX_ATTEMPTS} attempts`);
    cards.push(card);
  }
  return { deckId, cards, deckHash: deckHash(cards.map((c) => c.cells)) };
}

// A reproducible generator for tests and the fixture (mulberry32). Never used for a real deck.
export function seededRng(seed: number): Rng {
  let a = seed >>> 0;
  return (maxExclusive: number) => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    const r = ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    return Math.floor(r * maxExclusive);
  };
}

export function deckLabel(deckId: number): string {
  return `D${deckId}`;
}
