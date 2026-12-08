// Stage S3d-2a: cartelaRules.js. Every copy of a backend rule is compared with the backend's own function
// (physicalbackend/src/domain/cartela.ts), over all 400 numbers, every check digit and a deterministic spread of list inputs;
// then the tab's own helpers (status words, the list check, search, filters, ranges).
import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import {
  CARTELA_MAX, FILTER_IDS, MAX_LIST_LENGTH, STATUS_TEXT, cartelaRoundStatus, cartelaRows, checkList, compactRanges, dammCheckDigit,
  formatCartelaCode, matchesQuery, parseCartelaCode, parseNumberList, resolveCartela, statusText,
} from '../cartelaRules.js';

const BACKEND = new URL('../../../physicalbackend/src/', import.meta.url);
const be = await import(new URL('domain/cartela.ts', BACKEND).href);
const { MAX_LIST_LENGTH: BACKEND_MAX_LIST } = await import(new URL('services/cartelaService.ts', BACKEND).href);

/** A small deterministic generator, so the spread of inputs is the same on every run. */
function rng(seed) {
  let x = seed >>> 0;
  return () => {
    x = (x * 1664525 + 1013904223) >>> 0;
    return x / 2 ** 32;
  };
}

describe('the backend rules, copied', () => {
  test('constants and the printed code of every number, with its check digit', () => {
    assert.equal(CARTELA_MAX, be.CARTELA_MAX);
    assert.equal(MAX_LIST_LENGTH, BACKEND_MAX_LIST);
    for (let n = 1; n <= 400; n += 1) assert.equal(formatCartelaCode(n), be.formatCartelaCode(n), `cartela ${n}`);
    for (const d of ['0', '7', '123', '0000', '987654321']) assert.equal(dammCheckDigit(d), be.dammCheckDigit(d));
    for (const v of [0, 401, -1, 1.5, NaN]) {
      assert.throws(() => formatCartelaCode(v), RangeError);
      assert.throws(() => be.formatCartelaCode(v), RangeError);
    }
  });

  test('resolveCartela and parseCartelaCode answer exactly as the backend: numbers, digits, every check digit, case, spaces', () => {
    const inputs = [1, 400, 0, 401, -3, 7.5, NaN, '7', ' 7 ', '007', '0007', '400', '401', '0', '', '   ', null, undefined, true, {}, [], 'abc', '7a', '1-3', 'PB-7-1', 'PB-0007-1', 'PB-000-0'];
    for (let n = 1; n <= 400; n += 1) {
      const code = be.formatCartelaCode(n);
      inputs.push(code, code.toLowerCase(), ` ${code} `);
      for (let d = 0; d <= 9; d += 1) inputs.push(`${code.slice(0, -1)}${d}`); // the right check digit and the nine wrong ones
    }
    for (let n = 401; n <= 999; n += 37) inputs.push(`PB-${String(n)}-${n % 10}`);
    for (const v of inputs) {
      assert.deepEqual(resolveCartela(v), be.resolveCartela(v), `resolveCartela(${JSON.stringify(v)})`);
      assert.deepEqual(parseCartelaCode(v), be.parseCartelaCode(v), `parseCartelaCode(${JSON.stringify(v)})`);
    }
  });

  test('parseNumberList answers exactly as the backend, over fixed cases and 500 generated lists', () => {
    const cases = ['', ' ', '1', '1-20, 35', '1-50, 61 70-75', '5,5,5', '3-1', '0', '401', '1-401', '0-3', '10-10', '1,,2', ' , ', 'a', '1-2-3', '-5', '5-', '0001', '1 - 3', '400-400', '1-400', '\u06f1', '\uff17', '1e2', '0x1f', '2.5', null, 7, undefined];
    const random = rng(20261120);
    const piece = () => {
      const r = random();
      const num = () => String(Math.floor(random() * 460) - 20);
      if (r < 0.4) return num();
      if (r < 0.75) return `${num()}-${num()}`;
      if (r < 0.85) return ['x', '1a', '--', '-', '1-', 'PB-007-6'][Math.floor(random() * 6)];
      return String(Math.floor(random() * 10000));
    };
    for (let i = 0; i < 500; i += 1) {
      const n = 1 + Math.floor(random() * 6);
      cases.push(Array.from({ length: n }, piece).join([', ', ' ', ',', '  ,  '][Math.floor(random() * 4)]));
    }
    for (const c of cases) assert.deepEqual(parseNumberList(c), be.parseNumberList(c), `parseNumberList(${JSON.stringify(c)})`);
  });

  test('cartelaRoundStatus: every combination, as the backend', () => {
    for (const registered of [true, false]) {
      for (const soldInRound of [true, false]) {
        for (const roundState of [null, 'selling', 'drawing', 'paused', 'won', 'settled', 'cancelled']) {
          assert.equal(cartelaRoundStatus({ registered, soldInRound, roundState }), be.cartelaRoundStatus({ registered, soldInRound, roundState }), JSON.stringify({ registered, soldInRound, roundState }));
        }
      }
    }
  });
});

