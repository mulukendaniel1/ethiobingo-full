// Number drawing rules. Pure functions. Randomness and hashing come from node:crypto, and the random source can be replaced in tests.
// RULES.md: balls are 1 to 75. A ball is drawn at most once per round. `auto` and `manual-server` rounds commit to the whole ball
// order with a hash when the round starts and reveal it when the round ends. `manual-keyed` rounds have no server order, because
// the operator types the number from a physical ball machine. Undrawn numbers are never sent to any client.
import { createHash, randomBytes, randomInt, timingSafeEqual } from 'node:crypto';

export const BALL_MIN = 1;
export const BALL_MAX = 75;
export const BALL_COUNT = BALL_MAX - BALL_MIN + 1;

export const DRAW_MODES = ['auto', 'manual-server', 'manual-keyed'] as const;
export type DrawMode = (typeof DRAW_MODES)[number];
export type DrawSource = 'server' | 'keyed';

export function parseDrawMode(value: unknown): DrawMode | null {
  return typeof value === 'string' && (DRAW_MODES as readonly string[]).includes(value) ? (value as DrawMode) : null;
}

// Who picks the ball in each mode. It decides the source recorded with every draw.
export function drawSourceFor(mode: DrawMode): DrawSource {
  return mode === 'manual-keyed' ? 'keyed' : 'server';
}

export function hasServerBallOrder(mode: DrawMode): boolean {
  return mode !== 'manual-keyed';
}

export function isBall(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value >= BALL_MIN && value <= BALL_MAX;
}

// True when `order` holds every ball from 1 to 75 exactly once.
export function isCompleteBallOrder(order: readonly unknown[]): order is readonly number[] {
  if (order.length !== BALL_COUNT) return false;
  const seen = new Set<number>();
  for (const b of order) {
    if (!isBall(b) || seen.has(b)) return false;
    seen.add(b);
  }
  return true;
}

// Fisher-Yates shuffle of 1..75. `rng(n)` must return an integer from 0 to n-1. The default is cryptographically secure.
export function createBallOrder(rng: (maxExclusive: number) => number = randomInt): readonly number[] {
  const order: number[] = [];
  for (let b = BALL_MIN; b <= BALL_MAX; b += 1) order.push(b);
  for (let i = order.length - 1; i > 0; i -= 1) {
    const j = rng(i + 1);
    if (!Number.isInteger(j) || j < 0 || j > i) throw new RangeError('the random source returned a value outside its range');
    const a = order[i];
    const b = order[j];
    if (a === undefined || b === undefined) throw new RangeError('internal index error');
    order[i] = b;
    order[j] = a;
  }
  return order;
}

export function newCommitmentSalt(): string {
  return randomBytes(32).toString('hex');
}

function commitmentInput(order: readonly number[], salt: string): string {
  return `physical-bingo-draw-v1|${salt}|${order.join(',')}`;
}

// The hash published when the round starts. It reveals nothing about the order, and the salt stops anyone from testing guesses.
export function commitBallOrder(order: readonly number[], salt: string): string {
  if (!isCompleteBallOrder(order)) throw new RangeError('the ball order must hold 1 to 75 exactly once');
  if (!/^[0-9a-f]{64}$/.test(salt)) throw new RangeError('the salt must be 64 hex characters');
  return createHash('sha256').update(commitmentInput(order, salt)).digest('hex');
}

// Checks a revealed order and salt against the published hash.
export function verifyReveal(commitment: string, order: readonly number[], salt: string): boolean {
  if (!/^[0-9a-f]{64}$/.test(commitment) || !isCompleteBallOrder(order) || !/^[0-9a-f]{64}$/.test(salt)) return false;
  const expected = Buffer.from(commitment, 'hex');
  const actual = createHash('sha256').update(commitmentInput(order, salt)).digest();
  return expected.length === actual.length && timingSafeEqual(expected, actual);
}

// The next ball of a server-chosen order. `drawnCount` is how many balls are already drawn. Null when all 75 are out.
export function nextBallFromOrder(order: readonly number[], drawnCount: number): number | null {
  if (!isCompleteBallOrder(order)) throw new RangeError('the ball order must hold 1 to 75 exactly once');
  if (!Number.isInteger(drawnCount) || drawnCount < 0) throw new RangeError('drawnCount must be a whole number from 0');
  return order[drawnCount] ?? null;
}

export type KeyedFailure = 'not_a_whole_number' | 'out_of_range' | 'already_drawn';

// Checks a number typed from the physical ball machine. Only a real whole number is accepted. Text such as "7" or "7.0" is refused.
export function validateKeyedNumber(value: unknown, drawn: readonly number[]): { readonly ok: true; readonly number: number } | { readonly ok: false; readonly code: KeyedFailure } {
  if (typeof value !== 'number' || !Number.isInteger(value)) return { ok: false, code: 'not_a_whole_number' };
  if (!isBall(value)) return { ok: false, code: 'out_of_range' };
  if (drawn.includes(value)) return { ok: false, code: 'already_drawn' };
  return { ok: true, number: value };
}

// Concurrency guard from RULES.md: the request carries the number of draws the caller has seen. If another draw happened in
// between, the answer is a conflict (HTTP 409) and nothing is drawn.
export function checkExpectedDrawCount(expected: unknown, actual: number): { readonly ok: true } | { readonly ok: false; readonly code: 'expected_count_missing' | 'stale' } {
  if (typeof expected !== 'number' || !Number.isInteger(expected) || expected < 0) return { ok: false, code: 'expected_count_missing' };
  return expected === actual ? { ok: true } : { ok: false, code: 'stale' };
}

// Standard 75-ball columns: B 1-15, I 16-30, N 31-45, G 46-60, O 61-75.
export type BallColumn = 'B' | 'I' | 'N' | 'G' | 'O';

export function ballColumn(ball: number): BallColumn {
  if (!isBall(ball)) throw new RangeError('not a ball');
  if (ball <= 15) return 'B';
  if (ball <= 30) return 'I';
  if (ball <= 45) return 'N';
  if (ball <= 60) return 'G';
  return 'O';
}

export function ballLabel(ball: number): string {
  return `${ballColumn(ball)}-${ball}`;
}

export interface DrawnBall {
  readonly order: number; // 1 for the first ball
  readonly number: number;
}

// True when the list is a valid history: orders 1..n without gaps, every number a ball, no number twice.
export function isValidDrawHistory(history: readonly DrawnBall[]): boolean {
  const seen = new Set<number>();
  for (let i = 0; i < history.length; i += 1) {
    const d = history[i];
    if (d === undefined || d.order !== i + 1 || !isBall(d.number) || seen.has(d.number)) return false;
    seen.add(d.number);
  }
  return true;
}
