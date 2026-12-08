// B3a: migration 0012 (operator accounts and sessions) and src/db/accountRepository.ts against a real PostgreSQL test database
// (physical*_test on port 5434 only, a throw-away pt_* schema per test).
//   - the formats, reserved names and end reasons equal src/domain/account.ts;
//   - every write needs its audit record from the same transaction (and the right actor, userId, version or sessionId);
//   - an account starts at version 1 with a temporary password; afterwards only the password changes, version + 1, a new hash;
//   - username and phone are unique (also when two creations race); at most one open session per account (also when two logins race);
//   - a session is 12 hours, can only be ended once, with a reason; nothing is ever deleted or truncated;
//   - the repository never hands out a hash except through the credentials reads; the audit chain verifies;
//   - the password hash column takes only an Argon2id PHC string with at least the approved parameters;
//   - the rollback script (outside the migrations folder): refused while an account exists; otherwise apply -> roll back -> apply;
//     a creation still in progress makes it wait and, once committed, makes it refuse; a creation held too long makes it time out.
import { describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createHash, randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { AuditLog } from '../src/lib/audit.ts';
import { PostgresAuditStore } from '../src/db/postgresAuditStore.ts';
import { UnitOfWork, type Tx } from '../src/db/unitOfWork.ts';
import type { SqlPool } from '../src/db/pgTypes.ts';
import { runMigrations } from '../src/db/migrate.ts';
import { AccountConflictError, PostgresAccountRepository, type StoredAccount } from '../src/db/accountRepository.ts';
import { newAccountId, newSessionId, RESERVED_USERNAMES, SESSION_END_ACTION, SESSION_END_REASONS, type SessionEndReason } from '../src/domain/account.ts';
import { hashPassword, verifyPassword } from '../src/lib/passwordHash.ts';
import { TestDb, pgConfigured, pgTest, type FreshSchema } from './helpers/pgTestDb.ts';

const SECRET = 'test-audit-secret-0123456789abcdef-0012';
const ADMIN = 'localmainadmin0000000001';
const ROLLBACK_SQL = readFileSync(fileURLToPath(new URL('../src/db/rollback/0012_physical_operator_accounts.rollback.sql', import.meta.url)), 'utf8');
const ROLLBACK_0013_SQL = readFileSync(fileURLToPath(new URL('../src/db/rollback/0013_physical_session_suspension.rollback.sql', import.meta.url)), 'utf8');
const ROLLBACK_0014_SQL = readFileSync(fileURLToPath(new URL('../src/db/rollback/0014_physical_win_pending.rollback.sql', import.meta.url)), 'utf8');
const ROLLBACK_0015_SQL = readFileSync(fileURLToPath(new URL('../src/db/rollback/0015_physical_win_verification.rollback.sql', import.meta.url)), 'utf8');
const ROLLBACK_0016_SQL = readFileSync(fileURLToPath(new URL('../src/db/rollback/0016_physical_settlements.rollback.sql', import.meta.url)), 'utf8'); // W2
const ROLLBACK_0017_SQL = readFileSync(fileURLToPath(new URL('../src/db/rollback/0017_physical_payouts.rollback.sql', import.meta.url)), 'utf8'); // W2
const ROLLBACK_0018_SQL = readFileSync(fileURLToPath(new URL('../src/db/rollback/0018_physical_refunds.rollback.sql', import.meta.url)), 'utf8'); // W2
const ROLLBACK_0019_SQL = readFileSync(fileURLToPath(new URL('../src/db/rollback/0019_physical_round_close.rollback.sql', import.meta.url)), 'utf8'); // P5-H
const ROLLBACK_0020_SQL = readFileSync(fileURLToPath(new URL('../src/db/rollback/0020_physical_win_pattern_cells.rollback.sql', import.meta.url)), 'utf8'); // plan v4 patternCells

let db: TestDb;
let HASH_A = '';
let HASH_B = '';
const uow = (pool: SqlPool) => new UnitOfWork({ pool, auditSecret: SECRET });
const one = async (pool: SqlPool, sql: string, values: unknown[] = []) => (await pool.query(sql, values)).rows[0] ?? {};
const count = async (pool: SqlPool, sql: string, values: unknown[] = []) => Number((await one(pool, sql, values))['n']);
const tokenHash = () => createHash('sha256').update(randomBytes(32)).digest('hex');

async function refused(p: Promise<unknown>, re: RegExp) {
  await assert.rejects(p, (err: unknown) => {
    assert.match(err instanceof Error ? err.message : String(err), re);
    return true;
  });
}

// ---- the writes the services of B3b and B3c will make, each with its audit record

interface Create { userId?: string; username?: string; phone?: string; actor?: string; audit?: 'ok' | 'none' | 'wrong_actor' | 'wrong_version' }
async function createAccount(pool: SqlPool, o: Create = {}): Promise<StoredAccount> {
  const userId = o.userId ?? newAccountId();
  const actor = o.actor ?? ADMIN;
  return uow(pool).run(async (tx) => {
    const a = await new PostgresAccountRepository(tx).insertAccount({
      userId, username: o.username ?? `op${randomBytes(4).toString('hex')}`, phoneE164: o.phone ?? `+2519${String(randomBytes(4).readUInt32BE() % 1e8).padStart(8, '0')}`,
      fullName: 'Abebe Kebede', location: 'Bole, Addis Ababa', passwordHash: HASH_A, createdBy: actor,
    });
    const audit = o.audit ?? 'ok';
    if (audit === 'none') await tx.audit.append({ actorId: actor, action: 'account.note', payload: { userId } });
    else {
      await tx.audit.append({
        actorId: audit === 'wrong_actor' ? 'someone-else' : actor, action: 'account.created',
        payload: { userId, username: a.username, phone: '***' + a.phoneE164.slice(-4), version: audit === 'wrong_version' ? 2 : 1 },
      });
    }
    return a;
  });
}

async function setPassword(pool: SqlPool, userId: string, temporary: boolean, expected: number, o: { actor?: string; action?: string; hash?: string } = {}) {
  return uow(pool).run(async (tx) => {
    const a = await new PostgresAccountRepository(tx).setPassword(userId, o.hash ?? (expected % 2 === 1 ? HASH_B : HASH_A), temporary, expected);
    await tx.audit.append({
      actorId: o.actor ?? (temporary ? ADMIN : userId), action: o.action ?? (temporary ? 'account.password.reset' : 'account.password.changed'),
      payload: { userId, version: expected + 1 },
    });
    return a;
  });
}

async function login(pool: SqlPool, userId: string, o: { action?: string; actor?: string; sessionId?: string; endPrevious?: SessionEndReason | null } = {}) {
  const sessionId = o.sessionId ?? newSessionId();
  return uow(pool).run(async (tx) => {
    const repo = new PostgresAccountRepository(tx);
    if (o.endPrevious) await repo.endOpenSessions(userId, o.endPrevious);
    const s = await repo.insertSession({ sessionId, tokenSha256: tokenHash(), userId });
    await tx.audit.append({ actorId: o.actor ?? userId, action: o.action ?? 'account.login', payload: { userId, sessionId } });
    return s;
  });
}

async function endWith(pool: SqlPool, sessionId: string, userId: string, reason: SessionEndReason, o: { action?: string; actor?: string } = {}) {
  return uow(pool).run(async (tx) => {
    const s = await new PostgresAccountRepository(tx).endSession(sessionId, reason);
    await tx.audit.append({ actorId: o.actor ?? userId, action: o.action ?? SESSION_END_ACTION[reason], payload: { userId, sessionId } });
    return s;
  });
}

// Raw SQL plus one unrelated audit record, so the unit of work commits and the database's own check is what refuses.
async function rawWrite(pool: SqlPool, sql: string, values: unknown[] = []) {
  await uow(pool).run(async (tx: Tx) => {
    await tx.query(sql, values);
    await tx.audit.append({ actorId: ADMIN, action: 'account.note', payload: { note: 'raw' } });
  });
}

describe('B3a migration 0012: operator accounts and sessions against a real PostgreSQL test database', () => {
  before(async () => {
    HASH_A = await hashPassword('Tsehay-Gate7River');
    HASH_B = await hashPassword('Blue-Nile42Morning');
    if (pgConfigured) db = await TestDb.open();
  });
  after(async () => {
    await db?.close();
  });

  pgTest('0012 is recorded; the formats, reserved names and end reasons equal src/domain/account.ts', async () => {
    const f: FreshSchema = await db.fresh({ poolMax: 3 });
    assert.equal(String((await one(f.pool, `SELECT name FROM physical_schema_migrations WHERE id = '0012'`))['name']), 'physical_operator_accounts');
    for (const u of RESERVED_USERNAMES) await refused(createAccount(f.pool, { username: u }), /username_ck/);
    for (const u of ['ab', 'Abebe', '1abc', 'ab c', `a${'b'.repeat(32)}`]) await refused(createAccount(f.pool, { username: u }), /username_ck/);
    for (const p of ['0911223344', '+251811223344', '+25191122334', '+2519112233445']) await refused(createAccount(f.pool, { phone: p }), /phone_ck/);
    await refused(createAccount(f.pool, { userId: 'op-1001' }), /id_ck/);
    const a = await createAccount(f.pool);
    for (const reason of SESSION_END_REASONS) {
      const s = await login(f.pool, a.userId, { endPrevious: null });
      if (reason === 'suspended') {
        // 0013: its audit record alone is not enough; the subscription row must change in the same transaction
        // (test/pg.sessionSuspension.test.ts ends a session this way through a real suspension).
        await refused(endWith(f.pool, s.sessionId, a.userId, reason, { actor: ADMIN }), /ended \(suspended\) without a suspension or reinstatement/);
        assert.equal((await endWith(f.pool, s.sessionId, a.userId, 'logout'))?.endReason, 'logout');
        continue;
      }
      const ended = await endWith(f.pool, s.sessionId, a.userId, reason, reason === 'reset' || reason === 'disabled' ? { actor: ADMIN } : {});
      assert.equal(ended?.endReason, reason);
    }
    await refused(rawWrite(f.pool, `INSERT INTO physical_account_sessions (session_id, token_sha256, user_id, created_at, expires_at, ended_at, end_reason)
      VALUES ($1, $2, $3, now(), now() + interval '12 hours', now(), 'timeout')`, [newSessionId(), tokenHash(), a.userId]), /end_ck|starts open/);
    await f.pool.end();
  });

  pgTest('creation: version 1, temporary password, account.created by the creator naming the user and version 1', async () => {
    const f = await db.fresh({ poolMax: 3 });
    const a = await createAccount(f.pool);
    assert.deepEqual([a.version, a.mustChangePassword, a.createdBy], [1, true, ADMIN]);
    assert.ok(!('passwordHash' in a) && !JSON.stringify(a).includes('$argon2'), 'the account shape carries no hash');
    await refused(createAccount(f.pool, { audit: 'none' }), /without a matching account\.created audit record/);
    await refused(createAccount(f.pool, { audit: 'wrong_actor' }), /without a matching account\.created/);
    await refused(createAccount(f.pool, { audit: 'wrong_version' }), /without a matching account\.created/);
    const id = newAccountId();
    await refused(rawWrite(f.pool, `INSERT INTO physical_operator_accounts (user_id, username, phone_e164, full_name, location, password_hash, must_change_password, created_by, version)
      VALUES ($1, 'kebede', '+251922334455', 'Kebede A', 'Adama', $2, false, $3, 1)`, [id, HASH_A, ADMIN]), /starts at version 1 with a temporary password/);
    const [, , , params, salt, hash] = HASH_A.split('$');
    assert.equal(params, 'm=19456,t=2,p=1');
    const hashLike = (head: string, p = params!, s = salt!, h = hash!) => `$${head}$${p}$${s}$${h}`;
    for (const [why, value] of [
      ['plain text', 'Plain-Password1!'],
      ['the old scrypt format', `scrypt$65536$8$1$${'A'.repeat(22)}$${'A'.repeat(86)}`],
      ['argon2i', hashLike('argon2i$v=19')],
      ['argon2d', hashLike('argon2d$v=19')],
      ['version 16', hashLike('argon2id$v=16')],
      ['memory below 19456 KiB', hashLike('argon2id$v=19', 'm=19455,t=2,p=1')],
      ['one pass', hashLike('argon2id$v=19', 'm=19456,t=1,p=1')],
      ['parallelism 0', hashLike('argon2id$v=19', 'm=19456,t=2,p=0')],
      ['a short salt', hashLike('argon2id$v=19', params, salt!.slice(0, 21))],
      ['a 31-byte hash', hashLike('argon2id$v=19', params, salt, hash!.slice(0, 42))],
      ['base64url characters', hashLike('argon2id$v=19', params, salt, `${hash!.slice(0, 42)}_`)],
      ['padding', `${HASH_A}=`],
    ] as const) {
      await refused(rawWrite(f.pool, `INSERT INTO physical_operator_accounts (user_id, username, phone_e164, full_name, location, password_hash, must_change_password, created_by, version)
        VALUES ($1, 'kebede', '+251922334455', 'Kebede A', 'Adama', $2, true, $3, 1)`, [newAccountId(), value, ADMIN]), /hash_ck/).catch((e: unknown) => {
        throw new Error(`${why}: ${e instanceof Error ? e.message : String(e)}`);
      });
    }
    assert.equal(await count(f.pool, 'SELECT count(*)::int AS n FROM physical_operator_accounts'), 1, 'only the audited creation stayed');
    await f.pool.end();
  });

  pgTest('username and phone are unique, also when two creations race; the repository names the field', async () => {
    const f = await db.fresh({ poolMax: 6 });
    await createAccount(f.pool, { username: 'abebe.k', phone: '+251911223344' });
    await assert.rejects(createAccount(f.pool, { username: 'abebe.k' }), (e: unknown) => e instanceof AccountConflictError && e.field === 'username');
    await assert.rejects(createAccount(f.pool, { phone: '+251911223344' }), (e: unknown) => e instanceof AccountConflictError && e.field === 'phone');
    const race = await Promise.allSettled([createAccount(f.pool, { username: 'almaz' }), createAccount(f.pool, { username: 'almaz' })]);
    assert.deepEqual(race.map((r) => r.status).sort(), ['fulfilled', 'rejected']);
    const lost = race.find((r) => r.status === 'rejected') as PromiseRejectedResult;
    assert.ok(lost.reason instanceof AccountConflictError && lost.reason.field === 'username');
    assert.equal(await count(f.pool, `SELECT count(*)::int AS n FROM physical_operator_accounts WHERE username = 'almaz'`), 1);
    await f.pool.end();
  });

  pgTest('password changes: only the password, version + 1, a new hash; reset by the admin, change by the operator; audited', async () => {
    const f = await db.fresh({ poolMax: 3 });
    const a = await createAccount(f.pool);
    const changed = await setPassword(f.pool, a.userId, false, 1);
    assert.deepEqual([changed?.version, changed?.mustChangePassword], [2, false]);
    const repo = new PostgresAccountRepository(f.pool);
    const creds = await repo.credentialsById(a.userId);
    assert.equal(await verifyPassword('Blue-Nile42Morning', creds!.passwordHash), true, 'the new hash is stored');
    const reset = await setPassword(f.pool, a.userId, true, 2);
    assert.deepEqual([reset?.version, reset?.mustChangePassword], [3, true]);
    assert.equal(await setPassword(f.pool, a.userId, true, 2), null, 'a stale version changes nothing');
    await refused(setPassword(f.pool, a.userId, false, 3, { actor: ADMIN }), /without a matching account\.password\.changed/);
    await refused(setPassword(f.pool, a.userId, false, 3, { action: 'account.password.reset' }), /without a matching account\.password\.changed/);
    await refused(setPassword(f.pool, a.userId, true, 3, { action: 'account.password.changed' }), /without a matching account\.password\.reset/);
    await refused(setPassword(f.pool, a.userId, true, 3, { hash: HASH_A }), /new hash/); // version 3 holds HASH_A: the same hash again
    for (const [col, v] of [['username', 'other.name'], ['phone_e164', '+251700000000'], ['full_name', 'Other Name'], ['location', 'Elsewhere'], ['created_by', 'x']]) {
      await refused(rawWrite(f.pool, `UPDATE physical_operator_accounts SET ${col} = $2, password_hash = $3, version = version + 1 WHERE user_id = $1`, [a.userId, v, HASH_B]),
        /only the password changes/);
    }
    await refused(rawWrite(f.pool, `UPDATE physical_operator_accounts SET password_hash = $2, version = version + 2 WHERE user_id = $1`, [a.userId, HASH_B]), /only the password changes/);
    await refused(rawWrite(f.pool, `DELETE FROM physical_operator_accounts WHERE user_id = $1`, [a.userId]), /append-only \(DELETE refused\)/);
    await refused(f.pool.query('TRUNCATE physical_operator_accounts CASCADE'), /append-only \(TRUNCATE refused\)/); // straight to the database: the unit of work refuses TRUNCATE itself
    assert.equal((await repo.accountById(a.userId))?.version, 3);
    await f.pool.end();
  });

  pgTest('sessions: 12 hours; opened only with account.login by the account naming the session; one open session, also when two logins race', async () => {
    const f = await db.fresh({ poolMax: 6 });
    const a = await createAccount(f.pool);
    const s = await login(f.pool, a.userId);
    assert.equal(new Date(s.expiresAt).getTime() - new Date(s.createdAt).getTime(), 12 * 3600 * 1000);
    assert.deepEqual([s.endedAt, s.endReason, s.expired], [null, null, false]);
    await assert.rejects(login(f.pool, a.userId), (e: unknown) => e instanceof AccountConflictError && e.field === 'session');
    const next = await login(f.pool, a.userId, { endPrevious: 'replaced' });
    assert.equal((await new PostgresAccountRepository(f.pool).openSession(a.userId))?.sessionId, next.sessionId);
    const b = await createAccount(f.pool);
    await refused(login(f.pool, b.userId, { actor: ADMIN }), /without a matching account\.login/);
    await refused(login(f.pool, b.userId, { action: 'account.note' }), /without a matching account\.login/);
    await refused(uow(f.pool).run(async (tx) => {
      await new PostgresAccountRepository(tx).insertSession({ sessionId: newSessionId(), tokenSha256: tokenHash(), userId: b.userId });
      await tx.audit.append({ actorId: b.userId, action: 'account.login', payload: { userId: b.userId, sessionId: newSessionId() } });
    }), /without a matching account\.login/);
    const race = await Promise.allSettled([login(f.pool, b.userId), login(f.pool, b.userId), login(f.pool, b.userId)]);
    assert.equal(race.filter((r) => r.status === 'fulfilled').length, 1, 'exactly one open session');
    assert.equal(await count(f.pool, 'SELECT count(*)::int AS n FROM physical_account_sessions WHERE user_id = $1 AND ended_at IS NULL', [b.userId]), 1);
    await f.pool.end();
  });

  pgTest('ending a session: once, with the record of its reason; nothing else changes; expiry is read from the database clock', async () => {
    const f = await db.fresh({ poolMax: 3 });
    const a = await createAccount(f.pool);
    const s = await login(f.pool, a.userId);
    await refused(endWith(f.pool, s.sessionId, a.userId, 'logout', { action: 'account.login' }), /ended \(logout\) without a matching account\.logout/);
    await refused(endWith(f.pool, s.sessionId, a.userId, 'logout', { actor: ADMIN }), /ended \(logout\) without a matching account\.logout/);
    await refused(endWith(f.pool, s.sessionId, a.userId, 'reset', { action: 'account.logout' }), /ended \(reset\) without a matching account\.password\.reset/);
    await refused(endWith(f.pool, s.sessionId, a.userId, 'disabled', { action: 'account.password.reset', actor: ADMIN }), /ended \(disabled\) without a matching operator\.removed/);
    const ended = await endWith(f.pool, s.sessionId, a.userId, 'logout');
    assert.equal(ended?.endReason, 'logout');
    assert.equal(await endWith(f.pool, s.sessionId, a.userId, 'logout'), null, 'already ended: nothing to end');
    await refused(rawWrite(f.pool, `UPDATE physical_account_sessions SET end_reason = 'reset' WHERE session_id = $1`, [s.sessionId]), /has already ended/);
    const t = await login(f.pool, a.userId);
    for (const set of [`token_sha256 = '${'0'.repeat(64)}'`, `expires_at = expires_at + interval '1 hour'`, `user_id = user_id`]) {
      await refused(rawWrite(f.pool, `UPDATE physical_account_sessions SET ${set} WHERE session_id = $1`, [t.sessionId]), /can only be ended/);
    }
    await refused(rawWrite(f.pool, `DELETE FROM physical_account_sessions WHERE session_id = $1`, [t.sessionId]), /append-only \(DELETE refused\)/);
    await refused(f.pool.query('TRUNCATE physical_account_sessions'), /append-only \(TRUNCATE refused\)/);
    await refused(rawWrite(f.pool, `INSERT INTO physical_account_sessions (session_id, token_sha256, user_id, created_at, expires_at) VALUES ($1, $2, $3, now(), now() + interval '13 hours')`,
      [newSessionId(), tokenHash(), a.userId]), /life_ck/);
    // An old session (created 13 hours ago): the read says expired; the next login closes it as 'expired' and opens a new one.
    const b = await createAccount(f.pool);
    const old = newSessionId();
    await uow(f.pool).run(async (tx) => {
      await tx.query(`INSERT INTO physical_account_sessions (session_id, token_sha256, user_id, created_at, expires_at)
                      VALUES ($1, $2, $3, now() - interval '13 hours', now() + interval '-1 hour')`, [old, tokenHash(), b.userId]);
      await tx.audit.append({ actorId: b.userId, action: 'account.login', payload: { userId: b.userId, sessionId: old } });
    });
    const repo = new PostgresAccountRepository(f.pool);
    assert.equal((await repo.openSession(b.userId))?.expired, true);
    await login(f.pool, b.userId, { endPrevious: 'expired' });
    assert.equal(await count(f.pool, `SELECT count(*)::int AS n FROM physical_account_sessions WHERE session_id = $1 AND end_reason = 'expired'`, [old]), 1);
    await f.pool.end();
  });

  pgTest('a reset or a disabling ends the open session in the same transaction (by the main admin); the audit chain verifies', async () => {
    const f = await db.fresh({ poolMax: 3 });
    const a = await createAccount(f.pool);
    const s = await login(f.pool, a.userId);
    await uow(f.pool).run(async (tx) => {
      const repo = new PostgresAccountRepository(tx);
      await repo.setPassword(a.userId, HASH_B, true, 1);
      const ended = await repo.endOpenSessions(a.userId, 'reset');
      assert.deepEqual(ended.map((x) => x.sessionId), [s.sessionId]);
      await tx.audit.append({ actorId: ADMIN, action: 'account.password.reset', payload: { userId: a.userId, version: 2 } });
    });
    const t = await login(f.pool, a.userId);
    await uow(f.pool).run(async (tx) => {
      await new PostgresAccountRepository(tx).endOpenSessions(a.userId, 'disabled');
      await tx.audit.append({ actorId: ADMIN, action: 'operator.removed', payload: { userId: a.userId } });
    });
    const repo = new PostgresAccountRepository(f.pool);
    assert.equal((await repo.sessionByTokenHash('f'.repeat(64))), null);
    assert.equal(await repo.openSession(a.userId), null);
    assert.equal(await count(f.pool, `SELECT count(*)::int AS n FROM physical_account_sessions WHERE session_id = $1 AND end_reason = 'disabled'`, [t.sessionId]), 1);
    assert.equal((await new AuditLog(new PostgresAuditStore(f.pool), SECRET).verify()).ok, true);
    const audit = (await f.pool.query(`SELECT payload FROM physical_audit WHERE action LIKE 'account.%'`)).rows.map((r) => String(r['payload'])).join('\n');
    assert.ok(!audit.includes('$argon2') && !audit.includes('Tsehay') && !audit.includes('+2519'), 'no hash, password or full phone in audit payloads');
    await f.pool.end();
  });

  pgTest('rollback script: refused while an account exists (nothing changes); on an empty 0012 it removes it, and 0012 applies again', async () => {
    const f = await db.fresh({ poolMax: 3 });
    await without0013(f.pool); // B3b corrections: 0013 is rolled back first (the 0012 script refuses while it is recorded)
    const runRollback = async () => {
      const client = await f.pool.connect();
      try {
        await client.query(ROLLBACK_SQL);
      } catch (err) {
        await client.query('ROLLBACK').catch(() => undefined);
        throw err;
      } finally {
        client.release(true);
      }
    };
    const tables = () => count(f.pool, `SELECT count(*)::int AS n FROM pg_tables WHERE schemaname = current_schema()
      AND tablename IN ('physical_operator_accounts', 'physical_account_sessions')`);
    const recorded = () => count(f.pool, `SELECT count(*)::int AS n FROM physical_schema_migrations WHERE id = '0012'`);
    const a = await createAccount(f.pool);
    await refused(runRollback(), /rollback 0012 refused: operator accounts exist/);
    assert.deepEqual([await tables(), await recorded()], [2, 1]);
    assert.equal((await new PostgresAccountRepository(f.pool).accountById(a.userId))?.userId, a.userId, 'the account is untouched');

    const g = await db.fresh({ poolMax: 3 });
    await without0013(g.pool); // B3b corrections: 0013 is rolled back first (the 0012 script refuses while it is recorded)
    const tablesG = () => count(g.pool, `SELECT count(*)::int AS n FROM pg_tables WHERE schemaname = current_schema()
      AND tablename IN ('physical_operator_accounts', 'physical_account_sessions')`);
    const auditBefore = await count(g.pool, 'SELECT count(*)::int AS n FROM physical_audit');
    const client = await g.pool.connect();
    try {
      await client.query(ROLLBACK_SQL);
    } finally {
      client.release(true);
    }
    assert.equal(await tablesG(), 0, 'both tables removed');
    assert.equal(await count(g.pool, `SELECT count(*)::int AS n FROM physical_schema_migrations WHERE id = '0012'`), 0);
    assert.equal(await count(g.pool, `SELECT count(*)::int AS n FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
      WHERE n.nspname = current_schema() AND p.proname LIKE 'physical_operator_accounts%' OR (n.nspname = current_schema() AND p.proname LIKE 'physical_account_sessions%')`), 0);
    assert.equal(await count(g.pool, `SELECT count(*)::int AS n FROM physical_schema_migrations WHERE id = '0011'`), 1, '0011 and earlier untouched');
    assert.equal(await count(g.pool, 'SELECT count(*)::int AS n FROM physical_audit'), auditBefore, 'the audit log is untouched');
    const again = await runMigrations(g.pool, { lockKey: g.lockKey });
    assert.deepEqual(again.applied, ['0012', '0013', '0014', '0015', '0016', '0017', '0018', '0019', '0020']);
    assert.equal(await tablesG(), 2);
    await createAccount(g.pool);
    await f.pool.end();
    await g.pool.end();
  });

  pgTest('rollback concurrency: a creation in progress makes the rollback wait at the table lock; once it commits, the rollback refuses and the account stays', async () => {
    const f = await db.fresh({ poolMax: 3 });
    await without0013(f.pool); // B3b corrections: 0013 is rolled back first (the 0012 script refuses while it is recorded)
    const other = f.makePool(2); // the rollback runs from a second, independent pool
    const held = heldCreation(f.pool);
    let rollback: Promise<Settled<void>> | null = null;
    try {
      await held.inserted;
      rollback = settle(runRollbackOn(other));
      assert.ok(await waitForTableLockWaiter(f.pool), 'the rollback waits for ACCESS EXCLUSIVE on physical_operator_accounts');
      assert.equal(await within(rollback, 300), PENDING, 'still waiting while the creation is open');
      held.release(true);
      assert.equal(await held.done, 'committed');
      const r = await rollback;
      assert.equal(r.ok, false, 'the rollback must refuse once the account is committed');
      assert.match(String((r as { error: unknown }).error), /rollback 0012 refused: operator accounts exist/);
      assert.deepEqual([await tablesIn(f.pool), await recordedIn(f.pool)], [2, 1]);
      assert.equal((await new PostgresAccountRepository(f.pool).accountById(held.userId))?.userId, held.userId, 'the account committed meanwhile is untouched');
    } finally {
      await held.abandon();
      await rollback;
      await other.end();
      await f.pool.end();
    }
  });

  pgTest('rollback concurrency: a creation in progress that rolls back lets the waiting rollback finish; 0012 then applies again', async () => {
    const f = await db.fresh({ poolMax: 3 });
    await without0013(f.pool); // B3b corrections: 0013 is rolled back first (the 0012 script refuses while it is recorded)
    const other = f.makePool(2);
    const held = heldCreation(f.pool);
    let rollback: Promise<Settled<void>> | null = null;
    try {
      await held.inserted;
      rollback = settle(runRollbackOn(other));
      assert.ok(await waitForTableLockWaiter(f.pool), 'the rollback waits for ACCESS EXCLUSIVE on physical_operator_accounts');
      held.release(false);
      assert.match(String(await held.done), /held creation abandoned/);
      assert.deepEqual(await rollback, { ok: true, value: undefined });
      assert.deepEqual([await tablesIn(f.pool), await recordedIn(f.pool)], [0, 0]);
      assert.deepEqual((await runMigrations(f.pool, { lockKey: f.lockKey })).applied, ['0012', '0013', '0014', '0015', '0016', '0017', '0018', '0019', '0020']);
      await createAccount(f.pool);
    } finally {
      await held.abandon();
      await rollback;
      await other.end();
      await f.pool.end();
    }
  });

  pgTest('rollback concurrency: a creation held past the rollback\'s 10 s lock_timeout makes the rollback fail with nothing changed', async () => {
    const f = await db.fresh({ poolMax: 3 });
    await without0013(f.pool); // B3b corrections: 0013 is rolled back first (the 0012 script refuses while it is recorded)
    const other = f.makePool(2);
    const held = heldCreation(f.pool);
    try {
      await held.inserted;
      const started = Date.now();
      const r = await settle(runRollbackOn(other));
      const waited = Date.now() - started;
      assert.equal(r.ok, false);
      assert.equal((r as { error: { code?: unknown } }).error.code, '55P03', 'lock_not_available');
      assert.ok(waited >= 9_000 && waited < 14_000, `waited ${waited} ms`);
      held.release(true);
      assert.equal(await held.done, 'committed');
      assert.deepEqual([await tablesIn(f.pool), await recordedIn(f.pool)], [2, 1]);
      assert.equal(await count(f.pool, 'SELECT count(*)::int AS n FROM physical_operator_accounts'), 1);
    } finally {
      await held.abandon();
      await other.end();
      await f.pool.end();
    }
  });
});

// ---- rollback concurrency helpers

// The documented order: 0013 is rolled back before 0012 (test/pg.sessionSuspension.test.ts checks the 0013 script itself).
async function without0013(pool: SqlPool): Promise<void> {
  const client = await pool.connect();
  try {
    for (const sql of [ROLLBACK_0020_SQL, ROLLBACK_0019_SQL, ROLLBACK_0018_SQL, ROLLBACK_0017_SQL, ROLLBACK_0016_SQL]) await client.query(sql); // W2 and P5-H: newest first
    await client.query(ROLLBACK_0015_SQL); // W1c: 0015, then 0014 first (each script refuses while a later migration is recorded)
    await client.query(ROLLBACK_0014_SQL);
    await client.query(ROLLBACK_0013_SQL);
  } finally {
    client.release(true);
  }
  assert.equal(await count(pool, `SELECT count(*)::int AS n FROM physical_schema_migrations WHERE id = '0013'`), 0);
}

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));
type Settled<T> = { ok: true; value: T } | { ok: false; error: unknown };
const settle = <T>(p: Promise<T>): Promise<Settled<T>> => p.then((value) => ({ ok: true as const, value }), (error: unknown) => ({ ok: false as const, error }));
const PENDING = Symbol('pending');
const within = <T>(p: Promise<T>, ms: number): Promise<T | typeof PENDING> => Promise.race<T | typeof PENDING>([p, sleep(ms).then(() => PENDING as typeof PENDING)]);

