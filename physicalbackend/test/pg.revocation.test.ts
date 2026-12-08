// B3 step 3: the revocation repository (src/db/revocationRepository.ts).
// Without a database (a fake pool): the lookup answers only on a well-formed result; a database error or a malformed result throws
// RevocationStoreError, never "not revoked"; nothing holds the fingerprint; a value that is not a fingerprint is refused before any
// query.
// Against a real PostgreSQL test database:
//   - lookup, fence and revoke; a second revoke of the same token, concurrent or later, writes nothing (AlreadyRevokedError);
//   - A3: a write that waited for a logout's exclusive lock sees the revocation in its second statement; the one-statement form
//     would not (why the fence is two statements);
//   - P1-P4: pruning removes only rows one hour past their token's exp, keeps rows without exp, skips locked rows without waiting;
//   - R-L: no fence lock outlives its transaction (COMMIT, ROLLBACK, a thrown callback, a killed connection).
import { describe, test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createHash, randomBytes } from 'node:crypto';
import {
  AlreadyRevokedError, FINGERPRINT_RE, PRUNE_LIMIT, RevocationInputError, RevocationRepository, RevocationStoreError, SQL, fence, revoke,
} from '../src/db/revocationRepository.ts';
import type { SqlPool, SqlQueryable, SqlResult } from '../src/db/pgTypes.ts';
import { TestDb, pgConfigured, pgTest } from './helpers/pgTestDb.ts';
import { USER, WriteRefused, fenceLocks, gate, logout, untilNoFenceLocks, untilWaiting, uow, write } from './helpers/revocationBarriers.ts';

const fp = () => createHash('sha256').update(randomBytes(32)).digest('hex');
const minutesAgo = (m: number) => new Date(Date.now() - m * 60_000);
const count = async (pool: SqlPool, sql: string, values: unknown[] = []) => Number((await pool.query(sql, values)).rows[0]?.['n']);
const revocations = (pool: SqlPool) => count(pool, 'SELECT count(*)::int AS n FROM physical_session_revocations');
const revokedAudits = (pool: SqlPool) => count(pool, `SELECT count(*)::int AS n FROM physical_audit WHERE action = 'session.revoked'`);

function fakeDb(answer: (text: string, values?: unknown[]) => Promise<unknown>): SqlQueryable & { calls: number } {
  const db = {
    calls: 0,
    query: async (text: string, values?: unknown[]) => {
      db.calls += 1;
      return (await answer(text, values)) as SqlResult;
    },
  };
  return db;
}

