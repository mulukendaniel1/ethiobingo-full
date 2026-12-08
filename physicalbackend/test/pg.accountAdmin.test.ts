// B3c: the main admin creates Physical operator accounts and resets their passwords, over HTTP against a real PostgreSQL test schema
// (physical*_test on port 5434 only, a throw-away pt_ schema per test) with the real services, authenticators, Argon2id hashing and
// the 0006/0012/0013 triggers. The sign-in limiter runs on the in-memory Redis double: no real Redis is touched.
//   permissions  main admin only, fresh, with the admin's own PIN; an Online operator, a Physical operator and nobody are refused
//   create       201 with the temporary password once (no-store); version 1, must_change_password, on the allowlist; Argon2id with the
//                approved parameters; account.created (phone masked) + operator.added by the admin in one transaction
//   validation   the B3a field rules; unknown body fields refused; duplicate username (any case) and phone (any form) -> 409, nothing
//                written, also when two creations race
//   first login  the temporary password signs in with the password change required; after the change the old one no longer works
//   reset        a new, different temporary password; version + 1; must change again; the open session ended (reset) at once;
//                account.password.reset; the old password refused; the sign-in lock is kept (owner decision)
//   list         (B3d) GET /operators/accounts: main admin only, no PIN, each account with its allowlist and suspension state; no
//                hash, token or password in the answer
//   secrets      nothing recorded or logged holds a temporary password, a hash or a token
import { describe, before, after, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { createApp } from '../src/app.ts';
import type { AdminAuthenticator } from '../src/auth/authenticator.ts';
import { parseBearerHeader } from '../src/auth/bearer.ts';
import { combineAuthenticators, createLocalAuthenticator } from '../src/auth/localSession.ts';
import type { AdminIdentity } from '../src/auth/types.ts';
import type { SqlPool } from '../src/db/pgTypes.ts';
import { PostgresAuditStore } from '../src/db/postgresAuditStore.ts';
import { UnitOfWork } from '../src/db/unitOfWork.ts';
import { checkPasswordRules } from '../src/domain/passwordPolicy.ts';
import { accessRoutes } from '../src/http/accessRoutes.ts';
import { accountAdminRoutes } from '../src/http/accountAdminRoutes.ts';
import { accountRoutes } from '../src/http/accountRoutes.ts';
import { logoutRoutes } from '../src/http/logoutRoutes.ts';
import { AuditLog } from '../src/lib/audit.ts';
import { RedisLoginAttemptLimiter } from '../src/lib/loginAttempts.ts';
import { PASSWORD_HASH_RE, verifyPassword } from '../src/lib/passwordHash.ts';
import { MemoryPinAttemptLimiter } from '../src/lib/pinAttempts.ts';
import { hashPin } from '../src/lib/pinHash.ts';
import { PhysicalRedis } from '../src/lib/redis.ts';
import { AccountAdminService } from '../src/services/accountAdminService.ts';
import { AccountSessionService } from '../src/services/accountSessionService.ts';
import { OperatorService } from '../src/services/operatorService.ts';
import { PinService } from '../src/services/pinService.ts';
import { SettingsService } from '../src/services/settingsService.ts';
import { SubscriptionService } from '../src/services/subscriptionService.ts';
import { makeToken } from './helpers/authFixtures.ts';
import { testConfig } from './helpers/httpAccess.ts';
import { MemoryRedis } from './helpers/memoryRedis.ts';
import { TestDb, pgConfigured, pgTest, type FreshSchema } from './helpers/pgTestDb.ts';

const ADMIN = 'localmainadmin0000000001';
const ONLINE_OP = 'localop00000000000000001';
const ADMIN_PIN = '482916';
const NEW_PW = 'Blue-Nile42Morning';
const PERSON = { username: 'abebe.k', fullName: 'Abebe Kebede', phone: '0911 22 33 44', location: 'Bole, Addis Ababa' };

let db: TestDb;

describe('B3c main admin account creation and password reset against a real PostgreSQL test database', () => {
  before(async () => {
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
    const f = (current = await db.fresh({ poolMax: 6 }));
    const pool: SqlPool = f.pool;
    const cfg = testConfig();
    const secrets: string[] = []; // every password and token seen: none may ever be recorded or logged
    const online = new Map<string, AdminIdentity>();
    const onlineAuth: AdminAuthenticator = {
      async authenticate(request) {
        const parsed = parseBearerHeader(request.headers.get('authorization'));
        const identity = parsed.ok ? online.get(parsed.token) : undefined;
        return identity ? { ok: true, identity, source: 'upstream' } : { ok: false, kind: 'unauthenticated', reason: 'missing_header' };
      },
    };
    const auth = combineAuthenticators(onlineAuth, createLocalAuthenticator({ db: pool, logger: { warn() {} } }));
    const uow = new UnitOfWork({ pool, auditSecret: cfg.auditSecret, requireSession: true });
    const loginUow = new UnitOfWork({ pool, auditSecret: cfg.auditSecret });
    const mem = new MemoryRedis();
    const accounts = new AccountSessionService({ uow, loginUow, db: pool, attempts: new RedisLoginAttemptLimiter(new PhysicalRedis(mem)) });
    const operators = new OperatorService({ uow, db: pool });
    const pins = new PinService({ uow, db: pool, attempts: new MemoryPinAttemptLimiter(), hash: (p) => hashPin(p, { N: 1024, r: 8, p: 1 }) });
    const settings = new SettingsService({ uow, db: pool });
    const accountAdmin = new AccountAdminService({ uow, db: pool }); // the production Argon2id parameters
    const logs: string[] = [];
    const logger = { error: (m: string, x: Record<string, unknown>) => void logs.push(JSON.stringify({ m, x })) };
    const app = createApp(cfg, { auth, audit: new AuditLog(new PostgresAuditStore(pool), cfg.auditSecret) })
      .use(accessRoutes({ auth, operators, pins, settings, logger }))
      .use(accountAdminRoutes({ auth, operators, pins, accountAdmin, logger }))
      .use(accountRoutes({ auth, accounts, logger, socketAddressForTests: () => '192.168.1.20' }))
      .use(logoutRoutes({ auth, uow, accounts, logger }));

    const send = async (method: string, path: string, token: string | null, body?: unknown) => {
      const h: Record<string, string> = {};
      if (token !== null) {
        h['Authorization'] = `Bearer ${token}`;
        secrets.push(token);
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
      const temp = json['temporaryPassword'];
      if (typeof temp === 'string') secrets.push(temp);
      if (typeof json['token'] === 'string') secrets.push(json['token']);
      return { status: res.status, json, text, headers: res.headers };
    };
    const admin = makeToken();
    online.set(admin, { userId: ADMIN, isMainAdmin: true });
    const onlineOp = makeToken();
    online.set(onlineOp, { userId: ONLINE_OP, isMainAdmin: false });
    const stranger = makeToken();
    online.set(stranger, { userId: 'localnobody0000000000001', isMainAdmin: false });
    assert.equal((await send('POST', '/pin', admin, { newPin: ADMIN_PIN })).status, 201);
    await new OperatorService({ uow: loginUow, db: pool }).add({ actorId: ADMIN, userId: ONLINE_OP });
    assert.equal((await send('POST', '/pin', onlineOp, { newPin: '771204' })).status, 201);

    const create = (body: Record<string, unknown> = {}, token = admin) => send('POST', '/operators/accounts', token, { ...PERSON, pin: ADMIN_PIN, ...body });
    const reset = (userId: string, token = admin, pin: unknown = ADMIN_PIN) => send('POST', `/operators/${userId}/password-reset`, token, { pin });
    const login = (username: string, password: string) => {
      secrets.push(password);
      return send('POST', '/auth/login', null, { username, password });
    };
    const rows = async (sql: string, values: unknown[] = []) => (await pool.query(sql, values)).rows as Array<Record<string, unknown>>;
    const audits = (action: string) => rows(`SELECT actor_id, payload::text AS payload FROM physical_audit WHERE action = $1 ORDER BY seq`, [action]);
    const counts = async () => ({
      accounts: Number((await rows('SELECT count(*)::int AS n FROM physical_operator_accounts'))[0]!['n']),
      allowlist: Number((await rows('SELECT count(*)::int AS n FROM physical_operators WHERE removed_at IS NULL'))[0]!['n']),
      // every audit record except the PIN checks, which the PIN service records on every confirmation (pin.verified / pin.failed)
      audit: Number((await rows(`SELECT count(*)::int AS n FROM physical_audit WHERE action NOT LIKE 'pin.%'`))[0]!['n']),
    });
    const hashOf = async (userId: string) => String((await rows('SELECT password_hash FROM physical_operator_accounts WHERE user_id = $1', [userId]))[0]!['password_hash']);
    const assertNothingSecret = async () => {
      const hashes = (await rows('SELECT password_hash FROM physical_operator_accounts')).map((r) => String(r['password_hash']));
      const recorded = JSON.stringify(await rows('SELECT actor_id, action, payload::text FROM physical_audit')) + logs.join('\n');
      for (const s of new Set([...secrets, ...hashes])) if (s !== '') assert.ok(!recorded.includes(s), 'a secret was recorded or logged');
      assert.doesNotMatch(recorded, /\$argon2|pbs_|temporaryPassword/);
    };
    return { pool, mem, admin, onlineOp, stranger, send, create, reset, login, rows, audits, counts, hashOf, assertNothingSecret, logs };
  }

  pgTest('permissions: only a main admin with a fresh check and their own PIN; operators, Physical sessions and nobody are refused', async () => {
    const w = await world();
    const before = await w.counts();
    assert.equal((await w.send('POST', '/operators/accounts', null, { ...PERSON, pin: ADMIN_PIN })).status, 401);
    for (const token of [w.onlineOp, w.stranger]) {
      const r = await w.create({}, token);
      assert.equal(r.status, 403, r.text);
      assert.equal((await w.reset('pa_aaaaaaaaaaaaaaaaaaaaaaaaaa', token)).status, 403);
    }
    assert.deepEqual([(await w.create({ pin: undefined })).status, (await w.create({ pin: undefined })).json['code']], [403, 'pin_required']);
    assert.equal((await w.create({ pin: '000000' })).status, 403, 'a wrong PIN');
    assert.equal((await w.reset('pa_aaaaaaaaaaaaaaaaaaaaaaaaaa', w.admin, '000000')).status, 403);
    assert.deepEqual(await w.counts(), before, 'nothing written');
    assert.equal((await w.audits('pin.failed')).filter((a) => a['actor_id'] === ADMIN).length, 2, 'both wrong PINs were recorded');
    // A Physical operator, even signed in and past the first change, is never a main admin.
    const made = await w.create();
    assert.equal(made.status, 201, made.text);
    const first = await w.login(PERSON.username, String(made.json['temporaryPassword']));
    const changed = await w.send('POST', '/auth/password', String(first.json['token']), { currentPassword: made.json['temporaryPassword'], newPassword: NEW_PW, confirmPassword: NEW_PW });
    assert.equal(changed.status, 200, changed.text);
    const physical = String(changed.json['token']);
    assert.equal((await w.send('POST', '/pin', physical, { newPin: '559012' })).status, 201);
    assert.equal((await w.send('POST', '/operators/accounts', physical, { ...PERSON, username: 'kebede', phone: '0922334455', pin: '559012' })).status, 403);
    assert.equal((await w.send('POST', `/operators/${String((made.json['account'] as Record<string, unknown>)['userId'])}/password-reset`, physical, { pin: '559012' })).status, 403);
    await w.assertNothingSecret();
  });

  pgTest('create: 201 with the temporary password once (no-store); Argon2id with the approved parameters; version 1, must change, on the allowlist; both audit records', async () => {
    const w = await world();
    const r = await w.create();
    assert.equal(r.status, 201, r.text);
    assert.equal(r.headers.get('cache-control'), 'no-store');
    const account = r.json['account'] as Record<string, unknown>;
    const temp = String(r.json['temporaryPassword']);
    assert.deepEqual(Object.keys(r.json).sort(), ['account', 'temporaryPassword']);
    assert.match(String(account['userId']), /^pa_[a-z2-7]{26}$/);
    assert.deepEqual({ ...account, userId: 'x' }, { userId: 'x', username: 'abebe.k', fullName: 'Abebe Kebede', location: 'Bole, Addis Ababa', phone: '+251911223344', mustChangePassword: true, version: 1 });
    assert.doesNotMatch(r.text, /argon2|hash|token/i);
    assert.ok(checkPasswordRules(temp, { username: 'abebe.k', phoneE164: '+251911223344' }).ok, 'the temporary password passes the B3a policy');
    const userId = String(account['userId']);
    const hash = await w.hashOf(userId);
    const m = PASSWORD_HASH_RE.exec(hash);
    assert.ok(m !== null, 'an Argon2id PHC string');
    assert.deepEqual([Number(m[1]), Number(m[2]), Number(m[3])], [19456, 2, 1], 'the approved parameters');
    assert.equal(await verifyPassword(temp, hash), true);
    assert.equal(await verifyPassword(`${temp}x`, hash), false);
    const row = (await w.rows('SELECT must_change_password, version, created_by FROM physical_operator_accounts WHERE user_id = $1', [userId]))[0]!;
    assert.deepEqual(row, { must_change_password: true, version: 1, created_by: ADMIN });
    assert.equal((await w.rows('SELECT 1 FROM physical_operators WHERE user_id = $1 AND removed_at IS NULL AND added_by = $2', [userId, ADMIN])).length, 1);
    const created = await w.audits('account.created');
    assert.deepEqual(created.map((a) => [a['actor_id'], JSON.parse(String(a['payload']))]), [[ADMIN, { userId, username: 'abebe.k', phone: '***3344', version: 1 }]]);
    const added = (await w.audits('operator.added')).filter((a) => JSON.parse(String(a['payload']))['userId'] === userId);
    assert.deepEqual(added.map((a) => a['actor_id']), [ADMIN]);
    const xmins = await w.rows(`SELECT DISTINCT xmin::text AS x FROM physical_audit WHERE action IN ('account.created', 'operator.added') AND payload::jsonb ->> 'userId' = $1`, [userId]);
    assert.equal(xmins.length, 1, 'one transaction');
    await w.assertNothingSecret();
  });

  pgTest('first sign-in: the temporary password works, only the change is allowed until done, then the temporary password is refused', async () => {
    const w = await world();
    const made = await w.create();
    const temp = String(made.json['temporaryPassword']);
    const first = await w.login('ABEBE.K', temp);
    assert.equal(first.status, 200, first.text);
    assert.equal((first.json['account'] as Record<string, unknown>)['mustChangePassword'], true);
    const token = String(first.json['token']);
    const blocked = await w.send('GET', '/session', token);
    assert.deepEqual([blocked.status, blocked.json['code']], [403, 'password_change_required']);
    const changed = await w.send('POST', '/auth/password', token, { currentPassword: temp, newPassword: NEW_PW, confirmPassword: NEW_PW });
    assert.equal(changed.status, 200, changed.text);
    assert.equal((await w.send('GET', '/session', String(changed.json['token']))).status, 200);
    assert.equal((await w.login('abebe.k', temp)).status, 401, 'the temporary password no longer works');
    await w.assertNothingSecret();
  });

  pgTest('validation: the B3a rules per field; unknown body fields refused; nothing written', async () => {
    const w = await world();
    const before = await w.counts();
    for (const [over, field] of [
      [{ username: 'ab' }, 'username'], [{ username: 'root' }, 'username'], [{ username: 'abebe k' }, 'username'],
      [{ fullName: 'A' }, 'fullName'], [{ fullName: 'Abebe <b>' }, 'fullName'],
      [{ phone: '0811223344' }, 'phone'], [{ phone: '12345' }, 'phone'],
      [{ location: '' }, 'location'], [{ location: 'L'.repeat(81) }, 'location'],
    ] as const) {
      const r = await w.create(over);
      assert.deepEqual([r.status, r.json['code'], r.json['field']], [400, 'invalid_input', field], JSON.stringify(over));
    }
    for (const extra of [{ role: 'main_admin' }, { isMainAdmin: true }, { password: 'Chosen-By-Admin9' }, { mustChangePassword: false }, { userId: 'pa_aaaaaaaaaaaaaaaaaaaaaaaaaa' }]) {
      assert.equal((await w.create(extra)).status, 400, JSON.stringify(extra));
    }
    assert.equal((await w.reset('localop0001')).status, 400, 'not a Physical account id');
    const bad = await w.reset('bad%20id!');
    assert.ok([400, 404].includes(bad.status), `a malformed path id is refused (${bad.status})`);
    assert.deepEqual(await w.counts(), before);
  });

  pgTest('duplicates: the same username in any case or the same phone in any form is refused (409), nothing written, also when two creations race', async () => {
    const w = await world();
    assert.equal((await w.create()).status, 201);
    const before = await w.counts();
    const dupName = await w.create({ username: ' ABEBE.K ', phone: '0922334455' });
    assert.deepEqual([dupName.status, dupName.json['code'], dupName.json['field']], [409, 'username_taken', 'username']);
    const dupPhone = await w.create({ username: 'kebede', phone: '+251-911-223-344' });
    assert.deepEqual([dupPhone.status, dupPhone.json['code'], dupPhone.json['field']], [409, 'phone_taken', 'phone']);
    assert.deepEqual(await w.counts(), before, 'no account, allowlist entry or audit record');
    const race = await Promise.all([w.create({ username: 'almaz', phone: '0933445566' }), w.create({ username: 'almaz', phone: '0944556677' })]);
    assert.deepEqual(race.map((r) => r.status).sort(), [201, 409]);
    assert.equal((await w.rows(`SELECT count(*)::int AS n FROM physical_operator_accounts WHERE username = 'almaz'`))[0]!['n'], 1);
    await w.assertNothingSecret();
  });

  pgTest('reset: a new different temporary password, version + 1, must change again, the open session ended at once (reset), audited', async () => {
    const w = await world();
    const made = await w.create();
    const userId = String((made.json['account'] as Record<string, unknown>)['userId']);
    const first = await w.login('abebe.k', String(made.json['temporaryPassword']));
    const changed = await w.send('POST', '/auth/password', String(first.json['token']), { currentPassword: made.json['temporaryPassword'], newPassword: NEW_PW, confirmPassword: NEW_PW });
    const token = String(changed.json['token']);
    assert.equal((await w.send('GET', '/session', token)).status, 200);
    const oldHash = await w.hashOf(userId);
    const r = await w.reset(userId);
    assert.equal(r.status, 200, r.text);
    assert.equal(r.headers.get('cache-control'), 'no-store');
    const temp = String(r.json['temporaryPassword']);
    assert.notEqual(temp, made.json['temporaryPassword']);
    assert.deepEqual([(r.json['account'] as Record<string, unknown>)['mustChangePassword'], (r.json['account'] as Record<string, unknown>)['version']], [true, 3]);
    const newHash = await w.hashOf(userId);
    assert.notEqual(newHash, oldHash);
    assert.ok(await verifyPassword(temp, newHash));
    assert.equal((await w.send('GET', '/session', token)).status, 401, 'the session ended at once');
    const sessions = await w.rows(`SELECT end_reason FROM physical_account_sessions WHERE user_id = $1 ORDER BY created_at, session_id`, [userId]);
    assert.deepEqual(sessions.map((s) => s['end_reason']), ['password_changed', 'reset']);
    const ended = (await w.audits('account.session.ended')).at(-1)!;
    assert.equal(ended['actor_id'], ADMIN);
    assert.equal(JSON.parse(String(ended['payload']))['reason'], 'reset');
    assert.deepEqual((await w.audits('account.password.reset')).map((a) => [a['actor_id'], JSON.parse(String(a['payload']))]), [[ADMIN, { userId, version: 3 }]]);
    assert.equal((await w.login('abebe.k', NEW_PW)).status, 401, 'the old password is refused');
    const again = await w.login('abebe.k', temp);
    assert.equal(again.status, 200);
    assert.equal((again.json['account'] as Record<string, unknown>)['mustChangePassword'], true);
    assert.equal((await w.reset('pa_aaaaaaaaaaaaaaaaaaaaaaaaaa')).status, 404, 'no such account');
    await w.assertNothingSecret();
  });

  pgTest('list (B3d): main admin only, no PIN; every account with must-change, allowlist and suspension state; nothing secret', async () => {
    const w = await world();
    const list = () => w.send('GET', '/operators/accounts', w.admin);
    const empty = await list();
    assert.equal(empty.status, 200, empty.text);
    assert.equal(empty.headers.get('cache-control'), 'no-store');
    assert.deepEqual(empty.json, { accounts: [] });
    for (const token of [w.onlineOp, w.stranger]) assert.equal((await w.send('GET', '/operators/accounts', token)).status, 403);
    assert.equal((await w.send('GET', '/operators/accounts', null)).status, 401);
    const a = await w.create();
    const b = await w.create({ username: 'almaz', phone: '0922334455', fullName: 'Almaz Ayana' });
    const idA = String((a.json['account'] as Record<string, unknown>)['userId']);
    const idB = String((b.json['account'] as Record<string, unknown>)['userId']);
    // b signs in and changes the password; a is removed from the allowlist; b's subscription is suspended
    const first = await w.login('almaz', String(b.json['temporaryPassword']));
    assert.equal((await w.send('POST', '/auth/password', String(first.json['token']), { currentPassword: b.json['temporaryPassword'], newPassword: NEW_PW, confirmPassword: NEW_PW })).status, 200);
    assert.equal((await w.send('POST', `/operators/${idA}/remove`, w.admin, { pin: ADMIN_PIN })).status, 200);
    // b's subscription through the real services (as pg.sessionSuspension does): a priced plan, a cash payment approved, then suspended
    const subs = new SubscriptionService({ uow: new UnitOfWork({ pool: w.pool, auditSecret: testConfig().auditSecret }), pool: w.pool });
    await subs.changePlan({ actorId: ADMIN, code: '7d', priceSantim: 10_000, active: true, expectedVersion: 1 });
    const p = await subs.submitPayment({ actorId: idB, plan: '7d', provider: 'cash', transactionId: null, priceSantim: 10_000 });
    await subs.approvePayment({ actorId: ADMIN, paymentId: p.payment.id, reason: 'cash counted', expectedVersion: 1 });
    await subs.suspend({ actorId: ADMIN, userId: idB, reason: 'test', expectedVersion: 1 });
    const r = await list();
    assert.equal(r.status, 200, r.text);
    const rows = r.json['accounts'] as Array<Record<string, unknown>>;
    assert.deepEqual(rows.map((x) => x['username']), ['abebe.k', 'almaz'], 'ordered by username');
    assert.deepEqual(Object.keys(rows[0]!).sort(), ['createdAt', 'createdBy', 'fullName', 'location', 'mustChangePassword', 'onAllowlist', 'phone', 'suspended', 'userId', 'username', 'version']);
    assert.deepEqual([rows[0]!['userId'], rows[0]!['mustChangePassword'], rows[0]!['onAllowlist'], rows[0]!['suspended'], rows[0]!['createdBy']], [idA, true, false, false, ADMIN]);
    assert.deepEqual([rows[1]!['userId'], rows[1]!['mustChangePassword'], rows[1]!['onAllowlist'], rows[1]!['suspended']], [idB, false, true, true]);
    assert.doesNotMatch(r.text, /argon2|pbs_|password_hash|temporaryPassword|token/i);
    await w.assertNothingSecret();
  });

  pgTest('reset keeps an active sign-in lock (owner decision): the new temporary password is refused until the lock expires', async () => {
    const w = await world();
    const made = await w.create();
    const userId = String((made.json['account'] as Record<string, unknown>)['userId']);
    for (let i = 0; i < 5; i += 1) assert.equal((await w.login('abebe.k', 'Wrong-Password9!')).status, 401);
    const r = await w.reset(userId);
    assert.equal(r.status, 200);
    const locked = await w.login('abebe.k', String(r.json['temporaryPassword']));
    assert.deepEqual([locked.status, locked.json['code']], [429, 'login_locked']);
    await w.assertNothingSecret();
  });
});
