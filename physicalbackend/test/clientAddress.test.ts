// B3b corrections: the client address for the per-address sign-in limit (src/lib/clientAddress.ts) and the per-address counting
// (src/lib/loginAttempts.ts beginIp / failedIp / refundIp) on the in-memory Redis double. No real Redis is used.
import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { clientAddress, normalizeIp, rateKey } from '../src/lib/clientAddress.ts';
import {
  LOGIN_IP_LOCK_MS, LOGIN_IP_MAX_ATTEMPTS, LOGIN_IP_WINDOW_MS, LoginAttemptsUnavailableError, RedisLoginAttemptLimiter,
} from '../src/lib/loginAttempts.ts';
import { PhysicalRedis } from '../src/lib/redis.ts';
import { FaultyRedis } from './helpers/faultyRedis.ts';
import { MemoryRedis } from './helpers/memoryRedis.ts';

function limiter(start = 1_000_000) {
  const clock = { t: start };
  const mem = new MemoryRedis(() => clock.t);
  return { clock, mem, l: new RedisLoginAttemptLimiter(new PhysicalRedis(mem)) };
}

describe('B3b client address', () => {
  test('normalisation: IPv4 as is, IPv4-mapped IPv6 becomes IPv4, IPv6 in full lower-case form; anything else null', () => {
    assert.equal(normalizeIp('192.168.1.20'), '192.168.1.20');
    assert.equal(normalizeIp(' ::ffff:192.168.1.20 '), '192.168.1.20');
    assert.equal(normalizeIp('::FFFF:10.0.0.1'), '10.0.0.1');
    assert.equal(normalizeIp('::1'), '0000:0000:0000:0000:0000:0000:0000:0001');
    assert.equal(normalizeIp('2001:DB8::1'), '2001:0db8:0000:0000:0000:0000:0000:0001');
    assert.equal(normalizeIp('2001:db8:0:0:0:0:0:1'), normalizeIp('2001:db8::1'), 'one spelling per address');
    assert.equal(normalizeIp('64:ff9b::192.0.2.33'), '0064:ff9b:0000:0000:0000:0000:c000:0221');
    for (const bad of ['', 'localhost', '1.2.3', '256.1.1.1', 'fe80::1%eth0', '[::1]', '1.2.3.4:80', '2001:db8::/64', 'unknown', 42, null, undefined]) {
      assert.equal(normalizeIp(bad), null, String(bad));
    }
  });

  test('rate key: IPv4 alone; IPv6 by its /64, so rotating inside one /64 counts as one address', () => {
    assert.equal(rateKey('10.0.0.7'), '10.0.0.7');
    const a = normalizeIp('2001:db8:1:2:aaaa::1')!;
    const b = normalizeIp('2001:db8:1:2:ffff:1:2:3')!;
    const c = normalizeIp('2001:db8:1:3::1')!;
    assert.equal(rateKey(a), '2001:0db8:0001:0002::/64');
    assert.equal(rateKey(a), rateKey(b));
    assert.notEqual(rateKey(a), rateKey(c));
  });

  test('default: the socket address; X-Forwarded-For is ignored when no proxy is trusted or the caller is not one', () => {
    assert.equal(clientAddress('192.168.1.20', '6.6.6.6', []), '192.168.1.20');
    assert.equal(clientAddress('::ffff:192.168.1.20', null, []), '192.168.1.20');
    assert.equal(clientAddress('127.0.0.1', '6.6.6.6', []), '127.0.0.1', 'loopback is not trusted by default');
    assert.equal(clientAddress('192.168.1.20', '6.6.6.6', ['10.0.0.2']), '192.168.1.20', 'an untrusted caller cannot name another address');
  });

  test('a trusted proxy: the right-most hop that is not itself a trusted proxy; what the client wrote to its left is never read', () => {
    const proxies = ['10.0.0.2', '10.0.0.3'];
    assert.equal(clientAddress('10.0.0.2', '203.0.113.9', proxies), '203.0.113.9');
    assert.equal(clientAddress('10.0.0.2', '1.1.1.1, 2.2.2.2, 203.0.113.9', proxies), '203.0.113.9', 'spoofed hops on the left are ignored');
    assert.equal(clientAddress('10.0.0.2', '203.0.113.9, 10.0.0.3', proxies), '203.0.113.9', 'a chain of trusted proxies');
    assert.equal(clientAddress('::ffff:10.0.0.2', '::ffff:203.0.113.9', proxies), '203.0.113.9');
  });

  test('fail closed: no socket address, a trusted proxy without the header, a malformed right-most hop, only proxies, a huge header', () => {
    const proxies = ['10.0.0.2'];
    assert.equal(clientAddress(null, '203.0.113.9', proxies), null);
    assert.equal(clientAddress(undefined, null, []), null);
    assert.equal(clientAddress('not-an-ip', null, []), null);
    assert.equal(clientAddress('10.0.0.2', null, proxies), null);
    assert.equal(clientAddress('10.0.0.2', '203.0.113.9, garbage', proxies), null);
    assert.equal(clientAddress('10.0.0.2', '10.0.0.2', proxies), null);
    assert.equal(clientAddress('10.0.0.2', `${'1.1.1.1, '.repeat(200)}203.0.113.9`, proxies), null);
  });
});

