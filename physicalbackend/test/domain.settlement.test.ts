// W2: the settlement formula (src/domain/settlement.ts, RULES.md "Settlement"): the worked examples, the limits, and the invariant
// perWinner * winnerCount + operatorFinal = pool with generated inputs.
import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { computeSettlement, SettlementInputError } from '../src/domain/settlement.ts';

describe('computeSettlement', () => {
  test('RULES.md worked example: 20 cartelas at 1000 santim, 2000 bps, 1 winner', () => {
    assert.deepEqual(computeSettlement({ poolSantim: 20000, operatorBp: 2000, winnerCount: 1 }), {
      poolSantim: 20000, operatorBp: 2000, operatorBaseSantim: 4000, winnersPoolSantim: 16000, winnerCount: 1,
      perWinnerSantim: 16000, leftoverSantim: 0, operatorFinalSantim: 4000,
    });
  });

  test('RULES.md worked example: 3 winners share 16000 as 5333 each, the leftover 1 goes to the operator (4001)', () => {
    const s = computeSettlement({ poolSantim: 20000, operatorBp: 2000, winnerCount: 3 });
    assert.deepEqual([s.perWinnerSantim, s.leftoverSantim, s.operatorFinalSantim], [5333, 1, 4001]);
    assert.equal(3 * 5333 + 4001, 20000);
  });

  test('operator share 0 and 5000 bps', () => {
    assert.deepEqual(computeSettlement({ poolSantim: 3000, operatorBp: 0, winnerCount: 2 }).perWinnerSantim, 1500);
    const half = computeSettlement({ poolSantim: 3000, operatorBp: 5000, winnerCount: 1 });
    assert.deepEqual([half.operatorBaseSantim, half.perWinnerSantim, half.operatorFinalSantim], [1500, 1500, 1500]);
  });

  test('the operator base is floored', () => {
    assert.equal(computeSettlement({ poolSantim: 1001, operatorBp: 1500, winnerCount: 1 }).operatorBaseSantim, 150); // 150.15
  });

  test('invalid inputs are refused', () => {
    for (const bad of [
      { poolSantim: -1, operatorBp: 0, winnerCount: 1 },
      { poolSantim: 1.5, operatorBp: 0, winnerCount: 1 },
      { poolSantim: 1000, operatorBp: 5001, winnerCount: 1 },
      { poolSantim: 1000, operatorBp: -1, winnerCount: 1 },
      { poolSantim: 1000, operatorBp: 2000, winnerCount: 0 },
      { poolSantim: 1000, operatorBp: 2000, winnerCount: 1.5 },
      { poolSantim: '1000', operatorBp: 2000, winnerCount: 1 },
    ]) assert.throws(() => computeSettlement(bad as never), SettlementInputError, JSON.stringify(bad));
  });

  test('invariant with generated inputs: no santim created or lost, 0 <= leftover < winnerCount', () => {
    let seed = 20261207;
    const rand = (n: number) => { seed = (seed * 1103515245 + 12345) % 2147483648; return seed % n; };
    for (let i = 0; i < 5000; i += 1) {
      const sales = 1 + rand(400);
      const pool = sales * 1000;
      const operatorBp = rand(5001);
      const winnerCount = 1 + rand(Math.min(sales, 30));
      const s = computeSettlement({ poolSantim: pool, operatorBp, winnerCount });
      assert.equal(s.perWinnerSantim * s.winnerCount + s.operatorFinalSantim, pool);
      assert.ok(s.leftoverSantim >= 0 && s.leftoverSantim < winnerCount);
      assert.equal(s.operatorBaseSantim, Math.floor((pool * operatorBp) / 10000));
      assert.ok(s.perWinnerSantim >= 0 && s.operatorFinalSantim >= 0);
    }
  });
});
