// W1: the pure claim check decision (src/domain/claim.ts). RULES.md "Claim check (informational)" with the owner decisions for W1:
// the answer comes from facts read under the round lock and the server's own detection; impossible facts are refused; checks are
// answered in drawing, paused, win_pending and (W2, D6) won, where a confirmed cartela answers `winner`.
import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import {
  CLAIMABLE_STATES, CLAIM_RESULTS, CLAIM_STATUSES, ClaimFactsError, DETECTION_STATUSES, DetectionStateError, canCheckClaim, claimStatus, decideClaim,
  detectionStatus, isPendingConfirmation,
} from '../src/domain/claim.ts';
import { ROUND_STATES, nextState } from '../src/domain/roundStateMachine.ts';
import type { PatternId } from '../src/domain/patterns.ts';

describe('claim check: the answer', () => {
  test('not registered, not sold, not won and candidate, from the facts', () => {
    assert.deepEqual(decideClaim({ registeredInDeck: false, sold: false, candidatePatterns: null }), { result: 'not_registered', patterns: [] });
    assert.deepEqual(decideClaim({ registeredInDeck: true, sold: false, candidatePatterns: null }), { result: 'not_sold', patterns: [] });
    assert.deepEqual(decideClaim({ registeredInDeck: true, sold: true, candidatePatterns: null }), { result: 'not_won', patterns: [] });
    assert.deepEqual(decideClaim({ registeredInDeck: true, sold: true, candidatePatterns: ['row1', 'corners'] }), { result: 'candidate', patterns: ['row1', 'corners'] });
  });

  test('the patterns returned are a copy: changing them never changes the facts', () => {
    const facts: PatternId[] = ['colB'];
    const d = decideClaim({ registeredInDeck: true, sold: true, candidatePatterns: facts });
    (d.patterns as PatternId[]).push('row1');
    assert.deepEqual(facts, ['colB']);
  });

  test('impossible facts are refused, never answered', () => {
    const bad = [
      { registeredInDeck: false, sold: true, candidatePatterns: null },
      { registeredInDeck: true, sold: false, candidatePatterns: ['row1'] as PatternId[] },
      { registeredInDeck: false, sold: false, candidatePatterns: ['row1'] as PatternId[] },
      { registeredInDeck: true, sold: true, candidatePatterns: [] as PatternId[] },
      { registeredInDeck: true, sold: true, candidatePatterns: ['corners', 'row1'] as PatternId[] },
      { registeredInDeck: true, sold: true, candidatePatterns: ['row6'] as unknown as PatternId[] },
    ];
    for (const f of bad) assert.throws(() => decideClaim(f), ClaimFactsError, JSON.stringify(f));
  });

  test('the results are the four W1 answers and, from W2, winner', () => {
    assert.deepEqual([...CLAIM_RESULTS], ['not_registered', 'not_sold', 'not_won', 'candidate', 'winner']);
  });

  test('W2: a confirmed candidate answers winner with its patterns; a winner that is not a candidate is refused', () => {
    const p: PatternId[] = ['colB'];
    assert.deepEqual(decideClaim({ registeredInDeck: true, sold: true, candidatePatterns: p, winner: true }), { result: 'winner', patterns: p });
    assert.deepEqual(decideClaim({ registeredInDeck: true, sold: true, candidatePatterns: p, winner: false }).result, 'candidate');
    assert.throws(() => decideClaim({ registeredInDeck: true, sold: true, candidatePatterns: null, winner: true }), ClaimFactsError);
    assert.equal(claimStatus('winner', 'won'), 'verified');
  });
});

describe('claim check: when a check is answered', () => {
  test('drawing, paused, win_pending and (W2) won only; never selling, settled or cancelled', () => {
    assert.deepEqual([...CLAIMABLE_STATES], ['drawing', 'paused', 'win_pending', 'won']);
    for (const s of ROUND_STATES) assert.equal(canCheckClaim(s), ['drawing', 'paused', 'win_pending', 'won'].includes(s), s);
  });

  test('pending confirmation: a candidate while the round waits for the main admin, nothing else', () => {
    for (const s of ROUND_STATES) {
      for (const r of CLAIM_RESULTS) assert.equal(isPendingConfirmation(r, s), r === 'candidate' && s === 'win_pending', `${r} ${s}`);
    }
  });
});

// ---------------------------------------------------------------- W1e
describe('claim board statuses (W1e)', () => {
  test('a detected win is pending in win_pending, verified once won or settled, rejected once cancelled', () => {
    assert.deepEqual([...DETECTION_STATUSES], ['pending', 'verified', 'rejected']);
    assert.equal(detectionStatus('win_pending'), 'pending');
    assert.equal(detectionStatus('won'), 'verified');
    assert.equal(detectionStatus('settled'), 'verified');
    assert.equal(detectionStatus('cancelled'), 'rejected');
  });

  test('the state machine agrees: win_pending leaves only by declare_win (won) or reject_win (cancelled)', () => {
    const sales = { soldCount: 1 };
    assert.equal(nextState('win_pending', 'declare_win', sales).ok, true);
    const d = nextState('win_pending', 'declare_win', sales);
    const r = nextState('win_pending', 'reject_win', sales);
    assert.equal(d.ok && d.to, 'won');
    assert.equal(r.ok && r.to, 'cancelled');
    for (const cmd of ['start', 'pause', 'resume', 'cancel', 'settle', 'detect_win'] as const) assert.equal(nextState('win_pending', cmd, sales).ok, false, cmd);
  });

  test('a round that can hold no candidate is refused, never given a status', () => {
    for (const s of ['selling', 'drawing', 'paused'] as const) assert.throws(() => detectionStatus(s), DetectionStateError, s);
  });

  test("a check's status: a candidate takes the detected win's status; any other result is its own status in every state", () => {
    assert.deepEqual([...CLAIM_STATUSES], ['pending', 'verified', 'rejected', 'not_won', 'not_sold', 'not_registered']);
    assert.equal(claimStatus('candidate', 'win_pending'), 'pending');
    assert.equal(claimStatus('candidate', 'won'), 'verified');
    assert.equal(claimStatus('candidate', 'cancelled'), 'rejected');
    for (const s of ROUND_STATES) {
      for (const r of ['not_registered', 'not_sold', 'not_won'] as const) assert.equal(claimStatus(r, s), r, `${r} ${s}`);
    }
    assert.throws(() => claimStatus('candidate', 'drawing'), DetectionStateError);
  });
});
