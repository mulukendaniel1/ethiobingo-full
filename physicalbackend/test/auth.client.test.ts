import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { parseMeBody, validateWithAdminApi } from '../src/auth/adminClient.ts';
import { hangingFetch, jsonResp, makeToken, makeUser, makeUserId, recordingFetch } from './helpers/authFixtures.ts';

const ME_URL = 'http://admin.test/api/admin/me';
const opts = (fetchImpl: typeof fetch, timeoutMs = 80) => ({ meUrl: ME_URL, timeoutMs, fetchImpl });

describe('admin API request shape', () => {
  test('GET to the fixed /me URL, token only in the Authorization header, no redirects followed', async () => {
    const token = makeToken();
    const { fetchImpl, calls } = recordingFetch(() => jsonResp(200, { user: makeUser() }));
    await validateWithAdminApi(token, opts(fetchImpl));
    const c = calls[0]!;
    assert.equal(c.url, ME_URL);
    assert.equal(c.method, 'GET');
    assert.equal(c.headers['authorization'], `Bearer ${token}`);
    assert.equal(c.redirect, 'manual');
    assert.equal(c.hasSignal, true);
    assert.ok(!c.url.includes(token) && !c.url.includes('?'), 'the token must never appear in a URL');
    assert.deepEqual(Object.keys(c.headers).sort(), ['accept', 'authorization']);
  });
});

describe('response body parsing', () => {
  test('keeps only id and isMainAdmin, drops email, Telegram id and names', () => {
    const u = makeUser({ isMainAdmin: true });
    const identity = parseMeBody(JSON.stringify({ user: u, extra: 'x' }));
    assert.deepEqual(identity, { userId: u.id, isMainAdmin: true });
    assert.deepEqual(Object.keys(identity!).sort(), ['isMainAdmin', 'userId']);
  });
  test('every malformed shape is rejected', () => {
    const id = makeUserId();
    const bad: unknown[] = [
      '',
      'not json',
      '[]',
      '"user"',
      'null',
      {},
      { user: null },
      { user: [] },
      { user: 'x' },
      { user: { isMainAdmin: true } },
      { user: { id, isMainAdmin: 'true' } },
      { user: { id, isMainAdmin: 1 } },
      { user: { id } },
      { user: { id: 12345, isMainAdmin: true } },
      { user: { id: '', isMainAdmin: true } },
      { user: { id: 'has space', isMainAdmin: true } },
      { user: { id: 'a/b', isMainAdmin: true } },
      { user: { id: 'x'.repeat(65), isMainAdmin: true } },
      { me: { id, isMainAdmin: true } },
    ];
    for (const b of bad) assert.equal(parseMeBody(typeof b === 'string' ? b : JSON.stringify(b)), null, JSON.stringify(b).slice(0, 40));
  });
});

