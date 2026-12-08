import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  MIGRATIONS_DIR,
  MigrationError,
  checksumOf,
  loadMigrations,
  normalizeSql,
  parseMigration,
  runMigrations,
} from '../src/db/migrate.ts';
import { FakeMigrationPool } from './helpers/fakePgPool.ts';

const m1 = parseMigration('0001_first.sql', 'CREATE TABLE a (x int);\n');
const m2 = parseMigration('0002_second.sql', 'CREATE TABLE b (x int);\n');
const m3 = parseMigration('0003_third.sql', 'CREATE TABLE c (x int);\n');
const FAST = { lockPollMs: 1 } as const;

describe('checksums', () => {
  test('sha256 of the normalised text', () => {
    assert.equal(checksumOf('abc\n'), createHash('sha256').update('abc\n').digest('hex'));
  });
  test('CRLF, CR and LF checkouts give the same checksum, and a BOM is ignored', () => {
    const lf = 'a\nb\nc\n';
    assert.equal(checksumOf('a\r\nb\r\nc\r\n'), checksumOf(lf));
    assert.equal(checksumOf('a\rb\rc\r'), checksumOf(lf));
    assert.equal(checksumOf('﻿' + lf), checksumOf(lf));
    assert.equal(normalizeSql('x\r\ny'), 'x\ny');
  });
  test('any real change alters the checksum', () => {
    assert.notEqual(checksumOf('SELECT 1;\n'), checksumOf('SELECT 2;\n'));
    assert.notEqual(checksumOf('SELECT 1;\n'), checksumOf('SELECT 1; \n'));
  });
});

describe('migration files', () => {
  test('file names must be NNNN_lowercase_name.sql', () => {
    for (const bad of ['1_a.sql', '0001-a.sql', '0001_A.sql', '0001_a.txt', 'a.sql', '0001_.sql', '00001_a.sql', '0001_a b.sql']) {
      assert.throws(() => parseMigration(bad, 'SELECT 1;'), MigrationError, bad);
    }
    assert.equal(parseMigration('0042_add_things.sql', 'SELECT 1;').id, '0042');
  });
  test('an empty file is refused', () => {
    assert.throws(() => parseMigration('0001_a.sql', ' \r\n '), MigrationError);
  });
  test('the shipped migrations load, are numbered and hash the file on disk', () => {
    const all = loadMigrations();
    assert.ok(all.length >= 1);
    assert.equal(all[0]?.file, '0001_physical_audit.sql');
    for (const m of all) {
      const disk = readFileSync(join(MIGRATIONS_DIR, m.file), 'utf8');
      assert.equal(m.checksum, checksumOf(disk));
      assert.equal(m.sql, normalizeSql(disk));
    }
  });
});

