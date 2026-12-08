// B3 step 4: the session fence in UnitOfWork, against a scripted fake database. No PostgreSQL needed (the real lock behaviour is in
// test/pg.revocation.test.ts and test/pg.revocation.collision.test.ts).
//   L1  the HTTP unit of work (requireSession) without a session context: refused, no connection taken, nothing written;
//   L2  nested contexts: the same token is fenced once with that token; another token is refused before any connection;
//   L3  50 interleaved transactions over 5 tokens: each fence used its own request's fingerprint, captured when run() started;
//   L4  after a failed callback the context is gone and the next HTTP write without one is refused;
//   L6  the default (boot and system) unit of work is unchanged outside a context and refuses inside one (G6);
//   the fence: right after BEGIN, before the callback, lock then SELECT; revoked, a lock timeout, a lost connection or a malformed
//   answer rolls back with nothing written; the lock order is fence, business rows, audit lock;
//   C1 (step 6): logout runs on the HTTP unit of work with runExclusive(fn): exclusive right after BEGIN, never shared; only the HTTP
//   unit of work has it, and run() still takes the callback only.
import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash, randomBytes } from 'node:crypto';
import { canonicalJson, type AuditRecord } from '../src/lib/audit.ts';
import { current, run as inSession, SessionContextConflictError } from '../src/lib/sessionContext.ts';
import { RevocationStoreError, SQL, revoke } from '../src/db/revocationRepository.ts';
import {
  SessionContextMissingError, SessionContextUnexpectedError, SessionRevokedError, TxDatabaseError, TxError, UnitOfWork, WritesStoppedError,
} from '../src/db/unitOfWork.ts';
import type { SqlClient, SqlPool, SqlResult } from '../src/db/pgTypes.ts';

const SECRET = randomBytes(36).toString('base64url');
const fp = () => createHash('sha256').update(randomBytes(16)).digest('hex');
const res = (rows: Array<Record<string, unknown>> = []): SqlResult => ({ rows, rowCount: rows.length });
const tick = () => new Promise((r) => setTimeout(r, Math.floor(Math.random() * 3)));

interface Stmt { readonly conn: number; readonly sql: string; readonly values: unknown[] | undefined }

// A scripted database: one audit chain, a set of revoked fingerprints, every statement logged with its connection.
class FakePool implements SqlPool {
  revoked = new Set<string>();
  committed: AuditRecord[] = [];
  log: Stmt[] = [];
  connections = 0;
  released: boolean[] = [];
  failOn: ((sql: string) => Error | null) | null = null;
  lookupAnswer: SqlResult | null = null;
  readonly #pending = new Map<number, AuditRecord[]>();

  async query(): Promise<SqlResult> {
    throw new Error('the pool itself must not run queries in these tests');
  }
  async connect(): Promise<SqlClient> {
    const conn = ++this.connections;
    return { query: (text, values) => this.#exec(conn, text, values), release: (d) => void this.released.push(Boolean(d)) };
  }
  async end(): Promise<void> {}

  sqlOf(conn: number): string[] {
    return this.log.filter((s) => s.conn === conn).map((s) => s.sql);
  }

  async #exec(conn: number, text: string, values?: unknown[]): Promise<SqlResult> {
    const t = text.trim();
    this.log.push({ conn, sql: t, values });
    await tick();
    const bad = this.failOn?.(t);
    if (bad) throw bad;
    const pending = this.#pending.get(conn) ?? [];
    if (t.startsWith('BEGIN')) return this.#pending.set(conn, []), res();
    if (t === 'COMMIT') return this.committed.push(...pending), this.#pending.delete(conn), res();
    if (t === 'ROLLBACK') return this.#pending.delete(conn), res();
    if (t === SQL.lookup) return this.lookupAnswer ?? (this.revoked.has(String(values?.[0])) ? res([{ revoked: 1 }]) : res());
    if (t.startsWith('SELECT pg_advisory_xact_lock')) return res([{}]);
    if (t.includes('FROM physical_audit WHERE chain_id') && t.includes('ORDER BY seq DESC')) {
      const last = [...this.committed, ...pending].at(-1);
      return res(last ? [toRow(last)] : []);
    }
    if (t.startsWith('INSERT INTO physical_audit')) {
      const v = values as string[];
      pending.push({ seq: Number(v[1]), at: v[2]!, actorId: v[3]!, action: v[4]!, sessionId: (v[5] as string | null) ?? null, roundId: (v[6] as string | null) ?? null, payload: JSON.parse(v[7]!), prevHash: v[8]!, hash: v[9]! });
      return res();
    }
    if (t.startsWith('SELECT count(*)::int AS n FROM physical_audit WHERE xmin')) return res([{ n: pending.length }]);
    if (t.startsWith('INSERT INTO physical_session_revocations')) return { rows: [], rowCount: 1 };
    if (t.startsWith('DELETE FROM physical_session_revocations')) return { rows: [], rowCount: 0 };
    return res(); // business statements
  }
}

