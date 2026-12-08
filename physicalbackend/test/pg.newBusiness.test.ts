// B1: the new-business check (account, subscription suspension, subscription gate) in RoundService.create and SaleService.sell against
// a real PostgreSQL test schema (physical*_test on port 5434 only, a throw-away schema per test), with the real reader
// (src/db/entitlementRepository.ts) and the real services that change what it reads: OperatorService, SubscriptionService.
//   matrix       none, pending, rejected, active, expired, suspended and removed operators, gate off and on; the main admin
//   live round   a round created before a suspension or an expiry still starts, draws, pauses, resumes, is won and settled; its
//                new sales are refused, a replay of an earlier sale still answers; deck registration stays open
//   races        a sale holding its share locks makes a suspension wait; a suspension, a removal or a gate change that is not yet
//                committed makes a sale or a creation wait, which then sees it
// The expiry is made the way migration 0011 allows an earlier end: a subscription.corrected record in the same transaction. The gate
// is changed the way 0011 allows it: a subscription.gate.changed record in the same transaction (there is no gate route before B2).
import { describe, before, after, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { UnitOfWork } from '../src/db/unitOfWork.ts';
import type { SqlPool } from '../src/db/pgTypes.ts';
import { postgresEntitlement, type EntitlementReader } from '../src/db/entitlementRepository.ts';
import { PostgresOperatorRepository } from '../src/db/operatorRepository.ts';
import { PostgresSubscriptionRepository } from '../src/db/subscriptionRepository.ts';
import type { Role } from '../src/domain/permissions.ts';
import { CartelaService } from '../src/services/cartelaService.ts';
import { DrawService } from '../src/services/drawService.ts';
import { NewBusinessRefusedError } from '../src/services/newBusiness.ts';
import { confirmWinForTest } from './helpers/winDecision.ts'; // W2: from 0016 only the main admin's confirmation reaches won
import { payPayoutsForTest } from './helpers/payPayouts.ts'; // P5-H: from 0019 a won round settles only with every payout paid
import { OperatorService } from '../src/services/operatorService.ts';
import { RoundService } from '../src/services/roundService.ts';
import { SaleService } from '../src/services/saleService.ts';
import { SubscriptionService } from '../src/services/subscriptionService.ts';
import { TestDb, pgTest, pgConfigured, type FreshSchema } from './helpers/pgTestDb.ts';
import { useGameFixture } from './helpers/gameFixture.ts';
import { selectingBeforeStart } from './helpers/patternFixture.ts';

const SECRET = randomBytes(36).toString('base64url');
const ADMIN = 'admin-1'; // the main admin: never on the allowlist
const PLAYER = 'Abebe';
const pause = (ms: number) => new Promise((r) => setTimeout(r, ms));
const req = () => randomBytes(8).toString('hex');
const codeOf = (err: unknown): string => (err instanceof NewBusinessRefusedError ? err.code : String((err as { code?: unknown }).code ?? (err as Error).name));
function latch() {
  let open!: () => void;
  const p = new Promise<void>((r) => (open = r));
  return { p, open };
}
// true once p has settled; false when it is still waiting after ms.
const settledWithin = (p: Promise<unknown>, ms: number) => Promise.race([p.then(() => true, () => true), pause(ms).then(() => false)]);

let db: TestDb;

describe('B1 new business against a real PostgreSQL test database', () => {
  before(async () => {
    if (pgConfigured) db = await TestDb.open();
  });
  after(async () => {
    await db?.close();
  });
  // Each test's pool is ended as soon as the test is over: the shared test server allows 100 connections.
  let current: FreshSchema | undefined;
  const fresh = async () => (current = await db.fresh({ poolMax: 3 }));
  afterEach(async () => {
    await current?.pool.end().catch(() => undefined);
    current = undefined;
  });

  async function world(f: FreshSchema, opts: { entitlement?: EntitlementReader; pool?: SqlPool } = {}) {
    const pool = opts.pool ?? f.pool;
    const uow = new UnitOfWork({ pool, auditSecret: SECRET });
    const operators = new OperatorService({ uow, db: pool });
    const subs = new SubscriptionService({ uow, pool });
    const rounds = selectingBeforeStart(new RoundService({ uow, db: pool, commission: { approvedOperatorBp: async () => 1500 } }), pool, SECRET);
    const sales = new SaleService({ uow, db: pool, ...(opts.entitlement ? { entitlement: opts.entitlement } : {}) });
    const draws = new DrawService({ uow, db: pool });
    const cartelas = new CartelaService({ uow, db: pool });
    const n = async (sql: string, values: unknown[] = []) => Number((await f.pool.query(sql, values)).rows[0]?.['n']);
    const audits = () => n(`SELECT count(*)::int AS n FROM physical_audit`);
    const version = async (user: string) => Number((await f.pool.query(`SELECT version FROM physical_operator_subscriptions WHERE user_id = $1`, [user])).rows[0]?.['version']);
    let nextCartela = 1;
    const w = {
      uow, operators, subs, rounds, sales, draws, cartelas, n, audits,
      add: (user: string) => operators.add({ actorId: ADMIN, userId: user }),
      remove: (user: string) => operators.remove({ actorId: ADMIN, userId: user }),
      pay: async (user: string) => (await subs.submitPayment({ actorId: user, plan: '7d', provider: 'cash', transactionId: null, priceSantim: 10_000 })).payment.id,
      approve: (id: string) => subs.approvePayment({ actorId: ADMIN, paymentId: id, reason: 'cash counted', expectedVersion: 1 }),
      reject: (id: string) => subs.rejectPayment({ actorId: ADMIN, paymentId: id, reason: 'not received', expectedVersion: 1 }),
      activate: async (user: string) => { await w.approve(await w.pay(user)); },
      suspend: async (user: string) => subs.suspend({ actorId: ADMIN, userId: user, reason: 'test', expectedVersion: await version(user) }),
      reinstate: async (user: string) => subs.reinstate({ actorId: ADMIN, userId: user, reason: 'test', expectedVersion: await version(user) }),
      expire: (user: string) => uow.run(async (tx) => {
        await tx.query(`UPDATE physical_operator_subscriptions SET ends_at = now() - interval '1 minute', version = version + 1, updated_by = $2 WHERE user_id = $1`, [user, ADMIN]);
        await tx.audit.append({ actorId: ADMIN, action: 'subscription.corrected', payload: { userId: user } });
      }),
      gate: (enabled: boolean) => uow.run(async (tx) => {
        await tx.query('UPDATE physical_subscription_config SET gate_enabled = $1, version = version + 1, updated_by = $2', [enabled, ADMIN]);
        await tx.audit.append({ actorId: ADMIN, action: 'subscription.gate.changed', payload: { enabled } });
      }),
      create: (actorId: string, role: Role | undefined = 'operator') => rounds.create({ actorId, ...(role ? { role } : {}), drawMode: 'manual-server' }),
      sell: (roundId: string, actorId: string, role: Role | undefined = 'operator', clientRequestId = req()) =>
        sales.sell({ actorId, ...(role ? { role } : {}), roundId, cartela: nextCartela++, playerLabel: PLAYER, clientRequestId }),
      // What create and sell answer for this caller, with the main admin's round live. A creation that passes the check stops at
      // round_already_live (the check comes first); a sale that passes is sold. A refusal must change nothing at all.
      probe: async (actorId: string, roundId: string, role: Role = 'operator') => {
        const before = [await audits(), await n(`SELECT count(*)::int AS n FROM physical_rounds`), await n(`SELECT count(*)::int AS n FROM physical_sales`)];
        const create = await w.create(actorId, role).then(() => 'created', codeOf);
        const sell = await w.sell(roundId, actorId, role).then(() => 'sold', codeOf);
        if (create !== 'created' && sell !== 'sold') {
          assert.deepEqual([await audits(), await n(`SELECT count(*)::int AS n FROM physical_rounds`), await n(`SELECT count(*)::int AS n FROM physical_sales`)], before, `${actorId}: a refusal wrote something`);
        }
        return [create === 'round_already_live' ? 'passed' : create, sell === 'sold' ? 'passed' : sell];
      },
    };
    return w;
  }

  // Every state, on its own operator. Returns the main admin's live round.
  async function matrixWorld(f: FreshSchema) {
    await useGameFixture(f, { auditSecret: SECRET });
    const w = await world(f);
    for (const [code, price] of [['7d', 10_000], ['15d', 20_000], ['30d', 35_000]] as const) {
      await w.subs.changePlan({ actorId: ADMIN, code, priceSantim: price, active: true, expectedVersion: 1 });
    }
    await w.cartelas.registerList({ actorId: ADMIN, list: '1-60' });
    for (const u of ['op-none', 'op-pending', 'op-rejected', 'op-active', 'op-expired', 'op-suspended', 'op-removed']) await w.add(u);
    await w.pay('op-pending');
    await w.reject(await w.pay('op-rejected'));
    await w.activate('op-active');
    await w.activate('op-expired');
    await w.expire('op-expired');
    await w.activate('op-suspended');
    await w.suspend('op-suspended');
    await w.activate('op-removed');
    await w.remove('op-removed');
    const live = await w.create(ADMIN, 'main_admin');
    return { w, roundId: live.id };
  }

  const STATES = ['op-none', 'op-pending', 'op-rejected', 'op-active', 'op-expired', 'op-suspended', 'op-removed'];

  pgTest('gate off: only a suspension and a removed account refuse; none, pending, rejected, active and expired pass', async () => {
    const f = await fresh();
    const { w, roundId } = await matrixWorld(f);
    const got: Record<string, string[]> = {};
    for (const u of STATES) got[u] = await w.probe(u, roundId);
    assert.deepEqual(got, {
      'op-none': ['passed', 'passed'],
      'op-pending': ['passed', 'passed'],
      'op-rejected': ['passed', 'passed'],
      'op-active': ['passed', 'passed'],
      'op-expired': ['passed', 'passed'],
      'op-suspended': ['subscription_suspended', 'subscription_suspended'],
      'op-removed': ['account_disabled', 'account_disabled'],
    });
  });

  pgTest('gate on: only an active approved subscription passes; a pending or rejected payment never grants access', async () => {
    const f = await fresh();
    const { w, roundId } = await matrixWorld(f);
    await w.gate(true);
    const got: Record<string, string[]> = {};
    for (const u of STATES) got[u] = await w.probe(u, roundId);
    assert.deepEqual(got, {
      'op-none': ['subscription_inactive', 'subscription_inactive'],
      'op-pending': ['subscription_inactive', 'subscription_inactive'],
      'op-rejected': ['subscription_inactive', 'subscription_inactive'],
      'op-active': ['passed', 'passed'],
      'op-expired': ['subscription_inactive', 'subscription_inactive'],
      'op-suspended': ['subscription_suspended', 'subscription_suspended'],
      'op-removed': ['account_disabled', 'account_disabled'],
    });
    // The main admin: not on the allowlist, no subscription, gate on: never gated.
    assert.deepEqual(await w.probe(ADMIN, roundId, 'main_admin'), ['passed', 'passed']);
    // No role is checked as an operator: the main admin's id without its role is refused as a removed account.
    assert.equal(await w.create(ADMIN, undefined).then(() => 'created', codeOf), 'account_disabled');
  });

  pgTest('the way back: approving the pending payment, renewing after expiry and reinstating each let the operator pass again', async () => {
    const f = await fresh();
    const { w, roundId } = await matrixWorld(f);
    await w.gate(true);
    const pendingId = String((await f.pool.query(`SELECT id FROM physical_subscription_payments WHERE user_id = 'op-pending' AND status = 'pending'`)).rows[0]?.['id']);
    await w.approve(pendingId);
    await w.activate('op-expired');
    await w.reinstate('op-suspended');
    for (const u of ['op-pending', 'op-expired', 'op-suspended']) assert.deepEqual(await w.probe(u, roundId), ['passed', 'passed'], u);
    // Gate off again: the operator without a subscription passes; a fresh suspension still refuses.
    await w.gate(false);
    assert.deepEqual(await w.probe('op-none', roundId), ['passed', 'passed']);
    await w.suspend('op-active');
    assert.deepEqual(await w.probe('op-active', roundId), ['subscription_suspended', 'subscription_suspended']);
  });

  for (const how of ['suspension', 'expiry'] as const) {
    pgTest(`a round created before the ${how} starts, draws, pauses, resumes, is won and settled; new sales are refused, replays answer`, async () => {
      const f = await fresh();
      await useGameFixture(f, { auditSecret: SECRET });
      const w = await world(f);
      await w.subs.changePlan({ actorId: ADMIN, code: '7d', priceSantim: 10_000, active: true, expectedVersion: 1 });
      await w.cartelas.registerList({ actorId: ADMIN, list: '1-30' });
      await w.add('op-1');
      await w.activate('op-1');
      await w.gate(true);
      const round = await w.create('op-1');
      const first = req();
      const sold = await w.sell(round.id, 'op-1', 'operator', first);
      await w.sell(round.id, 'op-1');

      if (how === 'suspension') await w.suspend('op-1');
      else await w.expire('op-1');
      const refused = how === 'suspension' ? 'subscription_suspended' : 'subscription_inactive';

      assert.equal(await w.sell(round.id, 'op-1').then(() => 'sold', codeOf), refused, 'a new sale');
      assert.equal(await w.create('op-1').then(() => 'created', codeOf), refused, 'a new round');
      const replay = await w.sales.sell({ actorId: 'op-1', role: 'operator', roundId: round.id, cartela: 1, playerLabel: PLAYER, clientRequestId: first });
      assert.equal(replay.replayed, true, 'the replay of a sale made before');
      assert.equal(replay.sale.id, sold.sale.id);
      // Registering cartelas into the deck is not gated.
      await w.cartelas.registerList({ actorId: 'op-1', list: '31-35' });

      let r = await w.rounds.start({ roundId: round.id, actorId: 'op-1' });
      assert.equal(r.state, 'drawing');
      for (let i = 0; i < 3; i++) await w.draws.drawNext({ roundId: round.id, actorId: 'op-1', expectedDrawCount: i });
      assert.equal((await w.rounds.pause({ roundId: round.id, actorId: 'op-1' })).state, 'paused');
      assert.equal((await w.rounds.resume({ roundId: round.id, actorId: 'op-1' })).state, 'drawing');
      await w.draws.drawNext({ roundId: round.id, actorId: 'op-1', expectedDrawCount: 3 });
      // W1c: the draws go on until one completes a sold card; the detecting draw is not gated either (D5).
      let count = 4;
      for (let d = null as Awaited<ReturnType<typeof w.draws.drawNext>> | null; d === null || d.win === null; count += 1) {
        d = await w.draws.drawNext({ roundId: round.id, actorId: 'op-1', expectedDrawCount: count });
      }
      assert.equal((await w.rounds.get(round.id))?.state, 'win_pending');
      r = await confirmWinForTest(f, { auditSecret: SECRET, roundId: round.id }); // W2: the main admin's confirmation (0016)
      assert.equal(r.state, 'won');
      await payPayoutsForTest(f, { auditSecret: SECRET, roundId: round.id }); // P5-H: 0019 settles only with every payout paid
      r = await w.rounds.settle({ roundId: round.id, actorId: 'system' });
      assert.equal(r.state, 'settled');
      assert.equal(await w.n(`SELECT count(*)::int AS n FROM physical_sales WHERE round_id = $1`, [round.id]), 2);
    });
  }

  pgTest('race: a sale holding its share locks makes a suspension wait; the sale commits first, the next sale is refused', async () => {
    const f = await fresh();
    await useGameFixture(f, { auditSecret: SECRET });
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
      const ws = await world(f, { entitlement: slow, pool: other });
      await w.subs.changePlan({ actorId: ADMIN, code: '7d', priceSantim: 10_000, active: true, expectedVersion: 1 });
      await w.cartelas.registerList({ actorId: ADMIN, list: '1-30' });
      await w.add('op-1');
      await w.activate('op-1');
      const round = await w.create(ADMIN, 'main_admin');
      const sale = ws.sell(round.id, 'op-1');
      await held.p;
      const suspension = w.suspend('op-1');
      assert.equal(await settledWithin(suspension, 400), false, 'the suspension waits for the sale');
      release.open();
      const s = await sale;
      await suspension;
      const seq = async (action: string) => Number((await f.pool.query(`SELECT max(seq)::int AS n FROM physical_audit WHERE action = $1`, [action])).rows[0]?.['n']);
      assert.ok((await seq('sale.created')) < (await seq('subscription.suspended')), 'the sale is before the suspension in the audit chain');
      assert.equal(s.replayed, false);
      assert.equal(await w.sell(round.id, 'op-1').then(() => 'sold', codeOf), 'subscription_suspended');
    } finally {
      release.open();
      await other.end();
    }
  });

  // A change held open (written, not committed) while a sale or a creation starts: the sale or creation waits on its share lock
  // and then decides on the committed change.
  async function heldChange(f: FreshSchema, change: (w: Awaited<ReturnType<typeof world>>, tx: Parameters<Parameters<UnitOfWork['run']>[0]>[0]) => Promise<void>,
    act: (w: Awaited<ReturnType<typeof world>>, roundId: string) => Promise<unknown>, setup: (w: Awaited<ReturnType<typeof world>>) => Promise<void>) {
    await useGameFixture(f, { auditSecret: SECRET });
    const w = await world(f);
    const other = f.makePool(2);
    const held = latch();
    const release = latch();
    try {
      await w.subs.changePlan({ actorId: ADMIN, code: '7d', priceSantim: 10_000, active: true, expectedVersion: 1 });
      await w.cartelas.registerList({ actorId: ADMIN, list: '1-30' });
      await w.add('op-1');
      await setup(w);
      const round = await w.create(ADMIN, 'main_admin');
      const writer = new UnitOfWork({ pool: other, auditSecret: SECRET }).run(async (tx) => {
        await change(w, tx);
        held.open();
        await release.p;
      });
      await held.p;
      const result = act(w, round.id).then(() => 'passed', codeOf);
      assert.equal(await settledWithin(result, 400), false, 'it waits for the uncommitted change');
      release.open();
      await writer;
      return await result;
    } finally {
      release.open();
      await other.end();
    }
  }

  pgTest('race: a suspension not yet committed makes a sale wait; the sale then sees it and is refused', async () => {
    const f = await fresh();
    const got = await heldChange(f, async (_w, tx) => {
      const v = Number((await tx.query(`SELECT version FROM physical_operator_subscriptions WHERE user_id = 'op-1'`)).rows[0]?.['version']);
      assert.ok(await new PostgresSubscriptionRepository(tx).suspend('op-1', 'race', ADMIN, v));
      await tx.audit.append({ actorId: ADMIN, action: 'subscription.suspended', payload: { userId: 'op-1' } });
    }, (w, roundId) => w.sell(roundId, 'op-1'), (w) => w.activate('op-1'));
    assert.equal(got, 'subscription_suspended');
  });

  pgTest('race: a removal from the allowlist not yet committed makes a creation wait; it is then refused as account_disabled', async () => {
    const f = await fresh();
    const got = await heldChange(f, async (_w, tx) => {
      assert.ok(await new PostgresOperatorRepository(tx).remove('op-1', ADMIN));
      await tx.audit.append({ actorId: ADMIN, action: 'operator.removed', payload: { userId: 'op-1' } });
    }, (w) => w.create('op-1'), async () => {});
    assert.equal(got, 'account_disabled');
  });

  pgTest('race: turning the gate on, not yet committed, makes a sale wait; it is then refused for an operator without a subscription', async () => {
    const f = await fresh();
    const got = await heldChange(f, async (_w, tx) => {
      await tx.query('UPDATE physical_subscription_config SET gate_enabled = true, version = version + 1, updated_by = $1', [ADMIN]);
      await tx.audit.append({ actorId: ADMIN, action: 'subscription.gate.changed', payload: { enabled: true } });
    }, (w, roundId) => w.sell(roundId, 'op-1'), async () => {});
    assert.equal(got, 'subscription_inactive');
  });
});
