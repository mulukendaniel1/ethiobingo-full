// B3b: the login attempt limit (src/lib/loginAttempts.ts) on the in-memory Redis double only. No real Redis is used: the production
// class runs on MemoryRedis through the same PhysicalRedis wrapper, and FaultyRedis simulates an outage (fail closed).
import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { LOGIN_LOCK_MS, LOGIN_MAX_ATTEMPTS, LOGIN_WINDOW_MS, LoginAttemptsUnavailableError, RedisLoginAttemptLimiter, loginKeyName } from '../src/lib/loginAttempts.ts';
import { PhysicalRedis } from '../src/lib/redis.ts';
import { FaultyRedis } from './helpers/faultyRedis.ts';
import { MemoryRedis } from './helpers/memoryRedis.ts';

function limiter(start = 1_000_000) {
  const clock = { t: start };
  const mem = new MemoryRedis(() => clock.t);
  return { clock, mem, l: new RedisLoginAttemptLimiter(new PhysicalRedis(mem)) };
}

async function fail(l: RedisLoginAttemptLimiter, name: string) {
  assert.ok((await l.begin(name)).allowed);
  return l.failed(name);
}

describe('B3b login attempt limit', () => {
  test('the approved numbers: 5 failures within 15 minutes lock the username for 15 minutes', () => {
    assert.equal(LOGIN_MAX_ATTEMPTS, 5);
    assert.equal(LOGIN_LOCK_MS, 15 * 60_000);
    assert.equal(LOGIN_WINDOW_MS, 15 * 60_000);
  });

  test('the fifth failure locks; the lock refuses before any password is compared, then lifts after 15 minutes', async () => {
    const { clock, l } = limiter();
    for (let i = 1; i < LOGIN_MAX_ATTEMPTS; i++) assert.ok((await fail(l, 'abebe')).allowed, `failure ${i}`);
    const locked = await fail(l, 'abebe');
    assert.ok(!locked.allowed && locked.retryAfterMs > 0 && locked.retryAfterMs <= LOGIN_LOCK_MS);
    const refused = await l.begin('abebe');
    assert.ok(!refused.allowed);
    clock.t += LOGIN_LOCK_MS + 1;
    assert.ok((await l.begin('abebe')).allowed);
  });

  test('a success clears the count; other usernames are counted apart; the typed form is trimmed and lowercased', async () => {
    const { l } = limiter();
    for (let i = 0; i < LOGIN_MAX_ATTEMPTS - 1; i++) await fail(l, 'abebe');
    await l.succeeded('abebe');
    for (let i = 0; i < LOGIN_MAX_ATTEMPTS - 1; i++) assert.ok((await fail(l, '  ABEBE ')).allowed);
    assert.ok((await fail(l, 'kebede')).allowed);
    assert.ok(!(await fail(l, 'Abebe')).allowed, 'the same name however typed');
    assert.equal(loginKeyName(42), '');
    assert.equal(loginKeyName('x'.repeat(1000)).length, 256);
  });

  test('concurrent attempts never get more than 5 passwords compared', async () => {
    const { l } = limiter();
    const begun = await Promise.all(Array.from({ length: 12 }, () => l.begin('abebe')));
    assert.equal(begun.filter((b) => b.allowed).length, LOGIN_MAX_ATTEMPTS);
  });

  test('the key names no username: physical:loginatt: and a hash', async () => {
    const k = RedisLoginAttemptLimiter.keyFor('abebe');
    assert.match(k, /^physical:loginatt:[0-9a-f]{40}$/);
    assert.ok(!k.includes('abebe'));
    assert.equal(RedisLoginAttemptLimiter.keyFor(' ABEBE'), k);
    assert.notEqual(RedisLoginAttemptLimiter.keyFor('kebede'), k);
  });

  test('Redis failing or hanging: LoginAttemptsUnavailableError, with no detail (fail closed)', async () => {
    const faulty = new FaultyRedis(new MemoryRedis());
    const l = new RedisLoginAttemptLimiter(new PhysicalRedis(faulty), { timeoutMs: 50 });
    faulty.failAttempt = true;
    await assert.rejects(l.begin('abebe'), (e: unknown) => e instanceof LoginAttemptsUnavailableError && !/ECONN|6379/.test((e as Error).message));
    await assert.rejects(l.failed('abebe'), LoginAttemptsUnavailableError);
    faulty.failAttempt = false;
    faulty.hangAttempt = true;
    await assert.rejects(l.begin('abebe'), LoginAttemptsUnavailableError);
    faulty.hangAttempt = false;
    faulty.failDel = true;
    await assert.rejects(l.succeeded('abebe'), LoginAttemptsUnavailableError);
  });
});
