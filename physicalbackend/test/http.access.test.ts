// Operator dashboard B2 without a database: body and parameter validation (src/http/request.ts), the error mapping
// (src/http/errors.ts), and the full app through app.handle() for session failures and database failures. The pool here never
// reaches PostgreSQL: it counts calls and fails the way a real one does. The PostgreSQL side is test/pg.http.access.test.ts.
import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { errorResponse } from '../src/http/errors.ts';
import { idParam, MAX_BODY_BYTES, readJsonObject, RequestInputError } from '../src/http/request.ts';
import { sanitizeDbError, TxError } from '../src/db/unitOfWork.ts';
import type { SqlPool } from '../src/db/pgTypes.ts';
import { RoundCommissionError, RoundNotFoundError } from '../src/services/roundService.ts';
import { DrawCommitmentError } from '../src/services/drawService.ts';
import { SaleAlreadySoldError } from '../src/services/saleService.ts';
import { PinFormatError, PinLockedError, PinServiceError } from '../src/services/pinService.ts';
import { SettingInputError } from '../src/services/settingsService.ts';
import { OperatorServiceError } from '../src/services/operatorService.ts';
import { makeRawToken, makeToken } from './helpers/authFixtures.ts';
import { ACCESS_ROUTES, buildAccessApp } from './helpers/httpAccess.ts';

const SECRET_DETAIL = 'Key (salt)=(c2VjcmV0LXNhbHQ) ball order 17,4,60 pin 482916';
const jsonReq = (body: string | Uint8Array, type = 'application/json', extra: Record<string, string> = {}) =>
  new Request('http://localhost/x', { method: 'POST', headers: { 'Content-Type': type, ...extra }, body });
async function refusal(p: Promise<unknown>): Promise<RequestInputError> {
  try {
    await p;
  } catch (e) {
    assert.ok(e instanceof RequestInputError, String(e));
    return e;
  }
  assert.fail('expected a refusal');
}
const body = async (r: Response) => JSON.parse(await r.text()) as Record<string, unknown>;

function pgError(code: string, message: string, severity = 'ERROR') {
  return Object.assign(new Error(message), { code, severity, detail: SECRET_DETAIL, where: 'PL/pgSQL function x', query: 'SELECT salt FROM t', constraint: 'physical_x_ck' });
}

// A pool that never reaches a database: every call fails with `err` and is counted.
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

describe('request bodies and parameters', () => {
  test('a JSON object with only the allowed fields is returned as a null-prototype copy', async () => {
    const out = await readJsonObject(jsonReq('{"pin":"482916","value":3}'), ['pin', 'value', 'other']);
    assert.deepEqual({ ...out }, { pin: '482916', value: 3 });
    assert.equal(Object.getPrototypeOf(out), null);
    assert.deepEqual({ ...(await readJsonObject(jsonReq('{}', 'application/json; charset=utf-8'), ['pin'])) }, {});
  });

  test('wrong type, too large, bad UTF-8, bad JSON, non-objects and unknown fields are refused; nothing quotes the body', async () => {
    const cases: Array<[Request, number, string]> = [
      [jsonReq('{"pin":"1"}', 'text/plain'), 415, 'unsupported_media_type'],
      [new Request('http://localhost/x', { method: 'POST', body: '{}' }), 415, 'unsupported_media_type'],
      [jsonReq(JSON.stringify({ pin: 'x'.repeat(MAX_BODY_BYTES) })), 413, 'body_too_large'],
      [jsonReq('{}', 'application/json', { 'Content-Length': String(MAX_BODY_BYTES + 1) }), 413, 'body_too_large'],
      [jsonReq(new Uint8Array([0x7b, 0xff, 0x7d])), 400, 'invalid_json'],
      [jsonReq('{"pin":"482916",'), 400, 'invalid_json'],
      [jsonReq(''), 400, 'invalid_json'],
      [jsonReq('[1,2]'), 400, 'invalid_body'],
      [jsonReq('null'), 400, 'invalid_body'],
      [jsonReq('"482916"'), 400, 'invalid_body'],
      [jsonReq('{"pin":"482916","role":"main_admin"}'), 400, 'unknown_field'],
      [jsonReq('{"isMainAdmin":true}'), 400, 'unknown_field'],
      [jsonReq('{"actorId":"boss"}'), 400, 'unknown_field'],
      [jsonReq('{"__proto__":{"role":"main_admin"}}'), 400, 'unknown_field'],
    ];
    for (const [r, status, code] of cases) {
      const e = await refusal(readJsonObject(r, ['pin']));
      assert.deepEqual([e.status, e.code], [status, code], code);
      assert.ok(!e.message.includes('482916') && !e.message.includes('main_admin') && !e.message.includes('boss'), e.message);
    }
    const unk = await refusal(readJsonObject(jsonReq('{"role":1}'), ['pin']));
    assert.equal(unk.field, 'role');
    const odd = await refusal(readJsonObject(jsonReq('{"<script>":1}'), ['pin']));
    assert.equal(odd.field, null, 'a field name that is not a plain word is not echoed');
  });

  test('id parameters follow the database id rules', () => {
    assert.equal(idParam('op-1', 'userId'), 'op-1');
    for (const bad of ['', 'a b', 'x'.repeat(65), '../x', undefined, 5]) assert.throws(() => idParam(bad, 'userId'), RequestInputError);
  });
});

