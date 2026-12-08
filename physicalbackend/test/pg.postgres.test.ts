// The checked-out connection wrapper of db/postgres.ts against a real PostgreSQL test database: connection loss between statements,
// errors during a statement, normal SQL errors, the error listener's lifetime and the single release per checkout.
// An 'error' event nobody listens to would be thrown as an uncaught exception, which node:test reports as a failure of this file.
import { describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { PostgresGuardError } from '../src/db/postgres.ts';
import type { SqlClient, SqlPool } from '../src/db/pgTypes.ts';
import { TestDb, pgConfigured, pgTest, type FreshSchema } from './helpers/pgTestDb.ts';

let db: TestDb;

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
const pidOf = async (c: SqlClient | SqlPool) => Number((await c.query('SELECT pg_backend_pid() AS pid')).rows[0]?.['pid']);
const fresh = (max: number): Promise<FreshSchema> => db.fresh({ poolMax: max, migrate: false });

// Terminates a backend and waits until the server reports it gone, so its 57P01 message has already been sent to the client.
async function terminate(killer: SqlClient, pid: number): Promise<void> {
  await killer.query('SELECT pg_terminate_backend($1)', [pid]);
  for (let i = 0; i < 50; i++) {
    const r = await killer.query('SELECT count(*)::int AS n FROM pg_stat_activity WHERE pid = $1', [pid]);
    if (Number(r.rows[0]?.['n']) === 0) break;
    await sleep(20);
  }
  await sleep(100); // the loopback socket delivers the message and the close
}

async function rejection(p: Promise<unknown>): Promise<Error & { code?: string }> {
  try {
    await p;
  } catch (err) {
    return err as Error & { code?: string };
  }
  throw new Error('expected the promise to reject');
}

describe('checked-out PostgreSQL connections', () => {
  before(async () => {
    if (pgConfigured) db = await TestDb.open();
  });
  after(async () => {
    await db?.close();
  });

  pgTest('backend terminated while idle in a transaction: every later query rejects with the original 57P01 error, the connection is destroyed', async () => {
    const f = await fresh(2);
    const killer = await f.pool.connect();
    try {
      const c = await f.pool.connect();
      let pid = 0;
      try {
        await c.query('BEGIN');
        pid = await pidOf(c);
        await terminate(killer, pid);
        const commit = await rejection(c.query('COMMIT'));
        assert.equal(commit.code, '57P01', `got: ${commit.message}`);
        assert.match(commit.message, /terminat/i);
        assert.doesNotMatch(commit.message, /not queryable/);
        const rollback = await rejection(c.query('ROLLBACK'));
        assert.equal(rollback, commit); // the same stored error object, not a new generic one
      } finally {
        c.release(); // the caller does not even ask for destroy: a broken connection is destroyed anyway
      }
      const next = await f.pool.connect();
      try {
        const nextPid = await pidOf(next);
        assert.notEqual(nextPid, pid);
      } finally {
        next.release();
      }
    } finally {
      killer.release();
    }
  });

  pgTest('backend terminated during a statement: that statement keeps its own server error', async () => {
    const f = await fresh(2);
    const killer = await f.pool.connect();
    try {
      const c = await f.pool.connect();
      try {
        const pid = await pidOf(c);
        const running = rejection(c.query('SELECT pg_sleep(10)'));
        await sleep(200); // the statement is on the server now
        await killer.query('SELECT pg_terminate_backend($1)', [pid]);
        const err = await running;
        assert.equal(err.code, '57P01', `got: ${err.message}`);
        await rejection(c.query('SELECT 1')); // broken from now on
      } finally {
        c.release(true);
      }
    } finally {
      killer.release();
    }
  });

  pgTest('a normal SQL error on a healthy connection is passed through unchanged and the connection goes back to the pool', async () => {
    const f = await fresh(1); // one connection, so reuse is visible through the backend pid
    const c = await f.pool.connect();
    let pid = 0;
    try {
      pid = await pidOf(c);
      const err = await rejection(c.query('SELECT 1 / 0'));
      assert.equal(err.code, '22012');
      assert.match(err.message, /division by zero/);
      assert.equal(await pidOf(c), pid); // still usable
    } finally {
      c.release();
    }
    const again = await f.pool.connect();
    try {
      assert.equal(await pidOf(again), pid); // reused, not destroyed
    } finally {
      again.release();
    }
  });

  pgTest('the error listener is removed when a healthy connection goes back to the pool (no listener leak over many checkouts)', async () => {
    const f = await fresh(1); // every checkout gets the same client
    const warnings: string[] = [];
    const onWarning = (w: Error) => warnings.push(`${w.name}: ${w.message}`);
    process.on('warning', onWarning);
    try {
      for (let i = 0; i < 25; i++) {
        const c = await f.pool.connect();
        try {
          await c.query('SELECT 1');
        } finally {
          c.release();
        }
      }
      await sleep(50); // process warnings are emitted on a later tick
    } finally {
      process.off('warning', onWarning);
    }
    assert.deepEqual(warnings.filter((w) => w.includes('MaxListenersExceeded')), []);
  });

  pgTest('a connection can be released exactly once: a second release throws and the pool stays healthy', async () => {
    const f = await fresh(1);
    const c = await f.pool.connect();
    let pid = 0;
    try {
      pid = await pidOf(c);
    } finally {
      c.release();
    }
    assert.throws(() => c.release(), PostgresGuardError);
    assert.throws(() => c.release(true), PostgresGuardError); // a late destroy cannot reach the client another checkout may hold
    const again = await f.pool.connect();
    try {
      assert.equal(await pidOf(again), pid); // released once, back in the pool, still working
    } finally {
      again.release();
    }

    const d = await f.pool.connect();
    d.release(true);
    assert.throws(() => d.release(true), PostgresGuardError);
    const replacement = await f.pool.connect(); // max 1: this only works if the destroyed slot was freed exactly once
    try {
      assert.notEqual(await pidOf(replacement), pid);
    } finally {
      replacement.release();
    }
  });
});
