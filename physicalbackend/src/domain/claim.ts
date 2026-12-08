// Claim check (W1, RULES.md "Claim check (informational)"). Pure: no I/O, no framework.
//
// A player calls BINGO; an operator or the main admin enters the cartela number or printed code. The answer comes from the server's
// own detection (winDetection.ts): a claim never changes the round, never adds a candidate and is never shown on the TV. Every check
// is recorded and audited (claim.checked), a false one too, with no penalty.
//
// Owner decisions: D3 one check per cartela per draw count (a repeat at the same count is a duplicate, answered with the original);
// D6 the result `winner` and checks in a `won` round come with W2 (migration 0016): a confirmed winning cartela answers `winner`.
import { isCanonicalSelection, type PatternId } from './patterns.ts';
import type { RoundState } from './roundStateMachine.ts';

export const CLAIM_RESULTS = ['not_registered', 'not_sold', 'not_won', 'candidate', 'winner'] as const;
export type ClaimResult = (typeof CLAIM_RESULTS)[number];

export const CLAIMABLE_STATES = ['drawing', 'paused', 'win_pending', 'won'] as const;

export function canCheckClaim(state: RoundState): boolean {
  return (CLAIMABLE_STATES as readonly string[]).includes(state);
}

export interface ClaimFacts {
  readonly registeredInDeck: boolean; // the cartela is registered in the round's deck
  readonly sold: boolean; // the cartela was sold in this round
  readonly candidatePatterns: readonly PatternId[] | null; // the patterns of its win candidate row, null when it is not a candidate
  readonly winner?: boolean; // W2: the main admin confirmed it (physical_wins); only a candidate can be one
}

export interface ClaimDecision {
  readonly result: ClaimResult;
  readonly patterns: readonly PatternId[]; // empty unless candidate or winner
}

export class ClaimFactsError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ClaimFactsError';
  }
}

// The answer to one check, from facts read under the round lock. Facts that cannot all be true (a sale of an unregistered cartela,
// a candidate that was never sold, a candidate without patterns) are refused, never answered.
export function decideClaim(facts: ClaimFacts): ClaimDecision {
  if (facts.sold && !facts.registeredInDeck) throw new ClaimFactsError('a sold cartela must be registered in the round deck');
  if (facts.candidatePatterns !== null) {
    if (!facts.sold) throw new ClaimFactsError('a win candidate must be a sold cartela');
    if (!isCanonicalSelection(facts.candidatePatterns)) throw new ClaimFactsError('a win candidate has 1 to 13 patterns in canonical order');
    return { result: facts.winner === true ? 'winner' : 'candidate', patterns: [...facts.candidatePatterns] };
  }
  if (facts.winner === true) throw new ClaimFactsError('a winner must be a win candidate');
  if (!facts.registeredInDeck) return { result: 'not_registered', patterns: [] };
  if (!facts.sold) return { result: 'not_sold', patterns: [] };
  return { result: 'not_won', patterns: [] };
}

// True for a candidate while the round waits for the main admin: the dashboard says "waiting for the main admin to confirm".
export function isPendingConfirmation(result: ClaimResult, state: RoundState): boolean {
  return result === 'candidate' && state === 'win_pending';
}

// W1e: where a detected win stands, read from the round's state alone. Candidates exist only after detect_win (drawing ->
// win_pending), and win_pending leaves only by declare_win (-> won, then settled) or reject_win (-> cancelled), so the state says it
// all. W2 adds the confirm and reject routes that reach verified and rejected.
export const DETECTION_STATUSES = ['pending', 'verified', 'rejected'] as const;
export type DetectionStatus = (typeof DETECTION_STATUSES)[number];

export class DetectionStateError extends Error {
  constructor(state: RoundState) {
    super(`a round with win candidates cannot be ${state}`);
    this.name = 'DetectionStateError';
  }
}

export function detectionStatus(state: RoundState): DetectionStatus {
  if (state === 'win_pending') return 'pending';
  if (state === 'won' || state === 'settled') return 'verified';
  if (state === 'cancelled') return 'rejected';
  throw new DetectionStateError(state); // selling, drawing, paused: no detection can exist
}

// W1e: the status the dashboard shows for one check. A candidate takes the status of the round's detected win (pending, verified,
// rejected); any other result is its own status. Duplicates are counted beside it (claim.duplicate records), never a status of
// their own: a duplicate is a repeat of this check, answered with it.
export const CLAIM_STATUSES = [...DETECTION_STATUSES, 'not_won', 'not_sold', 'not_registered'] as const;
export type ClaimStatus = (typeof CLAIM_STATUSES)[number];

export function claimStatus(result: ClaimResult, roundState: RoundState): ClaimStatus {
  if (result === 'winner') return 'verified'; // W2: checked after the confirmation
  return result === 'candidate' ? detectionStatus(roundState) : result;
}
