// Exercises the REAL fetch code path against a real HTTP server on 127.0.0.1 (no outside network).
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { createAdminAuthenticator } from '../src/auth/authenticator.ts';
import { createIdentityHandler } from '../src/routes/identity.ts';
import { PhysicalRedis } from '../src/lib/redis.ts';
import { MemoryRedis } from './helpers/memoryRedis.ts';
import { assertNoneOf, captureLogger, makeToken, makeUser } from './helpers/authFixtures.ts';
import { startServer, type LocalServer } from './helpers/localServer.ts';

function build(baseUrl: string, over: Record<string, unknown> = {}) {
  const cap = captureLogger();
  const mem = new MemoryRedis();
  const auth = createAdminAuthenticator({ adminApiUrl: `${baseUrl}/api/admin`, redis: new PhysicalRedis(mem), timeoutMs: 300, logger: cap.logger, ...over });
  return { auth, mem, cap };
}
const req = (token: string, url = 'http://physical.test/auth/me') => new Request(url, { headers: { Authorization: `Bearer ${token}` } });
async function withServer(handler: Parameters<typeof startServer>[0], fn: (s: LocalServer) => Promise<void>) {
  const s = await startServer(handler);
  try {
    await fn(s);
  } finally {
    await s.close();
  }
}
const json = (res: import('node:http').ServerResponse, status: number, body: unknown) => {
  res.writeHead(status, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify(body));
};

describe('real HTTP: valid authentication', () => {
  test('sends GET /api/admin/me with the token only in the Authorization header', async () => {
    const u = makeUser({ isMainAdmin: true });
    await withServer((_q, res) => json(res, 200, { user: u }), async (s) => {
      const { auth, mem } = build(s.baseUrl);
      const token = makeToken();
      const r = await auth.authenticate(req(token));
      assert.deepEqual(r, { ok: true, identity: { userId: u.id, isMainAdmin: true }, source: 'upstream' });
      assert.equal(s.requests.length, 1);
      const seen = s.requests[0]!;
      assert.equal(seen.method, 'GET');
      assert.equal(seen.url, '/api/admin/me');
      assert.equal(seen.headers['authorization'], `Bearer ${token}`);
      assert.equal(seen.headers['cookie'], undefined);
      assertNoneOf(JSON.stringify(mem.dump()), [token, u.email, u.telegramId], 'Redis contents');
    });
  });
});

describe('real HTTP: the token never travels in a URL', () => {
  test('a query-string token with no header is rejected and the admin API is never contacted', async () => {
    await withServer((_q, res) => json(res, 200, { user: makeUser() }), async (s) => {
      const { auth } = build(s.baseUrl);
      const handler = createIdentityHandler(auth);
      const t = makeToken();
      const res = await handler(new Request(`http://physical.test/auth/me?token=${t}&access_token=${t}`));
      assert.equal(res.status, 401);
      assert.equal(s.requests.length, 0);
    });
  });
  test('with both, only the header token is sent and the query token appears nowhere', async () => {
    await withServer((_q, res) => json(res, 200, { user: makeUser() }), async (s) => {
      const { auth } = build(s.baseUrl);
      const [h, q] = [makeToken(), makeToken()];
      await auth.authenticate(new Request(`http://physical.test/auth/me?token=${q}`, { headers: { Authorization: `Bearer ${h}` } }));
      assert.equal(s.requests[0]!.headers['authorization'], `Bearer ${h}`);
      assert.ok(!JSON.stringify(s.requests).includes(q));
    });
  });
});

describe('real HTTP: rejection and upstream errors', () => {
  test('confirmed rejections are unauthenticated, anything else that looks like one is unavailable', async () => {
    const confirmed: Array<[number, string, string]> = [[401, 'Duplicate session detected', 'duplicate_session'], [403, 'Forbidden', 'forbidden']];
    for (const [status, text, reason] of confirmed) {
      await withServer((_q, res) => json(res, status, { error: text }), async (s) => {
        const { auth } = build(s.baseUrl);
        assert.deepEqual(await auth.authenticate(req(makeToken())), { ok: false, kind: 'unauthenticated', reason }, `${status} ${text}`);
      });
    }
    for (const [status, text] of [[401, 'Invalid token'], [401, 'Not authenticated'], [403, 'Invalid token']] as const) {
      await withServer((_q, res) => json(res, status, { error: text }), async (s) => {
        const { auth } = build(s.baseUrl);
        assert.deepEqual(await auth.authenticate(req(makeToken())), { ok: false, kind: 'unavailable', reason: 'ambiguous_rejection' }, `${status} ${text}`);
      });
    }
  });
  test('5xx and unexpected statuses are unavailable', async () => {
    for (const [status, reason] of [[500, 'upstream_5xx'], [502, 'upstream_5xx'], [503, 'upstream_5xx'], [404, 'unexpected_status'], [429, 'unexpected_status'], [204, 'unexpected_status']] as const) {
      await withServer((_q, res) => {
        res.writeHead(status);
        res.end();
      }, async (s) => {
        const { auth } = build(s.baseUrl);
        assert.deepEqual(await auth.authenticate(req(makeToken())), { ok: false, kind: 'unavailable', reason }, String(status));
      });
    }
  });
  test('malformed, empty and oversized 200 bodies are unavailable', async () => {
    const bodies = ['', 'not json', '{"user":{"id":5,"isMainAdmin":true}}', 'z'.repeat(64 * 1024)];
    for (const body of bodies) {
      await withServer((_q, res) => {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(body);
      }, async (s) => {
        const { auth } = build(s.baseUrl);
        assert.deepEqual(await auth.authenticate(req(makeToken())), { ok: false, kind: 'unavailable', reason: 'malformed_response' }, body.slice(0, 15));
      });
    }
  });
});

