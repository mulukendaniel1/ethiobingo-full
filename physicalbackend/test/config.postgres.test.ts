import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { ConfigError, describeConfig, loadConfig, loadTestDatabaseUrl, parsePostgresUrl } from '../src/config.ts';

// Generated at run time, so no credential-shaped literal lives in the repo.
const rand = (bytes: number) => randomBytes(bytes).toString('hex');
const USER = `u${rand(4)}`;
const PASS = rand(10);
const SECRET_A = randomBytes(36).toString('base64url');
const SECRET_B = randomBytes(36).toString('base64url');

function validEnv(extra: Record<string, string | undefined> = {}): Record<string, string | undefined> {
  return {
    NODE_ENV: 'development',
    PHYSICAL_MONGODB_URI: `mongodb://${USER}:${PASS}@localhost:27017`,
    PHYSICAL_DB_NAME: 'physical_bingo',
    PHYSICAL_REDIS_URL: `redis://:${PASS}@localhost:6379`,
    PHYSICAL_ADMIN_API_URL: 'http://localhost:3000/api/admin/',
    PHYSICAL_AUDIT_SECRET: SECRET_A,
    PHYSICAL_DISPLAY_SECRET: SECRET_B,
    PHYSICAL_ALLOWED_ORIGINS: 'http://localhost:5173',
    ...extra,
  };
}

function problemsFor(name: string, url: string, env: 'development' | 'production' | 'test' = 'development'): string[] {
  const p: string[] = [];
  parsePostgresUrl(name, url, p, env);
  return p;
}

function configMessage(env: Record<string, string | undefined>): string {
  try {
    loadConfig(env);
  } catch (e) {
    assert.ok(e instanceof ConfigError);
    return e.message;
  }
  assert.fail('expected ConfigError');
}

const url = (host: string, port: number | string, db: string, query = '') => `postgres://${USER}:${PASS}@${host}:${port}/${db}${query}`;

describe('parsePostgresUrl', () => {
  test('accepts a normal URL and reports host, port and database', () => {
    const p: string[] = [];
    const t = parsePostgresUrl('X', url('localhost', 5432, 'physical_bingo'), p);
    assert.deepEqual(p, []);
    assert.deepEqual(t, { host: 'localhost', port: 5432, database: 'physical_bingo' });
  });
  test('postgresql:// scheme and default port work', () => {
    const p: string[] = [];
    const t = parsePostgresUrl('X', `postgresql://${USER}@db/physical_x`, p);
    assert.deepEqual(t, { host: 'db', port: 5432, database: 'physical_x' });
  });
  test('rejects other schemes, bad names, bad ports and unparsable text', () => {
    for (const bad of [
      `mysql://${USER}@localhost/physical_x`,
      url('localhost', 5432, 'bingo'),
      url('localhost', 5432, 'Physical_X'),
      url('localhost', 5432, 'physical-x'),
      url('localhost', 5432, ''),
      url('localhost', 99999, 'physical_x'),
      'not a url',
      '',
    ]) {
      assert.ok(problemsFor('X', bad).length > 0, bad.replace(PASS, '***'));
    }
  });
  test('rejects URL parameters that could redirect the connection', () => {
    for (const k of ['host', 'hostaddr', 'port', 'dbname', 'user', 'password', 'options', 'service', 'passfile']) {
      assert.ok(problemsFor('X', url('localhost', 5432, 'physical_x', `?${k}=other`)).length > 0, k);
    }
    assert.deepEqual(problemsFor('X', url('localhost', 5432, 'physical_x', '?sslmode=require&application_name=a')), []);
  });
  test('production over a public host needs sslmode', () => {
    assert.ok(problemsFor('X', url('db.example.com', 5432, 'physical_x'), 'production').length > 0);
    assert.deepEqual(problemsFor('X', url('db.example.com', 5432, 'physical_x', '?sslmode=verify-full'), 'production'), []);
    assert.deepEqual(problemsFor('X', url('10.0.0.5', 5432, 'physical_x'), 'production'), []);
    assert.ok(problemsFor('X', url('db.example.com', 5432, 'physical_x', '?sslmode=disable'), 'production').length > 0);
  });
  test('problem text names the variable and never repeats the URL, user or password', () => {
    const text = problemsFor('PHYSICAL_DATABASE_URL', url('localhost', 5432, 'bingo', '?host=evil')).join('\n');
    assert.ok(text.includes('PHYSICAL_DATABASE_URL'));
    assert.ok(!text.includes(PASS) && !text.includes(USER));
  });
});

