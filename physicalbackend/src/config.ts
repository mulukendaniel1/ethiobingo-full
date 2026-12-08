// The ONLY file allowed to read process.env. Validation is hand-written (no
// dependencies) so it can be tested anywhere. Error messages name variables
// and rules. They never repeat a value.
import { REDACTED, scrubString } from './lib/redact.ts';
import { normalizeIp } from './lib/clientAddress.ts';

export class ConfigError extends Error {
  constructor(problems: string[]) {
    super(`Invalid physical configuration:\n${problems.map((p) => ` - ${p}`).join('\n')}`);
    this.name = 'ConfigError';
  }
}

// Variables owned by the online game. If any is present the service refuses to
// start, so an online .env file cannot be reused by mistake.
export const FORBIDDEN_ONLINE_ENV = [
  'MONGODB_URI',
  'REDIS_URL',
  'REDIS_PASSWORD',
  'JWT_SECRET',
  'BROKER_INTERNAL_SECRET',
  'BROKER_BOT_INTERNAL_URL',
  'INTERNAL_API_SECRET',
  'BOT_TOKEN',
  'ENCRYPTION_KEY',
  'WEBHOOK_SECRET',
  'MONITORING_TOKEN',
  'OPERATOR_ID',
  'ENGINE_PORT',
  'HOUSE_EDGE_PERCENT',
] as const;

export interface PhysicalConfig {
  readonly nodeEnv: 'development' | 'production' | 'test';
  readonly port: number;
  readonly mongodbUri: string; // may contain credentials: never log
  readonly dbName: string;
  readonly redisUrl: string; // may contain credentials: never log
  readonly databaseUrl: string | null; // PostgreSQL. Optional until MongoDB is retired. May contain credentials: never log
  readonly databasePoolMax: number;
  readonly adminApiUrl: string;
  readonly authTimeoutMs: number; // timeout for one call to the admin API
  readonly authCacheTtlMs: number; // 0 disables the auth cache, 30000 is the hard maximum
  readonly authNegativeCacheTtlMs: number; // confirmed rejections only. 0 disables, 10000 is the maximum
  readonly authRedisTimeoutMs: number; // per Redis command made by the auth code
  readonly auditSecret: string; // never log
  readonly displaySecret: string; // never log
  readonly allowedOrigins: readonly string[];
  // B3b: PHYSICAL_TRUSTED_PROXIES, optional: the exact addresses of the reverse proxies whose X-Forwarded-For is believed for the
  // login rate limit (src/lib/loginAttempts.ts clientAddress). Absent (the default): only the socket address is used.
  readonly trustedProxies?: readonly string[];
  readonly backupDir: string | null;
}

const RESERVED_PORTS = new Set([3000, 4000, 5173, 6379, 9090, 27017]);
const DB_NAME_RE = /^physical[a-z0-9_]{0,56}$/;
const ONLINE_BACKUP_DIRS = new Set(['./backups', 'backups', '/app/backups']);

function isPrivateHost(hostname: string): boolean {
  const h = hostname.toLowerCase().replace(/^\[|\]$/g, '');
  if (h === 'localhost' || h === '::1') return true;
  const m = h.match(/^(\d+)\.(\d+)\.(\d+)\.(\d+)$/);
  if (m) {
    const a = Number(m[1]);
    const b = Number(m[2]);
    return a === 10 || a === 127 || (a === 192 && b === 168) || (a === 172 && b >= 16 && b <= 31);
  }
  return !h.includes('.') && !h.includes(':'); // single-label name such as a container name
}

// ---- PostgreSQL ------------------------------------------------------------
export const PG_TEST_PORT = 5434;
const PG_DB_NAME_RE = /^physical[a-z0-9_]{0,56}$/;
const PG_TEST_DB_NAME_RE = /^physical[a-z0-9_]{0,50}_test$/;
// URL parameters that could silently point the driver somewhere other than the host, port and database we validated.
const PG_FORBIDDEN_PARAMS = ['host', 'hostaddr', 'port', 'dbname', 'database', 'user', 'password', 'options', 'service', 'passfile'];
const LOOPBACK_HOSTS = new Set(['localhost', '127.0.0.1', '::1']);

export interface PostgresTarget {
  readonly host: string;
  readonly port: number;
  readonly database: string;
}

