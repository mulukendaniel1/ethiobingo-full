// Stage 4F Checkpoint C: DrawService against a real PostgreSQL test database (migration 0004, the real repositories and UnitOfWork).
// Proves draws end to end in every mode, all 75 balls and the 76th refused, every round state, stale and duplicate requests, the
// commitment check, privacy, the audit record and its commit-time check, rollback, database failures, concurrency on several pools,
// and the races with pause, resume, cancel, completion, start and sales. The database guards on their own are in
// test/pg.drawSchema.test.ts.
// Pools are small and closed by every test: the shared test server allows 100 connections and test files run in parallel.
import { ENTITLED } from './helpers/entitlement.ts';
import { describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { inspect } from 'node:util';
import { AuditLog } from '../src/lib/audit.ts';
import { PostgresAuditStore } from '../src/db/postgresAuditStore.ts';
import { UnitOfWork, type Tx } from '../src/db/unitOfWork.ts';
import type { SqlClient, SqlPool, SqlQueryable } from '../src/db/pgTypes.ts';
import { PostgresRoundRepository, type RoundStore } from '../src/db/roundRepository.ts';
import { CommittedOrder, PostgresCommittedOrderReader, PostgresDrawRepository, type CommittedOrderReader, type DrawStore } from '../src/db/drawRepository.ts';
import { CartelaService } from '../src/services/cartelaService.ts';
import { RoundService, type ApprovedCommissionSource, type TxRunner } from '../src/services/roundService.ts';
import { SaleRoundNotSellingError, SaleService } from '../src/services/saleService.ts';
import {
  DrawAlreadyDrawnError,
  DrawCommitmentError,
  DrawExhaustedError,
  DrawInputError,
  DrawModeError,
  DrawRefusedError,
  DrawRoundNotDrawingError,
  DrawRoundNotFoundError,
  DrawService,
  DrawServiceError,
  DrawStaleError,
  type DrawResult,
} from '../src/services/drawService.ts';
import { commitBallOrder, createBallOrder, newCommitmentSalt, type DrawMode } from '../src/domain/draw.ts';
import { formatLogLine } from '../src/lib/log.ts';
import { TestDb, pgConfigured, pgTest, type FreshSchema } from './helpers/pgTestDb.ts';
import { useGameFixture } from './helpers/gameFixture.ts';
import { selectingBeforeStart } from './helpers/patternFixture.ts';
import { drawUntilWin, sellForWin } from './helpers/winPending.ts';
import { confirmWinForTest } from './helpers/winDecision.ts'; // W2: from 0016 only the main admin's confirmation reaches won
import { payPayoutsForTest } from './helpers/payPayouts.ts'; // P5-H: from 0019 a won round settles only with every payout paid
import { PostgresMoneyRepository } from '../src/db/moneyRepository.ts';
import { WinDecisionService } from '../src/services/winDecisionService.ts';

const SECRET = randomBytes(36).toString('base64url');
let db: TestDb;

// P5-B1: every schema gets an active deck first (test/helpers/gameFixture.ts), so rounds can be created and cartelas registered.
const fresh = async (max = 2): Promise<FreshSchema> => {
  const f = await db.fresh({ poolMax: max });
  await useGameFixture(f, { auditSecret: SECRET });
  return f;
};
const uow = (pool: SqlPool) => new UnitOfWork({ pool, auditSecret: SECRET });
const approved: ApprovedCommissionSource = { approvedOperatorBp: async () => 1500 };
// Draw-only tests start rounds without sales; the sales races use the real counter (no `sales` option).
// P5-C: a round starts only with a pattern selection: the round services below save the fixture selection first
// (selectingBeforeStart, test/helpers/patternFixture.ts: one round.patterns.set record per started round).
const rounds = (pool: SqlPool) => selectingBeforeStart(new RoundService({ entitlement: ENTITLED, uow: uow(pool), db: pool, sales: { countActiveSales: async () => 1 }, commission: approved }), pool, SECRET);
const realRounds = (pool: SqlPool) => selectingBeforeStart(new RoundService({ entitlement: ENTITLED, uow: uow(pool), db: pool, commission: approved }), pool, SECRET);
const draws = (pool: SqlPool, o: Partial<ConstructorParameters<typeof DrawService>[0]> = {}) => new DrawService({ uow: uow(pool), db: pool, ...o });
const sales = (pool: SqlPool) => new SaleService({ entitlement: ENTITLED, uow: uow(pool), db: pool });
const req = () => randomBytes(8).toString('hex');
const count = async (p: SqlQueryable, sql: string, values: unknown[] = []) => Number((await p.query(sql, values)).rows[0]?.['n']);
const drawCount = (p: SqlQueryable, roundId: string) => count(p, `SELECT count(*)::int AS n FROM physical_draws WHERE round_id = $1`, [roundId]);
const auditCount = (p: SqlQueryable) => count(p, `SELECT count(*)::int AS n FROM physical_audit`);
const drawAudits = (p: SqlQueryable, roundId: string) => count(p, `SELECT count(*)::int AS n FROM physical_audit WHERE action = 'draw.number' AND round_id = $1`, [roundId]);
const verifyChain = (p: SqlPool) => new AuditLog(new PostgresAuditStore(p), SECRET).verify();

async function refusal(p: Promise<unknown>): Promise<unknown> {
  try {
    await p;
  } catch (err) {
    return err;
  }
  assert.fail('expected a refusal');
}

// TEST ONLY: the hidden order and salt, read straight from the table. No application code reads them like this.
async function secretOf(p: SqlQueryable, roundId: string): Promise<{ order: number[]; salt: string }> {
  const r = (await p.query(`SELECT array_to_string(ball_order, ',') AS t, order_salt FROM physical_rounds WHERE id = $1`, [roundId])).rows[0];
  return { order: String(r?.['t']).split(',').map(Number), salt: String(r?.['order_salt']) };
}

// A drawing round of the given mode (started without sales through the stub counter).
// W1c: `sell` sells cartela 1 first, so a win can be detected later (drawUntilWin).
async function drawingRound(f: FreshSchema, mode: DrawMode, sell = false): Promise<string> {
  const svc = rounds(f.pool);
  const r = await svc.create({ actorId: 'op-1', drawMode: mode });
  if (sell) await sellForWin(f, { auditSecret: SECRET, roundId: r.id });
  await svc.start({ roundId: r.id, actorId: 'op-1' });
  return r.id;
}

// A selling round with cartelas 1..n registered, for the sales races.
async function sellingRound(f: FreshSchema, n = 10): Promise<string> {
  await new CartelaService({ uow: uow(f.pool), db: f.pool }).registerList({ actorId: 'admin-1', list: `1-${n}` });
  return (await realRounds(f.pool).create({ actorId: 'op-1', drawMode: 'auto' })).id;
}

const roundsWith = (pool: SqlPool, store?: (q: SqlQueryable) => RoundStore) =>
  selectingBeforeStart(new RoundService({ entitlement: ENTITLED, uow: uow(pool), db: pool, sales: { countActiveSales: async () => 1 }, commission: approved, ...(store ? { store } : {}) }), pool, SECRET);
const cancel = (pool: SqlPool, roundId: string) => rounds(pool).cancel({ roundId, actorId: 'admin-1', role: 'main_admin', reason: 'test' });

// Everything that could carry the hidden order or salt out of a value.
const surfaces = (x: unknown): string[] => [String(x), JSON.stringify(x) ?? '', inspect(x, { depth: 8, showHidden: true }), formatLogLine('error', 'draw', { err: x }), x instanceof Error ? (x.stack ?? '') : ''];
function assertNoSecret(x: unknown, s: { order: number[]; salt: string }, drawn: number): void {
  const undrawn = s.order.slice(drawn);
  for (const text of surfaces(x)) {
    assert.ok(!text.includes(s.salt), `salt leaked: ${text.slice(0, 300)}`);
    assert.ok(!text.includes(s.order.join(',')) && !text.includes(s.order.join(', ')), `order leaked: ${text.slice(0, 300)}`);
    if (undrawn.length >= 3) {
      const next3 = undrawn.slice(0, 3);
      assert.ok(!text.includes(next3.join(',')) && !text.includes(next3.join(', ')), `undrawn balls leaked: ${text.slice(0, 300)}`);
    }
  }
}

// The audit seq of the first `action` record of a round, and of every draw.number record.
async function chainOf(p: SqlQueryable, roundId: string): Promise<{ draws: number[]; first: (action: string) => number | null }> {
  const rows = (await p.query(`SELECT seq, action FROM physical_audit WHERE round_id = $1 ORDER BY seq`, [roundId])).rows;
  return {
    draws: rows.filter((r) => r['action'] === 'draw.number').map((r) => Number(r['seq'])),
    first: (action) => {
      const r = rows.find((x) => x['action'] === action);
      return r ? Number(r['seq']) : null;
    },
  };
}

describe('DrawService against a real PostgreSQL test database', () => {
  before(async () => {
    if (pgConfigured) db = await TestDb.open();
  });
  after(async () => {
    await db?.close();
  });

  // ------------------------------------------------------------------ one draw

  pgTest('the first draw is the first committed ball: one row, one draw.number record with exactly {drawId, seq, ball, source}', async () => {
    const f = await fresh();
    const roundId = await drawingRound(f, 'auto');
    const s = await secretOf(f.pool, roundId);
    const before = await auditCount(f.pool);
    const r = await draws(f.pool).drawNext({ roundId, actorId: 'op-1', expectedDrawCount: 0 });
    assert.equal(r.draw.ball, s.order[0]);
    assert.deepEqual([r.draw.sequence, r.draw.source, r.draw.drawnBy, r.draw.roundId, r.drawCount, r.remaining], [1, 'server', 'op-1', roundId, 1, 74]);
    assert.deepEqual(Object.keys(r).sort(), ['auditSeq', 'draw', 'drawCount', 'remaining', 'win']);
    assert.equal(r.win, null, 'W1c: no sold card, no detection');
    assert.equal(await drawCount(f.pool, roundId), 1);
    const a = (await f.pool.query(`SELECT seq, actor_id, round_id, payload FROM physical_audit WHERE action = 'draw.number'`)).rows;
    assert.equal(a.length, 1);
    assert.equal(Number(a[0]!['seq']), r.auditSeq);
    assert.equal(a[0]!['actor_id'], 'op-1');
    assert.equal(a[0]!['round_id'], roundId);
    assert.deepEqual(JSON.parse(String(a[0]!['payload'])), { drawId: r.draw.id, seq: 1, ball: s.order[0], source: 'server' });
    assert.equal(await auditCount(f.pool), before + 1);
    assert.equal((await verifyChain(f.pool)).ok, true);
    await f.pool.end();
  });

  // ------------------------------------------------------------------ all 75 balls and the 76th

  for (const mode of ['auto', 'manual-server'] as const) {
    pgTest(`${mode}: 75 draws follow the committed order, sequence 1..75; the 76th is refused and writes nothing; history and count agree`, async () => {
      const f = await fresh();
      const roundId = await drawingRound(f, mode);
      const s = await secretOf(f.pool, roundId);
      const svc = draws(f.pool);
      const before = await auditCount(f.pool);
      for (let i = 0; i < 75; i += 1) {
        const r = await svc.drawNext({ roundId, actorId: 'op-1', expectedDrawCount: i });
        assert.equal(r.draw.ball, s.order[i], `draw ${i + 1}`);
        assert.equal(r.draw.sequence, i + 1);
        assert.equal(r.remaining, 74 - i);
        assertNoSecret(r, s, i + 1);
      }
      const err = await refusal(svc.drawNext({ roundId, actorId: 'op-1', expectedDrawCount: 75 }));
      assert.ok(err instanceof DrawExhaustedError, String(err));
      assert.equal(await drawCount(f.pool, roundId), 75);
      assert.equal(await auditCount(f.pool), before + 75, 'one audit record per draw, none for the refused 76th');
      const h = await svc.history(roundId);
      assert.deepEqual(h.map((d) => d.ball), s.order);
      assert.deepEqual(h.map((d) => d.sequence), Array.from({ length: 75 }, (_, i) => i + 1));
      assert.equal(await svc.count(roundId), 75);
      assert.equal((await verifyChain(f.pool)).ok, true);
      await f.pool.end();
    });
  }

  pgTest('manual-keyed: 75 operator numbers in any order; duplicates, invalid numbers and the 76th are refused and write nothing', async () => {
    const f = await fresh();
    const roundId = await drawingRound(f, 'manual-keyed');
    const svc = draws(f.pool);
    const balls = createBallOrder();
    const before = await auditCount(f.pool);
    for (let i = 0; i < 75; i += 1) {
      const r = await svc.drawKeyed({ roundId, actorId: 'op-1', expectedDrawCount: i, ball: balls[i], ballConfirm: balls[i] });
      assert.deepEqual([r.draw.ball, r.draw.sequence, r.draw.source], [balls[i], i + 1, 'keyed']);
      if (i === 10) {
        for (const dup of [balls[0], balls[10]]) {
          const e = await refusal(svc.drawKeyed({ roundId, actorId: 'op-1', expectedDrawCount: 11, ball: dup, ballConfirm: dup }));
          assert.ok(e instanceof DrawAlreadyDrawnError, String(e));
        }
        for (const bad of [0, 76, 7.5, '7', null]) {
          const e = await refusal(svc.drawKeyed({ roundId, actorId: 'op-1', expectedDrawCount: 11, ball: bad, ballConfirm: bad }));
          assert.ok(e instanceof DrawInputError, String(bad));
        }
        assert.equal(await drawCount(f.pool, roundId), 11);
      }
    }
    const e76 = await refusal(svc.drawKeyed({ roundId, actorId: 'op-1', expectedDrawCount: 75, ball: balls[0], ballConfirm: balls[0] }));
    assert.ok(e76 instanceof DrawExhaustedError);
    assert.deepEqual((await svc.history(roundId)).map((d) => d.ball), [...balls]);
    assert.equal(await auditCount(f.pool), before + 75);
    assert.equal(await new PostgresCommittedOrderReader(f.pool).readCommittedOrder(roundId), null, 'no server order exists for manual-keyed');
    assert.equal((await verifyChain(f.pool)).ok, true);
    await f.pool.end();
  });

  pgTest('the wrong command for the draw mode is refused in both directions', async () => {
    const f = await fresh();
    const svc = draws(f.pool);
    const k = await drawingRound(f, 'manual-keyed');
    assert.ok((await refusal(svc.drawNext({ roundId: k, actorId: 'op-1', expectedDrawCount: 0 }))) instanceof DrawModeError);
    await cancel(f.pool, k);
    const a = await drawingRound(f, 'auto');
    assert.ok((await refusal(svc.drawKeyed({ roundId: a, actorId: 'op-1', expectedDrawCount: 0, ball: 5, ballConfirm: 5 }))) instanceof DrawModeError);
    assert.equal(await count(f.pool, `SELECT count(*)::int AS n FROM physical_draws`), 0);
    await f.pool.end();
  });

  // ------------------------------------------------------------------ round states

  pgTest('every state but drawing refuses: selling, paused, cancelled, won, settled; resume draws again; an unknown round is refused', async () => {
    const f = await fresh();
    const rs = rounds(f.pool);
    const svc = draws(f.pool);
    const refuse = async (roundId: string, expected: number, state: string) => {
      const e = await refusal(svc.drawNext({ roundId, actorId: 'op-1', expectedDrawCount: expected }));
      assert.ok(e instanceof DrawRoundNotDrawingError, `${state}: ${String(e)}`);
      assert.equal(e.state, state);
    };

    const r1 = await rs.create({ actorId: 'op-1', drawMode: 'auto' });
    await refuse(r1.id, 0, 'selling');
    await rs.start({ roundId: r1.id, actorId: 'op-1' });
    await svc.drawNext({ roundId: r1.id, actorId: 'op-1', expectedDrawCount: 0 });
    await rs.pause({ roundId: r1.id, actorId: 'op-1' });
    await refuse(r1.id, 1, 'paused');
    await rs.resume({ roundId: r1.id, actorId: 'op-1' });
    assert.equal((await svc.drawNext({ roundId: r1.id, actorId: 'op-1', expectedDrawCount: 1 })).draw.sequence, 2);
    await cancel(f.pool, r1.id);
    await refuse(r1.id, 2, 'cancelled');
    assert.equal(await drawCount(f.pool, r1.id), 2, 'the history of a cancelled round stays');

    const r2 = await drawingRound(f, 'manual-server', true);
    await svc.drawNext({ roundId: r2, actorId: 'op-1', expectedDrawCount: 0 });
    const n2 = (await drawUntilWin(f, { auditSecret: SECRET, roundId: r2 })).drawCount; // W1c: the detecting draw
    await refuse(r2, n2, 'win_pending');
    await confirmWinForTest(f, { auditSecret: SECRET, roundId: r2 }); // W2: the main admin's confirmation (0016)
    await refuse(r2, n2, 'won');
    await payPayoutsForTest(f, { auditSecret: SECRET, roundId: r2 }); // P5-H: 0019 settles only with every payout paid
    await rs.settle({ roundId: r2, actorId: 'system' });
    await refuse(r2, n2, 'settled');
    assert.equal(await drawCount(f.pool, r2), n2, 'every draw up to the detecting one');

    assert.ok((await refusal(svc.drawNext({ roundId: 'no-such-round', actorId: 'op-1', expectedDrawCount: 0 }))) instanceof DrawRoundNotFoundError);
    assert.equal(await count(f.pool, `SELECT count(*)::int AS n FROM physical_audit WHERE action = 'draw.number'`), 2 + n2); // r1: 2, r2: n2 (the detecting draw writes its own draw.number)
    assert.equal((await verifyChain(f.pool)).ok, true);
    await f.pool.end();
  });

  // ------------------------------------------------------------------ stale and refused requests end in ROLLBACK

  pgTest('stale, duplicate, wrong-state and exhausted requests end in ROLLBACK: no INSERT, no audit lock, no audit record', async () => {
    const f = await fresh();
    const keyedRound = await drawingRound(f, 'manual-keyed');
    await draws(f.pool).drawKeyed({ roundId: keyedRound, actorId: 'op-1', expectedDrawCount: 0, ball: 7, ballConfirm: 7 });
    const before = await auditCount(f.pool);
    const cases: Array<[string, (svc: DrawService) => Promise<unknown>, new (...a: never[]) => Error]> = [
      ['stale (lower)', (svc) => svc.drawKeyed({ roundId: keyedRound, actorId: 'op-1', expectedDrawCount: 0, ball: 8, ballConfirm: 8 }), DrawStaleError],
      ['stale (higher)', (svc) => svc.drawKeyed({ roundId: keyedRound, actorId: 'op-1', expectedDrawCount: 5, ball: 8, ballConfirm: 8 }), DrawStaleError],
      ['duplicate keyed ball', (svc) => svc.drawKeyed({ roundId: keyedRound, actorId: 'op-1', expectedDrawCount: 1, ball: 7, ballConfirm: 7 }), DrawAlreadyDrawnError],
      ['wrong mode', (svc) => svc.drawNext({ roundId: keyedRound, actorId: 'op-1', expectedDrawCount: 1 }), DrawModeError],
    ];
    for (const [why, run, cls] of cases) {
      const rec = recording(f.pool);
      const err = await refusal(run(draws(rec.pool)));
      assert.ok(err instanceof cls, `${why}: ${String(err)}`);
      assert.match(rec.log[0] ?? '', /^BEGIN/, why);
      assert.equal(rec.log.at(-1), 'ROLLBACK', why);
      assert.ok(!rec.log.includes('COMMIT'), `${why}: no COMMIT`);
      assert.ok(!rec.log.some((t) => /^(INSERT|UPDATE|DELETE)\b/.test(t)), `${why}: no write`);
      assert.ok(!rec.log.some((t) => t.includes('pg_advisory_xact_lock')), `${why}: no audit lock`);
      assert.ok(rec.log.some((t) => t.includes('FOR UPDATE')), `${why}: the round was locked`);
    }
    assert.equal(await auditCount(f.pool), before);
    assert.equal(await drawCount(f.pool, keyedRound), 1);
    await cancel(f.pool, keyedRound);

    const full = await drawingRound(f, 'manual-keyed');
    const balls = createBallOrder();
    for (let i = 0; i < 75; i += 1) await draws(f.pool).drawKeyed({ roundId: full, actorId: 'op-1', expectedDrawCount: i, ball: balls[i], ballConfirm: balls[i] });
    const rec = recording(f.pool);
    assert.ok((await refusal(draws(rec.pool).drawKeyed({ roundId: full, actorId: 'op-1', expectedDrawCount: 75, ball: 1, ballConfirm: 1 }))) instanceof DrawExhaustedError);
    assert.equal(rec.log.at(-1), 'ROLLBACK');
    assert.ok(!rec.log.some((t) => /^INSERT\b/.test(t) || t.includes('pg_advisory_xact_lock')));

    // A request refused before the transaction never takes a connection.
    const none = recording(f.pool);
    assert.ok((await refusal(draws(none.pool).drawNext({ roundId: full, actorId: 'op-1', expectedDrawCount: undefined }))) instanceof DrawInputError);
    assert.deepEqual(none.log, []);
    await f.pool.end();
  });

  // ------------------------------------------------------------------ commitment verification

  pgTest('the real stored order passes verification; a tampered order, salt or missing order is refused before anything is written', async () => {
    const f = await fresh();
    const roundId = await drawingRound(f, 'auto');
    const s = await secretOf(f.pool, roundId);
    const real = (q: SqlQueryable) => new PostgresCommittedOrderReader(q);
    // The stored data cannot be tampered with (0002 CHECK and update guard, test/pg.drawSchema.test.ts), so a reader stands in for it.
    const swapped = [...s.order];
    [swapped[3], swapped[4]] = [swapped[4]!, swapped[3]!];
    const tampered: Array<[string, (q: SqlQueryable) => CommittedOrderReader]> = [
      ['no stored order', () => ({ readCommittedOrder: async () => null })],
      ['another salt', (q) => ({ readCommittedOrder: async (id) => { const c = await real(q).readCommittedOrder(id); return c && new CommittedOrder(s.order, newCommitmentSalt(), c.commitment); } })],
      ['a changed order', (q) => ({ readCommittedOrder: async (id) => { const c = await real(q).readCommittedOrder(id); return c && new CommittedOrder(swapped, s.salt, c.commitment); } })],
      ['a different, self-consistent order', () => ({ readCommittedOrder: async () => { const o = createBallOrder(); const salt = newCommitmentSalt(); return new CommittedOrder(o, salt, commitBallOrder(o, salt)); } })],
    ];
    const svc = draws(f.pool);
    for (let i = 0; i < 3; i += 1) await svc.drawNext({ roundId, actorId: 'op-1', expectedDrawCount: i });
    const before = await auditCount(f.pool);
    for (const [why, orders] of tampered) {
      const rec = recording(f.pool);
      const err = await refusal(draws(rec.pool, { orders }).drawNext({ roundId, actorId: 'op-1', expectedDrawCount: 3 }));
      assert.ok(err instanceof DrawCommitmentError, `${why}: ${String(err)}`);
      assert.equal(err.message, `the stored ball order of round ${roundId} does not match its published commitment: drawing is stopped`);
      assert.ok(!rec.log.some((t) => /^INSERT\b/.test(t) || t.includes('pg_advisory_xact_lock')), `${why}: nothing written, no audit lock`);
      assert.equal(rec.log.at(-1), 'ROLLBACK');
      assertNoSecret(err, s, 3);
    }
    assert.equal(await drawCount(f.pool, roundId), 3);
    assert.equal(await auditCount(f.pool), before);
    assert.equal((await svc.drawNext({ roundId, actorId: 'op-1', expectedDrawCount: 3 })).draw.ball, s.order[3], 'the real order continues');
    assert.equal((await verifyChain(f.pool)).ok, true);
    await f.pool.end();
  });

  // ------------------------------------------------------------------ privacy

  pgTest('no result, error, history, round view or audit record carries the order, the salt or an undrawn ball', async () => {
    const f = await fresh();
    const roundId = await drawingRound(f, 'auto');
    const s = await secretOf(f.pool, roundId);
    const svc = draws(f.pool);
    const results: DrawResult[] = [];
    for (let i = 0; i < 5; i += 1) results.push(await svc.drawNext({ roundId, actorId: 'op-1', expectedDrawCount: i }));
    for (const [i, r] of results.entries()) assertNoSecret(r, s, i + 1);
    const errors = [
      await refusal(svc.drawNext({ roundId, actorId: 'op-1', expectedDrawCount: 2 })),
      await refusal(svc.drawKeyed({ roundId, actorId: 'op-1', expectedDrawCount: 5, ball: s.order[5], ballConfirm: s.order[5] })),
      await refusal(draws(f.pool, { orders: () => ({ readCommittedOrder: async () => new CommittedOrder(s.order, newCommitmentSalt(), 'x') }) }).drawNext({ roundId, actorId: 'op-1', expectedDrawCount: 5 })),
      await refusal(draws(f.pool, { newId: () => results[0]!.draw.id }).drawNext({ roundId, actorId: 'op-1', expectedDrawCount: 5 })),
    ];
    for (const e of errors) {
      assert.ok(e instanceof DrawServiceError, String(e));
      assertNoSecret(e, s, 5);
    }
    assertNoSecret(await svc.history(roundId), s, 5);
    assertNoSecret(await rounds(f.pool).get(roundId), s, 5);
    assertNoSecret(await rounds(f.pool).history(roundId), s, 5);
    const auditRows = (await f.pool.query(`SELECT * FROM physical_audit`)).rows;
    assertNoSecret(auditRows, s, 5);
    for (const r of auditRows.filter((x) => x['action'] === 'draw.number')) {
      assert.deepEqual(Object.keys(JSON.parse(String(r['payload']))).sort(), ['ball', 'drawId', 'seq', 'source']);
    }
    await f.pool.end();
  });

  // ------------------------------------------------------------------ audit integrity and rollback

  pgTest('a mismatched audit record is refused at COMMIT: DrawRefusedError 23514, no draw, no audit record; the same ball is drawn next', async () => {
    const f = await fresh();
    const roundId = await drawingRound(f, 'auto');
    const s = await secretOf(f.pool, roundId);
    const changes: Array<[string, (p: Record<string, unknown>) => Record<string, unknown>]> = [
      ['another ball', (p) => ({ ...p, ball: Number(p['ball']) === 75 ? 74 : Number(p['ball']) + 1 })],
      ['another seq', (p) => ({ ...p, seq: 2 })],
      ['seq as text', (p) => ({ ...p, seq: String(p['seq']) })],
      ['another draw id', (p) => ({ ...p, drawId: 'someone-else' })],
      ['another source', (p) => ({ ...p, source: 'keyed' })],
      ['an extra field', (p) => ({ ...p, order: 'hidden' })],
      ['a missing field', ({ source: _source, ...rest }) => rest],
    ];
    const before = await auditCount(f.pool);
    for (const [why, change] of changes) {
      const err = await refusal(draws(f.pool, { uow: tamper(uow(f.pool), change) }).drawNext({ roundId, actorId: 'op-1', expectedDrawCount: 0 }));
      assert.ok(err instanceof DrawRefusedError, `${why}: ${String(err)}`);
      assert.deepEqual([err.sqlState, err.code], ['23514', 'draw_refused'], why);
      assert.equal(err.message, 'the draw was refused by the database (SQLSTATE 23514)', why);
      assertNoSecret(err, s, 0);
      assert.equal(await drawCount(f.pool, roundId), 0, `${why}: no draw kept`);
      assert.equal(await auditCount(f.pool), before, `${why}: no audit record kept`);
    }
    assert.equal((await verifyChain(f.pool)).ok, true);
    assert.equal((await draws(f.pool).drawNext({ roundId, actorId: 'op-1', expectedDrawCount: 0 })).draw.ball, s.order[0]);
    await f.pool.end();
  });

  pgTest('a failure after the insert or at the audit append rolls the draw back; the pool stays healthy; the chain verifies', async () => {
    const f = await fresh();
    const roundId = await drawingRound(f, 'auto');
    const s = await secretOf(f.pool, roundId);
    const afterInsert = (q: SqlQueryable): DrawStore => {
      const repo = new PostgresDrawRepository(q);
      return {
        insertDraw: async (d) => {
          await repo.insertDraw(d);
          throw new Error('injected failure after insert');
        },
        listDraws: (r) => repo.listDraws(r),
        countDraws: (r) => repo.countDraws(r),
      };
    };
    const failingAudit: TxRunner = {
      run: (fn) => uow(f.pool).run((tx) => fn({ query: tx.query, audit: { append: async () => { throw new Error('injected audit failure'); }, verify: tx.audit.verify } } as Tx)),
    };
    const before = await auditCount(f.pool);
    for (const [why, svc] of [['after insert', draws(f.pool, { draws: afterInsert })], ['at the audit append', draws(f.pool, { uow: failingAudit })]] as const) {
      for (let i = 0; i < 3; i += 1) {
        const err = await refusal(svc.drawNext({ roundId, actorId: 'op-1', expectedDrawCount: 0 }));
        assert.match(String((err as Error).message), /injected/, why);
        assert.equal(await drawCount(f.pool, roundId), 0, why);
        assert.equal(await auditCount(f.pool), before, why);
      }
    }
    assert.equal((await draws(f.pool).drawNext({ roundId, actorId: 'op-1', expectedDrawCount: 0 })).draw.ball, s.order[0], 'the pool still works');
    assert.equal((await verifyChain(f.pool)).ok, true);
    await f.pool.end();
  });

  // ------------------------------------------------------------------ database failures

  pgTest('a database refusal of a statement becomes DrawRefusedError: a reused draw id (23505 on the primary key) writes nothing', async () => {
    const f = await fresh();
    const roundId = await drawingRound(f, 'auto');
    const first = await draws(f.pool).drawNext({ roundId, actorId: 'op-1', expectedDrawCount: 0 });
    const before = await auditCount(f.pool);
    const err = await refusal(draws(f.pool, { newId: () => first.draw.id }).drawNext({ roundId, actorId: 'op-1', expectedDrawCount: 1 }));
    assert.ok(err instanceof DrawRefusedError, String(err));
    assert.deepEqual([err.sqlState, err.constraint], ['23505', 'physical_draws_pk']);
    for (const t of surfaces(err)) assert.ok(!/Key \(|already exists|pt_[0-9a-f]{12}/.test(t), t);
    assert.equal(await drawCount(f.pool, roundId), 1);
    assert.equal(await auditCount(f.pool), before);
    await f.pool.end();
  });

  pgTest('the round row held by another transaction past lock_timeout: the draw fails cleanly (55P03) and writes nothing', async () => {
    const f = await fresh(1);
    const roundId = await drawingRound(f, 'auto');
    const holderPool = f.makePool(1);
    const holder = await holderPool.connect();
    await holder.query('BEGIN');
    await holder.query(`SELECT id FROM physical_rounds WHERE id = $1 FOR UPDATE`, [roundId]);
    const t0 = Date.now();
    const err = await refusal(draws(f.pool).drawNext({ roundId, actorId: 'op-1', expectedDrawCount: 0 }));
    const waited = Date.now() - t0;
    await holder.query('ROLLBACK');
    holder.release();
    assert.ok(err instanceof DrawRefusedError, String(err));
    assert.equal(err.sqlState, '55P03');
    assert.ok(waited >= 4_000, `waited ${waited} ms for the lock (lock_timeout is 5 s)`);
    assert.equal(await drawCount(f.pool, roundId), 0);
    assert.equal((await draws(f.pool).drawNext({ roundId, actorId: 'op-1', expectedDrawCount: 0 })).draw.sequence, 1, 'drawing works once the lock is free');
    await holderPool.end();
    await f.pool.end();
  });

  pgTest('the backend is terminated mid-draw: the draw fails, nothing is written, the broken connection is discarded and the next draw works', async () => {
    const f = await fresh(1);
    const roundId = await drawingRound(f, 'auto');
    const s = await secretOf(f.pool, roundId);
    const probe = f.makePool(1);
    const killer = afterLockDraw(async (tx) => {
      const pid = await backendPid(tx);
      await probe.query('SELECT pg_terminate_backend($1)', [pid]);
    });
    const err = await refusal(draws(f.pool, { rounds: killer }).drawNext({ roundId, actorId: 'op-1', expectedDrawCount: 0 }));
    assert.ok(err instanceof DrawRefusedError, String(err));
    assert.equal(err.sqlState, '57P01', 'the server terminated the backend (admin_shutdown)');
    assertNoSecret(err, s, 0);
    assert.equal(await drawCount(f.pool, roundId), 0);
    assert.equal(await auditCount(f.pool), await count(f.pool, `SELECT count(*)::int AS n FROM physical_audit WHERE action <> 'draw.number'`));
    assert.equal((await draws(f.pool).drawNext({ roundId, actorId: 'op-1', expectedDrawCount: 0 })).draw.ball, s.order[0], 'the pool replaced the connection');
    assert.equal((await verifyChain(f.pool)).ok, true);
    await probe.end();
    await f.pool.end();
  });

  // ------------------------------------------------------------------ concurrency: sequence integrity

  pgTest('20 times: 6 concurrent draws on 3 pools that saw the same count: exactly one draws, the others are stale', async () => {
    const f = await fresh(2);
    const pools = [f.pool, f.makePool(2), f.makePool(2)];
    const roundId = await drawingRound(f, 'auto');
    const s = await secretOf(f.pool, roundId);
    for (let n = 0; n < 20; n += 1) {
      const out = await Promise.allSettled(Array.from({ length: 6 }, (_, i) => draws(pools[i % 3]!).drawNext({ roundId, actorId: `op-${i}`, expectedDrawCount: n })));
      const won = out.filter((r): r is PromiseFulfilledResult<DrawResult> => r.status === 'fulfilled');
      assert.equal(won.length, 1, `round ${n}: one draw`);
      assert.equal(won[0]!.value.draw.ball, s.order[n]);
      for (const r of out) if (r.status === 'rejected') assert.ok(r.reason instanceof DrawStaleError, String(r.reason));
    }
    const h = await draws(f.pool).history(roundId);
    assert.deepEqual(h.map((d) => d.sequence), Array.from({ length: 20 }, (_, i) => i + 1));
    assert.deepEqual(h.map((d) => d.ball), s.order.slice(0, 20));
    assert.equal(await drawAudits(f.pool, roundId), 20);
    assert.equal((await verifyChain(f.pool)).ok, true);
    for (const p of pools) await p.end();
  });

  pgTest('3 workers on 3 pools race to draw all 75 balls, retrying on stale: the history is exactly the committed order, gapless', async () => {
    const f = await fresh(2);
    const pools = [f.pool, f.makePool(2), f.makePool(2)];
    const roundId = await drawingRound(f, 'auto');
    const s = await secretOf(f.pool, roundId);
    let stale = 0;
    const worker = async (p: SqlPool, actor: string) => {
      const svc = draws(p);
      for (;;) {
        const seen = await svc.count(roundId);
        if (seen === 75) return;
        try {
          await svc.drawNext({ roundId, actorId: actor, expectedDrawCount: seen });
        } catch (err) {
          if (err instanceof DrawStaleError) stale += 1;
          else if (!(err instanceof DrawExhaustedError)) throw err;
        }
      }
    };
    await Promise.all(pools.map((p, i) => worker(p, `op-${i}`)));
    const h = await draws(f.pool).history(roundId);
    assert.deepEqual(h.map((d) => d.ball), s.order);
    assert.deepEqual(h.map((d) => d.sequence), Array.from({ length: 75 }, (_, i) => i + 1));
    assert.equal(await drawAudits(f.pool, roundId), 75);
    assert.equal(await count(f.pool, `SELECT count(DISTINCT ball)::int AS n FROM physical_draws WHERE round_id = $1`, [roundId]), 75);
    assert.equal((await verifyChain(f.pool)).ok, true);
    console.log(`# stale retries while 3 workers drew 75 balls: ${stale}`);
    for (const p of pools) await p.end();
  });

  pgTest('manual-keyed: two operators key the same ball at once (10 times): one draws it, the other is stale, then already_drawn', async () => {
    const f = await fresh(2);
    const other = f.makePool(2);
    const roundId = await drawingRound(f, 'manual-keyed');
    const balls = createBallOrder();
    for (let n = 0; n < 10; n += 1) {
      const ball = balls[n]!;
      const out = await Promise.allSettled([f.pool, other].map((p, i) => draws(p).drawKeyed({ roundId, actorId: `op-${i}`, expectedDrawCount: n, ball, ballConfirm: ball })));
      assert.equal(out.filter((r) => r.status === 'fulfilled').length, 1, `ball ${ball}`);
      const lost = out.find((r): r is PromiseRejectedResult => r.status === 'rejected');
      assert.ok(lost?.reason instanceof DrawStaleError, String(lost?.reason));
      const again = await refusal(draws(other).drawKeyed({ roundId, actorId: 'op-1', expectedDrawCount: n + 1, ball, ballConfirm: ball }));
      assert.ok(again instanceof DrawAlreadyDrawnError, String(again));
    }
    assert.deepEqual((await draws(f.pool).history(roundId)).map((d) => d.ball), balls.slice(0, 10));
    assert.equal(await drawAudits(f.pool, roundId), 10);
    await other.end();
    await f.pool.end();
  });

  pgTest('the last ball: 4 concurrent requests at 74 drawn: one draws ball 75 of the order, the others are stale; then exhausted', async () => {
    const f = await fresh(2);
    const pools = [f.pool, f.makePool(2)];
    const roundId = await drawingRound(f, 'auto');
    const s = await secretOf(f.pool, roundId);
    for (let i = 0; i < 74; i += 1) await draws(f.pool).drawNext({ roundId, actorId: 'op-1', expectedDrawCount: i });
    const out = await Promise.allSettled(Array.from({ length: 4 }, (_, i) => draws(pools[i % 2]!).drawNext({ roundId, actorId: 'op-1', expectedDrawCount: 74 })));
    const won = out.filter((r): r is PromiseFulfilledResult<DrawResult> => r.status === 'fulfilled');
    assert.equal(won.length, 1);
    assert.deepEqual([won[0]!.value.draw.ball, won[0]!.value.draw.sequence, won[0]!.value.remaining], [s.order[74], 75, 0]);
    for (const r of out) if (r.status === 'rejected') assert.ok(r.reason instanceof DrawStaleError);
    assert.ok((await refusal(draws(f.pool).drawNext({ roundId, actorId: 'op-1', expectedDrawCount: 75 }))) instanceof DrawExhaustedError);
    assert.equal(await drawCount(f.pool, roundId), 75);
    for (const p of pools) await p.end();
  });

  // ------------------------------------------------------------------ deterministic lock order (round row first)
  // A hook runs right after one command has locked the round row. It starts the other command and waits until PostgreSQL reports it
  // blocked by this backend (pg_blocking_pids), so the order is forced, not hoped for.

  pgTest('a draw holds the round lock: a second draw with the same count waits, then is stale', async () => {
    const f = await fresh(2);
    const other = f.makePool(1);
    const probe = f.makePool(1);
    const roundId = await drawingRound(f, 'auto');
    let second: Promise<unknown> = Promise.resolve();
    const svc = draws(f.pool, {
      rounds: afterLockDraw(async (tx) => {
        const pid = await backendPid(tx);
        second = settle(draws(other).drawNext({ roundId, actorId: 'op-2', expectedDrawCount: 0 }));
        await waitUntilBlockedBy(probe, pid);
      }),
    });
    assert.equal((await svc.drawNext({ roundId, actorId: 'op-1', expectedDrawCount: 0 })).draw.sequence, 1);
    const late = await second;
    assert.ok(late instanceof DrawStaleError, String(late));
    assert.deepEqual([late.expectedDrawCount, late.drawCount], [0, 1]);
    assert.equal(await drawCount(f.pool, roundId), 1);
    for (const p of [f.pool, other, probe]) await p.end();
  });

  for (const [what, run, state, action] of [
    ['pause', (p: SqlPool, id: string, store?: (q: SqlQueryable) => RoundStore) => roundsWith(p, store).pause({ roundId: id, actorId: 'op-1' }), 'paused', 'round.paused'],
    ['cancel', (p: SqlPool, id: string, store?: (q: SqlQueryable) => RoundStore) => roundsWith(p, store).cancel({ roundId: id, actorId: 'admin-1', role: 'main_admin', reason: 'race test' }), 'cancelled', 'round.cancelled'],
  ] as const) {
    pgTest(`${what} holds the round lock: a draw that arrives waits, then is refused (${state}); a draw holding the lock commits before ${what}`, async () => {
      const f = await fresh(2);
      const other = f.makePool(1);
      const probe = f.makePool(1);

      // 1. the round command holds the lock
      const r1 = await drawingRound(f, 'auto');
      await draws(f.pool).drawNext({ roundId: r1, actorId: 'op-1', expectedDrawCount: 0 });
      let late: Promise<unknown> = Promise.resolve();
      const moved = await run(f.pool, r1, afterLockRound(async (tx) => {
        const pid = await backendPid(tx);
        late = settle(draws(other).drawNext({ roundId: r1, actorId: 'op-2', expectedDrawCount: 1 }));
        await waitUntilBlockedBy(probe, pid);
      }));
      assert.equal(moved.state, state);
      const refused = await late;
      assert.ok(refused instanceof DrawRoundNotDrawingError, String(refused));
      assert.equal(refused.state, state);
      assert.equal(await drawCount(f.pool, r1), 1, 'no draw entered after the move');
      const c1 = await chainOf(f.pool, r1);
      assert.ok(c1.draws.every((s) => s < c1.first(action)!), `every draw precedes ${action}`);
      if (state === 'paused') await cancel(f.pool, r1);

      // 2. a draw holds the lock
      const r2 = await drawingRound(f, 'auto');
      let move: Promise<unknown> = Promise.resolve();
      const svc = draws(f.pool, {
        rounds: afterLockDraw(async (tx) => {
          const pid = await backendPid(tx);
          move = settle(run(other, r2));
          await waitUntilBlockedBy(probe, pid);
        }),
      });
      assert.equal((await svc.drawNext({ roundId: r2, actorId: 'op-1', expectedDrawCount: 0 })).draw.sequence, 1);
      const after = await move;
      assert.ok(!(after instanceof Error), String(after));
      assert.equal((after as { state: string }).state, state, `${what} waited for the draw, then committed`);
      const c2 = await chainOf(f.pool, r2);
      assert.equal(c2.draws.length, 1);
      assert.ok(c2.draws[0]! < c2.first(action)!, `the draw precedes ${action}`);
      assert.equal((await verifyChain(f.pool)).ok, true);
      for (const p of [f.pool, other, probe]) await p.end();
    });
  }

  // W1b: declare_win starts from win_pending (the detecting draw has already stopped the drawing), so only its first half applies: a
  // draw that arrives while the declaration holds the lock waits, then is refused (won). A win_pending round takes no draw at all, so
  // "a draw holds the lock, then the move" cannot happen; the detecting draw's own lock order is in test/pg.winVerification.test.ts.
  pgTest('declare_win (completion) holds the round lock on a win_pending round: a draw that arrives waits, then is refused (won)', async () => {
    const f = await fresh(2);
    const other = f.makePool(1);
    const probe = f.makePool(1);
    const r1 = await drawingRound(f, 'auto', true);
    await draws(f.pool).drawNext({ roundId: r1, actorId: 'op-1', expectedDrawCount: 0 });
    const n1 = (await drawUntilWin(f, { auditSecret: SECRET, roundId: r1 })).drawCount; // W1c: the detecting draw
    const pending = await refusal(draws(f.pool).drawNext({ roundId: r1, actorId: 'op-1', expectedDrawCount: n1 }));
    assert.ok(pending instanceof DrawRoundNotDrawingError && pending.state === 'win_pending', String(pending));
    let late: Promise<unknown> = Promise.resolve();
    const cards = (await new PostgresMoneyRepository(f.pool).decisionCandidates(r1)).map((c) => ({ cartela: c.cartelaNumber, fingerprint: c.fingerprint }));
    const moved = (await new WinDecisionService({ uow: uow(f.pool), db: f.pool, rounds: afterLockRound(async (tx) => {
      const pid = await backendPid(tx);
      late = settle(draws(other).drawNext({ roundId: r1, actorId: 'op-2', expectedDrawCount: n1 }));
      await waitUntilBlockedBy(probe, pid);
    }) }).confirm({ actorId: 'admin-1', roundId: r1, cards })).round; // W2: the main admin's confirmation (0016)
    assert.equal(moved.state, 'won');
    const refused = await late;
    assert.ok(refused instanceof DrawRoundNotDrawingError, String(refused));
    assert.equal(refused.state, 'won');
    assert.equal(await drawCount(f.pool, r1), n1, 'no draw entered after the detection');
    const c1 = await chainOf(f.pool, r1);
    assert.ok(c1.draws.every((s) => s < c1.first('win.detected')! && s < c1.first('win.determined')!), 'every draw precedes the detection and the declaration');
    await payPayoutsForTest(f, { auditSecret: SECRET, roundId: r1 }); // P5-H: 0019 settles only with every payout paid
    await rounds(f.pool).settle({ roundId: r1, actorId: 'system' });
    assert.equal((await verifyChain(f.pool)).ok, true);
    for (const p of [f.pool, other, probe]) await p.end();
  });

  pgTest('resume holds the round lock on a paused round: a draw that arrives waits, then draws (the round is drawing again)', async () => {
    const f = await fresh(2);
    const other = f.makePool(1);
    const probe = f.makePool(1);
    const roundId = await drawingRound(f, 'auto');
    await draws(f.pool).drawNext({ roundId, actorId: 'op-1', expectedDrawCount: 0 });
    await rounds(f.pool).pause({ roundId, actorId: 'op-1' });
    let late: Promise<unknown> = Promise.resolve();
    await roundsWith(f.pool, afterLockRound(async (tx) => {
      const pid = await backendPid(tx);
      late = settle(draws(other).drawNext({ roundId, actorId: 'op-2', expectedDrawCount: 1 }));
      await waitUntilBlockedBy(probe, pid);
    })).resume({ roundId, actorId: 'op-1' });
    const r = await late;
    assert.ok(!(r instanceof Error), String(r));
    assert.equal((r as DrawResult).draw.sequence, 2);
    const c = await chainOf(f.pool, roundId);
    assert.ok(c.draws[1]! > c.first('round.resumed')!);
    for (const p of [f.pool, other, probe]) await p.end();
  });

  // ------------------------------------------------------------------ start versus draw

  pgTest('start holds the round lock: a draw that arrives waits, then draws the first committed ball after round.started', async () => {
    const f = await fresh(2);
    const other = f.makePool(1);
    const probe = f.makePool(1);
    const r = await rounds(f.pool).create({ actorId: 'op-1', drawMode: 'auto' });
    let late: Promise<unknown> = Promise.resolve();
    await roundsWith(f.pool, afterLockRound(async (tx) => {
      const pid = await backendPid(tx);
      late = settle(draws(other).drawNext({ roundId: r.id, actorId: 'op-2', expectedDrawCount: 0 }));
      await waitUntilBlockedBy(probe, pid);
    })).start({ roundId: r.id, actorId: 'op-1' });
    const d = await late;
    assert.ok(!(d instanceof Error), String(d));
    const s = await secretOf(f.pool, r.id);
    assert.equal((d as DrawResult).draw.ball, s.order[0], 'the draw used the order the start committed');
    const c = await chainOf(f.pool, r.id);
    assert.ok(c.draws[0]! > c.first('round.started')!);
    for (const p of [f.pool, other, probe]) await p.end();
  });

  pgTest('a draw holds the lock of a selling round: start waits; the draw is refused (selling) and the start then commits', async () => {
    const f = await fresh(2);
    const other = f.makePool(1);
    const probe = f.makePool(1);
    const r = await rounds(f.pool).create({ actorId: 'op-1', drawMode: 'auto' });
    let start: Promise<unknown> = Promise.resolve();
    const err = await refusal(draws(f.pool, {
      rounds: afterLockDraw(async (tx) => {
        const pid = await backendPid(tx);
        start = settle(rounds(other).start({ roundId: r.id, actorId: 'op-1' }));
        await waitUntilBlockedBy(probe, pid);
      }),
    }).drawNext({ roundId: r.id, actorId: 'op-1', expectedDrawCount: 0 }));
    assert.ok(err instanceof DrawRoundNotDrawingError);
    assert.equal(err.state, 'selling');
    const started = await start;
    assert.equal((started as { state?: string }).state, 'drawing', String(started));
    assert.equal(await drawCount(f.pool, r.id), 0);
    for (const p of [f.pool, other, probe]) await p.end();
  });

  // ------------------------------------------------------------------ sales versus draws

  pgTest('a draw holds the round lock: a sale that arrives waits, then is refused (round_not_selling, drawing)', async () => {
    const f = await fresh(2);
    const other = f.makePool(1);
    const probe = f.makePool(1);
    const roundId = await sellingRound(f, 5);
    await sales(f.pool).sell({ actorId: 'op-1', roundId, cartela: 1, playerLabel: 'Almaz', clientRequestId: req() });
    await realRounds(f.pool).start({ roundId, actorId: 'op-1' });
    let sale: Promise<unknown> = Promise.resolve();
    await draws(f.pool, {
      rounds: afterLockDraw(async (tx) => {
        const pid = await backendPid(tx);
        sale = settle(sales(other).sell({ actorId: 'op-1', roundId, cartela: 2, playerLabel: 'Almaz', clientRequestId: req() }));
        await waitUntilBlockedBy(probe, pid);
      }),
    }).drawNext({ roundId, actorId: 'op-1', expectedDrawCount: 0 });
    const late = await sale;
    assert.ok(late instanceof SaleRoundNotSellingError, String(late));
    assert.equal(late.state, 'drawing');
    assert.equal(await count(f.pool, `SELECT count(*)::int AS n FROM physical_sales WHERE round_id = $1`, [roundId]), 1);
    for (const p of [f.pool, other, probe]) await p.end();
  });

  pgTest('a sale holds the round lock: a draw that arrives waits, then is refused (selling); the sale commits', async () => {
    const f = await fresh(2);
    const other = f.makePool(1);
    const probe = f.makePool(1);
    const roundId = await sellingRound(f, 5);
    let draw: Promise<unknown> = Promise.resolve();
    const hooked = afterLockDraw(async (tx) => {
      const pid = await backendPid(tx);
      draw = settle(draws(other).drawNext({ roundId, actorId: 'op-1', expectedDrawCount: 0 }));
      await waitUntilBlockedBy(probe, pid);
    });
    const svc = new SaleService({ entitlement: ENTITLED,
      uow: uow(f.pool), db: f.pool,
      rounds: (q) => ({ lockById: (id) => hooked(q).lockById(id), findById: (id) => new PostgresRoundRepository(q).findById(id) }),
    });
    assert.equal((await svc.sell({ actorId: 'op-1', roundId, cartela: 1, playerLabel: 'Almaz', clientRequestId: req() })).replayed, false);
    const late = await draw;
    assert.ok(late instanceof DrawRoundNotDrawingError, String(late));
    assert.equal(late.state, 'selling');
    assert.equal(await drawCount(f.pool, roundId), 0);
    for (const p of [f.pool, other, probe]) await p.end();
  });

  pgTest('race loop, 8 rounds: 6 sales, a start and 3 draws at once on 3 pools; sales commit before the start, draws after it', async () => {
    const f = await fresh(2);
    const pools = [f.pool, f.makePool(2), f.makePool(2)];
    await new CartelaService({ uow: uow(f.pool), db: f.pool }).registerList({ actorId: 'admin-1', list: '1-60' });
    for (let n = 0; n < 8; n += 1) {
      const roundId = (await realRounds(f.pool).create({ actorId: 'op-1', drawMode: 'auto' })).id;
      await sales(f.pool).sell({ actorId: 'op-1', roundId, cartela: 1, playerLabel: 'Seed', clientRequestId: req() }); // so start can succeed
      const jobs: Array<Promise<unknown>> = [];
      for (let i = 0; i < 6; i += 1) jobs.push(settle(sales(pools[i % 3]!).sell({ actorId: 'op-1', roundId, cartela: 2 + i, playerLabel: `P${i}`, clientRequestId: req() })));
      jobs.push(settle(realRounds(pools[n % 3]!).start({ roundId, actorId: 'op-1' })));
      for (let i = 0; i < 3; i += 1) jobs.push(settle(draws(pools[(i + 1) % 3]!).drawNext({ roundId, actorId: 'op-2', expectedDrawCount: 0 })));
      const out = await Promise.all(jobs);
      const saleOut = out.slice(0, 6);
      const startOut = out[6];
      const drawOut = out.slice(7);
      assert.ok(!(startOut instanceof Error), `round ${n}: start ${String(startOut)}`);
      for (const s of saleOut) assert.ok(!(s instanceof Error) || s instanceof SaleRoundNotSellingError, `round ${n}: ${String(s)}`);
      const drawsWon = drawOut.filter((d) => !(d instanceof Error)).length;
      assert.ok(drawsWon <= 1, `round ${n}: at most one draw with expectedDrawCount 0`);
      for (const d of drawOut) if (d instanceof Error) assert.ok(d instanceof DrawRoundNotDrawingError || d instanceof DrawStaleError, `round ${n}: ${String(d)}`);
      const c = (await f.pool.query(`SELECT seq, action FROM physical_audit WHERE round_id = $1 ORDER BY seq`, [roundId])).rows.map((r) => [Number(r['seq']), String(r['action'])] as const);
      const started = c.find(([, a]) => a === 'round.started')![0];
      for (const [s, a] of c) {
        if (a === 'sale.created') assert.ok(s < started, `round ${n}: sale after start`);
        if (a === 'draw.number') assert.ok(s > started, `round ${n}: draw before start`);
      }
      const committedSales = saleOut.filter((s) => !(s instanceof Error)).length + 1;
      assert.equal(await count(f.pool, `SELECT count(*)::int AS n FROM physical_sales WHERE round_id = $1`, [roundId]), committedSales);
      assert.equal(await drawCount(f.pool, roundId), drawsWon);
      await cancel(f.pool, roundId);
    }
    assert.equal((await verifyChain(f.pool)).ok, true);
    for (const p of pools) await p.end();
  });

  pgTest('race loop, 10 rounds: concurrent draws with fresh counts against pause, resume and cancel; nothing draws outside drawing', async () => {
    const f = await fresh(2);
    const pools = [f.pool, f.makePool(2), f.makePool(2)];
    for (let n = 0; n < 10; n += 1) {
      const roundId = await drawingRound(f, n % 2 === 0 ? 'auto' : 'manual-server');
      const drawer = async (p: SqlPool) => {
        for (let k = 0; k < 6; k += 1) {
          const seen = await draws(p).count(roundId);
          await settle(draws(p).drawNext({ roundId, actorId: 'op-2', expectedDrawCount: seen }));
        }
      };
      const mover = async () => {
        await settle(rounds(pools[2]!).pause({ roundId, actorId: 'op-1' }));
        await settle(rounds(pools[2]!).resume({ roundId, actorId: 'op-1' }));
        await settle(cancel(pools[2]!, roundId));
      };
      await Promise.all([drawer(pools[0]!), drawer(pools[1]!), mover()]);
      // Every draw happened while the round was drawing: replay this round's chain.
      const c = (await f.pool.query(`SELECT action FROM physical_audit WHERE round_id = $1 ORDER BY seq`, [roundId])).rows.map((r) => String(r['action']));
      let state = 'selling';
      for (const a of c) {
        if (a === 'round.started' || a === 'round.resumed') state = 'drawing';
        else if (a === 'round.paused') state = 'paused';
        else if (a === 'round.cancelled') state = 'cancelled';
        else if (a === 'draw.number') assert.equal(state, 'drawing', `round ${n}: a draw while ${state}`);
      }
      assert.equal(state, 'cancelled');
      const s = await secretOf(f.pool, roundId);
      const h = await draws(f.pool).history(roundId);
      assert.deepEqual(h.map((d) => d.ball), s.order.slice(0, h.length), `round ${n}: committed order`);
      assert.deepEqual(h.map((d) => d.sequence), Array.from({ length: h.length }, (_, i) => i + 1));
      assert.equal(await drawAudits(f.pool, roundId), h.length);
    }
    assert.equal((await verifyChain(f.pool)).ok, true);
    for (const p of pools) await p.end();
  });
});

// ------------------------------------------------------------------ helpers

const delay = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
// The outcome of a promise as a value (the error itself when it rejects), so a started command never becomes an unhandled rejection.
const settle = <T>(p: Promise<T>): Promise<T | Error> => p.catch((e: unknown) => (e instanceof Error ? e : new Error(String(e))));
const backendPid = async (q: SqlQueryable): Promise<number> => Number((await q.query('SELECT pg_backend_pid() AS pid')).rows[0]?.['pid']);

// Polls on its own connection until some backend is waiting on a lock held by `pid`.
async function waitUntilBlockedBy(probe: SqlPool, pid: number): Promise<void> {
  for (let i = 0; i < 1000; i++) {
    const n = await count(probe, `SELECT count(*)::int AS n FROM pg_stat_activity WHERE $1::int = ANY (pg_blocking_pids(pid))`, [pid]);
    if (n > 0) return;
    await delay(5);
  }
  throw new Error(`no backend became blocked by ${pid}`);
}

// A round store for DrawService whose lockById runs `hook` once, inside the transaction, right after the round row is locked.
function afterLockDraw(hook: (tx: SqlQueryable) => Promise<void>): (q: SqlQueryable) => Pick<RoundStore, 'lockById'> {
  let done = false;
  return (q) => ({
    lockById: async (id) => {
      const view = await new PostgresRoundRepository(q).lockById(id);
      if (!done) {
        done = true;
        await hook(q);
      }
      return view;
    },
  });
}

// The same for RoundService (the full store).
function afterLockRound(hook: (tx: SqlQueryable) => Promise<void>): (q: SqlQueryable) => RoundStore {
  let done = false;
  return (q) => {
    const repo = new PostgresRoundRepository(q);
    return {
      insertRound: (r) => repo.insertRound(r),
      findLive: () => repo.findLive(),
      findById: (id) => repo.findById(id),
      lockById: async (id) => {
        const view = await repo.lockById(id);
        if (!done) {
          done = true;
          await hook(q);
        }
        return view;
      },
      list: (o) => repo.list(o),
      applyChange: (c) => repo.applyChange(c),
      insertTransition: (t) => repo.insertTransition(t),
      listTransitions: (id) => repo.listTransitions(id),
    };
  };
}

// A transaction runner that changes every audit payload before it is appended: the commit-time check must refuse the draw.
function tamper(inner: UnitOfWork, change: (p: Record<string, unknown>) => Record<string, unknown>): TxRunner {
  return {
    run: (fn) => inner.run((tx) => fn({
      query: tx.query,
      audit: { append: (input) => tx.audit.append({ ...input, payload: change({ ...(input.payload ?? {}) }) as typeof input.payload }), verify: tx.audit.verify },
    } as Tx)),
  };
}

// A pool whose transaction connections record every statement they send (whitespace squeezed).
function recording(inner: SqlPool): { pool: SqlPool; log: string[] } {
  const log: string[] = [];
  const pool: SqlPool = {
    query: (t, v) => inner.query(t, v),
    connect: async (): Promise<SqlClient> => {
      const c = await inner.connect();
      return {
        query: (t, v) => {
          log.push(t.trim().replace(/\s+/g, ' '));
          return c.query(t, v);
        },
        release: (d) => c.release(d),
      };
    },
    end: () => inner.end(),
  };
  return { pool, log };
}
