// RecoveryService unit tests (src/services/recoveryService.ts) with a scripted snapshot, history source, validator and round service.
// No PostgreSQL. The real transactions, the validator on real histories, the row lock against draws and the retry on a held lock are
// test/pg.recovery.test.ts.
import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { TxDatabaseError } from '../src/db/unitOfWork.ts';
import type { SqlPool, SqlQueryable } from '../src/db/pgTypes.ts';
import type { HistoryCheck, RoundHistory } from '../src/domain/roundHistory.ts';
import { RECOVERY_ATTEMPTS, RecoveryDamageError, RecoveryError, RecoveryService, type HistorySource } from '../src/services/recoveryService.ts';
import type { RecoverPauseResult, RecoveryHistoryCheck } from '../src/services/roundService.ts';

// A history with only what RecoveryService looks at: the round id and state, and the draws (counted).
const hist = (id: string, state: string, draws = 0): RoundHistory => ({
  round: { id, state } as RoundHistory['round'],
  transitions: [],
  draws: Array.from({ length: draws }, (_, i) => ({ id: `${id}-d${i + 1}`, seq: i + 1, ball: i + 1, source: 'server', drawnBy: 'op-1' })),
  audits: [],
  order: null,
});
const busy = (code: string) => new TxDatabaseError({ code, severity: 'ERROR', schema: null, table: null, column: null, dataType: null, constraint: null }, 'busy');
const POOL = {} as SqlPool;

function harness(o: {
  batches: RoundHistory[][];
  underLock?: Record<string, RoundHistory | null>; // what readRound returns inside the recovery transaction (default: the snapshot one)
  damaged?: Record<string, Exclude<HistoryCheck, { ok: true }>>;
  validate?: (h: RoundHistory) => HistoryCheck;
  recover?: (roundId: string, check: RecoveryHistoryCheck, attempt: number) => Promise<RecoverPauseResult>;
}) {
  const events: string[] = [];
  const logs: string[] = [];
  const snapshotQ: SqlQueryable = { query: async () => ({ rows: [], rowCount: 0 }) };
  const txQ: SqlQueryable = { query: async () => ({ rows: [], rowCount: 0 }) };
  const all = o.batches.flat();
  const history = (db: SqlQueryable): HistorySource => ({
    async *batches(size) {
      events.push(`batches(${size}) on ${db === snapshotQ ? 'snapshot' : 'other'}`);
      for (const b of o.batches) yield b;
    },
    async readRound(id) {
      events.push(`readRound(${id}) on ${db === txQ ? 'tx' : 'other'}`);
      return o.underLock && id in o.underLock ? o.underLock[id]! : (all.find((h) => h.round.id === id) ?? null);
    },
  });
  const attempts = new Map<string, number>();
  const sleeps: number[] = [];
  const svc = new RecoveryService({
    pool: POOL,
    logger: { info: (m, f) => void logs.push(`info ${m} ${JSON.stringify(f)}`), warn: (m, f) => void logs.push(`warn ${m} ${JSON.stringify(f)}`) },
    snapshot: async (pool, fn) => {
      assert.equal(pool, POOL);
      events.push('snapshot begin');
      try {
        return await fn(snapshotQ);
      } finally {
        events.push('snapshot end');
      }
    },
    history,
    validate: o.validate ?? ((h) => o.damaged?.[h.round.id] ?? { ok: true }),
    sleep: async (ms) => void sleeps.push(ms),
    rounds: {
      recoverPause: async ({ roundId, checkHistory }) => {
        const n = (attempts.get(roundId) ?? 0) + 1;
        attempts.set(roundId, n);
        events.push(`recoverPause(${roundId}) #${n}`);
        if (o.recover) return o.recover(roundId, (_db, id) => checkHistory(txQ, id), n);
        const { drawCount } = await checkHistory(txQ, roundId);
        return { outcome: 'recovered', round: {} as never, drawCount };
      },
    },
  });
  return { svc, events, logs, attempts, sleeps };
}

const DAMAGE = { ok: false, code: 'order_mismatch', at: 'draw', index: 2 } as const;

