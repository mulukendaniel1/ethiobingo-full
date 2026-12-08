// Stage 4K-b without a database: GET /tv/events through the full app. The same operator session as the dashboard: no session, a
// malformed or a replaced one is 401 before anything else; a database that cannot answer is 503 with nothing of the error in the
// response; CORS allows the dashboard origin (Authorization, Last-Event-ID) and grants no other origin. The PostgreSQL side is
// test/pg.http.tv.test.ts.
import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import type { SqlPool } from '../src/db/pgTypes.ts';
import { ORIGIN, TV_ROUTES, buildAccessApp } from './helpers/httpAccess.ts';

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

describe('GET /tv/events without a database', () => {
  test('the helper lists the one TV route', () => {
    assert.deepEqual(TV_ROUTES, [['GET', '/tv/events']]);
  });

  test('no session, a malformed one or a replaced one: 401 first, even with a query; the database is never asked', async () => {
    const pool = failingPool();
    const t = buildAccessApp(pool);
    const op = t.account();
    t.replaceSession(op);
    for (const who of [null, 'not-a-jwt', 'tv_' + 'a'.repeat(43), op]) {
      for (const path of ['/tv/events', '/tv/events?token=x']) {
        const r = await t.send('GET', path, who);
        assert.equal(r.status, 401, `${String(typeof who === 'object' && who ? 'replaced' : who)} ${path}`);
      }
    }
    assert.equal(pool.calls, 0);
    assert.equal(t.hub.streams, 0);
  });

  test('a database that cannot answer: 503 with Retry-After, no stream, nothing of the error in the response', async () => {
    const t = buildAccessApp(failingPool());
    const r = await t.send('GET', '/tv/events', t.account());
    assert.equal(r.status, 503);
    assert.equal(r.headers.get('retry-after'), '5');
    assert.doesNotMatch(r.text, /player_label|Abebe|order_salt|administrator|57P01/);
    assert.equal(t.hub.streams, 0);
  });

  test('CORS: the dashboard origin may send Authorization and Last-Event-ID; any other origin gets no grant', async () => {
    const t = buildAccessApp(failingPool());
    const pre = (origin: string) => t.app.handle(new Request('http://localhost/tv/events', {
      method: 'OPTIONS',
      headers: { Origin: origin, 'Access-Control-Request-Method': 'GET', 'Access-Control-Request-Headers': 'authorization, last-event-id' },
    }));
    const ok = await pre(ORIGIN);
    assert.equal(ok.headers.get('access-control-allow-origin'), ORIGIN);
    assert.deepEqual(new Set((ok.headers.get('access-control-allow-headers') ?? '').split(',').map((x) => x.trim().toLowerCase())), new Set(['content-type', 'authorization', 'last-event-id']));
    for (const origin of ['http://evil.example', 'null', 'http://localhost:5198']) {
      assert.equal((await pre(origin)).headers.get('access-control-allow-origin'), null, origin);
      const get = await t.app.handle(new Request('http://localhost/tv/events', { headers: { Origin: origin, Authorization: 'Bearer not-a-jwt' } }));
      assert.equal(get.headers.get('access-control-allow-origin'), null, origin);
    }
  });
});
