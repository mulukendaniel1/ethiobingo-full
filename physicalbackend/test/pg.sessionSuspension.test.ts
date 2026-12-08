// B3b corrections: migration 0013 (a suspension ends the session for good), its rollback script, and the LOCK ORDER of
// src/services/accountSessionService.ts, against a real PostgreSQL test database (physical*_test on port 5434 only, a throw-away pt_*
// schema per test). No real Redis: the attempt limiter runs on the in-memory double.
//   - 0013: end_ck takes 'suspended'; ending a session as suspended needs subscription.suspended/reinstated for that user AND the
//     subscription row changed in the same transaction; an audit record alone is refused
//   - rollback: no suspended session -> 0012's check and function exactly; suspended sessions -> 0012's function, the wider check
//     kept (NOTICE), rows untouched; either way 0013 applies again; a held lock makes it time out with nothing changed; code without
//     0013 refuses to start on a 0013 schema (so the backend is stopped first)
//   - lock order: an operator write in progress and a removal or suspension of that operator finish without a deadlock; a sign-in
//     racing a password change, a logout, a suspension or a removal never deadlocks and never leaves an open session on a suspended
//     or removed account
import { describe, before, after, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { tokenFingerprint } from '../src/auth/bearer.ts';
import type { AdminIdentity } from '../src/auth/types.ts';
import { PostgresAccountRepository, type StoredAccount } from '../src/db/accountRepository.ts';
import { loadMigrations, runMigrations } from '../src/db/migrate.ts';
import type { SqlPool } from '../src/db/pgTypes.ts';
import { SessionRevokedError, UnitOfWork } from '../src/db/unitOfWork.ts';
import { newAccountId } from '../src/domain/account.ts';
import { LoginAttemptsUnavailableError, RedisLoginAttemptLimiter } from '../src/lib/loginAttempts.ts';
import { hashPassword } from '../src/lib/passwordHash.ts';
import { PhysicalRedis } from '../src/lib/redis.ts';
import * as sessionContext from '../src/lib/sessionContext.ts';
import { AccountSessionError, AccountSessionService, type IssuedSession } from '../src/services/accountSessionService.ts';
import { OperatorService } from '../src/services/operatorService.ts';
import { SubscriptionService } from '../src/services/subscriptionService.ts';
import { MemoryRedis } from './helpers/memoryRedis.ts';
import { TestDb, pgConfigured, pgTest, type FreshSchema } from './helpers/pgTestDb.ts';

const SECRET = 'test-audit-secret-0123456789abcdef-0013';
const ADMIN = 'localmainadmin0000000001';
const TEMP_PW = 'Tsehay-Gate7River';
const NEW_PW = 'Blue-Nile42Morning';
const VENUE = { ip: '192.168.1.20' };
const ROLLBACK_SQL = readFileSync(fileURLToPath(new URL('../src/db/rollback/0013_physical_session_suspension.rollback.sql', import.meta.url)), 'utf8');
const ROLLBACK_0014_SQL = readFileSync(fileURLToPath(new URL('../src/db/rollback/0014_physical_win_pending.rollback.sql', import.meta.url)), 'utf8');
const ROLLBACK_0015_SQL = readFileSync(fileURLToPath(new URL('../src/db/rollback/0015_physical_win_verification.rollback.sql', import.meta.url)), 'utf8');
const ROLLBACK_0016_SQL = readFileSync(fileURLToPath(new URL('../src/db/rollback/0016_physical_settlements.rollback.sql', import.meta.url)), 'utf8'); // W2
const ROLLBACK_0017_SQL = readFileSync(fileURLToPath(new URL('../src/db/rollback/0017_physical_payouts.rollback.sql', import.meta.url)), 'utf8'); // W2
const ROLLBACK_0018_SQL = readFileSync(fileURLToPath(new URL('../src/db/rollback/0018_physical_refunds.rollback.sql', import.meta.url)), 'utf8'); // W2
const ROLLBACK_0019_SQL = readFileSync(fileURLToPath(new URL('../src/db/rollback/0019_physical_round_close.rollback.sql', import.meta.url)), 'utf8'); // P5-H
const ROLLBACK_0020_SQL = readFileSync(fileURLToPath(new URL('../src/db/rollback/0020_physical_win_pattern_cells.rollback.sql', import.meta.url)), 'utf8'); // plan v4 patternCells
const UP_TO_0012 = loadMigrations().filter((m) => m.id <= '0012');

let db: TestDb;
let TEMP_HASH = '';
let NEW_HASH = '';
let REF_0012: { def: string; src: string } = { def: '', src: '' }; // end_ck and the commit check as 0012 alone writes them

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));
const PENDING = Symbol('pending');
const within = <T>(p: Promise<T>, ms: number): Promise<T | typeof PENDING> => Promise.race<T | typeof PENDING>([p, sleep(ms).then(() => PENDING as typeof PENDING)]);
type Settled = { ok: true; value: unknown } | { ok: false; error: unknown };
const settle = (p: Promise<unknown>): Promise<Settled> => p.then((value) => ({ ok: true as const, value }), (error: unknown) => ({ ok: false as const, error }));
const isDeadlock = (s: Settled) => !s.ok && /40P01|deadlock/i.test(`${(s.error as { code?: unknown })?.code ?? ''} ${(s.error as Error)?.message ?? ''}`);