describe('B3b per-address sign-in limit', () => {
  test('the numbers: 20 failures within 15 minutes lock the address for 15 minutes', () => {
    assert.equal(LOGIN_IP_MAX_ATTEMPTS, 20);
    assert.equal(LOGIN_IP_LOCK_MS, 15 * 60_000);
    assert.equal(LOGIN_IP_WINDOW_MS, 15 * 60_000);
  });

  test('the 20th failure locks the address whatever usernames were tried; the lock lifts after 15 minutes', async () => {
    const { clock, l } = limiter();
    for (let i = 1; i < LOGIN_IP_MAX_ATTEMPTS; i++) {
      assert.ok((await l.beginIp('203.0.113.9')).allowed);
      assert.ok((await l.failedIp('203.0.113.9')).allowed, `failure ${i}`);
    }
    assert.ok((await l.beginIp('203.0.113.9')).allowed);
    const locked = await l.failedIp('203.0.113.9');
    assert.ok(!locked.allowed && locked.retryAfterMs > 0 && locked.retryAfterMs <= LOGIN_IP_LOCK_MS);
    assert.ok(!(await l.beginIp('203.0.113.9')).allowed, 'refused before anything is compared');
    assert.ok((await l.beginIp('203.0.113.10')).allowed, 'another address is counted apart');
    clock.t += LOGIN_IP_LOCK_MS + 1;
    assert.ok((await l.beginIp('203.0.113.9')).allowed);
  });

  test('a refund gives the attempt back: any number of correct sign-ins from one venue address never lock it', async () => {
    const { l, mem } = limiter();
    for (let i = 0; i < LOGIN_IP_MAX_ATTEMPTS * 3; i++) {
      assert.ok((await l.beginIp('192.168.1.20')).allowed, `sign-in ${i}`);
      await l.refundIp('192.168.1.20');
    }
    const k = RedisLoginAttemptLimiter.ipKeyFor('192.168.1.20');
    assert.equal(mem.dump()[k]?.value ?? '0', '0');
  });

  test('a refund never lifts a lock and never goes below zero', async () => {
    const { l } = limiter();
    await l.refundIp('203.0.113.9'); // nothing counted: nothing happens
    for (let i = 0; i < LOGIN_IP_MAX_ATTEMPTS; i++) {
      await l.beginIp('203.0.113.9');
      await l.failedIp('203.0.113.9');
    }
    await l.refundIp('203.0.113.9');
    assert.ok(!(await l.beginIp('203.0.113.9')).allowed);
  });

  test('IPv6 addresses inside one /64 share the count', async () => {
    const { l } = limiter();
    for (let i = 0; i < LOGIN_IP_MAX_ATTEMPTS; i++) {
      const ip = normalizeIp(`2001:db8:1:2::${(i + 1).toString(16)}`)!;
      await l.beginIp(ip);
      await l.failedIp(ip);
    }
    assert.ok(!(await l.beginIp(normalizeIp('2001:db8:1:2:ffff::9')!)).allowed);
    assert.ok((await l.beginIp(normalizeIp('2001:db8:1:3::1')!)).allowed);
  });

  test('the key names no address: physical:loginip: and a hash; apart from the username keys', () => {
    const k = RedisLoginAttemptLimiter.ipKeyFor('203.0.113.9');
    assert.match(k, /^physical:loginip:[0-9a-f]{40}$/);
    assert.ok(!k.includes('203'));
    assert.notEqual(k, RedisLoginAttemptLimiter.keyFor('203.0.113.9'));
  });

  test('Redis failing or hanging: LoginAttemptsUnavailableError (fail closed)', async () => {
    const faulty = new FaultyRedis(new MemoryRedis());
    const l = new RedisLoginAttemptLimiter(new PhysicalRedis(faulty), { timeoutMs: 50 });
    faulty.failAttempt = true;
    await assert.rejects(l.beginIp('203.0.113.9'), LoginAttemptsUnavailableError);
    await assert.rejects(l.failedIp('203.0.113.9'), LoginAttemptsUnavailableError);
    await assert.rejects(l.refundIp('203.0.113.9'), LoginAttemptsUnavailableError);
    faulty.failAttempt = false;
    faulty.hangAttempt = true;
    await assert.rejects(l.beginIp('203.0.113.9'), LoginAttemptsUnavailableError);
  });
});
