import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { ConfigError, FORBIDDEN_ONLINE_ENV, describeConfig, loadConfig } from '../src/config.ts';

// All secret-like values are generated at run time, so no secret-shaped literal lives in the repo.
const rand = (bytes: number) => randomBytes(bytes).toString('hex');
const SECRET_A = randomBytes(36).toString('base64url');
const SECRET_B = randomBytes(36).toString('base64url');
const DB_USER = `u${rand(4)}`;
const DB_PASS = rand(10);
const REDIS_PASS = rand(10);

function validEnv(extra: Record<string, string | undefined> = {}): Record<string, string | undefined> {
  return {
    NODE_ENV: 'development',
    PHYSICAL_MONGODB_URI: `mongodb://${DB_USER}:${DB_PASS}@localhost:27017`,
    PHYSICAL_DB_NAME: 'physical_bingo',
    PHYSICAL_REDIS_URL: `redis://:${REDIS_PASS}@localhost:6379`,
    PHYSICAL_ADMIN_API_URL: 'http://localhost:3000/api/admin/',
    PHYSICAL_AUDIT_SECRET: SECRET_A,
    PHYSICAL_DISPLAY_SECRET: SECRET_B,
    PHYSICAL_ALLOWED_ORIGINS: 'http://localhost:5173',
    ...extra,
  };
}

function problemsOf(env: Record<string, string | undefined>): string {
  try {
    loadConfig(env);
  } catch (e) {
    assert.ok(e instanceof ConfigError);
    return e.message;
  }
  assert.fail('expected ConfigError');
}

describe('config: valid input', () => {
  test('parses, applies defaults and normalises the admin URL', () => {
    const cfg = loadConfig(validEnv());
    assert.equal(cfg.port, 4100);
    assert.equal(cfg.dbName, 'physical_bingo');
    assert.equal(cfg.adminApiUrl, 'http://localhost:3000/api/admin');
    assert.deepEqual([...cfg.allowedOrigins], ['http://localhost:5173']);
    assert.equal(cfg.backupDir, null);
    assert.ok(Object.isFrozen(cfg));
  });
});

describe('config: database isolation', () => {
  test('db name must start with "physical"', () => {
    for (const bad of ['bingo', 'ethio_bingo', 'admin', 'test', 'Physical_x', 'physical-x', 'my_physical']) {
      assert.match(problemsOf(validEnv({ PHYSICAL_DB_NAME: bad })), /PHYSICAL_DB_NAME/, bad);
    }
  });
  test('a database name in the URI path must also start with "physical"', () => {
    assert.match(problemsOf(validEnv({ PHYSICAL_MONGODB_URI: 'mongodb://u:p@h:27017/ethio_bingo?x=1' })), /PHYSICAL_MONGODB_URI/);
    assert.doesNotThrow(() => loadConfig(validEnv({ PHYSICAL_MONGODB_URI: 'mongodb://u:p@h:27017/physical_bingo?x=1' })));
    assert.doesNotThrow(() => loadConfig(validEnv({ PHYSICAL_MONGODB_URI: 'mongodb+srv://u:p@cluster.example.net/?retryWrites=true' })));
  });
  test('refuses to start when ANY online-game variable is set (even empty)', () => {
    for (const name of FORBIDDEN_ONLINE_ENV) {
      assert.match(problemsOf(validEnv({ [name]: 'x' })), new RegExp(`${name}: belongs to the online game`), name);
      assert.match(problemsOf(validEnv({ [name]: '' })), new RegExp(name), `${name} (empty)`);
    }
  });
  test('refuses ports used by the online stack', () => {
    for (const p of ['3000', '4000', '5173', '6379', '9090', '27017']) {
      assert.match(problemsOf(validEnv({ PHYSICAL_PORT: p })), /PHYSICAL_PORT/, p);
    }
    assert.match(problemsOf(validEnv({ PHYSICAL_PORT: '80' })), /PHYSICAL_PORT/);
    assert.match(problemsOf(validEnv({ PHYSICAL_PORT: 'abc' })), /PHYSICAL_PORT/);
    assert.equal(loadConfig(validEnv({ PHYSICAL_PORT: '4200' })).port, 4200);
  });
});

