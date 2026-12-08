// Stage S3d-2b: saleRules.js. The copies of the backend's rules are compared with the backend's own functions
// (physicalbackend/src/services/saleService.ts validatePlayerLabel and validateClientRequestId, db/salesRepository.ts limits),
// over fixed cases and a deterministic spread of labels; then the tab's own helpers (input check, sellers, search, totals, time).
import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import {
  CLIENT_REQUEST_ID_RE, PLAYER_LABEL_MAX, PLAYER_LABEL_RAW_MAX, SELLER_FILTERS, checkSaleInput, matchesSale, saleRows, saleTime, salesTotal,
  sellerText, validateClientRequestId, validatePlayerLabel,
} from '../saleRules.js';
import { newClientRequestId } from '../rules.js';

const BACKEND = new URL('../../../physicalbackend/src/', import.meta.url);
const svc = await import(new URL('services/saleService.ts', BACKEND).href);
const repo = await import(new URL('db/salesRepository.ts', BACKEND).href);
const { formatCartelaCode } = await import(new URL('domain/cartela.ts', BACKEND).href);

function rng(seed) {
  let x = seed >>> 0;
  return () => {
    x = (x * 1664525 + 1013904223) >>> 0;
    return x / 2 ** 32;
  };
}

describe('the backend rules, copied', () => {
  test('limits and the request id rule', () => {
    assert.equal(PLAYER_LABEL_MAX, repo.PLAYER_LABEL_MAX);
    assert.equal(PLAYER_LABEL_RAW_MAX, svc.PLAYER_LABEL_RAW_MAX);
    assert.equal(String(CLIENT_REQUEST_ID_RE), String(repo.CLIENT_REQUEST_ID_RE));
    for (const v of ['abcdefgh', 'a'.repeat(64), 'a'.repeat(65), 'abcdefg', 'abc def gh', 'abc_def-12', '\u00e9'.repeat(9), '', null, 12345678]) assert.equal(validateClientRequestId(v), svc.validateClientRequestId(v), String(v));
    for (let i = 0; i < 50; i += 1) assert.equal(svc.validateClientRequestId(newClientRequestId()), true, 'rules.js makes ids the backend accepts');
  });

  test('validatePlayerLabel answers exactly as the backend: fixed cases and 1000 generated labels', () => {
    const cases = ['Abebe Kebede', '  Abebe   Kebede  ', '\u12a0\u1260\u1260', '0911223344', '+251911', 'O\'Brien-Smith.', '...', '- \' .', '', ' ', null, 7, '\u00e9t\u00e9', 'e\u0301te\u0301', 'a\u00a0b', 'a\u2003b', 'a\tb\nc', 'a'.repeat(40), 'a'.repeat(41), ` ${'a'.repeat(40)} `, `${'a '.repeat(20)}`, 'a'.repeat(200), 'a'.repeat(201), ' '.repeat(199) + 'a', ' '.repeat(250) + 'Abebe', 'Abebe' + '\t'.repeat(196), '<script>', 'x&y', '\u1369', '\u135d', '\u2d80', '\uab2e', '\uab2f', '\u0250', '\u024f', '\u00d7', '\u00f7', '\ud83d\ude00', '\u200b'];
    const random = rng(20261120);
    const pool = ['a', 'Z', '7', ' ', '\u00a0', '\t', '.', '-', "'", '\u12a0', '\u1380', '\u00e9', 'e\u0301', '<', '&', '\u200b', '\u3000', '\u1369', '\ud83d\ude00'];
    for (let i = 0; i < 1000; i += 1) {
      const n = Math.floor(random() * 50);
      cases.push(Array.from({ length: n }, () => pool[Math.floor(random() * pool.length)]).join(''));
    }
    for (const c of cases) assert.deepEqual(validatePlayerLabel(c), svc.validatePlayerLabel(c), JSON.stringify(c));
  });
});

