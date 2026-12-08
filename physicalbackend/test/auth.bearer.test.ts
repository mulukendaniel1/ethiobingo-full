import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { parseBearerHeader, tokenFingerprint } from '../src/auth/bearer.ts';
import { makeToken } from './helpers/authFixtures.ts';

describe('bearer header parsing', () => {
  test('accepts a well-formed Bearer token and returns it unchanged', () => {
    const t = makeToken();
    assert.deepEqual(parseBearerHeader(`Bearer ${t}`), { ok: true, token: t });
  });
  test('the scheme is case-insensitive', () => {
    const t = makeToken();
    assert.deepEqual(parseBearerHeader(`bearer ${t}`), { ok: true, token: t });
    assert.deepEqual(parseBearerHeader(`BEARER ${t}`), { ok: true, token: t });
  });
  test('missing header is reported as missing', () => {
    for (const v of [null, undefined, '', '   ']) assert.deepEqual(parseBearerHeader(v), { ok: false, reason: 'missing_header' });
  });
  test('everything else is malformed', () => {
    const t = makeToken();
    const [a, b, c] = t.split('.') as [string, string, string];
    const bad = [
      `Basic ${t}`,
      'Bearer',
      'Bearer ',
      `Bearer  ${t}`, // two spaces
      ` Bearer ${t}`,
      `Bearer ${t} `,
      `Bearer ${a}.${b}`, // two segments
      `Bearer ${a}.${b}.${c}.${c}`, // four segments
      `Bearer ${a}.${b}.`,
      'Bearer not-a-jwt',
      `Bearer ${t}, Bearer ${t}`, // two Authorization headers joined by the Headers API
      `Bearer ${a}.${b}.${c}=`,
      `Bearer ${t}\u0000`,
      `Bearer ${'a'.repeat(5000)}.${b}.${c}`,
      t, // token without a scheme
    ];
    for (const v of bad) assert.deepEqual(parseBearerHeader(v), { ok: false, reason: 'malformed_header' }, v.slice(0, 30));
  });
  test('fingerprint is a stable SHA-256 hex digest that does not contain the token', () => {
    const t = makeToken();
    const f = tokenFingerprint(t);
    assert.match(f, /^[0-9a-f]{64}$/);
    assert.equal(f, tokenFingerprint(t));
    assert.notEqual(f, tokenFingerprint(makeToken()));
    for (const part of t.split('.')) assert.ok(!f.includes(part));
  });
});