describe('the tab helpers', () => {
  test('status words: the four backend statuses only, nothing about voiding; with no live round a cartela is "Registered"', () => {
    assert.deepEqual(Object.keys(STATUS_TEXT).sort(), ['available', 'sold', 'unregistered', 'used']);
    assert.equal(statusText('available', true), 'Not sold in this round');
    assert.equal(statusText('available', false), 'Registered');
    assert.equal(statusText('sold', true), 'Sold in this round');
    assert.equal(statusText('used', true), 'Sold, in play');
    assert.equal(statusText('unregistered', true), 'Not registered');
    for (const t of Object.values(STATUS_TEXT)) assert.doesNotMatch(t, /void|refund|cancel/i);
    assert.deepEqual([...FILTER_IDS], ['all', 'available', 'sold', 'unregistered']);
  });

  test('compactRanges', () => {
    assert.equal(compactRanges([]), '');
    assert.equal(compactRanges([5]), '5');
    assert.equal(compactRanges([3, 1, 2, 5, 7, 8, 8]), '1-3, 5, 7-8');
    assert.equal(compactRanges(Array.from({ length: 400 }, (_, i) => i + 1)), '1-400');
    assert.equal(compactRanges([0, 401, 1.5, 9]), '9');
    for (const l of ['1-20, 35', '400, 1, 2', '10-12 11-15']) assert.deepEqual(be.parseNumberList(compactRanges(be.parseNumberList(l).numbers)).numbers, be.parseNumberList(l).numbers, 'the same numbers');
  });

  test('checkList: what will be sent is the same numbers as typed; the problems the backend would refuse are named', () => {
    assert.deepEqual(checkList('35, 1-20 5'), { ok: true, numbers: be.parseNumberList('35, 1-20 5').numbers, list: '1-20, 35' });
    for (const bad of ['', '   ', null, 7]) assert.equal(checkList(bad).ok, false);
    const r = /** @type {{ ok: false, message: string }} */ (checkList('1-5, 0, 20-10, x, 401, 7a, abcdefghijklmnopq'));
    assert.equal(r.ok, false);
    assert.match(r.message, /Not a cartela number or range from 1 to 400: "0", "20-10", "x", "401", "7a" and 1 more\./);
    assert.match(/** @type {{ message: string }} */ (checkList('abcdefghijklmnopq')).message, /"abcdefghijkl…"/);
    assert.match(/** @type {{ message: string }} */ (checkList('1,'.repeat(2049))).message, /longer than 4096 characters/);
    assert.equal(checkList(`${'1,'.repeat(2047)}1`).ok, true, 'exactly 4096 characters is accepted, as the backend does');
    assert.equal(checkList(' , , ').ok, false, 'no numbers');
  });

  test('search: digits are the number; anything else is part of the printed code, any case', () => {
    assert.equal(matchesQuery('', 7), true);
    assert.equal(matchesQuery('7', 7), true);
    assert.equal(matchesQuery('7', 17), false);
    assert.equal(matchesQuery('007', 7), true);
    assert.equal(matchesQuery(formatCartelaCode(7).toLowerCase(), 7), true);
    assert.equal(matchesQuery('pb-00', 7), true);
    assert.equal(matchesQuery('PB-017', 7), false);
    assert.equal(matchesQuery('<b>', 7), false);
  });

  test('rows: each filter, with the status from the backend rule; sold numbers not known yet give no sold or unsold rows', () => {
    const base = { registered: [1, 2, 3, 10], sold: [2, 10], roundState: 'selling', query: '' };
    const nums = (r) => (r.kind === 'registered' ? r.rows.map((x) => x.number) : r.numbers);
    assert.deepEqual(nums(cartelaRows({ ...base, filter: 'all' })), [1, 2, 3, 10]);
    assert.deepEqual(nums(cartelaRows({ ...base, filter: 'available' })), [1, 3]);
    assert.deepEqual(nums(cartelaRows({ ...base, filter: 'sold' })), [2, 10]);
    assert.deepEqual(cartelaRows({ ...base, filter: 'all' }).rows.map((x) => x.status), ['available', 'sold', 'available', 'sold']);
    assert.deepEqual(cartelaRows({ ...base, roundState: 'drawing', filter: 'sold' }).rows.map((x) => x.status), ['used', 'used']);
    const un = cartelaRows({ ...base, filter: 'unregistered' });
    assert.equal(un.numbers.length, 396);
    assert.deepEqual(un.numbers.slice(0, 3), [4, 5, 6]);
    assert.deepEqual(nums(cartelaRows({ ...base, filter: 'unregistered', query: '4' })), [4]);
    assert.deepEqual(nums(cartelaRows({ ...base, filter: 'all', query: '10' })), [10]);
    const unknown = { ...base, sold: null };
    assert.deepEqual(nums(cartelaRows({ ...unknown, filter: 'available' })), []);
    assert.deepEqual(nums(cartelaRows({ ...unknown, filter: 'sold' })), []);
    assert.deepEqual(cartelaRows({ ...unknown, filter: 'all' }).rows.map((x) => x.known), [false, false, false, false]);
    const noRound = { ...base, sold: null, roundState: null };
    assert.deepEqual(nums(cartelaRows({ ...noRound, filter: 'available' })), [1, 2, 3, 10], 'no live round: none is sold');
    assert.deepEqual(nums(cartelaRows({ ...noRound, filter: 'sold' })), []);
  });
});
