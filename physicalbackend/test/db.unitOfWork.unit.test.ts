// Stage 4B unit tests: UnitOfWork and LockingAuditStore against a scripted fake database. No PostgreSQL needed.
// They prove the ORDER of statements and the decisions taken after each outcome. Real SQL behavior is in test/pg.unitOfWork.test.ts.
import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { AuditConflictError, AuditError, AuditLog, canonicalJson, type AuditRecord } from '../src/lib/audit.ts';
import { AUDIT_LOCK_KEY, AuditLockError, LockingAuditStore } from '../src/db/auditLock.ts';
import { commitRejectionKeepsConnection, TxAuditMismatchError, TxAuditRequiredError, TxClosedError, TxDatabaseError, TxStatementError, UnitOfWork, WritesStoppedError, assertAllowedStatement, sanitizeDbError, type Tx } from '../src/db/unitOfWork.ts';
import type { SqlClient, SqlPool, SqlResult } from '../src/db/pgTypes.ts';
import { inspect } from 'node:util';
import { formatLogLine } from '../src/lib/log.ts';

const SECRET = randomBytes(36).toString('base64url');
const res = (rows: Array<Record<string, unknown>> = []): SqlResult => ({ rows, rowCount: rows.length });

// A scripted database. It keeps a committed audit chain and the records of the open transaction.
class FakePool implements SqlPool {
  committed: AuditRecord[] = [];
  pending: AuditRecord[] = [];
  log: string[] = [];
  released: boolean[] = [];
  events: string[] = []; // 'end: <sql>' when a statement finishes (success or failure), 'release' when the connection goes back
  connections = 0;
  failOn: ((sql: string) => Error | null) | null = null;
  countOverride: number | null = null;
  delays: Array<[RegExp, number]> = [];
  inTx = false;

  async query(): Promise<SqlResult> {
    throw new Error('the pool itself must not run queries in these tests');
  }
  async connect(): Promise<SqlClient> {
    this.connections++;
    return {
      query: (text, values) => this.#run(text, values),
      release: (d) => {
        this.events.push('release');
        this.released.push(Boolean(d));
      },
    };
  }
  async end(): Promise<void> {}

  async #run(text: string, values?: unknown[]): Promise<SqlResult> {
    try {
      return await this.#exec(text, values);
    } finally {
      this.events.push(`end: ${text.trim()}`);
    }
  }

  async #exec(text: string, values?: unknown[]): Promise<SqlResult> {
    const t = text.trim();
    this.log.push(t);
    this.events.push(`start: ${t}`);
    const wait = this.delays.find(([re]) => re.test(t))?.[1];
    if (wait) await new Promise((r) => setTimeout(r, wait));
    const bad = this.failOn?.(t);
    if (bad) throw bad;
    if (t.startsWith('BEGIN')) {
      this.inTx = true;
      this.pending = [];
      return res();
    }
    if (t === 'COMMIT') {
      this.committed.push(...this.pending);
      this.pending = [];
      this.inTx = false;
      return res();
    }
    if (t === 'ROLLBACK') {
      this.pending = [];
      this.inTx = false;
      return res();
    }
    if (t.startsWith('SELECT pg_advisory_xact_lock')) return res([{ pg_advisory_xact_lock: '' }]);
    if (t.includes('FROM physical_audit WHERE chain_id') && t.includes('ORDER BY seq DESC')) {
      const last = [...this.committed, ...this.pending].at(-1);
      return res(last ? [toRow(last)] : []);
    }
    if (t.includes('FROM physical_audit WHERE chain_id') && t.includes('ORDER BY seq ASC')) {
      const from = Number((values as string[])[1]);
      return res([...this.committed, ...this.pending].filter((r) => r.seq >= from).map(toRow));
    }
    if (t.startsWith('INSERT INTO physical_audit')) {
      const v = values as string[];
      this.pending.push({
        seq: Number(v[1]), at: v[2]!, actorId: v[3]!, action: v[4]!, sessionId: (v[5] as string | null) ?? null, roundId: (v[6] as string | null) ?? null,
        payload: JSON.parse(v[7]!), prevHash: v[8]!, hash: v[9]!,
      });
      return res();
    }
    if (t.startsWith('SELECT count(*)::int AS n FROM physical_audit WHERE xmin')) return res([{ n: this.countOverride ?? this.pending.length }]);
    return res(); // business statements
  }
}

function toRow(r: AuditRecord): Record<string, unknown> {
  return { seq: String(r.seq), at: r.at, actor_id: r.actorId, action: r.action, session_id: r.sessionId, round_id: r.roundId, payload: canonicalJson(r.payload), prev_hash: r.prevHash, hash: r.hash };
}

const uow = (pool: FakePool) => new UnitOfWork({ pool, auditSecret: SECRET });
const entry = (action = 'cartela.registered') => ({ actorId: 'op-1', action, payload: { n: 1 } });
const sqlOnly = (pool: FakePool) => pool.log.filter((l) => !l.startsWith('BEGIN') && l !== 'COMMIT' && l !== 'ROLLBACK');

