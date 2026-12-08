// @ts-check
// Where the operator dashboard finds its two servers (Stage S3a). Plain values from index.html, checked before anything starts:
//   <meta name="physical-api-base" content="...">       the physicalbackend: an origin (http://localhost:4100) or a path on this
//                                                        page's own origin (/api, behind the production reverse proxy)
//   <meta name="physical-admin-login" content="...">    the admin API login URL (POST {email, password} -> {token})
//   <meta http-equiv="Content-Security-Policy">          its connect-src must allow exactly the origins of the two values above
// The values stored in the project are the LOCAL profile only. Production values are written into the deployed copy by the
// separate deployment stage; nothing here assumes localhost.
// Refused, so the dashboard never starts against a server it should not talk to: a missing or malformed value, user info, a
// query or fragment, plain http to anything but this computer (localhost, 127.0.0.1, [::1]), a connect-src that does not allow
// a value's origin, or a connect-src so broad (*, a bare scheme) that it allows any server.

const LOOPBACK = new Set(['localhost', '127.0.0.1', '[::1]']);

/** @typedef {{ readonly apiBase: string, readonly adminLoginUrl: string }} DashboardConfig */
/** @typedef {{ readonly ok: true, readonly config: DashboardConfig } | { readonly ok: false, readonly problem: string }} ConfigResult */

/**
 * The connect-src sources of a CSP, or null when the policy has no connect-src.
 * @param {string} csp
 * @returns {string[] | null}
 */
export function connectSources(csp) {
  for (const part of csp.split(';')) {
    const words = part.trim().split(/\s+/).filter((w) => w !== '');
    if (words[0]?.toLowerCase() === 'connect-src') return words.slice(1);
  }
  return null;
}

/**
 * @param {string} name
 * @param {string} raw
 * @param {string} pageOrigin
 * @returns {{ ok: true, url: URL } | { ok: false, problem: string }}
 */
function checkUrl(name, raw, pageOrigin) {
  const value = raw.trim();
  if (value === '' || value !== raw) return { ok: false, problem: `${name}: missing or padded with spaces` };
  if (value.startsWith('//') || !(value.startsWith('/') || /^https?:\/\//i.test(value))) {
    return { ok: false, problem: `${name}: must be an http(s) URL or a path starting with /` };
  }
  /** @type {URL} */ let url;
  try {
    url = new URL(value, pageOrigin);
  } catch {
    return { ok: false, problem: `${name}: not a valid URL` };
  }
  if (url.username !== '' || url.password !== '') return { ok: false, problem: `${name}: must not contain user info` };
  if (url.search !== '' || url.hash !== '' || /[?#]/.test(value)) return { ok: false, problem: `${name}: must not contain a query or fragment` };
  if (url.protocol === 'http:' && !LOOPBACK.has(url.hostname)) return { ok: false, problem: `${name}: plain http is allowed only for this computer` };
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return { ok: false, problem: `${name}: must be http or https` };
  return { ok: true, url };
}

/**
 * Checks the three values against each other. Pure: the tests call it with plain strings.
 * @param {{ apiBase: string | null | undefined, adminLogin: string | null | undefined, csp: string | null | undefined, pageOrigin: string }} input
 * @returns {ConfigResult}
 */
export function validateConfig(input) {
  if (typeof input.csp !== 'string') return { ok: false, problem: 'Content-Security-Policy: missing' };
  const sources = connectSources(input.csp);
  if (sources === null || sources.length === 0) return { ok: false, problem: 'Content-Security-Policy: no connect-src' };
  for (const s of sources) {
    if (s === "'self'") continue;
    if (s.includes('*') || !/^https?:\/\/[^/?#]+$/i.test(s)) return { ok: false, problem: `connect-src: ${s.slice(0, 40)} is too broad or not an origin` };
  }
  /** @param {URL} url */
  const allowed = (url) => sources.includes(url.origin) || (url.origin === input.pageOrigin && sources.includes("'self'"));

  const api = checkUrl('physical-api-base', typeof input.apiBase === 'string' ? input.apiBase : '', input.pageOrigin);
  if (!api.ok) return api;
  if (api.url.pathname !== '/' && api.url.pathname.endsWith('/')) return { ok: false, problem: 'physical-api-base: no trailing slash' };
  const login = checkUrl('physical-admin-login', typeof input.adminLogin === 'string' ? input.adminLogin : '', input.pageOrigin);
  if (!login.ok) return login;
  if (login.url.pathname === '/') return { ok: false, problem: 'physical-admin-login: must name the login path' };
  if (!allowed(api.url)) return { ok: false, problem: 'physical-api-base: its origin is not allowed by connect-src' };
  if (!allowed(login.url)) return { ok: false, problem: 'physical-admin-login: its origin is not allowed by connect-src' };

  const apiBase = api.url.pathname === '/' ? api.url.origin : api.url.origin + api.url.pathname;
  return { ok: true, config: Object.freeze({ apiBase, adminLoginUrl: login.url.href }) };
}

/**
 * Reads the values from the page.
 * @param {Pick<Document, 'querySelector'> | undefined} [doc]
 * @param {string | undefined} [pageOrigin]
 * @returns {ConfigResult}
 */
export function readConfig(doc = globalThis.document, pageOrigin = globalThis.location?.origin) {
  if (doc === undefined || typeof pageOrigin !== 'string') return { ok: false, problem: 'no page' };
  /** @param {string} selector */
  const meta = (selector) => doc.querySelector(selector)?.getAttribute('content');
  return validateConfig({
    apiBase: meta('meta[name="physical-api-base"]'),
    adminLogin: meta('meta[name="physical-admin-login"]'),
    csp: meta('meta[http-equiv="Content-Security-Policy"]'),
    pageOrigin,
  });
}
