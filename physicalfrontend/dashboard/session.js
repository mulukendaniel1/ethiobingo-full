// @ts-check
// The operator session of the dashboard (Stage S3a). The bearer token lives in this module's memory only: never in localStorage,
// sessionStorage, IndexedDB, a cookie or a URL, and it is never logged. A reload of the dashboard ends the session by design.
//   login     POST {email, password} to the admin API login URL (config.js) -> { token }. The password is never kept; the user
//             object of the answer is not read. A token that is not an RFC 6750 b64token of at most 8192 characters is refused (the
//             same rule as the TV's tvSession.js, so the TV accepts every token the dashboard holds).
//   epoch     every sign-in, sign-out and expiry starts a new epoch and aborts every request of the old one (one AbortController
//             per epoch). api.js takes a snapshot { token, epoch, signal } per request and drops any answer whose epoch has ended,
//             so a reply that arrives after a logout or an account change never reaches the page.
//   expiry    api.js reports a 401 with expired(message, epoch); it is acted on only while that epoch is current.
//   logout    the caller's POST /logout first (B3 revokes the token on the server), then the token is ALWAYS dropped here, even
//             when the server could not be reached; the result says whether the server confirmed it.
//   operator  (B3d) loginOperator: POST {username, password} to the physicalbackend's POST /auth/login (config.js apiBase) -> { token,
//             account }. A Physical Bingo operator account, separate from the main admin's sign-in above: each form sends only to its
//             own server. The answer's account says whether the password must be changed first (signed_in with passwordChange); its
//             refusals keep their codes: invalid_credentials, rate_limited (login_locked, with Retry-After), account_disabled,
//             subscription_suspended. kind() says which sign-in the current token came from ('admin' or 'operator').
//   replace   (B3d) replaceToken: POST /auth/password answers a new token and the server refuses the old one from then on. The new
//             token takes the old one's place only while the epoch it was asked in is still current; it starts a new epoch
//             (signed_in), so nothing sent with the old token reaches the page.
//   TV        exposeToTv() defines window.physicalTvSession once: a frozen, non-writable, non-configurable object whose token
//             getter returns the current token or null and does not use `this` (S2 calls it on its own). Nothing is pushed to the TV.

export const TOKEN_MAX_LENGTH = 8192; // the same limit as tv/tvSession.js (test/session.test.js checks it)
const BEARER_TOKEN = /^[A-Za-z0-9._~+/-]+=*$/;
const LOGIN_TIMEOUT_MS = 15_000;
const MESSAGE_MAX = 200;

/** @param {unknown} t @returns {t is string} */
export function isBearerToken(t) {
  return typeof t === 'string' && t.length > 0 && t.length <= TOKEN_MAX_LENGTH && BEARER_TOKEN.test(t);
}

/** Server text shown to the operator: a string, no control characters, bounded. Rendered as text only. @param {unknown} v @param {string} fallback */
export function safeMessage(v, fallback) {
  if (typeof v !== 'string') return fallback;
  const s = v.replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]/g, ' ').trim();
  return s === '' ? fallback : s.slice(0, MESSAGE_MAX);
}

/** @typedef {{ readonly token: string, readonly epoch: number, readonly signal: AbortSignal }} SessionSnapshot */
/** @typedef {{ readonly username: string, readonly fullName: string }} PasswordChange B3d: the operator account that must change its password first */
/** @typedef {{ kind: 'signed_in', passwordChange?: PasswordChange } | { kind: 'signed_out', serverConfirmed: boolean } | { kind: 'expired', message: string }} SessionChange */
/** @typedef {'invalid_input' | 'invalid_credentials' | 'rate_limited' | 'account_disabled' | 'subscription_suspended' | 'unavailable' | 'bad_response' | 'cancelled'} LoginCode */
/** @typedef {{ ok: true } | { ok: false, code: LoginCode, message: string, retryAfterMs?: number }} LoginResult */
/** @typedef {'admin' | 'operator'} SessionKind B3d: which sign-in the current token came from */

/** @param {string | null} header seconds, as the backend sends Retry-After */
function retryAfterMs(header) {
  return header !== null && /^[0-9]{1,6}$/.test(header.trim()) ? Number(header.trim()) * 1000 : 0;
}

/**
 * @param {{ adminLoginUrl: string, apiBase?: string, fetchImpl?: typeof fetch, onChange?: (change: SessionChange) => void, loginTimeoutMs?: number }} opts
 *   apiBase: the physicalbackend (config.js), for the operator sign-in (B3d); without it the operator sign-in is refused
 */