describe('UnitOfWork: successful transaction', () => {
  test('statement order: begin read committed, business, lock, head, insert, own-record check, commit', async () => {
    const pool = new FakePool();
    const out = await uow(pool).run(async (tx) => {
      await tx.query('INSERT INTO physical_cartelas (number) VALUES ($1)', [1]);
      await tx.audit.append(entry());
      return 'done';
    });
    assert.equal(out, 'done');
    assert.equal(pool.log[0], 'BEGIN ISOLATION LEVEL READ COMMITTED');
    assert.match(pool.log[1]!, /^INSERT INTO physical_cartelas/);
    assert.match(pool.log[2]!, /^SELECT pg_advisory_xact_lock\(\$1::int, \$2::int\)/);
    assert.match(pool.log[3]!, /FROM physical_audit WHERE chain_id.*ORDER BY seq DESC/s);
    assert.match(pool.log[4]!, /^INSERT INTO physical_audit/);
    assert.match(pool.log[5]!, /xmin = pg_current_xact_id\(\)::xid/);
    assert.equal(pool.log[6], 'COMMIT');
    assert.equal(pool.log.length, 7);
    assert.equal(pool.committed.length, 1);
    assert.deepEqual(pool.released, [false]);
  });

  test('the lock is taken once per transaction and always before the first read of the head', async () => {
    const pool = new FakePool();
    await uow(pool).run(async (tx) => {
      await tx.audit.append(entry());
      await tx.audit.append(entry('round.created'));
      await tx.audit.append(entry('round.paused'));
    });
    const lockAt = pool.log.findIndex((l) => l.startsWith('SELECT pg_advisory_xact_lock'));
    const firstHead = pool.log.findIndex((l) => l.includes('FROM physical_audit WHERE chain_id'));
    assert.ok(lockAt >= 0 && firstHead > lockAt, 'lock must come before the head read');
    assert.equal(pool.log.filter((l) => l.startsWith('SELECT pg_advisory_xact_lock')).length, 1);
    assert.deepEqual(pool.committed.map((r) => r.seq), [1, 2, 3]);
  });

  test('the lock uses the audit key pair, which differs from the migration key', () => {
    assert.deepEqual([...AUDIT_LOCK_KEY], [1885895027, 1635018868]);
    assert.notDeepEqual([...AUDIT_LOCK_KEY], [1885895027, 1835624306]);
    for (const k of AUDIT_LOCK_KEY) assert.ok(Number.isInteger(k) && k > 0 && k < 2 ** 31);
  });

  test('records chain on the committed head and verify inside the transaction', async () => {
    const pool = new FakePool();
    await uow(pool).run(async (tx) => { await tx.audit.append(entry()); });
    await uow(pool).run(async (tx) => {
      await tx.audit.append(entry('round.created'));
      const v = await tx.audit.verify();
      assert.equal(v.ok, true);
      if (v.ok) assert.equal(v.count, 2);
    });
    assert.deepEqual(pool.committed.map((r) => r.seq), [1, 2]);
    assert.equal(pool.committed[1]!.prevHash, pool.committed[0]!.hash);
  });

  test('no statement ever mentions a savepoint', async () => {
    const pool = new FakePool();
    await uow(pool).run(async (tx) => { await tx.query('SELECT 1'); await tx.audit.append(entry()); });
    assert.ok(!pool.log.some((l) => /savepoint/i.test(l)));
  });

  test('tx exposes query and audit only, never the connection', async () => {
    await uow(new FakePool()).run(async (tx) => {
      assert.deepEqual(Object.keys(tx).sort(), ['audit', 'query']);
      assert.deepEqual(Object.keys(tx.audit).sort(), ['append', 'verify']);
      await tx.audit.append(entry());
    });
  });
});

