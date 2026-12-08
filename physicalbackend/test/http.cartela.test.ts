// Stage 4I without a database: the cartela and sale response DTOs, the registration error detail (D1), and the cartela routes through
// the full app (app.handle) for session failures and a database that cannot answer. The pool here never reaches PostgreSQL: it counts
// calls and fails the way a real one does. The PostgreSQL side is test/pg.http.cartela.test.ts.
import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import type { DeckCartela } from '../src/db/cartelaRepository.ts';
import { errorResponse } from '../src/http/errors.ts';
import { CartelaNoActiveDeckError } from '../src/services/cartelaService.ts';
import type { SqlPool } from '../src/db/pgTypes.ts';
import { cartelaDto, registrationError, saleDto } from '../src/routes/cartelas.ts';
import { CartelaAlreadyRegisteredError, CartelaValidationError } from '../src/services/cartelaService.ts';
import { SaleAlreadySoldError, type SaleRecord } from '../src/services/saleService.ts';
import { CARTELA_ROUTES, buildAccessApp } from './helpers/httpAccess.ts';

const CARTELA_FIELDS = ['number', 'code', 'deckId', 'registeredAt', 'registeredBy']; // P5-B1: deckId
const SALE_FIELDS = ['id', 'cartelaNumber', 'cartelaCode', 'playerLabel', 'priceSantim', 'clientRequestId', 'soldBy', 'soldAt'];

function failingPool(err: () => unknown): SqlPool & { calls: number } {
  const p = {
    calls: 0,
    async query() {
      p.calls += 1;
      throw err();
    },
    async connect(): Promise<never> {
      p.calls += 1;
      throw err();
    },
    async end() {},
  };
  return p as SqlPool & { calls: number };
}
const unavailable = () => Object.assign(new Error('terminating connection due to administrator command'), {
  code: '57P01', severity: 'FATAL', detail: 'Key (player_label)=(Abebe 0911223344)', query: 'SELECT player_key FROM physical_sales',
});
const body = async (r: Response) => JSON.parse(await r.text()) as Record<string, unknown>;

describe('cartela and sale DTOs: named fields only', () => {
  test('cartelaDto returns exactly the public cartela fields', () => {
    const c = { number: 7, code: 'PB-007-3', deckId: 2, registeredAt: '2026-11-18T10:00:00.000Z', registeredBy: 'op-1', internal: 1 } as unknown as DeckCartela;
    assert.deepEqual(Object.keys(cartelaDto(c)), CARTELA_FIELDS);
    assert.equal(cartelaDto(c).deckId, 2);
  });

  test('P5-B1: registering with no active deck is 409 no_active_deck', async () => {
    const r = errorResponse(new CartelaNoActiveDeckError());
    assert.equal(r.status, 409);
    assert.equal((await r.json() as Record<string, unknown>)['code'], 'no_active_deck');
  });
  test('saleDto returns exactly the public sale fields: never the player key, the round row or an audit sequence', () => {
    const s = {
      id: 's-1', roundId: 'r-1', cartelaNumber: 7, cartelaCode: 'PB-007-3', playerLabel: 'Abebe', priceSantim: 1000, clientRequestId: 'req-00000001',
      soldBy: 'op-1', soldAt: '2026-11-18T10:01:00.000Z', playerKey: 'abebe-key', auditSeq: 12,
    } as unknown as SaleRecord;
    assert.deepEqual(Object.keys(saleDto(s)), SALE_FIELDS);
    assert.doesNotMatch(JSON.stringify(saleDto(s)), /abebe-key|playerKey|auditSeq/);
  });
});

describe('registration error detail (D1)', () => {
  test('invalid items: 400 invalid_input with position and reason only; the refused input is never echoed', async () => {
    const err = new CartelaValidationError([
      { index: 0, input: 'SECRET-INPUT-0911223344', reason: 'format' },
      { index: 2, input: '7', reason: 'duplicate' },
      { index: null, input: 'whole-request', reason: 'too_long' },
    ]);
    const r = registrationError(err)!;
    assert.equal(r.status, 400);
    const b = await body(r);
    assert.deepEqual(b, {
      error: err.message, code: 'invalid_input',
      invalid: [{ index: 0, reason: 'format' }, { index: 2, reason: 'duplicate' }, { index: null, reason: 'too_long' }],
    });
    assert.doesNotMatch(JSON.stringify(b), /SECRET-INPUT|0911223344|whole-request/);
  });
  test('already registered: 409 already_registered naming the numbers', async () => {
    const r = registrationError(new CartelaAlreadyRegisteredError([3, 9]))!;
    assert.equal(r.status, 409);
    assert.deepEqual((await body(r))['numbers'], [3, 9]);
    assert.equal((await body(registrationError(new CartelaAlreadyRegisteredError([3]))!))['code'], 'already_registered');
  });
  test('any other error is left to errors.ts', () => {
    assert.equal(registrationError(new SaleAlreadySoldError(7)), null);
    assert.equal(registrationError(new Error('x')), null);
  });
});

describe('cartela routes through the full app, no database', () => {
  test('every cartela route without a session: 401, and the database is never touched', async () => {
    const pool = failingPool(unavailable);
    const t = buildAccessApp(pool);
    for (const [m, p, b] of CARTELA_ROUTES) {
      assert.equal((await t.send(m, p, null, b)).status, 401, `${m} ${p}`);
      assert.equal((await t.send(m, p, 'not-a-jwt', b)).status, 401, `${m} ${p}`);
    }
    assert.equal(pool.calls, 0);
  });

  test('database down: every cartela route answers 503 database_unavailable with a constant body; no label or key leaks', async () => {
    const pool = failingPool(unavailable);
    const t = buildAccessApp(pool);
    const op = t.account({ isMainAdmin: false });
    for (const [m, p, b] of CARTELA_ROUTES) {
      const r = await t.send(m, p, op, b);
      assert.equal(r.status, 503, `${m} ${p}`);
      assert.deepEqual(r.json, { error: 'Database unavailable', code: 'database_unavailable' });
      assert.equal(r.headers.get('retry-after'), '5');
    }
    for (const text of [...t.responses, ...t.logs]) assert.doesNotMatch(text, /Abebe|0911223344|player_key|playerKey|SELECT/, text);
  });

  test('void, refund, payout, unregister and edit paths do not exist: 404, database never touched', async () => {
    const pool = failingPool(unavailable);
    const t = buildAccessApp(pool);
    const boss = t.account({ isMainAdmin: true });
    for (const [m, p] of [
      ['DELETE', '/cartelas/7'], ['POST', '/cartelas/7/unregister'], ['PATCH', '/cartelas/7'], ['PUT', '/cartelas'],
      ['POST', '/rounds/r-1/sales/s-1/void'], ['DELETE', '/rounds/r-1/sales/s-1'], ['PATCH', '/rounds/r-1/sales/s-1'], ['GET', '/rounds/r-1/sales/s-1'],
      ['POST', '/rounds/r-1/refunds'], ['POST', '/rounds/r-1/sales/s-1/refund'], ['POST', '/rounds/r-1/payouts'], ['GET', '/rounds/r-1/players'],
      ['GET', '/sales'], ['POST', '/sales'],
    ] as const) {
      assert.equal((await t.send(m, p, boss)).status, 404, `${m} ${p}`);
    }
    assert.equal(pool.calls, 0);
  });
});
