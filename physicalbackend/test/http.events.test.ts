// Stage 4K-a without a database: GET /events through the full app for a missing or replaced session and a database that cannot
// answer; the request parsing of src/http/eventRoutes.ts; the write wake-up (successful writes only, mounted before the routes); and
// CORS: the dashboard origin may send Authorization and Last-Event-ID, any other origin gets no Access-Control-Allow-Origin.
// The PostgreSQL side is test/pg.http.events.test.ts.
import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { Elysia } from 'elysia';
import type { SqlPool } from '../src/db/pgTypes.ts';
import { RequestInputError } from '../src/http/request.ts';
import { readEventResumePoint, wakeOnWrites } from '../src/http/eventRoutes.ts';
import type { EventHub } from '../src/realtime/hub.ts';
import { EVENT_ROUTES, ORIGIN, buildAccessApp } from './helpers/httpAccess.ts';

function failingPool(): SqlPool & { calls: number } {
  const err = () => Object.assign(new Error('terminating connection due to administrator command'), {
    code: '57P01', severity: 'FATAL', detail: 'Key (player_label)=(Abebe 0911223344)', query: 'SELECT order_salt FROM physical_rounds',
  });
  const p = {
    calls: 0,
    async query() {
      p.calls += 1;
      throw err();
    },
    async connect(): Promise<never> {
      p.calls += 1;
      throw err();
    },
    async end() {},
  };
  return p as SqlPool & { calls: number };
}

const req = (path = '/events', init: RequestInit = {}) => new Request(`http://localhost${path}`, init);

describe('GET /events without a database', () => {
  test('the helper lists the one event route', () => {
    assert.deepEqual(EVENT_ROUTES, [['GET', '/events']]);
  });

  test('no session, a malformed one or a replaced one: 401, and the database is never asked', async () => {
    const pool = failingPool();
    const t = buildAccessApp(pool);
    const op = t.account();
    t.replaceSession(op);
    for (const who of [null, 'not-a-jwt', op]) {
      const r = await t.send('GET', '/events', who);
      assert.equal(r.status, 401, `${String(who)} ${r.text}`);
    }
    assert.equal(pool.calls, 0);
    assert.equal(t.hub.streams, 0);
  });

  test('a database that cannot answer: 503 with Retry-After, no stream, and nothing of the error in the response', async () => {
    const t = buildAccessApp(failingPool());
    const op = t.account();
    const r = await t.send('GET', '/events', op);
    assert.equal(r.status, 503);
    assert.equal(r.headers.get('retry-after'), '5');
    assert.doesNotMatch(r.text, /player_label|Abebe|order_salt|administrator|57P01/);
    assert.equal(t.hub.streams, 0);
  });
});

describe('readEventResumePoint (src/http/eventRoutes.ts)', () => {
  test('the standard Last-Event-ID header; a missing or malformed one is none', () => {
    assert.equal(readEventResumePoint(req()), null);
    assert.equal(readEventResumePoint(req('/events', { headers: { 'Last-Event-ID': '42' } })), 42);
    for (const bad of ['', 'abc', '-1', '1.5', '1e3', '9'.repeat(16), '12 13']) {
      assert.equal(readEventResumePoint(req('/events', { headers: { 'Last-Event-ID': bad } })), null, bad);
    }
  });

  test('no query (not even the resume point or a token) and no body', () => {
    for (const q of ['?lastEventId=4', '?token=abc', '?access_token=abc', '?x']) {
      assert.throws(() => readEventResumePoint(req(`/events${q}`)), (e: unknown) => e instanceof RequestInputError && e.status === 400 && e.code === 'invalid_parameter', q);
    }
    assert.throws(() => readEventResumePoint(req('/events', { method: 'POST', body: '{}' })), (e: unknown) => e instanceof RequestInputError && e.code === 'invalid_body');
    assert.throws(() => readEventResumePoint(req('/events', { headers: { 'content-length': '3' } })), (e: unknown) => e instanceof RequestInputError && e.code === 'invalid_body');
  });
});