describe('UnitOfWork: failure and cleanup', () => {
  test('an error in the callback rolls back, discards the audit record and releases the connection', async () => {
    const pool = new FakePool();
    await assert.rejects(
      uow(pool).run(async (tx) => {
        await tx.audit.append(entry());
        throw new Error('business rule failed');
      }),
      /business rule failed/,
    );
    assert.equal(pool.log.at(-1), 'ROLLBACK');
    assert.ok(!pool.log.includes('COMMIT'));
    assert.equal(pool.committed.length, 0);
    assert.deepEqual(pool.released, [false]);
  });

  test('a connection whose ROLLBACK fails is destroyed, and the original error is kept', async () => {
    const pool = new FakePool();
    pool.failOn = (s) => (s === 'ROLLBACK' ? new Error('rollback failed') : null);
    await assert.rejects(uow(pool).run(async () => { throw new Error('first error'); }), /first error/);
    assert.deepEqual(pool.released, [true]);
  });

  test('a failed BEGIN destroys the connection', async () => {
    const pool = new FakePool();
    pool.failOn = (s) => (s.startsWith('BEGIN') ? new Error('begin failed') : null);
    await assert.rejects(uow(pool).run(async () => 1), /begin failed/);
    assert.deepEqual(pool.released, [true]);
  });

  describe('COMMIT failure classification', () => {
    const sqlstate = (code: string | undefined, msg: string) => Object.assign(new Error(msg), code === undefined ? {} : { code });
    async function commitFails(err: Error, rollbackFails = false) {
      const pool = new FakePool();
      pool.failOn = (s) => (s === 'COMMIT' ? err : rollbackFails && s === 'ROLLBACK' ? new Error('rollback also failed') : null);
      let thrown: unknown = null;
      try {
        await uow(pool).run(async (tx) => { await tx.audit.append(entry()); });
      } catch (e) {
        thrown = e;
      }
      return { pool, thrown };
    }

    test('deferred constraint rejection (23514): the original error is thrown, nothing committed, the connection is reused', async () => {
      const err = sqlstate('23514', 'deferred check failed');
      const { pool, thrown } = await commitFails(err);
      assert.equal(thrown, err);
      assert.deepEqual(pool.released, [false]);
      assert.equal(pool.committed.length, 0);
      assert.equal(pool.log.at(-1), 'ROLLBACK');
    });

    for (const [code, what] of [['23505', 'unique violation'], ['23503', 'foreign key violation'], ['40001', 'serialization failure'], ['40P01', 'deadlock detected'], ['P0001', 'trigger raise']] as const) {
      test(`${what} (${code}) at COMMIT keeps the connection`, async () => {
        const { pool } = await commitFails(sqlstate(code, what));
        assert.deepEqual(pool.released, [false]);
      });
    }

    for (const [code, what] of [
      ['08006', 'connection failure'],
      ['08003', 'connection does not exist'],
      ['08001', 'unable to establish connection'],
      ['57P01', 'terminating connection due to administrator command'],
      ['57P02', 'crash shutdown'],
      ['57P03', 'cannot connect now'],
      ['40003', 'statement completion unknown'],
      ['53300', 'too many connections'],
      ['58030', 'I/O error'],
      ['XX000', 'internal error'],
      ['25P02', 'in failed sql transaction'],
      ['ZZZZZ', 'a code nobody knows'],
    ] as const) {
      test(`${what} (${code}) at COMMIT destroys the connection and keeps the original error`, async () => {
        const err = sqlstate(code, what);
        const { pool, thrown } = await commitFails(err);
        assert.equal(thrown, err);
        assert.deepEqual(pool.released, [true]);
        assert.equal(pool.committed.length, 0);
      });
    }

    test('server shutdown at COMMIT with a ROLLBACK that also fails: the COMMIT error is still the one thrown, connection destroyed', async () => {
      const err = sqlstate('57P01', 'terminating connection due to administrator command');
      const { pool, thrown } = await commitFails(err, true);
      assert.equal(thrown, err);
      assert.deepEqual(pool.released, [true]);
    });

    test('unknown COMMIT outcome (transport error without a SQLSTATE, or a non-error value) destroys the connection', async () => {
      for (const err of [sqlstate(undefined, 'Connection terminated unexpectedly'), sqlstate('ECONNRESET', 'read ECONNRESET'), sqlstate('', 'empty code'), sqlstate('2351', 'short code'), sqlstate('235144', 'long code')]) {
        const { pool, thrown } = await commitFails(err);
        assert.equal(thrown, err);
        assert.deepEqual(pool.released, [true], String((err as { code?: string }).code));
      }
    });

    test('commitRejectionKeepsConnection: non-objects and missing codes are never safe', () => {
      for (const v of [null, undefined, 'text', 42, {}, { code: 23514 }, { code: null }]) assert.equal(commitRejectionKeepsConnection(v), false);
      assert.equal(commitRejectionKeepsConnection({ code: '23514' }), true);
    });

    test('a COMMIT that succeeds releases without destroying', async () => {
      const pool = new FakePool();
      await uow(pool).run(async (tx) => { await tx.audit.append(entry()); });
      assert.deepEqual(pool.released, [false]);
    });
  });

  test('a transaction with no audit record is rolled back', async () => {
    const pool = new FakePool();
    await assert.rejects(uow(pool).run(async (tx) => { await tx.query('INSERT INTO physical_cartelas (number) VALUES ($1)', [1]); }), TxAuditRequiredError);
    assert.ok(!pool.log.includes('COMMIT'));
    assert.equal(pool.log.at(-1), 'ROLLBACK');
  });

  test('there is no way to switch the audit requirement off: run takes the callback only, and the source has no such option', async () => {
    assert.equal(UnitOfWork.prototype.run.length, 1);
    const src = readFileSync(new URL('../src/db/unitOfWork.ts', import.meta.url), 'utf8');
    assert.ok(!/allowNoAudit|RunOptions/.test(src));
    const pool = new FakePool();
    // A second argument is ignored: the transaction is still rolled back without an audit record.
    const run = uow(pool).run as unknown as (fn: (tx: Tx) => Promise<void>, extra: unknown) => Promise<void>;
    await assert.rejects(run.call(uow(pool), async (tx) => { await tx.query('SELECT 1'); }, { allowNoAudit: true }), TxAuditRequiredError);
    assert.ok(!pool.log.includes('COMMIT'));
  });

  test('an invalid audit record rolls back even when the callback catches the error', async () => {
    const pool = new FakePool();
    await assert.rejects(
      uow(pool).run(async (tx) => {
        await tx.query('INSERT INTO physical_cartelas (number) VALUES ($1)', [1]);
        await tx.audit.append({ actorId: 'op-1', action: 'NOT A VALID ACTION' }).catch(() => undefined); // swallowed
        await tx.audit.append(entry()); // a later good record must not rescue the transaction
      }),
      AuditError,
    );
    assert.ok(!pool.log.includes('COMMIT'));
    assert.equal(pool.committed.length, 0);
  });

  test('a rejected tx.audit.verify() the callback caught still rolls back: no COMMIT, and the original error reaches the caller', async () => {
    const pool = new FakePool();
    const boom = new Error('verify read failed');
    pool.failOn = (s) => (s.includes('FROM physical_audit WHERE chain_id') && s.includes('ORDER BY seq ASC') ? boom : null);
    let caught: unknown = null;
    let thrown: unknown = null;
    try {
      await uow(pool).run(async (tx) => {
        await tx.audit.append(entry());
        try {
          await tx.audit.verify();
        } catch (err) {
          caught = err; // the callback swallows it
        }
      });
    } catch (err) {
      thrown = err;
    }
    assert.equal(caught, boom);
    assert.equal(thrown, boom, 'the original verification error must reach the caller');
    assert.ok(!pool.log.includes('COMMIT'), 'COMMIT ran after a failed verification');
    assert.equal(pool.log.at(-1), 'ROLLBACK');
    assert.equal(pool.committed.length, 0);
    assert.deepEqual(pool.released, [false]);
  });

  test('a rejected tx.audit.verify() that the callback did not await still rolls back before COMMIT', async () => {
    const pool = new FakePool();
    pool.delays = [[/ORDER BY seq ASC/, 30]];
    pool.failOn = (s) => (s.includes('ORDER BY seq ASC') ? new Error('late verify failure') : null);
    await assert.rejects(
      uow(pool).run(async (tx) => {
        await tx.audit.append(entry());
        void tx.audit.verify().catch(() => undefined);
      }),
      /late verify failure/,
    );
    assert.ok(!pool.log.includes('COMMIT'));
  });

  test('a failed statement the callback swallowed still rolls back, with the original error', async () => {
    const pool = new FakePool();
    pool.failOn = (s) => (s.startsWith('INSERT INTO physical_cartelas') ? Object.assign(new Error('duplicate key'), { code: '23505' }) : null);
    await assert.rejects(
      uow(pool).run(async (tx) => {
        await tx.query('INSERT INTO physical_cartelas (number) VALUES ($1)', [1]).catch(() => undefined);
        await tx.audit.append(entry());
      }),
      (e: unknown) => (e as { code?: string }).code === '23505',
    );
    assert.ok(!pool.log.includes('COMMIT'));
  });

  test('work the callback started but did not wait for is awaited, and its failure rolls back', async () => {
    const pool = new FakePool();
    pool.failOn = (s) => (s.startsWith('UPDATE') ? new Error('late failure') : null);
    await assert.rejects(
      uow(pool).run(async (tx) => {
        void tx.query('UPDATE physical_rounds SET version = 1').catch(() => undefined);
        await tx.audit.append(entry());
      }),
      /late failure/,
    );
    assert.ok(!pool.log.includes('COMMIT'));
  });

  test('a query started after the callback returned, while COMMIT is still running, is refused', async () => {
    const pool = new FakePool();
    pool.delays = [[/^COMMIT$/, 60]];
    let late: unknown = null;
    await uow(pool).run(async (tx) => {
      await tx.audit.append(entry());
      setTimeout(() => {
        late = tx.query('SELECT 1').then(() => 'ran', (e: unknown) => e);
      }, 20);
    });
    assert.ok((await (late as Promise<unknown>)) instanceof TxClosedError);
    assert.ok(!pool.log.includes('SELECT 1'), 'the late statement reached the database');
  });

  test('a slow query the callback did not wait for finishes before COMMIT, and its failure rolls back', async () => {
    const pool = new FakePool();
    pool.delays = [[/^UPDATE/, 40]];
    pool.failOn = (s) => (s.startsWith('UPDATE') ? new Error('slow failure') : null);
    await assert.rejects(
      uow(pool).run(async (tx) => {
        await tx.audit.append(entry());
        void tx.query('UPDATE physical_rounds SET version = 1').catch(() => undefined); // not awaited, returns at once
      }),
      /slow failure/,
    );
    assert.ok(!pool.log.includes('COMMIT'));
  });

  describe('pending operations finish before ROLLBACK and before the connection is released', () => {
    const idx = (pool: FakePool, e: string) => pool.events.indexOf(e);

    test('callback throws while an unawaited query is running: the query ends first, then ROLLBACK, then release', async () => {
      const pool = new FakePool();
      pool.delays = [[/^UPDATE/, 40]];
      await assert.rejects(
        uow(pool).run(async (tx) => {
          void tx.query('UPDATE physical_rounds SET version = 1').catch(() => undefined);
          throw new Error('callback failed');
        }),
        /callback failed/,
      );
      const upd = idx(pool, 'end: UPDATE physical_rounds SET version = 1');
      assert.ok(upd >= 0);
      assert.ok(upd < idx(pool, 'start: ROLLBACK'), 'ROLLBACK started while the query was still running');
      assert.ok(idx(pool, 'end: ROLLBACK') < idx(pool, 'release'));
      assert.deepEqual(pool.released, [false]);
    });

    test('callback rejects (not a sync throw) while an unawaited audit append is running', async () => {
      const pool = new FakePool();
      pool.delays = [[/^SELECT pg_advisory_xact_lock/, 40]];
      await assert.rejects(
        uow(pool).run(async (tx) => {
          void tx.audit.append(entry()).catch(() => undefined);
          await Promise.reject(new Error('rejected'));
        }),
        /rejected/,
      );
      const insertEnd = pool.events.findIndex((e) => e.startsWith('end: INSERT INTO physical_audit'));
      assert.ok(insertEnd >= 0, 'the append did not run to the end');
      assert.ok(insertEnd < idx(pool, 'start: ROLLBACK'), 'ROLLBACK started while the audit append was running');
      assert.ok(idx(pool, 'end: ROLLBACK') < idx(pool, 'release'));
      assert.equal(pool.pending.length, 0);
      assert.equal(pool.committed.length, 0);
    });

    test('callback throws synchronously (not async) with an operation running', async () => {
      const pool = new FakePool();
      pool.delays = [[/^SELECT 2/, 40]];
      const fn = ((tx: Tx) => {
        void tx.query('SELECT 2').catch(() => undefined);
        throw new Error('sync throw');
      }) as unknown as (tx: Tx) => Promise<void>;
      await assert.rejects(uow(pool).run(fn), /sync throw/);
      assert.ok(idx(pool, 'end: SELECT 2') < idx(pool, 'start: ROLLBACK'));
      assert.ok(idx(pool, 'end: ROLLBACK') < idx(pool, 'release'));
    });

    test('callback succeeds with an unawaited audit append: the append finishes and is part of the commit', async () => {
      const pool = new FakePool();
      pool.delays = [[/^SELECT pg_advisory_xact_lock/, 30]];
      await uow(pool).run(async (tx) => {
        void tx.audit.append(entry()).catch(() => undefined);
      });
      assert.equal(pool.committed.length, 1);
      assert.ok(pool.events.findIndex((e) => e.startsWith('end: INSERT INTO physical_audit')) < idx(pool, 'start: COMMIT'));
    });

    test('a query that fails after the callback threw does not replace the callback error, and still ends before ROLLBACK', async () => {
      const pool = new FakePool();
      pool.delays = [[/^UPDATE/, 30]];
      pool.failOn = (sql) => (sql.startsWith('UPDATE') ? new Error('late db failure') : null);
      await assert.rejects(
        uow(pool).run(async (tx) => {
          void tx.query('UPDATE physical_rounds SET version = 1').catch(() => undefined);
          throw new Error('first error');
        }),
        /first error/,
      );
      assert.ok(idx(pool, 'end: UPDATE physical_rounds SET version = 1') < idx(pool, 'start: ROLLBACK'));
    });

    test('several operations of different kinds are all finished before release', async () => {
      const pool = new FakePool();
      pool.delays = [[/^SELECT 3/, 50], [/^SELECT 4/, 20], [/^SELECT pg_advisory_xact_lock/, 35]];
      await assert.rejects(
        uow(pool).run(async (tx) => {
          void tx.query('SELECT 3').catch(() => undefined);
          void tx.query('SELECT 4').catch(() => undefined);
          void tx.audit.append(entry()).catch(() => undefined);
          void tx.audit.verify().catch(() => undefined);
          throw new Error('stop');
        }),
        /stop/,
      );
      const rel = idx(pool, 'release');
      for (const e of ['end: SELECT 3', 'end: SELECT 4', 'end: ROLLBACK']) assert.ok(idx(pool, e) >= 0 && idx(pool, e) < rel, e);
      assert.ok(pool.events.findIndex((e) => e.startsWith('end: INSERT INTO physical_audit')) < idx(pool, 'start: ROLLBACK'));
    });
  });

  test('audit records that do not match the records stamped with this transaction cause rollback', async () => {
    const pool = new FakePool();
    pool.countOverride = 0; // what a savepoint (different xmin) or a hand written insert would look like
    await assert.rejects(uow(pool).run(async (tx) => { await tx.audit.append(entry()); }), TxAuditMismatchError);
    assert.ok(!pool.log.includes('COMMIT'));
    const pool2 = new FakePool();
    pool2.countOverride = 2;
    await assert.rejects(uow(pool2).run(async (tx) => { await tx.audit.append(entry()); }), TxAuditMismatchError);
  });

  test('tx stops working when the transaction ends, so a kept reference cannot reach a pooled connection', async () => {
    const pool = new FakePool();
    let kept: Tx | null = null;
    await uow(pool).run(async (tx) => { kept = tx; await tx.audit.append(entry()); });
    await assert.rejects((kept as unknown as Tx).query('SELECT 1'), TxClosedError);
    await assert.rejects((kept as unknown as Tx).audit.append(entry()), TxClosedError);
    await assert.rejects((kept as unknown as Tx).audit.verify(), TxClosedError);
    let keptFailed: Tx | null = null;
    await assert.rejects(uow(pool).run(async (tx) => { keptFailed = tx; throw new Error('x'); }), /x/);
    await assert.rejects((keptFailed as unknown as Tx).query('SELECT 1'), TxClosedError);
  });

  test('every connection taken is released, after success and after each kind of failure', async () => {
    const pool = new FakePool();
    await uow(pool).run(async (tx) => { await tx.audit.append(entry()); });
    await uow(pool).run(async () => { throw new Error('a'); }).catch(() => undefined);
    await uow(pool).run(async () => 1).catch(() => undefined); // no audit
    pool.countOverride = 9;
    await uow(pool).run(async (tx) => { await tx.audit.append(entry()); }).catch(() => undefined); // mismatch
    assert.equal(pool.released.length, pool.connections);
    assert.equal(pool.connections, 4);
  });

  test('a bad audit secret is refused when the UnitOfWork is built', () => {
    assert.throws(() => new UnitOfWork({ pool: new FakePool(), auditSecret: 'short' }), AuditError);
  });
});

