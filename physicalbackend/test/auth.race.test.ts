// The race found in review: a slow normal check finishes AFTER a fresh check saw the rejection,
// and used to write a valid cache entry again. These tests pin the fix in every arrangement.
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { createAdminAuthenticator } from '../src/auth/authenticator.ts';
import { PhysicalRedis } from '../src/lib/redis.ts';
import { MemoryRedis } from './helpers/memoryRedis.ts';
import { FifoRedis } from './helpers/fifoRedis.ts';
import { FaultyRedis } from './helpers/faultyRedis.ts';
import { captureLogger, jsonResp, makeToken, makeUser, recordingFetch } from './helpers/authFixtures.ts';
import { kinds, req, setup } from './helpers/authSetup.ts';

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
const DUP = () => jsonResp(401, { error: 'Duplicate session detected' });

// first call waits on a gate and then says "valid"; every later call says "duplicate session"
function gatedHandler() {
  let release!: () => void;
  let arrive!: () => void;
  const gate = new Promise<void>((r) => (release = r));
  const first = new Promise<void>((r) => (arrive = r));
  return {
    handler: async (_c: unknown, i: number) => {
      if (i === 0) {
        arrive();
        await gate;
        return jsonResp(200, { user: makeUser({ isMainAdmin: true }) });
      }
      return DUP();
    },
    // Resolves when the first (slow) request has reached the admin API. A fixed sleep cannot promise that: a fresh request skips
    // the cache and would take call number 0, and with it the gate, if the slow one is late. Fails after 3 s instead of hanging.
    arrived: () => {
      let timer!: ReturnType<typeof setTimeout>;
      const limit = new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error('the slow request never reached the admin API')), 3000);
      });
      return Promise.race([first, limit]).finally(() => clearTimeout(timer));
    },
    release: () => release(),
  };
}

describe('single process', () => {
  test('a late success never re-creates a cache entry after a fresh rejection', async () => {
    const g = gatedHandler();
    const { auth, mem, calls, faulty } = setup(g.handler, { timeoutMs: 5000 });
    const t = makeToken();
    const slow = auth.authenticate(req(t));
    await g.arrived();
    assert.deepEqual(await auth.authenticate(req(t), { fresh: true }), { ok: false, kind: 'unauthenticated', reason: 'duplicate_session' });
    const setsBefore = faulty.setCalls;
    g.release();
    assert.ok((await slow).ok, 'the slow request itself still answers with what it was told');
    assert.equal(faulty.setCalls, setsBefore, 'the late success must not even attempt a positive write');
    assert.ok(!kinds(mem.dump()).includes('auth'), 'no positive entry may exist');
    assert.deepEqual(await auth.authenticate(req(t)), { ok: false, kind: 'unauthenticated', reason: 'duplicate_session' });
    assert.equal(calls.length, 2, 'the follow-up was answered from the remembered rejection');
  });
  test('same race with the negative cache switched off: still no stale yes, the next request asks the admin API', async () => {
    const g = gatedHandler();
    const { auth, mem, calls } = setup(g.handler, { timeoutMs: 5000, negativeCacheTtlMs: 0 });
    const t = makeToken();
    const slow = auth.authenticate(req(t));
    await g.arrived();
    await auth.authenticate(req(t), { fresh: true });
    g.release();
    await slow;
    assert.deepEqual(kinds(mem.dump()), ['authtomb']);
    assert.deepEqual(await auth.authenticate(req(t)), { ok: false, kind: 'unauthenticated', reason: 'duplicate_session' });
    assert.equal(calls.length, 3);
  });
  test('success first, rejection later: the rejection removes the cached yes', async () => {
    let n = 0;
    const { auth, mem } = setup(() => (n++ === 0 ? jsonResp(200, { user: makeUser() }) : DUP()));
    const t = makeToken();
    await auth.authenticate(req(t));
    assert.deepEqual(kinds(mem.dump()), ['auth']);
    await auth.authenticate(req(t), { fresh: true });
    assert.deepEqual(kinds(mem.dump()), ['authneg', 'authtomb']);
  });
  test('a success for a DIFFERENT token is never affected by someone else\'s rejection', async () => {
    const [a, b] = [makeToken(), makeToken()];
    const { auth, mem } = setup((c) => (c.headers['authorization'] === `Bearer ${a}` ? DUP() : jsonResp(200, { user: makeUser() })));
    await auth.authenticate(req(a));
    assert.ok((await auth.authenticate(req(b))).ok);
    assert.equal(kinds(mem.dump()).filter((k) => k === 'auth').length, 1);
  });
});