describe('error mapping', () => {
  test('service errors keep their code and safe fields; statuses follow the table; never 401', async () => {
    const cases: Array<[unknown, number, string]> = [
      [new RoundNotFoundError('r-1'), 404, 'round_not_found'],
      [new RoundCommissionError('missing'), 409, 'commission_not_approved'],
      [new SaleAlreadySoldError(12), 409, 'already_sold'],
      [new PinFormatError('pin', 'too_simple'), 400, 'invalid_pin'],
      [new PinServiceError('pin_rejected', 'wrong PIN'), 403, 'pin_rejected'],
      [new SettingInputError('value', 'out_of_range', 'auto_draw_interval_ms must be a whole number from 1000 to 60000'), 400, 'invalid_input'],
      [new OperatorServiceError('already_operator', 'op-1 is already an operator'), 409, 'already_operator'],
    ];
    for (const [err, status, code] of cases) {
      const r = errorResponse(err, { error() {} });
      assert.equal(r.status, status, code);
      const b = await body(r);
      assert.equal(b['code'], code);
      assert.equal(r.headers.get('cache-control'), 'no-store');
    }
    const input = await body(errorResponse(new SettingInputError('value', 'out_of_range', 'x'), { error() {} }));
    assert.deepEqual([input['field'], input['reason']], ['value', 'out_of_range']);
  });

  test('a PIN lock answers 403 with Retry-After in seconds and retryAfterMs', async () => {
    const r = errorResponse(new PinLockedError(61_500), { error() {} });
    assert.equal(r.status, 403);
    assert.equal(r.headers.get('retry-after'), '62');
    assert.deepEqual(await body(r), { error: 'too many wrong PINs: try again later', code: 'pin_locked', retryAfterMs: 61_500 });
  });

  test('a damaged commitment answers 500 and names no ball and no salt', async () => {
    const r = errorResponse(new DrawCommitmentError('r-1'), { error() {} });
    assert.equal(r.status, 500);
    const text = JSON.stringify(await body(r));
    assert.ok(!/salt|order":|[0-9]+,[0-9]+/.test(text.replace('ball order', '')), text);
  });

  test('database errors: unavailable and busy are 503 with Retry-After, the rest 500; no message, detail, SQL or constraint leaks', async () => {
    const cases: Array<[unknown, number, string]> = [
      [pgError('57P01', 'terminating connection due to administrator command', 'FATAL'), 503, 'database_unavailable'],
      [pgError('57P03', 'the database system is in recovery mode', 'FATAL'), 503, 'database_unavailable'],
      [pgError('08006', 'connection failure', 'FATAL'), 503, 'database_unavailable'],
      [pgError('53300', 'too many connections', 'FATAL'), 503, 'database_unavailable'],
      [new Error('timeout exceeded when trying to connect'), 503, 'database_unavailable'],
      [Object.assign(new Error('connect ECONNREFUSED 127.0.0.1:5434'), { code: 'ECONNREFUSED' }), 503, 'database_unavailable'],
      [pgError('40001', 'could not serialize access'), 503, 'database_busy'],
      [pgError('23514', 'new row violates check constraint "physical_x_ck" salt=c2VjcmV0'), 500, 'internal_error'],
      [pgError('22P02', 'invalid input syntax for type integer: "482916"'), 500, 'internal_error'],
      [sanitizeDbError(pgError('42P01', 'relation "physical_secret" does not exist')), 500, 'internal_error'],
      [new TxError('the transaction wrote no audit record, so it was rolled back'), 500, 'internal_error'],
      [new Error(`unexpected ${SECRET_DETAIL}`), 500, 'internal_error'],
      ['a thrown string 482916', 500, 'internal_error'],
    ];
    for (const [err, status, code] of cases) {
      const logs: string[] = [];
      const r = errorResponse(err, { error: (m, f) => void logs.push(JSON.stringify({ m, f })) });
      const text = await r.text();
      assert.equal(r.status, status, code);
      assert.equal(JSON.parse(text)['code'], code);
      if (status === 503) assert.ok(r.headers.get('retry-after'));
      for (const leak of ['salt', 'c2VjcmV0', '482916', 'SELECT', 'physical_x_ck', 'physical_secret', 'PL/pgSQL', '17,4,60', 'administrator', '127.0.0.1']) {
        assert.ok(!text.includes(leak), `response for ${code} leaks ${leak}`);
        assert.ok(!logs.join('').includes(leak), `log for ${code} leaks ${leak}`);
      }
      assert.equal(logs.length, 1, 'one log line, with the kind and SQLSTATE only');
    }
  });
});

describe('the app without a database: session failures never reach PostgreSQL; database failures map safely', () => {
  test('no token, a malformed header or token, an expired token, a replaced session: 401 on every route, no database call', async () => {
    const pool = failingPool(() => new Error('must not be called'));
    const t = buildAccessApp(pool);
    const who: Array<[string | null, string, Record<string, string>?]> = [
      [null, 'Not authenticated'],
      ['not-a-jwt', 'Not authenticated'],
      [makeRawToken({ alg: 'none', typ: 'JWT' }, { id: 'x', exp: Date.now() / 1000 + 600 }), 'Not authenticated'],
      [makeToken({ expMs: Date.now() - 60_000 }), 'Session expired'],
    ];
    const replaced = t.account();
    t.replaceSession(replaced);
    who.push([replaced.token, 'Duplicate session detected']);
    for (const [token, message] of who) {
      for (const [method, path, b] of ACCESS_ROUTES) {
        const r = await t.send(method, path, token, b);
        assert.equal(r.status, 401, `${method} ${path} ${message}`);
        assert.deepEqual(r.json, { error: message });
        assert.equal(r.headers.get('www-authenticate'), 'Bearer');
      }
    }
    // Basic and lowercase schemes, a token in the query string or the body are not credentials.
    const a = t.account();
    for (const [headers, path] of [[{ Authorization: `Basic ${a.token}` }, '/session'], [{}, `/session?token=${a.token}`], [{ Authorization: `bearer${a.token}` }, '/session']] as const) {
      assert.equal((await t.send('GET', path, null, undefined, headers)).status, 401, path);
    }
    assert.equal(pool.calls, 0, 'the database was never asked');
  });

  test('the admin API down: 503 with Retry-After, the body never says why, no database call', async () => {
    const pool = failingPool(() => new Error('must not be called'));
    const t = buildAccessApp(pool);
    const a = t.account();
    t.state.down = true;
    for (const [method, path, b] of ACCESS_ROUTES) {
      const r = await t.send(method, path, a, b);
      assert.equal(r.status, 503, `${method} ${path}`);
      assert.deepEqual(r.json, { error: 'Authentication service unavailable' });
    }
    assert.equal(pool.calls, 0);
  });

  test('database down or failing while checking the allowlist: 503 / 500 with a constant body; logs hold only kind and SQLSTATE', async () => {
    const cases: Array<[() => unknown, number, string]> = [
      [() => pgError('57P01', 'terminating connection due to administrator command', 'FATAL'), 503, 'database_unavailable'],
      [() => new Error('timeout exceeded when trying to connect'), 503, 'database_unavailable'],
      [() => pgError('42501', 'permission denied for table physical_operators'), 500, 'internal_error'],
    ];
    for (const [err, status, code] of cases) {
      const t = buildAccessApp(failingPool(err));
      const a = t.account({ isMainAdmin: false });
      for (const [method, path, b] of ACCESS_ROUTES) {
        const r = await t.send(method, path, a, b);
        assert.equal(r.status, status, `${method} ${path} ${code}`);
        assert.equal(r.json['code'], code);
        for (const leak of ['salt', 'physical_operators', 'SELECT', 'administrator', '482916']) assert.ok(!r.text.includes(leak), `${path} leaks ${leak}`);
      }
      for (const line of t.logs) {
        const f = JSON.parse(line).f as Record<string, unknown>;
        assert.deepEqual(Object.keys(f).sort(), ['kind', 'sqlState']);
      }
      assert.ok(t.logs.length >= ACCESS_ROUTES.length);
    }
  });

  test('a main admin with the database down: the identity is checked, nothing is written, and the answer is still 503', async () => {
    const pool = failingPool(() => pgError('57P03', 'the database system is in recovery mode', 'FATAL'));
    const t = buildAccessApp(pool);
    const boss = t.account({ isMainAdmin: true });
    const r = await t.send('POST', '/operators', boss, { userId: 'op-1', pin: '482916' });
    assert.equal(r.status, 503);
    assert.equal(r.json['code'], 'database_unavailable');
    assert.ok(pool.calls >= 1);
  });
});