async function shape(pool: SqlPool): Promise<{ def: string; src: string }> {
  const def = await pool.query(`SELECT pg_get_constraintdef(c.oid) AS d FROM pg_constraint c WHERE c.conname = 'physical_account_sessions_end_ck'
    AND c.conrelid = 'physical_account_sessions'::regclass`);
  const src = await pool.query(`SELECT p.prosrc AS s FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
    WHERE n.nspname = current_schema() AND p.proname = 'physical_account_sessions_commit_check'`);
  return { def: String(def.rows[0]?.['d']), src: String(src.rows[0]?.['s']) };
}
const recorded0013 = async (pool: SqlPool) => Number((await pool.query(`SELECT count(*)::int AS n FROM physical_schema_migrations WHERE id = '0013'`)).rows[0]?.['n']);

// W1b, W1c: 0015, then 0014 are rolled back first (each script refuses while a later migration is recorded). Their own refusals are
// tested in test/pg.winVerification.test.ts and test/pg.winPending.test.ts; here they only clear the way, once.
async function without0014(pool: SqlPool): Promise<void> {
  if (Number((await pool.query(`SELECT count(*)::int AS n FROM physical_schema_migrations WHERE id = '0014'`)).rows[0]?.['n']) === 0) return;
  const client = await pool.connect();
  try {
    for (const [id, sql] of [['0020', ROLLBACK_0020_SQL], ['0019', ROLLBACK_0019_SQL], ['0018', ROLLBACK_0018_SQL], ['0017', ROLLBACK_0017_SQL], ['0016', ROLLBACK_0016_SQL]] as const) { // W2 and P5-H: newest first
      if (Number((await client.query(`SELECT count(*)::int AS n FROM physical_schema_migrations WHERE id = $1`, [id])).rows[0]?.['n']) > 0) await client.query(sql);
    }
    if (Number((await client.query(`SELECT count(*)::int AS n FROM physical_schema_migrations WHERE id = '0015'`)).rows[0]?.['n']) > 0) await client.query(ROLLBACK_0015_SQL);
    await client.query(ROLLBACK_0014_SQL);
  } finally {
    client.release(true);
  }
}

async function runRollback(pool: SqlPool): Promise<void> {
  await without0014(pool);
  const client = await pool.connect();
  try {
    await client.query(ROLLBACK_SQL);
  } catch (err) {
    await client.query('ROLLBACK').catch(() => undefined);
    throw err;
  } finally {
    client.release(true);
  }
}

