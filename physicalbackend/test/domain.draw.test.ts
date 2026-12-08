import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import {
  BALL_COUNT,
  BALL_MAX,
  BALL_MIN,
  DRAW_MODES,
  ballColumn,
  ballLabel,
  checkExpectedDrawCount,
  commitBallOrder,
  createBallOrder,
  drawSourceFor,
  hasServerBallOrder,
  isBall,
  isCompleteBallOrder,
  isValidDrawHistory,
  newCommitmentSalt,
  nextBallFromOrder,
  parseDrawMode,
  validateKeyedNumber,
  verifyReveal,
} from '../src/domain/draw.ts';

const IDENTITY = Array.from({ length: 75 }, (_, i) => i + 1);

describe('ball order', () => {
  test('the balls are 1 to 75', () => {
    assert.equal(BALL_MIN, 1);
    assert.equal(BALL_MAX, 75);
    assert.equal(BALL_COUNT, 75);
    for (const ok of [1, 2, 74, 75]) assert.equal(isBall(ok), true);
    for (const bad of [0, 76, -3, 7.5, Number.NaN, '7', null, undefined]) assert.equal(isBall(bad), false, String(bad));
  });

  test('200 real shuffles each hold 1 to 75 exactly once, so a number can never repeat', () => {
    for (let i = 0; i < 200; i += 1) {
      const order = createBallOrder();
      assert.equal(order.length, 75);
      assert.equal(new Set(order).size, 75);
      assert.equal(isCompleteBallOrder(order), true);
    }
  });

  test('a random source that always answers "the last position" leaves the balls in their natural order', () => {
    assert.deepEqual([...createBallOrder((n) => n - 1)], IDENTITY);
  });

  test('a random source that always answers 0 gives one fixed, valid permutation (the algorithm is deterministic given its source)', () => {
    const a = createBallOrder(() => 0);
    const b = createBallOrder(() => 0);
    assert.deepEqual([...a], [...b]);
    assert.equal(isCompleteBallOrder(a), true);
    assert.notDeepEqual([...a], IDENTITY);
  });

  test('a faulty random source is refused, never trusted', () => {
    for (const bad of [-1, 1000, 1.5, Number.NaN, Number.POSITIVE_INFINITY]) assert.throws(() => createBallOrder(() => bad), RangeError, String(bad));
    assert.throws(() => createBallOrder((n) => n), RangeError); // n itself is one past the end
  });

  test('statistical check: over 30000 shuffles every ball is equally likely to come out first (chi-square, 74 degrees of freedom)', () => {
    const counts = new Array<number>(76).fill(0);
    const runs = 30000;
    for (let i = 0; i < runs; i += 1) {
      const first = createBallOrder()[0] as number;
      counts[first] = (counts[first] ?? 0) + 1;
    }
    const expected = runs / 75;
    let chi = 0;
    for (let b = 1; b <= 75; b += 1) chi += (((counts[b] ?? 0) - expected) ** 2) / expected;
    // For 74 degrees of freedom, P(chi-square > 175) is 3.7e-10 (exact value). A fair shuffle fails this check about once in 2.7
    // billion runs. A shuffle with a real bias, such as the classic off-by-one that makes a ball impossible in its own position, scores far higher.
    assert.ok(chi < 175, `chi-square ${chi.toFixed(1)} is too high for a fair shuffle`);
    assert.equal(counts.reduce((a, b) => a + b, 0), runs);
  });

  test('isCompleteBallOrder refuses short, long, repeated and out-of-range orders', () => {
    assert.equal(isCompleteBallOrder(IDENTITY), true);
    assert.equal(isCompleteBallOrder(IDENTITY.slice(1)), false);
    assert.equal(isCompleteBallOrder([...IDENTITY, 1]), false);
    assert.equal(isCompleteBallOrder([...IDENTITY.slice(0, 74), 1]), false); // 1 twice, 75 missing
    assert.equal(isCompleteBallOrder([...IDENTITY.slice(0, 74), 76]), false);
    assert.equal(isCompleteBallOrder([...IDENTITY.slice(0, 74), '75']), false);
  });
});

describe('commit and reveal', () => {
  const order = createBallOrder();
  const salt = newCommitmentSalt();

  test('salts are 64 hex characters and never repeat', () => {
    const salts = new Set(Array.from({ length: 100 }, () => newCommitmentSalt()));
    assert.equal(salts.size, 100);
    for (const s of salts) assert.match(s, /^[0-9a-f]{64}$/);
  });

  test('the commitment is a 64-character hash, stable for the same input, different for any change', () => {
    const c = commitBallOrder(order, salt);
    assert.match(c, /^[0-9a-f]{64}$/);
    assert.equal(commitBallOrder(order, salt), c);
    assert.notEqual(commitBallOrder(order, newCommitmentSalt()), c);
    const swapped = [...order];
    [swapped[0], swapped[1]] = [swapped[1] as number, swapped[0] as number];
    assert.notEqual(commitBallOrder(swapped, salt), c);
  });

  test('the published hash does not contain the order or the salt', () => {
    const c = commitBallOrder(order, salt);
    assert.ok(!c.includes(salt.slice(0, 16)));
    assert.ok(!c.includes(order.slice(0, 5).join('')));
  });

  test('a correct reveal verifies. A changed order, a wrong salt or a bad hash does not', () => {
    const c = commitBallOrder(order, salt);
    assert.equal(verifyReveal(c, order, salt), true);
    const swapped = [...order];
    [swapped[10], swapped[11]] = [swapped[11] as number, swapped[10] as number];
    assert.equal(verifyReveal(c, swapped, salt), false);
    assert.equal(verifyReveal(c, order, newCommitmentSalt()), false);
    assert.equal(verifyReveal(c.replace(/.$/, c.endsWith('0') ? '1' : '0'), order, salt), false);
    assert.equal(verifyReveal('not a hash', order, salt), false);
    assert.equal(verifyReveal(c, order.slice(1), salt), false);
    assert.equal(verifyReveal(c, order, 'short'), false);
    assert.equal(verifyReveal(c.toUpperCase(), order, salt), false);
  });

  test('committing to an invalid order or salt throws', () => {
    assert.throws(() => commitBallOrder(IDENTITY.slice(1), salt), RangeError);
    assert.throws(() => commitBallOrder(order, 'xyz'), RangeError);
    assert.throws(() => commitBallOrder(order, salt.toUpperCase()), RangeError);
  });
});