describe('wakeOnWrites (src/http/eventRoutes.ts)', () => {
  const counting = () => {
    const h = { wakes: 0, wake() {
      h.wakes += 1;
    } };
    return h;
  };
  const routes = () => new Elysia({ name: 'probe-routes' })
    .post('/ok', () => new Response('{}', { status: 201 }), { parse: 'none' })
    .patch('/ok', () => new Response('{}', { status: 200 }), { parse: 'none' })
    .post('/conflict', () => new Response('{}', { status: 409 }), { parse: 'none' })
    .post('/fail', () => new Response('{}', { status: 503 }), { parse: 'none' })
    .get('/read', () => new Response('{}', { status: 200 }));

  test('a successful POST or PATCH wakes the hub; a refused write and a read do not', async () => {
    const hub = counting();
    const app = new Elysia().use(wakeOnWrites(hub as unknown as EventHub)).use(routes());
    for (const [m, p, wakes] of [['POST', '/ok', 1], ['PATCH', '/ok', 2], ['POST', '/conflict', 2], ['POST', '/fail', 2], ['GET', '/read', 2]] as const) {
      await app.handle(req(p, { method: m }));
      assert.equal(hub.wakes, wakes, `${m} ${p}`);
    }
  });

  test('it must be mounted before the routes (src/server.ts and the test app do): mounted after, it never runs', async () => {
    const hub = counting();
    const app = new Elysia().use(routes()).use(wakeOnWrites(hub as unknown as EventHub));
    await app.handle(req('/ok', { method: 'POST' }));
    assert.equal(hub.wakes, 0);
  });
});

describe('CORS for the event stream (src/app.ts)', () => {
  const preflight = (origin: string) => new Request('http://localhost/events', {
    method: 'OPTIONS',
    headers: { Origin: origin, 'Access-Control-Request-Method': 'GET', 'Access-Control-Request-Headers': 'authorization, last-event-id' },
  });
  const headerSet = (v: string | null) => new Set((v ?? '').split(',').map((x) => x.trim().toLowerCase()).filter(Boolean));

  test('the dashboard origin: the preflight allows Authorization and Last-Event-ID, and nothing else changed', async () => {
    const t = buildAccessApp(failingPool());
    const res = await t.app.handle(preflight(ORIGIN));
    assert.ok(res.status === 204 || res.status === 200, String(res.status));
    assert.equal(res.headers.get('access-control-allow-origin'), ORIGIN);
    assert.deepEqual(headerSet(res.headers.get('access-control-allow-headers')), new Set(['content-type', 'authorization', 'last-event-id']));
    assert.equal(res.headers.get('access-control-allow-methods'), 'GET, POST, PATCH, DELETE, OPTIONS');
    assert.match(res.headers.get('vary') ?? '', /Origin/);
  });

  test('the actual cross-origin request with Authorization and Last-Event-ID: the dashboard origin may read the answer', async () => {
    const pool = failingPool();
    const t = buildAccessApp(pool);
    const res = await t.app.handle(new Request('http://localhost/events', { headers: { Origin: ORIGIN, Authorization: 'Bearer not-a-jwt', 'Last-Event-ID': '7' } }));
    assert.equal(res.status, 401, 'still authenticated first');
    assert.equal(res.headers.get('access-control-allow-origin'), ORIGIN, 'so the dashboard can read the 401 and react');
    assert.equal(pool.calls, 0);
  });

  test('any other origin stays rejected: no Access-Control-Allow-Origin on the preflight or the request', async () => {
    const t = buildAccessApp(failingPool());
    for (const origin of ['http://evil.example', 'null', 'http://localhost:5198', 'https://localhost:5199', 'http://localhost:5199.evil.example', 'http://sub.localhost:5199']) {
      for (const res of [
        await t.app.handle(preflight(origin)),
        await t.app.handle(new Request('http://localhost/events', { headers: { Origin: origin, Authorization: 'Bearer not-a-jwt', 'Last-Event-ID': '7' } })),
      ]) {
        const allowed = res.headers.get('access-control-allow-origin');
        assert.ok(allowed === null || allowed === ORIGIN, `${origin} got ${allowed}`);
        assert.notEqual(allowed, '*');
      }
    }
  });
});
