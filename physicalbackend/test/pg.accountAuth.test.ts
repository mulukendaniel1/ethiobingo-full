// B3b: Physical account sign-in and sessions over HTTP against a real PostgreSQL test schema (physical*_test on port 5434 only, a
// throw-away pt_ schema per test) with the real services, the real authenticators and the real 0012 triggers. The login attempt
// limit runs on the in-memory Redis double: no real Redis is touched.
//   login        success (12-hour session, account.login), wrong password and unknown username answer alike, body fields only
//   lockout      5 failures lock the username (account.login.failed x5, account.locked), the right password is then refused (429);
//                a wrong current password on a change counts the same way; Redis down -> 503 and nothing compared or written
//   sessions     one per account: a new login ends the old one (duplicate session); logout; expiry by the database clock; the write
//                fence refuses a session that ended while the request was on its way
//   first login  only the session info, the password change and logout are allowed; the change issues a new token, ends the old
//   lose access  disabling ends the session at once and re-adding never revives it; suspension refuses every request and sign-in
//   separation   an Online Bingo session cannot use the account routes; a Physical session is never a main admin; nothing the
//                client sends can name a role
//   audit        nothing recorded holds a password, a hash, a token or a PIN
import { describe, before, after, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { createApp } from '../src/app.ts';
import type { AdminAuthenticator } from '../src/auth/authenticator.ts';
import { parseBearerHeader, tokenFingerprint } from '../src/auth/bearer.ts';
import { combineAuthenticators, createLocalAuthenticator } from '../src/auth/localSession.ts';
import type { AdminIdentity } from '../src/auth/types.ts';
import { PostgresAccountRepository, type StoredAccount } from '../src/db/accountRepository.ts';
import type { SqlPool } from '../src/db/pgTypes.ts';
import { PostgresAuditStore } from '../src/db/postgresAuditStore.ts';
import { SessionRevokedError, UnitOfWork } from '../src/db/unitOfWork.ts';
import { newAccountId, SESSION_LIFETIME_MS } from '../src/domain/account.ts';
import { accessRoutes } from '../src/http/accessRoutes.ts';
import { accountRoutes } from '../src/http/accountRoutes.ts';
import { logoutRoutes } from '../src/http/logoutRoutes.ts';
import { AuditLog } from '../src/lib/audit.ts';
import { RedisLoginAttemptLimiter } from '../src/lib/loginAttempts.ts';
import { hashPassword } from '../src/lib/passwordHash.ts';
import { MemoryPinAttemptLimiter } from '../src/lib/pinAttempts.ts';
import { hashPin } from '../src/lib/pinHash.ts';
import { PhysicalRedis } from '../src/lib/redis.ts';
import * as sessionContext from '../src/lib/sessionContext.ts';
import { AccountSessionService } from '../src/services/accountSessionService.ts';
import { OperatorService } from '../src/services/operatorService.ts';
import { PinService } from '../src/services/pinService.ts';
import { SettingsService } from '../src/services/settingsService.ts';
import { SubscriptionService } from '../src/services/subscriptionService.ts';
import { makeToken } from './helpers/authFixtures.ts';
import { FaultyRedis } from './helpers/faultyRedis.ts';
import { testConfig } from './helpers/httpAccess.ts';
import { MemoryRedis } from './helpers/memoryRedis.ts';
import { TestDb, pgConfigured, pgTest, type FreshSchema } from './helpers/pgTestDb.ts';

const ADMIN = 'localmainadmin0000000001';
const TEMP_PW = 'Tsehay-Gate7River';
const NEW_PW = 'Blue-Nile42Morning';
const THIRD_PW = 'Red-Sea19Evening!';
const INCORRECT = { error: 'Username or password is incorrect', code: 'invalid_credentials' };

let db: TestDb;
let TEMP_HASH = '';

describe('B3b Physical account sign-in and sessions against a real PostgreSQL test database', () => {
  before(async () => {
    TEMP_HASH = await hashPassword(TEMP_PW);
    if (pgConfigured) db = await TestDb.open();
  });
  after(async () => {
    await db?.close();
  });
  let current: FreshSchema | undefined;
  afterEach(async () => {
    await current?.pool.end().catch(() => undefined);
    current = undefined;
  });

  async function world() {
    const f = (current = await db.fresh({ poolMax: 4 }));
    const pool: SqlPool = f.pool;
    const cfg = testConfig();
    const sent: string[] = []; // every token and password a test sends: none may ever be recorded
    const mem = new MemoryRedis();
    const faulty = new FaultyRedis(mem);
    // The Online Bingo stand-in: JWTs it knows -> their identity. Only the main admin is used here.
    const onlineTokens = new Map<string, AdminIdentity>();
    const online: AdminAuthenticator = {
      async authenticate(request) {
        const parsed = parseBearerHeader(request.headers.get('authorization'));
        const identity = parsed.ok ? onlineTokens.get(parsed.token) : undefined;
        return identity ? { ok: true, identity, source: 'upstream' } : { ok: false, kind: 'unauthenticated', reason: 'missing_header' };
      },
    };
    const auth = combineAuthenticators(online, createLocalAuthenticator({ db: pool, logger: { warn() {} } }));
    const uow = new UnitOfWork({ pool, auditSecret: cfg.auditSecret, requireSession: true });
    const loginUow = new UnitOfWork({ pool, auditSecret: cfg.auditSecret });
    const accounts = new AccountSessionService({ uow, loginUow, db: pool, attempts: new RedisLoginAttemptLimiter(new PhysicalRedis(faulty), { timeoutMs: 200 }) });
    const operators = new OperatorService({ uow, db: pool });
    const pins = new PinService({ uow, db: pool, attempts: new MemoryPinAttemptLimiter(), hash: (p) => hashPin(p, { N: 1024, r: 8, p: 1 }) });
    const settings = new SettingsService({ uow, db: pool });
    const logs: string[] = [];
    const logger = { error: (m: string, x: Record<string, unknown>) => void logs.push(JSON.stringify({ m, x })) };
    const app = createApp(cfg, { auth, audit: new AuditLog(new PostgresAuditStore(pool), cfg.auditSecret) })
      .use(accessRoutes({ auth, operators, pins, settings, logger }))
      // The socket address of each request (app.handle has no socket): X-Test-Socket, else one venue PC address.
      .use(accountRoutes({ auth, accounts, logger, socketAddressForTests: (r) => r.headers.get('x-test-socket') ?? '192.168.1.20' }))
      .use(logoutRoutes({ auth, uow, accounts, logger }));
    // The main admin's own writes, outside HTTP: the system unit of work (no session context).
    const adminOperators = new OperatorService({ uow: loginUow, db: pool });
    const adminSubs = new SubscriptionService({ uow: loginUow, pool });
    for (const [code, price] of [['7d', 10_000]] as const) await adminSubs.changePlan({ actorId: ADMIN, code, priceSantim: price, active: true, expectedVersion: 1 });
    const adminToken = makeToken();
    onlineTokens.set(adminToken, { userId: ADMIN, isMainAdmin: true });

    const send = async (method: string, path: string, token: string | null, body?: unknown, headers: Record<string, string> = {}) => {
      const h: Record<string, string> = { ...headers };
      if (token !== null) {
        h['Authorization'] = `Bearer ${token}`;
        sent.push(token);
      }
      if (body !== undefined) h['Content-Type'] = 'application/json';
      const res = await app.handle(new Request(`http://localhost${path}`, { method, headers: h, ...(body === undefined ? {} : { body: JSON.stringify(body) }) }));
      const text = await res.text();
      let json: Record<string, unknown> = {};
      try {
        json = JSON.parse(text);
      } catch {
        /* no body */
      }
      return { status: res.status, json, text, headers: res.headers };
    };
    const login = async (username: string, password: string, headers: Record<string, string> = {}) => {
      sent.push(password);
      return send('POST', '/auth/login', null, { username, password }, headers);
    };
    const changePassword = async (token: string, currentPassword: string, newPassword: string, confirmPassword = newPassword) => {
      sent.push(currentPassword, newPassword);
      return send('POST', '/auth/password', token, { currentPassword, newPassword, confirmPassword });
    };
    // A new account (temporary password, must change) on the allowlist, as B3c will create it.
    const create = async (username = `op${randomBytes(4).toString('hex')}`): Promise<StoredAccount> => {
      const userId = newAccountId();
      const a = await loginUow.run(async (tx) => {
        const acc = await new PostgresAccountRepository(tx).insertAccount({
          userId, username, phoneE164: `+2519${String(randomBytes(4).readUInt32BE() % 1e8).padStart(8, '0')}`, fullName: 'Abebe Kebede',
          location: 'Bole, Addis Ababa', passwordHash: TEMP_HASH, createdBy: ADMIN,
        });
        await tx.audit.append({ actorId: ADMIN, action: 'account.created', payload: { userId, username: acc.username, version: 1 } });
        return acc;
      });
      await adminOperators.add({ actorId: ADMIN, userId });
      return a;
    };
    // Signs in and changes the temporary password: an account ready to work.
    const ready = async () => {
      const a = await create();
      const first = await login(a.username, TEMP_PW);
      assert.equal(first.status, 200, first.text);
      const changed = await changePassword(String(first.json['token']), TEMP_PW, NEW_PW);
      assert.equal(changed.status, 200, changed.text);
      return { account: a, token: String(changed.json['token']) };
    };
    const rows = async (sql: string, values: unknown[] = []) => (await pool.query(sql, values)).rows as Array<Record<string, unknown>>;
    const audits = (action?: string) => rows(`SELECT actor_id, action, payload::text AS payload FROM physical_audit ${action ? 'WHERE action = $1' : ''} ORDER BY seq`, action ? [action] : []);
    const sessions = (userId: string) => rows(`SELECT session_id, ended_at IS NOT NULL AS ended, end_reason FROM physical_account_sessions WHERE user_id = $1 ORDER BY created_at, session_id`, [userId]);
    // Nothing recorded or logged holds a password, a hash, a token or a PIN; the response bodies hold no hash.
    const assertNothingSecret = async () => {
      const recorded = JSON.stringify(await rows(`SELECT actor_id, action, payload::text FROM physical_audit`)) + logs.join('\n');
      for (const s of new Set([...sent, TEMP_PW, NEW_PW, THIRD_PW, TEMP_HASH])) if (s !== '') assert.ok(!recorded.includes(s), 'a secret was recorded');
      assert.doesNotMatch(recorded, /\$argon2|pbs_|scrypt\$/);
    };
    // The 12-hour expiry, without waiting: the session's times are moved back on this throw-away schema only (its guard trigger is
    // switched off for that one statement and on again; 0012 never allows it otherwise).
    const age = async (userId: string) => {
      const c = await pool.connect();
      try {
        await c.query('BEGIN');
        await c.query('ALTER TABLE physical_account_sessions DISABLE TRIGGER USER');
        await c.query(`UPDATE physical_account_sessions SET created_at = created_at - interval '13 hours', expires_at = expires_at - interval '13 hours' WHERE user_id = $1 AND ended_at IS NULL`, [userId]);
        await c.query('ALTER TABLE physical_account_sessions ENABLE TRIGGER USER');
        await c.query('COMMIT');
      } finally {
        c.release();
      }
    };
    return { f, pool, cfg, mem, faulty, uow, loginUow, accounts, adminOperators, adminSubs, adminToken, send, login, changePassword, create, ready, rows, audits, sessions, assertNothingSecret, age, logs };
  }

  pgTest('login: a 12-hour session and account.login; a wrong password and an unknown username answer exactly alike', async () => {
    const w = await world();
    const a = await w.create('abebe');
    const ok = await w.login('abebe', TEMP_PW);
    assert.equal(ok.status, 200, ok.text);
    assert.match(String(ok.json['token']), /^pbs_[A-Za-z0-9_-]{43}$/);
    const session = ok.json['session'] as Record<string, string>;
    assert.equal(Date.parse(session['expiresAt']!) - Date.parse(session['createdAt']!), SESSION_LIFETIME_MS);
    assert.deepEqual(ok.json['account'], { userId: a.userId, username: 'abebe', fullName: 'Abebe Kebede', location: 'Bole, Addis Ababa', mustChangePassword: true, version: 1 });
    assert.doesNotMatch(ok.text, /argon2|passwordHash|password_hash|phone/i);
    const stored = await w.rows(`SELECT token_sha256 FROM physical_account_sessions WHERE user_id = $1`, [a.userId]);
    assert.deepEqual(stored.map((r) => r['token_sha256']), [tokenFingerprint(String(ok.json['token']))]);
    const logins = await w.audits('account.login');
    assert.equal(logins.length, 1);
    assert.equal(logins[0]!['actor_id'], a.userId);
    assert.deepEqual(JSON.parse(String(logins[0]!['payload'])), { userId: a.userId, sessionId: session['sessionId'] });

    const wrong = await w.login('abebe', 'Not-The-Password1');
    const unknown = await w.login('nobody', 'Not-The-Password1');
    const blank = await w.login('abebe', '');
    for (const r of [wrong, unknown, blank]) {
      assert.equal(r.status, 401);
      assert.deepEqual(r.json, INCORRECT);
    }
    assert.equal((await w.audits('account.login.failed')).length, 2, 'the two failures of the existing account (wrong, blank); never one for an unknown username');
    assert.equal((await w.login(' ABEBE ', TEMP_PW)).status, 200, 'the username is matched as typed, trimmed and lowercased');
    await w.assertNothingSecret();
  });

  pgTest('only the two body fields are read: a role, an admin flag or a user id in the body is refused; headers name no one', async () => {
    const w = await world();
    const a = await w.create('kebede');
    for (const extra of [{ role: 'main_admin' }, { isMainAdmin: true }, { userId: 'admin-1' }]) {
      const r = await w.send('POST', '/auth/login', null, { username: 'kebede', password: TEMP_PW, ...extra });
      assert.equal(r.status, 400, JSON.stringify(extra));
    }
    const ok = await w.send('POST', '/auth/login', null, { username: 'kebede', password: TEMP_PW }, { 'X-Role': 'main_admin', 'X-User-Id': ADMIN });
    assert.equal(ok.status, 200);
    const token = String(ok.json['token']);
    const done = await w.changePassword(token, TEMP_PW, NEW_PW);
    const t2 = String(done.json['token']);
    const me = await w.send('GET', '/auth/me', t2, undefined, { 'X-Role': 'main_admin' });
    assert.equal(me.status, 200);
    assert.deepEqual(me.json, { userId: a.userId, isMainAdmin: false });
    const ops = await w.send('GET', '/operators', t2, undefined, { 'X-Role': 'main_admin' });
    assert.equal(ops.status, 403, 'a Physical session is never a main admin');
  });

  pgTest('lockout: the fifth failure locks the username (account.locked); the right password is then refused with 429', async () => {
    const w = await world();
    const a = await w.create('almaz');
    for (let i = 1; i <= 5; i++) assert.equal((await w.login('almaz', `Wrong-Password-${i}x`)).status, 401);
    const locked = await w.login('almaz', TEMP_PW);
    assert.equal(locked.status, 429);
    assert.equal(locked.json['code'], 'login_locked');
    assert.ok(Number(locked.headers.get('retry-after')) > 0 && Number(locked.headers.get('retry-after')) <= 900);
    assert.equal((await w.audits('account.login.failed')).length, 5);
    const lockAudit = await w.audits('account.locked');
    assert.equal(lockAudit.length, 1);
    assert.equal(lockAudit[0]!['actor_id'], a.userId);
    assert.equal((await w.sessions(a.userId)).length, 0, 'no session was opened');
    // An unknown username is locked the same way, without any audit record.
    for (let i = 0; i < 5; i++) await w.login('ghost', 'Wrong-Password-1x');
    assert.equal((await w.login('ghost', 'Wrong-Password-1x')).status, 429);
    assert.equal((await w.audits('account.locked')).length, 1);
    await w.assertNothingSecret();
  });

  pgTest('lockout: a wrong current password on a change counts towards the same lock; Redis down fails closed (503)', async () => {
    const w = await world();
    const { account, token } = await w.ready();
    for (let i = 1; i <= 4; i++) {
      const r = await w.changePassword(token, `Wrong-Current-${i}x`, THIRD_PW);
      assert.equal(r.status, 403);
      assert.equal(r.json['code'], 'current_password_incorrect');
    }
    assert.equal((await w.login(account.username, 'Wrong-Password-9x')).status, 401, 'the fifth failure, by login');
    assert.equal((await w.login(account.username, NEW_PW)).status, 429);
    assert.equal((await w.changePassword(token, NEW_PW, THIRD_PW)).status, 429);
    const during = (await w.audits('account.login.failed')).map((r) => JSON.parse(String(r['payload']))['during']);
    assert.deepEqual(during, ['password_change', 'password_change', 'password_change', 'password_change', 'login']);

    const other = await w.create('dawit');
    const before = (await w.audits()).length;
    w.faulty.failAttempt = true;
    const down = await w.login('dawit', TEMP_PW);
    assert.equal(down.status, 503);
    assert.equal(down.json['code'], 'login_unavailable');
    assert.equal((await w.audits()).length, before, 'nothing written');
    assert.equal((await w.sessions(other.userId)).length, 0);
    w.faulty.failAttempt = false;
    assert.equal((await w.login('dawit', TEMP_PW)).status, 200);
  });

  pgTest('first login: only the session info, the password change and logout; the change issues a new token and ends the old one', async () => {
    const w = await world();
    const a = await w.create('selam');
    const first = await w.login('selam', TEMP_PW);
    const t1 = String(first.json['token']);
    for (const [m, p] of [['GET', '/session'], ['GET', '/pin'], ['GET', '/settings'], ['GET', '/auth/me']] as const) {
      const r = await w.send(m, p, t1);
      assert.equal(r.status, 403, `${m} ${p}`);
      assert.equal(r.json['code'], 'password_change_required', `${m} ${p}`);
    }
    const pin = await w.send('POST', '/pin', t1, { newPin: '482916' });
    assert.equal(pin.status, 403);
    assert.equal(pin.json['code'], 'password_change_required');
    const info = await w.send('GET', '/auth/session', t1);
    assert.equal(info.status, 200);
    assert.equal((info.json['account'] as Record<string, unknown>)['mustChangePassword'], true);

    const same = await w.changePassword(t1, TEMP_PW, TEMP_PW);
    assert.equal(same.status, 400);
    assert.deepEqual([same.json['code'], same.json['reason']], ['password_rejected', 'same_as_current']);
    const mismatch = await w.changePassword(t1, TEMP_PW, NEW_PW, `${NEW_PW}x`);
    assert.deepEqual([mismatch.status, mismatch.json['reason']], [400, 'confirm']);
    const weak = await w.changePassword(t1, TEMP_PW, 'short');
    assert.deepEqual([weak.status, weak.json['code']], [400, 'password_rejected']);

    const done = await w.changePassword(t1, TEMP_PW, NEW_PW);
    assert.equal(done.status, 200, done.text);
    const t2 = String(done.json['token']);
    assert.notEqual(t2, t1);
    assert.deepEqual([(done.json['account'] as Record<string, unknown>)['mustChangePassword'], (done.json['account'] as Record<string, unknown>)['version']], [false, 2]);
    assert.equal((await w.send('GET', '/auth/session', t1)).status, 401, 'the old token is refused');
    assert.equal((await w.send('GET', '/session', t2)).status, 200, 'the new one works everywhere');
    assert.equal((await w.send('POST', '/pin', t2, { newPin: '482916' })).status < 300, true, 'and can write');
    assert.deepEqual((await w.sessions(a.userId)).map((s) => [s['ended'], s['end_reason']]), [[true, 'password_changed'], [false, null]]);
    const changed = await w.audits('account.password.changed');
    assert.equal(changed.length, 1);
    const payload = JSON.parse(String(changed[0]!['payload']));
    assert.deepEqual([changed[0]!['actor_id'], payload['forced'], payload['version'], payload['endedSessionId']], [a.userId, true, 2, (first.json['session'] as Record<string, unknown>)['sessionId']]);
    assert.equal((await w.login('selam', TEMP_PW)).status, 401, 'the temporary password no longer works');

    // A later, voluntary change: forced false.
    const again = await w.changePassword(t2, NEW_PW, THIRD_PW);
    assert.equal(again.status, 200);
    assert.equal(JSON.parse(String((await w.audits('account.password.changed'))[1]!['payload']))['forced'], false);
    await w.assertNothingSecret();
  });

  pgTest('one session per account: a new login ends the old one (duplicate session popup), with account.session.ended', async () => {
    const w = await world();
    const { account, token: t1 } = await w.ready();
    const second = await w.login(account.username, NEW_PW);
    assert.equal(second.status, 200);
    const t2 = String(second.json['token']);
    const old = await w.send('GET', '/session', t1);
    assert.deepEqual([old.status, old.json], [401, { error: 'Duplicate session detected' }]);
    assert.equal((await w.send('GET', '/session', t2)).status, 200);
    const s = await w.sessions(account.userId);
    assert.equal(s.filter((x) => x['ended'] === false).length, 1);
    assert.equal(s[1]!['end_reason'], 'replaced');
    const ended = await w.audits('account.session.ended');
    assert.equal(JSON.parse(String(ended.at(-1)!['payload']))['reason'], 'replaced');
    // Four logins at once (under the attempt limit): each ends the one before it, and exactly one session stays open.
    const many = await Promise.all(Array.from({ length: 4 }, () => w.login(account.username, NEW_PW)));
    assert.deepEqual(many.map((r) => r.status), [200, 200, 200, 200]);
    assert.equal((await w.sessions(account.userId)).filter((x) => x['ended'] === false).length, 1);
  });

  pgTest('logout ends the session (account.logout); allowed while the password must be changed; a second logout is 204', async () => {
    const w = await world();
    const a = await w.create('tigist');
    const t1 = String((await w.login('tigist', TEMP_PW)).json['token']);
    assert.equal((await w.send('POST', '/logout', t1)).status, 204, 'allowed before the first change');
    assert.equal((await w.send('GET', '/auth/session', t1)).status, 401);
    assert.equal((await w.send('POST', '/logout', t1)).status, 204, 'already signed out');
    assert.deepEqual((await w.sessions(a.userId)).map((s) => s['end_reason']), ['logout']);
    const out = await w.audits('account.logout');
    assert.equal(out.length, 1);
    assert.equal(out[0]!['actor_id'], a.userId);
    assert.equal((await w.audits('session.revoked')).length, 0, 'the Online revocation list is not used for Physical tokens');
    await w.assertNothingSecret();
  });

  pgTest('expiry: after 12 hours (database clock) the session is refused, writes too; the next login ends it as expired', async () => {
    const w = await world();
    const { account, token } = await w.ready();
    await w.age(account.userId);
    const r = await w.send('GET', '/session', token);
    assert.deepEqual([r.status, r.json], [401, { error: 'Session expired' }]);
    assert.equal((await w.send('POST', '/pin', token, { newPin: '482916' })).status, 401);
    assert.equal((await w.login(account.username, NEW_PW)).status, 200);
    assert.equal((await w.sessions(account.userId)).filter((s) => s['end_reason'] === 'expired').length, 1);
  });

  pgTest('the write fence: a session ended, disabled or suspended after authentication writes nothing', async () => {
    const w = await world();
    const { account, token } = await w.ready();
    const fp = tokenFingerprint(token);
    const write = () => sessionContext.run(fp, () => w.uow.run(async (tx) => {
      await tx.audit.append({ actorId: account.userId, action: 'account.note', payload: { userId: account.userId } });
    }), { local: true });
    await write(); // usable: written
    const before = (await w.audits('account.note')).length;
    assert.equal(before, 1);
    await w.adminSubs.submitPayment({ actorId: account.userId, plan: '7d', provider: 'cash', transactionId: null, priceSantim: 10_000 })
      .then((p) => w.adminSubs.approvePayment({ actorId: ADMIN, paymentId: p.payment.id, reason: 'cash counted', expectedVersion: 1 }));
    await w.adminSubs.suspend({ actorId: ADMIN, userId: account.userId, reason: 'test', expectedVersion: 1 });
    await assert.rejects(write(), SessionRevokedError);
    assert.equal((await w.audits('account.note')).length, 1);
  });

  pgTest('disabling ends the session at once (reason disabled); sign-in is refused; re-adding never revives the old session', async () => {
    const w = await world();
    const { account, token } = await w.ready();
    await w.adminOperators.remove({ actorId: ADMIN, userId: account.userId });
    assert.deepEqual((await w.sessions(account.userId)).at(-1)!['end_reason'], 'disabled');
    const ended = (await w.audits('account.session.ended')).at(-1)!;
    assert.deepEqual([ended['actor_id'], JSON.parse(String(ended['payload']))['reason']], [ADMIN, 'disabled']);
    assert.equal((await w.send('GET', '/session', token)).status, 401);
    const refused = await w.login(account.username, NEW_PW);
    assert.deepEqual([refused.status, refused.json['code']], [403, 'account_disabled']);
    await w.adminOperators.add({ actorId: ADMIN, userId: account.userId });
    assert.equal((await w.send('GET', '/session', token)).status, 401, 're-enabling needs a fresh login');
    const fresh = await w.login(account.username, NEW_PW);
    assert.equal(fresh.status, 200);
    assert.equal((await w.send('GET', '/session', String(fresh.json['token']))).status, 200);
  });

  pgTest('suspension ends the open session for good (reason suspended, by the admin); sign-in is refused; reinstating needs a fresh login', async () => {
    const w = await world();
    const { account, token } = await w.ready();
    const p = await w.adminSubs.submitPayment({ actorId: account.userId, plan: '7d', provider: 'cash', transactionId: null, priceSantim: 10_000 });
    await w.adminSubs.approvePayment({ actorId: ADMIN, paymentId: p.payment.id, reason: 'cash counted', expectedVersion: 1 });
    await w.adminSubs.suspend({ actorId: ADMIN, userId: account.userId, reason: 'test', expectedVersion: 1 });
    assert.equal((await w.sessions(account.userId)).at(-1)!['end_reason'], 'suspended');
    const ended = (await w.audits('account.session.ended')).at(-1)!;
    assert.deepEqual([ended['actor_id'], JSON.parse(String(ended['payload']))], [ADMIN, { userId: account.userId, sessionId: (await w.sessions(account.userId)).at(-1)!['session_id'], reason: 'suspended', by: 'suspension' }]);
    for (const [m, path, body] of [['GET', '/session', undefined], ['GET', '/auth/session', undefined], ['POST', '/pin', { newPin: '482916' }]] as const) {
      assert.equal((await w.send(m, path, token, body)).status, 401, `${m} ${path}: the session has ended`);
    }
    const refused = await w.login(account.username, NEW_PW);
    assert.deepEqual([refused.status, refused.json['code']], [403, 'subscription_suspended']);
    assert.equal((await w.sessions(account.userId)).filter((s) => !s['ended']).length, 0, 'a refused sign-in opens nothing');
    await w.adminSubs.reinstate({ actorId: ADMIN, userId: account.userId, reason: 'paid', expectedVersion: 2 });
    for (const path of ['/session', '/auth/session']) assert.equal((await w.send('GET', path, token)).status, 401, `${path}: reinstating never revives the old session`);
    const fresh = await w.login(account.username, NEW_PW);
    assert.equal(fresh.status, 200, fresh.text);
    assert.equal((await w.send('GET', '/session', String(fresh.json['token']))).status, 200);
    assert.equal((await w.audits('account.session.ended')).length, 1, 'the suspension only: the reinstatement found nothing open');
    await w.assertNothingSecret();
  });

  pgTest('logout is 204 for a suspended, disabled, expired, unknown or already-ended session; only an open one is ended, by its own account', async () => {
    const w = await world();
    const sus = await w.ready();
    const p = await w.adminSubs.submitPayment({ actorId: sus.account.userId, plan: '7d', provider: 'cash', transactionId: null, priceSantim: 10_000 });
    await w.adminSubs.approvePayment({ actorId: ADMIN, paymentId: p.payment.id, reason: 'cash counted', expectedVersion: 1 });
    await w.adminSubs.suspend({ actorId: ADMIN, userId: sus.account.userId, reason: 'test', expectedVersion: 1 });
    assert.equal((await w.send('POST', '/logout', sus.token)).status, 204, 'suspended');
    const dis = await w.ready();
    await w.adminOperators.remove({ actorId: ADMIN, userId: dis.account.userId });
    assert.equal((await w.send('POST', '/logout', dis.token)).status, 204, 'disabled');
    assert.equal((await w.send('POST', '/logout', `pbs_${'A'.repeat(43)}`)).status, 204, 'unknown');
    const logoutsBefore = (await w.audits('account.logout')).length;
    // Expired (past 12 hours, still open): ended by its holder as logout, account.logout by the account itself.
    const exp = await w.ready();
    await w.age(exp.account.userId);
    assert.equal((await w.send('GET', '/session', exp.token)).status, 401, 'expired: refused for everything else');
    assert.equal((await w.send('POST', '/logout', exp.token)).status, 204, 'expired');
    assert.deepEqual((await w.sessions(exp.account.userId)).map((s) => s['end_reason']).sort(), ['logout', 'password_changed'], 'the aged session was ended as logout');
    assert.equal((await w.send('POST', '/logout', exp.token)).status, 204, 'already ended');
    const logouts = await w.audits('account.logout');
    assert.equal(logouts.length, logoutsBefore + 1, 'only the expired-but-open session was ended');
    assert.deepEqual([logouts.at(-1)!['actor_id'], JSON.parse(String(logouts.at(-1)!['payload']))['userId']], [exp.account.userId, exp.account.userId]);
    assert.equal((await w.sessions(sus.account.userId)).at(-1)!['end_reason'], 'suspended', 'an ended session keeps its reason');
    assert.equal((await w.sessions(dis.account.userId)).at(-1)!['end_reason'], 'disabled');
    await w.assertNothingSecret();
  });

  pgTest('per address: 20 failed sign-ins from one address (any usernames) lock that address (429); others and correct sign-ins are unaffected', async () => {
    const w = await world();
    const a = await w.create();
    const venue = { 'X-Test-Socket': '::ffff:192.168.1.50' }; // IPv4-mapped: counted as 192.168.1.50
    for (let i = 0; i < 25; i++) assert.equal((await w.login(a.username, TEMP_PW, venue)).status, 200, `correct sign-in ${i} gives its attempt back`);
    for (let i = 0; i < 20; i++) {
      const r = await w.login(`spray${i}`, 'Not-The-Password1', { 'X-Test-Socket': '192.168.1.50' });
      assert.deepEqual([r.status, r.json['code']], [401, 'invalid_credentials'], `failure ${i}`);
    }
    const locked = await w.login(a.username, TEMP_PW, venue);
    assert.deepEqual([locked.status, locked.json['code']], [429, 'login_locked'], 'the right password from the locked address: refused before comparing');
    assert.ok(Number(locked.headers.get('retry-after')) > 0);
    assert.equal((await w.login(a.username, TEMP_PW, { 'X-Test-Socket': '192.168.1.51' })).status, 200, 'another address');
    // X-Forwarded-For from a caller that is not a configured proxy is ignored: the locked socket stays locked.
    const spoof = await w.login(a.username, TEMP_PW, { ...venue, 'X-Forwarded-For': '203.0.113.9' });
    assert.equal(spoof.status, 429);
    // IPv6: one /64 is one address.
    for (let i = 0; i < 20; i++) await w.login(`six${i}`, 'Not-The-Password1', { 'X-Test-Socket': `2001:db8:5:6::${(i + 1).toString(16)}` });
    assert.equal((await w.login(a.username, TEMP_PW, { 'X-Test-Socket': '2001:db8:5:6:ffff::1' })).status, 429);
    const keys = Object.keys(w.mem.dump()).join(' ');
    assert.doesNotMatch(keys, /192\.168|2001|203\.0/, 'no address in the key space');
  });

  pgTest('per address: no socket address fails closed (503, nothing compared); Redis down fails closed (503)', async () => {
    const w = await world();
    const a = await w.create();
    const none = await w.login(a.username, TEMP_PW, { 'X-Test-Socket': 'not-an-address' });
    assert.deepEqual([none.status, none.json['code']], [503, 'login_unavailable']);
    w.faulty.failAttempt = true;
    const down = await w.login(a.username, TEMP_PW);
    assert.deepEqual([down.status, down.json['code']], [503, 'login_unavailable']);
    w.faulty.failAttempt = false;
    assert.equal((await w.audits('account.login')).length, 0, 'no session was opened');
  });

  pgTest('separation: an Online Bingo session cannot use the account routes; an unknown or malformed Physical token is 401', async () => {
    const w = await world();
    assert.deepEqual([(await w.send('GET', '/auth/session', w.adminToken)).status, (await w.send('GET', '/auth/session', w.adminToken)).json['code']], [403, 'not_physical_account']);
    const change = await w.changePassword(w.adminToken, 'anything-at-all1', NEW_PW);
    assert.deepEqual([change.status, change.json['code']], [403, 'not_physical_account']);
    assert.equal((await w.send('GET', '/operators', w.adminToken)).status, 200, 'the main admin keeps signing in through Online Bingo');
    assert.equal((await w.send('GET', '/session', `pbs_${'A'.repeat(43)}`)).status, 401);
    assert.equal((await w.send('GET', '/session', `pbs_${'A'.repeat(42)}`)).status, 401);
  });
});
