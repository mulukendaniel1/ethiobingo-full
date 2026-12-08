// Settlement (W2, RULES.md "Settlement (computed once, stored, never edited)"). Pure: integer santim only, no I/O.
//   pool          = sum of the round's sale price snapshots
//   operatorBase  = floor(pool * operatorBp / 10000)
//   winnersPool   = pool - operatorBase
//   perWinner     = floor(winnersPool / winnerCount)        one share per winning cartela
//   leftover      = winnersPool - perWinner * winnerCount   0 <= leftover < winnerCount
//   operatorFinal = operatorBase + leftover
// Invariant: perWinner * winnerCount + operatorFinal = pool. No santim is created or lost.
// Migration 0016 (physical_settlements) checks the same formula on every stored row and recomputes it from the round's sales, its
// operator_bp snapshot and its wins; test/domain.settlement.test.ts checks the invariant with generated inputs.

export const SETTLEMENT_TOTAL_BP = 10000;
export const SETTLEMENT_MAX_OPERATOR_BP = 5000; // physical_rounds_operator_ck

export interface Settlement {
  readonly poolSantim: number;
  readonly operatorBp: number;
  readonly operatorBaseSantim: number;
  readonly winnersPoolSantim: number;
  readonly winnerCount: number;
  readonly perWinnerSantim: number;
  readonly leftoverSantim: number;
  readonly operatorFinalSantim: number;
}

export class SettlementInputError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'SettlementInputError';
  }
}

const whole = (v: unknown): v is number => typeof v === 'number' && Number.isSafeInteger(v);

export function computeSettlement(input: { readonly poolSantim: number; readonly operatorBp: number; readonly winnerCount: number }): Settlement {
  const { poolSantim: pool, operatorBp, winnerCount } = input;
  if (!whole(pool) || pool < 0) throw new SettlementInputError('pool must be a whole number of santim, 0 or more');
  if (!whole(operatorBp) || operatorBp < 0 || operatorBp > SETTLEMENT_MAX_OPERATOR_BP) throw new SettlementInputError(`operator share must be 0 to ${SETTLEMENT_MAX_OPERATOR_BP} basis points`);
  if (!whole(winnerCount) || winnerCount < 1) throw new SettlementInputError('a settlement needs at least one winner');
  // pool * operatorBp stays far below 2^53 for any real round (at most 400 sales); BigInt keeps the floor exact anyway.
  const operatorBase = Number((BigInt(pool) * BigInt(operatorBp)) / BigInt(SETTLEMENT_TOTAL_BP));
  const winnersPool = pool - operatorBase;
  const perWinner = Math.floor(winnersPool / winnerCount);
  const leftover = winnersPool - perWinner * winnerCount;
  return {
    poolSantim: pool,
    operatorBp: operatorBp === 0 ? 0 : operatorBp,
    operatorBaseSantim: operatorBase,
    winnersPoolSantim: winnersPool,
    winnerCount,
    perWinnerSantim: perWinner,
    leftoverSantim: leftover,
    operatorFinalSantim: operatorBase + leftover,
  };
}
