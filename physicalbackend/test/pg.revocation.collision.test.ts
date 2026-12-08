// B3 step 3: the session fence's advisory lock key against a real PostgreSQL test database.
//   K1  the key is the first 16 hex characters of the fingerprint as a signed 64-bit integer, computed in SQL;
//   K2  two fingerprints that share the key are still decided by the full fingerprint: revoking one never refuses the other;
//   K3  the single-bigint key space is separate from the two-int4 keys (audit, migration, instance locks): a fingerprint whose
//       64 bits equal the audit lock's pair does not wait for the audit lock, and pg_locks tells them apart (objsubid 1 versus 2);
//   K4  a collision only makes a write wait for the other token's logout; the write then proceeds and commits.
import { describe, test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { AUDIT_LOCK_KEY } from '../src/db/auditLock.ts';
import { RevocationRepository, fence } from '../src/db/revocationRepository.ts';
import { TestDb, pgConfigured, pgTest } from './helpers/pgTestDb.ts';
import { gate, logout, untilWaiting, write } from './helpers/revocationBarriers.ts';

const hex = (n: number) => randomBytes(n).toString('hex');
const keyOf = (fp: string) => BigInt.asIntN(64, BigInt(`0x${fp.slice(0, 16)}`));
// The fingerprint whose first 64 bits are the audit lock's (int4, int4) pair read as one bigint.
const auditPrefix = ((BigInt(AUDIT_LOCK_KEY[0]) << 32n) | BigInt(AUDIT_LOCK_KEY[1])).toString(16).padStart(16, '0');

let db: TestDb;
describe('session fence lock key', () => {
  before(async () => {
    if (pgConfigured) db = await TestDb.open();
  });
  after(async () => {
    await db?.close();
  });

  test('K1 (no database): the expected key of a fingerprint, including the sign bit', () => {
    assert.equal(keyOf(`${'0'.repeat(15)}1${hex(24)}`), 1n);
    assert.equal(keyOf(`ffffffffffffffff${hex(24)}`), -1n);
    assert.equal(keyOf(`8000000000000000${hex(24)}`), -(2n ** 63n));
    assert.equal(auditPrefix.length, 16);
  });

  pgTest('K1: the SQL key equals the first 64 bits of the fingerprint, signed, for random and edge fingerprints', async () => {
    const f = await db.fresh();
    const fps = [hex(32), hex(32), `ffffffffffffffff${hex(24)}`, `8000000000000000${hex(24)}`, `0000000000000000${hex(24)}`, `${auditPrefix}${hex(24)}`];
    for (const t of fps) {
      const r = await f.pool.query(`SELECT (('x' || substr($1::text, 1, 16))::bit(64)::bigint)::text AS k`, [t]);
      assert.equal(String(r.rows[0]?.['k']), keyOf(t).toString(), t.slice(0, 16));
    }
  });

  pgTest('K2: two fingerprints sharing the key are decided by the full fingerprint', async () => {
    const f = await db.fresh();
    const prefix = hex(8);
    const a = `${prefix}${hex(24)}`;
    const b = `${prefix}${hex(24)}`;
    assert.equal(keyOf(a), keyOf(b));
    await logout(f.pool, { fp: a });
    const repo = new RevocationRepository(f.pool);
    assert.equal(await repo.isRevoked(a), true);
    assert.equal(await repo.isRevoked(b), false);
    assert.equal(await fence(f.pool, b, 'shared'), 'not_revoked');
    await write(f.pool, b); // commits
  });

  pgTest('K3: the fence key never collides with the audit lock, even with the same 64 bits', async () => {
    const f = await db.fresh({ poolMax: 6 });
    const t = `${auditPrefix}${hex(24)}`;
    const holder = await f.pool.connect();
    try {
      await holder.query('BEGIN');
      await holder.query('SELECT pg_advisory_xact_lock($1::int, $2::int)', [AUDIT_LOCK_KEY[0], AUDIT_LOCK_KEY[1]]);
      const other = await f.pool.connect();
      try {
        await other.query('BEGIN');
        await other.query(`SET LOCAL lock_timeout = '1s'`);
        assert.equal(await fence(other, t, 'exclusive'), 'not_revoked', 'granted at once: a different key space');
        const locks = (await f.pool.query(
          `SELECT objsubid AS s, classid::bigint AS c, objid::bigint AS o FROM pg_locks WHERE locktype = 'advisory' AND granted ORDER BY objsubid`)).rows
          .map((r) => [Number(r['s']), String(r['c']), String(r['o'])]);
        assert.deepEqual(locks.map((l) => l[0]), [1, 2], 'one single-bigint lock (1) and the int4 pair (2)');
        assert.deepEqual(locks[0]?.slice(1), locks[1]?.slice(1), 'the same 64 bits: only objsubid keeps them apart');
      } finally {
        await other.query('ROLLBACK').catch(() => undefined);
        other.release();
      }
    } finally {
      await holder.query('ROLLBACK').catch(() => undefined);
      holder.release();
    }
  });

  pgTest('K4: a collision only makes a write wait for the other token\'s logout; the write then commits', async () => {
    const f = await db.fresh({ poolMax: 6 });
    const prefix = hex(8);
    const revoked = `${prefix}${hex(24)}`;
    const innocent = `${prefix}${hex(24)}`;
    const hold = gate();
    const reached = gate();
    const out = logout(f.pool, { fp: revoked }, { held: async () => { reached.open(); await hold.wait(); } });
    await reached.wait();
    let done = false;
    const w = write(f.pool, innocent).then((seq) => ((done = true), seq));
    await untilWaiting(f.pool, 1);
    assert.equal(done, false, 'the write waits while the colliding logout holds the exclusive lock');
    hold.open();
    await out;
    assert.ok((await w) > 0, 'then commits: the collision never refuses');
  });
});
