// Stage 4B: UnitOfWork and LockingAuditStore against a real PostgreSQL test database.
// The business data here is the Stage 4A cartela table, so every commit also passes the 4A commit-time audit check.
import { describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { AuditLog } from '../src/lib/audit.ts';
import { PostgresAuditStore } from '../src/db/postgresAuditStore.ts';
import { TxAuditRequiredError, TxClosedError, TxStatementError, UnitOfWork, type Tx } from '../src/db/unitOfWork.ts';
import type { SqlClient, SqlPool, SqlQueryable, SqlResult } from '../src/db/pgTypes.ts';
import { AUDIT_LOCK_KEY } from '../src/db/auditLock.ts';
import { formatCartelaCode } from '../src/domain/cartela.ts';
import { TestDb, pgConfigured, pgTest, type FreshSchema } from './helpers/pgTestDb.ts';
import { FIXTURE_AUDIT_RECORDS, useGameFixture } from './helpers/gameFixture.ts';

const SECRET = randomBytes(36).toString('base64url');
let db: TestDb;

// Wraps a pool and records every statement with the connection that ran it, so the tests can check ORDER on the real server.
interface Logged {
  readonly pool: SqlPool;
  readonly events: Array<{ conn: number; text: string; error?: string }>;
}
function logged(inner: SqlPool): Logged {
  const events: Logged['events'] = [];
  let next = 0;
  const wrap = (conn: number, q: SqlClient | SqlPool) => async (text: string, values?: unknown[]): Promise<SqlResult> => {
    try {
      return await q.query(text, values);
    } catch (err) {
      events.push({ conn, text: text.trim(), error: String((err as { code?: string }).code ?? (err as Error).message) });
      throw err;
    } finally {
      if (!events.some((e) => e.text === text.trim() && e.conn === conn && e.error)) events.push({ conn, text: text.trim() });
    }
  };
  const pool: SqlPool = {
    query: wrap(-1, inner),
    async connect() {
      const c = await inner.connect();
      const id = next++;
      return {
        query: wrap(id, c),
        release: (d) => {
          events.push({ conn: id, text: '<release>' });
          c.release(d);
        },
      };
    },
    end: () => inner.end(),
  };
  return { pool, events };
}

const code = (c: Tx, n: number) =>
  c.query(`INSERT INTO physical_cartelas (number, printed_code, registered_by) VALUES ($1, $2, 'op-1')`, [n, formatCartelaCode(n)]);
const register = (u: UnitOfWork, n: number) =>
  u.run(async (tx) => {
    await code(tx, n);
    await tx.audit.append({ actorId: 'op-1', action: 'cartela.registered', payload: { number: n } });
  });
const count = async (p: SqlPool, table: string) => Number((await p.query(`SELECT count(*)::int AS n FROM ${table}`)).rows[0]?.['n']);
const verifyChain = (p: SqlPool) => new AuditLog(new PostgresAuditStore(p), SECRET).verify();
const within = <T>(p: Promise<T>, ms: number, what: string) =>
  Promise.race([p, new Promise<never>((_, rej) => setTimeout(() => rej(new Error(`timed out after ${ms} ms: ${what}`)), ms))]);
const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
async function codeOf(p: Promise<unknown>): Promise<string> {
  try {
    await p;
  } catch (err) {
    return String((err as { code?: string }).code ?? (err as Error).name);
  }
  return 'OK';
}

const fresh = (max = 4): Promise<FreshSchema> => db.fresh({ poolMax: max });
// P5-B1: the two tests that insert rounds first give the schema an active deck (test/helpers/gameFixture.ts: FIXTURE_AUDIT_RECORDS
// records); their raw round inserts carry its deck_id 1.
const freshWithDeck = async (max = 4): Promise<FreshSchema> => {
  const f = await fresh(max);
  await useGameFixture(f, { auditSecret: SECRET });
  return f;
};
const backendPid = async (q: SqlQueryable): Promise<number> => Number((await q.query('SELECT pg_backend_pid() AS pid')).rows[0]?.['pid']);
// Audit advisory locks (both halves of AUDIT_LOCK_KEY) held by the given backends only.
const auditLocksHeldBy = async (q: SqlQueryable, pids: readonly number[]): Promise<number> =>
  Number((await q.query(
    `SELECT count(*)::int AS n FROM pg_locks
      WHERE locktype = 'advisory' AND classid = $1::int::oid AND objid = $2::int::oid AND objsubid = 2 AND granted AND pid = ANY ($3::int[])`,
    [AUDIT_LOCK_KEY[0], AUDIT_LOCK_KEY[1], [...pids]],
  )).rows[0]?.['n']);

describe('UnitOfWork against a real PostgreSQL test database', () => {
  before(async () => {
    if (pgConfigured) db = await TestDb.open();
  });
  after(async () => {
    await db?.close();
  });

  pgTest('a successful transaction commits the business row and its audit record together, and the chain verifies', async () => {
    const f = await fresh();
    const u = new UnitOfWork({ pool: f.pool, auditSecret: SECRET });
    await register(u, 7);
    assert.equal(await count(f.pool, 'physical_cartelas'), 1);
    const rows = (await f.pool.query(`SELECT seq, action FROM physical_audit ORDER BY seq`)).rows;
    assert.deepEqual(rows.map((r) => [Number(r['seq']), r['action']]), [[1, 'cartela.registered']]);
    const v = await verifyChain(f.pool);
    assert.equal(v.ok, true);
  });

  pgTest('the transaction runs at READ COMMITTED even when the connection default is SERIALIZABLE', async () => {
    const f = await fresh(1); // one connection, so the same one is reused
    const raw = await f.pool.connect();
    await raw.query(`SET default_transaction_isolation = 'serializable'`);
    raw.release();
    const u = new UnitOfWork({ pool: f.pool, auditSecret: SECRET });
    let level = '';
    await u.run(async (tx) => {
      level = String((await tx.query('SHOW transaction_isolation')).rows[0]?.['transaction_isolation']);
      await code(tx, 1);
      await tx.audit.append({ actorId: 'op-1', action: 'cartela.registered' });
    });
    assert.equal(level, 'read committed');
  });

  pgTest('a failed transaction rolls back the business row AND the audit record, and the chain is unchanged', async () => {
    const f = await fresh();
    const u = new UnitOfWork({ pool: f.pool, auditSecret: SECRET });
    await register(u, 1);
    const before = await verifyChain(f.pool);
    await assert.rejects(
      u.run(async (tx) => {
        await code(tx, 2);
        await tx.audit.append({ actorId: 'op-1', action: 'cartela.registered', payload: { number: 2 } });
        throw new Error('rule broken after both writes');
      }),
      /rule broken/,
    );
    assert.equal(await count(f.pool, 'physical_cartelas'), 1);
    assert.equal(await count(f.pool, 'physical_audit'), 1);
    assert.deepEqual(await verifyChain(f.pool), before);
  });

  pgTest('missing audit record: rolled back before COMMIT, nothing stored', async () => {
    const f = await fresh();
    const u = new UnitOfWork({ pool: f.pool, auditSecret: SECRET });
    await assert.rejects(u.run(async (tx) => { await code(tx, 1); }), TxAuditRequiredError);
    assert.equal(await count(f.pool, 'physical_cartelas'), 0);
    assert.equal(await count(f.pool, 'physical_audit'), 0);
  });

  // Test-only: this uses its own raw transaction on the pool, NOT UnitOfWork, because UnitOfWork has no way to commit without an audit record.
  pgTest('Stage 4A trigger test (raw test-only transaction): a commit without an audit record is refused by the database', async () => {
    const f = await fresh(1);
    const raw = await f.pool.connect();
    try {
      await raw.query('BEGIN');
      await raw.query(`INSERT INTO physical_cartelas (number, printed_code, registered_by) VALUES (1, $1, 'op-1')`, [formatCartelaCode(1)]);
      assert.equal(await codeOf(raw.query('COMMIT')), '23514');
      await raw.query('ROLLBACK').catch(() => undefined);
    } finally {
      raw.release();
    }
    assert.equal(await count(f.pool, 'physical_cartelas'), 0);
    const u = new UnitOfWork({ pool: f.pool, auditSecret: SECRET });
    await within(register(u, 1), 3000, 'the connection must be usable again after the refused commit');
    assert.equal(await count(f.pool, 'physical_cartelas'), 1);
  });

  describe('pending operations when the callback fails', () => {
    const idxOf = (ev: Logged['events'], pred: (e: Logged['events'][number]) => boolean) => ev.findIndex(pred);

    pgTest('unawaited audit append, then an immediate callback failure: it finishes, then ROLLBACK, then release; nothing survives', async () => {
      const f = await fresh(1); // one connection: the next transaction must reuse the very connection that just failed
      const l = logged(f.pool);
      const u = new UnitOfWork({ pool: l.pool, auditSecret: SECRET });
      await assert.rejects(
        u.run(async (tx) => {
          await code(tx, 1);
          void tx.audit.append({ actorId: 'op-1', action: 'cartela.registered', payload: { number: 1 } }).catch(() => undefined); // not awaited
          throw new Error('immediate failure');
        }),
        /immediate failure/,
      );
      const ins = idxOf(l.events, (e) => e.text.startsWith('INSERT INTO physical_audit'));
      const rb = idxOf(l.events, (e) => e.text === 'ROLLBACK');
      const rel = idxOf(l.events, (e) => e.text === '<release>');
      assert.ok(ins >= 0, 'the unawaited append never reached the audit insert');
      assert.ok(ins < rb && rb < rel, `order was insert ${ins}, rollback ${rb}, release ${rel}`);
      assert.equal(await count(f.pool, 'physical_audit'), 0); // no audit record survives
      assert.equal(await count(f.pool, 'physical_cartelas'), 0); // no business row survives
      await within(register(u, 2), 3000, 'the connection and the audit lock must be free for the next transaction');
      assert.deepEqual((await f.pool.query('SELECT seq FROM physical_audit ORDER BY seq')).rows.map((r) => Number(r['seq'])), [1]);
      assert.equal((await verifyChain(f.pool)).ok, true);
    });

    pgTest('unawaited slow query and unawaited insert, then an immediate callback failure: both finish first; no row survives', async () => {
      const f = await fresh(1);
      const l = logged(f.pool);
      const u = new UnitOfWork({ pool: l.pool, auditSecret: SECRET });
      const t0 = Date.now();
      await assert.rejects(
        u.run(async (tx) => {
          void tx.query('SELECT pg_sleep(0.4)').catch(() => undefined);
          void code(tx, 5).catch(() => undefined);
          await tx.audit.append({ actorId: 'op-1', action: 'cartela.registered' }).catch(() => undefined);
          throw new Error('immediate failure');
        }),
        /immediate failure/,
      );
      assert.ok(Date.now() - t0 >= 350, 'run returned before the slow query had finished');
      const sleepEnd = idxOf(l.events, (e) => e.text.startsWith('SELECT pg_sleep'));
      const insEnd = idxOf(l.events, (e) => e.text.startsWith('INSERT INTO physical_cartelas'));
      const rb = idxOf(l.events, (e) => e.text === 'ROLLBACK');
      const rel = idxOf(l.events, (e) => e.text === '<release>');
      assert.ok(sleepEnd >= 0 && insEnd >= 0 && sleepEnd < rb && insEnd < rb && rb < rel);
      assert.equal(await count(f.pool, 'physical_cartelas'), 0);
      assert.equal(await count(f.pool, 'physical_audit'), 0);
      await within(register(u, 6), 3000, 'the connection must be usable for the next transaction');
      assert.equal(await count(f.pool, 'physical_cartelas'), 1);
      assert.equal((await verifyChain(f.pool)).ok, true);
    });

    pgTest('a callback that throws synchronously, with an unawaited query running, is handled the same way', async () => {
      const f = await fresh(1);
      const u = new UnitOfWork({ pool: f.pool, auditSecret: SECRET });
      const fn = ((tx: Tx) => {
        void code(tx, 9).catch(() => undefined);
        throw new Error('sync failure');
      }) as unknown as (tx: Tx) => Promise<void>;
      await assert.rejects(u.run(fn), /sync failure/);
      assert.equal(await count(f.pool, 'physical_cartelas'), 0);
      await within(register(u, 9), 3000, 'the connection must be usable for the next transaction');
      assert.equal(await count(f.pool, 'physical_cartelas'), 1);
    });

    pgTest('callback succeeds while an unawaited audit append is still running: it finishes and commits with the business row', async () => {
      const f = await fresh(1);
      const u = new UnitOfWork({ pool: f.pool, auditSecret: SECRET });
      await u.run(async (tx) => {
        await code(tx, 3);
        void tx.audit.append({ actorId: 'op-1', action: 'cartela.registered', payload: { number: 3 } }).catch(() => undefined);
      });
      assert.equal(await count(f.pool, 'physical_cartelas'), 1);
      assert.equal(await count(f.pool, 'physical_audit'), 1);
      assert.equal((await verifyChain(f.pool)).ok, true);
    });

    pgTest('an unawaited query that fails on the database after the callback returned rolls everything back', async () => {
      const f = await fresh(1);
      const u = new UnitOfWork({ pool: f.pool, auditSecret: SECRET });
      await assert.rejects(
        u.run(async (tx) => {
          await code(tx, 4);
          await tx.audit.append({ actorId: 'op-1', action: 'cartela.registered' });
          void code(tx, 4).catch(() => undefined); // duplicate key (23505), not awaited
        }),
        (err: unknown) => (err as { code?: string }).code === '23505',
      );
      assert.equal(await count(f.pool, 'physical_cartelas'), 0);
      assert.equal(await count(f.pool, 'physical_audit'), 0);
      await within(register(u, 4), 3000, 'the connection must be usable for the next transaction');
    });
  });

  pgTest('an invalid audit record rolls everything back, even when the callback swallows the error', async () => {
    const f = await fresh();
    const u = new UnitOfWork({ pool: f.pool, auditSecret: SECRET });
    await assert.rejects(
      u.run(async (tx) => {
        await code(tx, 1);
        await tx.audit.append({ actorId: 'op-1', action: 'BAD ACTION' }).catch(() => undefined);
        await tx.audit.append({ actorId: 'op-1', action: 'cartela.registered' });
      }),
      /invalid action/,
    );
    assert.equal(await count(f.pool, 'physical_cartelas'), 0);
    assert.equal(await count(f.pool, 'physical_audit'), 0);
  });

  pgTest('a database error the callback swallowed still ends in rollback, with the database error code', async () => {
    const f = await fresh();
    const u = new UnitOfWork({ pool: f.pool, auditSecret: SECRET });
    await register(u, 5);
    const c = await codeOf(
      u.run(async (tx) => {
        await code(tx, 5).catch(() => undefined); // duplicate: 23505
        await tx.audit.append({ actorId: 'op-1', action: 'cartela.registered' }).catch(() => undefined);
      }),
    );
    assert.equal(c, '23505');
    assert.equal(await count(f.pool, 'physical_cartelas'), 1);
    assert.equal(await count(f.pool, 'physical_audit'), 1);
  });

  pgTest('a Stage 4A rule refusing the data rolls back the audit record with it', async () => {
    const f = await fresh();
    const u = new UnitOfWork({ pool: f.pool, auditSecret: SECRET });
    const c = await codeOf(
      u.run(async (tx) => {
        await tx.query(`INSERT INTO physical_cartelas (number, printed_code, registered_by) VALUES (7, 'PB-007-0', 'op-1')`); // wrong check digit
        await tx.audit.append({ actorId: 'op-1', action: 'cartela.registered' });
      }),
    );
    assert.equal(c, '23514');
    assert.equal(await count(f.pool, 'physical_audit'), 0);
  });

  describe('COMMIT failures on a real server', () => {
    // Records how each connection was released (true = destroyed) and which statement failed. `beforeCommit` runs just before COMMIT.
    function watched(inner: SqlPool, beforeCommit?: (pid: number) => Promise<void>) {
      const releases: boolean[] = [];
      const failures: Array<{ text: string; code: string }> = [];
      const pool: SqlPool = {
        query: (t, v) => inner.query(t, v),
        end: () => inner.end(),
        async connect() {
          const c = await inner.connect();
          let pid = 0;
          return {
            async query(text: string, values?: unknown[]) {
              try {
                if (pid === 0 && text.startsWith('BEGIN')) {
                  const r = await c.query(text, values);
                  pid = Number((await c.query('SELECT pg_backend_pid() AS pid')).rows[0]?.['pid']);
                  return r;
                }
                if (text === 'COMMIT' && beforeCommit) await beforeCommit(pid);
                return await c.query(text, values);
              } catch (err) {
                failures.push({ text: text.trim(), code: String((err as { code?: string }).code ?? (err as Error).message) });
                throw err;
              }
            },
            release: (d?: boolean | Error) => {
              releases.push(Boolean(d));
              c.release(d);
            },
          };
        },
      };
      return { pool, releases, failures };
    }

    pgTest('deferred constraint rejection at COMMIT (23514): the error is kept, the connection is reused, nothing is stored', async () => {
      const f = await fresh(1);
      const w = watched(f.pool);
      const u = new UnitOfWork({ pool: w.pool, auditSecret: SECRET });
      let thrown: unknown;
      try {
        await u.run(async (tx) => {
          await code(tx, 1);
          await tx.audit.append({ actorId: 'op-1', action: 'round.created' }); // wrong action: the 4A deferred trigger refuses at COMMIT
        });
      } catch (err) {
        thrown = err;
      }
      assert.equal((thrown as { code?: string }).code, '23514');
      assert.deepEqual(w.failures.filter((x) => x.code === '23514').map((x) => x.text), ['COMMIT']); // it really failed at COMMIT
      assert.deepEqual(w.releases, [false]); // kept
      assert.equal(await count(f.pool, 'physical_cartelas'), 0);
      assert.equal(await count(f.pool, 'physical_audit'), 0);
      await within(register(u, 1), 3000, 'the kept connection must work for the next transaction');
      assert.deepEqual(w.releases, [false, false]);
      assert.equal(await count(f.pool, 'physical_cartelas'), 1);
    });

    pgTest('backend terminated just before COMMIT (server shutdown or lost connection): the COMMIT error is kept, the connection is destroyed, nothing is stored', async () => {
      const f = await fresh(2);
      const killer = await f.pool.connect(); // a second, separate connection that ends the first one's backend
      try {
        const w = watched(f.pool, async (pid) => {
          await killer.query('SELECT pg_terminate_backend($1)', [pid]);
          await sleep(300); // the idle-in-transaction backend handles the signal at once
        });
        const u = new UnitOfWork({ pool: w.pool, auditSecret: SECRET });
        let thrown: unknown;
        try {
          await u.run(async (tx) => {
            await code(tx, 2);
            await tx.audit.append({ actorId: 'op-1', action: 'cartela.registered' });
          });
        } catch (err) {
          thrown = err;
        }
        assert.ok(thrown instanceof Error, 'the failed COMMIT must reach the caller');
        const first = w.failures[0];
        assert.equal(first?.text, 'COMMIT'); // the first failure is the COMMIT itself, not a later ROLLBACK
        assert.equal(first?.code, String((thrown as { code?: string }).code ?? (thrown as Error).message)); // the caller got the COMMIT error itself
        console.log(`terminated-COMMIT error seen by the caller: code=${(thrown as { code?: string }).code ?? 'none'} message=${(thrown as Error).message}`);
        assert.equal((thrown as { code?: string }).code, '57P01'); // the server's original error, not the driver's generic "not queryable"
        assert.deepEqual(w.releases, [true]); // destroyed
        assert.equal(await count(f.pool, 'physical_cartelas'), 0);
        assert.equal(await count(f.pool, 'physical_audit'), 0);
        const plain = new UnitOfWork({ pool: f.pool, auditSecret: SECRET });
        await within(register(plain, 2), 5000, 'a fresh connection must replace the destroyed one');
        assert.equal(await count(f.pool, 'physical_cartelas'), 1);
        assert.equal((await verifyChain(f.pool)).ok, true);
      } finally {
        killer.release();
      }
    });
  });

  pgTest('connections are released after success and after every kind of failure', async () => {
    const f = await fresh(1); // a single connection: any leak makes the next call wait forever
    const u = new UnitOfWork({ pool: f.pool, auditSecret: SECRET });
    await within(register(u, 1), 3000, 'success');
    await within(u.run(async () => { throw new Error('x'); }).catch(() => undefined), 3000, 'callback error');
    await within(u.run(async (tx) => { await tx.query('SELECT 1'); }).catch(() => undefined), 3000, 'no audit');
    await within(u.run(async (tx) => { await code(tx, 1); }).catch(() => undefined), 3000, 'duplicate row');
    await within(u.run(async (tx) => { await tx.audit.append({ actorId: 'bad actor!', action: 'cartela.registered' }); }).catch(() => undefined), 3000, 'bad audit');
    await within(u.run(async (tx) => { await tx.query('SAVEPOINT s1'); }).catch(() => undefined), 3000, 'refused statement');
    await within(register(u, 2), 3000, 'success after all failures');
    assert.equal(await count(f.pool, 'physical_cartelas'), 2);
  });

  // The audit lock key is the same in every schema (advisory locks are database wide), and other test files run in parallel on the
  // same server. So the lock is looked up only on the backends this test's own transactions ran on, never server wide.
  pgTest('the audit lock is released with the transaction: a failed transaction does not block the next one', async () => {
    const f = await fresh(1);
    const probe = f.makePool(1);
    const u = new UnitOfWork({ pool: f.pool, auditSecret: SECRET });
    const pids: number[] = [];
    let heldInside = -1;
    await assert.rejects(
      u.run(async (tx) => {
        await tx.audit.append({ actorId: 'op-1', action: 'cartela.registered' }); // lock taken
        pids.push(await backendPid(tx));
        heldInside = await auditLocksHeldBy(tx, pids);
        throw new Error('fail while holding the lock');
      }),
      /fail while holding/,
    );
    assert.equal(heldInside, 1, 'the check sees the audit lock while this transaction holds it');
    const started = Date.now();
    await within(u.run(async (tx) => {
      await code(tx, 1);
      await tx.audit.append({ actorId: 'op-1', action: 'cartela.registered', payload: { number: 1 } });
      pids.push(await backendPid(tx));
    }), 3000, 'next transaction');
    assert.ok(Date.now() - started < 2000);
    pids.push(await backendPid(f.pool)); // the connection the pool holds now
    assert.equal(await auditLocksHeldBy(probe, pids), 0, 'no advisory lock may remain on this test\'s backends');
    await probe.end();
  });

  pgTest('the released-lock check counts only its own backends: an audit lock held elsewhere is seen by the holder\'s pid only', async () => {
    const f = await fresh(1);
    const holderPool = f.makePool(1);
    const probe = f.makePool(1);
    const holder = await holderPool.connect();
    try {
      await holder.query('BEGIN');
      await holder.query('SELECT pg_advisory_xact_lock($1::int, $2::int)', [AUDIT_LOCK_KEY[0], AUDIT_LOCK_KEY[1]]);
      const holderPid = await backendPid(holder);
      const ownPid = await backendPid(f.pool);
      const serverWide = Number((await probe.query(`SELECT count(*)::int AS n FROM pg_locks WHERE locktype = 'advisory' AND objid = $1::int::oid`, [AUDIT_LOCK_KEY[1]])).rows[0]?.['n']);
      assert.ok(serverWide >= 1, 'the server-wide count sees the other backend\'s lock (the old false failure)');
      assert.equal(await auditLocksHeldBy(probe, [ownPid]), 0, 'our own backend holds nothing');
      assert.equal(await auditLocksHeldBy(probe, [holderPid]), 1, 'the holder\'s backend holds the audit lock');
      await holder.query('ROLLBACK');
      assert.equal(await auditLocksHeldBy(probe, [holderPid]), 0, 'released at ROLLBACK');
    } finally {
      holder.release();
      await holderPool.end();
      await probe.end();
    }
  });

  pgTest('a second writer waits for the audit lock and takes the next number after the first commits', async () => {
    const f = await fresh();
    const u = new UnitOfWork({ pool: f.pool, auditSecret: SECRET });
    let aCommitted = 0;
    let bCommitted = 0;
    const a = u.run(async (tx) => {
      await code(tx, 1);
      const r = await tx.audit.append({ actorId: 'op-1', action: 'cartela.registered', payload: { who: 'a' } });
      await sleep(400); // holds the lock
      return r.seq;
    }).then((seq) => { aCommitted = Date.now(); return seq; });
    await sleep(100);
    const b = u.run(async (tx) => {
      await code(tx, 2);
      const r = await tx.audit.append({ actorId: 'op-1', action: 'cartela.registered', payload: { who: 'b' } });
      return r.seq;
    }).then((seq) => { bCommitted = Date.now(); return seq; });
    const [sa, sb] = await Promise.all([a, b]);
    assert.equal(sa, 1);
    assert.equal(sb, 2);
    assert.ok(bCommitted >= aCommitted, 'b could not commit before a released the lock');
    assert.equal((await verifyChain(f.pool)).ok, true);
  });

  pgTest('concurrency: 40 transactions on 3 independent pools make one valid contiguous chain with no conflicts', async () => {
    const f = await fresh(4);
    const pools = [logged(f.pool), logged(f.makePool(3)), logged(f.makePool(3))];
    const units = pools.map((p) => new UnitOfWork({ pool: p.pool, auditSecret: SECRET }));
    const results = await Promise.allSettled(Array.from({ length: 40 }, (_, i) => register(units[i % 3]!, i + 1)));
    assert.deepEqual(results.filter((r) => r.status === 'rejected').map((r) => String((r as PromiseRejectedResult).reason)), []);
    assert.equal(await count(f.pool, 'physical_cartelas'), 40);
    const seqs = (await f.pool.query(`SELECT seq FROM physical_audit ORDER BY seq`)).rows.map((r) => Number(r['seq']));
    assert.deepEqual(seqs, Array.from({ length: 40 }, (_, i) => i + 1));
    const v = await verifyChain(f.pool);
    assert.equal(v.ok, true);
    if (v.ok) assert.equal(v.count, 40);
    const all = pools.flatMap((p) => p.events);
    assert.equal(all.filter((e) => e.error).length, 0, 'no statement failed, so no audit conflict ever happened');
    // On every connection, in every transaction: lock first, then the head read.
    for (const p of pools) {
      const byConn = new Map<number, string[]>();
      for (const e of p.events) byConn.set(e.conn, [...(byConn.get(e.conn) ?? []), e.text]);
      for (const stmts of byConn.values()) {
        let lockSeen = false;
        for (const s of stmts) {
          if (s.startsWith('BEGIN')) lockSeen = false;
          if (s.startsWith('SELECT pg_advisory_xact_lock')) lockSeen = true;
          if (/FROM physical_audit WHERE chain_id.*ORDER BY seq DESC/s.test(s)) assert.ok(lockSeen, 'the head was read before the lock was taken');
          assert.ok(!/savepoint/i.test(s), `savepoint statement: ${s}`);
        }
      }
    }
  });

  pgTest('concurrency with a business conflict: of 6 simultaneous live rounds one commits, five roll back with their audit records', async () => {
    const f = await freshWithDeck(4);
    const u = new UnitOfWork({ pool: f.pool, auditSecret: SECRET });
    const makeRound = (id: string) =>
      u.run(async (tx) => {
        await tx.query(
          `INSERT INTO physical_rounds (id, state, draw_mode, price_santim, winners_bp, operator_bp, player_limit, created_by, deck_id) VALUES ($1, 'selling', 'auto', 1000, 8000, 2000, 20, 'op-1', 1)`,
          [id],
        );
        await tx.query(`INSERT INTO physical_round_transitions (round_id, from_state, to_state, command, actor_id) VALUES ($1, NULL, 'selling', 'create', 'op-1')`, [id]);
        await tx.audit.append({ actorId: 'op-1', action: 'round.created', roundId: id });
      });
    const out = await Promise.all(['a', 'b', 'c', 'd', 'e', 'f'].map((id) => codeOf(makeRound(id))));
    assert.equal(out.filter((c) => c === 'OK').length, 1, out.join(','));
    assert.equal(out.filter((c) => c === '23505').length, 5, out.join(','));
    assert.equal(await count(f.pool, 'physical_rounds'), 1);
    assert.equal(await count(f.pool, 'physical_round_transitions'), 1);
    assert.equal(await count(f.pool, 'physical_audit'), FIXTURE_AUDIT_RECORDS + 1);
    assert.equal((await verifyChain(f.pool)).ok, true);
  });

  pgTest('audit verification inside the transaction sees its own records and succeeds', async () => {
    const f = await fresh();
    const u = new UnitOfWork({ pool: f.pool, auditSecret: SECRET });
    await register(u, 1);
    await u.run(async (tx) => {
      await code(tx, 2);
      await code(tx, 3);
      await tx.audit.append({ actorId: 'op-1', action: 'cartela.registered', payload: { n: 2 } });
      await tx.audit.append({ actorId: 'op-1', action: 'cartela.registered', payload: { n: 3 } });
      const v = await tx.audit.verify();
      assert.equal(v.ok, true);
      if (v.ok) assert.equal(v.count, 3);
    });
    const v = await verifyChain(f.pool);
    assert.equal(v.ok, true);
    if (v.ok) assert.equal(v.count, 3);
  });

  pgTest('a rejected verify() the callback caught still rolls back: no COMMIT, original error to the caller, nothing stored', async () => {
    const f = await fresh(1);
    const l = logged(f.pool);
    const boom = Object.assign(new Error('verify read failed'), { code: '57014' });
    // Real server for everything except the verification read, which is made to fail.
    const failing: SqlPool = {
      query: (t, v) => l.pool.query(t, v),
      end: () => l.pool.end(),
      async connect() {
        const c = await l.pool.connect();
        return {
          query: (t: string, v?: unknown[]) => (t.includes('ORDER BY seq ASC') ? Promise.reject(boom) : c.query(t, v)),
          release: (d?: boolean | Error) => c.release(d),
        };
      },
    };
    const u = new UnitOfWork({ pool: failing, auditSecret: SECRET });
    let caught: unknown = null;
    let thrown: unknown = null;
    try {
      await u.run(async (tx) => {
        await code(tx, 1);
        await tx.audit.append({ actorId: 'op-1', action: 'cartela.registered' });
        try {
          await tx.audit.verify();
        } catch (err) {
          caught = err;
        }
      });
    } catch (err) {
      thrown = err;
    }
    assert.equal(caught, boom);
    assert.equal(thrown, boom);
    assert.ok(!l.events.some((e) => e.text === 'COMMIT'), 'COMMIT ran after a failed verification');
    assert.ok(l.events.some((e) => e.text === 'ROLLBACK'));
    assert.equal(await count(f.pool, 'physical_cartelas'), 0);
    assert.equal(await count(f.pool, 'physical_audit'), 0);
    await within(register(new UnitOfWork({ pool: f.pool, auditSecret: SECRET }), 1), 3000, 'the connection must be usable for the next transaction');
    assert.equal(await count(f.pool, 'physical_cartelas'), 1);
  });

  pgTest('the records stamped by the transaction (xid8 to xid against xmin) are exactly the ones written through tx.audit', async () => {
    const f = await fresh();
    const u = new UnitOfWork({ pool: f.pool, auditSecret: SECRET });
    await register(u, 1);
    await u.run(async (tx) => {
      await code(tx, 2);
      await code(tx, 3);
      await tx.audit.append({ actorId: 'op-1', action: 'cartela.registered' });
      await tx.audit.append({ actorId: 'op-1', action: 'cartela.registered' });
      const mine = (await tx.query(`SELECT count(*)::int AS n FROM physical_audit WHERE xmin = pg_current_xact_id()::xid`)).rows[0];
      const all = (await tx.query(`SELECT count(*)::int AS n FROM physical_audit`)).rows[0];
      assert.equal(mine?.['n'], 2);
      assert.equal(all?.['n'], 3);
    });
  });

  pgTest('statements that could break the audit transaction are refused before they reach the database', async () => {
    const f = await fresh();
    const lp = logged(f.pool);
    const u = new UnitOfWork({ pool: lp.pool, auditSecret: SECRET });
    for (const sql of ['SAVEPOINT s1', 'ROLLBACK TO SAVEPOINT s1', 'COMMIT', 'SET TRANSACTION ISOLATION LEVEL SERIALIZABLE', 'SELECT 1; SELECT 2', `INSERT INTO physical_audit (seq) VALUES (1)`]) {
      await assert.rejects(
        u.run(async (tx) => {
          await tx.query(sql);
          await tx.audit.append({ actorId: 'op-1', action: 'cartela.registered' });
        }),
        TxStatementError,
        sql,
      );
    }
    assert.ok(!lp.events.some((e) => /savepoint|SET TRANSACTION|INSERT INTO physical_audit \(seq\)|^COMMIT$/i.test(e.text) && !/^COMMIT$/.test(e.text)), 'a refused statement reached the database');
    assert.equal(await count(f.pool, 'physical_audit'), 0);
  });

  pgTest('a tx object kept after the transaction cannot be used, and cannot touch a connection another request now holds', async () => {
    const f = await fresh(1);
    const u = new UnitOfWork({ pool: f.pool, auditSecret: SECRET });
    let kept: Tx | null = null;
    await u.run(async (tx) => {
      kept = tx;
      await code(tx, 1);
      await tx.audit.append({ actorId: 'op-1', action: 'cartela.registered' });
    });
    // The single connection is now free for someone else.
    const other = u.run(async (tx) => {
      await assert.rejects((kept as unknown as Tx).query(`DELETE FROM physical_cartelas`), TxClosedError);
      await code(tx, 2);
      await tx.audit.append({ actorId: 'op-1', action: 'cartela.registered' });
    });
    await other;
    assert.equal(await count(f.pool, 'physical_cartelas'), 2);
  });

  pgTest('Stage 4A protections still hold through the UnitOfWork: a direct state change without a transition row is refused', async () => {
    const f = await freshWithDeck();
    const u = new UnitOfWork({ pool: f.pool, auditSecret: SECRET });
    await u.run(async (tx) => {
      await tx.query(`INSERT INTO physical_rounds (id, state, draw_mode, price_santim, winners_bp, operator_bp, player_limit, created_by, deck_id) VALUES ('r1', 'selling', 'manual-keyed', 1000, 8000, 2000, 20, 'op-1', 1)`);
      await tx.query(`INSERT INTO physical_round_transitions (round_id, from_state, to_state, command, actor_id) VALUES ('r1', NULL, 'selling', 'create', 'op-1')`);
      await tx.audit.append({ actorId: 'op-1', action: 'round.created', roundId: 'r1' });
    });
    const c = await codeOf(
      u.run(async (tx) => {
        await tx.query(`UPDATE physical_rounds SET state = 'drawing', version = version + 1, started_at = now() WHERE id = 'r1'`);
        await tx.audit.append({ actorId: 'op-1', action: 'round.started', roundId: 'r1' });
      }),
    );
    assert.equal(c, '23514');
    assert.equal((await f.pool.query(`SELECT state FROM physical_rounds`)).rows[0]?.['state'], 'selling');
    assert.equal(await count(f.pool, 'physical_audit'), FIXTURE_AUDIT_RECORDS + 1);
  });
});