describe('statement guard', () => {
  const refused = [
    'SAVEPOINT s1', 'RELEASE SAVEPOINT s1', 'ROLLBACK TO SAVEPOINT s1', 'ROLLBACK', 'COMMIT', 'BEGIN', 'START TRANSACTION', 'END', 'ABORT',
    'SET TRANSACTION ISOLATION LEVEL SERIALIZABLE', 'SET LOCAL lock_timeout = 0', 'SET CONSTRAINTS ALL IMMEDIATE', 'RESET ALL',
    'ALTER TABLE physical_rounds DISABLE TRIGGER USER', 'DROP TABLE physical_rounds', 'TRUNCATE physical_rounds', 'CREATE TABLE physical_x (a int)',
    'PREPARE TRANSACTION \'x\'', 'LOCK TABLE physical_rounds', 'DO $$ BEGIN END $$', 'CALL p()',
    'SELECT 1; SELECT 2', 'SELECT 1; SAVEPOINT s', 'UPDATE physical_rounds SET version = 1; COMMIT',
    'INSERT INTO physical_audit (seq) VALUES (1)', 'UPDATE physical_audit SET hash = \'x\'', 'DELETE FROM physical_audit',
    'WITH x AS (INSERT INTO physical_audit (seq) VALUES (1) RETURNING 1) SELECT * FROM x',
    'WITH s AS (SELECT 1) SELECT * FROM s WHERE x = \'SAVEPOINT\'',
    '', '   ', '-- comment\nSELECT 1', '/* c */ SELECT 1',
  ];
  for (const sql of refused) {
    test(`refused: ${JSON.stringify(sql).slice(0, 60)}`, () => {
      assert.throws(() => assertAllowedStatement(sql), TxStatementError);
    });
  }
  const allowed = [
    'SELECT 1', 'select state from physical_rounds where id = $1', 'SELECT * FROM physical_audit WHERE seq > $1', 'INSERT INTO physical_cartelas (number) VALUES ($1)',
    'UPDATE physical_rounds SET version = version + 1 WHERE id = $1', 'DELETE FROM physical_cartelas WHERE number = $1', 'SHOW transaction_isolation',
    'WITH x AS (SELECT 1) SELECT * FROM x', 'SELECT 1;', 'SELECT id FROM physical_rounds WHERE id = $1 FOR UPDATE NOWAIT',
  ];
  for (const sql of allowed) {
    test(`allowed: ${sql.slice(0, 60)}`, () => assert.doesNotThrow(() => assertAllowedStatement(sql)));
  }
  test('a refused statement fails the transaction even when the callback catches the refusal', async () => {
    const pool = new FakePool();
    await assert.rejects(
      uow(pool).run(async (tx) => {
        await tx.query('SAVEPOINT s1').catch(() => undefined);
        await tx.audit.append(entry());
      }),
      TxStatementError,
    );
    assert.ok(!pool.log.some((l) => /savepoint/i.test(l)), 'the statement must never reach the database');
    assert.ok(!pool.log.includes('COMMIT'));
  });
});

