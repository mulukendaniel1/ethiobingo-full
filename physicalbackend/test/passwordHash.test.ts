// B3a unit tests for password hashing (src/lib/passwordHash.ts): Argon2id itself (the RFC 9106 test vector), the approved parameters
// and stored format, round trip, wrong passwords, tampered, malformed and out-of-range stored values, the limit of 4 hashes at once,
// and the dummy verification for unknown usernames. No database.
import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import * as nodeCrypto from 'node:crypto';
import {
  argon2Available, hashingLoad, hashPassword, isPasswordHash, MAX_CONCURRENT, PASSWORD_ALGORITHM, PASSWORD_ARGON2, PASSWORD_ARGON2_VERSION,
  PASSWORD_HASH_RE, PASSWORD_KEY_BYTES, PASSWORD_SALT_BYTES, verifyDummy, verifyPassword,
} from '../src/lib/passwordHash.ts';

const PW = 'Tsehay-Gate7River';

type Argon2SyncFn = (algorithm: string, parameters: Record<string, unknown>) => Buffer;
const argon2Sync = (nodeCrypto as unknown as { argon2Sync: Argon2SyncFn }).argon2Sync;

// Rebuilds a stored string with one part replaced: [algorithm, version, params, salt, hash].
function withPart(stored: string, index: number, value: string): string {
  const parts = stored.split('$'); // ['', 'argon2id', 'v=19', 'm=..,t=..,p=..', salt, hash]
  parts[index + 1] = value;
  return parts.join('$');
}