describe('revocation repository without a database', () => {
  test('no row is "not revoked", one row is "revoked"; only the full fingerprint is sent, with the approved statement', async () => {
    const t = fp();
    const seen: unknown[][] = [];
    const no = fakeDb(async (text, values) => (seen.push([text, values]), { rows: [], rowCount: 0 }));
    assert.equal(await new RevocationRepository(no).isRevoked(t), false);
    assert.deepEqual(seen, [[SQL.lookup, [t]]]);
    const yes = fakeDb(async () => ({ rows: [{ revoked: 1 }], rowCount: 1 }));
    assert.equal(await new RevocationRepository(yes).isRevoked(t), true);
  });

  test('a database error or a malformed result throws RevocationStoreError, never "not revoked"; no value leaks into it', async () => {
    const t = fp();
    const dbError = Object.assign(new Error(`connection terminated while reading ${t}`), { code: '57P01', detail: `Key (token_fp)=(${t})` });
    const cases: Array<() => Promise<unknown>> = [
      async () => { throw dbError; },
      async () => { throw Object.assign(new Error('canceling statement due to statement timeout'), { code: '57014' }); },
      async () => { throw new Error('timeout exceeded when trying to connect'); },
      async () => undefined,
      async () => null,
      async () => ({}),
      async () => ({ rows: null, rowCount: 0 }),
      async () => ({ rows: [], rowCount: 1 }),
      async () => ({ rows: [{ revoked: 1 }, { revoked: 1 }], rowCount: 2 }),
      async () => ({ rows: [{ revoked: 1 }], rowCount: 2 }),
      async () => ({ rows: [{ revoked: 0 }], rowCount: 1 }),
      async () => ({ rows: [{ something: 'else' }], rowCount: 1 }),
      async () => ({ rows: [null], rowCount: 1 }),
    ];
    for (const [i, answer] of cases.entries()) {
      const err = await new RevocationRepository(fakeDb(answer)).isRevoked(t).then(() => null, (e: unknown) => e);
      assert.ok(err instanceof RevocationStoreError, `case ${i}: ${String(err)}`);
      assert.ok(!JSON.stringify(err).includes(t) && !err.message.includes(t) && !String(err.stack).includes(t), `case ${i} leaks the fingerprint`);
      assert.equal((err as { cause?: unknown }).cause, undefined, `case ${i} keeps the driver error`);
    }
    const coded = await new RevocationRepository(fakeDb(async () => { throw dbError; })).isRevoked(t).then(() => null, (e: unknown) => e);
    assert.ok(coded instanceof RevocationStoreError);
    assert.equal(coded.code, '57P01', 'the SQLSTATE is kept, nothing else');
  });

  test('a value that is not a fingerprint is refused before any query', async () => {
    const db = fakeDb(async () => ({ rows: [], rowCount: 0 }));
    for (const bad of ['', 'abc', fp().toUpperCase(), fp() + '0', fp().slice(1), `${fp().slice(0, 63)}g`, ' ' + fp().slice(1), null, 42, undefined]) {
      await assert.rejects(new RevocationRepository(db).isRevoked(bad as string), RevocationInputError);
      await assert.rejects(fence(db, bad as string, 'shared'), RevocationInputError);
    }
    assert.equal(db.calls, 0);
    assert.ok(FINGERPRINT_RE.test(fp()));
  });

  test('the fence is two statements, the lock first; the lock key is computed in SQL from the same parameter', async () => {
    const t = fp();
    for (const mode of ['shared', 'exclusive'] as const) {
      const seen: unknown[][] = [];
      const db = fakeDb(async (text, values) => (seen.push([text, values]), text.startsWith('SELECT pg_') ? { rows: [{}], rowCount: 1 } : { rows: [], rowCount: 0 }));
      assert.equal(await fence(db, t, mode), 'not_revoked');
      assert.deepEqual(seen, [[mode === 'shared' ? SQL.lockShared : SQL.lockExclusive, [t]], [SQL.lookup, [t]]]);
    }
    assert.match(SQL.lockShared, /^SELECT pg_advisory_xact_lock_shared\(\('x' \|\| substr\(\$1::text, 1, 16\)\)::bit\(64\)::bigint\)$/);
    assert.match(SQL.lockExclusive, /^SELECT pg_advisory_xact_lock\(\('x' \|\| substr\(\$1::text, 1, 16\)\)::bit\(64\)::bigint\)$/);
    for (const s of Object.values(SQL)) assert.doesNotMatch(s, /pg_advisory_lock|pg_advisory_unlock|;/, 'transaction-level locks only, one statement each');
  });
});