describe('runMigrations: orchestration (fake database)', () => {
  test('applies pending migrations in order, each in its own transaction, then unlocks', async () => {
    const pool = new FakeMigrationPool();
    const r = await runMigrations(pool, { migrations: [m2, m1], ...FAST }); // given out of order on purpose
    assert.deepEqual(r, { applied: ['0001', '0002'], alreadyApplied: [] });
    assert.deepEqual(pool.log, [
      'lock', 'begin', 'sql:CREATE TABLE a (x int);', 'record:0001', 'commit',
      'begin', 'sql:CREATE TABLE b (x int);', 'record:0002', 'commit', 'unlock',
    ]);
    assert.equal(pool.lockHeld, false);
    assert.equal(pool.connections, 1); // one connection is enough: a pool of size 1 cannot deadlock
  });
  test('a second run applies nothing', async () => {
    const pool = new FakeMigrationPool();
    await runMigrations(pool, { migrations: [m1, m2], ...FAST });
    const again = await runMigrations(pool, { migrations: [m1, m2], ...FAST });
    assert.deepEqual(again, { applied: [], alreadyApplied: ['0001', '0002'] });
  });
  test('only the new migration is applied on a later run', async () => {
    const pool = new FakeMigrationPool();
    await runMigrations(pool, { migrations: [m1], ...FAST });
    const r = await runMigrations(pool, { migrations: [m1, m2], ...FAST });
    assert.deepEqual(r, { applied: ['0002'], alreadyApplied: ['0001'] });
  });
  test('an applied migration whose file changed stops the run before anything else runs', async () => {
    const pool = new FakeMigrationPool();
    await runMigrations(pool, { migrations: [m1], ...FAST });
    pool.log.length = 0;
    const edited = parseMigration('0001_first.sql', 'CREATE TABLE a (x int, y int);\n');
    await assert.rejects(runMigrations(pool, { migrations: [edited, m2], ...FAST }), /changed after it was applied/);
    assert.ok(!pool.log.some((l) => l.startsWith('sql:') || l === 'begin'));
    assert.equal(pool.lockHeld, false, 'the lock is released after a refusal');
  });
  test('a changed line ending alone is not a change', async () => {
    const pool = new FakeMigrationPool();
    await runMigrations(pool, { migrations: [m1], ...FAST });
    const crlf = parseMigration('0001_first.sql', 'CREATE TABLE a (x int);\r\n');
    const r = await runMigrations(pool, { migrations: [crlf], ...FAST });
    assert.deepEqual(r.applied, []);
  });
  test('an applied migration whose file is gone is refused', async () => {
    const pool = new FakeMigrationPool();
    await runMigrations(pool, { migrations: [m1, m2], ...FAST });
    await assert.rejects(runMigrations(pool, { migrations: [m1], ...FAST }), /file is missing/);
  });
  test('a new migration numbered below an applied one is refused', async () => {
    const pool = new FakeMigrationPool();
    await runMigrations(pool, { migrations: [m1, m3], ...FAST });
    await assert.rejects(runMigrations(pool, { migrations: [m1, m2, m3], ...FAST }), /Renumber/);
  });
  test('a different name under the same number is refused', async () => {
    const pool = new FakeMigrationPool();
    await runMigrations(pool, { migrations: [m1], ...FAST });
    const renamed = { ...m1, name: 'other', file: '0001_other.sql' };
    await assert.rejects(runMigrations(pool, { migrations: [renamed], ...FAST }), /different name/);
  });
  test('two migrations with one number are refused', async () => {
    const dup = parseMigration('0001_dup.sql', 'SELECT 1;');
    await assert.rejects(runMigrations(new FakeMigrationPool(), { migrations: [m1, dup], ...FAST }), /share the number/);
  });
  test('a failing migration is rolled back, not recorded, scrubbed, and earlier ones stay', async () => {
    const pool = new FakeMigrationPool();
    pool.failWhen = (sql) => sql.includes('TABLE b');
    await assert.rejects(runMigrations(pool, { migrations: [m1, m2, m3], ...FAST }), (e: unknown) => {
      assert.ok(e instanceof MigrationError);
      assert.match(e.message, /0002/);
      assert.ok(!e.message.includes('u:p@'), 'credentials in a driver message must be scrubbed');
      return true;
    });
    assert.deepEqual(pool.applied.map((r) => r.id), ['0001']);
    assert.ok(pool.log.includes('rollback'));
    assert.ok(!pool.log.includes('record:0003'), 'nothing after the failure runs');
    assert.equal(pool.lockHeld, false);
  });
  test('when ROLLBACK itself fails the connection is destroyed instead of reused', async () => {
    const pool = new FakeMigrationPool();
    pool.failWhen = () => true;
    pool.failRollback = true;
    await assert.rejects(runMigrations(pool, { migrations: [m1], ...FAST }), MigrationError);
    assert.equal(pool.destroyed, 1);
  });
  test('gives up with a clear error when another runner keeps the lock', async () => {
    const pool = new FakeMigrationPool();
    pool.lockHeldByOther = true;
    const started = Date.now();
    await assert.rejects(runMigrations(pool, { migrations: [m1], lockTimeoutMs: 40, lockPollMs: 5 }), /migration lock/);
    assert.ok(Date.now() - started < 2000);
    assert.equal(pool.applied.length, 0);
    assert.ok(!pool.log.includes('unlock'), 'it never held the lock, so it must not unlock');
  });
});
