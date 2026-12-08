// Source scans: cheap guarantees about HOW the auth code is written.
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const SRC = fileURLToPath(new URL('../src', import.meta.url));
const dirs = ['auth', 'routes'];
const files = dirs.flatMap((d) =>
  readdirSync(join(SRC, d))
    .filter((f) => f.endsWith('.ts'))
    .map((f) => ({ rel: `${d}/${f}`, text: readFileSync(join(SRC, d, f), 'utf8') })),
);
const code = (t: string) => t.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');

describe('auth source rules', () => {
  test('there are auth source files to scan', () => {
    assert.ok(files.length >= 6);
  });
  test('the token is never read from the URL, query string or cookies', () => {
    for (const f of files) {
      assert.ok(!/searchParams|URLSearchParams|\.query\b|\brequest\.url\b|\.cookies?\b|['"]cookie['"]/i.test(code(f.text)), `${f.rel} reads URL, query or cookie data`);
    }
  });
  test('the only header the auth code reads is Authorization', () => {
    for (const f of files) {
      for (const m of code(f.text).matchAll(/headers\.get\(\s*['"]([^'"]+)['"]\s*\)/g)) assert.equal(m[1]!.toLowerCase(), 'authorization', `${f.rel} reads header ${m[1]}`);
    }
  });
  test('log calls never mention tokens, fingerprints, user ids, emails or Telegram data', () => {
    for (const f of files) {
      for (const line of code(f.text).split('\n')) {
        if (/logger\.(warn|info|error)\(|logLimited\(|\blog\.(warn|info|error|debug)\(/.test(line)) {
          assert.ok(!/token|fingerprint|\bfp\b|userId|\bid\b|email|telegram/i.test(line), `${f.rel}: ${line.trim()}`);
        }
      }
    }
  });
  test('no raw console, no process.env, no direct Redis or database clients', () => {
    for (const f of files) {
      const c = code(f.text);
      assert.ok(!/\bconsole\./.test(c) && !/process\.env/.test(c), `${f.rel} uses console or process.env`);
      assert.ok(!/from ['"](ioredis|mongoose)['"]/.test(c), `${f.rel} imports a client library directly`);
    }
  });
  test('the auth code stores nothing but fingerprint-keyed minimal entries', () => {
    const cache = files.find((f) => f.rel === 'auth/cache.ts')!.text;
    assert.match(cache, /key\('auth', checkedFingerprint\(fingerprint\)\)/);
    assert.match(cache, /key\('authneg', checkedFingerprint\(fingerprint\)\)/);
    assert.match(cache, /key\('authtomb', checkedFingerprint\(fingerprint\)\)/);
    assert.match(cache, /JSON\.stringify\(\{ v: 1, id: identity\.userId, m: identity\.isMainAdmin \}\)/);
    assert.match(cache, /JSON\.stringify\(\{ v: 1, c: cause \}\)/);
    for (const f of files) assert.ok(!/\.set\(\s*[^,]*token/i.test(code(f.text)), `${f.rel} passes a token to a Redis set`);
  });
});
