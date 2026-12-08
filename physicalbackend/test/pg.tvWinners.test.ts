// P5-I: the TV winner display against a real PostgreSQL test database (throw-away pt_ schemas only). The game.snapshot that every
// TV stream starts with (and every reconnect that is too old for the replay buffer) names winners only while the live round is won,
// and only the cartelas of the confirmed wins (physical_wins, written by the main admin's confirmation alone): never while the
// win is pending, never after a rejection, and not once the round is closed (a settled round is not live).
import { describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { ENTITLED } from './helpers/entitlement.ts';
import { UnitOfWork } from '../src/db/unitOfWork.ts';
import type { SqlPool } from '../src/db/pgTypes.ts';
import { PostgresEventReader } from '../src/db/eventReader.ts';
import { buildSnapshot, projectForTv, type AnyGameEvent } from '../src/realtime/events.ts';
import { RoundService, type ApprovedCommissionSource } from '../src/services/roundService.ts';
import { PaymentService } from '../src/services/paymentService.ts';
import { WinDecisionService } from '../src/services/winDecisionService.ts';
import { TestDb, pgConfigured, pgTest, type FreshSchema } from './helpers/pgTestDb.ts';
import { useGameFixture } from './helpers/gameFixture.ts';
import { selectingBeforeStart } from './helpers/patternFixture.ts';
import { drawUntilWin, sellForWin } from './helpers/winPending.ts';
import { confirmWinForTest } from './helpers/winDecision.ts';
import { payPayoutsForTest } from './helpers/payPayouts.ts';

const SECRET = randomBytes(36).toString('base64url');
let db: TestDb;

const fresh = async (): Promise<FreshSchema> => {
  const f = await db.fresh({ poolMax: 2 });
  await useGameFixture(f, { auditSecret: SECRET });
  return f;
};
const uow = (pool: SqlPool) => new UnitOfWork({ pool, auditSecret: SECRET });
const approved: ApprovedCommissionSource = { approvedOperatorBp: async () => 1500 };
const rounds = (pool: SqlPool) => selectingBeforeStart(new RoundService({ entitlement: ENTITLED, uow: uow(pool), db: pool, sales: { countActiveSales: async () => 1 }, commission: approved }), pool, SECRET);

/** The TV's first message, as the hub builds it: the live snapshot, then the TV projection. */
async function tvSnapshot(pool: SqlPool) {
  const data = buildSnapshot(await new PostgresEventReader(pool).liveSnapshot());
  const tv = projectForTv({ id: 1, type: 'game.snapshot', at: '2026-12-08T00:00:00.000Z', data } as AnyGameEvent);
  return tv?.data as { round: { roundId: string; state: string } | null; winners?: number[]; winnerPatterns?: string[][] };
}

/** A round at win_pending: cartelas 1 and 2 sold, drawn until the detection. */
async function pendingRound(f: FreshSchema): Promise<string> {
  const r = await rounds(f.pool).create({ actorId: 'op-1', drawMode: 'auto' });
  await sellForWin(f, { auditSecret: SECRET, roundId: r.id, cartela: 1 });
  await sellForWin(f, { auditSecret: SECRET, roundId: r.id, cartela: 2 });
  await rounds(f.pool).start({ roundId: r.id, actorId: 'op-1' });
  await drawUntilWin(f, { auditSecret: SECRET, roundId: r.id });
  return r.id;
}

describe('P5-I: winners in the TV snapshot (real PostgreSQL)', () => {
  before(async () => {
    if (pgConfigured) db = await TestDb.open();
  });
  after(async () => {
    await db?.close();
  });

  pgTest('pending: no winners; confirmed: exactly the confirmed cartelas; closed: no live round, no winners', async () => {
    const f = await fresh();
    const id = await pendingRound(f);
    const pending = await tvSnapshot(f.pool);
    assert.equal(pending.round?.state, 'win_pending');
    assert.ok(!('winners' in pending), 'a pending claim is never a winner');

    await confirmWinForTest(f, { auditSecret: SECRET, roundId: id });
    const confirmed = (await f.pool.query(`SELECT cartela_number FROM physical_wins WHERE round_id = $1 ORDER BY cartela_number`, [id])).rows.map((r) => Number(r['cartela_number']));
    assert.ok(confirmed.length >= 1);
    const won = await tvSnapshot(f.pool);
    assert.equal(won.round?.state, 'won');
    assert.deepEqual(won.winners, confirmed, 'the confirmed wins, ascending: a reconnect shows the same winners');
    // Owner decision D1 (2026-12-08): and each winner's winning patterns, as stored with the confirmed win.
    const stored = (await f.pool.query(`SELECT patterns FROM physical_wins WHERE round_id = $1 ORDER BY cartela_number`, [id])).rows.map((r) => r['patterns'] as string[]);
    assert.deepEqual(won.winnerPatterns, stored);
    assert.ok(stored.every((p) => p.length >= 1));
    assert.deepEqual(Object.keys(won).sort(), ['drawnNumbers', 'lastNumber', 'round', 'winnerPatterns', 'winners'], 'numbers and patterns only: no player, seller or amount');

    await payPayoutsForTest(f, { auditSecret: SECRET, roundId: id });
    await new PaymentService({ uow: uow(f.pool), db: f.pool }).close({ actorId: 'admin-1', roundId: id });
    const closed = await tvSnapshot(f.pool);
    assert.equal(closed.round, null, 'a settled round is not live');
    assert.ok(!('winners' in closed));
    await f.pool.end();
  });

  pgTest('rejected: the round is cancelled, nothing is live, no winners, and no wins were written', async () => {
    const f = await fresh();
    const id = await pendingRound(f);
    await new WinDecisionService({ uow: uow(f.pool), db: f.pool }).reject({ actorId: 'admin-1', roundId: id, reason: 'paper does not match' });
    const after = await tvSnapshot(f.pool);
    assert.equal(after.round, null);
    assert.ok(!('winners' in after));
    assert.equal(Number((await f.pool.query(`SELECT count(*)::int AS n FROM physical_wins`)).rows[0]?.['n']), 0);
    await f.pool.end();
  });
});
