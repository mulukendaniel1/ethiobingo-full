import { test, describe } from 'node:test';
import { randomBytes } from 'node:crypto';
import assert from 'node:assert/strict';
import { formatLogLine } from '../src/lib/log.ts';
import { isSensitiveKey, scrubString } from '../src/lib/redact.ts';

const MARK = `M${randomBytes(6).toString('hex')}`;

describe('logging never carries secrets', () => {
  test('sensitive keys are masked at any depth and Error messages are scrubbed', () => {
    const line = formatLogLine('error', `failed with Bearer ${MARK}-b`, {
      adminToken: `${MARK}-t`,
      cfg: { redisUrl: `redis://:${MARK}-r@host:6379`, password: `${MARK}-p` },
      error: new Error(`connect mongodb://u:${MARK}-m@h/db failed`),
      list: [{ secret: `${MARK}-s` }],
    }, new Date('2026-10-21T00:00:00Z'));
    assert.ok(!line.includes(MARK), 'a secret marker reached the log line');
    const parsed = JSON.parse(line);
    assert.equal(parsed.level, 'error');
    assert.equal(parsed.at, '2026-10-21T00:00:00.000Z');
  });
  test('caller fields cannot overwrite level, msg or at', () => {
    const parsed = JSON.parse(formatLogLine('info', 'real', { level: 'fake', msg: 'fake', at: 'fake' }));
    assert.equal(parsed.level, 'info');
    assert.equal(parsed.msg, 'real');
    assert.notEqual(parsed.at, 'fake');
  });
  test('key classification', () => {
    for (const k of ['token', 'accessToken', 'access_token', 'PASSWORD', 'serverSeed', 'operatorPin', 'apiKey', 'drawSequence', 'authorization']) assert.equal(isSensitiveKey(k), true, k);
    for (const k of ['seedHash', 'tokenHash', 'keyed', 'cartelaNumber', 'priceSantim', 'spinning', 'pinned']) assert.equal(isSensitiveKey(k), false, k);
  });
  test('password and PIN hashes are secrets: their keys are masked, other hashes are kept', () => {
    for (const k of ['passwordHash', 'password_hash', 'PASSWORD_HASH', 'newPasswordHash', 'pinHash', 'pin_hash', 'secretDigest', 'credentialsHash']) assert.equal(isSensitiveKey(k), true, k);
    for (const k of ['seedHash', 'tokenHash', 'deckHash', 'prevHash', 'orderDigest', 'hash']) assert.equal(isSensitiveKey(k), false, k);
  });
  test('encoded Argon2 and scrypt hashes are scrubbed from any string', async () => {
    const { hashPassword } = await import('../src/lib/passwordHash.ts');
    const argon = await hashPassword(`Mk7!${MARK}`);
    const scrypt = `scrypt$16384$8$1$${randomBytes(16).toString('base64url')}$${randomBytes(32).toString('base64url')}`;
    const argonI = `$argon2i$v=19$m=4096,t=3,p=1$${randomBytes(16).toString('base64').replace(/=+$/, '')}$${randomBytes(32).toString('base64').replace(/=+$/, '')}`;
    for (const h of [argon, scrypt, argonI, argon.replace('$argon2id$', '$argon2d$')]) {
      const out = scrubString(`stored "${h}" for the user`);
      assert.ok(!out.includes(h.split('$').at(-1)!) && !out.includes(h.split('$').at(-2)!), out);
      assert.match(out, /\[redacted\]/);
    }
    const line = formatLogLine('warn', `verify failed for ${argon}`, {
      account: { userId: 'pa_x', passwordHash: argon, password_hash: argon },
      pin_hash: scrypt,
      note: `old value ${scrypt}`,
      seedHash: 'a'.repeat(64),
    }, new Date('2026-12-06T00:00:00Z'));
    assert.ok(!line.includes(argon.split('$').at(-1)!) && !line.includes(argon.split('$').at(-2)!), 'an Argon2 hash or salt reached the log line');
    assert.ok(!line.includes(scrypt.split('$').at(-1)!), 'a scrypt hash reached the log line');
    assert.ok(!line.includes('$argon2') && !line.includes('scrypt$'), line);
    const parsed = JSON.parse(line);
    assert.equal(parsed.account.passwordHash, '[redacted]');
    assert.equal(parsed.account.password_hash, '[redacted]');
    assert.equal(parsed.pin_hash, '[redacted]');
    assert.equal(parsed.seedHash, 'a'.repeat(64), 'commitments are kept');
  });
  test('scrubString handles repeated and mixed credentials', () => {
    const out = scrubString('a Bearer x.y.z b Bearer q c redis://u:p@h d mongodb+srv://u2:p2@h2/db');
    assert.ok(!/x\.y\.z|Bearer q|u:p@|u2:p2@/.test(out), out);
  });
});
