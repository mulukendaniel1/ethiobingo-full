import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { AuditConflictError, AuditError, AuditLog, canonicalJson, type AuditRecord } from '../src/lib/audit.ts';
import type { SqlQueryable, SqlResult } from '../src/db/pgTypes.ts';
import { AUDIT_CHAIN_ID, PostgresAuditStore, rowToRecord } from '../src/db/postgresAuditStore.ts';

const SECRET = randomBytes(36).toString('base64url');

class Recorder implements SqlQueryable {
  calls: Array<{ text: string; values: unknown[] | undefined }> = [];
  next: SqlResult | Error = { rows: [], rowCount: 0 };
  async query(text: string, values?: unknown[]): Promise<SqlResult> {
    this.calls.push({ text, values });
    if (this.next instanceof Error) throw this.next;
    return this.next;
  }
}

const record: AuditRecord = {
  seq: 7,
  at: '2026-10-21T12:00:01.000Z',
  actorId: 'op-1',
  action: 'sale.created',
  sessionId: 's1',
  roundId: null,
  payload: { b: 2, a: { z: 1, y: [1, 2] } },
  prevHash: 'a'.repeat(64),
  hash: 'b'.repeat(64),
};

const row = (over: Record<string, unknown> = {}) => ({
  seq: '7', // BIGINT arrives as a string
  at: record.at,
  actor_id: 'op-1',
  action: 'sale.created',
  session_id: 's1',
  round_id: null,
  payload: canonicalJson(record.payload),
  prev_hash: record.prevHash,
  hash: record.hash,
  ...over,
});

describe('PostgresAuditStore (fake database)', () => {
  test('append sends the canonical payload text, seq as text, and the fixed chain id', async () => {
    const db = new Recorder();
    await new PostgresAuditStore(db).append(record);
    const call = db.calls[0]!;
    assert.match(call.text, /INSERT INTO physical_audit/);
    assert.deepEqual(call.values, [AUDIT_CHAIN_ID, '7', record.at, 'op-1', 'sale.created', 's1', null, '{"a":{"y":[1,2],"z":1},"b":2}', record.prevHash, record.hash]);
    assert.equal(AUDIT_CHAIN_ID, 'platform');
  });
  test('SQLSTATE 23505 becomes AuditConflictError. Other errors pass through unchanged', async () => {
    const db = new Recorder();
    db.next = Object.assign(new Error('duplicate key'), { code: '23505' });
    await assert.rejects(new PostgresAuditStore(db).append(record), AuditConflictError);
    const other = Object.assign(new Error('check violated'), { code: '23514' });
    db.next = other;
    await assert.rejects(new PostgresAuditStore(db).append(record), (e) => e === other);
  });
  test('last returns null for an empty table and a record otherwise (seq string becomes number)', async () => {
    const db = new Recorder();
    const store = new PostgresAuditStore(db);
    assert.equal(await store.last(), null);
    assert.match(db.calls[0]!.text, /ORDER BY seq DESC LIMIT 1/);
    db.next = { rows: [row()], rowCount: 1 };
    assert.deepEqual(await store.last(), record);
  });
  test('readFrom pages in ascending order and validates its arguments', async () => {
    const db = new Recorder();
    db.next = { rows: [row(), row({ seq: '8' })], rowCount: 2 };
    const out = await new PostgresAuditStore(db).readFrom(7, 500);
    assert.deepEqual(out.map((r) => r.seq), [7, 8]);
    assert.match(db.calls[0]!.text, /seq >= \$2 ORDER BY seq ASC LIMIT \$3/);
    assert.deepEqual(db.calls[0]!.values, [AUDIT_CHAIN_ID, '7', 500]);
    const store = new PostgresAuditStore(db);
    for (const [s, l] of [[0, 10], [-1, 10], [1.5, 10], [1, 0], [1, 10_001], [1, 2.5], [Number.NaN, 5]] as const) {
      await assert.rejects(store.readFrom(s, l), AuditError, `${s},${l}`);
    }
  });
  test('rowToRecord: seq must be a safe positive integer, never rounded', () => {
    assert.equal(rowToRecord(row({ seq: '9007199254740991' })).seq, 9007199254740991);
    for (const bad of ['9007199254740993', '0', '-3', 'x', null, '1.5']) assert.throws(() => rowToRecord(row({ seq: bad })), AuditError, String(bad));
  });
  test('rowToRecord: a payload that is not JSON is kept as text so verify reports it as malformed', async () => {
    const r = rowToRecord(row({ payload: '{not json' }));
    assert.equal(typeof r.payload, 'string');
  });
  test('an empty payload object round-trips', () => {
    assert.deepEqual(rowToRecord(row({ payload: '{}' })).payload, {});
  });
  test('AuditLog.verify reports a corrupt stored payload instead of crashing', async () => {
    // Build one genuine record through the real AuditLog, then corrupt the row text the store would return.
    const mem: AuditRecord[] = [];
    const log = new AuditLog(
      { last: async () => mem.at(-1) ?? null, append: async (r) => void mem.push(r), readFrom: async () => [] },
      SECRET,
    );
    const good = await log.append({ actorId: 'op-1', action: 'sale.created', payload: { n: 1 } });
    const db = new Recorder();
    db.next = {
      rows: [row({ seq: String(good.seq), at: good.at, session_id: null, payload: '{broken', prev_hash: good.prevHash, hash: good.hash })],
      rowCount: 1,
    };
    const verifier = new AuditLog(new PostgresAuditStore(db), SECRET);
    const v = await verifier.verify();
    assert.equal(v.ok, false);
  });
});