describe('B3a password hashing (Argon2id)', () => {
  test('this runtime has Argon2id, and it is the real algorithm: the RFC 9106 section 5.3 test vector', () => {
    assert.equal(argon2Available(), true);
    const tag = argon2Sync('argon2id', {
      message: Buffer.alloc(32, 0x01), nonce: Buffer.alloc(16, 0x02), secret: Buffer.alloc(8, 0x03), associatedData: Buffer.alloc(12, 0x04),
      parallelism: 4, tagLength: 32, memory: 32, passes: 3,
    });
    assert.equal(tag.toString('hex'), '0d640df58d78766c08c037a34a8b53c9d01ef0452d75b65eb52520e96b01e659');
  });

  test('approved parameters: Argon2id v19, 19456 KiB, 2 passes, parallelism 1, 16-byte salt, 32-byte output, 4 at once', () => {
    assert.equal(PASSWORD_ALGORITHM, 'argon2id');
    assert.equal(PASSWORD_ARGON2_VERSION, 19);
    assert.deepEqual({ ...PASSWORD_ARGON2 }, { memory: 19456, passes: 2, parallelism: 1 });
    assert.deepEqual([PASSWORD_SALT_BYTES, PASSWORD_KEY_BYTES, MAX_CONCURRENT], [16, 32, 4]);
  });

  test('stored as $argon2id$v=19$m=19456,t=2,p=1$salt$hash; the hash is exactly Argon2id of the password with that salt', async () => {
    const a = await hashPassword(PW);
    assert.match(a, /^\$argon2id\$v=19\$m=19456,t=2,p=1\$[A-Za-z0-9+/]{22}\$[A-Za-z0-9+/]{43}$/);
    assert.match(a, PASSWORD_HASH_RE);
    assert.ok(isPasswordHash(a));
    const [, , , , salt, hash] = a.split('$');
    const saltBytes = Buffer.from(salt!, 'base64');
    assert.equal(saltBytes.length, 16);
    const expected = argon2Sync('argon2id', { message: PW, nonce: saltBytes, parallelism: 1, tagLength: 32, memory: 19456, passes: 2 });
    assert.equal(Buffer.from(hash!, 'base64').toString('hex'), expected.toString('hex'));
  });

  test('a new random salt every time; the stored value never holds the password', async () => {
    const all = await Promise.all(Array.from({ length: 6 }, () => hashPassword(PW)));
    assert.equal(new Set(all).size, 6, 'six different hashes');
    assert.equal(new Set(all.map((h) => h.split('$')[4])).size, 6, 'six different salts');
    for (const h of all) assert.ok(!h.includes(PW) && !h.includes(Buffer.from(PW).toString('base64').replace(/=+$/, '')));
  });

  test('round trip; a wrong, truncated, extended or differently normalised password fails', async () => {
    const h = await hashPassword(PW);
    assert.equal(await verifyPassword(PW, h), true);
    for (const wrong of ['Tsehay-Gate7Rive', `${PW}x`, `${PW} `, PW.toLowerCase(), PW.toUpperCase(), '', 'x']) {
      assert.equal(await verifyPassword(wrong, h), false, JSON.stringify(wrong));
    }
    const nfc = await hashPassword('Café-River1');
    assert.equal(await verifyPassword('Café-River1', nfc), true);
    assert.equal(await verifyPassword('Café-River1', nfc), false, 'callers pass the NFC form (passwordPolicy.normalizePassword)');
  });

  test('malformed, tampered or out-of-range stored values answer false and never throw', async () => {
    const h = await hashPassword(PW);
    const salt = h.split('$')[4]!;
    const hash = h.split('$')[5]!;
    const flip = (s: string) => `${s.slice(0, -1)}${s.endsWith('A') ? 'B' : 'A'}`;
    const bad: [string, string][] = [
      ['empty', ''], ['plain text', 'plain'], ['truncated', h.slice(0, -2)], ['extended', `${h}x`], ['padded base64', `${h}=`],
      ['argon2i', h.replace('$argon2id$', '$argon2i$')], ['argon2d', h.replace('$argon2id$', '$argon2d$')], ['version 16', withPart(h, 1, 'v=16')],
      ['memory below the approved 19456', withPart(h, 2, 'm=19455,t=2,p=1')], ['memory 1024', withPart(h, 2, 'm=1024,t=2,p=1')],
      ['memory above the 64 MiB bound', withPart(h, 2, 'm=65537,t=2,p=1')], ['memory 4 GiB', withPart(h, 2, 'm=4194304,t=2,p=1')],
      ['one pass', withPart(h, 2, 'm=19456,t=1,p=1')], ['eleven passes', withPart(h, 2, 'm=19456,t=11,p=1')],
      ['parallelism 0', withPart(h, 2, 'm=19456,t=2,p=0')], ['parallelism 5', withPart(h, 2, 'm=19456,t=2,p=5')],
      ['parameters reordered', withPart(h, 2, 't=2,m=19456,p=1')], ['short salt', withPart(h, 3, salt.slice(0, 11))],
      ['31-byte hash', withPart(h, 4, hash.slice(0, 42))], ['one hash character changed', withPart(h, 4, flip(hash))],
      ['last salt character changed (non-canonical spelling of the same salt)', withPart(h, 3, flip(salt))],
      ['a middle salt character changed', withPart(h, 3, `${salt.slice(0, 10)}${salt[10] === 'Q' ? 'R' : 'Q'}${salt.slice(11)}`)],
      ['a middle hash character changed', withPart(h, 4, `${hash.slice(0, 20)}${hash[20] === 'Q' ? 'R' : 'Q'}${hash.slice(21)}`)], ['base64url characters', h.replace(/\+/g, '-').replace(/\//g, '_') === h ? `${h.slice(0, -1)}-` : h.replace(/\+/g, '-').replace(/\//g, '_')],
      ['the old scrypt format', `scrypt$65536$8$1$${'A'.repeat(22)}$${'A'.repeat(86)}`],
    ];
    for (const [why, s] of bad) assert.equal(await verifyPassword(PW, s), false, why);
    assert.equal(await verifyPassword(PW, null as unknown as string), false);
    assert.equal(await verifyPassword(undefined as unknown as string, h), false);
    assert.equal(await verifyPassword(42 as unknown as string, h), false);
    assert.equal(isPasswordHash('plain'), false);
    await assert.rejects(hashPassword(''), TypeError);
  });

  test('a stored value with stronger, still bounded parameters verifies (parameters can be raised later)', async () => {
    const h = await hashPassword(PW, { memory: 32768, passes: 3, parallelism: 2 });
    assert.match(h, /^\$argon2id\$v=19\$m=32768,t=3,p=2\$/);
    assert.equal(await verifyPassword(PW, h), true);
    assert.equal(await verifyPassword(`${PW}!`, h), false);
  });

  test('at most 4 hashes run at once; the rest wait and all finish', async () => {
    let peak = 0;
    const watch = setInterval(() => {
      peak = Math.max(peak, hashingLoad().running);
    }, 1);
    try {
      const all = await Promise.all(Array.from({ length: 9 }, (_, i) => hashPassword(`${PW}-${i}`)));
      assert.equal(all.length, 9);
      assert.equal(new Set(all).size, 9);
    } finally {
      clearInterval(watch);
    }
    assert.ok(peak >= 1 && peak <= MAX_CONCURRENT, `peak ${peak}`);
    assert.deepEqual(hashingLoad(), { running: 0, waiting: 0 });
  });

  test('the dummy verification is false and costs about one real verification', async () => {
    const h = await hashPassword(PW);
    const t0 = performance.now();
    await verifyPassword(`${PW}x`, h);
    const real = performance.now() - t0;
    const t1 = performance.now();
    assert.equal(await verifyDummy(PW), false);
    const dummy = performance.now() - t1;
    assert.ok(dummy > real * 0.4 && dummy < real * 2.5 + 50, `real ${real.toFixed(0)} ms, dummy ${dummy.toFixed(0)} ms`);
  });
});
