import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import {
  CARTELA_MAX,
  CARTELA_MIN,
  checkRegistration,
  checkSale,
  dammCheckDigit,
  formatCartelaCode,
  isValidCartelaNumber,
  isValidDammString,
  parseCartelaCode,
  parseNumberList,
  resolveCartela,
  cartelaRoundStatus,
} from '../src/domain/cartela.ts';
import { ROUND_STATES, type RoundState } from '../src/domain/roundStateMachine.ts';

const ALL = Array.from({ length: CARTELA_MAX }, (_, i) => i + 1);

describe('cartela numbers and printed codes', () => {
  test('range is 1 to 400, whole numbers only, numbers only', () => {
    assert.equal(CARTELA_MIN, 1);
    assert.equal(CARTELA_MAX, 400);
    for (const ok of [1, 2, 399, 400]) assert.equal(isValidCartelaNumber(ok), true);
    for (const bad of [0, -1, 401, 1000, 1.5, Number.NaN, Number.POSITIVE_INFINITY, '7', null, undefined, {}, [7], true]) assert.equal(isValidCartelaNumber(bad), false, String(bad));
  });

  test('every number from 1 to 400 gets a code, the codes are unique, and each parses back to its number', () => {
    const codes = new Set<string>();
    for (const n of ALL) {
      const code = formatCartelaCode(n);
      assert.match(code, /^PB-[0-9]{3}-[0-9]$/);
      codes.add(code);
      const back = parseCartelaCode(code);
      assert.deepEqual(back, { ok: true, number: n, code });
    }
    assert.equal(codes.size, 400);
    assert.equal(formatCartelaCode(7).startsWith('PB-007-'), true);
    assert.equal(formatCartelaCode(400).startsWith('PB-400-'), true);
  });

  test('formatCartelaCode refuses a number outside the range instead of inventing a code', () => {
    for (const bad of [0, 401, -5, 2.5, Number.NaN]) assert.throws(() => formatCartelaCode(bad), RangeError);
  });

  test('the check digit catches EVERY single-digit typo of every code (all 400 codes, 4 positions, 9 wrong digits)', () => {
    let tried = 0;
    for (const n of ALL) {
      const code = formatCartelaCode(n); // PB-ddd-c
      const digits = code.slice(3, 6) + code.slice(7);
      for (let pos = 0; pos < 4; pos += 1) {
        for (let d = 0; d <= 9; d += 1) {
          if (String(d) === digits[pos]) continue;
          const mutated = digits.slice(0, pos) + String(d) + digits.slice(pos + 1);
          const r = parseCartelaCode(`PB-${mutated.slice(0, 3)}-${mutated.slice(3)}`);
          assert.equal(r.ok, false, `${code} with digit ${pos} changed to ${d} must not be accepted`);
          tried += 1;
        }
      }
    }
    assert.equal(tried, 400 * 4 * 9);
  });

  test('the check digit catches EVERY swap of two neighbouring digits', () => {
    let tried = 0;
    for (const n of ALL) {
      const code = formatCartelaCode(n);
      const digits = (code.slice(3, 6) + code.slice(7)).split('');
      for (let pos = 0; pos < 3; pos += 1) {
        if (digits[pos] === digits[pos + 1]) continue; // swapping equal digits changes nothing
        const swapped = [...digits];
        [swapped[pos], swapped[pos + 1]] = [swapped[pos + 1] as string, swapped[pos] as string];
        const s = swapped.join('');
        assert.equal(parseCartelaCode(`PB-${s.slice(0, 3)}-${s.slice(3)}`).ok, false, `${code} swapped at ${pos}`);
        tried += 1;
      }
    }
    assert.ok(tried > 800);
  });

  test('the Damm table itself: a digit string with its check digit appended always validates', () => {
    for (const body of ['0', '7', '572', '0000', '123456789', '9876543210']) {
      assert.equal(isValidDammString(body + String(dammCheckDigit(body))), true, body);
    }
    assert.equal(dammCheckDigit('0'), 0);
    assert.throws(() => dammCheckDigit('12a'), RangeError);
    assert.throws(() => dammCheckDigit(''), RangeError);
    assert.equal(isValidDammString('5'), false);
  });

  test('parseCartelaCode: tolerant of case and spaces, strict about everything else', () => {
    const good = formatCartelaCode(42);
    assert.equal(parseCartelaCode(`  ${good.toLowerCase()}  `).ok, true);
    const body = good.slice(3, 6);
    const check = good.slice(7);
    const wrongCheck = String((Number(check) + 1) % 10);
    assert.deepEqual(parseCartelaCode(`PB-${body}-${wrongCheck}`), { ok: false, reason: 'check' });
    assert.deepEqual(parseCartelaCode(`PB-000-0`), { ok: false, reason: 'range' });
    assert.deepEqual(parseCartelaCode(`PB-401-${dammCheckDigit('401')}`), { ok: false, reason: 'range' });
    for (const bad of ['PB-42-3', 'PB-0042-3', 'PB042-3', 'PB-042-33', 'XX-042-3', 'PB-04a-3', '042-3', 'PB-042', 'PB--3']) assert.deepEqual(parseCartelaCode(bad), { ok: false, reason: 'format' }, bad);
    for (const empty of ['', '   ', null, undefined, 12, {}]) assert.deepEqual(parseCartelaCode(empty), { ok: false, reason: 'empty' }, String(empty));
  });

  test('resolveCartela accepts a number, digits or a printed code, and refuses the rest', () => {
    const code = formatCartelaCode(12);
    assert.deepEqual(resolveCartela(12), { ok: true, number: 12, code });
    assert.deepEqual(resolveCartela('12'), { ok: true, number: 12, code });
    assert.deepEqual(resolveCartela(' 012 '), { ok: true, number: 12, code });
    assert.deepEqual(resolveCartela(code), { ok: true, number: 12, code });
    assert.deepEqual(resolveCartela('0'), { ok: false, reason: 'range' });
    assert.deepEqual(resolveCartela('401'), { ok: false, reason: 'range' });
    assert.deepEqual(resolveCartela(401), { ok: false, reason: 'range' });
    assert.deepEqual(resolveCartela(12.5), { ok: false, reason: 'format' });
    assert.deepEqual(resolveCartela('12abc'), { ok: false, reason: 'format' });
    assert.deepEqual(resolveCartela('1e2'), { ok: false, reason: 'format' });
    assert.deepEqual(resolveCartela(''), { ok: false, reason: 'empty' });
    assert.deepEqual(resolveCartela(null), { ok: false, reason: 'empty' });
    // a code with a wrong check digit is refused even though its number is fine
    const body = code.slice(3, 6);
    assert.deepEqual(resolveCartela(`PB-${body}-${(Number(code.slice(7)) + 3) % 10}`), { ok: false, reason: 'check' });
  });
});

