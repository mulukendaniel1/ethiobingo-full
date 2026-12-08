// B2: SubscriptionService.setGate against a real PostgreSQL test schema (physical*_test on port 5434 only, a throw-away schema per
// test), with migration 0011's guard and commit check and B1's real new-business reader.
//   audit        each change: the row (version + 1, updated_by) and ONE subscription.gate.changed record { enabled, previous, version }
//                by the main admin, in the chain, which verifies; an unchanged request and a stale version write nothing
//   rollback     a failure after the update and the record leaves the gate and the chain as they were; an UPDATE without its record
//                is refused (by the UnitOfWork, which requires a record, and by 0011 at COMMIT when the record names another value)
//   concurrency  two changes from the same version: one wins, the other is version_conflict, one record; a sale holding its share
//                locks makes a gate change wait
//   enforcement  after each change (on, off, on again) RoundService.create and SaleService.sell decide as B1 says; a round created
//                before the gate went on still starts
import { describe, before, after, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { UnitOfWork, type Tx } from '../src/db/unitOfWork.ts';
import type { SqlPool } from '../src/db/pgTypes.ts';
import { postgresEntitlement, type EntitlementReader } from '../src/db/entitlementRepository.ts';
import { PostgresAuditStore } from '../src/db/postgresAuditStore.ts';
import { AuditLog } from '../src/lib/audit.ts';
import type { Role } from '../src/domain/permissions.ts';
import { CartelaService } from '../src/services/cartelaService.ts';
import { NewBusinessRefusedError } from '../src/services/newBusiness.ts';
import { OperatorService } from '../src/services/operatorService.ts';
import { RoundService } from '../src/services/roundService.ts';
import { SaleService } from '../src/services/saleService.ts';
import { SubscriptionService, SubscriptionServiceError } from '../src/services/subscriptionService.ts';
import { TestDb, pgTest, pgConfigured, type FreshSchema } from './helpers/pgTestDb.ts';
import { useGameFixture } from './helpers/gameFixture.ts';
import { selectingBeforeStart } from './helpers/patternFixture.ts';

const SECRET = randomBytes(36).toString('base64url');
const ADMIN = 'admin-1';
const pause = (ms: number) => new Promise((r) => setTimeout(r, ms));
const req = () => randomBytes(8).toString('hex');
const codeOf = (err: unknown): string =>
  err instanceof NewBusinessRefusedError ? err.code : err instanceof SubscriptionServiceError ? (err.reason === 'unchanged' ? 'unchanged' : err.code) : String((err as { code?: unknown }).code ?? (err as Error).message);
function latch() {
  let open!: () => void;
  const p = new Promise<void>((r) => (open = r));
  return { p, open };
}
const settledWithin = (p: Promise<unknown>, ms: number) => Promise.race([p.then(() => true, () => true), pause(ms).then(() => false)]);

let db: TestDb;

describe('B2 subscription gate against a real PostgreSQL test database', () => {
  before(async () => {
    if (pgConfigured) db = await TestDb.open();
  });
  after(async () => {
    await db?.close();
  });
  let current: FreshSchema | undefined;
  const fresh = async () => (current = await db.fresh({ poolMax: 3 }));
  afterEach(async () => {
    await current?.pool.end().catch(() => undefined);
    current = undefined;
  });

  async function world(f: FreshSchema, opts: { entitlement?: EntitlementReader; pool?: SqlPool } = {}) {
    const pool = opts.pool ?? f.pool;
    const uow = new UnitOfWork({ pool, auditSecret: SECRET });
    const subs = new SubscriptionService({ uow, pool });
    const operators = new OperatorService({ uow, db: pool });
    const rounds = selectingBeforeStart(new RoundService({ uow, db: pool, commission: { approvedOperatorBp: async () => 1500 } }), pool, SECRET);
    const sales = new SaleService({ uow, db: pool, ...(opts.entitlement ? { entitlement: opts.entitlement } : {}) });
    const cartelas = new CartelaService({ uow, db: pool });
    const one = async (sql: string, values: unknown[] = []) => (await f.pool.query(sql, values)).rows[0] as Record<string, unknown>;
    const gateRow = async () => one('SELECT gate_enabled, version, updated_by FROM physical_subscription_config');
    const gateRecords = async () =>
      (await f.pool.query(`SELECT actor_id, payload, at FROM physical_audit WHERE action = 'subscription.gate.changed' ORDER BY seq`)).rows as { actor_id: string; payload: unknown; at: unknown }[];
    const audits = async () => Number((await one('SELECT count(*)::int AS n FROM physical_audit'))['n']);
    const version = async (user: string) => Number((await one('SELECT version FROM physical_operator_subscriptions WHERE user_id = $1', [user]))['version']);
    let nextCartela = 1;
    const w = {
      uow, subs, operators, rounds, sales, cartelas, gateRow, gateRecords, audits,
      setGate: (enabled: boolean, expectedVersion: number) => w.subs.setGate({ actorId: ADMIN, enabled, expectedVersion }),
      pay: async (user: string) => (await subs.submitPayment({ actorId: user, plan: '7d', provider: 'cash', transactionId: null, priceSantim: 10_000 })).payment.id,
      activate: async (user: string) => { await subs.approvePayment({ actorId: ADMIN, paymentId: await w.pay(user), reason: 'cash counted', expectedVersion: 1 }); },
      expire: (user: string) => uow.run(async (tx) => {
        await tx.query(`UPDATE physical_operator_subscriptions SET ends_at = now() - interval '1 minute', version = version + 1, updated_by = $2 WHERE user_id = $1`, [user, ADMIN]);
        await tx.audit.append({ actorId: ADMIN, action: 'subscription.corrected', payload: { userId: user } });
      }),
      suspend: async (user: string) => subs.suspend({ actorId: ADMIN, userId: user, reason: 'test', expectedVersion: await version(user) }),
      create: (actorId: string, role: Role = 'operator') => rounds.create({ actorId, role, drawMode: 'manual-server' }),
      sell: (roundId: string, actorId: string, role: Role = 'operator') =>
        sales.sell({ actorId, role, roundId, cartela: nextCartela++, playerLabel: 'Abebe', clientRequestId: req() }),
      // create and sell for this caller with the main admin's round live: a creation that passes stops at round_already_live.
      probe: async (actorId: string, roundId: string, role: Role = 'operator') => {
        const create = await w.create(actorId, role).then(() => 'created', codeOf);
        const sell = await w.sell(roundId, actorId, role).then(() => 'sold', codeOf);
        return [create === 'round_already_live' ? 'passed' : create, sell === 'sold' ? 'passed' : sell];
      },
    };
    return w;
  }

  async function priced(f: FreshSchema, w: Awaited<ReturnType<typeof world>>) {
    await useGameFixture(f, { auditSecret: SECRET });
    await w.subs.changePlan({ actorId: ADMIN, code: '7d', priceSantim: 10_000, active: true, expectedVersion: 1 });
    await w.cartelas.registerList({ actorId: ADMIN, list: '1-60' });
  }

  pgTest('enable, then disable: version + 1 each, one subscription.gate.changed record each { enabled, previous, version } by the main admin; the chain verifies', async () => {
    const f = await fresh();
    const w = await world(f);
    assert.deepEqual(await w.gateRow(), { gate_enabled: false, version: 1, updated_by: 'system:migration' }, 'the seed is off and nothing turns it on');
    const on = await w.setGate(true, 1);
    assert.deepEqual([on.enabled, on.version, on.updatedBy], [true, 2, ADMIN]);
    assert.deepEqual(await w.gateRow(), { gate_enabled: true, version: 2, updated_by: ADMIN });
    const off = await w.setGate(false, 2);
    assert.deepEqual([off.enabled, off.version, off.updatedBy], [false, 3, ADMIN]);
    assert.deepEqual(await w.gateRow(), { gate_enabled: false, version: 3, updated_by: ADMIN });
    const records = await w.gateRecords();
    assert.deepEqual(records.map((r) => [r.actor_id, typeof r.payload === 'string' ? JSON.parse(r.payload) : r.payload]), [
      [ADMIN, { enabled: true, previous: false, version: 2 }],
      [ADMIN, { enabled: false, previous: true, version: 3 }],
    ]);
    for (const r of records) assert.ok(!Number.isNaN(new Date(String(r.at instanceof Date ? r.at.toISOString() : r.at)).getTime()), 'each record has its time');
    assert.equal((await new AuditLog(new PostgresAuditStore(f.pool), SECRET).verify()).ok, true);
    const history = await w.subs.history(10);
    assert.deepEqual(history.slice(0, 2).map((r) => [r.action, r.actorId]), [['subscription.gate.changed', ADMIN], ['subscription.gate.changed', ADMIN]], 'the Subscriptions history shows both');
  });

  pgTest('the value it already has and a stale version: refused, the row and the chain untouched (no misleading record)', async () => {
    const f = await fresh();
    const w = await world(f);
    const before = await w.audits();
    assert.equal(await w.setGate(false, 1).then(() => 'changed', codeOf), 'unchanged');
    await w.setGate(true, 1);
    const after = await w.audits();
    assert.equal(after, before + 1);
    assert.equal(await w.setGate(true, 2).then(() => 'changed', codeOf), 'unchanged');
    assert.equal(await w.setGate(false, 1).then(() => 'changed', codeOf), 'version_conflict');
    assert.equal(await w.setGate(false, 3).then(() => 'changed', codeOf), 'version_conflict');
    assert.deepEqual(await w.gateRow(), { gate_enabled: true, version: 2, updated_by: ADMIN });
    assert.equal(await w.audits(), after);
    assert.equal((await w.gateRecords()).length, 1);
  });

  pgTest('rollback: a failure after the update and the record leaves the gate and the chain as they were; an UPDATE without its record is refused at COMMIT', async () => {
    const f = await fresh();
    const w = await world(f);
    const failing = new SubscriptionService({
      uow: { run: <T>(fn: (tx: Tx) => Promise<T>) => w.uow.run(async (tx) => { await fn(tx); throw new Error('failed before commit'); }) },
      pool: f.pool,
    });
    await assert.rejects(failing.setGate({ actorId: ADMIN, enabled: true, expectedVersion: 1 }), /failed before commit/);
    assert.deepEqual(await w.gateRow(), { gate_enabled: false, version: 1, updated_by: 'system:migration' });
    assert.equal(await w.audits(), 0);
    await assert.rejects(w.uow.run(async (tx) => {
      await tx.query('UPDATE physical_subscription_config SET gate_enabled = true, version = version + 1, updated_by = $1', [ADMIN]);
    }), /wrote no audit record/, 'no record at all: the UnitOfWork rolls it back');
    await assert.rejects(w.uow.run(async (tx) => {
      await tx.query('UPDATE physical_subscription_config SET gate_enabled = true, version = version + 1, updated_by = $1', [ADMIN]);
      await tx.audit.append({ actorId: ADMIN, action: 'subscription.gate.changed', payload: { enabled: false } });
    }), /without a subscription\.gate\.changed audit record/, 'a record naming the other value does not count');
    assert.deepEqual(await w.gateRow(), { gate_enabled: false, version: 1, updated_by: 'system:migration' });
    assert.equal(await w.audits(), 0);
    // The service still works afterwards.
    assert.equal((await w.setGate(true, 1)).version, 2);
  });

  pgTest('concurrency: two changes from the same version, both ways: exactly one wins, the other is version_conflict; one record each time', async () => {
    const f = await fresh();
    const w = await world(f);
    const other = f.makePool(2);
    try {
      const w2 = await world(f, { pool: other });
      let got = await Promise.all([w.setGate(true, 1).then(() => 'ok', codeOf), w2.setGate(true, 1).then(() => 'ok', codeOf)]);
      assert.deepEqual(got.sort(), ['ok', 'version_conflict']);
      assert.deepEqual(await w.gateRow(), { gate_enabled: true, version: 2, updated_by: ADMIN });
      assert.equal((await w.gateRecords()).length, 1);
      got = await Promise.all([w.setGate(false, 2).then(() => 'ok', codeOf), w2.setGate(false, 2).then(() => 'ok', codeOf)]);
      assert.deepEqual(got.sort(), ['ok', 'version_conflict']);
      assert.deepEqual(await w.gateRow(), { gate_enabled: false, version: 3, updated_by: ADMIN });
      assert.equal((await w.gateRecords()).length, 2);
      assert.equal((await new AuditLog(new PostgresAuditStore(f.pool), SECRET).verify()).ok, true);
    } finally {
      await other.end();
    }
  });

  pgTest('concurrency: a sale holding its share locks makes a gate change wait; the sale commits first, the next sale sees the gate', async () => {
    const f = await fresh();
    const held = latch();
    const release = latch();
    const slow: EntitlementReader = async (q, u) => {
      const facts = await postgresEntitlement(q, u);
      held.open();
      await release.p;
      return facts;
    };
    const w = await world(f);
    const other = f.makePool(2);
    try {
      await priced(f, w);
      const ws = await world(f, { entitlement: slow, pool: other });
      await w.operators.add({ actorId: ADMIN, userId: 'op-1' });
      const round = await w.create(ADMIN, 'main_admin');
      const sale = ws.sell(round.id, 'op-1');
      await held.p;
      const change = w.setGate(true, 1);
      assert.equal(await settledWithin(change, 400), false, 'the gate change waits for the sale');
      release.open();
      const s = await sale;
      assert.equal(s.replayed, false, 'the sale decided on the gate it read (off)');
      await change;
      const seq = async (action: string) => Number((await f.pool.query(`SELECT max(seq)::int AS n FROM physical_audit WHERE action = $1`, [action])).rows[0]?.['n']);
      assert.ok((await seq('sale.created')) < (await seq('subscription.gate.changed')), 'the sale is before the gate change in the chain');
      assert.equal(await w.sell(round.id, 'op-1').then(() => 'sold', codeOf), 'subscription_inactive');
    } finally {
      release.open();
      await other.end();
    }
  });

  pgTest('enforcement after each change: on, off, on again; suspension blocks either way; the main admin is never gated', async () => {
    const f = await fresh();
    const w = await world(f);
    await priced(f, w);
    for (const u of ['op-none', 'op-active', 'op-expired', 'op-suspended']) await w.operators.add({ actorId: ADMIN, userId: u });
    await w.activate('op-active');
    await w.activate('op-expired');
    await w.expire('op-expired');
    await w.activate('op-suspended');
    await w.suspend('op-suspended');
    const roundId = (await w.create(ADMIN, 'main_admin')).id;
    const matrix = async () => {
      const got: Record<string, string[]> = {};
      for (const u of ['op-none', 'op-active', 'op-expired', 'op-suspended', 'op-unknown']) got[u] = await w.probe(u, roundId);
      got[ADMIN] = await w.probe(ADMIN, roundId, 'main_admin');
      return got;
    };
    const OFF = {
      'op-none': ['passed', 'passed'], 'op-active': ['passed', 'passed'], 'op-expired': ['passed', 'passed'],
      'op-suspended': ['subscription_suspended', 'subscription_suspended'], 'op-unknown': ['account_disabled', 'account_disabled'], [ADMIN]: ['passed', 'passed'],
    };
    const ON = {
      'op-none': ['subscription_inactive', 'subscription_inactive'], 'op-active': ['passed', 'passed'], 'op-expired': ['subscription_inactive', 'subscription_inactive'],
      'op-suspended': ['subscription_suspended', 'subscription_suspended'], 'op-unknown': ['account_disabled', 'account_disabled'], [ADMIN]: ['passed', 'passed'],
    };
    assert.deepEqual(await matrix(), OFF, 'the seed: off');
    await w.setGate(true, 1);
    assert.deepEqual(await matrix(), ON, 'turned on');
    await w.setGate(false, 2);
    assert.deepEqual(await matrix(), OFF, 'turned off: expiry no longer blocks, suspension still does');
    await w.setGate(true, 3);
    assert.deepEqual(await matrix(), ON, 'on again');
  });

  pgTest('a round an expired operator created while the gate was off still starts after the gate goes on; its new sales are refused', async () => {
    const f = await fresh();
    const w = await world(f);
    await priced(f, w);
    await w.operators.add({ actorId: ADMIN, userId: 'op-1' });
    await w.activate('op-1');
    await w.expire('op-1');
    const round = await w.create('op-1');
    await w.sell(round.id, 'op-1');
    await w.setGate(true, 1);
    assert.equal(await w.sell(round.id, 'op-1').then(() => 'sold', codeOf), 'subscription_inactive');
    const started = await w.rounds.start({ roundId: round.id, actorId: 'op-1' });
    assert.equal(started.state, 'drawing');
  });
});