describe('drawing from the order', () => {
  test('nextBallFromOrder walks the order from the first ball to the 75th, then answers null', () => {
    const order = createBallOrder();
    const drawn: number[] = [];
    for (let i = 0; i < 75; i += 1) {
      const b = nextBallFromOrder(order, i);
      assert.equal(b, order[i]);
      drawn.push(b as number);
    }
    assert.equal(nextBallFromOrder(order, 75), null);
    assert.equal(nextBallFromOrder(order, 500), null);
    assert.equal(new Set(drawn).size, 75);
    assert.equal(isValidDrawHistory(drawn.map((number, i) => ({ order: i + 1, number }))), true);
  });

  test('nextBallFromOrder refuses a broken order or a bad count', () => {
    assert.throws(() => nextBallFromOrder(IDENTITY.slice(1), 0), RangeError);
    for (const bad of [-1, 1.5, Number.NaN]) assert.throws(() => nextBallFromOrder(IDENTITY, bad), RangeError, String(bad));
  });

  test('a keyed number must be a whole number from 1 to 75 that is not drawn yet', () => {
    assert.deepEqual(validateKeyedNumber(7, []), { ok: true, number: 7 });
    assert.deepEqual(validateKeyedNumber(75, [1, 2]), { ok: true, number: 75 });
    assert.deepEqual(validateKeyedNumber(7, [3, 7]), { ok: false, code: 'already_drawn' });
    for (const n of [0, 76, -1, 1000]) assert.deepEqual(validateKeyedNumber(n, []), { ok: false, code: 'out_of_range' }, String(n));
    for (const v of ['7', '7.0', 7.5, Number.NaN, Number.POSITIVE_INFINITY, null, undefined, [7], {}, true]) assert.deepEqual(validateKeyedNumber(v, []), { ok: false, code: 'not_a_whole_number' }, String(v));
  });

  test('the expected draw count guards against two draws at once', () => {
    assert.deepEqual(checkExpectedDrawCount(4, 4), { ok: true });
    assert.deepEqual(checkExpectedDrawCount(0, 0), { ok: true });
    assert.deepEqual(checkExpectedDrawCount(3, 4), { ok: false, code: 'stale' });
    assert.deepEqual(checkExpectedDrawCount(5, 4), { ok: false, code: 'stale' });
    for (const bad of [undefined, null, '4', -1, 1.5, Number.NaN]) assert.deepEqual(checkExpectedDrawCount(bad, 4), { ok: false, code: 'expected_count_missing' }, String(bad));
  });

  test('draw modes: who picks the ball, and which modes keep a server ball order', () => {
    assert.deepEqual([...DRAW_MODES], ['auto', 'manual-server', 'manual-keyed']);
    assert.equal(drawSourceFor('auto'), 'server');
    assert.equal(drawSourceFor('manual-server'), 'server');
    assert.equal(drawSourceFor('manual-keyed'), 'keyed');
    assert.equal(hasServerBallOrder('auto'), true);
    assert.equal(hasServerBallOrder('manual-server'), true);
    assert.equal(hasServerBallOrder('manual-keyed'), false);
    for (const m of DRAW_MODES) assert.equal(parseDrawMode(m), m);
    for (const bad of ['Auto', 'manual', '', null, 1, undefined]) assert.equal(parseDrawMode(bad), null, String(bad));
  });
});

describe('ball names and draw history', () => {
  test('B 1-15, I 16-30, N 31-45, G 46-60, O 61-75, checked at every boundary', () => {
    const cases: ReadonlyArray<readonly [number, string]> = [[1, 'B'], [15, 'B'], [16, 'I'], [30, 'I'], [31, 'N'], [45, 'N'], [46, 'G'], [60, 'G'], [61, 'O'], [75, 'O']];
    for (const [n, col] of cases) assert.equal(ballColumn(n), col, String(n));
    assert.equal(ballLabel(7), 'B-7');
    assert.equal(ballLabel(31), 'N-31');
    assert.equal(ballLabel(75), 'O-75');
    for (const bad of [0, 76, 1.5]) assert.throws(() => ballColumn(bad), RangeError);
  });

  test('a draw history is valid only with orders 1..n in sequence and no number twice', () => {
    assert.equal(isValidDrawHistory([]), true);
    assert.equal(isValidDrawHistory([{ order: 1, number: 9 }, { order: 2, number: 4 }]), true);
    assert.equal(isValidDrawHistory([{ order: 1, number: 9 }, { order: 3, number: 4 }]), false); // gap
    assert.equal(isValidDrawHistory([{ order: 0, number: 9 }]), false);
    assert.equal(isValidDrawHistory([{ order: 1, number: 9 }, { order: 2, number: 9 }]), false); // repeat
    assert.equal(isValidDrawHistory([{ order: 1, number: 76 }]), false);
    assert.equal(isValidDrawHistory([{ order: 2, number: 9 }, { order: 1, number: 4 }]), false); // wrong sequence
  });
});