describe('RecoveryService (unit)', () => {
  test('validates every round in ONE snapshot, then recovers each drawing round on its own, after the snapshot ended', async () => {
    const h = harness({ batches: [[hist('r1', 'settled'), hist('r2', 'cancelled', 4)], [hist('r3', 'won', 9), hist('r4', 'drawing', 5)]] });
    const report = await h.svc.run();
    assert.deepEqual(report, { roundsValidated: 4, recovered: ['r4'], skipped: [] });
    assert.deepEqual(h.events, ['snapshot begin', 'batches(100) on snapshot', 'snapshot end', 'recoverPause(r4) #1', 'readRound(r4) on tx']);
    assert.ok(h.logs.some((l) => l === 'info round recovered after a restart {"roundId":"r4","drawCount":5}'));
  });

  test('several drawing rounds (whatever the live-round index allows) are recovered in snapshot order; none at all is a no-op', async () => {
    const h = harness({ batches: [[hist('a', 'drawing', 1), hist('b', 'paused')], [hist('c', 'drawing', 0)]] });
    assert.deepEqual((await h.svc.run()).recovered, ['a', 'c']);
    const none = harness({ batches: [[hist('x', 'paused', 3), hist('y', 'selling'), hist('z', 'won', 20)]] });
    assert.deepEqual(await none.svc.run(), { roundsValidated: 3, recovered: [], skipped: [] });
    assert.ok(!none.events.some((e) => e.startsWith('recoverPause')), 'paused, selling and won rounds are left unchanged');
    const empty = harness({ batches: [] });
    assert.deepEqual(await empty.svc.run(), { roundsValidated: 0, recovered: [], skipped: [] });
  });

  test('a damaged round anywhere stops recovery before ANY write: RecoveryDamageError with code and position only', async () => {
    const h = harness({ batches: [[hist('r1', 'drawing', 2)], [hist('r2', 'settled', 30)]], damaged: { r2: DAMAGE } });
    const e = await h.svc.run().then(() => null, (x: unknown) => x);
    assert.ok(e instanceof RecoveryDamageError);
    assert.deepEqual([e.roundId, e.code, e.at, e.index], ['r2', 'order_mismatch', 'draw', 2]);
    assert.equal(e.message, 'draw history of round r2 is damaged: order_mismatch at draw 2');
    assert.ok(!h.events.some((x) => x.startsWith('recoverPause')), 'the drawing round r1 was not touched');
  });

  test('the history is checked AGAIN under the lock: damage that appeared after the snapshot stops recovery', async () => {
    const locked = hist('r1', 'drawing', 2);
    const h = harness({ batches: [[hist('r1', 'drawing', 2)]], underLock: { r1: locked }, validate: (x) => (x === locked ? DAMAGE : { ok: true }) });
    const e = await h.svc.run().then(() => null, (x: unknown) => x);
    assert.ok(e instanceof RecoveryDamageError && e.roundId === 'r1');
    assert.deepEqual(h.events.slice(-2), ['recoverPause(r1) #1', 'readRound(r1) on tx']);
    assert.equal(h.attempts.get('r1'), 1, 'damage is not retried');
  });

  test('the draw count comes from the history read under the lock (a draw after the snapshot is counted)', async () => {
    const h = harness({ batches: [[hist('r1', 'drawing', 3)]], underLock: { r1: hist('r1', 'drawing', 4) } });
    await h.svc.run();
    assert.ok(h.logs.some((l) => l.includes('"drawCount":4')));
  });

  test('a round that vanished under the lock is an error, not a silent skip', async () => {
    const h = harness({ batches: [[hist('r1', 'drawing', 1)]], underLock: { r1: null } });
    await assert.rejects(h.svc.run(), (e: unknown) => e instanceof RecoveryError && /could not be read/.test((e as Error).message));
  });

  test('no longer drawing when locked: skipped and reported, not an error', async () => {
    const h = harness({ batches: [[hist('r1', 'drawing', 1)]], recover: async () => ({ outcome: 'not_drawing', state: 'paused' }) });
    assert.deepEqual(await h.svc.run(), { roundsValidated: 1, recovered: [], skipped: [{ roundId: 'r1', state: 'paused' }] });
    assert.ok(h.logs.some((l) => l.startsWith('info round not recovered: no longer drawing')));
  });

  test(`a busy database (40001, 40P01, 55P03) is retried, at most ${RECOVERY_ATTEMPTS} attempts, with a growing pause`, async () => {
    for (const code of ['40001', '40P01', '55P03']) {
      const h = harness({
        batches: [[hist('r1', 'drawing', 1)]],
        recover: async (_id, _c, n) => {
          if (n < 3) throw busy(code);
          return { outcome: 'recovered', round: {} as never, drawCount: 1 };
        },
      });
      assert.deepEqual((await h.svc.run()).recovered, ['r1'], code);
      assert.equal(h.attempts.get('r1'), 3);
      assert.deepEqual(h.sleeps, [200, 400]);
      assert.equal(h.logs.filter((l) => l.startsWith('warn round recovery retried')).length, 2);
      assert.ok(h.logs.some((l) => l.includes(`"sqlState":"${code}"`)));
    }
    const always = harness({ batches: [[hist('r1', 'drawing', 1)]], recover: async () => { throw busy('55P03'); } });
    const e = await always.svc.run().then(() => null, (x: unknown) => x);
    assert.ok(e instanceof TxDatabaseError && e.code === '55P03', 'the last busy error is thrown');
    assert.equal(always.attempts.get('r1'), RECOVERY_ATTEMPTS);
  });

  test('any other failure is not retried: a damaged history, a constraint error, an unknown error stop recovery at once', async () => {
    for (const err of [new RecoveryDamageError('r1', DAMAGE), busy('23514'), new Error('boom')]) {
      const h = harness({ batches: [[hist('r1', 'drawing', 1), hist('r2', 'drawing', 1)]], recover: async () => { throw err; } });
      await assert.rejects(h.svc.run(), (e: unknown) => e === err);
      assert.equal(h.attempts.get('r1'), 1);
      assert.equal(h.attempts.get('r2'), undefined, 'the next round is not attempted');
      assert.deepEqual(h.sleeps, []);
    }
  });
});
