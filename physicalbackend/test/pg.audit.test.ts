import { describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { AuditConflictError, AuditError, AuditLog, type AuditRecord } from '../src/lib/audit.ts';
import { PostgresAuditStore } from '../src/db/postgresAuditStore.ts';
import { TestDb, pgConfigured, pgTest, type FreshSchema } from './helpers/pgTestDb.ts';

const SECRET = randomBytes(36).toString('base64url');
const OTHER_SECRET = randomBytes(36).toString('base64url');
let db: TestDb;

async function setup(opts: { poolMax?: number } = {}): Promise<{ f: FreshSchema; store: PostgresAuditStore; log: AuditLog }> {
  const f = await db.fresh(opts);
  const store = new PostgresAuditStore(f.pool);
  return { f, store, log: new AuditLog(store, SECRET) };
}

async function seed(n: number) {
  const s = await setup();
  for (let i = 1; i <= n; i++) {
    await s.log.append({ actorId: 'op-1', action: 'sale.created', sessionId: 's1', roundId: 'r1', payload: { cartela: i, priceSantim: 1000 } });
  }
  return s;
}

// The test role owns the table, so it can switch the guard triggers off. That is exactly what an attacker
// with owner rights could do, and the hash chain must still catch the result.
const guardsOff = (f: FreshSchema) => f.pool.query('ALTER TABLE physical_audit DISABLE TRIGGER USER');
const guardsOn = (f: FreshSchema) => f.pool.query('ALTER TABLE physical_audit ENABLE TRIGGER USER');

describe('PostgreSQL audit store against a real PostgreSQL test database', () => {
  before(async () => {
    if (pgConfigured) db = await TestDb.open();
  });
  after(async () => {
    await db?.close();
  });

  pgTest('records are numbered from 1, linked, stored in order and verify (paged)', async () => {
    const { log, store } = await seed(6);
    const all = await store.readFrom(1, 100);
    assert.deepEqual(all.map((r) => r.seq), [1, 2, 3, 4, 5, 6]);
    for (let i = 1; i < all.length; i++) assert.equal(all[i]!.prevHash, all[i - 1]!.hash);
    const v = await log.verify({ batch: 2 });
    assert.equal(v.ok, true);
    if (v.ok) assert.equal(v.count, 6);
  });

  pgTest('an empty log verifies, last() is null', async () => {
    const { log, store } = await setup();
    assert.equal(await store.last(), null);
    assert.deepEqual(await log.verify(), { ok: true, count: 0, head: null });
  });

  pgTest('seq comes back as a number and every field round-trips exactly', async () => {
    const { log, store } = await setup();
    const written = await log.append({
      actorId: 'op-1',
      action: 'draw.number',
      sessionId: null,
      roundId: 'r-9',
      payload: { z: 1, a: { nested: [1, 2.5, -3, true, null, 'amharic ሰላም', 'emoji 🎱'] }, big: 9007199254740991, empty: {} },
    });
    const back = await store.last();
    assert.equal(typeof back?.seq, 'number');
    assert.deepEqual(back, written);
    assert.equal((await log.verify()).ok, true);
  });

  pgTest('an empty payload object is stored and verifies', async () => {
    const { log, store } = await setup();
    await log.append({ actorId: 'op-1', action: 'session.opened' });
    assert.deepEqual((await store.last())?.payload, {});
    assert.equal((await log.verify()).ok, true);
  });

  pgTest('25 concurrent appends from one writer give contiguous seq 1..25 and a valid chain', async () => {
    const { log, store } = await setup({ poolMax: 5 });
    await Promise.all(Array.from({ length: 25 }, (_, i) => log.append({ actorId: 'op-1', action: 'draw.number', payload: { i } })));
    assert.deepEqual((await store.readFrom(1, 100)).map((r) => r.seq), Array.from({ length: 25 }, (_, i) => i + 1));
    assert.equal((await log.verify()).ok, true);
  });

  pgTest('two writers on two separate pools: 2 x 25 concurrent appends all succeed, seq 1..50, chain valid', async () => {
    const { f, store, log: a } = await setup();
    const b = new AuditLog(new PostgresAuditStore(f.makePool(5)), SECRET);
    await Promise.all([
      ...Array.from({ length: 25 }, (_, i) => a.append({ actorId: 'op-a', action: 'sale.created', payload: { i } })),
      ...Array.from({ length: 25 }, (_, i) => b.append({ actorId: 'op-b', action: 'sale.created', payload: { i } })),
    ]);
    const all = await store.readFrom(1, 100);
    assert.deepEqual(all.map((r) => r.seq), Array.from({ length: 50 }, (_, i) => i + 1));
    assert.equal(all.filter((r) => r.actorId === 'op-a').length, 25);
    assert.equal(all.filter((r) => r.actorId === 'op-b').length, 25);
    assert.equal((await a.verify()).ok, true);
  });

  pgTest('a stale writer gets AuditConflictError for a taken seq, which AuditLog retries', async () => {
    const { store, log } = await seed(3);
    const last = (await store.last())!;
    const stale: AuditRecord = { ...last, seq: 2, prevHash: (await store.readFrom(1, 1))[0]!.hash, hash: 'c'.repeat(64) };
    await assert.rejects(store.append(stale), AuditConflictError);
    await assert.rejects(store.append({ ...last }), AuditConflictError);
    assert.equal((await log.verify()).ok, true);
  });

  pgTest('the database itself refuses a gap, a wrong first seq and a broken prev_hash', async () => {
    const { store } = await setup();
    const rec = (over: Partial<AuditRecord>): AuditRecord => ({
      seq: 1, at: '2026-10-21T12:00:01.000Z', actorId: 'op-1', action: 'sale.created', sessionId: null, roundId: null,
      payload: {}, prevHash: 'a'.repeat(64), hash: 'b'.repeat(64), ...over,
    });
    await assert.rejects(store.append(rec({ seq: 2 })), /first record must have seq 1/);
    await store.append(rec({ seq: 1 }));
    await assert.rejects(store.append(rec({ seq: 3, prevHash: 'b'.repeat(64) })), /exactly one more/);
    await assert.rejects(store.append(rec({ seq: 2, prevHash: 'f'.repeat(64) })), /prev_hash does not match/);
    await store.append(rec({ seq: 2, prevHash: 'b'.repeat(64), hash: 'c'.repeat(64) }));
    assert.equal((await store.last())?.seq, 2);
  });

  pgTest('table constraints refuse bad values even from raw SQL', async () => {
    const { f } = await setup();
    const ins = (over: Record<string, unknown>) => {
      const v = { chain_id: 'platform', seq: '1', at: '2026-10-21T12:00:01.000Z', actor_id: 'op-1', action: 'sale.created', session_id: null, round_id: null, payload: '{}', prev_hash: 'a'.repeat(64), hash: 'b'.repeat(64), ...over };
      return f.pool.query(
        'INSERT INTO physical_audit (chain_id, seq, at, actor_id, action, session_id, round_id, payload, prev_hash, hash) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)',
        [v.chain_id, v.seq, v.at, v.actor_id, v.action, v.session_id, v.round_id, v.payload, v.prev_hash, v.hash],
      );
    };
    const bad: Array<[string, Record<string, unknown>]> = [
      ['another chain id', { chain_id: 'other' }],
      ['seq 0', { seq: '0' }],
      ['bad timestamp text', { at: 'yesterday' }],
      ['actor with a space', { actor_id: 'has space' }],
      ['upper-case action', { action: 'Sale.Created' }],
      ['bad session id', { session_id: '../x' }],
      ['bad round id', { round_id: 'a b' }],
      ['payload not JSON', { payload: '{nope' }],
      ['payload an array', { payload: '[]' }],
      ['payload too large', { payload: JSON.stringify({ a: 'x'.repeat(17_000) }) }],
      ['short prev_hash', { prev_hash: 'a'.repeat(63) }],
      ['upper-case hash', { hash: 'B'.repeat(64) }],
    ];
    for (const [name, over] of bad) await assert.rejects(ins(over), name);
    await ins({}); // and the untouched row is accepted, so the failures above were about the values
  });

  pgTest('UPDATE, DELETE and TRUNCATE are refused and the data is unchanged', async () => {
    const { f, log } = await seed(3);
    await assert.rejects(f.pool.query(`UPDATE physical_audit SET actor_id = 'x' WHERE seq = 2`), /append-only/);
    await assert.rejects(f.pool.query(`DELETE FROM physical_audit WHERE seq = 2`), /append-only/);
    await assert.rejects(f.pool.query(`DELETE FROM physical_audit`), /append-only/);
    await assert.rejects(f.pool.query(`TRUNCATE physical_audit`), /append-only/);
    assert.equal((await f.pool.query('SELECT count(*)::int AS n FROM physical_audit')).rows[0]?.['n'], 3);
    assert.equal((await log.verify()).ok, true);
  });

  pgTest('if an owner switches the guards off and edits data, verification still detects it', async () => {
    const edits: Array<[string, string, number]> = [
      ['payload value', `UPDATE physical_audit SET payload = '{"cartela":99,"priceSantim":1}' WHERE seq = 3`, 3],
      ['actor', `UPDATE physical_audit SET actor_id = 'op-2' WHERE seq = 3`, 3],
      ['action', `UPDATE physical_audit SET action = 'sale.voided' WHERE seq = 3`, 3],
      ['timestamp', `UPDATE physical_audit SET at = '2020-01-01T00:00:00.000Z' WHERE seq = 3`, 3],
      ['round id', `UPDATE physical_audit SET round_id = 'r2' WHERE seq = 3`, 3],
      ['hash', `UPDATE physical_audit SET hash = '${'a'.repeat(64)}' WHERE seq = 3`, 3],
      ['delete a middle record', `DELETE FROM physical_audit WHERE seq = 3`, 3],
      ['delete the first record', `DELETE FROM physical_audit WHERE seq = 1`, 1],
    ];
    for (const [name, sql, expectedSeq] of edits) {
      const { f, log } = await seed(6);
      await guardsOff(f);
      await f.pool.query(sql);
      await guardsOn(f);
      const v = await log.verify();
      assert.equal(v.ok, false, name);
      if (!v.ok) assert.equal(v.seq, expectedSeq, name);
    }
  });

  pgTest('a chain rebuilt with a different secret fails verification, and truncation is caught by an anchor', async () => {
    const { f, log, store } = await seed(6);
    assert.equal((await new AuditLog(store, OTHER_SECRET).verify()).ok, false);
    const anchor = await log.anchor();
    assert.ok(anchor);
    assert.equal((await log.verify({ anchor })).ok, true);
    await guardsOff(f);
    await f.pool.query('DELETE FROM physical_audit WHERE seq > 4');
    await guardsOn(f);
    assert.equal((await log.verify()).ok, true, 'KNOWN LIMIT: without an anchor, tail removal is invisible');
    const v = await log.verify({ anchor });
    assert.equal(v.ok, false);
  });

  pgTest('secrets are redacted before they reach the table', async () => {
    const { f, log } = await setup();
    const mark = `M${randomBytes(6).toString('hex')}`;
    await log.append({ actorId: 'op-1', action: 'auth.checked', payload: { token: `${mark}-t`, password: mark, note: `Bearer ${mark}-b`, keep: 7 } });
    const raw = JSON.stringify((await f.pool.query('SELECT * FROM physical_audit')).rows);
    assert.ok(!raw.includes(mark));
    assert.match(raw, /\[redacted\]/);
  });

  pgTest('a NUL character is refused by AuditLog before it reaches PostgreSQL', async () => {
    const { log, store } = await setup();
    await assert.rejects(log.append({ actorId: 'op-1', action: 'sale.created', payload: { a: 'x\u0000y' } }), AuditError);
    assert.equal(await store.last(), null);
  });

  pgTest('a rejected append does not block the ones queued after it', async () => {
    const { log } = await setup();
    const bad = log.append({ actorId: 'has space', action: 'sale.created' });
    const good = log.append({ actorId: 'op-1', action: 'sale.created' });
    await assert.rejects(bad, AuditError);
    assert.equal((await good).seq, 1);
  });

  pgTest('readFrom pages correctly and rejects bad arguments', async () => {
    const { store } = await seed(5);
    assert.deepEqual((await store.readFrom(3, 2)).map((r) => r.seq), [3, 4]);
    assert.deepEqual((await store.readFrom(6, 10)), []);
    await assert.rejects(store.readFrom(0, 10), AuditError);
    await assert.rejects(store.readFrom(1, 0), AuditError);
  });
});
