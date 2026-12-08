import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { ConfigError, describeConfig, loadConfig } from '../src/config.ts';

const secret = () => randomBytes(36).toString('base64url');
const A = secret();
const B = secret();

function env(extra: Record<string, string | undefined> = {}): Record<string, string | undefined> {
  return {
    NODE_ENV: 'development',
    PHYSICAL_MONGODB_URI: 'mongodb://localhost:27017',
    PHYSICAL_DB_NAME: 'physical_bingo',
    PHYSICAL_REDIS_URL: 'redis://localhost:6379',
    PHYSICAL_ADMIN_API_URL: 'http://localhost:3000/api/admin',
    PHYSICAL_AUDIT_SECRET: A,
    PHYSICAL_DISPLAY_SECRET: B,
    PHYSICAL_ALLOWED_ORIGINS: 'http://localhost:5173',
    ...extra,
  };
}

function problems(e: Record<string, string | undefined>): string {
  try {
    loadConfig(e);
  } catch (err) {
    assert.ok(err instanceof ConfigError);
    return err.message;
  }
  assert.fail('expected ConfigError');
}

describe('config: authentication settings', () => {
  test('defaults: 3000 ms timeout, 30000 ms cache', () => {
    const c = loadConfig(env());
    assert.equal(c.authTimeoutMs, 3000);
    assert.equal(c.authCacheTtlMs, 30_000);
  });
  test('valid overrides, including 0 to disable the cache', () => {
    const c = loadConfig(env({ PHYSICAL_AUTH_TIMEOUT_MS: '500', PHYSICAL_AUTH_CACHE_TTL_MS: '0' }));
    assert.equal(c.authTimeoutMs, 500);
    assert.equal(c.authCacheTtlMs, 0);
    assert.equal(loadConfig(env({ PHYSICAL_AUTH_TIMEOUT_MS: '10000', PHYSICAL_AUTH_CACHE_TTL_MS: '30000' })).authCacheTtlMs, 30_000);
  });
  test('the cache can never be configured above 30 seconds', () => {
    for (const v of ['30001', '60000', '99999']) assert.match(problems(env({ PHYSICAL_AUTH_CACHE_TTL_MS: v })), /PHYSICAL_AUTH_CACHE_TTL_MS/, v);
  });
  test('timeout and cache values must be bounded integers', () => {
    for (const v of ['abc', '1.5', '-1', '', '100000']) {
      if (v !== '') assert.match(problems(env({ PHYSICAL_AUTH_CACHE_TTL_MS: v })), /PHYSICAL_AUTH_CACHE_TTL_MS/, `ttl ${v}`);
    }
    for (const v of ['abc', '1.5', '-1', '0', '499', '10001']) assert.match(problems(env({ PHYSICAL_AUTH_TIMEOUT_MS: v })), /PHYSICAL_AUTH_TIMEOUT_MS/, `timeout ${v}`);
  });
  test('describeConfig shows the new values and still hides secrets', () => {
    const text = JSON.stringify(describeConfig(loadConfig(env())));
    assert.match(text, /"authTimeoutMs":3000/);
    assert.match(text, /"authCacheTtlMs":30000/);
    assert.ok(!text.includes(A) && !text.includes(B));
  });
  test('new settings: negative cache 5000 ms and Redis timeout 250 ms by default', () => {
    const c = loadConfig(env());
    assert.equal(c.authNegativeCacheTtlMs, 5000);
    assert.equal(c.authRedisTimeoutMs, 250);
  });
  test('negative cache: 0 to 10000 only', () => {
    assert.equal(loadConfig(env({ PHYSICAL_AUTH_NEGATIVE_CACHE_TTL_MS: '0' })).authNegativeCacheTtlMs, 0);
    assert.equal(loadConfig(env({ PHYSICAL_AUTH_NEGATIVE_CACHE_TTL_MS: '10000' })).authNegativeCacheTtlMs, 10_000);
    for (const v of ['10001', '30000', 'abc', '-1', '1.5']) assert.match(problems(env({ PHYSICAL_AUTH_NEGATIVE_CACHE_TTL_MS: v })), /PHYSICAL_AUTH_NEGATIVE_CACHE_TTL_MS/, v);
  });
  test('Redis timeout: 50 to 2000 only', () => {
    assert.equal(loadConfig(env({ PHYSICAL_AUTH_REDIS_TIMEOUT_MS: '50' })).authRedisTimeoutMs, 50);
    assert.equal(loadConfig(env({ PHYSICAL_AUTH_REDIS_TIMEOUT_MS: '2000' })).authRedisTimeoutMs, 2000);
    for (const v of ['0', '49', '2001', '60000', 'abc', '-1', '1.5']) assert.match(problems(env({ PHYSICAL_AUTH_REDIS_TIMEOUT_MS: v })), /PHYSICAL_AUTH_REDIS_TIMEOUT_MS/, v);
  });
  test('describeConfig shows both new values', () => {
    const text = JSON.stringify(describeConfig(loadConfig(env())));
    assert.match(text, /"authNegativeCacheTtlMs":5000/);
    assert.match(text, /"authRedisTimeoutMs":250/);
  });
});