describe('real HTTP: redirects, timeouts, dead service', () => {
  test('a redirect is not followed: the second server never sees the token', async () => {
    await withServer((_q, res) => json(res, 200, { user: makeUser() }), async (target) => {
      await withServer((_q, res) => {
        res.writeHead(302, { Location: `${target.baseUrl}/api/admin/me` });
        res.end();
      }, async (s) => {
        const { auth } = build(s.baseUrl);
        assert.deepEqual(await auth.authenticate(req(makeToken())), { ok: false, kind: 'unavailable', reason: 'redirect' });
        assert.equal(s.requests.length, 1);
        assert.equal(target.requests.length, 0, 'the redirect target must receive nothing');
      });
    });
  });
  test('a server that never answers times out quickly', async () => {
    await withServer(() => undefined, async (s) => {
      const { auth } = build(s.baseUrl, { timeoutMs: 120 });
      const t0 = Date.now();
      assert.deepEqual(await auth.authenticate(req(makeToken())), { ok: false, kind: 'unavailable', reason: 'timeout' });
      const ms = Date.now() - t0;
      assert.ok(ms >= 100 && ms < 1500, `took ${ms} ms`);
    });
  });
  test('a server that sends headers and then stalls mid-body times out', async () => {
    await withServer((_q, res) => {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.write('{"user":{"id":"abc');
    }, async (s) => {
      const { auth } = build(s.baseUrl, { timeoutMs: 120 });
      assert.deepEqual(await auth.authenticate(req(makeToken())), { ok: false, kind: 'unavailable', reason: 'timeout' });
    });
  });
  test('a server that drops the connection is a network failure', async () => {
    await withServer((q) => q.socket.destroy(), async (s) => {
      const { auth } = build(s.baseUrl);
      assert.deepEqual(await auth.authenticate(req(makeToken())), { ok: false, kind: 'unavailable', reason: 'network' });
    });
  });
  test('a service that is not running (connection refused) is a network failure', async () => {
    const s = await startServer(() => undefined);
    const url = s.baseUrl;
    await s.close();
    const { auth, cap } = build(url);
    assert.deepEqual(await auth.authenticate(req(makeToken())), { ok: false, kind: 'unavailable', reason: 'network' });
    assertNoneOf(cap.lines.join('\n'), [url, 'ECONNREFUSED', '127.0.0.1'], 'log output');
  });
});

describe('real HTTP: end to end through the identity route', () => {
  test('200 for a valid token, then 401 with the duplicate-session message once a fresh check sees the revocation', async () => {
    const u = makeUser();
    let revoked = false;
    await withServer((_q, res) => (revoked ? json(res, 401, { error: 'Duplicate session detected' }) : json(res, 200, { user: u })), async (s) => {
      const { auth } = build(s.baseUrl);
      const cached = createIdentityHandler(auth);
      const fresh = createIdentityHandler(auth, { fresh: true });
      const token = makeToken();
      const ok = await cached(req(token));
      assert.equal(ok.status, 200);
      assert.deepEqual(await ok.json(), { userId: u.id, isMainAdmin: false });
      revoked = true;
      assert.equal((await cached(req(token))).status, 200, 'KNOWN LIMIT: cached for up to 30 s');
      const seen = await fresh(req(token));
      assert.equal(seen.status, 401);
      assert.deepEqual(await seen.json(), { error: 'Duplicate session detected' });
      const after = await cached(req(token));
      assert.equal(after.status, 401, 'the remembered rejection now wins over the stale cached yes');
    });
  });
  test('the admin service going down gives 503, never 200', async () => {
    const s = await startServer(() => undefined);
    const url = s.baseUrl;
    await s.close();
    const { auth } = build(url);
    const res = await createIdentityHandler(auth)(req(makeToken()));
    assert.equal(res.status, 503);
    assert.equal(res.headers.get('retry-after'), '5');
  });
});