const tablesIn = (pool: SqlPool) => count(pool, `SELECT count(*)::int AS n FROM pg_tables WHERE schemaname = current_schema()
  AND tablename IN ('physical_operator_accounts', 'physical_account_sessions')`);
const recordedIn = (pool: SqlPool) => count(pool, `SELECT count(*)::int AS n FROM physical_schema_migrations WHERE id = '0012'`);

async function runRollbackOn(pool: SqlPool): Promise<void> {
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

// An account creation that has inserted its row and its audit record and then waits, transaction open, until released:
// release(true) commits it, release(false) rolls it back. `inserted` rejects if the creation fails before its insert, so a test can
// never wait on it forever; abandon() (for finally blocks) rolls back a creation that is still held and waits until it has ended.
function heldCreation(pool: SqlPool) {
  let release!: (commit: boolean) => void;
  const gate = new Promise<boolean>((resolve) => { release = resolve; });
  let markInserted!: () => void;
  let failInserted!: (err: unknown) => void;
  const inserted = new Promise<void>((resolve, reject) => { markInserted = resolve; failInserted = reject; });
  inserted.catch(() => undefined); // observed through done when nobody awaits it
  const userId = newAccountId();
  const run = uow(pool).run(async (tx) => {
    const a = await new PostgresAccountRepository(tx).insertAccount({
      userId, username: `held${randomBytes(4).toString('hex')}`, phoneE164: `+2517${String(randomBytes(4).readUInt32BE() % 1e8).padStart(8, '0')}`,
      fullName: 'Almaz Tesfaye', location: 'Hawassa', passwordHash: HASH_A, createdBy: ADMIN,
    });
    await tx.audit.append({ actorId: ADMIN, action: 'account.created', payload: { userId, username: a.username, phone: '***' + a.phoneE164.slice(-4), version: 1 } });
    markInserted();
    if (!(await gate)) throw new Error('held creation abandoned');
    return a;
  });
  const done = run.then(() => 'committed' as const, (err: unknown) => {
    failInserted(err);
    return err instanceof Error ? err.message : String(err);
  });
  const abandon = async () => {
    release(false);
    await done;
  };
  return { userId, inserted, release, done, abandon };
}

// Whether a backend waits for ACCESS EXCLUSIVE on this schema's physical_operator_accounts (polled for up to 5 s). pg_locks, not the
// query text: pg_stat_activity keeps only the first track_activity_query_size bytes (1024), and the rollback script is longer.
async function waitForTableLockWaiter(pool: SqlPool): Promise<boolean> {
  for (let i = 0; i < 50; i += 1) {
    const n = await count(pool, `SELECT count(*)::int AS n FROM pg_locks WHERE locktype = 'relation' AND relation = to_regclass('physical_operator_accounts')
      AND mode = 'AccessExclusiveLock' AND NOT granted`);
    if (n > 0) return true;
    await sleep(100);
  }
  return false;
}
