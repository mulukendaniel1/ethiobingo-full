// Runs as a SEPARATE OS PROCESS from test/pg.boot.test.ts. It boots the PostgreSQL layer exactly like
// src/index.ts does, appends a few audit records, stops cleanly and prints one JSON line.
// Two runs of this file are two real restarts of the backend process.
import { loadTestDatabaseUrl } from '../../src/config.ts';
import { bootPostgres } from '../../src/db/bootPostgres.ts';
import { createPhysicalPool } from '../../src/db/postgres.ts';

const env = process.env;
const target = loadTestDatabaseUrl(env); // same guards as every other test: port 5434, loopback, *_test
const schema = env['PT_SCHEMA'] ?? '';
const secret = env['PT_AUDIT_SECRET'] ?? '';
const appends = Number(env['PT_APPENDS'] ?? '0');
const lockKey = [Number(env['PT_LOCK_A']), Number(env['PT_LOCK_B'])] as const;
const instanceLockKey = [Number(env['PT_INSTANCE_LOCK_A']), Number(env['PT_INSTANCE_LOCK_B'])] as const; // one per test (D10)
if (!target || !/^pt_[0-9a-f]{12}$/.test(schema) || !instanceLockKey.every(Number.isInteger)) throw new Error('bootChild: bad environment');

const pg = await bootPostgres(
  { databaseUrl: target.url, databasePoolMax: 2, auditSecret: secret, nodeEnv: 'test' },
  { createPool: (o) => createPhysicalPool({ ...o, searchPath: schema }), lockKey, instanceLockKey },
);
for (let i = 1; i <= appends; i++) await pg.audit.append({ actorId: 'child', action: 'child.work', payload: { i } });
const out = { pid: process.pid, migrationsApplied: pg.migrations.applied, chainBefore: pg.chain.count, head: pg.chain.head };
await pg.stop();
console.log(JSON.stringify(out)); // eslint-disable-line no-console