function toRow(r: AuditRecord): Record<string, unknown> {
  return { seq: String(r.seq), at: r.at, actor_id: r.actorId, action: r.action, session_id: r.sessionId, round_id: r.roundId, payload: canonicalJson(r.payload), prev_hash: r.prevHash, hash: r.hash };
}

const http = (pool: FakePool, extra: { writesAllowed?: () => boolean } = {}) => new UnitOfWork({ pool, auditSecret: SECRET, requireSession: true, ...extra });
const system = (pool: FakePool) => new UnitOfWork({ pool, auditSecret: SECRET });
const entry = { actorId: 'op-1', action: 'cartela.registered', payload: { n: 1 } };
const business = async (tx: Parameters<Parameters<UnitOfWork['run']>[0]>[0]) => {
  await tx.query('SELECT id FROM physical_rounds WHERE id = $1 FOR UPDATE', ['r-1']);
  await tx.query('INSERT INTO physical_cartelas (number) VALUES ($1)', [1]);
  await tx.audit.append(entry);
  return 'done';
};

describe('UnitOfWork session fence (B3)', () => {
  test('L1: the HTTP unit of work without a session context is refused before any connection; nothing is written', async () => {
    const pool = new FakePool();
    let called = false;
    await assert.rejects(http(pool).run(async (tx) => ((called = true), business(tx))), SessionContextMissingError);
    assert.equal(pool.connections, 0);
    assert.equal(called, false);
    assert.equal(pool.committed.length, 0);
    const err = await http(pool).run(business).catch((e: unknown) => e);
    assert.equal((err as SessionContextMissingError).code, 'session_context_missing');
  });

  test('the fence: BEGIN, the shared lock and the SELECT with the full fingerprint, then the callback; lock order fence, rows, audit', async () => {
    const pool = new FakePool();
    const t = fp();
    assert.equal(await inSession(t, () => http(pool).run(business)), 'done');
    const s = pool.log;
    assert.equal(s[0]?.sql, 'BEGIN ISOLATION LEVEL READ COMMITTED');
    assert.deepEqual([s[1]?.sql, s[1]?.values], [SQL.lockShared, [t]]);
    assert.deepEqual([s[2]?.sql, s[2]?.values], [SQL.lookup, [t]]);
    assert.match(s[3]?.sql ?? '', /FOR UPDATE$/);
    assert.match(s[4]?.sql ?? '', /^INSERT INTO physical_cartelas/);
    assert.match(s[5]?.sql ?? '', /^SELECT pg_advisory_xact_lock\(\$1::int, \$2::int\)/, 'the audit lock comes after the fence and the rows');
    assert.equal(s.at(-1)?.sql, 'COMMIT');
    assert.equal(s.filter((x) => x.sql.startsWith('SELECT pg_advisory_xact_lock_shared')).length, 1, 'one fence per transaction');
    assert.equal(pool.committed.length, 1);
    assert.deepEqual(pool.released, [false]);
  });

  test('a revoked token: SessionRevokedError, ROLLBACK, the callback never runs, nothing written, the connection reused', async () => {
    const pool = new FakePool();
    const t = fp();
    pool.revoked.add(t);
    let called = false;
    const err = await inSession(t, () => http(pool).run(async (tx) => ((called = true), business(tx)))).catch((e: unknown) => e);
    assert.ok(err instanceof SessionRevokedError);
    assert.equal(err.code, 'session_revoked');
    assert.ok(!err.message.includes(t));
    assert.equal(called, false);
    assert.deepEqual(pool.sqlOf(1), ['BEGIN ISOLATION LEVEL READ COMMITTED', SQL.lockShared, SQL.lookup, 'ROLLBACK']);
    assert.equal(pool.committed.length, 0);
    assert.deepEqual(pool.released, [false]);
  });

  test('a fence that fails (lock timeout, lost connection, malformed answer) rolls back with nothing written and no value leaked', async () => {
    const t = fp();
    const cases: Array<[string, (p: FakePool) => void, (e: unknown) => boolean]> = [
      ['lock timeout', (p) => (p.failOn = (s) => (s === SQL.lockShared ? Object.assign(new Error('canceling statement due to lock timeout'), { code: '55P03', severity: 'ERROR', detail: t }) : null)),
        (e) => e instanceof TxDatabaseError && e.code === '55P03'],
      ['lost connection', (p) => (p.failOn = (s) => (s === SQL.lookup ? Object.assign(new Error('terminating connection due to administrator command'), { code: '57P01', severity: 'FATAL', where: t }) : null)),
        (e) => e instanceof TxDatabaseError && e.code === '57P01'],
      ['malformed answer', (p) => (p.lookupAnswer = { rows: [{ revoked: 1 }, { revoked: 1 }], rowCount: 2 }), (e) => e instanceof RevocationStoreError],
    ];
    for (const [name, arrange, check] of cases) {
      const pool = new FakePool();
      arrange(pool);
      let called = false;
      const err = await inSession(t, () => http(pool).run(async (tx) => ((called = true), business(tx)))).catch((e: unknown) => e);
      assert.ok(check(err), `${name}: ${String(err)}`);
      assert.ok(!JSON.stringify(err).includes(t) && !String((err as Error).message).includes(t), `${name} leaks the fingerprint`);
      assert.equal(called, false, name);
      assert.equal(pool.sqlOf(1).at(-1), 'ROLLBACK', name);
      assert.equal(pool.committed.length, 0, name);
    }
  });

  test('L2: nested contexts: the same token runs fenced once with that token; another token is refused before any connection', async () => {
    const pool = new FakePool();
    const a = fp();
    const b = fp();
    await inSession(a, () => inSession(a, () => http(pool).run(business)));
    assert.deepEqual(pool.log.filter((s) => s.sql === SQL.lookup).map((s) => s.values), [[a]]);
    let called = false;
    await inSession(a, async () => {
      assert.throws(() => inSession(b, () => ((called = true), http(pool).run(business))), SessionContextConflictError);
    });
    assert.equal(called, false);
    assert.equal(pool.connections, 1, 'no connection for the refused nested run');
    assert.equal(pool.committed.length, 1);
  });

  test('L3: 50 interleaved transactions over 5 tokens: every fence used its own request\'s fingerprint', async () => {
    const pool = new FakePool();
    const tokens = Array.from({ length: 5 }, fp);
    await Promise.all(Array.from({ length: 50 }, (_, i) => {
      const t = tokens[i % 5]!;
      return inSession(t, async () => {
        await tick();
        await http(pool).run(async (tx) => {
          await tick();
          await tx.query('INSERT INTO physical_cartelas (number) VALUES ($1)', [i]);
          await tick();
          await tx.audit.append(entry);
        });
      });
    }));
    // Each connection is one transaction: its lock and its SELECT carry the fingerprint of the request that opened it.
    const wrong: number[] = [];
    for (let conn = 1; conn <= pool.connections; conn++) {
      const fence = pool.log.filter((s) => s.conn === conn && (s.sql === SQL.lockShared || s.sql === SQL.lookup));
      const own = fence[0]?.values?.[0];
      if (fence.length !== 2 || fence.some((s) => s.values?.[0] !== own) || typeof own !== 'string' || !tokens.includes(own)) wrong.push(conn);
    }
    assert.deepEqual(wrong, []);
    assert.equal(pool.connections, 50);
    // Per token: exactly 10 transactions fenced on it.
    for (const t of tokens) assert.equal(pool.log.filter((s) => s.sql === SQL.lockShared && s.values?.[0] === t).length, 10);
  });

  test('the fingerprint is captured when run() starts: the callback cannot switch the transaction to another token', async () => {
    const pool = new FakePool();
    const a = fp();
    const b = fp();
    await inSession(a, () => http(pool).run(async (tx) => {
      assert.throws(() => inSession(b, () => undefined), SessionContextConflictError);
      return business(tx);
    }));
    assert.deepEqual(pool.log.filter((s) => s.sql.startsWith('SELECT pg_advisory_xact_lock_shared')).map((s) => s.values), [[a]]);
  });

  test('L4: after the callback throws or rejects, the context is gone and the next HTTP write without one is refused', async () => {
    const pool = new FakePool();
    const t = fp();
    await assert.rejects(inSession(t, () => http(pool).run(async () => { throw new Error('callback failed'); })), /callback failed/);
    assert.equal(current(), undefined);
    await assert.rejects(inSession(t, () => http(pool).run(async (tx) => { await tx.query('SELECT 1'); await tick(); throw new Error('later'); })), /later/);
    assert.equal(current(), undefined);
    assert.equal(await new Promise((r) => setTimeout(() => r(current()), 5)), undefined, 'a later timer');
    const before = pool.connections;
    await assert.rejects(http(pool).run(business), SessionContextMissingError);
    assert.equal(pool.connections, before);
    assert.equal(pool.committed.length, 0);
    assert.ok(pool.sqlOf(1).includes('ROLLBACK') && pool.sqlOf(2).includes('ROLLBACK'));
  });

  test('the HTTP unit of work keeps the write gate: stopped writes are refused before a connection, also inside a context', async () => {
    const pool = new FakePool();
    await assert.rejects(inSession(fp(), () => http(pool, { writesAllowed: () => false }).run(business)), WritesStoppedError);
    assert.equal(pool.connections, 0);
  });

  test('L6 (G6): the default unit of work is unchanged outside a context, and refuses inside one before any connection', async () => {
    const pool = new FakePool();
    assert.equal(await system(pool).run(business), 'done');
    assert.ok(!pool.log.some((s) => s.sql === SQL.lockShared || s.sql === SQL.lookup), 'no fence statements');
    assert.equal(pool.log[0]?.sql, 'BEGIN ISOLATION LEVEL READ COMMITTED');
    assert.match(pool.log[1]?.sql ?? '', /FOR UPDATE$/);
    const before = pool.connections;
    const err = await inSession(fp(), () => system(pool).run(business)).catch((e: unknown) => e);
    assert.ok(err instanceof SessionContextUnexpectedError);
    assert.equal(err.code, 'session_context_unexpected');
    assert.equal(pool.connections, before);
    assert.equal(pool.committed.length, 1);
  });

  test('C1: logout on the HTTP unit of work with the exclusive fence: exclusive right after BEGIN, never shared, audit lock last', async () => {
    const pool = new FakePool();
    const t = fp();
    await inSession(t, () => http(pool).runExclusive((tx) => revoke(tx, { fp: t, userId: 'op-1', expiresAt: new Date(Date.now() + 3_600_000) })));
    const s = pool.sqlOf(1);
    assert.deepEqual(s.slice(0, 3), ['BEGIN ISOLATION LEVEL READ COMMITTED', SQL.lockExclusive, SQL.lookup]);
    assert.ok(!s.includes(SQL.lockShared), 'never a shared lock first: no shared-to-exclusive upgrade between two logouts');
    assert.deepEqual(pool.log.filter((x) => x.sql === SQL.lockExclusive).map((x) => x.values), [[t], [t]], 'revoke() re-takes the same lock: re-entrant');
    assert.ok(s.indexOf('SELECT pg_advisory_xact_lock($1::int, $2::int)') > s.indexOf(SQL.prune), 'the audit lock last');
    assert.equal(s.at(-1), 'COMMIT');
  });

  test('C1: an already revoked token under the exclusive fence: SessionRevokedError, rolled back, nothing written', async () => {
    const pool = new FakePool();
    const t = fp();
    pool.revoked.add(t);
    let called = false;
    await assert.rejects(inSession(t, () => http(pool).runExclusive(async (tx) => ((called = true), business(tx)))), SessionRevokedError);
    assert.equal(called, false);
    assert.deepEqual(pool.sqlOf(1), ['BEGIN ISOLATION LEVEL READ COMMITTED', SQL.lockExclusive, SQL.lookup, 'ROLLBACK']);
    assert.equal(pool.committed.length, 0);
  });

  test('C1: runExclusive is refused on the default unit of work before any connection; run() still takes the callback only', async () => {
    const pool = new FakePool();
    await assert.rejects(system(pool).runExclusive(business), (e: unknown) => e instanceof TxError && /HTTP unit of work/.test(e.message));
    await assert.rejects(inSession(fp(), () => system(pool).runExclusive(business)), TxError);
    assert.equal(pool.connections, 0);
    assert.equal(UnitOfWork.prototype.run.length, 1);
    assert.equal(UnitOfWork.prototype.runExclusive.length, 1);
    assert.equal(await system(pool).run(business), 'done', 'the default unit of work is unchanged');
    assert.ok(!pool.log.some((x) => x.sql === SQL.lockShared || x.sql === SQL.lockExclusive));
  });
});
