// Stage 4F: migration 0004 (physical_draws) and the draw repository against a real PostgreSQL test database, with no draw service.
// It proves what the database itself refuses whatever the application does: the drawing state, the source, gapless sequence
// numbers, unique balls, the committed order (all 75 positions, indexed like the domain code), the per-draw audit record and its
// exact payload, append-only rows, and that invalid commitment data can neither enter nor change.
// The draw service and service-level concurrency come in Checkpoint B and C.
import { ENTITLED } from './helpers/entitlement.ts';
import { describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { inspect } from 'node:util';
import { AuditLog } from '../src/lib/audit.ts';
import { PostgresAuditStore } from '../src/db/postgresAuditStore.ts';
import { UnitOfWork, type Tx } from '../src/db/unitOfWork.ts';
import { checksumOf, loadMigrations } from '../src/db/migrate.ts';
import type { SqlPool, SqlQueryable } from '../src/db/pgTypes.ts';
import { CommittedOrder, DrawWriteError, PostgresCommittedOrderReader, PostgresDrawRepository, type NewDraw } from '../src/db/drawRepository.ts';
import { commitBallOrder, createBallOrder, drawSourceFor, newCommitmentSalt, nextBallFromOrder, type DrawMode, type DrawSource } from '../src/domain/draw.ts';
import { RoundService, type ApprovedCommissionSource } from '../src/services/roundService.ts';
import { formatLogLine } from '../src/lib/log.ts';
import { TestDb, pgConfigured, pgTest, type FreshSchema } from './helpers/pgTestDb.ts';
import { useGameFixture } from './helpers/gameFixture.ts';
import { selectPatterns, selectingBeforeStart } from './helpers/patternFixture.ts';

const SECRET = randomBytes(36).toString('base64url');
let db: TestDb;

// P5-B1: every schema gets an active deck first (test/helpers/gameFixture.ts), so rounds can be created and cartelas registered.
const fresh = async (max = 3): Promise<FreshSchema> => {
  const f = await db.fresh({ poolMax: max });
  await useGameFixture(f, { auditSecret: SECRET });
  return f;
};
const uow = (pool: SqlPool) => new UnitOfWork({ pool, auditSecret: SECRET });
const approved: ApprovedCommissionSource = { approvedOperatorBp: async () => 1500 };
// P5-C: a round starts only with a pattern selection: the round services below save the fixture selection first
// (selectingBeforeStart, test/helpers/patternFixture.ts: one round.patterns.set record per started round).
const rounds = (pool: SqlPool) => selectingBeforeStart(new RoundService({ entitlement: ENTITLED, uow: uow(pool), db: pool, sales: { countActiveSales: async () => 1 }, commission: approved }), pool, SECRET);
const count = async (p: SqlQueryable, table: string) => Number((await p.query(`SELECT count(*)::int AS n FROM ${table}`)).rows[0]?.['n']);
const draws = async (p: SqlQueryable, roundId: string) => Number((await p.query(`SELECT count(*)::int AS n FROM physical_draws WHERE round_id = $1`, [roundId])).rows[0]?.['n']);
const verifyChain = (p: SqlPool) => new AuditLog(new PostgresAuditStore(p), SECRET).verify();
const code = (e: unknown) => (e as { code?: string } | null)?.code ?? String(e);

async function failure(p: Promise<unknown>): Promise<unknown> {
  try {
    await p;
  } catch (err) {
    return err;
  }
  return null;
}

// TEST ONLY: the hidden order of a round, read straight from the table. No application code reads it like this.
async function storedOrder(p: SqlQueryable, roundId: string): Promise<{ order: number[]; salt: string; commitment: string; lower: number }> {
  const r = (await p.query(`SELECT array_to_string(ball_order, ',') AS t, array_lower(ball_order, 1) AS lo, order_salt, order_commitment FROM physical_rounds WHERE id = $1`, [roundId])).rows[0];
  return { order: String(r?.['t']).split(',').map(Number), salt: String(r?.['order_salt']), commitment: String(r?.['order_commitment']), lower: Number(r?.['lo']) };
}

// A drawing round of the given mode, started by RoundService.
async function drawingRound(f: FreshSchema, mode: DrawMode): Promise<string> {
  const svc = rounds(f.pool);
  const r = await svc.create({ actorId: 'op-1', drawMode: mode });
  await svc.start({ roundId: r.id, actorId: 'op-1' });
  return r.id;
}

interface DrawInput {
  roundId: string;
  seq: number;
  ball: number;
  source: DrawSource;
  id?: string;
  actor?: string;
}

const INSERT = `INSERT INTO physical_draws (id, round_id, seq, ball, source, drawn_by) VALUES ($1, $2, $3, $4, $5, $6)`;
const insertDraw = (tx: Tx, d: DrawInput & { id: string }) => tx.query(INSERT, [d.id, d.roundId, d.seq, d.ball, d.source, d.actor ?? 'op-1']);
const drawPayload = (d: DrawInput & { id: string }) => ({ drawId: d.id, seq: d.seq, ball: d.ball, source: d.source });

interface AuditOverride {
  action?: string;
  actor?: string;
  roundId?: string;
  payload?: Record<string, unknown>;
  copies?: number; // how many identical audit records (0 = none)
}

// One draw with its approved audit record (or the override), in one UnitOfWork transaction. Returns the draw id.
async function draw(pool: SqlPool, d: DrawInput, o: AuditOverride = {}): Promise<string> {
  const id = d.id ?? randomUUID();
  const full = { ...d, id };
  await uow(pool).run(async (tx) => {
    await insertDraw(tx, full);
    const copies = o.copies ?? 1;
    // A transaction needs at least one audit record; "none" means one unrelated record so the UnitOfWork lets it reach COMMIT.
    if (copies === 0) await tx.audit.append({ actorId: 'op-1', action: 'claim.checked', roundId: d.roundId, payload: { note: 'unrelated' } });
    for (let i = 0; i < copies; i += 1) {
      await tx.audit.append({ actorId: o.actor ?? d.actor ?? 'op-1', action: o.action ?? 'draw.number', roundId: o.roundId ?? d.roundId, payload: o.payload ?? drawPayload(full) });
    }
  });
  return id;
}

// Everything that could carry a hidden value out of an error.
const surfaces = (x: unknown): string[] => [String(x), JSON.stringify(x) ?? '', inspect(x, { depth: 8, showHidden: true }), formatLogLine('error', 'draw failed', { err: x }), x instanceof Error ? (x.stack ?? '') : ''];
function assertNoSecret(err: unknown, secret: { order: number[]; salt: string }): void {
  for (const s of surfaces(err)) {
    assert.ok(!s.includes(secret.salt), `salt leaked: ${s}`);
    assert.ok(!s.includes(secret.order.slice(0, 4).join(',')), `order leaked: ${s}`);
  }
}

describe('migration 0004: physical_draws against a real PostgreSQL test database', () => {
  before(async () => {
    if (pgConfigured) db = await TestDb.open();
  });
  after(async () => {
    await db?.close();
  });

  // ------------------------------------------------------------------ the migration

  pgTest('0004 is applied once with its checksum; the table, constraints and triggers exist', async () => {
    const f = await fresh();
    const m = loadMigrations().find((x) => x.id === '0004');
    assert.ok(m, '0004 is in the migrations folder');
    assert.equal(m.file, '0004_physical_draws.sql');
    const rows = (await f.pool.query(`SELECT id, checksum FROM physical_schema_migrations ORDER BY id`)).rows;
    assert.deepEqual(rows.map((r) => r['id']), ['0001', '0002', '0003', '0004', '0005', '0006', '0007', '0008', '0009', '0010', '0011', '0012', '0013', '0014', '0015', '0016', '0017', '0018', '0019', '0020']);
    assert.equal(rows[3]?.['checksum'], checksumOf(m.sql));
    const trig = (await f.pool.query(`SELECT tgname FROM pg_trigger WHERE tgrelid = 'physical_draws'::regclass AND NOT tgisinternal ORDER BY 1`)).rows.map((r) => r['tgname']);
    assert.deepEqual(trig, ['physical_draws_commit_check', 'physical_draws_insert_guard', 'physical_draws_no_change', 'physical_draws_no_truncate', 'physical_draws_win_check']); // W1c: + 0015
    const cons = (await f.pool.query(`SELECT conname FROM pg_constraint WHERE conrelid = 'physical_draws'::regclass AND contype NOT IN ('n', 't') ORDER BY 1`)).rows.map((r) => r['conname']);
    assert.deepEqual(cons, [
      'physical_draws_actor_ck', 'physical_draws_ball_ck', 'physical_draws_ball_uq', 'physical_draws_id_ck', 'physical_draws_pk',
      'physical_draws_round_fk', 'physical_draws_seq_ck', 'physical_draws_seq_uq', 'physical_draws_source_ck',
    ]);
    const deferred = (await f.pool.query(`SELECT tgdeferrable AND tginitdeferred AS d FROM pg_trigger WHERE tgname = 'physical_draws_commit_check'`)).rows[0]?.['d'];
    assert.equal(deferred, true, 'the audit check runs at COMMIT');
    await f.pool.end();
  });

  // ------------------------------------------------------------------ the committed order: indexing, all 75 positions

  pgTest('array indexing: element n of the stored order is the domain order[n - 1] for all 75 positions; the reader agrees', async () => {
    const f = await fresh();
    const roundId = await drawingRound(f, 'auto');
    const s = await storedOrder(f.pool, roundId);
    assert.equal(s.lower, 1, 'RoundService stores the order with lower bound 1');
    assert.equal(commitBallOrder(s.order, s.salt), s.commitment);
    const sealed = await new PostgresCommittedOrderReader(f.pool).readCommittedOrder(roundId);
    assert.ok(sealed instanceof CommittedOrder);
    const view = await rounds(f.pool).get(roundId);
    assert.equal(sealed.matches(view?.orderCommitment ?? null), true, 'the stored order matches the published commitment');
    for (let n = 1; n <= 75; n += 1) {
      const pg = Number((await f.pool.query(`SELECT ball_order[array_lower(ball_order, 1) + $2::int - 1] AS b FROM physical_rounds WHERE id = $1`, [roundId, n])).rows[0]?.['b']);
      assert.equal(pg, nextBallFromOrder(s.order, n - 1), `position ${n}`);
      assert.equal(sealed.ballAfter(n - 1), pg, `reader, position ${n}`);
    }
    assert.equal(sealed.ballAfter(75), null);
    await f.pool.end();
  });

  for (const mode of ['auto', 'manual-server'] as const) {
    pgTest(`${mode}: all 75 draws follow the committed order; at every position a wrong ball and a wrong sequence number are refused; the 76th is refused`, async () => {
      const f = await fresh();
      const roundId = await drawingRound(f, mode);
      const s = await storedOrder(f.pool, roundId);
      const auditsBefore = await count(f.pool, 'physical_audit');
      for (let n = 1; n <= 75; n += 1) {
        const ball = s.order[n - 1]!;
        if (n < 75) {
          const wrong = s.order[n]!; // the ball AFTER the expected one: undrawn and in range, but out of order
          const e = await failure(draw(f.pool, { roundId, seq: n, ball: wrong, source: 'server' }));
          assert.equal(code(e), '23514', `position ${n}: out of order`);
          assert.match(String((e as Error).message), /does not follow the committed order/);
          assertNoSecret(e, s);
        }
        const g = await failure(draw(f.pool, { roundId, seq: n + 1, ball, source: 'server' }));
        assert.equal(code(g), '23514', `position ${n}: sequence gap`);
        assert.match(String((g as Error).message), new RegExp(`has sequence number ${n}$`));
        await draw(f.pool, { roundId, seq: n, ball, source: 'server' });
      }
      const got = (await f.pool.query(`SELECT seq, ball FROM physical_draws WHERE round_id = $1 ORDER BY seq`, [roundId])).rows;
      assert.deepEqual(got.map((r) => Number(r['ball'])), s.order, 'the history is the committed order');
      assert.deepEqual(got.map((r) => Number(r['seq'])), Array.from({ length: 75 }, (_, i) => i + 1));
      const e76 = await failure(draw(f.pool, { roundId, seq: 76, ball: s.order[0]!, source: 'server' }));
      assert.equal(code(e76), '23514', 'a 76th draw');
      assert.equal(await draws(f.pool, roundId), 75);
      assert.equal(await count(f.pool, 'physical_audit'), auditsBefore + 75, 'one audit record per committed draw, none for the refusals');
      assert.equal((await verifyChain(f.pool)).ok, true);
      await f.pool.end();
    });
  }

  pgTest('an order stored with another lower bound ([0:74]) is still drawn from its first element: indexing follows the array bounds', async () => {
    const f = await fresh();
    const r = await rounds(f.pool).create({ actorId: 'op-1', drawMode: 'auto' });
    const order = createBallOrder();
    const salt = newCommitmentSalt();
    await selectPatterns(f, { auditSecret: SECRET, roundId: r.id }); // P5-C: the start needs a pattern selection
    // Started by hand with a shifted array literal. The 0002 checks accept it: they test the elements, not the bounds.
    await uow(f.pool).run(async (tx) => {
      await tx.query(`SELECT id FROM physical_rounds WHERE id = $1 FOR UPDATE`, [r.id]);
      await tx.query(
        `UPDATE physical_rounds SET state = 'drawing', version = version + 1, started_at = now(), ball_order = $2::smallint[], order_salt = $3, order_commitment = $4 WHERE id = $1`,
        [r.id, `[0:74]={${order.join(',')}}`, salt, commitBallOrder(order, salt)],
      );
      await tx.query(`INSERT INTO physical_round_transitions (round_id, from_state, to_state, command, actor_id) VALUES ($1, 'selling', 'drawing', 'start', 'op-1')`, [r.id]);
      await tx.audit.append({ actorId: 'op-1', action: 'round.started', roundId: r.id, payload: { command: 'start' } });
    });
    const s = await storedOrder(f.pool, r.id);
    assert.equal(s.lower, 0, 'the shifted bounds were stored');
    assert.deepEqual(s.order, [...order]);
    const sealed = await new PostgresCommittedOrderReader(f.pool).readCommittedOrder(r.id);
    assert.ok(sealed?.matches(commitBallOrder(order, salt)));
    assert.equal(sealed?.ballAfter(0), order[0], 'the reader is not shifted');
    assert.equal(code(await failure(draw(f.pool, { roundId: r.id, seq: 1, ball: order[1]!, source: 'server' }))), '23514', 'element [1] is the SECOND ball here');
    for (let n = 1; n <= 75; n += 1) await draw(f.pool, { roundId: r.id, seq: n, ball: order[n - 1]!, source: 'server' });
    assert.equal(await draws(f.pool, r.id), 75);
    await f.pool.end();
  });

  // ------------------------------------------------------------------ manual-keyed

  pgTest('manual-keyed: any undrawn ball in any order; duplicates, out-of-range balls, gaps and the server source are refused', async () => {
    const f = await fresh();
    const roundId = await drawingRound(f, 'manual-keyed');
    assert.equal(await new PostgresCommittedOrderReader(f.pool).readCommittedOrder(roundId), null, 'no hidden order for manual-keyed');
    await draw(f.pool, { roundId, seq: 1, ball: 75, source: 'keyed' });
    await draw(f.pool, { roundId, seq: 2, ball: 1, source: 'keyed' });
    const refusals: Array<[DrawInput, string, RegExp]> = [
      [{ roundId, seq: 3, ball: 75, source: 'keyed' }, '23505', /physical_draws_ball_uq/],
      [{ roundId, seq: 3, ball: 1, source: 'keyed' }, '23505', /physical_draws_ball_uq/],
      [{ roundId, seq: 3, ball: 0, source: 'keyed' }, '23514', /physical_draws_ball_ck/],
      [{ roundId, seq: 3, ball: 76, source: 'keyed' }, '23514', /physical_draws_ball_ck/],
      [{ roundId, seq: 3, ball: -5, source: 'keyed' }, '23514', /physical_draws_ball_ck/],
      [{ roundId, seq: 2, ball: 9, source: 'keyed' }, '23514', /has sequence number 3$/],
      [{ roundId, seq: 4, ball: 9, source: 'keyed' }, '23514', /has sequence number 3$/],
      [{ roundId, seq: 3, ball: 9, source: 'server' }, '23514', /source of a draw must follow the draw mode/],
    ];
    for (const [d, c, m] of refusals) {
      const e = await failure(draw(f.pool, d));
      assert.equal(code(e), c, JSON.stringify(d));
      assert.match(String((e as Error).message), m, JSON.stringify(d));
    }
    assert.equal(await draws(f.pool, roundId), 2);
    // The rest of the balls, in a shuffled order, then a 76th.
    const rest = createBallOrder().filter((b) => b !== 75 && b !== 1);
    for (let i = 0; i < rest.length; i += 1) await draw(f.pool, { roundId, seq: i + 3, ball: rest[i]!, source: 'keyed' });
    assert.equal(await draws(f.pool, roundId), 75);
    const e76 = await failure(draw(f.pool, { roundId, seq: 76, ball: 1, source: 'keyed' }));
    assert.equal(code(e76), '23514', 'a 76th draw');
    assert.equal(await draws(f.pool, roundId), 75);
    assert.equal((await verifyChain(f.pool)).ok, true);
    await f.pool.end();
  });

  pgTest('a server drawn round refuses the keyed source', async () => {
    const f = await fresh();
    const roundId = await drawingRound(f, 'auto');
    const s = await storedOrder(f.pool, roundId);
    const e = await failure(draw(f.pool, { roundId, seq: 1, ball: s.order[0]!, source: 'keyed' }));
    assert.equal(code(e), '23514');
    assert.match(String((e as Error).message), /source of a draw must follow the draw mode/);
    assert.equal(await draws(f.pool, roundId), 0);
    await f.pool.end();
  });

  // ------------------------------------------------------------------ round state

  pgTest('draws only while drawing: selling, paused and cancelled rounds and an unknown round are refused; resume draws again', async () => {
    const f = await fresh();
    const svc = rounds(f.pool);
    for (const mode of ['auto', 'manual-keyed'] as const) {
      const source = drawSourceFor(mode);
      const r = await svc.create({ actorId: 'op-1', drawMode: mode });
      const selling = await failure(draw(f.pool, { roundId: r.id, seq: 1, ball: 5, source }));
      assert.equal(code(selling), '23514', `${mode}: selling`);
      assert.match(String((selling as Error).message), /is selling, draws are allowed only while drawing/);

      await svc.start({ roundId: r.id, actorId: 'op-1' });
      const first = mode === 'auto' ? (await storedOrder(f.pool, r.id)).order : [5, 6, 7];
      await draw(f.pool, { roundId: r.id, seq: 1, ball: first[0]!, source });

      await svc.pause({ roundId: r.id, actorId: 'op-1' });
      const paused = await failure(draw(f.pool, { roundId: r.id, seq: 2, ball: first[1]!, source }));
      assert.equal(code(paused), '23514', `${mode}: paused`);
      assert.match(String((paused as Error).message), /is paused, draws are allowed only while drawing/);

      await svc.resume({ roundId: r.id, actorId: 'op-1' });
      await draw(f.pool, { roundId: r.id, seq: 2, ball: first[1]!, source });

      await svc.cancel({ roundId: r.id, actorId: 'admin-1', role: 'main_admin', reason: 'test' });
      const cancelled = await failure(draw(f.pool, { roundId: r.id, seq: 3, ball: first[2]!, source }));
      assert.equal(code(cancelled), '23514', `${mode}: cancelled`);
      assert.match(String((cancelled as Error).message), /is cancelled, draws are allowed only while drawing/);
      assert.equal(await draws(f.pool, r.id), 2, `${mode}: the history stays on record`);
    }
    const unknown = await failure(draw(f.pool, { roundId: 'no-such-round', seq: 1, ball: 5, source: 'keyed' }));
    assert.equal(code(unknown), '23503');
    assert.equal(await count(f.pool, 'physical_draws'), 4);
    assert.equal((await verifyChain(f.pool)).ok, true);
    await f.pool.end();
  });

  // ------------------------------------------------------------------ the audit record, checked at COMMIT

  pgTest('commit-time audit check: a missing, mismatched or extra-field draw.number record rolls the draw back; an exact one commits', async () => {
    const f = await fresh();
    const roundId = await drawingRound(f, 'manual-keyed');
    const otherRound = 'other-round'; // the audit record's round id is plain text: any other id
    const id = 'draw-1';
    const exact = { drawId: id, seq: 1, ball: 9, source: 'keyed' };
    const d: DrawInput = { roundId, seq: 1, ball: 9, source: 'keyed', id };
    const cases: Array<[string, AuditOverride]> = [
      ['no draw.number record', { copies: 0 }],
      ['two matching records', { copies: 2 }],
      ['another draw id', { payload: { ...exact, drawId: 'draw-2' } }],
      ['another ball', { payload: { ...exact, ball: 10 } }],
      ['another sequence number', { payload: { ...exact, seq: 2 } }],
      ['another source', { payload: { ...exact, source: 'server' } }],
      ['the sequence number as text', { payload: { ...exact, seq: '1' } }],
      ['the approved key "sequence" (the audit chain redacts it)', { payload: { drawId: id, sequence: 1, ball: 9, source: 'keyed' } }],
      ['the ball as text', { payload: { ...exact, ball: '9' } }],
      ['an extra field', { payload: { ...exact, order: 'hidden' } }],
      ['a missing field', { payload: { drawId: id, seq: 1, ball: 9 } }],
      ['another actor', { actor: 'op-2' }],
      ['another round', { roundId: otherRound }],
      ['another action', { action: 'draw.started' }],
    ];
    const auditsBefore = await count(f.pool, 'physical_audit');
    for (const [why, o] of cases) {
      const e = await failure(draw(f.pool, d, o));
      assert.equal(code(e), '23514', why);
      assert.match(String((e as Error).message), /needs exactly one matching draw\.number audit record from the same transaction/, why);
      assert.equal(await draws(f.pool, roundId), 0, `${why}: no draw kept`);
      assert.equal(await count(f.pool, 'physical_audit'), auditsBefore, `${why}: no audit record kept`);
    }
    assert.equal((await verifyChain(f.pool)).ok, true, 'the chain is intact after every refusal');
    await draw(f.pool, d);
    assert.equal(await draws(f.pool, roundId), 1);
    const a = (await f.pool.query(`SELECT action, actor_id, round_id, payload FROM physical_audit ORDER BY seq DESC LIMIT 1`)).rows[0];
    assert.equal(a?.['action'], 'draw.number');
    assert.equal(a?.['actor_id'], 'op-1');
    assert.equal(a?.['round_id'], roundId);
    assert.deepEqual(JSON.parse(String(a?.['payload'])), exact);
    assert.equal((await verifyChain(f.pool)).ok, true);
    await f.pool.end();
  });

  // ------------------------------------------------------------------ append-only

  pgTest('a draw row never changes or disappears', async () => {
    const f = await fresh();
    const roundId = await drawingRound(f, 'manual-keyed');
    await draw(f.pool, { roundId, seq: 1, ball: 9, source: 'keyed' });
    for (const sql of [`UPDATE physical_draws SET ball = 10`, `UPDATE physical_draws SET drawn_at = now()`, `DELETE FROM physical_draws`]) {
      const e = await failure(f.pool.query(sql));
      assert.match(String((e as Error).message), /physical_draws is append-only/, sql);
    }
    // W1c: physical_win_candidates (0015) references the draws, so a plain TRUNCATE is refused by the foreign key first; with CASCADE
    // the append-only triggers refuse it (the draws' own or the candidates').
    assert.match(String((await failure(f.pool.query(`TRUNCATE physical_draws`)) as Error).message), /cannot truncate a table referenced in a foreign key constraint/);
    assert.match(String((await failure(f.pool.query(`TRUNCATE physical_draws CASCADE`)) as Error).message), /(physical_draws|physical_win_candidates) is append-only/);
    assert.equal(Number((await f.pool.query(`SELECT ball FROM physical_draws`)).rows[0]?.['ball']), 9);
    await f.pool.end();
  });

  // ------------------------------------------------------------------ commitment data cannot enter or change

  pgTest('invalid commitment data cannot enter a round, and a stored order, salt or commitment can never change', async () => {
    const f = await fresh();
    const svc = rounds(f.pool);
    const order = createBallOrder();
    const salt = newCommitmentSalt();
    const lit = `{${order.join(',')}}`;
    const startWith = async (roundId: string, set: string, values: unknown[]) =>
      uow(f.pool).run(async (tx) => {
        await tx.query(`SELECT id FROM physical_rounds WHERE id = $1 FOR UPDATE`, [roundId]);
        await tx.query(`UPDATE physical_rounds SET state = 'drawing', version = version + 1, started_at = now(), ${set} WHERE id = $1`, [roundId, ...values]);
        await tx.query(`INSERT INTO physical_round_transitions (round_id, from_state, to_state, command, actor_id) VALUES ($1, 'selling', 'drawing', 'start', 'op-1')`, [roundId]);
        await tx.audit.append({ actorId: 'op-1', action: 'round.started', roundId, payload: { command: 'start' } });
      });

    const r = await svc.create({ actorId: 'op-1', drawMode: 'auto' });
    const swapped = [...order];
    [swapped[0], swapped[1]] = [swapped[1]!, swapped[0]!];
    const dup = [...order.slice(0, 74), order[0]!];
    const entering: Array<[string, string, unknown[]]> = [
      ['a commitment of another order', `ball_order = $2::smallint[], order_salt = $3, order_commitment = $4`, [lit, salt, commitBallOrder(swapped, salt)]],
      ['a commitment of another salt', `ball_order = $2::smallint[], order_salt = $3, order_commitment = $4`, [lit, salt, commitBallOrder(order, newCommitmentSalt())]],
      ['a malformed commitment', `ball_order = $2::smallint[], order_salt = $3, order_commitment = $4`, [lit, salt, 'z'.repeat(64)]],
      ['an order with a repeated ball', `ball_order = $2::smallint[], order_salt = $3, order_commitment = $4`, [`{${dup.join(',')}}`, salt, 'a'.repeat(64)]],
      ['an order without a commitment', `ball_order = $2::smallint[], order_salt = $3`, [lit, salt]],
      ['no order at all', `order_salt = $2`, [salt]],
    ];
    for (const [why, set, values] of entering) {
      assert.equal(code(await failure(startWith(r.id, set, values))), '23514', why);
      assert.equal((await svc.get(r.id))?.state, 'selling', `${why}: the round did not start`);
    }

    const keyed = await svc.create({ actorId: 'op-1', drawMode: 'manual-keyed' }).catch(() => null);
    assert.equal(keyed, null, 'only one live round at a time');

    await svc.start({ roundId: r.id, actorId: 'op-1' });
    const before = await storedOrder(f.pool, r.id);
    const changing: Array<[string, string, unknown[]]> = [
      ['a new order', `ball_order = $2::smallint[]`, [lit]],
      ['a new salt', `order_salt = $2`, [newCommitmentSalt()]],
      ['a new commitment', `order_commitment = $2`, ['0'.repeat(64)]],
      ['order, salt and commitment together', `ball_order = $2::smallint[], order_salt = $3, order_commitment = $4`, [lit, salt, commitBallOrder(order, salt)]],
    ];
    for (const [why, set, values] of changing) {
      const pauseWith = uow(f.pool).run(async (tx) => {
        await tx.query(`SELECT id FROM physical_rounds WHERE id = $1 FOR UPDATE`, [r.id]);
        await tx.query(`UPDATE physical_rounds SET state = 'paused', version = version + 1, ${set} WHERE id = $1`, [r.id, ...values]);
        await tx.query(`INSERT INTO physical_round_transitions (round_id, from_state, to_state, command, actor_id) VALUES ($1, 'drawing', 'paused', 'pause', 'op-1')`, [r.id]);
        await tx.audit.append({ actorId: 'op-1', action: 'round.paused', roundId: r.id, payload: { command: 'pause' } });
      });
      const e = await failure(pauseWith);
      assert.equal(code(e), '23514', why);
      assert.match(String((e as Error).message), /fixed once the round has started/, why);
    }
    const plain = await failure(f.pool.query(`UPDATE physical_rounds SET order_salt = $2 WHERE id = $1`, [r.id, newCommitmentSalt()]));
    assert.equal(code(plain), '23514', 'an update without a state change');
    assert.deepEqual(await storedOrder(f.pool, r.id), before, 'the stored order, salt and commitment are unchanged');

    // A manual-keyed round can never hold an order: start one by hand with an order and see it refused.
    await svc.cancel({ roundId: r.id, actorId: 'admin-1', role: 'main_admin', reason: 'test' });
    const k = await svc.create({ actorId: 'op-1', drawMode: 'manual-keyed' });
    assert.equal(code(await failure(startWith(k.id, `ball_order = $2::smallint[], order_salt = $3, order_commitment = $4`, [lit, salt, commitBallOrder(order, salt)]))), '23514', 'manual-keyed with an order');
    await svc.start({ roundId: k.id, actorId: 'op-1' });
    const kv = (await f.pool.query(`SELECT ball_order, order_salt, order_commitment FROM physical_rounds WHERE id = $1`, [k.id])).rows[0];
    assert.deepEqual([kv?.['ball_order'], kv?.['order_salt'], kv?.['order_commitment']], [null, null, null]);
    assert.equal((await verifyChain(f.pool)).ok, true);
    await f.pool.end();
  });

  // ------------------------------------------------------------------ the repository on real SQL

  pgTest('PostgresDrawRepository: insert, history in sequence order, count; refusals come back cleaned and carry no hidden value', async () => {
    const f = await fresh();
    const roundId = await drawingRound(f, 'auto');
    const s = await storedOrder(f.pool, roundId);
    const write = (d: NewDraw) =>
      uow(f.pool).run(async (tx) => {
        const v = await new PostgresDrawRepository(tx).insertDraw(d);
        await tx.audit.append({ actorId: d.drawnBy, action: 'draw.number', roundId: d.roundId, payload: { drawId: d.id, seq: d.sequence, ball: d.ball, source: d.source } });
        return v;
      });
    const nd = (sequence: number, ball: number): NewDraw => ({ id: randomUUID(), roundId, sequence, ball, source: 'server', drawnBy: 'op-1' });

    for (let n = 1; n <= 3; n += 1) {
      const v = await write(nd(n, s.order[n - 1]!));
      assert.equal(v.sequence, n);
      assert.equal(v.ball, s.order[n - 1]);
      assert.equal(v.source, 'server');
      assert.ok(!Number.isNaN(Date.parse(v.drawnAt)));
    }
    const repo = new PostgresDrawRepository(f.pool);
    assert.deepEqual((await repo.listDraws(roundId)).map((d) => [d.sequence, d.ball]), [1, 2, 3].map((n) => [n, s.order[n - 1]]));
    assert.equal(await repo.countDraws(roundId), 3);

    const outOfOrder = await failure(write(nd(4, s.order[10]!)));
    assert.ok(outOfOrder instanceof DrawWriteError, String(outOfOrder));
    assert.equal(outOfOrder.code, '23514');
    assert.equal(outOfOrder.message, `physical_draws: the ball does not follow the committed order of round ${roundId}`);
    assertNoSecret(outOfOrder, s);

    const duplicateBall = await failure(write(nd(4, s.order[0]!)));
    assert.ok(duplicateBall instanceof DrawWriteError);
    assert.equal(duplicateBall.code, '23514', 'the order check refuses a drawn ball before the unique index is reached');

    const dupId = randomUUID();
    await write({ ...nd(4, s.order[3]!), id: dupId });
    const sameId = await failure(write({ ...nd(5, s.order[4]!), id: dupId }));
    assert.ok(sameId instanceof DrawWriteError);
    assert.equal(sameId.code, '23505');
    assert.equal(sameId.constraint, 'physical_draws_pk');
    for (const t of surfaces(sameId)) assert.ok(!/Key \(|already exists/.test(t), t);
    assertNoSecret(sameId, s);

    assert.equal(await repo.countDraws(roundId), 4);
    assert.equal((await verifyChain(f.pool)).ok, true);
    await f.pool.end();
  });

  // ------------------------------------------------------------------ concurrent inserts (the database alone)

  pgTest('two transactions inserting the same next draw at once: exactly one commits, ten times, for both sources', async () => {
    const f = await fresh(2);
    const other = f.makePool(2);
    for (const mode of ['manual-keyed', 'auto'] as const) {
      const roundId = await drawingRound(f, mode);
      const s = mode === 'auto' ? (await storedOrder(f.pool, roundId)).order : createBallOrder();
      const source = drawSourceFor(mode);
      for (let n = 1; n <= 10; n += 1) {
        // Keyed: two different balls for the same sequence number. Server: the same expected ball twice.
        const a = draw(f.pool, { roundId, seq: n, ball: s[n - 1]!, source });
        const b = draw(other, { roundId, seq: n, ball: mode === 'auto' ? s[n - 1]! : s[n + 30]!, source });
        const results = await Promise.allSettled([a, b]);
        assert.equal(results.filter((x) => x.status === 'fulfilled').length, 1, `${mode} draw ${n}: one winner`);
        const lost = results.find((x) => x.status === 'rejected');
        assert.ok(['23514', '23505'].includes(code((lost as PromiseRejectedResult).reason)), `${mode} draw ${n}: ${String((lost as PromiseRejectedResult).reason)}`);
        assert.equal(await draws(f.pool, roundId), n);
      }
      const seqs = (await f.pool.query(`SELECT seq FROM physical_draws WHERE round_id = $1 ORDER BY seq`, [roundId])).rows.map((r) => Number(r['seq']));
      assert.deepEqual(seqs, Array.from({ length: 10 }, (_, i) => i + 1), `${mode}: gapless`);
      await rounds(f.pool).cancel({ roundId, actorId: 'admin-1', role: 'main_admin', reason: 'next mode' });
    }
    assert.equal((await verifyChain(f.pool)).ok, true);
    await other.end();
    await f.pool.end();
  });
});