// Validates one PostgreSQL URL. Pushes problems that name the variable and the rule, never the value.
export function parsePostgresUrl(
  name: string,
  raw: string,
  problems: string[],
  nodeEnv: 'development' | 'production' | 'test' = 'development',
): PostgresTarget | null {
  const before = problems.length;
  let u: URL;
  try {
    u = new URL(raw);
  } catch {
    problems.push(`${name}: not a valid URL`);
    return null;
  }
  if (u.protocol !== 'postgres:' && u.protocol !== 'postgresql:') problems.push(`${name}: must start with postgres:// or postgresql://`);
  const host = u.hostname.toLowerCase().replace(/^\[|\]$/g, '');
  if (!host) problems.push(`${name}: host is required`);
  let port = 5432;
  if (u.port) {
    port = Number(u.port);
    if (!Number.isInteger(port) || port < 1 || port > 65535) problems.push(`${name}: invalid port`);
  }
  let database = '';
  try {
    database = decodeURIComponent(u.pathname.replace(/^\//, ''));
  } catch {
    problems.push(`${name}: invalid database name encoding`);
  }
  if (!PG_DB_NAME_RE.test(database)) {
    problems.push(`${name}: the database name must start with "physical" and use only a-z, 0-9 and underscore`);
  }
  for (const key of u.searchParams.keys()) {
    if (PG_FORBIDDEN_PARAMS.includes(key.toLowerCase())) problems.push(`${name}: URL parameter "${key}" is not allowed`);
  }
  if (nodeEnv === 'production' && host && !isPrivateHost(host)) {
    const ssl = (u.searchParams.get('sslmode') ?? '').toLowerCase();
    if (ssl !== 'require' && ssl !== 'verify-ca' && ssl !== 'verify-full') {
      problems.push(`${name}: production requires sslmode=require, verify-ca or verify-full unless the host is private`);
    }
  }
  return problems.length === before ? { host, port, database } : null;
}

function sameTarget(a: PostgresTarget, b: PostgresTarget): boolean {
  const norm = (h: string) => (h === 'localhost' || h === '::1' ? '127.0.0.1' : h);
  return norm(a.host) === norm(b.host) && a.port === b.port && a.database === b.database;
}

// The isolated test database. Returns null when the variable is not set.
// Throws ConfigError when it is set but unsafe: only a loopback host, only port 5434, only a name ending in _test.
export function loadTestDatabaseUrl(
  env: Readonly<Record<string, string | undefined>> = process.env,
): (PostgresTarget & { readonly url: string }) | null {
  const raw = env['PHYSICAL_TEST_DATABASE_URL']?.trim();
  if (!raw) return null;
  const problems: string[] = [];
  const target = parsePostgresUrl('PHYSICAL_TEST_DATABASE_URL', raw, problems);
  if (target) {
    if (!LOOPBACK_HOSTS.has(target.host)) problems.push('PHYSICAL_TEST_DATABASE_URL: the host must be localhost, 127.0.0.1 or ::1');
    if (target.port !== PG_TEST_PORT) problems.push(`PHYSICAL_TEST_DATABASE_URL: the port must be ${PG_TEST_PORT}`);
    if (!PG_TEST_DB_NAME_RE.test(target.database)) {
      problems.push('PHYSICAL_TEST_DATABASE_URL: the database name must start with "physical" and end with "_test"');
    }
    const prod = env['PHYSICAL_DATABASE_URL']?.trim();
    if (prod) {
      const scratch: string[] = [];
      const prodTarget = parsePostgresUrl('PHYSICAL_DATABASE_URL', prod, scratch);
      if (prodTarget && sameTarget(target, prodTarget)) {
        problems.push('PHYSICAL_TEST_DATABASE_URL: must not point at the same server and database as PHYSICAL_DATABASE_URL');
      }
    }
  }
  const nodeEnv = env['NODE_ENV']?.trim();
  if (nodeEnv === 'production') problems.push('PHYSICAL_TEST_DATABASE_URL: must not be set when NODE_ENV is production');
  if (problems.length > 0 || !target) throw new ConfigError(problems);
  return Object.freeze({ ...target, url: raw });
}

function checkSecret(name: string, value: string | undefined, problems: string[]): void {
  if (!value) {
    problems.push(`${name}: required`);
    return;
  }
  if (value.length < 32) problems.push(`${name}: must be at least 32 characters`);
  if (/\s/.test(value)) problems.push(`${name}: must not contain whitespace`);
  if (new Set(value).size < 10) problems.push(`${name}: too little variety`);
  if (/^(change[-_ ]?me|replace|your[-_ ]|example|placeholder|secret|password|x{4,})/i.test(value)) {
    problems.push(`${name}: looks like a placeholder`);
  }
}

export function loadConfig(env: Readonly<Record<string, string | undefined>> = process.env): PhysicalConfig {
  const problems: string[] = [];
  const get = (name: string): string | undefined => {
    const v = env[name]?.trim();
    return v ? v : undefined;
  };

  for (const name of FORBIDDEN_ONLINE_ENV) {
    if (env[name] !== undefined) {
      problems.push(`${name}: belongs to the online game and must not be set for physicalbackend`);
    }
  }

  const rawEnv = get('NODE_ENV') ?? 'development';
  let nodeEnv: PhysicalConfig['nodeEnv'] = 'development';
  if (rawEnv === 'development' || rawEnv === 'production' || rawEnv === 'test') nodeEnv = rawEnv;
  else problems.push('NODE_ENV: must be development, production or test');

  let port = 4100;
  const rawPort = get('PHYSICAL_PORT');
  if (rawPort !== undefined) {
    if (!/^\d{1,5}$/.test(rawPort)) problems.push('PHYSICAL_PORT: must be an integer');
    else {
      port = Number(rawPort);
      if (port < 1024 || port > 65535) problems.push('PHYSICAL_PORT: must be between 1024 and 65535');
      else if (RESERVED_PORTS.has(port)) problems.push('PHYSICAL_PORT: collides with an online or infrastructure port');
    }
  }

  const mongodbUri = get('PHYSICAL_MONGODB_URI') ?? '';
  if (!mongodbUri) problems.push('PHYSICAL_MONGODB_URI: required');
  else if (!/^mongodb(\+srv)?:\/\/\S+$/.test(mongodbUri)) {
    problems.push('PHYSICAL_MONGODB_URI: must start with mongodb:// or mongodb+srv://');
  } else {
    const m = mongodbUri.match(/^mongodb(?:\+srv)?:\/\/[^/?]+\/([^?]*)/);
    const pathDb = m?.[1];
    if (pathDb && !pathDb.toLowerCase().startsWith('physical')) {
      problems.push('PHYSICAL_MONGODB_URI: a database name in the URI path must start with "physical"');
    }
  }

  const dbName = get('PHYSICAL_DB_NAME') ?? '';
  if (!dbName) problems.push('PHYSICAL_DB_NAME: required');
  else if (!DB_NAME_RE.test(dbName)) {
    problems.push('PHYSICAL_DB_NAME: must start with "physical" and use only a-z, 0-9 and underscore');
  }

  const redisUrl = get('PHYSICAL_REDIS_URL') ?? '';
  if (!redisUrl) problems.push('PHYSICAL_REDIS_URL: required');
  else if (!/^rediss?:\/\/\S+$/.test(redisUrl)) problems.push('PHYSICAL_REDIS_URL: must start with redis:// or rediss://');

  let databaseUrl: string | null = null;
  const rawDatabaseUrl = get('PHYSICAL_DATABASE_URL');
  if (rawDatabaseUrl) {
    if (parsePostgresUrl('PHYSICAL_DATABASE_URL', rawDatabaseUrl, problems, nodeEnv)) databaseUrl = rawDatabaseUrl;
  }
  if (get('PHYSICAL_TEST_DATABASE_URL')) {
    try {
      loadTestDatabaseUrl(env);
    } catch (e) {
      if (e instanceof ConfigError) {
        for (const line of e.message.split('\n').slice(1)) problems.push(line.replace(/^ - /, ''));
      } else throw e;
    }
  }

  let databasePoolMax = 5;
  const rawPoolMax = get('PHYSICAL_DATABASE_POOL_MAX');
  if (rawPoolMax !== undefined) {
    if (!/^\d{1,2}$/.test(rawPoolMax)) problems.push('PHYSICAL_DATABASE_POOL_MAX: must be an integer');
    else {
      databasePoolMax = Number(rawPoolMax);
      if (databasePoolMax < 1 || databasePoolMax > 20) problems.push('PHYSICAL_DATABASE_POOL_MAX: must be between 1 and 20');
    }
  }

  let adminApiUrl = '';
  const rawAdmin = get('PHYSICAL_ADMIN_API_URL');
  if (!rawAdmin) problems.push('PHYSICAL_ADMIN_API_URL: required');
  else {
    try {
      const u = new URL(rawAdmin);
      if (u.protocol !== 'http:' && u.protocol !== 'https:') problems.push('PHYSICAL_ADMIN_API_URL: must be http or https');
      else if (u.username || u.password || u.search || u.hash) {
        problems.push('PHYSICAL_ADMIN_API_URL: must not contain credentials, query or fragment');
      } else if (nodeEnv === 'production' && u.protocol === 'http:' && !isPrivateHost(u.hostname)) {
        problems.push('PHYSICAL_ADMIN_API_URL: production requires https unless the host is private');
      } else adminApiUrl = (u.origin + u.pathname).replace(/\/+$/, '');
    } catch {
      problems.push('PHYSICAL_ADMIN_API_URL: not a valid URL');
    }
  }

  let authTimeoutMs = 3000;
  const rawTimeout = get('PHYSICAL_AUTH_TIMEOUT_MS');
  if (rawTimeout !== undefined) {
    if (!/^\d{1,5}$/.test(rawTimeout)) problems.push('PHYSICAL_AUTH_TIMEOUT_MS: must be an integer');
    else {
      authTimeoutMs = Number(rawTimeout);
      if (authTimeoutMs < 500 || authTimeoutMs > 10_000) problems.push('PHYSICAL_AUTH_TIMEOUT_MS: must be between 500 and 10000');
    }
  }

  let authCacheTtlMs = 30_000;
  const rawTtl = get('PHYSICAL_AUTH_CACHE_TTL_MS');
  if (rawTtl !== undefined) {
    if (!/^\d{1,5}$/.test(rawTtl)) problems.push('PHYSICAL_AUTH_CACHE_TTL_MS: must be an integer');
    else {
      authCacheTtlMs = Number(rawTtl);
      if (authCacheTtlMs > 30_000) problems.push('PHYSICAL_AUTH_CACHE_TTL_MS: must be between 0 and 30000 (0 disables the cache)');
    }
  }

  let authNegativeCacheTtlMs = 5000;
  const rawNeg = get('PHYSICAL_AUTH_NEGATIVE_CACHE_TTL_MS');
  if (rawNeg !== undefined) {
    if (!/^\d{1,5}$/.test(rawNeg)) problems.push('PHYSICAL_AUTH_NEGATIVE_CACHE_TTL_MS: must be an integer');
    else {
      authNegativeCacheTtlMs = Number(rawNeg);
      if (authNegativeCacheTtlMs > 10_000) problems.push('PHYSICAL_AUTH_NEGATIVE_CACHE_TTL_MS: must be between 0 and 10000 (0 disables the negative cache)');
    }
  }

  let authRedisTimeoutMs = 250;
  const rawRedisTimeout = get('PHYSICAL_AUTH_REDIS_TIMEOUT_MS');
  if (rawRedisTimeout !== undefined) {
    if (!/^\d{1,5}$/.test(rawRedisTimeout)) problems.push('PHYSICAL_AUTH_REDIS_TIMEOUT_MS: must be an integer');
    else {
      authRedisTimeoutMs = Number(rawRedisTimeout);
      if (authRedisTimeoutMs < 50 || authRedisTimeoutMs > 2000) problems.push('PHYSICAL_AUTH_REDIS_TIMEOUT_MS: must be between 50 and 2000');
    }
  }

  const auditSecret = get('PHYSICAL_AUDIT_SECRET');
  const displaySecret = get('PHYSICAL_DISPLAY_SECRET');
  checkSecret('PHYSICAL_AUDIT_SECRET', auditSecret, problems);
  checkSecret('PHYSICAL_DISPLAY_SECRET', displaySecret, problems);
  if (auditSecret && displaySecret && auditSecret === displaySecret) {
    problems.push('PHYSICAL_DISPLAY_SECRET: must differ from PHYSICAL_AUDIT_SECRET');
  }

  const allowedOrigins: string[] = [];
  const rawOrigins = get('PHYSICAL_ALLOWED_ORIGINS');
  if (!rawOrigins) problems.push('PHYSICAL_ALLOWED_ORIGINS: required');
  else {
    for (const raw of rawOrigins.split(',').map((s) => s.trim()).filter(Boolean)) {
      if (raw.includes('*')) {
        problems.push('PHYSICAL_ALLOWED_ORIGINS: wildcards are not allowed');
        continue;
      }
      try {
        const u = new URL(raw);
        if (u.origin !== raw) problems.push('PHYSICAL_ALLOWED_ORIGINS: each entry must be a bare origin (no path, no trailing slash)');
        else if (u.protocol !== 'https:' && u.protocol !== 'http:') problems.push('PHYSICAL_ALLOWED_ORIGINS: entries must use http or https');
        else if (nodeEnv === 'production' && u.protocol !== 'https:') problems.push('PHYSICAL_ALLOWED_ORIGINS: production requires https origins');
        else if (!allowedOrigins.includes(raw)) allowedOrigins.push(raw);
      } catch {
        problems.push('PHYSICAL_ALLOWED_ORIGINS: contains an invalid origin');
      }
    }
    if (allowedOrigins.length === 0 && !problems.some((p) => p.startsWith('PHYSICAL_ALLOWED_ORIGINS'))) {
      problems.push('PHYSICAL_ALLOWED_ORIGINS: at least one origin is required');
    }
  }

  const trustedProxies: string[] = [];
  const rawProxies = get('PHYSICAL_TRUSTED_PROXIES');
  if (rawProxies) {
    for (const raw of rawProxies.split(',').map((s) => s.trim()).filter(Boolean)) {
      const ip = normalizeIp(raw);
      if (ip === null) problems.push('PHYSICAL_TRUSTED_PROXIES: each entry must be one IPv4 or IPv6 address (no ranges, no names)');
      else if (!trustedProxies.includes(ip)) trustedProxies.push(ip);
    }
  }

  let backupDir: string | null = null;
  const rawBackup = get('PHYSICAL_BACKUP_DIR');
  if (rawBackup) {
    const norm = rawBackup.replace(/\\/g, '/').replace(/\/+$/, '');
    const segments = norm.split('/').filter(Boolean);
    if (ONLINE_BACKUP_DIRS.has(norm) || !segments.some((s) => s.toLowerCase().startsWith('physical'))) {
      problems.push('PHYSICAL_BACKUP_DIR: must be separate from the online backups and contain a "physical" path segment');
    } else backupDir = norm;
  }

  if (problems.length > 0) throw new ConfigError(problems);

  return Object.freeze({
    nodeEnv,
    port,
    mongodbUri,
    dbName,
    redisUrl,
    databaseUrl,
    databasePoolMax,
    adminApiUrl,
    authTimeoutMs,
    authCacheTtlMs,
    authNegativeCacheTtlMs,
    authRedisTimeoutMs,
    auditSecret: auditSecret as string,
    displaySecret: displaySecret as string,
    allowedOrigins: Object.freeze([...allowedOrigins]),
    backupDir,
    ...(trustedProxies.length > 0 ? { trustedProxies: Object.freeze([...trustedProxies]) } : {}),
  });
}

// Safe to log: secrets are masked and URI credentials are stripped.
export function describeConfig(cfg: PhysicalConfig): Record<string, unknown> {
  return {
    nodeEnv: cfg.nodeEnv,
    port: cfg.port,
    dbName: cfg.dbName,
    mongodbUri: scrubString(cfg.mongodbUri),
    redisUrl: scrubString(cfg.redisUrl),
    databaseUrl: cfg.databaseUrl === null ? null : scrubString(cfg.databaseUrl),
    databasePoolMax: cfg.databasePoolMax,
    adminApiUrl: cfg.adminApiUrl,
    authTimeoutMs: cfg.authTimeoutMs,
    authCacheTtlMs: cfg.authCacheTtlMs,
    authNegativeCacheTtlMs: cfg.authNegativeCacheTtlMs,
    authRedisTimeoutMs: cfg.authRedisTimeoutMs,
    auditSecret: REDACTED,
    displaySecret: REDACTED,
    allowedOrigins: [...cfg.allowedOrigins],
    backupDir: cfg.backupDir,
    ...(cfg.trustedProxies ? { trustedProxies: [...cfg.trustedProxies] } : {}),
  };
}
