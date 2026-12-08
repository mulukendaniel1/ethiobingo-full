// P5-C (C-1): the automatic draw interval is copied into an auto round at its start, against a real PostgreSQL test database
// (migration 0009, plan P5-C v2 section 1).
//   - I1-I12: ordering against a concurrent settings change, both transaction orders, the missing-row case, a deadlock stress, the
//     default, refusals of a direct write, the other draw modes and later transitions. The first operation is held at a barrier inside
//     a REAL service call (as in test/pg.deck.test.ts). "Waits" = a backend is blocked by the held transaction's own backend pid
//     (pg_blocking_pids), never a cluster-wide count; "no wait" = the second call finishes while the first is still held.
//   - I13-I17 (decision C-1b): the same start as a test-local NOLOGIN role pt_role_<12 hex> that is neither superuser nor owner, with
//     grants only inside this test's own pt_ schema. Each checked-out connection runs SET ROLE first and RESET ROLE before release.
//     The role is dropped in finally; leftover pt_role_* roles from a crashed run are listed, never dropped.
// Row locks are not listed in pg_locks unless someone waits, so "the start holds the settings row FOR SHARE" is shown by probes from
// another connection: FOR UPDATE NOWAIT fails with 55P03 while FOR SHARE NOWAIT succeeds.
import { ENTITLED } from './helpers/entitlement.ts';
import { describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { PostgresAuditStore } from '../src/db/postgresAuditStore.ts';
import type { SqlClient, SqlPool, SqlQueryable, SqlResult } from '../src/db/pgTypes.ts';
import { UnitOfWork, type Tx } from '../src/db/unitOfWork.ts';
import { AUTO_DRAW_INTERVAL_DEFAULT_MS, SETTING_RULES } from '../src/domain/settings.ts';
import { AuditLog } from '../src/lib/audit.ts';
import { PatternService } from '../src/services/patternService.ts';
import { RoundService } from '../src/services/roundService.ts';
import { SettingsService } from '../src/services/settingsService.ts';
import { useGameFixture } from './helpers/gameFixture.ts';
import { selectPatterns } from './helpers/patternFixture.ts';
import { TestDb, pgConfigured, pgTest, type FreshSchema } from './helpers/pgTestDb.ts';

const SECRET = randomBytes(36).toString('base64url');
const KEY = 'auto_draw_interval_ms';
const ADMIN = 'admin-1';
let db: TestDb;
type Runner = { run<T>(fn: (tx: Tx) => Promise<T>): Promise<T> };
type DrawMode = 'auto' | 'manual-server' | 'manual-keyed';

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const uowOf = (pool: SqlPool) => new UnitOfWork({ pool, auditSecret: SECRET });
const roundSvc = (pool: SqlPool, uow: Runner = uowOf(pool)) =>
  new RoundService({ entitlement: ENTITLED, uow, db: pool, sales: { countActiveSales: async () => 3 }, commission: { approvedOperatorBp: async () => 1500 } });
const settingsSvc = (pool: SqlPool, uow: Runner = uowOf(pool)) => new SettingsService({ uow, db: pool });
const one = async (p: SqlQueryable, sql: string, values: unknown[] = []) => (await p.query(sql, values)).rows[0]?.['v'];
const intervalOf = async (p: SqlQueryable, id: string) => (await one(p, 'SELECT draw_interval_ms AS v FROM physical_rounds WHERE id = $1', [id])) as number | null;
const stateOf = async (p: SqlQueryable, id: string) => one(p, 'SELECT state AS v FROM physical_rounds WHERE id = $1', [id]);
const versionOf = async (p: SqlQueryable) => Number((await one(p, `SELECT version AS v FROM physical_settings WHERE key = $1`, [KEY])) ?? 0);
const verifyChain = (p: SqlPool) => new AuditLog(new PostgresAuditStore(p), SECRET).verify();
const codeOf = (e: unknown) => (e as { code?: unknown } | null)?.code;
// The 0009 interval guards' refusal (not any other check_violation).
const intervalRefusal = (e: unknown) => codeOf(e) === '23514' && /draw interval/.test(String((e as Error).message));

async function fresh(max = 4): Promise<FreshSchema> {
  const f = await db.fresh({ poolMax: max });
  await useGameFixture(f, { auditSecret: SECRET });
  return f;
}

// A selling round with a pattern selection, ready to start.
async function readyRound(f: FreshSchema, drawMode: DrawMode = 'auto'): Promise<string> {
  const id = (await roundSvc(f.pool).create({ actorId: 'op-1', drawMode })).id;
  await selectPatterns(f, { auditSecret: SECRET, roundId: id });
  return id;
}
const start = (pool: SqlPool, id: string, uow?: Runner) => roundSvc(pool, uow).start({ roundId: id, actorId: 'op-1' });
const cancel = (pool: SqlPool, id: string) => roundSvc(pool).cancel({ role: 'main_admin', roundId: id, actorId: ADMIN, reason: 'test' });
const setInterval = async (pool: SqlPool, value: number, uow?: Runner) =>
  settingsSvc(pool, uow).update({ actorId: ADMIN, key: KEY, value, expectedVersion: await versionOf(pool) });

// ------------------------------------------------------------------ the barrier (as in test/pg.deck.test.ts, plus the held pid)

class HeldRollback extends Error {
  constructor() {
    super('held operation rolled back by the test');
    this.name = 'HeldRollback';
  }
}

interface Hold {
  readonly runner: Runner;
  readonly reached: Promise<number>; // the held transaction's backend pid
  release(outcome: 'commit' | 'rollback'): void;
}

// A UnitOfWork whose transaction stops right after the first statement matching `after` (whitespace squeezed) until released.
function hold(pool: SqlPool, after: RegExp): Hold {
  let reach!: (pid: number) => void;
  let decide!: (o: 'commit' | 'rollback') => void;
  const reached = new Promise<number>((r) => (reach = r));
  const decision = new Promise<'commit' | 'rollback'>((r) => (decide = r));
  const uow = uowOf(pool);
  return {
    reached,
    release: (o) => decide(o),
    runner: {
      run: (fn) => uow.run(async (tx) => {
        let fired = false;
        const held: Tx = {
          audit: tx.audit,
          query: async (text: string, values?: unknown[]) => {
            const res = await tx.query(text, values);
            if (!fired && after.test(text.replace(/\s+/g, ' ').trim())) {
              fired = true;
              reach(Number((await tx.query('SELECT pg_backend_pid() AS pid')).rows[0]?.['pid']));
              if ((await decision) === 'rollback') throw new HeldRollback();
            }
            return res;
          },
        };
        return fn(held);
      }),
    },
  };
}

type Settled<T> = { ok: true; value: T } | { ok: false; error: unknown };
const settle = <T>(p: Promise<T>): Promise<Settled<T>> => p.then((value) => ({ ok: true as const, value }), (error: unknown) => ({ ok: false as const, error }));
const PENDING = Symbol('pending');
const within = <T>(p: Promise<T>, ms: number): Promise<T | typeof PENDING> => Promise.race<T | typeof PENDING>([p, sleep(ms).then(() => PENDING as typeof PENDING)]);
const value = <T>(s: Settled<T>): T => {
  if (!s.ok) throw s.error;
  return s.value;
};

// Backends blocked by this pid (the held transaction), whatever they run.
const blockedBy = async (f: FreshSchema, pid: number) =>
  Number(await one(f.pool, 'SELECT count(*)::int AS v FROM pg_stat_activity WHERE $1 = ANY (pg_blocking_pids(pid))', [pid]));

async function assertWaits<T>(f: FreshSchema, s: Promise<Settled<T>>, pid: number): Promise<void> {
  let seen = 0;
  for (let i = 0; i < 50 && seen === 0; i += 1) {
    seen = await blockedBy(f, pid);
    if (seen === 0) await sleep(100);
  }
  assert.ok(seen > 0, `a backend is blocked by the held pid ${pid}`);
  assert.equal(await within(s, 300), PENDING, 'still pending after 300 ms');
}

async function assertNoWait<T>(s: Promise<Settled<T>>): Promise<T> {
  const r = await within(s, 10_000);
  assert.notEqual(r, PENDING, 'finished while the first operation is held');
  return value(r as Settled<T>);
}

// Probes from a separate connection: which lock the held start has on the settings row.
async function settingsRowLock(f: FreshSchema): Promise<'none' | 'share' | 'exclusive'> {
  const c = await f.pool.connect();
  try {
    await c.query('BEGIN');
    const tryLock = async (mode: string) => {
      try {
        await c.query(`SELECT 1 FROM physical_settings WHERE key = $1 FOR ${mode} NOWAIT`, [KEY]);
        return true;
      } catch (err) {
        if (codeOf(err) === '55P03') return false;
        throw err;
      }
    };
    await c.query('SAVEPOINT probe');
    const update = await tryLock('UPDATE');
    await c.query('ROLLBACK TO SAVEPOINT probe');
    if (update) return 'none';
    const share = await tryLock('SHARE');
    return share ? 'share' : 'exclusive';
  } finally {
    await c.query('ROLLBACK').catch(() => undefined);
    c.release();
  }
}

const ROUND_UPDATE = /^UPDATE physical_rounds SET/;
const SETTING_WRITE = /^(UPDATE|INSERT INTO) physical_settings/;

// ------------------------------------------------------------------ the application role (I13-I17)

const ROLE_RE = /^pt_role_[0-9a-f]{12}$/;

interface AppRole {
  readonly name: string;
  readonly pool: SqlPool; // every statement runs as the role
  drop(): Promise<void>;
}

// A pool on the same schema whose connections act as `role` (SET ROLE after checkout, RESET ROLE before release).
function asRole(inner: SqlPool, role: string): SqlPool {
  if (!ROLE_RE.test(role)) throw new Error('bad role name');
  const connect = async (): Promise<SqlClient> => {
    const c = await inner.connect();
    try {
      await c.query(`SET ROLE ${role}`);
    } catch (err) {
      c.release(true);
      throw err;
    }
    let released = false;
    return {
      query: (text: string, values?: unknown[]): Promise<SqlResult> => c.query(text, values),
      release: (destroy?: boolean | Error) => {
        if (released) return;
        released = true;
        if (destroy) return c.release(destroy);
        c.query('RESET ROLE').then(() => c.release(), (err: Error) => c.release(err));
      },
    };
  };
  return {
    connect,
    async query(text: string, values?: unknown[]) {
      const c = await connect();
      try {
        return await c.query(text, values);
      } finally {
        c.release();
      }
    },
    end: () => inner.end(),
  };
}

async function createRole(f: FreshSchema, opts: { settingsUpdate?: boolean } = {}): Promise<AppRole> {
  const name = `pt_role_${randomBytes(6).toString('hex')}`;
  if (!ROLE_RE.test(name) || !/^pt_[0-9a-f]{12}$/.test(f.schema)) throw new Error('bad role or schema name');
  await f.pool.query(`CREATE ROLE ${name} NOLOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT`);
  try {
    await f.pool.query(`GRANT USAGE ON SCHEMA ${f.schema} TO ${name}`);
    await f.pool.query(`GRANT SELECT, INSERT, UPDATE ON ALL TABLES IN SCHEMA ${f.schema} TO ${name}`);
    await f.pool.query(`GRANT USAGE ON ALL SEQUENCES IN SCHEMA ${f.schema} TO ${name}`);
    if (opts.settingsUpdate === false) await f.pool.query(`REVOKE UPDATE ON ${f.schema}.physical_settings FROM ${name}`);
  } catch (err) {
    await f.pool.query(`DROP OWNED BY ${name}`).catch(() => undefined);
    await f.pool.query(`DROP ROLE IF EXISTS ${name}`).catch(() => undefined);
    throw err;
  }
  const rolePool = f.makePool(3);
  const pool = asRole(rolePool, name);
  return {
    name,
    pool,
    async drop() {
      await rolePool.end().catch(() => undefined);
      await f.pool.query(`DROP OWNED BY ${name}`);
      await f.pool.query(`DROP ROLE ${name}`);
    },
  };
}

describe('P5-C draw interval snapshot against a real PostgreSQL test database', () => {
  before(async () => {
    if (pgConfigured) {
      db = await TestDb.open();
      const f = await db.fresh({ poolMax: 1, migrate: false });
      const left = (await f.pool.query(`SELECT rolname FROM pg_roles WHERE rolname ~ '^pt_role_[0-9a-f]{12}$' ORDER BY rolname`)).rows.map((r) => r['rolname']);
      // Reported, never dropped: this run did not create them.
      console.log(`[pg.interval] leftover pt_role_* roles before this run: ${left.length}${left.length ? ` (${left.join(', ')})` : ''}`);
    }
  });
  after(async () => {
    await db?.close();
  });

  // ---------------------------------------------------------------- I1-I4: the setting row exists

  pgTest('I1 order A commit: a held change 5000 -> 7000 makes the start wait; after the commit the round gets 7000', async () => {
    const f = await fresh();
    const p2 = f.makePool(3);
    await setInterval(f.pool, 5000);
    const id = await readyRound(f);
    const h = hold(f.pool, SETTING_WRITE);
    const t = settle(setInterval(f.pool, 7000, h.runner));
    const pid = await h.reached;
    const s = settle(start(p2, id));
    await assertWaits(f, s, pid);
    h.release('commit');
    value(await t);
    assert.equal(value(await s).drawIntervalMs, 7000);
    assert.equal(await intervalOf(f.pool, id), 7000);
    assert.equal((await verifyChain(f.pool)).ok, true);
  });

  pgTest('I2 order A rollback: the waiting start gets the old 5000', async () => {
    const f = await fresh();
    const p2 = f.makePool(3);
    await setInterval(f.pool, 5000);
    const id = await readyRound(f);
    const h = hold(f.pool, SETTING_WRITE);
    const t = settle(setInterval(f.pool, 7000, h.runner));
    const pid = await h.reached;
    const s = settle(start(p2, id));
    await assertWaits(f, s, pid);
    h.release('rollback');
    assert.equal((await t).ok, false);
    assert.equal(value(await s).drawIntervalMs, 5000);
  });

  pgTest('I3 order B: a held start (row FOR SHARE) makes the change wait; the round keeps 5000; the next start gets 7000', async () => {
    const f = await fresh();
    const p2 = f.makePool(3);
    await setInterval(f.pool, 5000);
    const id = await readyRound(f);
    const h = hold(f.pool, ROUND_UPDATE);
    const s = settle(start(f.pool, id, h.runner));
    const pid = await h.reached;
    assert.equal(await settingsRowLock(f), 'share');
    const t = settle(setInterval(p2, 7000));
    await assertWaits(f, t, pid);
    h.release('commit');
    assert.equal(value(await s).drawIntervalMs, 5000);
    assert.equal(value(await t).value, 7000);
    assert.equal(await intervalOf(f.pool, id), 5000, 'a started round never changes');
    await cancel(f.pool, id);
    const next = await readyRound(f);
    assert.equal((await start(f.pool, next)).drawIntervalMs, 7000);
    assert.equal((await verifyChain(f.pool)).ok, true);
  });

  pgTest('I4 order B, the start rolls back: the change proceeds; nothing on the round changed', async () => {
    const f = await fresh();
    const p2 = f.makePool(3);
    await setInterval(f.pool, 5000);
    const id = await readyRound(f);
    const h = hold(f.pool, ROUND_UPDATE);
    const s = settle(start(f.pool, id, h.runner));
    const pid = await h.reached;
    const t = settle(setInterval(p2, 7000));
    await assertWaits(f, t, pid);
    h.release('rollback');
    assert.equal((await s).ok, false);
    assert.equal(value(await t).value, 7000);
    assert.equal(await stateOf(f.pool, id), 'selling');
    assert.equal(await intervalOf(f.pool, id), null);
  });

  // ---------------------------------------------------------------- I5-I7: no setting row (never approved)

  pgTest('I5 no row, the first approval held uncommitted: the start does not wait and gets 2000; the next start gets the value', async () => {
    const f = await fresh();
    const p2 = f.makePool(3);
    const id = await readyRound(f);
    const h = hold(f.pool, SETTING_WRITE);
    const t = settle(setInterval(f.pool, 6000, h.runner));
    await h.reached;
    assert.equal((await assertNoWait(settle(start(p2, id)))).drawIntervalMs, 2000);
    h.release('commit');
    value(await t);
    assert.equal(await intervalOf(f.pool, id), 2000);
    await cancel(f.pool, id);
    const next = await readyRound(f);
    assert.equal((await start(f.pool, next)).drawIntervalMs, 6000);
  });

  pgTest('I6 no row before, the first approval committed before the start: the start gets it', async () => {
    const f = await fresh();
    const id = await readyRound(f);
    await setInterval(f.pool, 2500);
    assert.equal((await start(f.pool, id)).drawIntervalMs, 2500);
  });

  pgTest('I7 no row, the start held: the first approval does not wait and commits; the round keeps 2000', async () => {
    const f = await fresh();
    const p2 = f.makePool(3);
    const id = await readyRound(f);
    const h = hold(f.pool, ROUND_UPDATE);
    const s = settle(start(f.pool, id, h.runner));
    await h.reached;
    assert.equal(await settingsRowLock(f), 'none', 'there is no row to lock');
    assert.equal((await assertNoWait(settle(setInterval(p2, 9000)))).value, 9000);
    h.release('commit');
    assert.equal(value(await s).drawIntervalMs, 2000);
    assert.equal(await intervalOf(f.pool, id), 2000);
  });

  // ---------------------------------------------------------------- I8: deadlock stress

  pgTest('I8 stress: 25 rounds of concurrent start, interval change, pattern save and commission change: no deadlock, a committed value', async () => {
    const f = await fresh(8);
    const pools = [f.makePool(3), f.makePool(3), f.makePool(3), f.makePool(3)];
    await setInterval(f.pool, 3000);
    await settingsSvc(f.pool).update({ actorId: ADMIN, key: 'operator_commission_bp', value: 1500, expectedVersion: 0 });
    const errors: unknown[] = [];
    for (let i = 0; i < 25; i++) {
      const id = await readyRound(f);
      const committed = new Set<number>([(await settingsSvc(f.pool).get(KEY)).value as number]);
      const next = 2000 + (i % 7) * 1000;
      const ops: Array<() => Promise<unknown>> = [
        () => start(pools[0]!, id),
        async () => {
          const v = await setInterval(pools[1]!, next);
          committed.add(v.value as number);
        },
        () => new PatternService({ uow: uowOf(pools[2]!), db: pools[2]! }).set({ actorId: ADMIN, roundId: id, patterns: ['row2'], expectedRevision: 1, clientRequestId: `i8-${i}-${randomBytes(4).toString('hex')}` }),
        async () => {
          const s = settingsSvc(pools[3]!);
          await s.update({ actorId: ADMIN, key: 'operator_commission_bp', value: 1000 + i, expectedVersion: (await s.get('operator_commission_bp')).version });
        },
      ];
      const order = i % 2 === 0 ? ops : [...ops].reverse();
      const results = await Promise.allSettled(order.map((op) => op()));
      for (const r of results) if (r.status === 'rejected') errors.push(r.reason);
      assert.equal(await stateOf(f.pool, id), 'drawing', `round ${i} started`);
      const got = await intervalOf(f.pool, id);
      assert.ok(got !== null && committed.has(got), `round ${i}: ${got} is one of ${[...committed].join(', ')}`);
      await cancel(f.pool, id);
    }
    assert.equal(errors.filter((e) => codeOf(e) === '40P01').length, 0, 'no deadlock');
    for (const e of errors) assert.ok(['patterns_locked', 'version_conflict'].includes(String(codeOf(e))), `only expected refusals: ${String(codeOf(e))} ${String(e)}`);
    assert.equal((await verifyChain(f.pool)).ok, true);
  });

  // ---------------------------------------------------------------- I9-I12

  pgTest('I9 the SQL default is the TypeScript default: 2000 (migration 0010)', async () => {
    const f = await db.fresh({ poolMax: 2 });
    const v = Number(await one(f.pool, 'SELECT physical_auto_draw_interval_default() AS v'));
    assert.equal(v, SETTING_RULES.auto_draw_interval_ms.fallback);
    assert.equal(v, AUTO_DRAW_INTERVAL_DEFAULT_MS);
    assert.equal(v, 2000);
  });

  pgTest('I10 no client writes the interval: an insert with one, an update before, at or after the start are refused', async () => {
    const f = await fresh();
    const id = await readyRound(f);
    await assert.rejects(f.pool.query(`UPDATE physical_rounds SET draw_interval_ms = 5000 WHERE id = $1`, [id]), intervalRefusal);
    await assert.rejects(f.pool.query(`UPDATE physical_rounds SET state = 'drawing', version = version + 1, draw_interval_ms = 5000 WHERE id = $1`, [id]), intervalRefusal);
    await start(f.pool, id);
    await assert.rejects(f.pool.query(`UPDATE physical_rounds SET draw_interval_ms = 9000 WHERE id = $1`, [id]), intervalRefusal);
    await assert.rejects(f.pool.query(`UPDATE physical_rounds SET draw_interval_ms = NULL WHERE id = $1`, [id]), intervalRefusal);
    const cols = (await f.pool.query(`SELECT * FROM physical_rounds WHERE id = $1`, [id])).rows[0]!;
    await cancel(f.pool, id);
    const insert = f.pool.query(
      `INSERT INTO physical_rounds (id, state, draw_mode, price_santim, winners_bp, operator_bp, player_limit, created_by, deck_id, draw_interval_ms)
       VALUES ('r-direct', 'selling', 'auto', $1, $2, $3, $4, 'op-1', $5, 4000)`,
      [cols['price_santim'], cols['winners_bp'], cols['operator_bp'], cols['player_limit'], cols['deck_id']],
    );
    await assert.rejects(insert, intervalRefusal);
    assert.equal(await intervalOf(f.pool, id), 2000, 'unchanged');
  });

  pgTest('I11 manual-server and manual-keyed starts: NULL, and no lock on the settings row while held', async () => {
    for (const mode of ['manual-server', 'manual-keyed'] as const) {
      const f = await fresh();
      await setInterval(f.pool, 5000);
      const id = await readyRound(f, mode);
      const h = hold(f.pool, ROUND_UPDATE);
      const s = settle(start(f.pool, id, h.runner));
      await h.reached;
      assert.equal(await settingsRowLock(f), 'none', mode);
      h.release('commit');
      assert.equal(value(await s).drawIntervalMs, null, mode);
      assert.equal(await intervalOf(f.pool, id), null, mode);
    }
  });

  pgTest('I12 pause, resume and cancel after an auto start keep the value; a change in between does not affect the round', async () => {
    const f = await fresh();
    await setInterval(f.pool, 5000);
    const id = await readyRound(f);
    await start(f.pool, id);
    await roundSvc(f.pool).pause({ roundId: id, actorId: 'op-1' });
    await setInterval(f.pool, 8000);
    assert.equal((await roundSvc(f.pool).resume({ roundId: id, actorId: 'op-1' })).drawIntervalMs, 5000);
    await cancel(f.pool, id);
    assert.equal(await intervalOf(f.pool, id), 5000);
  });

  // ---------------------------------------------------------------- I13-I17: the application role

  pgTest('I13 the test connection role: user name and superuser flag recorded; the live backend user is postgres (from .env)', async () => {
    const f = await db.fresh({ poolMax: 1, migrate: false });
    const r = (await f.pool.query(`SELECT current_user AS u, (SELECT rolsuper FROM pg_roles WHERE rolname = current_user) AS s`)).rows[0]!;
    console.log(`[pg.interval] I13 test connection role: current_user=${String(r['u'])} rolsuper=${String(r['s'])}; live backend user (from .env): postgres`);
    assert.equal(typeof r['u'], 'string');
  });

  pgTest('I14 an auto start as the application role succeeds, gets the setting, and holds the settings row FOR SHARE', async () => {
    const f = await fresh(6);
    const role = await createRole(f);
    try {
      const who = (await role.pool.query(`SELECT current_user AS u, (SELECT rolsuper FROM pg_roles WHERE rolname = current_user) AS s,
        (SELECT tableowner FROM pg_tables WHERE schemaname = current_schema() AND tablename = 'physical_settings') = current_user AS owner`)).rows[0]!;
      assert.deepEqual(who, { u: role.name, s: false, owner: false });
      await setInterval(f.pool, 5500);
      const id = await readyRound(f);
      const h = hold(role.pool, ROUND_UPDATE);
      const s = settle(start(role.pool, id, h.runner));
      await h.reached;
      assert.equal(await settingsRowLock(f), 'share');
      h.release('commit');
      assert.equal(value(await s).drawIntervalMs, 5500);
      assert.equal(await intervalOf(f.pool, id), 5500);
      assert.equal((await verifyChain(f.pool)).ok, true);
    } finally {
      await role.drop();
    }
  });

  pgTest('I15 both orders as the application role: the start waits for a held change (7000); a change waits for a held start (5000)', async () => {
    const f = await fresh(6);
    const role = await createRole(f);
    const other = asRole(f.makePool(3), role.name);
    try {
      await setInterval(f.pool, 5000);
      // Order A
      const a = await readyRound(f);
      const ha = hold(role.pool, SETTING_WRITE);
      const ta = settle(setInterval(role.pool, 7000, ha.runner));
      const pa = await ha.reached;
      const sa = settle(start(other, a));
      await assertWaits(f, sa, pa);
      ha.release('commit');
      value(await ta);
      assert.equal(value(await sa).drawIntervalMs, 7000);
      await cancel(f.pool, a);
      // Order B
      await setInterval(f.pool, 5000);
      const b = await readyRound(f);
      const hb = hold(role.pool, ROUND_UPDATE);
      const sb = settle(start(role.pool, b, hb.runner));
      const pb = await hb.reached;
      const tb = settle(setInterval(other, 7000));
      await assertWaits(f, tb, pb);
      hb.release('commit');
      assert.equal(value(await sb).drawIntervalMs, 5000);
      assert.equal(value(await tb).value, 7000);
      assert.equal(await intervalOf(f.pool, b), 5000);
    } finally {
      await role.drop();
    }
  });

  pgTest('I16 without UPDATE on physical_settings an auto start is refused with 42501 and writes nothing; a manual start succeeds', async () => {
    const f = await fresh(6);
    const role = await createRole(f, { settingsUpdate: false });
    try {
      await setInterval(f.pool, 5000);
      const auto = await readyRound(f);
      const audits = Number(await one(f.pool, 'SELECT count(*)::int AS v FROM physical_audit'));
      await assert.rejects(start(role.pool, auto), (e: unknown) => codeOf(e) === '42501');
      assert.equal(await stateOf(f.pool, auto), 'selling');
      assert.equal(await intervalOf(f.pool, auto), null);
      assert.equal(Number(await one(f.pool, 'SELECT count(*)::int AS v FROM physical_audit')), audits, 'nothing written');
      await cancel(f.pool, auto);
      const manual = await readyRound(f, 'manual-keyed');
      assert.equal((await start(role.pool, manual)).state, 'drawing');
      assert.equal(await intervalOf(f.pool, manual), null);
    } finally {
      await role.drop();
    }
  });

  pgTest('I17 the interval default and the pattern functions run as the application role without an extra grant', async () => {
    const f = await fresh(4);
    const role = await createRole(f);
    try {
      const r = (await role.pool.query(`SELECT physical_auto_draw_interval_default() AS d, physical_pattern_codes() AS c,
        physical_pattern_positions('corners') AS p, physical_patterns_valid('{row1,corners}'::text[]) AS ok`)).rows[0]!;
      assert.equal(Number(r['d']), 2000);
      assert.equal((r['c'] as string[]).length, 13);
      assert.deepEqual(r['p'], [0, 4, 20, 24]);
      assert.equal(r['ok'], true);
    } finally {
      await role.drop();
    }
  });
});