describe('bulk registration lists', () => {
  test('ranges, single numbers, commas and spaces; duplicates collapse; result is sorted', () => {
    assert.deepEqual(parseNumberList('1-5, 9 11-12'), { numbers: [1, 2, 3, 4, 5, 9, 11, 12], rejected: [] });
    assert.deepEqual(parseNumberList('12,3,3,  3-4  ,12'), { numbers: [3, 4, 12], rejected: [] });
    assert.equal(parseNumberList('1-400').numbers.length, 400);
    assert.deepEqual(parseNumberList('400 1'), { numbers: [1, 400], rejected: [] });
    // a range whose ends are equal is one cartela, not an error
    assert.deepEqual(parseNumberList('5-5'), { numbers: [5], rejected: [] });
    assert.deepEqual(parseNumberList('7-7 7 8-8'), { numbers: [7, 8], rejected: [] });
  });

  test('nothing is dropped silently: every bad piece is reported, in the order given', () => {
    const r = parseNumberList('5, 0, 401, x, 9-3, 7-, -7, 1.5, 6');
    assert.deepEqual(r.numbers, [5, 6]);
    assert.deepEqual(r.rejected, ['0', '401', 'x', '9-3', '7-', '-7', '1.5']);
    assert.deepEqual(parseNumberList('1-401'), { numbers: [], rejected: ['1-401'] });
    assert.deepEqual(parseNumberList('0-5'), { numbers: [], rejected: ['0-5'] });
  });

  test('empty and non-text input give an empty result', () => {
    for (const v of ['', '   ', ',,,', null, undefined, 5, {}]) assert.deepEqual(parseNumberList(v), { numbers: [], rejected: [] }, String(v));
  });
});

describe('available, sold and used', () => {
  const states: readonly (RoundState | null)[] = [null, ...ROUND_STATES];

  test('status table for every combination', () => {
    for (const roundState of states) {
      assert.equal(cartelaRoundStatus({ registered: false, soldInRound: false, roundState }), 'unregistered');
      assert.equal(cartelaRoundStatus({ registered: false, soldInRound: true, roundState }), 'unregistered');
      assert.equal(cartelaRoundStatus({ registered: true, soldInRound: false, roundState }), 'available');
    }
    assert.equal(cartelaRoundStatus({ registered: true, soldInRound: true, roundState: 'selling' }), 'sold');
    for (const s of ['drawing', 'paused', 'won', 'settled'] as const) assert.equal(cartelaRoundStatus({ registered: true, soldInRound: true, roundState: s }), 'used', s);
    // a cancelled round refunds every sale, so the cartela is available again
    assert.equal(cartelaRoundStatus({ registered: true, soldInRound: true, roundState: 'cancelled' }), 'available');
    assert.equal(cartelaRoundStatus({ registered: true, soldInRound: true, roundState: null }), 'available');
  });

  test('a sale needs a selling round, a registered cartela and no earlier sale, and the reasons come in that order', () => {
    assert.deepEqual(checkSale({ registered: true, soldInRound: false, roundState: 'selling' }), { ok: true });
    assert.deepEqual(checkSale({ registered: false, soldInRound: false, roundState: 'selling' }), { ok: false, code: 'not_registered' });
    assert.deepEqual(checkSale({ registered: true, soldInRound: true, roundState: 'selling' }), { ok: false, code: 'already_sold' });
    for (const s of ROUND_STATES.filter((x) => x !== 'selling')) {
      assert.deepEqual(checkSale({ registered: true, soldInRound: false, roundState: s }), { ok: false, code: 'round_not_selling' }, s);
      // the round state is reported first, even when the cartela is also unregistered or already sold
      assert.deepEqual(checkSale({ registered: false, soldInRound: true, roundState: s }), { ok: false, code: 'round_not_selling' }, s);
    }
  });

  test('registering twice is refused', () => {
    assert.deepEqual(checkRegistration(false), { ok: true });
    assert.deepEqual(checkRegistration(true), { ok: false, code: 'already_registered' });
  });
});
