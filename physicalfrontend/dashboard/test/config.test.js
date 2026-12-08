// Stage S3a: the dashboard configuration. The local profile and the production profile (one HTTPS origin behind the reverse
// proxy, Decision B) are accepted; anything that could send the token to a server it should not reach is refused.
import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { connectSources, readConfig, validateConfig } from '../config.js';

const LOCAL_CSP = "default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self'; connect-src http://localhost:4100 http://127.0.0.1:4599; base-uri 'none'; form-action 'none'";
const LOCAL = { apiBase: 'http://localhost:4100', adminLogin: 'http://127.0.0.1:4599/api/admin/login', csp: LOCAL_CSP, pageOrigin: 'http://localhost:5173' };
const PROD = { apiBase: '/api', adminLogin: '/admin-api/login', csp: "default-src 'none'; connect-src 'self'", pageOrigin: 'https://hall.example' };

describe('dashboard configuration', () => {
  test('the local profile', () => {
    assert.deepEqual(validateConfig(LOCAL), { ok: true, config: { apiBase: 'http://localhost:4100', adminLoginUrl: 'http://127.0.0.1:4599/api/admin/login' } });
  });

  test('the production profile: paths on the page origin with connect-src self, or an https admin origin listed explicitly', () => {
    assert.deepEqual(validateConfig(PROD), { ok: true, config: { apiBase: 'https://hall.example/api', adminLoginUrl: 'https://hall.example/admin-api/login' } });
    const direct = { ...PROD, adminLogin: 'https://admin.example/api/admin/login', csp: "connect-src 'self' https://admin.example" };
    assert.equal(validateConfig(direct).ok, true);
  });

  test('refused: missing values, user info, query, fragment, plain http off this computer, unlisted origins, broad connect-src', () => {
    const refused = [
      [{ ...LOCAL, apiBase: null }, 'physical-api-base'],
      [{ ...LOCAL, apiBase: ' http://localhost:4100' }, 'physical-api-base'],
      [{ ...LOCAL, apiBase: 'http://user:pw@localhost:4100' }, 'user info'],
      [{ ...LOCAL, apiBase: 'http://localhost:4100?x=1' }, 'query'],
      [{ ...LOCAL, apiBase: 'http://localhost:4100#t' }, 'query or fragment'],
      [{ ...LOCAL, apiBase: 'http://localhost:4100/' + 'api/' }, 'trailing slash'],
      [{ ...LOCAL, apiBase: '//evil.example' }, 'path starting with /'],
      [{ ...LOCAL, apiBase: 'javascript:alert(1)' }, 'http(s) URL'],
      [{ ...LOCAL, apiBase: 'http://192.168.1.20:4100', csp: "connect-src http://192.168.1.20:4100 http://127.0.0.1:4599" }, 'plain http'],
      [{ ...LOCAL, apiBase: 'http://localhost:4101' }, 'not allowed by connect-src'],
      [{ ...LOCAL, adminLogin: 'http://127.0.0.1:4599' }, 'login path'],
      [{ ...LOCAL, adminLogin: 'https://admin.example/login' }, 'not allowed by connect-src'],
      [{ ...LOCAL, csp: "default-src 'none'" }, 'no connect-src'],
      [{ ...LOCAL, csp: 'connect-src *' }, 'too broad'],
      [{ ...LOCAL, csp: 'connect-src https:' }, 'too broad'],
      [{ ...LOCAL, csp: 'connect-src https://*.example' }, 'too broad'],
      [{ ...LOCAL, csp: undefined }, 'missing'],
      [{ ...PROD, csp: 'connect-src https://other.example' }, 'not allowed by connect-src'],
      [{ ...PROD, apiBase: 'http://hall.example/api', csp: "connect-src 'self' http://hall.example" }, 'plain http'],
    ];
    for (const [input, words] of refused) {
      const r = validateConfig(input);
      assert.equal(r.ok, false, JSON.stringify(input.apiBase) + ' ' + JSON.stringify(input.csp));
      assert.ok(r.problem.includes(words), `${r.problem} should mention ${words}`);
    }
  });

  test('connect-src parsing and reading from a page', () => {
    assert.deepEqual(connectSources(LOCAL_CSP), ['http://localhost:4100', 'http://127.0.0.1:4599']);
    assert.equal(connectSources("default-src 'self'"), null);
    const metas = { 'meta[name="physical-api-base"]': LOCAL.apiBase, 'meta[name="physical-admin-login"]': LOCAL.adminLogin, 'meta[http-equiv="Content-Security-Policy"]': LOCAL_CSP };
    const doc = { querySelector: (sel) => (sel in metas ? { getAttribute: () => metas[sel] } : null) };
    assert.equal(readConfig(/** @type {any} */ (doc), 'http://localhost:5173').ok, true);
    assert.equal(readConfig(/** @type {any} */ ({ querySelector: () => null }), 'http://localhost:5173').ok, false);
    assert.deepEqual(readConfig(undefined, undefined), { ok: false, problem: 'no page' });
  });
});
