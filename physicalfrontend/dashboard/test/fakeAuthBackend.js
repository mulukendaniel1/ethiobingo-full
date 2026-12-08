// B3d: Physical operator accounts and sign-in added to test/fakeBackend.js (frozen) through its `over` table, on top of
// test/fakeOperatorBackend.js (frozen: the allowlist, the PINs, the settings), without changing any of them. The backend's own code,
// imported read-only, decides wherever it can run without PostgreSQL: the real account route handlers (routes/accountAdmin.ts
// createAccountAdminHandlers: requireAccess with operator.manage, main admin only, the fresh check, the body with only its allowed
// fields, the id, the admin's PIN through the real PinService, then the service), the real field parsers (domain/account.ts), the
// real password policy (domain/passwordPolicy.ts checkNewPassword), the real temporary password generator, the real error classes
// (AccountAdminError, AccountSessionError, LoginLockedError) and errors.ts for every answer. Only these stand in:
//   accounts   the table physical_operator_accounts in memory (a password kept in plain text: this is a test double, and it is
//              never shown); create adds the allowlist entry through the real OperatorService, as the service does in one
//              transaction.
//   sessions   Physical tokens (pbs_...) and their state. Every request with one passes the guard first, as auth/guard.ts and
//              auth/localSession.ts answer it: ended or unknown 401 "Not authenticated", expired 401 "Session expired", off the
//              allowlist 403 account_disabled, suspended 403 account_suspended, and a password still to change 403
//              password_change_required except for POST /auth/password, GET /auth/session and POST /logout (which always ends it: 204).
//   attempts   5 wrong passwords lock the username: 429 login_locked with Retry-After (LoginLockedError).
// Test controls: suspend(userId), suspendKeepingSessions(userId), disableKeepingSessions(userId), enable(userId) and reinstate(userId) (the subscription; a suspension ends the session, as B3b does), expire(token),
// endSessions(userId, reason), lock(username), accounts(), tokensOf(userId), adminAudit, the controls of fakeOperatorBackend.
import { json, sessionInfo } from './fakeBackend.js';
import { withOperators } from './fakeOperatorBackend.js';

const BACKEND = new URL('../../../physicalbackend/src/', import.meta.url);
const load = (p) => import(new URL(p, BACKEND).href);
const { createAccountAdminHandlers } = await load('routes/accountAdmin.ts');
const { AccountAdminError } = await load('services/accountAdminService.ts');
const { AccountSessionError, LoginLockedError, INVALID_CREDENTIALS_MESSAGE } = await load('services/accountSessionService.ts');
const { newAccountId, parseFullName, parseLocation, parsePhone, parseUsername } = await load('domain/account.ts');
const { checkNewPassword } = await load('domain/passwordPolicy.ts');
const { generateTemporaryPassword } = await load('domain/temporaryPassword.ts');
const { errorResponse } = await load('http/errors.ts');

const QUIET_LOG = { error() {} };
const LOCK_AFTER = 5;
const LOCK_MS = 15 * 60 * 1000;
const B64 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_';
let tokenSeq = 0;
const newToken = () => {
  tokenSeq += 1;
  let s = `${tokenSeq}`.padStart(6, '0');
  while (s.length < 43) s += B64[(s.length * 7 + tokenSeq) % 64];
  return `pbs_${s}`;
};
const at = () => new Date(Date.UTC(2026, 11, 6, 7, 0, 0) + tokenSeq * 1000).toISOString();

/**
 * @param {ReturnType<typeof import('./fakeBackend.js').fakeBackend>} be
 * @param {{ admin?: string, operators?: string[], pinSetFor?: string[] }} [opts]
 */
