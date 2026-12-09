// Winner detection (W1, RULES.md "Finding and declaring winners"). Pure: no I/O, no framework.
//
// After every draw the server checks every card sold in the round against the round's selected patterns. A card is a candidate
// when the ball just drawn completes at least one selected pattern on it. Every card completed by that same ball is a candidate,
// however many there are; the round then waits for the main admin (win_pending) and no further ball is drawn. A card counts once,
// however many patterns that ball completes on it (the patterns are listed, the card is counted).
//
// A card completed only by a later ball cannot win, and this check runs after every draw, so no sold card is ever complete BEFORE
// the ball being drawn. Finding one anyway means a draw went unchecked: detectWinners refuses (already_complete) instead of guessing,
// and the caller rolls the draw back. Every input is validated the same fail-closed way.
//
// Hidden data: the inputs hold drawn balls only, and an error names at most a cartela number, never a ball.
import { isValidCartelaNumber } from './cartela.ts';
import { isValidCells } from './cardDeck.ts';
import { BALL_COUNT, isBall } from './draw.ts';
import { completedPatterns, isCanonicalSelection, type PatternId } from './patterns.ts';

export interface SoldCard {
  readonly cartelaNumber: number;
  readonly cells: readonly number[]; // the stored card, c0..c23 (cardDeck.ts)
}

export interface WinCandidate {
  readonly cartelaNumber: number;
  readonly patterns: readonly PatternId[]; // the selected patterns this ball completed, canonical order, never empty
}

export type WinDetectionFailure =
  | 'invalid_patterns'
  | 'invalid_history'
  | 'invalid_ball'
  | 'ball_already_drawn'
  | 'invalid_card'
  | 'duplicate_card'
  | 'already_complete';

export class WinDetectionError extends Error {
  readonly code: WinDetectionFailure;
  readonly cartelaNumber: number | null;
  constructor(code: WinDetectionFailure, message: string, cartelaNumber: number | null = null) {
    super(message);
    this.name = 'WinDetectionError';
    this.code = code;
    this.cartelaNumber = cartelaNumber;
  }
}

// The candidates of one draw, ascending by cartela number. Empty when the ball completes no sold card.
//   cards        every card sold in the round (one per cartela)
//   drawnBefore  the balls drawn before this one, in draw order
//   ball         the ball just drawn
//   patterns     the round's selection (the stored revision: canonical, 1 to 13 ids)
export function detectWinners(input: {
  readonly cards: readonly SoldCard[];
  readonly drawnBefore: readonly number[];
  readonly ball: number;
  readonly patterns: readonly PatternId[];
}): WinCandidate[] {
  if (!isCanonicalSelection(input.patterns)) throw new WinDetectionError('invalid_patterns', 'the pattern selection must be 1 to 13 known patterns in canonical order');
  const before = new Set<number>();
  for (const b of input.drawnBefore) {
    if (!isBall(b) || before.has(b)) throw new WinDetectionError('invalid_history', 'the draw history must hold distinct balls from 1 to 75');
    before.add(b);
  }
  if (before.size >= BALL_COUNT) throw new WinDetectionError('invalid_history', 'every ball has already been drawn');
  if (!isBall(input.ball)) throw new WinDetectionError('invalid_ball', 'the ball must be a whole number from 1 to 75');
  if (before.has(input.ball)) throw new WinDetectionError('ball_already_drawn', 'the ball is already in the draw history');
  const after = [...input.drawnBefore, input.ball];

  const seen = new Set<number>();
  const candidates: WinCandidate[] = [];
  for (const card of input.cards) {
    if (!isValidCartelaNumber(card.cartelaNumber)) throw new WinDetectionError('invalid_card', 'a sold card has an invalid cartela number');
    if (seen.has(card.cartelaNumber)) throw new WinDetectionError('duplicate_card', `cartela ${card.cartelaNumber} is listed twice`, card.cartelaNumber);
    seen.add(card.cartelaNumber);
    if (!isValidCells(card.cells)) throw new WinDetectionError('invalid_card', `cartela ${card.cartelaNumber} has an invalid card`, card.cartelaNumber);
    if (completedPatterns(card.cells, input.drawnBefore, input.patterns).length > 0) {
      throw new WinDetectionError('already_complete', `cartela ${card.cartelaNumber} was already complete before this ball: a draw went unchecked`, card.cartelaNumber);
    }
    const done = completedPatterns(card.cells, after, input.patterns);
    if (done.length > 0) candidates.push({ cartelaNumber: card.cartelaNumber, patterns: done });
  }
  return candidates.sort((a, b) => a.cartelaNumber - b.cartelaNumber);
}

// The cartela numbers of a detection, ascending: what the win.detected audit record lists (never a player name).
export function candidateCartelas(candidates: readonly WinCandidate[]): number[] {
  return candidates.map((c) => c.cartelaNumber).sort((a, b) => a - b);
}

// WIN CHECK (owner approval 2026-12-09): the operator's on-demand check of every sold card on the balls drawn so far. It reuses
// detectWinners unchanged, with the last ball drawn as "this ball": a draw stops the round at the first ball that completes a sold
// card, so the winners at any moment are exactly the cards the last ball completed. Read only: it never moves a round.
//   winners  the cards the last ball completed, ascending (empty with no draw, no sold card or no winner)
//   fault    a detection the server refuses (for example already_complete: a card was complete before the last ball, so a draw went
//            unchecked); reported, never hidden and never guessed around
export type WinCheckOutcome =
  | { readonly ok: true; readonly winners: readonly WinCandidate[] }
  | { readonly ok: false; readonly fault: WinDetectionFailure; readonly cartelaNumber: number | null };

export function winCheck(input: { readonly cards: readonly SoldCard[]; readonly drawn: readonly number[]; readonly patterns: readonly PatternId[] | null }): WinCheckOutcome {
  if (input.drawn.length === 0 || input.cards.length === 0) return { ok: true, winners: [] };
  if (input.patterns === null) return { ok: false, fault: 'invalid_patterns', cartelaNumber: null };
  try {
    const winners = detectWinners({ cards: input.cards, drawnBefore: input.drawn.slice(0, -1), ball: input.drawn[input.drawn.length - 1]!, patterns: input.patterns });
    return { ok: true, winners };
  } catch (err) {
    if (err instanceof WinDetectionError) return { ok: false, fault: err.code, cartelaNumber: err.cartelaNumber };
    throw err;
  }
}