describe('B3b corrections: migration 0013, its rollback and the lock order against a real PostgreSQL test database', () => {
  before(async () => {
    TEMP_HASH = await hashPassword(TEMP_PW);
    NEW_HASH = await hashPassword(NEW_PW);
    if (!pgConfigured) return;
    db = await TestDb.open();
    const ref = await db.fresh({ poolMax: 2, migrate: false });
    await runMigrations(ref.pool, { lockKey: ref.lockKey, migrations: UP_TO_0012 });
    REF_0012 = await shape(ref.pool);
    await ref.pool.end();
  });
  after(async () => {
    await db?.close();
  });
  let current: FreshSchema | undefined;
  afterEach(async () => {
    await current?.pool.end().catch(() => undefined);
    current = undefined;
  });

  async function world(poolMax = 8) {
    const f = (current = await db.fresh({ poolMax }));
    const pool = f.pool;
    const uow = new UnitOfWork({ pool, auditSecret: SECRET, requireSession: true });
    const loginUow = new UnitOfWork({ pool, auditSecret: SECRET });
    const accounts = new AccountSessionService({ uow, loginUow, db: pool, attempts: new RedisLoginAttemptLimiter(new PhysicalRedis(new MemoryRedis())), hash: async () => NEW_HASH });
    const adminOperators = new OperatorService({ uow: loginUow, db: pool });
    const adminSubs = new SubscriptionService({ uow: loginUow, pool });
    await adminSubs.changePlan({ actorId: ADMIN, code: '7d', priceSantim: 10_000, active: true, expectedVersion: 1 });
    // An account on the allowlist with a paid subscription (version 1), signed in once.
    const operator = async (): Promise<{ account: StoredAccount; issued: IssuedSession }> => {
      const userId = newAccountId();
      const account = await loginUow.run(async (tx) => {
        const a = await new PostgresAccountRepository(tx).insertAccount({
          userId, username: `op${randomBytes(4).toString('hex')}`, phoneE164: `+2519${String(randomBytes(4).readUInt32BE() % 1e8).padStart(8, '0')}`,
          fullName: 'Abebe Kebede', location: 'Bole, Addis Ababa', passwordHash: TEMP_HASH, createdBy: ADMIN,
        });
        await tx.audit.append({ actorId: ADMIN, action: 'account.created', payload: { userId, username: a.username, version: 1 } });
        return a;
      });
      await adminOperators.add({ actorId: ADMIN, userId });
      const p = await adminSubs.submitPayment({ actorId: userId, plan: '7d', provider: 'cash', transactionId: null, priceSantim: 10_000 });
      await adminSubs.approvePayment({ actorId: ADMIN, paymentId: p.payment.id, reason: 'cash counted', expectedVersion: 1 });
      const issued = await accounts.login({ username: account.username, password: TEMP_PW }, VENUE);
      return { account, issued };
    };
    const identity = (i: IssuedSession): AdminIdentity => ({ userId: i.account.userId, isMainAdmin: false, physical: { sessionId: i.session.sessionId, mustChangePassword: i.account.mustChangePassword } });
    const asSession = <T>(i: IssuedSession, fn: () => Promise<T>, opts: { logoutOnly?: boolean } = {}) =>
      sessionContext.run(tokenFingerprint(i.token), fn, { local: true, logoutOnly: opts.logoutOnly === true });
    const open = async (userId: string) => Number((await pool.query(`SELECT count(*)::int AS n FROM physical_account_sessions WHERE user_id = $1 AND ended_at IS NULL`, [userId])).rows[0]?.['n']);
    const reasons = async (userId: string) => (await pool.query(`SELECT end_reason FROM physical_account_sessions WHERE user_id = $1 ORDER BY created_at, session_id`, [userId])).rows.map((r) => r['end_reason']);
    return { f, pool, uow, loginUow, accounts, adminOperators, adminSubs, operator, identity, asSession, open, reasons };
  }

  // ---- migration 0013

  pgTest('0013 is recorded: end_ck takes suspended; the commit check names subscription.suspended/reinstated and the subscription row', async () => {
    const w = await world(3);
    assert.equal(await recorded0013(w.pool), 1);
    const now = await shape(w.pool);
    assert.match(now.def, /'suspended'::text/);
    assert.doesNotMatch(REF_0012.def, /suspended/);
    assert.match(now.src, /WHEN 'suspended' THEN ARRAY\['subscription\.suspended', 'subscription\.reinstated'\]/);
    assert.match(now.src, /physical_operator_subscriptions s WHERE s\.user_id = NEW\.user_id AND s\.xmin = pg_current_xact_id\(\)::xid/);
    assert.match(now.src, /unknown end reason/);
  });

  pgTest('0013: an audit record alone cannot end a session as suspended; nor can a suspension of someone else; the real suspension can', async () => {
    const w = await world(4);
    const { account, issued } = await w.operator();
    const other = await w.operator();
    // (Changing a subscription row by hand is refused by migration 0011 itself: the "row changed" half is shown by the real
    // suspension below.)
    const endAs = (actions: Array<{ action: string; userId: string }>) => w.loginUow.run(async (tx) => {
      await new PostgresAccountRepository(tx).endSession(issued.session.sessionId, 'suspended');
      for (const a of actions) await tx.audit.append({ actorId: ADMIN, action: a.action, payload: { userId: a.userId } });
    });
    await assert.rejects(endAs([{ action: 'subscription.suspended', userId: account.userId }]), /ended \(suspended\) without a suspension or reinstatement in the same transaction/);
    await assert.rejects(endAs([{ action: 'subscription.reinstated', userId: account.userId }]), /without a suspension or reinstatement in the same transaction/);
    await assert.rejects(endAs([{ action: 'account.note', userId: account.userId }]), /ended \(suspended\) without a matching subscription\.suspended audit record/);
    await assert.rejects(endAs([{ action: 'subscription.suspended', userId: other.account.userId }]), /without a matching subscription\.suspended/);
    assert.equal(await w.open(account.userId), 1, 'nothing ended');
    await w.adminSubs.suspend({ actorId: ADMIN, userId: account.userId, reason: 'test', expectedVersion: 1 });
    assert.deepEqual(await w.reasons(account.userId), ['suspended']);
    assert.equal(await w.open(other.account.userId), 1, 'the other operator keeps working');
  });

  // ---- rollback script

  pgTest('rollback, no suspended session: end_ck and the commit check equal 0012 exactly; the 0013 row goes; 0013 applies again', async () => {
    const w = await world(3);
    const { account } = await w.operator();
    const before = Number((await w.pool.query('SELECT count(*)::int AS n FROM physical_audit')).rows[0]?.['n']);
    await runRollback(w.pool);
    assert.deepEqual(await shape(w.pool), REF_0012);
    assert.equal(await recorded0013(w.pool), 0);
    assert.equal(Number((await w.pool.query('SELECT count(*)::int AS n FROM physical_audit')).rows[0]?.['n']), before, 'the audit log is untouched');
    assert.equal(await w.open(account.userId), 1, 'sessions are untouched');
    assert.deepEqual((await runMigrations(w.pool, { lockKey: w.f.lockKey })).applied, ['0013', '0014', '0015', '0016', '0017', '0018', '0019', '0020']);
    assert.match((await shape(w.pool)).def, /suspended/);
  });

  pgTest('rollback, suspended sessions exist: 0012 function, the wider end_ck kept with a NOTICE, rows untouched; 0013 applies again', async () => {
    const w = await world(3);
    const { account } = await w.operator();
    await w.adminSubs.suspend({ actorId: ADMIN, userId: account.userId, reason: 'test', expectedVersion: 1 });
    await runRollback(w.pool);
    const now = await shape(w.pool);
    assert.equal(now.src, REF_0012.src);
    assert.match(now.def, /suspended/);
    // The test pool wrapper exposes no notices: the script's NOTICE is checked in its text, the outcome above.
    assert.match(ROLLBACK_SQL, /RAISE NOTICE 'rollback 0013: % session\(s\) ended as suspended; the wider physical_account_sessions_end_ck is kept', n;/);
    assert.deepEqual(await w.reasons(account.userId), ['suspended']);
    assert.equal(await recorded0013(w.pool), 0);
    assert.deepEqual((await runMigrations(w.pool, { lockKey: w.f.lockKey })).applied, ['0013', '0014', '0015', '0016', '0017', '0018', '0019', '0020']);
    assert.match((await shape(w.pool)).src, /WHEN 'suspended'/);
  });

  pgTest('rollback: refused where 0013 is not recorded; a transaction holding the sessions table makes it time out after 10 s with nothing changed', async () => {
    const w = await world(4);
    const holder = await w.pool.connect();
    try {
      await holder.query('BEGIN');
      await holder.query('SELECT count(*) FROM physical_account_sessions');
      const started = Date.now();
      const r = await settle(runRollback(w.pool));
      const waited = Date.now() - started;
      assert.equal(r.ok, false);
      assert.equal((r as { error: { code?: unknown } }).error.code, '55P03', 'lock_not_available');
      assert.ok(waited >= 9_000 && waited < 14_000, `waited ${waited} ms`);
    } finally {
      await holder.query('ROLLBACK').catch(() => undefined);
      holder.release();
    }
    assert.equal(await recorded0013(w.pool), 1);
    assert.match((await shape(w.pool)).src, /WHEN 'suspended'/);
    await runRollback(w.pool);
    await assert.rejects(runRollback(w.pool), /rollback 0013: migration 0013 is not recorded here/);
  });

  pgTest('code without 0013 refuses to start on a 0013 schema (so the backend is stopped before the rollback)', async () => {
    const w = await world(3);
    await assert.rejects(runMigrations(w.pool, { lockKey: w.f.lockKey, migrations: UP_TO_0012 }), /0013 is recorded in the database but its file is missing/);
    assert.equal(await recorded0013(w.pool), 1);
  });

  // ---- lock order

  pgTest('D-a: an operator write in progress, then its removal and (another operator) its suspension: no deadlock; the write commits first, later writes are refused', async () => {
    const w = await world(8);
    for (const kind of ['remove', 'suspend'] as const) {
      const { account, issued } = await w.operator();
      let release!: () => void;
      const gate = new Promise<void>((r) => { release = r; });
      let started!: () => void;
      const fenced = new Promise<void>((r) => { started = r; });
      // The operator's write holds its own fence (shared, from the start), waits, and only then reads the allowlist and subscription.
      const write = settle(w.asSession(issued, () => w.uow.run(async (tx) => {
        started();
        await gate;
        await tx.query(`SELECT 1 FROM physical_operators WHERE user_id = $1 AND removed_at IS NULL FOR SHARE`, [account.userId]);
        await tx.query(`SELECT 1 FROM physical_operator_subscriptions WHERE user_id = $1 FOR SHARE`, [account.userId]);
        await tx.audit.append({ actorId: account.userId, action: 'account.note', payload: { userId: account.userId } });
      })));
      await fenced;
      const admin = settle(kind === 'remove'
        ? w.adminOperators.remove({ actorId: ADMIN, userId: account.userId })
        : w.adminSubs.suspend({ actorId: ADMIN, userId: account.userId, reason: 'test', expectedVersion: 1 }));
      assert.equal(await within(admin, 500), PENDING, `${kind} waits for the write's fence before touching any row`);
      release();
      const [ws, as] = await Promise.all([write, admin]);
      assert.ok(ws.ok, `${kind}: the write committed: ${String((ws as { error?: unknown }).error)}`);
      assert.ok(as.ok, `${kind}: ${String((as as { error?: unknown }).error)}`);
      assert.deepEqual(await w.reasons(account.userId), [kind === 'remove' ? 'disabled' : 'suspended']);
      await assert.rejects(w.asSession(issued, () => w.uow.run(async (tx) => {
        await tx.audit.append({ actorId: account.userId, action: 'account.note', payload: { userId: account.userId } });
      })), SessionRevokedError);
    }
  });

  pgTest('D-b and D-c: a sign-in racing a password change or a logout of the same session never deadlocks; at most one session stays open', async () => {
    const w = await world(8);
    for (let round = 0; round < 4; round += 1) {
      const { account, issued } = await w.operator();
      const signIn = settle(w.accounts.login({ username: account.username, password: TEMP_PW }, VENUE));
      const other = round % 2 === 0
        ? settle(w.asSession(issued, () => w.accounts.changePassword(w.identity(issued), { currentPassword: TEMP_PW, newPassword: NEW_PW, confirmPassword: NEW_PW })))
        : settle(w.asSession(issued, () => w.accounts.logoutToken(tokenFingerprint(issued.token)), { logoutOnly: true }));
      const results = await Promise.all([signIn, other]);
      for (const r of results) {
        assert.ok(!isDeadlock(r), `round ${round}: deadlock`);
        if (!r.ok) {
          const e = r.error as { code?: unknown };
          assert.ok(r.error instanceof SessionRevokedError || (r.error instanceof AccountSessionError && ['version_conflict', 'invalid_credentials'].includes(String(e.code))),
            `round ${round}: unexpected ${String(r.error)}`);
        }
      }
      assert.ok((await w.open(account.userId)) <= 1, `round ${round}`);
    }
  });

  pgTest('R-1: a sign-in racing a suspension or a removal never leaves an open session on the suspended or removed account', async () => {
    const w = await world(8);
    for (let round = 0; round < 6; round += 1) {
      const { account } = await w.operator();
      const kind = round % 2 === 0 ? 'suspend' : 'remove';
      const signIn = settle(w.accounts.login({ username: account.username, password: TEMP_PW }, VENUE));
      const admin = settle(kind === 'suspend'
        ? w.adminSubs.suspend({ actorId: ADMIN, userId: account.userId, reason: 'test', expectedVersion: 1 })
        : w.adminOperators.remove({ actorId: ADMIN, userId: account.userId }));
      const [s, a] = await Promise.all([signIn, admin]);
      assert.ok(!isDeadlock(s) && !isDeadlock(a), `round ${round}: deadlock`);
      assert.ok(a.ok, `round ${round} ${kind}: ${String((a as { error?: unknown }).error)}`);
      if (!s.ok) assert.ok(s.error instanceof AccountSessionError && ['subscription_suspended', 'account_disabled'].includes(String((s.error as { code?: unknown }).code)), String(s.error));
      assert.equal(await w.open(account.userId), 0, `round ${round} ${kind}: no open session remains`);
    }
  });

  pgTest('sign-in fails closed without a client address; logout of a session needs nothing but the token', async () => {
    const w = await world(4);
    const { account, issued } = await w.operator();
    await assert.rejects(w.accounts.login({ username: account.username, password: TEMP_PW }, { ip: null }), LoginAttemptsUnavailableError);
    await w.adminSubs.suspend({ actorId: ADMIN, userId: account.userId, reason: 'test', expectedVersion: 1 });
    assert.equal(await w.asSession(issued, () => w.accounts.logoutToken(tokenFingerprint(issued.token)), { logoutOnly: true }), false, 'already ended by the suspension');
  });
});
