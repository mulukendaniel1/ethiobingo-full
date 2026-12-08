import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { inspectToken } from '../src/auth/jwtClaims.ts';
import { makeRawToken, makeToken } from './helpers/authFixtures.ts';

describe('local token inspection (unverified, restrictive only)', () => {
  test('reads exp in seconds and returns it in milliseconds', () => {
    assert.deepEqual(inspectToken(makeToken({ expMs: 1_700_000_000_000 })), { ok: true, expiresAtMs: 1_700_000_000_000 });
    assert.deepEqual(inspectToken(makeRawToken({ alg: 'HS256' }, { exp: 1_700_000_000.5 })), { ok: true, expiresAtMs: 1_700_000_000_500 });
  });
  test('a token without exp is accepted but reports no expiry', () => {
    assert.deepEqual(inspectToken(makeToken({ expMs: null })), { ok: true, expiresAtMs: null });
  });
  test('HMAC algorithms are accepted', () => {
    for (const alg of ['HS256', 'HS384', 'HS512']) assert.equal(inspectToken(makeToken({ alg })).ok, true, alg);
  });
  test('other algorithms, including none, are refused', () => {
    for (const alg of ['none', 'None', 'RS256', 'ES256', 'PS256', 'hs256', '']) assert.equal(inspectToken(makeToken({ alg })).ok, false, alg);
    assert.equal(inspectToken(makeRawToken({ typ: 'JWT' }, { exp: 1_800_000_000 })).ok, false, 'missing alg');
    assert.equal(inspectToken(makeRawToken({ alg: 5 }, { exp: 1_800_000_000 })).ok, false, 'alg not a string');
  });
  test('header or payload that is not a JSON object is refused', () => {
    const sig = 'c2lnbmF0dXJl';
    const b = (s: string) => Buffer.from(s).toString('base64url');
    const bad = [
      `${b('not json')}.${b('{"exp":1800000000}')}.${sig}`,
      `${b('{"alg":"HS256"}')}.${b('not json')}.${sig}`,
      `${b('[]')}.${b('{"exp":1800000000}')}.${sig}`,
      `${b('{"alg":"HS256"}')}.${b('[1,2]')}.${sig}`,
      `${b('{"alg":"HS256"}')}.${b('"text"')}.${sig}`,
      `${b('{"alg":"HS256"}')}.${b('null')}.${sig}`,
      `${Buffer.from([0xff, 0xfe]).toString('base64url')}.${b('{}')}.${sig}`,
      'a.b',
      'a.b.c.d',
    ];
    for (const t of bad) assert.equal(inspectToken(t).ok, false, t.slice(0, 30));
  });
  test('an exp that is not a sane number of seconds is refused', () => {
    for (const exp of ['1800000000', null, 0, -5, true, [1], { a: 1 }, 1.7e12 /* milliseconds by mistake */]) {
      assert.equal(inspectToken(makeRawToken({ alg: 'HS256' }, { exp })).ok, false, JSON.stringify(exp));
    }
  });
  test('the signature part is never examined: only the header and payload decide', () => {
    const t = makeToken({ expMs: 1_800_000_000_000 });
    const [h, p] = t.split('.') as [string, string];
    assert.deepEqual(inspectToken(`${h}.${p}.x`), inspectToken(`${h}.${p}.completely-different-signature`));
  });
  test('inspection can only restrict: it returns an expiry and nothing that identifies a user', () => {
    const r = inspectToken(makeToken({ payload: { id: 'someone', isMainAdmin: true, role: 'admin' } }));
    assert.deepEqual(Object.keys(r).sort(), ['expiresAtMs', 'ok']);
  });
});