export function createSession(opts) {
  const fetchImpl = opts.fetchImpl ?? ((input, init) => fetch(input, init));
  const loginTimeoutMs = opts.loginTimeoutMs ?? LOGIN_TIMEOUT_MS;
  /** @type {string | null} */ let token = null;
  /** @type {SessionKind} */ let kind = 'admin';
  let epoch = 0;
  let ctrl = new AbortController();
  let loginSeq = 0;
  /** @type {AbortController | null} */ let loginCtrl = null;
  let loggingOut = -1; // the epoch whose POST /logout is running

  /** @param {SessionChange} change */
  const notify = (change) => {
    try {
      opts.onChange?.(change);
    } catch {
      /* a failing listener must not keep a session alive */
    }
  };

  // Ends the current epoch: every request of it is aborted and its answers are dropped.
  const newEpoch = () => {
    ctrl.abort();
    ctrl = new AbortController();
    epoch += 1;
  };

  const clear = () => {
    token = null;
    newEpoch();
  };

  /**
   * One sign-in request: a new one, a sign-out or an expiry while it runs makes it answer cancelled.
   * @param {string} url @param {Record<string, string>} payload
   * @returns {Promise<{ kind: 'answer', res: Response, body: unknown } | { kind: 'cancelled' } | { kind: 'unreachable' }>}
   */
  const send = async (url, payload) => {
    loginCtrl?.abort();
    const mine = ++loginSeq;
    const lc = new AbortController();
    loginCtrl = lc;
    const startEpoch = epoch;
    const signal = AbortSignal.any([lc.signal, AbortSignal.timeout(loginTimeoutMs)]);
    /** @type {Response} */ let res;
    try {
      res = await fetchImpl(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
        body: JSON.stringify(payload),
        credentials: 'omit',
        cache: 'no-store',
        redirect: 'error',
        referrerPolicy: 'no-referrer',
        signal,
      });
    } catch {
      if (mine !== loginSeq || lc.signal.aborted) return { kind: 'cancelled' };
      return { kind: 'unreachable' };
    }
    /** @type {unknown} */ let body = null;
    try {
      body = (res.headers.get('content-type') ?? '').toLowerCase().startsWith('application/json') ? await res.json() : null;
    } catch {
      body = null;
    }
    if (mine !== loginSeq || lc.signal.aborted || epoch !== startEpoch) return { kind: 'cancelled' };
    loginCtrl = null;
    return { kind: 'answer', res, body };
  };

  /** @param {string} t @param {SessionKind} k @param {PasswordChange} [passwordChange] */
  const begin = (t, k, passwordChange) => {
    newEpoch(); // a different account, or the same one again: nothing of the previous session may land
    token = t;
    kind = k;
    notify(passwordChange === undefined ? { kind: 'signed_in' } : { kind: 'signed_in', passwordChange });
  };

  return {
    /** The current token, or null. */
    token: () => token,

    /** @returns {SessionSnapshot | null} */
    snapshot: () => (token === null ? null : { token, epoch, signal: ctrl.signal }),

    /** @param {number} e */
    isCurrent: (e) => e === epoch && token !== null,

    /**
     * Signs in. A new sign-in, a sign-out or an expiry while this one runs makes it answer cancelled without a token.
     * @param {unknown} email @param {unknown} password
     * @returns {Promise<LoginResult>}
     */
    async login(email, password) {
      if (typeof email !== 'string' || email.trim() === '' || typeof password !== 'string' || password === '') {
        return { ok: false, code: 'invalid_input', message: 'Enter the email and the password.' };
      }
      const r = await send(opts.adminLoginUrl, { email: email.trim(), password });
      if (r.kind === 'cancelled') return { ok: false, code: 'cancelled', message: 'Sign-in was cancelled.' };
      if (r.kind === 'unreachable') return { ok: false, code: 'unavailable', message: 'The sign-in service cannot be reached.' };
      const { res, body } = r;
      const error = typeof body === 'object' && body !== null ? /** @type {Record<string, unknown>} */ (body)['error'] : undefined;
      if (res.status === 400 || res.status === 401) return { ok: false, code: 'invalid_credentials', message: safeMessage(error, 'Invalid credentials.') };
      if (res.status === 429) return { ok: false, code: 'rate_limited', message: safeMessage(error, 'Too many sign-in attempts. Try again later.') };
      if (res.status !== 200) return { ok: false, code: 'unavailable', message: 'The sign-in service is not available. Try again.' };
      const t = typeof body === 'object' && body !== null ? /** @type {Record<string, unknown>} */ (body)['token'] : undefined;
      if (!isBearerToken(t)) return { ok: false, code: 'bad_response', message: 'The sign-in service sent an answer the dashboard cannot use.' };
      begin(t, 'admin');
      return { ok: true };
    },

    /**
     * B3d: signs in a Physical Bingo operator account (POST /auth/login of the physicalbackend). The same cancellation rules as login.
     * @param {unknown} username @param {unknown} password
     * @returns {Promise<LoginResult>}
     */
    async loginOperator(username, password) {
      if (typeof username !== 'string' || username.trim() === '' || typeof password !== 'string' || password === '') {
        return { ok: false, code: 'invalid_input', message: 'Enter the username and the password.' };
      }
      if (typeof opts.apiBase !== 'string' || opts.apiBase === '') return { ok: false, code: 'unavailable', message: 'The operator sign-in is not configured.' };
      const r = await send(`${opts.apiBase}/auth/login`, { username: username.trim(), password });
      if (r.kind === 'cancelled') return { ok: false, code: 'cancelled', message: 'Sign-in was cancelled.' };
      if (r.kind === 'unreachable') return { ok: false, code: 'unavailable', message: 'The sign-in service cannot be reached.' };
      const { res, body } = r;
      const b = typeof body === 'object' && body !== null ? /** @type {Record<string, unknown>} */ (body) : {};
      const code = b['code'];
      if (res.status === 401) return { ok: false, code: 'invalid_credentials', message: safeMessage(b['error'], 'Username or password is incorrect.') };
      if (res.status === 429) {
        const wait = retryAfterMs(res.headers.get('retry-after'));
        const minutes = Math.max(1, Math.ceil(wait / 60_000));
        return { ok: false, code: 'rate_limited', retryAfterMs: wait, message: wait > 0
          ? `Too many failed sign-ins. Sign-in is locked: try again in about ${minutes} minute${minutes === 1 ? '' : 's'}.`
          : 'Too many failed sign-ins. Sign-in is locked: try again later.' };
      }
      if (res.status === 403 && code === 'account_disabled') return { ok: false, code: 'account_disabled', message: 'This account is disabled. Ask the main admin to enable it.' };
      if (res.status === 403 && code === 'subscription_suspended') return { ok: false, code: 'subscription_suspended', message: 'This account\'s subscription is suspended. Contact the main admin.' };
      if (res.status === 400) return { ok: false, code: 'invalid_input', message: 'Enter the username and the password.' };
      if (res.status !== 200) return { ok: false, code: 'unavailable', message: 'The sign-in service is not available. Try again.' };
      const t = b['token'];
      const account = typeof b['account'] === 'object' && b['account'] !== null ? /** @type {Record<string, unknown>} */ (b['account']) : null;
      const must = account?.['mustChangePassword'];
      if (!isBearerToken(t) || account === null || typeof must !== 'boolean' || typeof account['username'] !== 'string' || typeof account['fullName'] !== 'string') {
        return { ok: false, code: 'bad_response', message: 'The sign-in service sent an answer the dashboard cannot use.' };
      }
      begin(t, 'operator', must ? { username: safeMessage(account['username'], ''), fullName: safeMessage(account['fullName'], '') } : undefined);
      return { ok: true };
    },

    /** B3d: which sign-in the current token came from, or null when signed out. @returns {SessionKind | null} */
    kind: () => (token === null ? null : kind),

    /**
     * B3d: the token POST /auth/password answered takes the old one's place, only while epoch `e` (the one the change was asked
     * in) is current. A new epoch: signed_in, as after a sign-in. False when the session changed meanwhile or the token is not one.
     * @param {unknown} t @param {number} e
     * @returns {boolean}
     */
    replaceToken(t, e) {
      if (!(e === epoch && token !== null) || !isBearerToken(t)) return false;
      begin(t, kind);
      return true;
    },

    /**
     * A 401 for a request of epoch `e`. Ignored when that epoch already ended (a late answer of an old session).
     * @param {string} message @param {number} e
     */
    expired(message, e) {
      if (!(e === epoch && token !== null)) return;
      clear();
      if (e === loggingOut) return; // the 401 of POST /logout itself: logout() reports the sign-out
      notify({ kind: 'expired', message: safeMessage(message, 'The session ended.') });
    },

    /**
     * Signs out: postLogout() (POST /logout through api.js) while the token is still held, then the token is dropped whatever
     * happened. A sign-in still running is cancelled too.
     * @param {() => Promise<unknown>} postLogout
     * @returns {Promise<{ serverConfirmed: boolean }>}
     */
    async logout(postLogout) {
      loginCtrl?.abort();
      loginSeq += 1;
      if (token === null) return { serverConfirmed: false };
      const e = epoch;
      loggingOut = e;
      let serverConfirmed = false;
      try {
        await postLogout();
        serverConfirmed = true;
      } catch (err) {
        // a 401 means the server no longer accepts the token: it is signed out there as well
        serverConfirmed = typeof err === 'object' && err !== null && /** @type {{ code?: unknown }} */ (err).code === 'session_ended';
      }
      loggingOut = -1;
      if (e === epoch && token !== null) clear(); // a 401 during the call already cleared it
      notify({ kind: 'signed_out', serverConfirmed });
      return { serverConfirmed };
    },

    /**
     * The one read-only getter the TV window reads through window.opener (tv/tvSession.js, frozen S2).
     * @param {object} win
     */
    exposeToTv(win) {
      const getter = Object.freeze({ token: () => token });
      Object.defineProperty(win, 'physicalTvSession', { value: getter, writable: false, configurable: false, enumerable: false });
    },
  };
}
