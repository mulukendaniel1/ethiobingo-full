// B2: SubscriptionService.setGate with a stub transaction (the real tables and 0011's commit check: test/pg.gate.test.ts). The input
// is checked before anything is read; then the gate row is locked FOR UPDATE before the UPDATE and the audit record; a stale
// expectedVersion or a request for the value the gate already has writes and audits nothing. HTTP: 409 and 400.
import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import type { Tx } from '../src/db/unitOfWork.ts';
import { errorResponse } from '../src/http/errors.ts';
import { GATE_CHANGED_ACTION, SubscriptionService, SubscriptionServiceError, gateInputOf } from '../src/services/subscriptionService.ts';

const AT = new Date('2026-12-04T09:00:00.000Z');

// A transaction over one gate row: records every statement (its first words) and every audit append.
function stub(gate: { enabled: boolean; version: number }, opts: { updateMisses?: boolean } = {}) {
  const log: string[] = [];
  const audits: { actorId: string; action: string; payload: unknown }[] = [];
  const tx = {
    query: async (text: string, params: unknown[] = []) => {
      const sql = text.replace(/\s+/g, ' ').trim();
      if (sql.startsWith('SELECT gate_enabled')) {
        log.push(sql.endsWith('FOR UPDATE') ? 'gate FOR UPDATE' : 'gate');
        return { rows: [{ gate_enabled: gate.enabled, version: gate.version, updated_by: 'system:migration', updated_at: AT }], rowCount: 1 };
      }
      if (sql.startsWith('UPDATE physical_subscription_config')) {
        log.push('update');
        if (opts.updateMisses) return { rows: [], rowCount: 0 };
        return { rows: [{ gate_enabled: params[0], version: gate.version + 1, updated_by: params[1], updated_at: AT }], rowCount: 1 };
      }
      log.push(sql.split(' ').slice(0, 3).join(' '));
      return { rows: [], rowCount: 0 };
    },
    audit: { append: async (r: { actorId: string; action: string; payload: unknown }) => { log.push('audit'); audits.push(r); return { seq: 1 }; } },
  } as unknown as Tx;
  let runs = 0;
  const service = new SubscriptionService({ uow: { run: <T>(fn: (t: Tx) => Promise<T>) => { runs += 1; return fn(tx); } }, pool: {} as never });
  return { log, audits, service, runs: () => runs };
}

const codeOf = (err: unknown) => (err instanceof SubscriptionServiceError ? [err.code, err.reason] : [String(err)]);

describe('SubscriptionService.setGate', () => {
  test('gateInputOf takes exactly true or false', () => {
    assert.equal(gateInputOf(true), true);
    assert.equal(gateInputOf(false), false);
    for (const v of ['true', 'false', 1, 0, null, undefined, {}, []]) assert.throws(() => gateInputOf(v), (e) => codeOf(e)[0] === 'invalid_input', String(v));
  });

  test('bad input (enabled, expectedVersion, actor) is refused before any transaction', async () => {
    for (const cmd of [
      { actorId: 'boss', enabled: 'true', expectedVersion: 1 },
      { actorId: 'boss', enabled: true, expectedVersion: 0 },
      { actorId: 'boss', enabled: true, expectedVersion: '1' },
      { actorId: 'boss', enabled: true, expectedVersion: 1.5 },
      { actorId: 'bad actor!', enabled: true, expectedVersion: 1 },
    ]) {
      const s = stub({ enabled: false, version: 1 });
      await assert.rejects(s.service.setGate(cmd), SubscriptionServiceError, JSON.stringify(cmd));
      assert.equal(s.runs(), 0);
      assert.deepEqual(s.log, []);
    }
  });

  test('a change: the row locked FOR UPDATE, then the update, then one subscription.gate.changed record { enabled, previous, version }', async () => {
    for (const [from, to] of [[false, true], [true, false]] as const) {
      const s = stub({ enabled: from, version: 4 });
      const saved = await s.service.setGate({ actorId: 'boss', enabled: to, expectedVersion: 4 });
      assert.deepEqual(saved, { enabled: to, version: 5, updatedBy: 'boss', updatedAt: AT.toISOString() });
      assert.deepEqual(s.log, ['gate FOR UPDATE', 'update', 'audit']);
      assert.deepEqual(s.audits, [{ actorId: 'boss', action: GATE_CHANGED_ACTION, payload: { enabled: to, previous: from, version: 5 } }]);
      assert.equal(GATE_CHANGED_ACTION, 'subscription.gate.changed');
    }
  });

  test('a stale expectedVersion: version_conflict (409); nothing updated or audited', async () => {
    const s = stub({ enabled: false, version: 3 });
    const err = await s.service.setGate({ actorId: 'boss', enabled: true, expectedVersion: 2 }).then(() => null, (e: unknown) => e);
    assert.deepEqual(codeOf(err), ['version_conflict', undefined]);
    assert.deepEqual(s.log, ['gate FOR UPDATE']);
    assert.equal(errorResponse(err, { error() {} }).status, 409);
  });

  test('the value the gate already has: invalid_input unchanged (400); no update and no misleading record', async () => {
    for (const v of [true, false]) {
      const s = stub({ enabled: v, version: 2 });
      const err = await s.service.setGate({ actorId: 'boss', enabled: v, expectedVersion: 2 }).then(() => null, (e: unknown) => e);
      assert.deepEqual(codeOf(err), ['invalid_input', 'unchanged']);
      assert.deepEqual(s.log, ['gate FOR UPDATE']);
      assert.deepEqual(s.audits, []);
      assert.equal(errorResponse(err, { error() {} }).status, 400);
    }
  });

  test('the update finds the version moved: version_conflict, no audit record', async () => {
    const s = stub({ enabled: false, version: 1 }, { updateMisses: true });
    const err = await s.service.setGate({ actorId: 'boss', enabled: true, expectedVersion: 1 }).then(() => null, (e: unknown) => e);
    assert.deepEqual(codeOf(err), ['version_conflict', undefined]);
    assert.deepEqual(s.log, ['gate FOR UPDATE', 'update']);
    assert.deepEqual(s.audits, []);
  });
});
