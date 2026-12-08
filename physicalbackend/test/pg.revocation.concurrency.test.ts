// B3 step 7: concurrency and stress of session revocation against a real PostgreSQL test database, through the real HTTP app.
// Barriers sit in the HTTP path and inside the transaction: a test-only pool wrapper (BarrierPool, below) can hold one statement of
// one transaction before or after it runs. No production code is changed or hooked.
//   C1  a draw authorized, held before BEGIN; logout commits; released -> 401, nothing written
//   C2  a draw held inside its transaction after the fence; logout waits (pg_locks granted = false); the draw commits first
//   C3  draws in a loop, logout at a random point, 20 runs: every committed draw is ordered before the revocation, later ones 401
//   C4  30 concurrent sales, logout in the middle: committed sales before the revocation, the rest 401; a retry is 401, not a replay
//   C5  a sale held after its INSERT (round and cartela locked); logout waits; no deadlock with the audit or row locks
//   C6  a settings change held after its PIN check; logout commits; released -> 401, setting unchanged
//   C7  the main admin logs out while an operator keeps writing: only the main admin's token is refused
//   C8  a warm cached identity; logout; the next request -> 401, not served from the cache
//   C9  10 identical writes merged on one delayed admin API answer; logout (on another instance) commits mid-flight -> every write
//       401 at the fence; reads that passed the lookup before the commit are served, later ones 401
//   C10 a real token and a synthetic fingerprint on one lock key: the other's write only waits; logout never refuses it
//   C11 a write holds the fence past the 5 s lock_timeout; logout -> 503, nothing revoked; the retry -> 204
//   A1  200 random logouts and draw, sale and settings writes on shared and distinct tokens: no deadlock, no lock timeout, no 5xx;
//       every request sent after its token's logout -> 401; open /events and /tv/events streams stay in seq order and carry
//       nothing about sessions. The one 403 allowed is pin_locked on a settings write: the limiter counts an attempt before the
//       PIN is compared (src/lib/pinAttempts.ts), so a sixth of the main admin's PIN checks in flight at once is refused.
//       PHYSICAL_TEST_A1_SEED replays a failing seed.
//   A2  after every test: AuditLog.verify() passes and seq has no gaps
//   A4  two concurrent logouts of one token: the second waits, sees the row, rolls back with no audit record, and returns 204
import { describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { createAdminAuthenticator, type RevocationReader } from '../src/auth/authenticator.ts';
import type { PostgresRuntime } from '../src/db/bootPostgres.ts';
import { snapshotEventReads } from '../src/db/eventReader.ts';
import type { SqlClient, SqlPool, SqlResult } from '../src/db/pgTypes.ts';
import { PostgresAuditStore } from '../src/db/postgresAuditStore.ts';
import { RevocationRepository, SQL } from '../src/db/revocationRepository.ts';
import { UnitOfWork } from '../src/db/unitOfWork.ts';
import { AuditLog } from '../src/lib/audit.ts';
import { PhysicalRedis } from '../src/lib/redis.ts';
import { run as inSession } from '../src/lib/sessionContext.ts';
import { EventHub } from '../src/realtime/hub.ts';
import { composeApp, type ServerApp } from '../src/server.ts';
import { jsonResp, makeToken, makeUser, recordingFetch, type MeUser } from './helpers/authFixtures.ts';
import { buildAccessApp, testConfig, type Account } from './helpers/httpAccess.ts';
import { MemoryRedis } from './helpers/memoryRedis.ts';
import { TestDb, pgConfigured, pgTest, type FreshSchema } from './helpers/pgTestDb.ts';
import { useGameFixture } from './helpers/gameFixture.ts';
import { selectPatterns } from './helpers/patternFixture.ts';
import { gate, untilWaiting, type Gate } from './helpers/revocationBarriers.ts';
import { fpOf } from './helpers/sessionTokens.ts';
import { SseReader } from './helpers/sseRead.ts';

let db: TestDb;
const PIN = '482916';
const BEGIN = 'BEGIN ISOLATION LEVEL READ COMMITTED';
const NOT_AUTH = { error: 'Not authenticated' };
const range = (a: number, b: number) => Array.from({ length: b - a + 1 }, (_, i) => a + i);
const rid = (n: number) => `req-${String(n).padStart(8, '0')}`;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const num = async (p: SqlPool, sql: string, values: unknown[] = []) => Number((await p.query(sql, values)).rows[0]?.['n']);
const auditCount = (p: SqlPool, action: string) => num(p, 'SELECT count(*)::int AS n FROM physical_audit WHERE action = $1', [action]);
const seqsOf = async (p: SqlPool, action: string, extra = '', values: unknown[] = []) =>
  (await p.query(`SELECT seq::int AS seq FROM physical_audit WHERE action = $1 ${extra} ORDER BY seq`, [action, ...values])).rows.map((r) => Number(r['seq']));
// The audit seq of the session.revoked record written with this fingerprint's row (same transaction).
const revocationSeq = async (p: SqlPool, fp: string) =>
  num(p, `SELECT a.seq::int AS n FROM physical_session_revocations r JOIN physical_audit a ON a.action = 'session.revoked' AND a.xmin = r.xmin WHERE r.token_fp = $1`, [fp]);

// A pool that can hold one statement of one transaction. Every connect() is one transaction of the unit of work; its statements
// are logged in `txs`. pause(match, when, skip) holds the (skip + 1)-th matching statement, before or after it runs, until released.
interface Held { readonly reached: () => Promise<void>; readonly release: () => void }
class BarrierPool implements SqlPool {
  readonly #inner: SqlPool;
  readonly #pauses: Array<{ match: (sql: string) => boolean; when: 'before' | 'after'; skip: number; reached: Gate; release: Gate }> = [];
  readonly txs: string[][] = [];
  constructor(inner: SqlPool) {
    this.#inner = inner;
  }
  query(text: string, values?: unknown[]): Promise<SqlResult> {
    return this.#inner.query(text, values);
  }
  end(): Promise<void> {
    return this.#inner.end();
  }
  pause(match: (sql: string) => boolean, when: 'before' | 'after', skip = 0): Held {
    const p = { match, when, skip, reached: gate(), release: gate() };
    this.#pauses.push(p);
    return { reached: p.reached.wait, release: p.release.open };
  }
  async #hit(sql: string, when: 'before' | 'after'): Promise<void> {
    for (const p of [...this.#pauses]) {
      if (p.when !== when || !p.match(sql)) continue;
      if (p.skip > 0) {
        p.skip -= 1;
        continue;
      }
      this.#pauses.splice(this.#pauses.indexOf(p), 1);
      p.reached.open();
      await p.release.wait();
    }
  }
  async connect(): Promise<SqlClient> {
    const client = await this.#inner.connect();
    const log: string[] = [];
    this.txs.push(log);
    return {
      query: async (text: string, values?: unknown[]) => {
        await this.#hit(text, 'before');
        log.push(text);
        const r = await client.query(text, values);
        await this.#hit(text, 'after');
        return r;
      },
      release: (destroy?: boolean | Error) => client.release(destroy),
    };
  }
}

describe('B3 step 7: revocation under concurrency, through the real app and a real PostgreSQL test database', () => {
  before(async () => {
    if (pgConfigured) db = await TestDb.open();
  });
  after(async () => {
    await db?.close();
  });

  // A main admin (PIN set, commission set) and an operator with 40 cartelas and one round: selling, or started for draws.
  async function world(f: FreshSchema, opts: { start?: boolean } = {}) {
    const bp = new BarrierPool(f.pool);
    const t = buildAccessApp(bp, { revocations: new RevocationRepository(f.pool) });
    await useGameFixture(f, { auditSecret: t.cfg.auditSecret }); // P5-B1: an active deck, written into this app's audit chain
    const boss = t.account({ isMainAdmin: true });
    const op = t.account({ isMainAdmin: false });
    assert.equal((await t.send('POST', '/pin', boss, { newPin: PIN })).status, 201);
    assert.equal((await t.send('POST', '/operators', boss, { userId: op.user.id, pin: PIN })).status, 201);
    assert.equal((await t.send('PATCH', '/settings/operator_commission_bp', boss, { value: 1500, expectedVersion: 0, pin: PIN })).status, 200);
    assert.equal((await t.send('POST', '/cartelas', op, { cartelas: range(1, 40) })).status, 201);
    let n = 0;
    const sell = (roundId: string, who: Account, cartela: number, requestId = rid(++n)) =>
      t.send('POST', `/rounds/${roundId}/sales`, who, { cartela, playerLabel: 'Abebe', clientRequestId: requestId });
    const newRound = async (start: boolean) => {
      const created = await t.send('POST', '/rounds', op, { drawMode: 'manual-server' });
      assert.equal(created.status, 201, created.text);
      const id = (created.json['round'] as { id: string }).id;
      if (start) {
        for (const c of [1, 2]) assert.equal((await sell(id, op, c)).status, 201);
        await selectPatterns(f, { auditSecret: t.cfg.auditSecret, roundId: id }); // P5-C: so it can start
        const s = await t.send('POST', `/rounds/${id}/start`, op);
        assert.equal(s.status, 200, s.text);
      }
      return id;
    };
    let roundId = await newRound(opts.start === true);
    const drawCount = (id = roundId) => num(f.pool, 'SELECT count(*)::int AS n FROM physical_draws WHERE round_id = $1', [id]);
    const draw = async (who: Account | string, id = roundId) => t.send('POST', `/rounds/${id}/draws`, who, { expectedDrawCount: await drawCount(id) });
    const session = (a: Account) => t.account({ ...a.user }); // another session of the same person
    const logout = (who: Account | string) => t.send('POST', '/logout', who);
    const nextRound = async () => {
      const c = await t.send('POST', `/rounds/${roundId}/cancel`, boss, { reason: 'next run', pin: PIN });
      assert.equal(c.status, 200, c.text);
      roundId = await newRound(true);
      return roundId;
    };
    return { t, bp, boss, op, sell, draw, drawCount, session, logout, nextRound, round: () => roundId };
  }

  // A2: the chain verifies and seq is gap free.
  async function chainIntact(f: FreshSchema, secret: string) {
    const v = await new AuditLog(new PostgresAuditStore(f.pool), secret).verify();
    assert.equal(v.ok, true, JSON.stringify(v));
    const seqs = (await f.pool.query('SELECT seq::int AS seq FROM physical_audit ORDER BY seq')).rows.map((r) => Number(r['seq']));
    assert.ok(seqs.every((s, i) => s === i + 1), 'audit seq has no gaps');
  }

  pgTest('C1: a draw authorized and held before BEGIN; logout commits; released -> 401, no draw row, no audit record', async () => {
    const f = await db.fresh({ poolMax: 8 });
    const w = await world(f, { start: true });
    const draws = await w.drawCount();
    const audits = await num(f.pool, 'SELECT count(*)::int AS n FROM physical_audit');
    const held = w.bp.pause((s) => s === BEGIN, 'before');
    const drawing = w.draw(w.op);
    await held.reached();
    assert.equal((await w.logout(w.op)).status, 204);
    held.release();
    const r = await drawing;
    assert.equal(r.status, 401, r.text);
    assert.deepEqual(r.json, NOT_AUTH);
    assert.equal(await w.drawCount(), draws, 'no draw row');
    assert.equal(await num(f.pool, 'SELECT count(*)::int AS n FROM physical_audit'), audits + 1, 'only the revocation record');
    const tx = w.bp.txs.find((l) => l[0] === BEGIN && l.includes(SQL.lockShared) && l.at(-1) === 'ROLLBACK');
    assert.deepEqual(tx, [BEGIN, SQL.lockShared, SQL.lookup, 'ROLLBACK'], 'refused at the fence, before any business statement');
    await chainIntact(f, w.t.cfg.auditSecret);
  });

  pgTest('C2: a draw held inside its transaction after the fence; logout waits on the lock; the draw commits first, then logout', async () => {
    const f = await db.fresh({ poolMax: 8 });
    const w = await world(f, { start: true });
    const held = w.bp.pause((s) => s === SQL.lookup, 'after');
    const drawing = w.draw(w.op);
    await held.reached();
    let out = false;
    const logout = w.logout(w.op).finally(() => (out = true));
    await untilWaiting(f.pool, 1); // pg_locks: one fence lock with granted = false
    assert.equal(out, false, 'logout waits for the draw');
    held.release();
    assert.equal((await drawing).status, 201);
    assert.equal((await logout).status, 204);
    const drawSeqs = await seqsOf(f.pool, 'draw.number');
    assert.ok(drawSeqs.at(-1)! < (await revocationSeq(f.pool, fpOf(w.op.token))), "the draw's audit seq is below the revocation's");
    assert.equal((await w.draw(w.op)).status, 401, 'the next draw');
    await chainIntact(f, w.t.cfg.auditSecret);
  });

  pgTest('C3: draws in a loop while logout fires at a random point, 20 runs: committed draws precede the revocation, later ones get 401', async () => {
    const f = await db.fresh({ poolMax: 8 });
    const w = await world(f, { start: true });
    for (let run = 0; run < 20; run += 1) {
      const roundId = run === 0 ? w.round() : await w.nextRound();
      const me = w.session(w.op);
      const at = Math.floor(Math.random() * 40);
      const logout = sleep(at).then(() => w.logout(me));
      let committed = 0;
      for (;;) {
        const r = await w.draw(me, roundId);
        if (r.status === 201) committed += 1;
        else {
          assert.equal(r.status, 401, `run ${run}: ${r.text}`);
          break;
        }
        assert.ok(committed < 75, `run ${run}: the logout never took effect`);
      }
      assert.equal((await logout).status, 204);
      assert.equal((await w.draw(me, roundId)).status, 401, `run ${run}: every later draw`);
      const rev = await revocationSeq(f.pool, fpOf(me.token));
      const seqs = await seqsOf(f.pool, 'draw.number', 'AND round_id = $2', [roundId]);
      assert.equal(seqs.length, committed, `run ${run}: one audit record per committed draw`);
      assert.ok(seqs.every((s) => s < rev), `run ${run}: draw seqs ${seqs.join(',')} all below the revocation ${rev}`);
      const order = (await f.pool.query('SELECT seq::int AS seq FROM physical_draws WHERE round_id = $1 ORDER BY seq', [roundId])).rows.map((r) => Number(r['seq']));
      assert.deepEqual(order, range(1, committed), `run ${run}: draw order has no gaps`);
    }
    await chainIntact(f, w.t.cfg.auditSecret);
  });

  pgTest('C4: 30 concurrent sales with logout in the middle: committed sales precede the revocation, the rest 401; no replay after it', async () => {
    const f = await db.fresh({ poolMax: 20 });
    // The revocation lookups and the test's own pg_locks polling on their own pool: the 30 sales may take every connection of the
    // app's pool while they wait, and a poll queued behind them would never see the state it waits for.
    const lookupPool = f.makePool(4);
    const bp = new BarrierPool(f.pool);
    const t = buildAccessApp(bp, { revocations: new RevocationRepository(lookupPool) });
    await useGameFixture(f, { auditSecret: t.cfg.auditSecret }); // P5-B1: an active deck, written into this app's audit chain
    const boss = t.account({ isMainAdmin: true });
    const op = t.account({ isMainAdmin: false });
    assert.equal((await t.send('POST', '/pin', boss, { newPin: PIN })).status, 201);
    assert.equal((await t.send('POST', '/operators', boss, { userId: op.user.id, pin: PIN })).status, 201);
    assert.equal((await t.send('PATCH', '/settings/operator_commission_bp', boss, { value: 1500, expectedVersion: 0, pin: PIN })).status, 200);
    assert.equal((await t.send('POST', '/cartelas', op, { cartelas: range(1, 40) })).status, 201);
    const created = await t.send('POST', '/rounds', op, { drawMode: 'manual-server' });
    const roundId = (created.json['round'] as { id: string }).id;
    const me = t.account({ ...op.user });
    const ids = range(1, 30).map((c) => rid(1000 + c));
    const sell = (c: number) => t.send('POST', `/rounds/${roundId}/sales`, me, { cartela: c, playerLabel: 'Abebe', clientRequestId: ids[c - 1] });
    const rowWaiters = () => num(lookupPool, `SELECT count(DISTINCT pid)::int AS n FROM pg_locks WHERE NOT granted AND locktype IN ('transactionid', 'tuple')`);
    const fenceWaiters = () => num(lookupPool, `SELECT count(*)::int AS n FROM pg_locks WHERE locktype = 'advisory' AND objsubid = 1 AND NOT granted`);
    const until = async (what: string, ok: () => Promise<boolean>) => {
      for (let i = 0; !(await ok()); i += 1) {
        assert.ok(i < 800, what);
        await sleep(5);
      }
    };
    // Wave 1: the first sale is held after its INSERT (round row locked); the other 14 take the shared fence and queue on the round row.
    const held = bp.pause((s) => s.includes('INSERT INTO physical_sales'), 'after');
    const wave1 = range(1, 15).map(sell);
    await held.reached();
    await until('14 sales queue on the round row', async () => (await rowWaiters()) >= 14);
    // The logout queues for the exclusive fence behind the 15 shared holders.
    let out = false;
    const logout = t.send('POST', '/logout', me).finally(() => (out = true));
    await until('logout waits for the exclusive fence', async () => (await fenceWaiters()) >= 1);
    // Wave 2: 15 more sales; those that get a connection now queue for the shared fence behind the logout.
    const wave2 = range(16, 30).map(sell);
    await until('wave 2 queues behind the logout', async () => (await fenceWaiters()) >= 2);
    assert.equal(out, false);
    held.release();
    const results = await Promise.all([...wave1, ...wave2]);
    assert.equal((await logout).status, 204);
    assert.deepEqual(results.slice(0, 15).map((r) => r.status), Array(15).fill(201), 'wave 1 held the fence before the logout: committed');
    assert.deepEqual(results.slice(15).map((r) => r.status), Array(15).fill(401), 'wave 2 came after the logout: refused');
    assert.deepEqual(results[15]!.json, NOT_AUTH);
    assert.equal(await num(f.pool, 'SELECT count(*)::int AS n FROM physical_sales WHERE round_id = $1', [roundId]), 15, 'sold count equals committed sales');
    const saleSeqs = await seqsOf(f.pool, 'sale.created', 'AND round_id = $2', [roundId]);
    assert.equal(saleSeqs.length, 15, 'no partial rows: one audit record per sale');
    const rev = await revocationSeq(f.pool, fpOf(me.token));
    assert.ok(saleSeqs.every((s) => s < rev), 'every committed sale precedes the revocation');
    assert.equal((await sell(1)).status, 401, 'a retry of a committed sale with its clientRequestId: 401, not a replay');
    assert.equal((await sell(20)).status, 401, 'a retry of a refused sale');
    assert.equal(await num(f.pool, 'SELECT count(*)::int AS n FROM physical_sales WHERE round_id = $1', [roundId]), 15);
    assert.equal((await t.send('POST', `/rounds/${roundId}/sales`, op, { cartela: 31, playerLabel: 'Abebe', clientRequestId: rid(3100) })).status, 201, "the operator's other session is unaffected");
    await lookupPool.end();
    await chainIntact(f, t.cfg.auditSecret);
  });

  pgTest('C5: a sale held after its INSERT, holding the round and cartela locks; logout waits; the sale commits first; no deadlock', async () => {
    const f = await db.fresh({ poolMax: 8 });
    const w = await world(f);
    const held = w.bp.pause((s) => s.includes('INSERT INTO physical_sales'), 'after');
    const selling = w.sell(w.round(), w.op, 7);
    await held.reached();
    let out = false;
    const logout = w.logout(w.op).finally(() => (out = true));
    await untilWaiting(f.pool, 1);
    assert.equal(out, false);
    held.release();
    const sale = await selling;
    assert.equal(sale.status, 201, sale.text);
    assert.equal((await logout).status, 204);
    const [saleSeq] = await seqsOf(f.pool, 'sale.created', 'AND round_id = $2', [w.round()]);
    assert.ok(saleSeq! < (await revocationSeq(f.pool, fpOf(w.op.token))));
    assert.equal((await w.sell(w.round(), w.op, 8)).status, 401, 'the next sale');
    await chainIntact(f, w.t.cfg.auditSecret);
  });

  pgTest('C6: a settings change held after its PIN check; logout commits; released -> 401, version and value unchanged', async () => {
    const f = await db.fresh({ poolMax: 8 });
    const w = await world(f);
    const setting = async () => (await f.pool.query(`SELECT value, version::int AS version FROM physical_settings WHERE key = 'operator_commission_bp'`)).rows[0];
    const beforeRow = await setting();
    const beforeAudits = await num(f.pool, `SELECT count(*)::int AS n FROM physical_audit WHERE action LIKE 'setting%'`);
    const held = w.bp.pause((s) => s === BEGIN, 'before', 1); // the PIN check is the first transaction (pin.verified), then the change
    const patching = w.t.send('PATCH', '/settings/operator_commission_bp', w.boss, { value: 2000, expectedVersion: 1, pin: PIN });
    await held.reached();
    assert.equal(await auditCount(f.pool, 'pin.verified') > 0, true);
    assert.equal((await w.logout(w.boss)).status, 204);
    held.release();
    const r = await patching;
    assert.equal(r.status, 401, r.text);
    assert.deepEqual(await setting(), beforeRow);
    assert.equal(await num(f.pool, `SELECT count(*)::int AS n FROM physical_audit WHERE action LIKE 'setting%'`), beforeAudits, 'no settings audit record');
    await chainIntact(f, w.t.cfg.auditSecret);
  });

  pgTest('C7: the main admin logs out while an operator keeps writing: the operator is unaffected, only the admin is refused', async () => {
    const f = await db.fresh({ poolMax: 12 });
    const w = await world(f);
    const [sales, out] = await Promise.all([Promise.all(range(1, 10).map((c) => w.sell(w.round(), w.op, c))), w.logout(w.boss)]);
    assert.deepEqual(sales.map((r) => r.status), Array(10).fill(201));
    assert.equal(out.status, 204);
    assert.equal((await w.t.send('PATCH', '/settings/operator_commission_bp', w.boss, { value: 2000, expectedVersion: 1, pin: PIN })).status, 401);
    assert.equal((await w.t.send('GET', '/session', w.boss)).status, 401);
    assert.equal((await w.sell(w.round(), w.op, 11)).status, 201);
    assert.equal((await w.t.send('GET', '/session', w.op)).status, 200);
    await chainIntact(f, w.t.cfg.auditSecret);
  });

  pgTest('C8: a warm cached identity; logout; the next requests get 401 at once, not served from the cache', async () => {
    const f = await db.fresh();
    const w = await world(f);
    assert.equal((await w.t.send('GET', '/session', w.op)).status, 200);
    const calls = w.t.calls.length;
    assert.equal((await w.t.send('GET', '/session', w.op)).status, 200);
    assert.equal(w.t.calls.length, calls, 'served from the cache');
    assert.equal((await w.logout(w.op)).status, 204);
    assert.equal((await w.t.send('GET', '/session', w.op)).status, 401);
    assert.equal((await w.sell(w.round(), w.op, 5)).status, 401);
    assert.equal(w.t.calls.length, calls, 'no admin API call: the lookup refuses before the cache');
    await chainIntact(f, w.t.cfg.auditSecret);
  });

  pgTest('C9: 10 identical writes merged on one delayed admin API answer; logout commits on another instance mid-flight -> all 401', async () => {
    const f = await db.fresh({ poolMax: 12 });
    const cfg = testConfig();
    await useGameFixture(f, { auditSecret: cfg.auditSecret }); // P5-B1: an active deck, in the chain of these two instances
    const users = new Map<string, MeUser>();
    const held = gate();
    const heldTokens = new Set<string>();
    const lookups = new Map<string, number>();
    const repo = new RevocationRepository(f.pool);
    // Two instances of the composed production app on one database, as two server processes. Instance 1's admin API answer for the
    // held token is delayed until released; instance 2 answers at once.
    const instance = (delayed: boolean) => {
      const { fetchImpl, calls } = recordingFetch(async (call) => {
        const token = (call.headers['authorization'] ?? '').replace(/^Bearer /, '');
        if (delayed && heldTokens.has(token)) await held.wait();
        const user = users.get(token);
        return user ? jsonResp(200, { user }) : jsonResp(401, { error: 'Duplicate session detected' });
      });
      // counted when the lookup has answered: a request counted here has passed step 3 with "not revoked"
      const counting: RevocationReader = { isRevoked: (fp) => repo.isRevoked(fp).then((v) => (lookups.set(fp, (lookups.get(fp) ?? 0) + 1), v)) };
      const redis = new PhysicalRedis(new MemoryRedis());
      const auth = createAdminAuthenticator({ adminApiUrl: cfg.adminApiUrl, redis, fetchImpl, timeoutMs: 10_000, logger: { warn() {} }, revocations: counting });
      const pg = {
        pool: f.pool,
        audit: new AuditLog(new PostgresAuditStore(f.pool), cfg.auditSecret),
        uow: new UnitOfWork({ pool: f.pool, auditSecret: cfg.auditSecret }),
        writesAllowed: () => true,
      } as unknown as PostgresRuntime;
      const hub = new EventHub({ read: snapshotEventReads(f.pool) });
      const app: ServerApp = composeApp(cfg, pg, auth, redis, hub);
      const send = async (method: string, path: string, token: string, body?: unknown) => {
        const res = await app.handle(new Request(`http://localhost${path}`, { method, headers: { Authorization: `Bearer ${token}`, 'content-type': 'application/json' }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) }));
        return { status: res.status, text: await res.text() };
      };
      return { send, calls, hub };
    };
    const one = instance(true);
    const two = instance(false);
    const account = (over: Partial<MeUser>) => {
      const token = makeToken();
      const user = makeUser(over);
      users.set(token, user);
      return { token, user };
    };
    const boss = account({ isMainAdmin: true });
    const op = account({ isMainAdmin: false });
    assert.equal((await two.send('POST', '/pin', boss.token, { newPin: PIN })).status, 201);
    assert.equal((await two.send('POST', '/operators', boss.token, { userId: op.user.id, pin: PIN })).status, 201);
    assert.equal((await two.send('PATCH', '/settings/operator_commission_bp', boss.token, { value: 1500, expectedVersion: 0, pin: PIN })).status, 200);
    assert.equal((await two.send('POST', '/cartelas', op.token, { cartelas: range(1, 10) })).status, 201);
    const created = await two.send('POST', '/rounds', op.token, { drawMode: 'manual-server' });
    const roundId = (JSON.parse(created.text)['round'] as { id: string }).id;
    const me = makeToken();
    users.set(me, op.user);
    heldTokens.add(me);
    const fp = fpOf(me);
    const sale = { cartela: 4, playerLabel: 'Abebe', clientRequestId: rid(4) };
    const writes = range(1, 10).map(() => one.send('POST', `/rounds/${roundId}/sales`, me, sale));
    const reads = range(1, 10).map(() => one.send('GET', '/session', me));
    for (let i = 0; (lookups.get(fp) ?? 0) < 20; i += 1) {
      assert.ok(i < 400, 'all 20 requests have passed the revocation lookup');
      await sleep(5);
    }
    for (let i = 0; one.calls.length < 1; i += 1) {
      assert.ok(i < 400);
      await sleep(5);
    }
    assert.equal(one.calls.length, 1, 'one admin API call for all 20 requests: merged');
    // logout of the same token on instance 2 (its own cache, an immediate admin API answer) commits while instance 1 waits
    assert.equal((await two.send('POST', '/logout', me)).status, 204);
    held.open();
    const w = await Promise.all(writes);
    assert.deepEqual(w.map((r) => r.status), Array(10).fill(401), 'every write refused at the fence');
    assert.deepEqual(JSON.parse(w[0]!.text), NOT_AUTH);
    const r = await Promise.all(reads);
    assert.deepEqual(r.map((x) => x.status), Array(10).fill(200), 'reads that passed the lookup before the commit are served (documented window)');
    assert.equal((await one.send('GET', '/session', me)).status, 401, 'a read after the commit');
    assert.equal(one.calls.length, 1);
    assert.equal(await num(f.pool, 'SELECT count(*)::int AS n FROM physical_sales WHERE round_id = $1', [roundId]), 0);
    await one.hub.close();
    await two.hub.close();
    await chainIntact(f, cfg.auditSecret);
  });

  pgTest("C10: a real token and a synthetic fingerprint on one lock key: logout of the token never refuses the other, which only waits", async () => {
    const f = await db.fresh({ poolMax: 8 });
    const w = await world(f);
    const fpA = fpOf(w.op.token);
    const fpB = `${fpA.slice(0, 16)}${[...fpA.slice(16)].map((c) => (c === 'f' ? 'e' : 'f')).join('')}`;
    assert.notEqual(fpA, fpB);
    const httpUow = new UnitOfWork({ pool: f.pool, auditSecret: w.t.cfg.auditSecret, requireSession: true });
    const writeB = (held?: Gate, reached?: Gate) =>
      inSession(fpB, () =>
        httpUow.run(async (tx) => {
          reached?.open();
          await held?.wait();
          return (await tx.audit.append({ actorId: 'u-b', action: 'b3.test.write', payload: {} })).seq;
        }),
      );
    const hold = gate();
    const reached = gate();
    const b = writeB(hold, reached);
    await reached.wait(); // B holds the shared lock on the common key
    let out = false;
    const logout = w.logout(w.op).finally(() => (out = true));
    await untilWaiting(f.pool, 1);
    assert.equal(out, false, "A's logout waits for B's write");
    hold.open();
    const bSeq = await b;
    assert.equal((await logout).status, 204);
    const t0 = Date.now();
    const again = await writeB();
    assert.ok(Date.now() - t0 < 1000, 'B is not held once the logout committed');
    assert.ok(again > bSeq, 'B is never refused');
    assert.deepEqual((await f.pool.query('SELECT token_fp FROM physical_session_revocations')).rows, [{ token_fp: fpA }]);
    assert.equal((await w.t.send('GET', '/session', w.op)).status, 401);
    await chainIntact(f, w.t.cfg.auditSecret);
  });

  pgTest('C11: a write holds the fence past the 5 s lock_timeout; logout -> 503 and nothing revoked; the retry after it -> 204', async () => {
    const f = await db.fresh({ poolMax: 8 });
    const w = await world(f, { start: true });
    const held = w.bp.pause((s) => s === SQL.lookup, 'after');
    const drawing = w.draw(w.op);
    await held.reached();
    const t0 = Date.now();
    const out = await w.logout(w.op);
    assert.equal(out.status, 503, out.text);
    assert.equal(out.json['code'], 'database_busy');
    assert.ok(Date.now() - t0 >= 4500, 'it waited for the lock timeout');
    assert.equal(await num(f.pool, 'SELECT count(*)::int AS n FROM physical_session_revocations'), 0, 'nothing revoked');
    assert.equal(await auditCount(f.pool, 'session.revoked'), 0);
    held.release();
    assert.equal((await drawing).status, 201, 'the held write commits');
    assert.equal((await w.logout(w.op)).status, 204, 'the retry');
    assert.equal((await w.draw(w.op)).status, 401);
    await chainIntact(f, w.t.cfg.auditSecret);
  });

  pgTest('A4: two concurrent logouts of one token: the second waits, sees the row, rolls back without an audit record, and gets 204', async () => {
    const f = await db.fresh({ poolMax: 8 });
    const w = await world(f);
    const held = w.bp.pause((s) => s === 'COMMIT', 'before');
    const first = w.logout(w.op);
    await held.reached(); // the first logout has written its row and audit record, not yet committed
    let out = false;
    const second = w.logout(w.op).finally(() => (out = true));
    await untilWaiting(f.pool, 1);
    assert.equal(out, false);
    held.release();
    assert.equal((await first).status, 204);
    assert.equal((await second).status, 204);
    const logouts = w.bp.txs.filter((l) => l[1] === SQL.lockExclusive);
    assert.equal(logouts.length, 2);
    assert.equal(logouts[0]!.at(-1), 'COMMIT');
    assert.deepEqual(logouts[1], [BEGIN, SQL.lockExclusive, SQL.lookup, 'ROLLBACK'], 'the second: lock, sees the row, rollback');
    assert.equal(await num(f.pool, 'SELECT count(*)::int AS n FROM physical_session_revocations'), 1);
    assert.equal(await auditCount(f.pool, 'session.revoked'), 1);
    await chainIntact(f, w.t.cfg.auditSecret);
  });

  pgTest('A1: 200 random logouts and draw, sale and settings writes on shared and distinct tokens: no deadlock, no lock timeout, no 5xx', async () => {
    const f = await db.fresh({ poolMax: 12 });
    const w = await world(f);
    const fixedSeed = process.env['PHYSICAL_TEST_A1_SEED'];
    let seed = fixedSeed === undefined ? randomBytes(4).readUInt32LE(0) : Number(fixedSeed) >>> 0;
    const seedText = `seed ${seed}`;
    const rand = () => {
      seed = (seed + 0x6d2b79f5) >>> 0;
      let x = seed;
      x = Math.imul(x ^ (x >>> 15), x | 1);
      x ^= x + Math.imul(x ^ (x >>> 7), x | 61);
      return ((x ^ (x >>> 14)) >>> 0) / 4294967296;
    };
    const pick = <T>(xs: readonly T[]) => xs[Math.floor(rand() * xs.length)]!;
    // A stream session that is never logged out: /events and /tv/events stay open throughout.
    const watcher = w.session(w.op);
    const open = async (path: string) => {
      const res = await w.t.app.handle(new Request(`http://localhost${path}`, { headers: { Authorization: `Bearer ${watcher.token}` } }));
      assert.equal(res.status, 200, path);
      return new SseReader(res.body!);
    };
    const streams = [await open('/events'), await open('/tv/events')];
    const revokedAt = new Map<string, number>();
    const late: string[] = [];
    const statuses = new Map<number, number>();
    const refused: string[] = []; // every 403, with its body
    let pinLocked = 0; // the 403s that are pin_locked on a settings write
    let cartela = 0;
    let requestNo = 5000;
    const settingVersion = async () => num(f.pool, `SELECT version::int AS n FROM physical_settings WHERE key = 'operator_commission_bp'`);
    for (const phase of ['sales', 'draws'] as const) {
      if (phase === 'draws') {
        await w.nextRound(); // cancels the selling round and starts a new one
      }
      const ops = range(1, 6).map(() => w.session(w.op)); // shared: several sessions of one operator
      const bosses = range(1, 3).map(() => w.session(w.boss));
      const tokens = [...ops, ...bosses];
      for (let batch = 0; batch < 10; batch += 1) {
        const work = range(1, 10).map(async () => {
          const r = rand();
          const who = r < 0.55 ? pick(ops) : r < 0.75 ? pick(bosses) : pick(tokens);
          const sentAt = Date.now();
          let res: { status: number; text: string };
          if (r < 0.55) {
            res = phase === 'sales' && cartela < 40 ? await w.sell(w.round(), who, ++cartela, rid(++requestNo)) : await w.draw(who);
          } else if (r < 0.75) {
            res = await w.t.send('PATCH', '/settings/operator_commission_bp', who, { value: 1000 + Math.floor(rand() * 2000), expectedVersion: await settingVersion(), pin: PIN });
            if (res.status === 403 && (JSON.parse(res.text) as { code?: unknown }).code === 'pin_locked') pinLocked += 1;
          } else {
            res = await w.logout(who);
            if (res.status === 204 && !revokedAt.has(who.token)) revokedAt.set(who.token, Date.now());
          }
          statuses.set(res.status, (statuses.get(res.status) ?? 0) + 1);
          if (res.status === 403) refused.push(res.text);
          const at = revokedAt.get(who.token);
          if (at !== undefined && sentAt > at && res.status !== 401 && res.status !== 204) late.push(`${res.status} ${res.text}`);
        });
        await Promise.all(work);
      }
    }
    const seen = [...statuses.keys()].sort();
    assert.equal([...statuses.values()].reduce((a, b) => a + b, 0), 200);
    assert.ok(seen.every((s) => [200, 201, 204, 401, 403, 409].includes(s)), `${seedText}: statuses ${JSON.stringify(Object.fromEntries(statuses))}`);
    assert.equal(refused.length, pinLocked, `${seedText}: a 403 other than pin_locked on a settings write: ${refused.join(' | ')}`);
    assert.deepEqual(late, [], `${seedText}: a request sent after its token's logout was not refused`);
    assert.ok(!w.t.logs.some((l) => /40P01|55P03|deadlock|lock timeout/i.test(l)), `${seedText}: ${w.t.logs.join('\n')}`);
    await sleep(300);
    for (const s of streams) {
      assert.equal(s.done, false, 'the watcher session was never revoked: its streams stay open');
      const ids = s.events.map((m) => Number(m.id)).filter((n) => Number.isFinite(n) && n > 0);
      assert.ok(ids.every((id, i) => i === 0 || id > ids[i - 1]!), 'events in seq order');
      assert.doesNotMatch(s.raw, /session|revoked|token_fp/i, 'nothing about sessions on the event or TV stream');
      for (const t of revokedAt.keys()) assert.ok(!s.raw.includes(t) && !s.raw.includes(fpOf(t)));
    }
    await w.t.hub.close();
    await chainIntact(f, w.t.cfg.auditSecret);
  });
});