describe('two processes sharing one Redis', () => {
  function twoInstances(handlers: [(c: unknown, i: number) => Response | Promise<Response>, (c: unknown, i: number) => Response | Promise<Response>]) {
    const mem = new MemoryRedis();
    const make = (h: (c: unknown, i: number) => Response | Promise<Response>) => {
      const { fetchImpl, calls } = recordingFetch(h);
      const cap = captureLogger();
      return { calls, auth: createAdminAuthenticator({ adminApiUrl: 'http://admin.test/api/admin', redis: new PhysicalRedis(mem), fetchImpl, logger: cap.logger, timeoutMs: 5000 }) };
    };
    return { mem, one: make(handlers[0]), two: make(handlers[1]) };
  }
  test('a rejection stored by the OTHER process removes a late success (tombstone protocol)', async () => {
    const g = gatedHandler();
    const { mem, one, two } = twoInstances([g.handler, DUP]);
    const t = makeToken();
    const slow = one.auth.authenticate(req(t));
    await sleep(20);
    assert.equal((await two.auth.authenticate(req(t), { fresh: true })).ok, false);
    g.release();
    assert.ok((await slow).ok);
    assert.ok(!kinds(mem.dump()).includes('auth'), 'the late success was undone by the tombstone check');
    assert.deepEqual(await one.auth.authenticate(req(t)), { ok: false, kind: 'unauthenticated', reason: 'duplicate_session' });
  });
  test('every interleaving ends without a positive entry: rejection before, between and after the write', async () => {
    for (const delayMs of [0, 5, 15, 40]) {
      const g = gatedHandler();
      const { mem, one, two } = twoInstances([g.handler, DUP]);
      const t = makeToken();
      const slow = one.auth.authenticate(req(t));
      await sleep(10);
      const rejection = (async () => {
        await sleep(delayMs);
        return two.auth.authenticate(req(t), { fresh: true });
      })();
      g.release();
      await Promise.all([slow, rejection]);
      await sleep(20);
      assert.ok(!kinds(mem.dump()).includes('auth'), `delay ${delayMs} ms left a positive entry`);
    }
  });
});

describe('a write that stalls and lands later', () => {
  test('the delete queued behind it removes it, so the late write cannot outlive a rejection', async () => {
    const mem = new MemoryRedis();
    const fifo = new FifoRedis(mem);
    const redis = new PhysicalRedis(fifo);
    const { fetchImpl } = recordingFetch(() => jsonResp(200, { user: makeUser() }));
    const cap = captureLogger();
    const auth = createAdminAuthenticator({ adminApiUrl: 'http://admin.test/api/admin', redis, fetchImpl, logger: cap.logger, timeoutMs: 1000, redisTimeoutMs: 100 });
    const t = makeToken();
    fifo.stallNextSetMs = 400; // the positive write will take 400 ms, far past the 100 ms Redis timeout
    const started = Date.now();
    const result = await auth.authenticate(req(t));
    assert.ok(result.ok);
    assert.ok(Date.now() - started < 350, 'the request must not wait for the stalled write');
    await sleep(900); // let the stalled write land, then the delete behind it run
    assert.deepEqual(mem.dump(), {}, 'the late write was removed by the queued delete');
  });
});

describe('in-process guard does not depend on Redis', () => {
  test('the late success makes no positive write at all', async () => {
    const mem = new MemoryRedis();
    const faulty = new FaultyRedis(mem);
    const g = gatedHandler();
    const { fetchImpl } = recordingFetch(g.handler);
    const auth = createAdminAuthenticator({ adminApiUrl: 'http://admin.test/api/admin', redis: new PhysicalRedis(faulty), fetchImpl, logger: captureLogger().logger, timeoutMs: 5000, negativeCacheTtlMs: 0 });
    const t = makeToken();
    const slow = auth.authenticate(req(t));
    await g.arrived();
    await auth.authenticate(req(t), { fresh: true });
    const setsAfterRejection = faulty.setCalls; // the tombstone write
    g.release();
    await slow;
    assert.equal(faulty.setCalls, setsAfterRejection);
  });
});