describe('LockingAuditStore', () => {
  const rec = (seq: number): AuditRecord => ({ seq, at: '2026-11-14T10:00:00.000Z', actorId: 'op-1', action: 'sale.created', sessionId: null, roundId: null, payload: {}, prevHash: 'a'.repeat(64), hash: 'b'.repeat(64) });

  function db(over: { onInsert?: () => Error | null } = {}) {
    const log: string[] = [];
    return {
      log,
      q: {
        async query(text: string): Promise<SqlResult> {
          log.push(text.trim().split('\n')[0]!.slice(0, 40));
          if (text.includes('INSERT INTO physical_audit')) {
            const e = over.onInsert?.();
            if (e) throw e;
          }
          return res();
        },
      },
    };
  }

  test('append before the head was read is refused, with no statement sent', async () => {
    const d = db();
    const store = new LockingAuditStore(d.q);
    await assert.rejects(store.append(rec(1)), AuditLockError);
    assert.equal(d.log.length, 0);
  });

  test('last() locks first; two concurrent last() calls take the lock once', async () => {
    const d = db();
    const store = new LockingAuditStore(d.q);
    assert.equal(store.lockHeld, false);
    await Promise.all([store.last(), store.last()]);
    assert.equal(store.lockHeld, true);
    assert.equal(d.log.filter((l) => l.startsWith('SELECT pg_advisory_xact_lock')).length, 1);
    assert.ok(d.log[0]!.startsWith('SELECT pg_advisory_xact_lock'));
  });

  test('readFrom does not take the lock', async () => {
    const d = db();
    const store = new LockingAuditStore(d.q);
    await store.readFrom(1, 10);
    assert.ok(!d.log.some((l) => l.includes('advisory')));
    assert.equal(store.lockHeld, false);
  });

  test('a unique violation under the lock becomes an AuditLockError, never a retry', async () => {
    const d = db({ onInsert: () => Object.assign(new Error('dup'), { code: '23505' }) });
    const store = new LockingAuditStore(d.q);
    await store.last();
    await assert.rejects(store.append(rec(1)), AuditLockError);
    const log = new AuditLog(new LockingAuditStore(db({ onInsert: () => Object.assign(new Error('dup'), { code: '23505' }) }).q), SECRET);
    const started = Date.now();
    await assert.rejects(log.append({ actorId: 'op-1', action: 'sale.created' }), AuditLockError);
    assert.ok(Date.now() - started < 500, 'must fail at once, not retry 40 times');
  });

  test('other insert errors pass through unchanged', async () => {
    const d = db({ onInsert: () => new Error('disk full') });
    const store = new LockingAuditStore(d.q);
    await store.last();
    await assert.rejects(store.append(rec(1)), /disk full/);
    void AuditConflictError;
  });
});

