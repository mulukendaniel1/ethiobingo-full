// B3 step 2: migration 0007 (physical_session_revocations) against a real PostgreSQL test database.
//   - a revocation and its session.revoked audit record commit together or not at all (a failed callback, a failed insert, a
//     killed connection); after a commit both rows carry the same xmin;
//   - a revocation is never changed (UPDATE of any column), never removed early (DELETE before one hour past its token's exp, or of
//     a token without exp), never truncated; a DELETE after the margin is allowed;
//   - an INSERT without a session.revoked record from the same transaction, by the same user and with an empty payload, is refused
//     at COMMIT;
//   - pruning can never make a still-valid token usable: only rows of tokens that expired more than an hour ago can be deleted.
import { describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { AuditLog } from '../src/lib/audit.ts';
import { LockingAuditStore } from '../src/db/auditLock.ts';
import { TxDatabaseError, UnitOfWork } from '../src/db/unitOfWork.ts';
import type { SqlPool } from '../src/db/pgTypes.ts';
import { TestDb, pgConfigured, pgTest, type FreshSchema } from './helpers/pgTestDb.ts';

const SECRET = 'test-audit-secret-0123456789abcdef-0007';
const fp = () => randomBytes(32).toString('hex');
const USER = 'u-1001';
const INSERT = 'INSERT INTO physical_session_revocations (token_fp, user_id, expires_at) VALUES ($1, $2, $3)';
const inHours = (h: number) => new Date(Date.now() + h * 3_600_000).toISOString();

let db: TestDb;
const uow = (pool: SqlPool) => new UnitOfWork({ pool, auditSecret: SECRET });
const count = async (pool: SqlPool, sql: string, values: unknown[] = []) => Number((await pool.query(sql, values)).rows[0]?.['n']);
const rows = (pool: SqlPool, token: string) => count(pool, 'SELECT count(*)::int AS n FROM physical_session_revocations WHERE token_fp = $1', [token]);
const audits = (pool: SqlPool) => count(pool, `SELECT count(*)::int AS n FROM physical_audit WHERE action = 'session.revoked'`);

// The approved write: the revocation first, then its audit record, in one transaction.
async function revoke(pool: SqlPool, token: string, expiresAt: string | null, userId = USER) {
  await uow(pool).run(async (tx) => {
    await tx.query(INSERT, [token, userId, expiresAt]);
    await tx.audit.append({ actorId: userId, action: 'session.revoked', payload: {} });
  });
}

async function refused(p: Promise<unknown>, re: RegExp) {
  await assert.rejects(p, (err: unknown) => {
    const msg = err instanceof Error ? err.message : String(err);
    assert.match(msg, re);
    return true;
  });
}

describe('migration 0007: physical_session_revocations', () => {
  before(async () => {
    if (pgConfigured) db = await TestDb.open();
  });
  after(async () => {
    await db?.close();
  });

  const fresh = (): Promise<FreshSchema> => db.fresh();

  pgTest('M4: a committed revocation and its audit record exist together, with the same xmin; the payload is empty', async () => {
    const f = await fresh();
    const t = fp();
    await revoke(f.pool, t, inHours(24));
    assert.equal(await rows(f.pool, t), 1);
    const r = (await f.pool.query(
      `SELECT (r.xmin = a.xmin) AS same, a.actor_id AS actor, a.payload::jsonb AS payload, r.revoked_at IS NOT NULL AS stamped
         FROM physical_session_revocations r, physical_audit a WHERE r.token_fp = $1 AND a.action = 'session.revoked'`, [t])).rows;
    assert.equal(r.length, 1);
    assert.deepEqual([r[0]?.['same'], r[0]?.['actor'], r[0]?.['payload'], r[0]?.['stamped']], [true, USER, {}, true]);
    const text = JSON.stringify((await f.pool.query('SELECT * FROM physical_audit')).rows);
    assert.ok(!text.includes(t), 'the fingerprint is not in the audit table');
  });

  pgTest('M1: the callback fails after the INSERT, before the audit record: neither row exists', async () => {
    const f = await fresh();
    const t = fp();
    await refused(uow(f.pool).run(async (tx) => {
      await tx.query(INSERT, [t, USER, inHours(24)]);
      throw new Error('audit step failed');
    }), /audit step failed/);
    assert.equal(await rows(f.pool, t), 0);
    assert.equal(await audits(f.pool), 0);
  });

  pgTest('M2: the INSERT fails a constraint after the audit record: no audit record remains', async () => {
    const f = await fresh();
    for (const [token, user, exp] of [
      ['not-a-fingerprint', USER, inHours(1)],
      [fp().toUpperCase(), USER, inHours(1)],
      [fp(), 'bad user!', inHours(1)],
      [fp(), USER, inHours(-48)], // expires_at more than a day before revoked_at
    ] as const) {
      await refused(uow(f.pool).run(async (tx) => {
        await tx.audit.append({ actorId: USER, action: 'session.revoked', payload: {} });
        await tx.query(INSERT, [token, user, exp]);
      }), /violates check constraint|check/i);
    }
    assert.equal(await audits(f.pool), 0);
    assert.equal(await count(f.pool, 'SELECT count(*)::int AS n FROM physical_session_revocations'), 0);
  });

  pgTest('M3: the connection is killed before COMMIT: neither row exists', async () => {
    const f = await fresh();
    const t = fp();
    const client = await f.pool.connect(); // the pool wrapper listens for the connection's error itself
    try {
      await client.query('BEGIN ISOLATION LEVEL READ COMMITTED');
      await client.query(INSERT, [t, USER, inHours(24)]);
      await new AuditLog(new LockingAuditStore(client), SECRET).append({ actorId: USER, action: 'session.revoked', payload: {} });
      const pid = Number((await client.query('SELECT pg_backend_pid() AS n')).rows[0]?.['n']);
      await f.pool.query('SELECT pg_terminate_backend($1)', [pid]);
      await assert.rejects(client.query('COMMIT'));
    } finally {
      client.release(true); // never leave this transaction (and the audit lock it holds) open, whatever failed
    }
    assert.equal(await rows(f.pool, t), 0);
    assert.equal(await audits(f.pool), 0);
  });

  pgTest('M5: UPDATE of any column is refused, even to the same value', async () => {
    const f = await fresh();
    const t = fp();
    await revoke(f.pool, t, inHours(-2));
    for (const set of [`token_fp = '${fp()}'`, `user_id = 'u-2002'`, 'revoked_at = now()', 'expires_at = NULL', 'expires_at = expires_at']) {
      await refused(f.pool.query(`UPDATE physical_session_revocations SET ${set} WHERE token_fp = $1`, [t]), /append-only|UPDATE refused/);
    }
    assert.equal(await rows(f.pool, t), 1);
  });

  pgTest('M6 and M7: DELETE before one hour past exp, or of a token without exp, is refused; after the margin it is allowed', async () => {
    const f = await fresh();
    const cases: Array<[string, string | null, boolean]> = [
      [fp(), null, false], // no exp: never pruned
      [fp(), inHours(24), false], // still valid
      [fp(), inHours(0.01), false], // still valid for a minute
      [fp(), new Date(Date.now() - 59 * 60_000).toISOString(), false], // expired 59 minutes ago: inside the margin
      [fp(), new Date(Date.now() - 61 * 60_000).toISOString(), true], // expired 61 minutes ago
      [fp(), inHours(-20), true],
    ];
    for (const [t, exp] of cases) await revoke(f.pool, t, exp);
    for (const [t, , allowed] of cases) {
      const del = f.pool.query('DELETE FROM physical_session_revocations WHERE token_fp = $1', [t]);
      if (allowed) await del;
      else await refused(del, /removed only one hour after its token expired/);
      assert.equal(await rows(f.pool, t), allowed ? 0 : 1, t.slice(0, 8));
    }
    // A bulk prune of everything still refuses as a whole while any row is protected: nothing valid can slip out with the rest.
    await refused(f.pool.query('DELETE FROM physical_session_revocations'), /removed only one hour/);
    assert.equal(await count(f.pool, 'SELECT count(*)::int AS n FROM physical_session_revocations'), 4);
  });

  pgTest('M8: TRUNCATE is refused', async () => {
    const f = await fresh();
    await revoke(f.pool, fp(), inHours(-3)); // past the pruning margin, so only the TRUNCATE guard can refuse
    await refused(f.pool.query('TRUNCATE physical_session_revocations'), /append-only|TRUNCATE refused/);
    assert.equal(await count(f.pool, 'SELECT count(*)::int AS n FROM physical_session_revocations'), 1);
  });

  pgTest('M9: an INSERT without a matching session.revoked record from the same transaction is refused at COMMIT', async () => {
    const f = await fresh();
    const commitRefused = /without a matching session\.revoked audit record/;
    // no audit record at all (autocommit: the deferred check runs at the statement's commit)
    await refused(f.pool.query(INSERT, [fp(), USER, inHours(1)]), commitRefused);
    // the wrong action, the wrong actor, a non-empty payload
    for (const entry of [
      { actorId: USER, action: 'operator.added', payload: {} },
      { actorId: 'u-2002', action: 'session.revoked', payload: {} },
      { actorId: USER, action: 'session.revoked', payload: { tokenFp: 'x' } },
    ]) {
      await refused(uow(f.pool).run(async (tx) => {
        await tx.query(INSERT, [fp(), USER, inHours(1)]);
        await tx.audit.append(entry);
      }), commitRefused);
    }
    // a matching record committed by ANOTHER transaction does not count
    await uow(f.pool).run(async (tx) => tx.audit.append({ actorId: USER, action: 'session.revoked', payload: {} }));
    await refused(f.pool.query(INSERT, [fp(), USER, inHours(1)]), commitRefused);
    assert.equal(await count(f.pool, 'SELECT count(*)::int AS n FROM physical_session_revocations'), 0);
  });

  pgTest('the primary key: a second revocation of the same token is refused, and ON CONFLICT DO NOTHING inserts nothing', async () => {
    const f = await fresh();
    const t = fp();
    await revoke(f.pool, t, inHours(24));
    await refused(revoke(f.pool, t, inHours(24)), /duplicate key|physical_session_revocations_pk/);
    let inserted = -1;
    await refused(uow(f.pool).run(async (tx) => {
      inserted = (await tx.query(`${INSERT} ON CONFLICT (token_fp) DO NOTHING`, [t, USER, inHours(24)])).rowCount ?? -1;
      throw new Error('stop');
    }), /stop/);
    assert.equal(inserted, 0);
    assert.equal(await rows(f.pool, t), 1);
    assert.equal(await audits(f.pool), 1);
  });

  pgTest('the indexes: the primary key on token_fp and the partial index on expires_at', async () => {
    const f = await fresh();
    const idx = (await f.pool.query(
      `SELECT indexname AS n, indexdef AS d FROM pg_indexes WHERE schemaname = $1 AND tablename = 'physical_session_revocations' ORDER BY 1`,
      [f.schema])).rows.map((r) => ({ name: String(r['n']), def: String(r['d']) }));
    assert.deepEqual(idx.map((i) => i.name), ['physical_session_revocations_expires_idx', 'physical_session_revocations_pk']);
    assert.match(idx[0]?.def ?? '', /\(expires_at\) WHERE \(expires_at IS NOT NULL\)/);
    assert.match(idx[1]?.def ?? '', /UNIQUE INDEX .* \(token_fp\)/);
  });

  pgTest('pruning never makes a still-valid token usable: only rows past exp plus one hour can go, whatever the delete says', async () => {
    const f = await fresh();
    const keep = [fp(), fp(), fp()];
    const gone = [fp(), fp()];
    await revoke(f.pool, keep[0]!, inHours(5));
    await revoke(f.pool, keep[1]!, null);
    await revoke(f.pool, keep[2]!, new Date(Date.now() - 30 * 60_000).toISOString());
    for (const t of gone) await revoke(f.pool, t, inHours(-3));
    // The approved prune statement (B3): bounded, skips locked rows, selects only rows past the margin.
    const pruned = await uow(f.pool).run(async (tx) => {
      const r = await tx.query(
        `DELETE FROM physical_session_revocations WHERE token_fp IN (
           SELECT token_fp FROM physical_session_revocations WHERE expires_at < now() - interval '1 hour'
           ORDER BY expires_at LIMIT 100 FOR UPDATE SKIP LOCKED)`);
      await tx.audit.append({ actorId: USER, action: 'session.revoked', payload: {} }); // the unit of work needs one record
      return r.rowCount;
    });
    assert.equal(pruned, 2);
    for (const t of keep) assert.equal(await rows(f.pool, t), 1);
    for (const t of gone) assert.equal(await rows(f.pool, t), 0);
  });

  pgTest('a refused write surfaces as a sanitized database error: no row values in it', async () => {
    const f = await fresh();
    const t = fp();
    await revoke(f.pool, t, inHours(24));
    const err = await uow(f.pool).run(async (tx) => {
      await tx.query('UPDATE physical_session_revocations SET user_id = $1 WHERE token_fp = $2', ['u-3003', t]);
      await tx.audit.append({ actorId: USER, action: 'session.revoked', payload: {} });
    }).catch((e: unknown) => e);
    assert.ok(err instanceof TxDatabaseError);
    assert.ok(!JSON.stringify(err).includes(t));
    assert.ok(!String((err as Error).message).includes(t));
  });
});