let db: TestDb;
describe('revocation repository against a real PostgreSQL test database', () => {
  before(async () => {
    if (pgConfigured) db = await TestDb.open();
  });
  after(async () => {
    await db?.close();
  });

  pgTest('lookup, fence and revoke: one row, one session.revoked record with an empty payload, the identity user id', async () => {
    const f = await db.fresh();
    const repo = new RevocationRepository(f.pool);
    const t = fp();
    assert.equal(await repo.isRevoked(t), false);
    await write(f.pool, t);
    await logout(f.pool, { fp: t, userId: 'op-7' });
    assert.equal(await repo.isRevoked(t), true);
    await assert.rejects(write(f.pool, t), WriteRefused);
    const rows = (await f.pool.query('SELECT user_id, expires_at IS NOT NULL AS has_exp FROM physical_session_revocations')).rows;
    assert.deepEqual(rows, [{ user_id: 'op-7', has_exp: true }]);
    const audit = (await f.pool.query(`SELECT actor_id, payload::jsonb AS p FROM physical_audit WHERE action = 'session.revoked'`)).rows;
    assert.deepEqual(audit, [{ actor_id: 'op-7', p: {} }]);
    assert.ok(!JSON.stringify((await f.pool.query('SELECT * FROM physical_audit')).rows).includes(t));
  });

  pgTest('a second revoke of the same token writes nothing: later, or concurrent (exactly one wins)', async () => {
    const f = await db.fresh();
    const t = fp();
    await logout(f.pool, { fp: t });
    await assert.rejects(logout(f.pool, { fp: t }), AlreadyRevokedError);
    const u = fp();
    const results = await Promise.allSettled(Array.from({ length: 6 }, () => logout(f.pool, { fp: u })));
    assert.equal(results.filter((r) => r.status === 'fulfilled').length, 1);
    for (const r of results) if (r.status === 'rejected') assert.ok(r.reason instanceof AlreadyRevokedError, String(r.reason));
    assert.equal(await revocations(f.pool), 2);
    assert.equal(await revokedAudits(f.pool), 2, 'one audit record per revoked token, never a duplicate');
  });

  pgTest('invalid input is refused before anything is written', async () => {
    const f = await db.fresh();
    for (const input of [{ fp: 'nope' }, { fp: fp(), userId: 'bad user' }, { fp: fp(), expiresAt: new Date(Number.NaN) }]) {
      await assert.rejects(logout(f.pool, input), RevocationInputError);
    }
    assert.equal(await revocations(f.pool), 0);
    assert.equal(await revokedAudits(f.pool), 0);
  });

  pgTest('A3: a write that waited for a logout sees its revocation in the second statement (fresh READ COMMITTED snapshot)', async () => {
    const f = await db.fresh({ poolMax: 6 });
    const t = fp();
    const hold = gate();
    const reached = gate();
    const out = logout(f.pool, { fp: t }, { held: async () => { reached.open(); await hold.wait(); } });
    await reached.wait(); // the logout holds the exclusive lock and has inserted its row, not committed
    const w = write(f.pool, t).then(() => 'committed', (e: unknown) => (e instanceof WriteRefused ? 'refused' : String(e)));
    await untilWaiting(f.pool, 1);
    hold.open();
    await out;
    assert.equal(await w, 'refused', 'the waiting write saw the committed revocation');
    assert.equal(await count(f.pool, `SELECT count(*)::int AS n FROM physical_audit WHERE action = 'b3.test.write'`), 0);
  });

  pgTest('A3, why two statements: one statement takes its snapshot before it waits and misses the revocation', async () => {
    const f = await db.fresh({ poolMax: 6 });
    const t = fp();
    const hold = gate();
    const reached = gate();
    const out = logout(f.pool, { fp: t }, { held: async () => { reached.open(); await hold.wait(); } });
    await reached.wait();
    const oneStatement = uow(f.pool).run(async (tx) => {
      const r = await tx.query(
        `SELECT pg_advisory_xact_lock_shared(('x' || substr($1::text, 1, 16))::bit(64)::bigint) IS NULL AS locked,
                EXISTS (SELECT 1 FROM physical_session_revocations WHERE token_fp = $1::text) AS seen`, [t]);
      throw Object.assign(new Error('stop'), { seen: r.rows[0]?.['seen'] });
    }).catch((e: { seen?: unknown }) => e.seen);
    await untilWaiting(f.pool, 1);
    hold.open();
    await out;
    assert.equal(await oneStatement, false, 'the one-statement form does not see the revocation it waited for');
    assert.equal(await fence(f.pool, t, 'shared'), 'revoked', 'the approved two-statement fence does');
  });

  // Seeds a revocation the way migration 0007 requires (one transaction, its audit record) but without the logout's prune, so each
  // test below controls exactly which rows one prune sees.
  const seed = (pool: SqlPool, token: string, expiresAt: Date | null) =>
    uow(pool).run(async (tx) => {
      await tx.query(SQL.insert, [token, USER, expiresAt === null ? null : expiresAt.toISOString()]);
      await tx.audit.append({ actorId: USER, action: 'session.revoked', payload: {} });
    });

  pgTest('P1-P3: pruning removes only rows past exp plus one hour; rows inside the margin and without exp stay revoked', async () => {
    const f = await db.fresh();
    const repo = new RevocationRepository(f.pool);
    const past = [fp(), fp()];
    const keep = [fp(), fp(), fp()];
    await seed(f.pool, past[0]!, minutesAgo(61));
    await seed(f.pool, past[1]!, minutesAgo(600));
    await seed(f.pool, keep[0]!, minutesAgo(59)); // inside the margin: the token could still pass a skewed local exp check
    await seed(f.pool, keep[1]!, null); // no exp: never pruned
    await seed(f.pool, keep[2]!, new Date(Date.now() + 3_600_000)); // still valid
    const { pruned } = await uow(f.pool).run(async (tx) => revoke(tx, { fp: fp(), userId: USER, expiresAt: null }));
    assert.equal(pruned, 2);
    for (const t of past) assert.equal(await repo.isRevoked(t), false);
    for (const t of keep) assert.equal(await repo.isRevoked(t), true);
    assert.equal(await revocations(f.pool), 4, 'the three kept rows and the new revocation');
  });

  pgTest('P2: one prune removes at most PRUNE_LIMIT rows, oldest exp first', async () => {
    const f = await db.fresh();
    const tokens = Array.from({ length: PRUNE_LIMIT + 3 }, () => fp());
    await uow(f.pool).run(async (tx) => {
      for (const [i, t] of tokens.entries()) await tx.query(SQL.insert, [t, USER, minutesAgo(120 + i).toISOString()]);
      await tx.audit.append({ actorId: USER, action: 'session.revoked', payload: {} });
    });
    const { pruned } = await uow(f.pool).run(async (tx) => revoke(tx, { fp: fp(), userId: USER, expiresAt: null }));
    assert.equal(pruned, PRUNE_LIMIT);
    const left = (await f.pool.query('SELECT token_fp FROM physical_session_revocations WHERE expires_at IS NOT NULL')).rows.map((r) => String(r['token_fp']));
    assert.deepEqual(left.sort(), tokens.slice(0, 3).sort(), 'the three newest exp remain');
  });

  pgTest('P4: a prune never waits for a locked row: it skips it, and that row stays until a later prune', async () => {
    const f = await db.fresh({ poolMax: 6 });
    const lockedRow = fp();
    const freeRow = fp();
    await seed(f.pool, lockedRow, minutesAgo(90));
    await seed(f.pool, freeRow, minutesAgo(90));
    const holder = await f.pool.connect();
    try {
      await holder.query('BEGIN');
      await holder.query('SELECT token_fp FROM physical_session_revocations WHERE token_fp = $1 FOR UPDATE', [lockedRow]);
      const t0 = Date.now();
      const { pruned } = await uow(f.pool).run(async (tx) => revoke(tx, { fp: fp(), userId: USER, expiresAt: null }));
      assert.ok(Date.now() - t0 < 2000, 'the prune did not wait for the locked row');
      assert.equal(pruned, 1, 'the free row is pruned, the locked one skipped');
      assert.equal(await count(f.pool, 'SELECT count(*)::int AS n FROM physical_session_revocations WHERE token_fp = $1', [lockedRow]), 1);
      assert.equal(await count(f.pool, 'SELECT count(*)::int AS n FROM physical_session_revocations WHERE token_fp = $1', [freeRow]), 0);
    } finally {
      await holder.query('ROLLBACK').catch(() => undefined);
      holder.release();
    }
    const { pruned } = await uow(f.pool).run(async (tx) => revoke(tx, { fp: fp(), userId: USER, expiresAt: null }));
    assert.equal(pruned, 1, 'once unlocked, it is pruned');
  });

  pgTest('R-L: no fence lock outlives its transaction (commit, rollback, a thrown callback, a killed connection)', async () => {
    const f = await db.fresh({ poolMax: 6 });
    const t = fp();
    await write(f.pool, t); // COMMIT
    assert.equal(await fenceLocks(f.pool, true), 0);
    await assert.rejects(uow(f.pool).run(async (tx) => { await fence(tx, t, 'exclusive'); throw new Error('callback failed'); }), /callback failed/);
    assert.equal(await fenceLocks(f.pool, true), 0);
    await assert.rejects(uow(f.pool).run(async (tx) => { await fence(tx, t, 'shared'); await tx.query('SELECT 1/0'); }));
    assert.equal(await fenceLocks(f.pool, true), 0);
    const client = await f.pool.connect();
    try {
      await client.query('BEGIN');
      await fence(client, t, 'exclusive');
      assert.equal(await fenceLocks(f.pool, true), 1);
      const pid = Number((await client.query('SELECT pg_backend_pid() AS n')).rows[0]?.['n']);
      await f.pool.query('SELECT pg_terminate_backend($1)', [pid]);
      await untilNoFenceLocks(f.pool);
    } finally {
      client.release(true);
    }
    assert.equal(await fenceLocks(f.pool, true) + await fenceLocks(f.pool, false), 0);
  });
});
