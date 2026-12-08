// The Redis-backed PIN attempt limiter in use: PinService and the HTTP routes against a real PostgreSQL test database, with the
// limiter on MemoryRedis (the same steps as the Lua scripts) wrapped in FaultyRedis to simulate outages. Every PIN check keeps its
// audit record; a check the limiter could not count is never made; concurrent wrong PINs never get past five.
import { describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { UnitOfWork } from '../src/db/unitOfWork.ts';
import type { SqlPool } from '../src/db/pgTypes.ts';
import { PinAttemptsUnavailableError, RedisPinAttemptLimiter } from '../src/lib/pinAttempts.ts';
import { hashPin } from '../src/lib/pinHash.ts';
import { PhysicalRedis } from '../src/lib/redis.ts';
import { PinService } from '../src/services/pinService.ts';
import { TestDb, pgConfigured, pgTest, type FreshSchema } from './helpers/pgTestDb.ts';
import { MemoryRedis } from './helpers/memoryRedis.ts';
import { FaultyRedis } from './helpers/faultyRedis.ts';
import { buildAccessApp } from './helpers/httpAccess.ts';

let db: TestDb;
const SECRET = randomBytes(36).toString('base64url');
const count = async (f: FreshSchema, action: string) => Number((await f.pool.query(`SELECT count(*)::int AS v FROM physical_audit WHERE action = $1`, [action])).rows[0]?.['v']);

function redisLimiter(clock = { t: 50_000_000 }) {
  const mem = new MemoryRedis(() => clock.t);
  const faulty = new FaultyRedis(mem);
  return { mem, faulty, clock, limiter: new RedisPinAttemptLimiter(new PhysicalRedis(faulty), { timeoutMs: 100 }) };
}
const service = (pool: SqlPool, limiter: RedisPinAttemptLimiter) =>
  new PinService({ uow: new UnitOfWork({ pool, auditSecret: SECRET }), db: pool, attempts: limiter, hash: (p) => hashPin(p, { N: 1024, r: 8, p: 1 }) });
const codeOf = (p: Promise<unknown>) => p.then(() => 'ok', (e: { code?: string }) => e.code ?? String(e));

describe('Redis-backed PIN attempt limiter with PinService and the routes', () => {
  before(async () => {
    if (pgConfigured) db = await TestDb.open();
  });
  after(async () => {
    await db?.close();
  });

  pgTest('20 concurrent wrong PINs from two server processes: exactly 5 are checked and audited as pin.failed, 15 refused as locked', async () => {
    const f = await db.fresh({ poolMax: 6 });
    const { mem, limiter } = redisLimiter();
    const other = new RedisPinAttemptLimiter(new PhysicalRedis(mem)); // a second process on the same Redis
    const a = service(f.pool, limiter);
    const b = service(f.pool, other);
    await a.set({ actorId: 'op-1', pin: '482916' });
    const out = await Promise.all(Array.from({ length: 20 }, (_, i) => codeOf((i % 2 ? a : b).verify({ actorId: 'op-1', pin: '000001' }))));
    assert.equal(out.filter((c) => c === 'pin_rejected' || c === 'pin_locked').length, 20);
    assert.equal(await count(f, 'pin.failed'), 5, 'only five PINs were compared');
    assert.equal(out.filter((c) => c === 'pin_rejected').length + out.filter((c) => c === 'pin_locked').length, 20);
    assert.equal(await codeOf(a.verify({ actorId: 'op-1', pin: '482916' })), 'pin_locked', 'the right PIN is refused while locked');
    assert.equal(await count(f, 'pin.verified'), 0);
    await f.pool.end();
  });

  pgTest('the lock runs out after 15 minutes; a correct PIN resets the count; a reset clears a lock; no PIN set spends no attempt', async () => {
    const f = await db.fresh({ poolMax: 3 });
    const { mem, clock, limiter } = redisLimiter();
    const s = service(f.pool, limiter);
    assert.equal(await codeOf(s.verify({ actorId: 'op-1', pin: '482916' })), 'pin_not_set');
    assert.deepEqual(mem.keys(), [], 'no attempt was counted');
    await s.set({ actorId: 'op-1', pin: '482916' });
    for (let i = 0; i < 4; i += 1) await codeOf(s.verify({ actorId: 'op-1', pin: '000001' }));
    await s.verify({ actorId: 'op-1', pin: '482916' });
    assert.deepEqual(mem.keys(), [], 'a correct PIN deleted the count');
    for (let i = 0; i < 4; i += 1) assert.equal(await codeOf(s.verify({ actorId: 'op-1', pin: '000001' })), 'pin_rejected');
    const e = await s.verify({ actorId: 'op-1', pin: '000001' }).then(() => null, (x: unknown) => x);
    assert.equal((e as { retryAfterMs?: number }).retryAfterMs, 900_000);
    clock.t += 899_999;
    assert.equal(await codeOf(s.verify({ actorId: 'op-1', pin: '482916' })), 'pin_locked');
    clock.t += 1;
    assert.equal(await codeOf(s.verify({ actorId: 'op-1', pin: '482916' })), 'ok');
    for (let i = 0; i < 5; i += 1) await codeOf(s.verify({ actorId: 'op-1', pin: '000001' }));
    await s.reset({ actorId: 'admin-1', userId: 'op-1' });
    await s.set({ actorId: 'op-1', pin: '590341' });
    assert.equal(await codeOf(s.verify({ actorId: 'op-1', pin: '590341' })), 'ok');
    await f.pool.end();
  });

  pgTest('cases 2 and 6: four failures expire after 15 minutes without an attempt; a reset clears four failures; every check is audited', async () => {
    const f = await db.fresh({ poolMax: 3 });
    const { mem, clock, limiter } = redisLimiter();
    const s = service(f.pool, limiter);
    await s.set({ actorId: 'op-1', pin: '482916' });
    for (let i = 0; i < 4; i += 1) assert.equal(await codeOf(s.verify({ actorId: 'op-1', pin: '000001' })), 'pin_rejected');
    clock.t += 15 * 60_000;
    assert.deepEqual(mem.keys(), [], 'the count expired');
    for (let i = 0; i < 4; i += 1) assert.equal(await codeOf(s.verify({ actorId: 'op-1', pin: '000001' })), 'pin_rejected', `fresh window ${i + 1}`);
    await s.reset({ actorId: 'admin-1', userId: 'op-1' });
    assert.deepEqual(mem.keys(), [], 'the reset cleared the count');
    await s.set({ actorId: 'op-1', pin: '590341' });
    for (let i = 0; i < 4; i += 1) assert.equal(await codeOf(s.verify({ actorId: 'op-1', pin: '000001' })), 'pin_rejected', `after reset ${i + 1}`);
    assert.equal(await codeOf(s.verify({ actorId: 'op-1', pin: '590341' })), 'ok');
    assert.equal(await count(f, 'pin.failed'), 12, 'every compared PIN has its record');
    assert.equal(await count(f, 'pin.verified'), 1);
    assert.equal(await count(f, 'pin.reset'), 1);
    await f.pool.end();
  });

  pgTest('Redis down: the PIN is not compared, nothing is audited, the answer is 503 pin_check_unavailable; it recovers when Redis does', async () => {
    const f = await db.fresh({ poolMax: 3 });
    const { faulty, limiter } = redisLimiter();
    const s = service(f.pool, limiter);
    await s.set({ actorId: 'op-1', pin: '482916' });
    for (const mode of ['fail', 'hang'] as const) {
      faulty.failAttempt = mode === 'fail';
      faulty.hangAttempt = mode === 'hang';
      const e = await s.verify({ actorId: 'op-1', pin: '482916' }).then(() => null, (x: unknown) => x);
      assert.ok(e instanceof PinAttemptsUnavailableError, mode);
      assert.equal(await codeOf(s.change({ actorId: 'op-1', currentPin: '482916', newPin: '590341' })), 'pin_check_unavailable');
    }
    assert.equal(await count(f, 'pin.verified') + (await count(f, 'pin.failed')), 0, 'no check happened, so none is audited');
    faulty.failAttempt = false;
    faulty.hangAttempt = false;
    await s.verify({ actorId: 'op-1', pin: '482916' });
    assert.equal(await count(f, 'pin.verified'), 1);
    await f.pool.end();
  });

  pgTest('over HTTP with the Redis limiter: missing PIN not counted; lockout 403 with Retry-After 900; Redis down 503; Redis holds only a count', async () => {
    const f = await db.fresh({ poolMax: 3 });
    const { mem, faulty, limiter } = redisLimiter();
    const t = buildAccessApp(f.pool, { attempts: limiter });
    const boss = t.account({ isMainAdmin: true });
    assert.equal((await t.send('POST', '/pin', boss, { newPin: '482916' })).status, 201);
    const patch = (pin?: string) => t.send('PATCH', '/settings/auto_draw_interval_ms', boss, { value: 5000, expectedVersion: 0, ...(pin === undefined ? {} : { pin }) });
    for (let i = 0; i < 3; i += 1) assert.equal((await patch()).json['code'], 'pin_required');
    assert.deepEqual(mem.keys(), [], 'missing PINs were not counted');
    for (let i = 0; i < 4; i += 1) assert.equal((await patch('000001')).json['code'], 'pin_rejected');
    const locked = await patch('000001');
    assert.deepEqual([locked.status, locked.json['code'], locked.json['retryAfterMs'], locked.headers.get('retry-after')], [403, 'pin_locked', 900_000, '900']);
    const stored = mem.dump();
    assert.deepEqual(Object.values(stored).map((v) => v.value), ['5']);
    assert.ok(Object.keys(stored).every((k) => /^physical:pinatt:[0-9a-f]{40}$/.test(k) && !k.includes(boss.user.id)));
    faulty.failAttempt = true;
    await t.send('POST', `/operators/${boss.user.id}/pin-reset`, boss, { pin: '482916' }).then((r) => assert.equal(r.status, 503));
    const down = await t.send('POST', '/pin/change', boss, { currentPin: '482916', newPin: '590341' });
    assert.deepEqual([down.status, down.json['code'], down.headers.get('retry-after')], [503, 'pin_check_unavailable', '5']);
    for (const s of ['482916', '590341', '000001', '10.9.8.7']) {
      assert.ok(!t.responses.join('\n').includes(s), 'a response holds a secret or a Redis address');
      assert.ok(!t.logs.join('\n').includes(s), 'a log holds a secret or a Redis address');
      assert.ok(!JSON.stringify(mem.dump()).includes(s), 'Redis holds a PIN');
    }
    await f.pool.end();
  });
});