describe('the tab helpers', () => {
  test('checkSaleInput: the cartela by the backend rule, then the label; the label is kept exactly as typed', () => {
    assert.deepEqual(checkSaleInput('7', '  Abebe  '), { ok: true, cartelaNumber: 7, cartelaCode: formatCartelaCode(7), playerLabel: '  Abebe  ' });
    assert.deepEqual(checkSaleInput(formatCartelaCode(12).toLowerCase(), 'Abebe'), { ok: true, cartelaNumber: 12, cartelaCode: formatCartelaCode(12), playerLabel: 'Abebe' });
    const bad = (c, l) => /** @type {{ ok: false, field: string, message: string }} */ (checkSaleInput(c, l));
    assert.equal(bad('', 'Abebe').field, 'cartela');
    assert.match(bad('401', 'Abebe').message, /from 1 to 400/);
    assert.match(bad(`${formatCartelaCode(7).slice(0, -1)}${(Number(formatCartelaCode(7).slice(-1)) + 1) % 10}`, 'Abebe').message, /check digit/);
    assert.match(bad('7a', 'Abebe').message, /not a number from 1 to 400 or a printed code/);
    assert.equal(bad('7', '').field, 'playerLabel');
    assert.match(bad('7', 'a'.repeat(41)).message, /longer than 40/);
    assert.match(bad('7', '<b>').message, /Latin or Ethiopic letters/);
    assert.equal(bad(7, 'Abebe').field, 'cartela', 'only typed text');
  });

  test('sellers in words only; filters', () => {
    assert.equal(sellerText(true), 'You');
    assert.equal(sellerText(false), 'Another operator');
    assert.equal(sellerText(null), 'Operator');
    assert.deepEqual(SELLER_FILTERS.map((f) => f.id), ['all', 'mine', 'others']);
    const rows = [
      { id: 'a', cartelaNumber: 7, cartelaCode: formatCartelaCode(7), playerLabel: 'Abebe Kebede', priceSantim: 1000, byMe: true, soldAt: 'x' },
      { id: 'b', cartelaNumber: 17, cartelaCode: formatCartelaCode(17), playerLabel: 'Almaz', priceSantim: 1500, byMe: false, soldAt: 'x' },
    ];
    assert.deepEqual(saleRows({ sales: rows, query: '', seller: 'mine' }).map((r) => r.id), ['a']);
    assert.deepEqual(saleRows({ sales: rows, query: '', seller: 'others' }).map((r) => r.id), ['b']);
    assert.deepEqual(saleRows({ sales: rows, query: '7', seller: 'all' }).map((r) => r.id), ['a'], 'digits are the number exactly');
    assert.deepEqual(saleRows({ sales: rows, query: 'almaz', seller: 'all' }).map((r) => r.id), ['b']);
    assert.deepEqual(saleRows({ sales: rows, query: formatCartelaCode(17).toLowerCase(), seller: 'all' }).map((r) => r.id), ['b']);
    assert.equal(matchesSale('zz', rows[0]), false);
    assert.equal(salesTotal(rows), '25.00 ETB');
    assert.equal(salesTotal([]), '0.00 ETB');
  });

  test('sale time in the business time zone; UTC without one; nothing else', () => {
    assert.equal(saleTime('2026-11-20T10:05:09.000Z', 'Africa/Addis_Ababa'), '13:05:09');
    assert.equal(saleTime('2026-11-20T22:00:00Z', 'Africa/Addis_Ababa'), '01:00:00');
    assert.equal(saleTime('2026-11-20T10:05:09.000Z', undefined), '10:05:09 UTC');
    assert.equal(saleTime('2026-11-20T10:05:09.000Z', 'Not/AZone'), '10:05:09 UTC');
    for (const v of ['', 'yesterday', '2026-11-20 10:05:09', null, 5]) assert.equal(saleTime(v, 'Africa/Addis_Ababa'), '—');
  });
});