describe('source scan', () => {
  const files = ['src/db/unitOfWork.ts', 'src/db/auditLock.ts'].map((f) => ({ f, text: readFileSync(new URL(`../${f}`, import.meta.url), 'utf8') }));
  test('no MongoDB, no driver import, no environment access, no raw connection export', () => {
    for (const { f, text } of files) {
      assert.ok(!/mongo/i.test(text.replace(/\/\/.*$/gm, '')), `${f} mentions MongoDB`);
      assert.ok(!/from ['"]pg['"]/.test(text), `${f} imports pg`);
      assert.ok(!/process\.env/.test(text), `${f} reads the environment`);
    }
  });
  test('the word savepoint appears only in the guard and its messages', () => {
    const u = files.find((x) => x.f.endsWith('unitOfWork.ts'))!;
    const code = u.text.replace(/\/\/.*$/gm, '');
    const hits = (code.match(/savepoint/gi) ?? []).length;
    assert.ok(hits >= 1 && hits <= 4, `unexpected number of savepoint mentions: ${hits}`);
    assert.ok(!/query\(\s*['"`][^'"`]*SAVEPOINT/i.test(code), 'a SAVEPOINT statement is sent');
  });
  test('only one AuditLog is built per transaction and the store is the locking one', () => {
    const u = files.find((x) => x.f.endsWith('unitOfWork.ts'))!;
    assert.equal((u.text.match(/new LockingAuditStore\(client\)/g) ?? []).length, 1);
    assert.ok(!/new PostgresAuditStore\(/.test(u.text));
  });
});

describe('UnitOfWork: database errors never leave raw (hidden order and salt)', () => {
  const SALT = 'cd'.repeat(32);
  const ORDER = Array.from({ length: 75 }, (_, i) => ((i * 7) % 75) + 1).join(',');
  // The shape node-postgres gives a CHECK failure on physical_rounds: the failing row, order and salt included, is in detail.
  const pgError = (code = '23514', message = 'new row for relation "physical_rounds" violates check constraint "physical_rounds_order_ck"') =>
    Object.assign(new Error(message), {
      length: 512, severity: 'ERROR', code, schema: 'pb_test', table: 'physical_rounds', column: undefined, dataType: undefined, constraint: 'physical_rounds_order_ck',
      detail: `Failing row contains (r1, 7, drawing, auto, {${ORDER}}, ${SALT}).`, hint: `try ${SALT}`, where: `SQL statement with ${SALT}`,
      internalQuery: `UPDATE physical_rounds SET order_salt = '${SALT}'`, internalPosition: '12', position: '3', file: 'execMain.c', line: '2000', routine: 'ExecConstraints',
      cause: { salt: SALT, order: ORDER },
    });
  const leaksNothing = (e: unknown) => {
    for (const shown of [JSON.stringify(e), inspect(e, { depth: 10, showHidden: true }), String(e), (e as Error).stack ?? '', formatLogLine('error', 'command failed', { error: e })]) {
      assert.ok(!shown.includes(SALT), `salt in: ${shown}`);
      assert.ok(!shown.includes(ORDER), `order in: ${shown}`);
    }
  };
  const isClean = (e: unknown, code = '23514') => {
    assert.ok(e instanceof TxDatabaseError, String(e));
    assert.deepEqual([e.code, e.severity, e.schema, e.table, e.constraint, e.column, e.dataType], [code, 'ERROR', 'pb_test', 'physical_rounds', 'physical_rounds_order_ck', null, null]);
    for (const k of ['detail', 'hint', 'where', 'internalQuery', 'internalPosition', 'position', 'file', 'line', 'routine', 'cause', 'length']) assert.equal(k in e, false, k);
    leaksNothing(e);
    return true;
  };
  const failingUpdate = (err: Error = pgError()) => {
    const pool = new FakePool();
    pool.failOn = (s) => (s.startsWith('UPDATE physical_rounds') ? err : null);
    return pool;
  };
  const UPDATE = 'UPDATE physical_rounds SET order_salt = $1 WHERE id = $2';

  test('sanitizeDbError: keeps SQLSTATE, severity, names and the server message; drops every value-bearing field', () => {
    const raw = pgError();
    assert.ok(JSON.stringify(raw).includes(SALT), 'control: the raw error does carry the salt');
    const clean = sanitizeDbError(raw);
    isClean(clean);
    assert.equal((clean as Error).message, raw.message);
    assert.equal(sanitizeDbError(clean), clean, 'idempotent');
  });

  test('sanitizeDbError: our own errors and transport errors pass through unchanged (same object)', () => {
    for (const e of [new TxStatementError('x'), new TxAuditRequiredError(), Object.assign(new Error('read ECONNRESET'), { code: 'ECONNRESET' }), Object.assign(new Error('deferred'), { code: '23514' }), 'text', null, 42]) {
      assert.equal(sanitizeDbError(e), e);
    }
  });

  test('sanitizeDbError: a data exception (class 22) message quotes the input, so it is replaced; odd field values are dropped', () => {
    const c = sanitizeDbError(Object.assign(pgError('22P02', `invalid input syntax for type uuid: "${SALT}"`), { table: `x${SALT}x${SALT}`, constraint: 'a;b', severity: 'error!' }));
    assert.ok(c instanceof TxDatabaseError);
    assert.equal(c.message, 'database error (SQLSTATE 22P02)');
    assert.deepEqual([c.table, c.constraint, c.severity], [null, null, null]);
    leaksNothing(c);
    const noSeverity = sanitizeDbError(Object.assign(new Error('m'), { code: '23505', detail: `Key (salt)=(${SALT}) already exists.` }));
    assert.ok(noSeverity instanceof TxDatabaseError, 'a detail field alone marks a database error');
    leaksNothing(noSeverity);
  });

  test('direct failure: the callback does not catch, run() throws a sanitized error; rolled back, connection reused', async () => {
    const pool = failingUpdate();
    let seen: unknown = null;
    await assert.rejects(uow(pool).run(async (tx) => {
      await tx.query(UPDATE, [SALT, 'r1']).catch((e: unknown) => { seen = e; throw e; });
      await tx.audit.append(entry());
    }), (e: unknown) => isClean(e));
    isClean(seen); // the callback itself only ever received the sanitized error
    assert.equal(pool.log.at(-1), 'ROLLBACK');
    assert.ok(!pool.log.includes('COMMIT'));
    assert.deepEqual(pool.released, [false]);
    assert.equal(pool.committed.length, 0);
  });

  test('callback-caught failure: the callback swallows the error and returns; run() still throws, sanitized; no COMMIT', async () => {
    const pool = failingUpdate();
    let caught: unknown = null;
    await assert.rejects(uow(pool).run(async (tx) => {
      try {
        await tx.query(UPDATE, [SALT, 'r1']);
      } catch (e) {
        caught = e; // swallowed
      }
      await tx.audit.append(entry());
      return 'looks fine';
    }), (e: unknown) => isClean(e));
    isClean(caught);
    assert.ok(!pool.log.includes('COMMIT'), 'a swallowed failure never commits');
    assert.equal(pool.log.at(-1), 'ROLLBACK');
    assert.deepEqual(pool.released, [false]);
    assert.equal(pool.committed.length, 0);
  });

  test('callback-caught failure ignored with .catch(() => undefined) on the statement: the remembered failure is sanitized, never raw', async () => {
    const pool = failingUpdate();
    await assert.rejects(uow(pool).run(async (tx) => {
      await tx.query(UPDATE, [SALT, 'r1']).catch(() => undefined);
      await tx.audit.append(entry());
    }), (e: unknown) => isClean(e));
  });

  test('a raw database error the callback throws itself (not from tx) is sanitized too', async () => {
    const pool = new FakePool();
    await assert.rejects(uow(pool).run(async () => { throw pgError(); }), (e: unknown) => isClean(e));
    assert.equal(pool.log.at(-1), 'ROLLBACK');
  });

  test('COMMIT failures are sanitized and the keep or destroy decision is unchanged', async () => {
    for (const [code, keeps] of [['23514', true], ['40P01', true], ['57P01', false], ['XX000', false]] as const) {
      const pool = new FakePool();
      pool.failOn = (s) => (s === 'COMMIT' ? pgError(code, `commit refused ${code}`) : null);
      await assert.rejects(uow(pool).run(async (tx) => { await tx.audit.append(entry()); }), (e: unknown) => isClean(e, code) && (e as Error).message === `commit refused ${code}`);
      assert.deepEqual(pool.released, [!keeps], code);
      assert.equal(pool.committed.length, 0);
    }
  });

  test('a failing audit append and a failing BEGIN are sanitized', async () => {
    const pool = new FakePool();
    pool.failOn = (s) => (s.startsWith('INSERT INTO physical_audit') ? pgError() : null);
    let seen: unknown = null;
    await assert.rejects(uow(pool).run(async (tx) => { await tx.audit.append(entry()).catch((e: unknown) => { seen = e; throw e; }); }), (e: unknown) => isClean(e));
    isClean(seen);
    const begin = new FakePool();
    begin.failOn = (s) => (s.startsWith('BEGIN') ? pgError('57P01', 'terminating connection') : null);
    await assert.rejects(uow(begin).run(async (tx) => { await tx.audit.append(entry()); }), (e: unknown) => isClean(e, '57P01'));
    assert.deepEqual(begin.released, [true], 'a connection that cannot begin is still destroyed');
  });

  test('a failed connection attempt is sanitized; a transport error passes through unchanged; nothing is released', async () => {
    class NoConnect extends FakePool {
      readonly err: Error;
      constructor(err: Error) {
        super();
        this.err = err;
      }
      override async connect(): Promise<SqlClient> {
        this.connections++;
        throw this.err;
      }
    }
    const fatal = new NoConnect(pgError('53300', 'sorry, too many clients already'));
    await assert.rejects(uow(fatal).run(async (tx) => { await tx.audit.append(entry()); }), (e: unknown) => isClean(e, '53300'));
    const transport = Object.assign(new Error('timeout exceeded when trying to connect'), { code: 'ETIMEDOUT' });
    const t = new NoConnect(transport);
    await assert.rejects(uow(t).run(async () => 'never'), (e: unknown) => e === transport);
    for (const p of [fatal, t]) {
      assert.equal(p.connections, 1);
      assert.deepEqual([p.released, p.log], [[], []], 'no statement, no release: there was no connection');
    }
  });
});

describe('UnitOfWork: the write gate (Stage 4G, instance lock lost)', () => {
  test('a closed gate refuses before any connection is taken', async () => {
    const pool = new FakePool();
    let ran = false;
    const u = new UnitOfWork({ pool, auditSecret: SECRET, writesAllowed: () => false });
    await assert.rejects(u.run(async () => void (ran = true)), (e: unknown) => e instanceof WritesStoppedError && e.code === 'writes_stopped');
    assert.equal(ran, false);
    assert.equal(pool.connections, 0);
    assert.deepEqual(pool.log, []);
  });

  test('a gate closed while the transaction runs rolls it back: no COMMIT, nothing committed, connection kept', async () => {
    const pool = new FakePool();
    let open = true;
    const u = new UnitOfWork({ pool, auditSecret: SECRET, writesAllowed: () => open });
    await assert.rejects(u.run(async (tx) => {
      await tx.query('INSERT INTO physical_cartelas (number) VALUES ($1)', [1]);
      await tx.audit.append(entry());
      open = false; // the heartbeat reports the loss here
    }), WritesStoppedError);
    assert.equal(pool.log.includes('COMMIT'), false);
    assert.equal(pool.log.at(-1), 'ROLLBACK');
    assert.equal(pool.committed.length, 0);
    assert.deepEqual(pool.released, [false]);
  });

  test('an open gate changes nothing, and no option means always open', async () => {
    for (const gated of [true, false]) {
      const pool = new FakePool();
      const runner = gated ? new UnitOfWork({ pool, auditSecret: SECRET, writesAllowed: () => true }) : uow(pool);
      await runner.run(async (tx) => void (await tx.audit.append(entry())));
      assert.equal(pool.committed.length, 1);
    }
  });
});
