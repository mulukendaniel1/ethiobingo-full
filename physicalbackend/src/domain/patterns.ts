// Winning patterns (P5-C). Pure functions: the 13 patterns a main admin may select for a round, the validation of a selection, and
// the checker that tells which selected patterns a card has completed. No I/O.
//
// Layout: the card layout of src/domain/cardDeck.ts. 25 positions in reading order, position = 5 x row + column, columns B I N G O;
// position 12 (row 3, column N) is the free centre and counts as marked. A pattern is a list of positions; it is complete when every
// position other than the free centre holds a drawn number.
//
// One source: PATTERNS below. Migration 0009 returns the same ids (physical_pattern_codes) and positions (physical_pattern_positions);
// test/pg.pattern.test.ts compares them. GET /patterns serves this list to the dashboard, which holds no copy of its own.
// Canonical order is the order of PATTERNS: a selection is stored, audited and shown in it, whatever order the request used.
// The checker is not wired to draws yet (detection comes in P5-F).
import { FREE_POSITION } from './cardDeck.ts';

export interface PatternDefinition {
  readonly id: PatternId;
  readonly label: string;
  readonly positions: readonly number[]; // ascending, 0..24
}

export const PATTERN_IDS = ['row1', 'row2', 'row3', 'row4', 'row5', 'colB', 'colI', 'colN', 'colG', 'colO', 'diag1', 'diag2', 'corners'] as const;
export type PatternId = (typeof PATTERN_IDS)[number];

const row = (r: number): number[] => [0, 1, 2, 3, 4].map((c) => r * 5 + c);
const col = (c: number): number[] => [0, 1, 2, 3, 4].map((r) => r * 5 + c);

export const PATTERNS: readonly PatternDefinition[] = Object.freeze([
  { id: 'row1', label: 'Row 1', positions: row(0) },
  { id: 'row2', label: 'Row 2', positions: row(1) },
  { id: 'row3', label: 'Row 3', positions: row(2) },
  { id: 'row4', label: 'Row 4', positions: row(3) },
  { id: 'row5', label: 'Row 5', positions: row(4) },
  { id: 'colB', label: 'Column B', positions: col(0) },
  { id: 'colI', label: 'Column I', positions: col(1) },
  { id: 'colN', label: 'Column N', positions: col(2) },
  { id: 'colG', label: 'Column G', positions: col(3) },
  { id: 'colO', label: 'Column O', positions: col(4) },
  { id: 'diag1', label: 'Diagonal top-left to bottom-right', positions: [0, 6, 12, 18, 24] },
  { id: 'diag2', label: 'Diagonal top-right to bottom-left', positions: [4, 8, 12, 16, 20] },
  { id: 'corners', label: 'Four corners', positions: [0, 4, 20, 24] },
].map((p) => Object.freeze({ ...p, positions: Object.freeze([...p.positions]) })) as PatternDefinition[]);

export const PATTERN_COUNT = PATTERN_IDS.length; // 13: a selection holds 1 to 13 patterns

const BY_ID: ReadonlyMap<string, PatternDefinition> = new Map(PATTERNS.map((p) => [p.id, p]));

export function isPatternId(value: unknown): value is PatternId {
  return typeof value === 'string' && BY_ID.has(value);
}

export function patternById(id: PatternId): PatternDefinition {
  return BY_ID.get(id)!;
}

// The numbers a card needs for this pattern: its positions without the free centre (5, or 4 when the centre is part of it).
// Plan v4 win.determined patternCells (owner approval 2026-12-09): the card positions (0 to 24, reading order) covered by the given
// winning patterns, ascending, each once. Migration 0020 builds the same list in SQL from physical_pattern_positions (0009).
export function patternCells(ids: readonly PatternId[]): number[] {
  return [...new Set(ids.flatMap((id) => patternById(id).positions))].sort((a, b) => a - b);
}

export function numbersNeeded(id: PatternId): number {
  return patternById(id).positions.filter((p) => p !== FREE_POSITION).length;
}

// The stored cell index (0..23) of a position, or null for the free centre.
export function cellOfPosition(position: number): number | null {
  if (!Number.isInteger(position) || position < 0 || position > 24) throw new RangeError('a position is a whole number from 0 to 24');
  if (position === FREE_POSITION) return null;
  return position < FREE_POSITION ? position : position - 1;
}

export type SelectionFailure = 'not_a_list' | 'empty' | 'too_many' | 'not_a_string' | 'unknown' | 'duplicate';

// A selection from a request: an array of 1 to 13 known, distinct ids, in any order. Returned in canonical order.
export function validateSelection(value: unknown): { readonly ok: true; readonly patterns: readonly PatternId[] } | { readonly ok: false; readonly reason: SelectionFailure } {
  if (!Array.isArray(value)) return { ok: false, reason: 'not_a_list' };
  if (value.length === 0) return { ok: false, reason: 'empty' };
  if (value.length > PATTERN_COUNT) return { ok: false, reason: 'too_many' };
  const seen = new Set<string>();
  for (const v of value) {
    if (typeof v !== 'string') return { ok: false, reason: 'not_a_string' };
    if (!isPatternId(v)) return { ok: false, reason: 'unknown' };
    if (seen.has(v)) return { ok: false, reason: 'duplicate' };
    seen.add(v);
  }
  return { ok: true, patterns: PATTERN_IDS.filter((id) => seen.has(id)) };
}

// True when the list is already a valid selection in canonical order (how it is stored).
export function isCanonicalSelection(value: unknown): value is readonly PatternId[] {
  const r = validateSelection(value);
  return r.ok && r.patterns.length === (value as unknown[]).length && r.patterns.every((id, i) => id === (value as unknown[])[i]);
}

// The selected patterns a card has completed, in canonical order. `cells` is the stored card (24 numbers, c0..c23), `drawn` the balls
// drawn so far. A card that completes several patterns is still one winning card: the caller counts the card, not the patterns.
export function completedPatterns(cells: readonly number[], drawn: Iterable<number>, selected: readonly PatternId[]): PatternId[] {
  if (cells.length !== 24) throw new RangeError('a card has 24 numbers');
  const marked = new Set<number>(drawn);
  const chosen = new Set<string>(selected);
  return PATTERNS.filter((p) => chosen.has(p.id) && p.positions.every((pos) => {
    const cell = cellOfPosition(pos);
    return cell === null || marked.has(cells[cell]!);
  })).map((p) => p.id);
}