describe('config: secrets and URLs', () => {
  test('secret rules', () => {
    assert.match(problemsOf(validEnv({ PHYSICAL_AUDIT_SECRET: 'short' })), /PHYSICAL_AUDIT_SECRET: must be at least 32/);
    assert.match(problemsOf(validEnv({ PHYSICAL_AUDIT_SECRET: undefined })), /PHYSICAL_AUDIT_SECRET: required/);
    assert.match(problemsOf(validEnv({ PHYSICAL_AUDIT_SECRET: 'a'.repeat(40) })), /too little variety/);
    assert.match(problemsOf(validEnv({ PHYSICAL_AUDIT_SECRET: 'changeme-' + rand(16) })), /placeholder/);
    assert.match(problemsOf(validEnv({ PHYSICAL_DISPLAY_SECRET: SECRET_A })), /must differ/);
  });
  test('error messages never repeat a secret or credential value', () => {
    const leak = { secret: `L${rand(8)}`, pass: `L${rand(8)}`, user: `L${rand(6)}`, db: `L${rand(6)}`, online: `L${rand(8)}` };
    const bad = validEnv({
      PHYSICAL_AUDIT_SECRET: leak.secret,
      PHYSICAL_MONGODB_URI: `mongodb://${leak.user}:${leak.pass}@h:27017/not_physical`,
      PHYSICAL_DB_NAME: leak.db,
      JWT_SECRET: leak.online,
    });
    const msg = problemsOf(bad);
    for (const [name, needle] of Object.entries(leak)) assert.ok(!msg.includes(needle), `message leaked the ${name} value`);
  });
  test('describeConfig masks secrets and URI credentials', () => {
    const text = JSON.stringify(describeConfig(loadConfig(validEnv())));
    for (const needle of [SECRET_A, SECRET_B, DB_PASS, REDIS_PASS, DB_USER]) {
      assert.ok(!text.includes(needle), `describeConfig leaked ${needle}`);
    }
    assert.match(text, /\[redacted\]/);
  });
  test('admin API URL rules', () => {
    assert.match(problemsOf(validEnv({ PHYSICAL_ADMIN_API_URL: 'ftp://x' })), /PHYSICAL_ADMIN_API_URL/);
    assert.match(problemsOf(validEnv({ PHYSICAL_ADMIN_API_URL: 'http://u:p@host/api/admin' })), /credentials/);
    assert.match(problemsOf(validEnv({ NODE_ENV: 'production', PHYSICAL_ADMIN_API_URL: 'http://api.example.com/api/admin', PHYSICAL_ALLOWED_ORIGINS: 'https://admin.example.com' })), /https/);
    assert.doesNotThrow(() => loadConfig(validEnv({ NODE_ENV: 'production', PHYSICAL_ADMIN_API_URL: 'http://botbackend:3000/api/admin', PHYSICAL_ALLOWED_ORIGINS: 'https://admin.example.com' })));
  });
  test('CORS origin rules', () => {
    for (const bad of ['*', 'https://*.example.com', 'https://a.example.com/', 'https://a.example.com/path', 'not a url']) {
      assert.match(problemsOf(validEnv({ PHYSICAL_ALLOWED_ORIGINS: bad })), /PHYSICAL_ALLOWED_ORIGINS/, bad);
    }
    assert.match(problemsOf(validEnv({ NODE_ENV: 'production', PHYSICAL_ALLOWED_ORIGINS: 'http://localhost:5173' })), /https/);
    const cfg = loadConfig(validEnv({ PHYSICAL_ALLOWED_ORIGINS: 'https://a.example.com, https://a.example.com ,http://localhost:5173' }));
    assert.deepEqual([...cfg.allowedOrigins], ['https://a.example.com', 'http://localhost:5173']);
  });
});

describe('config: backups stay separate from the online backup system', () => {
  test('backup dir must be physical-named and not an online default', () => {
    for (const bad of ['./backups', 'backups', '/app/backups', '/var/backups', 'C:\\backups']) {
      assert.match(problemsOf(validEnv({ PHYSICAL_BACKUP_DIR: bad })), /PHYSICAL_BACKUP_DIR/, bad);
    }
    assert.equal(loadConfig(validEnv({ PHYSICAL_BACKUP_DIR: '/var/backups/physical/' })).backupDir, '/var/backups/physical');
  });
});