describe('loadConfig: PHYSICAL_DATABASE_URL', () => {
  test('is optional and defaults to null with a pool of 5', () => {
    const cfg = loadConfig(validEnv());
    assert.equal(cfg.databaseUrl, null);
    assert.equal(cfg.databasePoolMax, 5);
  });
  test('is accepted when valid', () => {
    const cfg = loadConfig(validEnv({ PHYSICAL_DATABASE_URL: url('localhost', 5432, 'physical_bingo'), PHYSICAL_DATABASE_POOL_MAX: '8' }));
    assert.equal(cfg.databaseUrl, url('localhost', 5432, 'physical_bingo'));
    assert.equal(cfg.databasePoolMax, 8);
  });
  test('an invalid URL stops start-up without echoing the value', () => {
    const msg = configMessage(validEnv({ PHYSICAL_DATABASE_URL: url('localhost', 5432, 'bingo_online') }));
    assert.match(msg, /PHYSICAL_DATABASE_URL/);
    assert.ok(!msg.includes(PASS));
  });
  test('pool size must be 1 to 20', () => {
    for (const v of ['0', '21', 'x', '-1', '1.5']) assert.match(configMessage(validEnv({ PHYSICAL_DATABASE_POOL_MAX: v })), /PHYSICAL_DATABASE_POOL_MAX/, v);
  });
  test('describeConfig strips the credentials', () => {
    const cfg = loadConfig(validEnv({ PHYSICAL_DATABASE_URL: url('localhost', 5432, 'physical_bingo') }));
    const text = JSON.stringify(describeConfig(cfg));
    assert.ok(!text.includes(PASS) && !text.includes(USER));
    assert.ok(text.includes('databaseUrl'));
  });
});

describe('loadTestDatabaseUrl: the isolated test database', () => {
  const good = url('127.0.0.1', 5434, 'physical_bingo_test');
  test('returns null when not set', () => {
    assert.equal(loadTestDatabaseUrl({}), null);
    assert.equal(loadTestDatabaseUrl({ PHYSICAL_TEST_DATABASE_URL: '  ' }), null);
  });
  test('accepts port 5434 on a loopback host with a physical*_test name', () => {
    for (const host of ['127.0.0.1', 'localhost', '[::1]']) {
      const t = loadTestDatabaseUrl({ PHYSICAL_TEST_DATABASE_URL: url(host, 5434, 'physical_bingo_test') });
      assert.equal(t?.port, 5434, host);
    }
  });
  test('refuses every other port, including the default 5432', () => {
    for (const port of [5432, 5433, 5435, 6543]) {
      assert.throws(() => loadTestDatabaseUrl({ PHYSICAL_TEST_DATABASE_URL: url('127.0.0.1', port, 'physical_bingo_test') }), ConfigError, String(port));
    }
    assert.throws(() => loadTestDatabaseUrl({ PHYSICAL_TEST_DATABASE_URL: `postgres://${USER}@127.0.0.1/physical_bingo_test` }), ConfigError);
  });
  test('refuses a remote or private-network host', () => {
    for (const host of ['db.example.com', '10.0.0.5', '192.168.1.9', 'postgres']) {
      assert.throws(() => loadTestDatabaseUrl({ PHYSICAL_TEST_DATABASE_URL: url(host, 5434, 'physical_bingo_test') }), ConfigError, host);
    }
  });
  test('refuses a database name that does not end in _test', () => {
    for (const db of ['physical_bingo', 'physical_bingo_testing', 'bingo_test', 'physical_test_x']) {
      assert.throws(() => loadTestDatabaseUrl({ PHYSICAL_TEST_DATABASE_URL: url('127.0.0.1', 5434, db) }), ConfigError, db);
    }
  });
  test('refuses to be the same server and database as PHYSICAL_DATABASE_URL', () => {
    // Port 5434 is forced for the test URL, so a production URL on the same port and name is the only clash.
    assert.throws(
      () => loadTestDatabaseUrl({ PHYSICAL_TEST_DATABASE_URL: good, PHYSICAL_DATABASE_URL: url('localhost', 5434, 'physical_bingo_test') }),
      ConfigError,
    );
    assert.ok(loadTestDatabaseUrl({ PHYSICAL_TEST_DATABASE_URL: good, PHYSICAL_DATABASE_URL: url('localhost', 5432, 'physical_bingo') }));
  });
  test('refuses to run when NODE_ENV is production', () => {
    assert.throws(() => loadTestDatabaseUrl({ PHYSICAL_TEST_DATABASE_URL: good, NODE_ENV: 'production' }), ConfigError);
  });
  test('the service refuses to start in production with a test URL present', () => {
    const env = validEnv({
      NODE_ENV: 'production',
      PHYSICAL_ALLOWED_ORIGINS: 'https://bingo.example.com',
      PHYSICAL_ADMIN_API_URL: 'https://admin.example.com/api',
      PHYSICAL_TEST_DATABASE_URL: good,
    });
    assert.match(configMessage(env), /PHYSICAL_TEST_DATABASE_URL/);
  });
  test('errors never echo the URL, user or password', () => {
    try {
      loadTestDatabaseUrl({ PHYSICAL_TEST_DATABASE_URL: url('db.example.com', 5432, 'prod') });
      assert.fail('expected ConfigError');
    } catch (e) {
      assert.ok(e instanceof ConfigError);
      assert.ok(!e.message.includes(PASS) && !e.message.includes(USER) && !e.message.includes('db.example.com'));
    }
  });
});