export async function withAccounts(be, opts = {}) {
  const admin = opts.admin ?? 'u_admin';
  const ob = await withOperators(be, { pinSetFor: opts.pinSetFor ?? [admin], operators: opts.operators ?? [] });
  /** @type {Map<string, any>} */ const accounts = new Map();
  /** @type {Map<string, { userId: string, ended: string | null, expired: boolean }>} */ const tokens = new Map();
  const suspended = new Set();
  /** @type {Map<string, number>} */ const failures = new Map();
  const locked = new Set();
  const adminAudit = [];
  const calls = [];

  const bare = ({ password: _p, ...rest }) => rest; // never the password, even to the real DTO
  const byName = (u) => [...accounts.values()].find((a) => a.username === u) ?? null;
  const disabled = new Set(); // off the allowlist with the session still open (a race the guard answers with 403 account_disabled)
  const onAllowlist = (userId) => ob.active().includes(userId) && !disabled.has(userId);
  const accountDto = (a) => ({ userId: a.userId, username: a.username, fullName: a.fullName, location: a.location, mustChangePassword: a.mustChangePassword, version: a.version });
  const endSessions = (userId, reason) => {
    for (const t of tokens.values()) if (t.userId === userId && t.ended === null) t.ended = reason;
  };
  const issue = (a) => {
    endSessions(a.userId, 'replaced');
    const token = newToken();
    tokens.set(token, { userId: a.userId, ended: null, expired: false });
    // GET /session (fakeOperatorBackend) fixes the identity of a token when it first reads it: from the session it says now
    be.state.session = sessionInfo({ userId: a.userId, isMainAdmin: false, role: 'operator', pinSet: false });
    return { token, session: { sessionId: `ps_${token.slice(4, 30).toLowerCase()}`, createdAt: at(), expiresAt: at() }, account: accountDto(a) };
  };

  // ---- the account service the real routes call (services/accountAdminService.ts, its contract and errors)
  const field = (name, r) => {
    if (!r.ok) throw new AccountAdminError('invalid_input', `${name} is not valid`, name, r.reason);
    return r.value;
  };
  const accountAdmin = {
    async list() {
      return [...accounts.values()].sort((x, y) => (x.username < y.username ? -1 : 1)).map((a) => ({
        account: bare(a), onAllowlist: onAllowlist(a.userId), suspended: suspended.has(a.userId),
      }));
    },
    async create(cmd) {
      const username = field('username', parseUsername(cmd.username));
      const fullName = field('fullName', parseFullName(cmd.fullName));
      const phoneE164 = field('phone', parsePhone(cmd.phone));
      const location = field('location', parseLocation(cmd.location));
      if (byName(username) !== null) throw new AccountAdminError('username_taken', 'That username is already taken', 'username');
      if ([...accounts.values()].some((a) => a.phoneE164 === phoneE164)) throw new AccountAdminError('phone_taken', 'That phone number is already used by another account', 'phone');
      const temporaryPassword = generateTemporaryPassword({ username, phoneE164 });
      const a = { userId: newAccountId(), username, phoneE164, fullName, location, password: temporaryPassword, mustChangePassword: true, version: 1, createdBy: cmd.actorId, createdAt: at() };
      accounts.set(a.userId, a);
      await ob.operators.add({ actorId: cmd.actorId, userId: a.userId });
      adminAudit.push({ actorId: cmd.actorId, action: 'account.created', payload: { userId: a.userId, username } });
      return { account: bare(a), temporaryPassword };
    },
    async resetPassword(cmd) {
      const a = accounts.get(cmd.userId);
      if (a === undefined) throw new AccountAdminError('account_not_found', 'No such account');
      const temporaryPassword = generateTemporaryPassword({ username: a.username, phoneE164: a.phoneE164 });
      Object.assign(a, { password: temporaryPassword, mustChangePassword: true, version: a.version + 1 });
      endSessions(a.userId, 'reset');
      adminAudit.push({ actorId: cmd.actorId, action: 'account.password.reset', payload: { userId: a.userId, version: a.version } });
      return { account: bare(a), temporaryPassword };
    },
  };

  // ---- the real account admin routes. The caller: the account a token was issued to (fakeOperatorBackend's rule).
  const identities = new Map();
  const current = () => ({ userId: be.state.session.userId, role: be.state.session.role });
  const before = be.over['GET /session'];
  be.over['GET /session'] = (c) => {
    if (!identities.has(c.auth)) identities.set(c.auth, current());
    return before(c);
  };
  const auth = {
    async authenticate(request) {
      const id = identities.get(request.headers.get('authorization')) ?? current();
      return { ok: true, identity: { userId: id.userId, isMainAdmin: id.role === 'main_admin' }, source: 'upstream' };
    },
  };
  const h = createAccountAdminHandlers({ auth, operators: ob.operators, pins: ob.pins, accountAdmin, logger: QUIET_LOG });
  const request = (c, method) => new Request(`http://fake${c.path}`, {
    method,
    headers: { authorization: c.auth ?? '', ...(method === 'GET' ? {} : { 'content-type': 'application/json' }) },
    ...(method === 'GET' ? {} : { body: JSON.stringify(c.body ?? {}) }),
  });
  be.over['GET /operators/accounts'] = (c) => h.list(request(c, 'GET'));
  be.over['POST /operators/accounts'] = (c) => h.create(request(c, 'POST'));
  const RESET = /^POST \/operators\/([^/]+)\/password-reset$/;
  const lookup = Object.getPrototypeOf(be.over); // fakeOperatorBackend's lookup of /operators/<id>/remove and /pin-reset
  Object.setPrototypeOf(be.over, new Proxy({}, {
    get(_t, key) {
      const m = typeof key === 'string' ? RESET.exec(key) : null;
      if (m !== null) return (c) => h.resetPassword(request(c, 'POST'), { userId: decodeURIComponent(m[1]) });
      return Reflect.get(lookup, key);
    },
  }));

  // ---- sign-in and the own password (routes/accounts.ts, services/accountSessionService.ts)
  be.over['POST /auth/login'] = (c) => {
    const username = typeof c.body.username === 'string' ? c.body.username.trim().toLowerCase() : '';
    if (locked.has(username)) throw new LoginLockedError(LOCK_MS);
    const a = byName(username);
    if (a === null || a.password !== c.body.password) {
      const n = (failures.get(username) ?? 0) + 1;
      failures.set(username, n);
      if (n >= LOCK_AFTER) locked.add(username);
      throw new AccountSessionError('invalid_credentials', INVALID_CREDENTIALS_MESSAGE);
    }
    if (!onAllowlist(a.userId)) throw new AccountSessionError('account_disabled', 'This account is disabled');
    if (suspended.has(a.userId)) throw new AccountSessionError('subscription_suspended', 'This account is suspended');
    failures.delete(username);
    return json(200, issue(a));
  };
  be.over['POST /auth/password'] = (c) => {
    const t = tokens.get(String(c.auth).replace(/^Bearer /, ''));
    const a = t === undefined ? undefined : accounts.get(t.userId);
    if (a === undefined) throw new AccountSessionError('not_physical_account', 'Only a Physical Bingo account can do this');
    if (c.body.currentPassword !== a.password) {
      const n = (failures.get(a.username) ?? 0) + 1;
      failures.set(a.username, n);
      if (n >= LOCK_AFTER) locked.add(a.username);
      throw new AccountSessionError('current_password_incorrect', 'The current password is incorrect');
    }
    const r = checkNewPassword({ password: c.body.newPassword, confirm: c.body.confirmPassword, current: c.body.currentPassword }, { username: a.username, phoneE164: a.phoneE164 });
    if (!r.ok) throw new AccountSessionError('password_rejected', r.message, r.rule);
    Object.assign(a, { password: r.password, mustChangePassword: false, version: a.version + 1 });
    return json(200, issue(a)); // the old session ends (as password_changed), a new one begins
  };

  // ---- the guard for Physical tokens, before any route
  /** @param {string | URL} url @param {RequestInit & { headers?: Record<string, string> }} init */
  const fetchImpl = async (url, init) => {
    const u = new URL(url);
    const authz = init.headers?.Authorization ?? null;
    calls.push({ key: `${init.method} ${u.pathname}`, auth: authz });
    const token = typeof authz === 'string' && authz.startsWith('Bearer pbs_') ? authz.slice(7) : null;
    if (token !== null && u.pathname !== '/auth/login') {
      const t = tokens.get(token);
      if (u.pathname === '/logout' && init.method === 'POST') {
        if (t !== undefined && t.ended === null) t.ended = 'logout';
        return new Response(null, { status: 204 });
      }
      const fail = (status, body) => (status === 401 ? json(401, body, { 'WWW-Authenticate': 'Bearer' }) : json(status, body));
      if (t === undefined || t.ended !== null) return fail(401, { error: 'Not authenticated' });
      if (t.expired) return fail(401, { error: 'Session expired' });
      if (!onAllowlist(t.userId)) return fail(403, { error: 'This account is disabled', code: 'account_disabled' });
      if (suspended.has(t.userId)) return fail(403, { error: 'This account is suspended', code: 'account_suspended' });
      const a = accounts.get(t.userId);
      if (a?.mustChangePassword && !(u.pathname === '/auth/password' || u.pathname === '/auth/session')) {
        return fail(403, { error: 'Change your password before doing anything else', code: 'password_change_required' });
      }
    }
    return be.fetchImpl(url, init);
  };

  return {
    ...ob,
    fetchImpl,
    calls,
    adminAudit,
    accounts: () => [...accounts.values()].map((a) => ({ ...a })),
    tokensOf: (userId) => [...tokens.entries()].filter(([, t]) => t.userId === userId).map(([k, t]) => ({ token: k, ...t })),
    suspend: (userId) => { suspended.add(userId); endSessions(userId, 'suspended'); },
    reinstate: (userId) => { suspended.delete(userId); },
    /** Suspended with its session still open: the guard's 403 account_suspended on the next request. */
    suspendKeepingSessions: (userId) => { suspended.add(userId); },
    /** Off the allowlist with its session still open: the guard's 403 account_disabled on the next request. */
    disableKeepingSessions: (userId) => { disabled.add(userId); },
    enable: (userId) => { disabled.delete(userId); },
    expire: (token) => { const t = tokens.get(token); if (t) t.expired = true; },
    endSessions,
    lock: (username) => locked.add(username),
    /** A Physical account made directly (as the main admin would), with a known password; on the allowlist unless said otherwise. */
    async seed(o) {
      const a = { userId: newAccountId(), username: o.username, phoneE164: o.phoneE164 ?? `+2519${String(10000000 + accounts.size).slice(-8)}`, fullName: o.fullName ?? 'Abebe Kebede', location: o.location ?? 'Bole', password: o.password, mustChangePassword: o.mustChangePassword ?? false, version: 1, createdBy: admin, createdAt: at() };
      accounts.set(a.userId, a);
      if (o.allowlisted !== false) await ob.operators.add({ actorId: admin, userId: a.userId });
      return a;
    },
    errorResponse: (err) => errorResponse(err, QUIET_LOG),
  };
}