describe('status mapping (fail closed)', () => {
  test('200 with a valid body is valid', async () => {
    const u = makeUser({ isMainAdmin: true });
    const { fetchImpl } = recordingFetch(() => jsonResp(200, { user: u }));
    assert.deepEqual(await validateWithAdminApi(makeToken(), opts(fetchImpl)), { kind: 'valid', identity: { userId: u.id, isMainAdmin: true } });
  });
  test('only the exact known texts are confirmed rejections', async () => {
    const cases: Array<[number, string, unknown]> = [
      [401, 'Duplicate session detected', { kind: 'rejected', cause: 'duplicate_session' }],
      [403, 'Forbidden', { kind: 'rejected', cause: 'forbidden' }],
      [401, 'Invalid token', { kind: 'invalid_token' }],
    ];
    for (const [status, text, expected] of cases) {
      const { fetchImpl } = recordingFetch(() => jsonResp(status, { error: text }));
      assert.deepEqual(await validateWithAdminApi(makeToken(), opts(fetchImpl)), expected, `${status} ${text}`);
    }
  });
  test('every other 401 or 403 is ambiguous and fails closed (503), never a confirmed rejection', async () => {
    const bodies: Array<[number, string]> = [
      [401, JSON.stringify({ error: 'Not authenticated' })],
      [401, JSON.stringify({ error: 'duplicate session detected' })], // different case
      [401, JSON.stringify({ error: 'Duplicate session detected ' })], // trailing space
      [401, JSON.stringify({ error: 'Forbidden' })], // right text, wrong status
      [403, JSON.stringify({ error: 'Invalid token' })],
      [403, JSON.stringify({ error: 'Duplicate session detected' })],
      [401, JSON.stringify({})],
      [401, JSON.stringify([])],
      [401, JSON.stringify({ error: 5 })],
      [401, JSON.stringify({ message: 'Duplicate session detected' })],
      [403, '<html><body>Access denied by firewall</body></html>'],
      [401, ''],
      [401, 'x'.repeat(20_000)],
    ];
    for (const [status, body] of bodies) {
      const { fetchImpl } = recordingFetch(() => new Response(body, { status }));
      assert.deepEqual(await validateWithAdminApi(makeToken(), opts(fetchImpl)), { kind: 'unavailable', reason: 'ambiguous_rejection', status }, `${status} ${body.slice(0, 30)}`);
    }
  });
  test('a 401 whose body stalls times out instead of hanging', async () => {
    const stalled = new ReadableStream<Uint8Array>({ start: (c) => c.enqueue(new TextEncoder().encode('{"error":"Dupl')) });
    const { fetchImpl } = recordingFetch(() => new Response(stalled, { status: 401 }));
    assert.deepEqual(await validateWithAdminApi(makeToken(), opts(fetchImpl, 60)), { kind: 'unavailable', reason: 'timeout' });
  });
  test('the outcome never contains text from the admin API', async () => {
    const marker = `M${makeUserId()}`;
    for (const status of [401, 403]) {
      const { fetchImpl } = recordingFetch(() => jsonResp(status, { error: `Duplicate session detected ${marker}` }));
      assert.ok(!JSON.stringify(await validateWithAdminApi(makeToken(), opts(fetchImpl))).includes(marker));
    }
  });
  test('5xx is upstream failure', async () => {
    for (const status of [500, 502, 503, 504]) {
      const { fetchImpl } = recordingFetch(() => jsonResp(status, {}));
      assert.deepEqual(await validateWithAdminApi(makeToken(), opts(fetchImpl)), { kind: 'unavailable', reason: 'upstream_5xx', status }, String(status));
    }
  });
  test('any other status is uncertain, so it fails closed', async () => {
    for (const status of [201, 204, 400, 404, 408, 429]) {
      // a 204 response must have no body, so build it the way a real server would
      const { fetchImpl } = recordingFetch(() => (status === 204 ? new Response(null, { status }) : jsonResp(status, { user: makeUser() })));
      assert.deepEqual(await validateWithAdminApi(makeToken(), opts(fetchImpl)), { kind: 'unavailable', reason: 'unexpected_status', status }, String(status));
    }
  });
  test('redirects are never followed or trusted', async () => {
    for (const status of [301, 302, 307, 308]) {
      const { fetchImpl } = recordingFetch(() => new Response(null, { status, headers: { Location: 'http://elsewhere.test/' } }));
      assert.deepEqual(await validateWithAdminApi(makeToken(), opts(fetchImpl)), { kind: 'unavailable', reason: 'redirect', status }, String(status));
    }
  });
  test('200 with a malformed or oversized body fails closed', async () => {
    const bodies = ['', 'not json', '{}', JSON.stringify({ user: { id: 5, isMainAdmin: true } }), 'x'.repeat(20_000), JSON.stringify({ user: makeUser(), pad: 'y'.repeat(20_000) })];
    for (const b of bodies) {
      const { fetchImpl } = recordingFetch(() => new Response(b, { status: 200 }));
      assert.deepEqual(await validateWithAdminApi(makeToken(), opts(fetchImpl)), { kind: 'unavailable', reason: 'malformed_response' }, b.slice(0, 20));
    }
  });
  test('invalid UTF-8 in the body fails closed', async () => {
    const { fetchImpl } = recordingFetch(() => new Response(new Uint8Array([0x7b, 0xff, 0xfe, 0x7d]), { status: 200 }));
    assert.deepEqual(await validateWithAdminApi(makeToken(), opts(fetchImpl)), { kind: 'unavailable', reason: 'malformed_response' });
  });
});

describe('network failures and timeouts (fail closed)', () => {
  test('a network error is reported as network', async () => {
    const { fetchImpl } = recordingFetch(() => {
      throw new TypeError('fetch failed');
    });
    assert.deepEqual(await validateWithAdminApi(makeToken(), opts(fetchImpl)), { kind: 'unavailable', reason: 'network' });
  });
  test('a request that never answers times out', async () => {
    const t0 = Date.now();
    assert.deepEqual(await validateWithAdminApi(makeToken(), opts(hangingFetch(true), 60)), { kind: 'unavailable', reason: 'timeout' });
    assert.ok(Date.now() - t0 < 1000);
  });
  test('the timeout also applies when the fetch implementation ignores the abort signal', async () => {
    assert.deepEqual(await validateWithAdminApi(makeToken(), opts(hangingFetch(false), 60)), { kind: 'unavailable', reason: 'timeout' });
  });
  test('a body that stalls after the headers times out', async () => {
    const stalled = new ReadableStream<Uint8Array>({ start: (c) => c.enqueue(new TextEncoder().encode('{"user":{"id":"ab')) });
    const { fetchImpl } = recordingFetch(() => new Response(stalled, { status: 200 }));
    assert.deepEqual(await validateWithAdminApi(makeToken(), opts(fetchImpl, 60)), { kind: 'unavailable', reason: 'timeout' });
  });
  test('a body stream that errors is reported as network', async () => {
    const broken = new ReadableStream<Uint8Array>({ pull: (c) => c.error(new Error('socket hang up')) });
    const { fetchImpl } = recordingFetch(() => new Response(broken, { status: 200 }));
    assert.deepEqual(await validateWithAdminApi(makeToken(), opts(fetchImpl)), { kind: 'unavailable', reason: 'network' });
  });
});
