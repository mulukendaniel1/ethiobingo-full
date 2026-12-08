// B1: the new-business check inside RoundService.create and SaleService.sell (src/services/newBusiness.ts), with stub transactions.
// The check runs first in the transaction (create) or right after the replay lookup (sell), before any write or audit; a refusal is
// a NewBusinessRefusedError that the HTTP layer answers with 403 and its code. The real reader and locks: test/pg.newBusiness.test.ts.
import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import type { Tx } from '../src/db/unitOfWork.ts';
import type { RoundView } from '../src/db/roundRepository.ts';
import type { SaleStore } from '../src/db/salesRepository.ts';
import { errorResponse } from '../src/http/errors.ts';
import { NewBusinessRefusedError, enforceNewBusiness } from '../src/services/newBusiness.ts';
import { RoundService } from '../src/services/roundService.ts';
import { SaleService } from '../src/services/saleService.ts';
import { fixedEntitlement } from './helpers/entitlement.ts';

const NOW = new Date('2026-12-04T09:00:00.000Z');
const EXPIRED = { endsAt: new Date(NOW.getTime() - 1000), suspended: false };
const SUSPENDED = { endsAt: new Date(NOW.getTime() + 86_400_000), suspended: true };
const REFUSALS = [
  ['account_disabled', { onAllowlist: false }],
  ['subscription_suspended', { subscription: SUSPENDED }],
  ['subscription_inactive', { gateEnabled: true, subscription: EXPIRED, now: NOW }],
] as const;

// A transaction that records every statement and audit append, and answers every SELECT with no rows.
function stubRunner() {
  const log: string[] = [];
  const tx = {
    query: async (text: string) => {
      log.push(text.trim().split(/\s+/).slice(0, 3).join(' '));
      return { rows: [], rowCount: 0 };
    },
    audit: { append: async () => { log.push('audit'); return { seq: 1 }; } },
  } as unknown as Tx;
  return { log, runner: { run: <T>(fn: (t: Tx) => Promise<T>) => fn(tx) } };
}

const refusedWith = (code: string) => (err: unknown) => err instanceof NewBusinessRefusedError && err.code === code;

describe('enforceNewBusiness', () => {
  test('the main admin passes without a read', async () => {
    const read = fixedEntitlement({ onAllowlist: false, gateEnabled: true, subscription: SUSPENDED });
    await enforceNewBusiness(read, { query: async () => ({ rows: [] }) } as never, 'boss', 'main_admin');
    assert.deepEqual(read.calls, []);
  });

  test('no role, or a value that is not a role, is checked as an operator: never let through by saying nothing', async () => {
    for (const role of [undefined, null, '', 'MAIN_ADMIN', 'admin', 42]) {
      const read = fixedEntitlement({ onAllowlist: false });
      await assert.rejects(enforceNewBusiness(read, {} as never, 'op-1', role), refusedWith('account_disabled'), String(role));
      assert.deepEqual(read.calls, ['op-1']);
    }
  });

  test('each refusal has its own code; HTTP answers 403 with that code and a fixed message, never 401', async () => {
    for (const [code, facts] of REFUSALS) {
      const err = await enforceNewBusiness(fixedEntitlement(facts), {} as never, 'op-1', 'operator').then(() => null, (e: unknown) => e);
      assert.ok(refusedWith(code)(err), code);
      const r = errorResponse(err, { error() {} });
      assert.equal(r.status, 403, code);
      const body = (await r.json()) as Record<string, unknown>;
      assert.deepEqual(Object.keys(body).sort(), ['code', 'error']);
      assert.equal(body['code'], code);
      assert.doesNotMatch(String(body['error']), /op-1/);
    }
  });

  test('an allowed operator passes: gate off with an expired subscription, gate on with an active one', async () => {
    await enforceNewBusiness(fixedEntitlement({ gateEnabled: false, subscription: EXPIRED, now: NOW }), {} as never, 'op-1', 'operator');
    await enforceNewBusiness(fixedEntitlement({ gateEnabled: true, subscription: { endsAt: new Date(NOW.getTime() + 1000), suspended: false }, now: NOW }), {} as never, 'op-1', 'operator');
  });
});

describe('RoundService.create', () => {
  const service = (entitlement: ReturnType<typeof fixedEntitlement>, runner: ReturnType<typeof stubRunner>['runner']) =>
    new RoundService({ entitlement, uow: runner, db: {} as never, commission: { approvedOperatorBp: async () => 1500 }, decks: { lockActive: async () => 1 } as never });

  test('every refusal: checked first, nothing else is read, locked, written or audited', async () => {
    for (const [code, facts] of REFUSALS) {
      const { log, runner } = stubRunner();
      const read = fixedEntitlement(facts);
      await assert.rejects(service(read, runner).create({ actorId: 'op-1', drawMode: 'manual-server', role: 'operator' }), refusedWith(code));
      assert.deepEqual(read.calls, ['op-1']);
      assert.deepEqual(log, [], code);
    }
  });

  test('a main admin is never read and goes on to the creation', async () => {
    const { log, runner } = stubRunner();
    const read = fixedEntitlement({ onAllowlist: false, subscription: SUSPENDED });
    await service(read, runner).create({ actorId: 'boss', drawMode: 'manual-server', role: 'main_admin' }).catch(() => {});
    assert.deepEqual(read.calls, []);
    assert.ok(log.length > 0, 'the creation went on past the check');
  });
});

describe('SaleService.sell', () => {
  const ROUND = { id: 'r-1', state: 'selling', deckId: 1, playerLimit: 20, priceSantim: 1000 } as unknown as RoundView;
  const CMD = { actorId: 'op-1', roundId: 'r-1', cartela: 5, playerLabel: 'Abebe', clientRequestId: 'req-12345678' };
  function service(entitlement: ReturnType<typeof fixedEntitlement>, calls: string[]) {
    const sales = {
      findByRequestId: async () => { calls.push('replay lookup'); return null; },
      insertSale: async () => { calls.push('insert'); throw new Error('not reached'); },
      findActiveByCartela: async () => null,
      hasPlayer: async () => false,
      distinctPlayers: async () => 0,
    } as unknown as SaleStore;
    return new SaleService({
      entitlement,
      uow: stubRunner().runner,
      db: {} as never,
      sales: () => sales,
      rounds: () => ({ lockById: async () => { calls.push('round lock'); return ROUND; }, findById: async () => ROUND }),
      cartelas: () => ({ isRegistered: async () => { calls.push('registered?'); return false; } }),
    });
  }

  test('every refusal: after the round lock and the replay lookup, before any sale check, insert or audit', async () => {
    for (const [code, facts] of REFUSALS) {
      const calls: string[] = [];
      await assert.rejects(service(fixedEntitlement(facts), calls).sell({ ...CMD, role: 'operator' }), refusedWith(code));
      assert.deepEqual(calls, ['round lock', 'replay lookup'], code);
    }
  });

  test('a main admin is never read and goes on to the sale checks', async () => {
    const calls: string[] = [];
    const read = fixedEntitlement({ onAllowlist: false, subscription: SUSPENDED });
    await service(read, calls).sell({ ...CMD, actorId: 'boss', role: 'main_admin' }).catch(() => {});
    assert.deepEqual(read.calls, []);
    assert.deepEqual(calls, ['round lock', 'replay lookup', 'registered?']);
  });
});
