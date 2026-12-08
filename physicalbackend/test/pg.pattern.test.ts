// P5-C: winning pattern selections against a real PostgreSQL test database (migration 0009, PatternService, RoundService.start).
// Every schema gets an active deck first (test/helpers/gameFixture.ts: F = 2 audit records). Direct SQL runs on a client of the
// test's own pt_<random> schema, inside a transaction it rolls back or commits itself.
import { ENTITLED } from './helpers/entitlement.ts';
import { describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { PostgresAuditStore } from '../src/db/postgresAuditStore.ts';
import { loadMigrations, runMigrations } from '../src/db/migrate.ts';
import type { SqlClient, SqlPool, SqlQueryable } from '../src/db/pgTypes.ts';
import { UnitOfWork, type Tx } from '../src/db/unitOfWork.ts';
import { PATTERNS, PATTERN_IDS } from '../src/domain/patterns.ts';
import { AuditLog } from '../src/lib/audit.ts';
import { PatternService, PatternServiceError } from '../src/services/patternService.ts';
import { RoundPatternsNotSetError, RoundService, type ActiveSalesCounter } from '../src/services/roundService.ts';
import { FIXTURE_AUDIT_RECORDS as F, useGameFixture } from './helpers/gameFixture.ts';
import { PATTERN_FIXTURE_AUDIT_RECORDS, insertSelectionSql, selectPatterns } from './helpers/patternFixture.ts';
import { TestDb, pgConfigured, pgTest, type FreshSchema } from './helpers/pgTestDb.ts';

const SECRET = randomBytes(36).toString('base64url');
const OP = 1500;
const ADMIN = 'admin-1';
let db: TestDb;

const sold = (n: number): ActiveSalesCounter => ({ countActiveSales: async () => n });
const uow = (pool: SqlPool) => new UnitOfWork({ pool, auditSecret: SECRET });
const rounds = (pool: SqlPool) => new RoundService({ entitlement: ENTITLED, uow: uow(pool), db: pool, sales: sold(3), commission: { approvedOperatorBp: async () => OP } });
const patterns = (pool: SqlPool, runner: Runner = uow(pool)) => new PatternService({ uow: runner, db: pool });
const count = async (p: SqlPool, sql: string, values: unknown[] = []) => Number((await p.query(sql, values)).rows[0]?.['n']);
const verifyChain = (p: SqlPool) => new AuditLog(new PostgresAuditStore(p), SECRET).verify();
const save = (pool: SqlPool, roundId: string, over: Record<string, unknown> = {}) =>
  patterns(pool).set({ actorId: ADMIN, roundId, patterns: ['corners', 'row1'], expectedRevision: 0, clientRequestId: `req-${randomBytes(6).toString('hex')}`, ...over } as never);
const codeOf = (e: unknown) => String((e as { code?: unknown }).code);
const one = async (p: SqlQueryable, sql: string, values: unknown[] = []) => (await p.query(sql, values)).rows[0]?.['v'];
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
type Runner = { run<T>(fn: (tx: Tx) => Promise<T>): Promise<T> };

// ------------------------------------------------------------------ the barrier (as in test/pg.deck.test.ts, plus the held pid)

class HeldRollback extends Error {
  constructor() {
    super('held operation rolled back by the test');
    this.name = 'HeldRollback';
  }
}

// A UnitOfWork whose transaction stops right after the first statement matching `after` (whitespace squeezed) until released.
function hold(pool: SqlPool, after: RegExp) {
  let reach!: (pid: number) => void;
  let decide!: (o: 'commit' | 'rollback') => void;
  const reached = new Promise<number>((r) => (reach = r));
  const decision = new Promise<'commit' | 'rollback'>((r) => (decide = r));
  const inner = uow(pool);
  const runner: Runner = {
    run: (fn) => inner.run(async (tx) => {
      let fired = false;
      const held: Tx = {
        audit: tx.audit,
        query: async (text: string, values?: unknown[]) => {
          const res = await tx.query(text, values);
          if (!fired && after.test(text.replace(/\s+/g, ' ').trim())) {
            fired = true;
            reach(Number((await tx.query('SELECT pg_backend_pid() AS pid')).rows[0]?.['pid']));
            if ((await decision) === 'rollback') throw new HeldRollback();
          }
          return res;
        },
      };
      return fn(held);
    }),
  };
  return { runner, reached, release: (o: 'commit' | 'rollback') => decide(o) };
}

type Settled<T> = { ok: true; value: T } | { ok: false; error: unknown };
const settle = <T>(p: Promise<T>): Promise<Settled<T>> => p.then((value) => ({ ok: true as const, value }), (error: unknown) => ({ ok: false as const, error }));
const PENDING = Symbol('pending');
const within = <T>(p: Promise<T>, ms: number): Promise<T | typeof PENDING> => Promise.race<T | typeof PENDING>([p, sleep(ms).then(() => PENDING as typeof PENDING)]);
const value = <T>(s: Settled<T>): T => {
  if (!s.ok) throw s.error;
  return s.value;
};
// Waits = a backend blocked by the held pid (pg_blocking_pids), still pending after 300 ms. Scoped to the test's own backends.
async function assertWaits<T>(f: FreshSchema, s: Promise<Settled<T>>, pid: number): Promise<void> {
  let seen = 0;
  for (let i = 0; i < 50 && seen === 0; i += 1) {
    seen = Number(await one(f.pool, 'SELECT count(*)::int AS v FROM pg_stat_activity WHERE $1 = ANY (pg_blocking_pids(pid))', [pid]));
    if (seen === 0) await sleep(100);
  }
  assert.ok(seen > 0, `a backend is blocked by the held pid ${pid}`);
  assert.equal(await within(s, 300), PENDING, 'still pending after 300 ms');
}
const PATTERN_INSERT = /^INSERT INTO physical_round_patterns/;
const ROUND_UPDATE = /^UPDATE physical_rounds SET/;
const savedBy = (pool: SqlPool, roundId: string, runner: Runner, over: Record<string, unknown>) =>
  new PatternService({ uow: runner, db: pool }).set({ actorId: ADMIN, roundId, patterns: ['row1'], expectedRevision: 0, clientRequestId: 'held-req-0001', ...over } as never);

async function fresh(max = 4): Promise<FreshSchema> {
  const f = await db.fresh({ poolMax: max });
  await useGameFixture(f, { auditSecret: SECRET });
  return f;
}

async function newRound(f: FreshSchema, drawMode: 'auto' | 'manual-keyed' = 'auto'): Promise<string> {
  return (await rounds(f.pool).create({ actorId: 'op-1', drawMode })).id;
}

// Runs fn on one client inside BEGIN; rolls back unless fn returns 'commit'. Returns the error fn (or COMMIT) raised, or null.
async function inTx(f: FreshSchema, fn: (c: SqlClient) => Promise<'commit' | void>): Promise<unknown> {
  const c = await f.pool.connect();
  try {
    await c.query('BEGIN');
    const end = await fn(c);
    await c.query(end === 'commit' ? 'COMMIT' : 'ROLLBACK');
    return null;
  } catch (err) {
    await c.query('ROLLBACK').catch(() => undefined);
    return err;
  } finally {
    c.release();
  }
}

const insertRaw = (c: SqlClient, roundId: string, revision: number, p: unknown, setBy = ADMIN, req = `raw-${randomBytes(5).toString('hex')}`) =>
  c.query('INSERT INTO physical_round_patterns (round_id, revision, patterns, set_by, client_request_id) VALUES ($1, $2, $3::text[], $4, $5)', [roundId, revision, p, setBy, req]);
const appendAudit = (c: SqlClient, actorId: string, roundId: string, payload: Record<string, unknown>) =>
  new AuditLog(new PostgresAuditStore(c as never), SECRET).append({ actorId, action: 'round.patterns.set', roundId, payload });

describe('P5-C winning patterns against a real PostgreSQL test database', () => {
  before(async () => {
    if (pgConfigured) db = await TestDb.open();
  });
  after(async () => {
    await db?.close();
  });

  pgTest('P1 the SQL definitions are the domain definitions: ids, order, positions; the validity check', async () => {
    const f = await db.fresh({ poolMax: 2 });
    assert.deepEqual((await f.pool.query('SELECT physical_pattern_codes() AS c')).rows[0]?.['c'], [...PATTERN_IDS]);
    for (const p of PATTERNS) {
      const r = await f.pool.query('SELECT physical_pattern_positions($1) AS p', [p.id]);
      assert.deepEqual(r.rows[0]?.['p'], [...p.positions], p.id);
    }
    assert.equal((await f.pool.query(`SELECT physical_pattern_positions('row6') AS p`)).rows[0]?.['p'], null);
    const valid = async (v: unknown) => (await f.pool.query('SELECT physical_patterns_valid($1::text[]) AS ok', [v])).rows[0]?.['ok'];
    assert.equal(await valid(['row1', 'corners']), true);
    assert.equal(await valid([...PATTERN_IDS]), true);
    for (const bad of [['corners', 'row1'], [], ['row1', 'row1'], ['row6'], ['ROW1'], [null], null]) assert.equal(await valid(bad), false, JSON.stringify(bad));
  });

  pgTest('P2 a save writes revision 1 and one matching audit record; the next save revision 2; the chain verifies', async () => {
    const f = await fresh();
    const id = await newRound(f);
    const a = await save(f.pool, id);
    assert.equal(a.replayed, false);
    assert.equal(a.selection.revision, 1);
    assert.deepEqual(a.selection.patterns, ['row1', 'corners']);
    const b = await save(f.pool, id, { patterns: ['diag2'], expectedRevision: 1 });
    assert.equal(b.selection.revision, 2);
    const rows = (await f.pool.query('SELECT revision, patterns, set_by FROM physical_round_patterns WHERE round_id = $1 ORDER BY revision', [id])).rows;
    assert.deepEqual(rows, [{ revision: 1, patterns: ['row1', 'corners'], set_by: ADMIN }, { revision: 2, patterns: ['diag2'], set_by: ADMIN }]);
    const audits = (await f.pool.query(`SELECT actor_id, round_id, payload FROM physical_audit WHERE action = 'round.patterns.set' ORDER BY seq`)).rows;
    assert.deepEqual(audits.map((r) => [r['actor_id'], r['round_id'], typeof r['payload'] === 'string' ? JSON.parse(r['payload'] as string) : r['payload']]), [
      [ADMIN, id, { roundId: id, revision: 1, patterns: ['row1', 'corners'] }],
      [ADMIN, id, { roundId: id, revision: 2, patterns: ['diag2'] }],
    ]);
    const v = await verifyChain(f.pool);
    assert.equal(v.ok, true);
    if (v.ok) assert.equal(v.count, F + 1 + 2, 'fixture, round.created, two saves');
    const current = await patterns(f.pool).get(id, { withPrevious: false });
    assert.equal(current.selection.revision, 2);
  });

  pgTest('P3 a revision is never changed or removed', async () => {
    const f = await fresh();
    const id = await newRound(f);
    await save(f.pool, id);
    for (const sql of [`UPDATE physical_round_patterns SET patterns = '{row2}'`, 'DELETE FROM physical_round_patterns', 'TRUNCATE physical_round_patterns']) {
      await assert.rejects(f.pool.query(sql), sql);
    }
    assert.equal(await count(f.pool, 'SELECT count(*)::int AS n FROM physical_round_patterns'), 1);
  });

  pgTest('P4 the insert guard: the next revision only, while selling; the time and transaction are stamped by the database', async () => {
    const f = await fresh();
    const id = await newRound(f);
    const skip = await inTx(f, async (c) => void (await insertRaw(c, id, 2, ['row1'])));
    assert.equal((skip as { constraint?: string }).constraint, 'physical_round_patterns_next_revision');
    const zero = await inTx(f, async (c) => void (await insertRaw(c, id, 0, ['row1'])));
    assert.equal((zero as { constraint?: string }).constraint, 'physical_round_patterns_next_revision');
    const stamped = await inTx(f, async (c) => {
      await c.query(`INSERT INTO physical_round_patterns (round_id, revision, patterns, set_by, client_request_id, set_at) VALUES ($1, 1, '{row1}', $2, 'stamp-req-1', '2000-01-01Z')`, [id, ADMIN]);
      const r = (await c.query('SELECT set_at > now() - interval \'1 minute\' AS recent, tx_id = pg_current_xact_id() AS same FROM physical_round_patterns WHERE round_id = $1', [id])).rows[0];
      assert.deepEqual(r, { recent: true, same: true });
    });
    assert.equal(stamped, null);
    await rounds(f.pool).cancel({ role: 'main_admin', roundId: id, actorId: 'admin-2', reason: 'test' });
    const locked = await inTx(f, async (c) => void (await insertRaw(c, id, 1, ['row1'])));
    assert.equal((locked as { constraint?: string }).constraint, 'physical_round_patterns_locked');
    const unknown = await inTx(f, async (c) => void (await insertRaw(c, 'no-such-round', 1, ['row1'])));
    assert.equal((unknown as { constraint?: string }).constraint, 'physical_round_patterns_round_fk');
  });

  pgTest('P5 the commit check: exactly one matching round.patterns.set record from the same transaction', async () => {
    const f = await fresh();
    const id = await newRound(f);
    const payload = { roundId: id, revision: 1, patterns: ['row1'] };
    const cases: Array<[string, (c: SqlClient) => Promise<void>]> = [
      ['no audit record', async () => undefined],
      ['another actor', async (c) => void (await appendAudit(c, 'admin-2', id, payload))],
      ['another revision in the payload', async (c) => void (await appendAudit(c, ADMIN, id, { ...payload, revision: 2 }))],
      ['other patterns in the payload', async (c) => void (await appendAudit(c, ADMIN, id, { ...payload, patterns: ['row2'] }))],
      ['an extra payload field', async (c) => void (await appendAudit(c, ADMIN, id, { ...payload, pin: 'x' }))],
      ['two records', async (c) => { await appendAudit(c, ADMIN, id, payload); await appendAudit(c, ADMIN, id, payload); }],
    ];
    for (const [name, audit] of cases) {
      const err = await inTx(f, async (c) => {
        await insertRaw(c, id, 1, ['row1']);
        await audit(c);
        return 'commit';
      });
      assert.ok(err !== null, name);
      assert.equal(codeOf(err), '23514', name);
    }
    assert.equal(await count(f.pool, 'SELECT count(*)::int AS n FROM physical_round_patterns'), 0);
    const ok = await inTx(f, async (c) => {
      await insertRaw(c, id, 1, ['row1']);
      await appendAudit(c, ADMIN, id, payload);
      return 'commit';
    });
    assert.equal(ok, null);
    assert.equal(await count(f.pool, 'SELECT count(*)::int AS n FROM physical_round_patterns'), 1);
  });

  pgTest('P6 the CHECKs: a stored selection is valid and canonical; the actor and request id have the approved shape', async () => {
    const f = await fresh();
    const id = await newRound(f);
    for (const bad of [['corners', 'row1'], [], ['row1', 'row1'], ['row6']]) {
      const err = await inTx(f, async (c) => void (await insertRaw(c, id, 1, bad)));
      assert.equal((err as { constraint?: string }).constraint, 'physical_round_patterns_patterns_ck', JSON.stringify(bad));
    }
    assert.equal(((await inTx(f, async (c) => void (await insertRaw(c, id, 1, ['row1'], 'bad actor')))) as { constraint?: string }).constraint, 'physical_round_patterns_actor_ck');
    assert.equal(((await inTx(f, async (c) => void (await insertRaw(c, id, 1, ['row1'], ADMIN, 'short')))) as { constraint?: string }).constraint, 'physical_round_patterns_request_ck');
  });

  pgTest('P7 a round starts only with a selection: the service says patterns_not_set, the database refuses it as well', async () => {
    const f = await fresh();
    const id = await newRound(f);
    await assert.rejects(rounds(f.pool).start({ roundId: id, actorId: 'op-1' }), (e: unknown) => e instanceof RoundPatternsNotSetError && e.code === 'patterns_not_set');
    assert.equal((await f.pool.query('SELECT state FROM physical_rounds WHERE id = $1', [id])).rows[0]?.['state'], 'selling');
    const direct = await inTx(f, async (c) => void (await c.query(`UPDATE physical_rounds SET state = 'drawing', version = version + 1 WHERE id = $1`, [id])));
    assert.equal((direct as { constraint?: string }).constraint, 'physical_rounds_patterns_required');
    await selectPatterns(f, { auditSecret: SECRET, roundId: id });
    const started = await rounds(f.pool).start({ roundId: id, actorId: 'op-1' });
    assert.equal(started.state, 'drawing');
    const v = await verifyChain(f.pool);
    assert.equal(v.ok, true);
    if (v.ok) assert.equal(v.count, F + 1 + PATTERN_FIXTURE_AUDIT_RECORDS + 1);
  });

  pgTest('P8 after the start: a new save is patterns_locked; a repeat of the original request is still answered', async () => {
    const f = await fresh();
    const id = await newRound(f);
    const req = 'p8-request-01';
    await save(f.pool, id, { clientRequestId: req });
    await rounds(f.pool).start({ roundId: id, actorId: 'op-1' });
    await assert.rejects(save(f.pool, id, { expectedRevision: 1 }), (e: unknown) => e instanceof PatternServiceError && e.code === 'patterns_locked');
    const again = await save(f.pool, id, { clientRequestId: req });
    assert.equal(again.replayed, true);
    assert.equal(again.selection.locked, true);
    assert.equal(again.selection.revision, 1);
    await assert.rejects(save(f.pool, id, { clientRequestId: req, actorId: 'admin-2' }), (e: unknown) => e instanceof PatternServiceError && e.code === 'idempotency_conflict');
    assert.equal(await count(f.pool, 'SELECT count(*)::int AS n FROM physical_round_patterns'), 1);
  });

  pgTest('P9 two admins save on the same revision at once: one new revision, the other version_conflict', async () => {
    const f = await fresh(6);
    const id = await newRound(f);
    const other = f.makePool(3);
    const results = await Promise.allSettled([save(f.pool, id, { patterns: ['row1'] }), save(other, id, { actorId: 'admin-2', patterns: ['row2'] })]);
    const ok = results.filter((r) => r.status === 'fulfilled');
    const refused = results.filter((r): r is PromiseRejectedResult => r.status === 'rejected');
    assert.equal(ok.length, 1);
    assert.equal(refused.length, 1);
    assert.equal(codeOf(refused[0]!.reason), 'version_conflict');
    assert.equal(await count(f.pool, 'SELECT count(*)::int AS n FROM physical_round_patterns'), 1);
  });

  pgTest('P10 the same request sent twice at once: one new revision and one replay of it, one audit record', async () => {
    const f = await fresh(6);
    const id = await newRound(f);
    const other = f.makePool(3);
    const req = 'p10-request-1';
    const [a, b] = await Promise.all([save(f.pool, id, { clientRequestId: req }), save(other, id, { clientRequestId: req })]);
    assert.deepEqual([a.replayed, b.replayed].sort(), [false, true]);
    assert.equal(a.selection.revision, 1);
    assert.equal(b.selection.revision, 1);
    assert.equal(await count(f.pool, `SELECT count(*)::int AS n FROM physical_audit WHERE action = 'round.patterns.set'`), 1);
  });

  pgTest('P11 a save and a start at once: either the save lands first and the round starts with it, or the save is patterns_locked', async () => {
    for (let i = 0; i < 3; i++) {
      const f = await fresh(6);
      const id = await newRound(f);
      await save(f.pool, id, { patterns: ['row1'] });
      const other = f.makePool(3);
      const [s, st] = await Promise.allSettled([save(other, id, { patterns: ['row2'], expectedRevision: 1 }), rounds(f.pool).start({ roundId: id, actorId: 'op-1' })]);
      assert.equal(st.status, 'fulfilled', 'the start always goes ahead: the round has revision 1');
      const revisions = await count(f.pool, 'SELECT count(*)::int AS n FROM physical_round_patterns WHERE round_id = $1', [id]);
      if (s.status === 'fulfilled') assert.equal(revisions, 2);
      else {
        assert.equal(codeOf(s.reason), 'patterns_locked');
        assert.equal(revisions, 1);
      }
      const v = await verifyChain(f.pool);
      assert.equal(v.ok, true);
    }
  });

  pgTest('P12 the previous selection: the latest earlier round that has one, read only when asked for', async () => {
    const f = await fresh();
    const first = await newRound(f);
    assert.equal((await patterns(f.pool).get(first, { withPrevious: true })).previous, null, 'no earlier round');
    await save(f.pool, first, { patterns: ['diag1', 'corners'] });
    await rounds(f.pool).cancel({ role: 'main_admin', roundId: first, actorId: 'admin-2', reason: 'test' });
    const second = await newRound(f);
    await rounds(f.pool).cancel({ role: 'main_admin', roundId: second, actorId: 'admin-2', reason: 'test' }); // no selection
    const third = await newRound(f);
    const r = await patterns(f.pool).get(third, { withPrevious: true });
    assert.deepEqual(r.previous, { roundNumber: 1, patterns: ['diag1', 'corners'] });
    assert.equal(r.selection.revision, 0, 'the previous selection is never copied into this round');
    assert.equal(await count(f.pool, 'SELECT count(*)::int AS n FROM physical_round_patterns WHERE round_id = $1', [third]), 0);
    assert.equal('previous' in (await patterns(f.pool).get(third, { withPrevious: false })), false);
  });

  pgTest('P13 the SQL fixture path writes the same rows as the service and passes the commit check', async () => {
    const f = await fresh();
    const id = await newRound(f);
    const err = await inTx(f, async (c) => {
      await insertSelectionSql(c, { auditSecret: SECRET, roundId: id, patterns: ['colN'] });
      return 'commit';
    });
    assert.equal(err, null);
    const r = await patterns(f.pool).get(id, { withPrevious: false });
    assert.equal(r.selection.revision, 1);
    assert.deepEqual(r.selection.patterns, ['colN']);
    const v = await verifyChain(f.pool);
    assert.equal(v.ok, true);
  });
  pgTest('P14 (G2c) every position is 0..24, and the free centre 12 is in row3, colN, diag1 and diag2 only', async () => {
    const f = await db.fresh({ poolMax: 2 });
    const rows = (await f.pool.query('SELECT c, physical_pattern_positions(c) AS p FROM unnest(physical_pattern_codes()) WITH ORDINALITY AS t(c, i) ORDER BY i')).rows;
    assert.equal(rows.length, 13);
    for (const r of rows) for (const pos of r['p'] as number[]) assert.ok(pos >= 0 && pos <= 24, `${String(r['c'])} ${pos}`);
    assert.deepEqual(rows.filter((r) => (r['p'] as number[]).includes(12)).map((r) => r['c']), ['row3', 'colN', 'diag1', 'diag2']);
    for (const bad of [null, '', 'ROW1']) assert.equal(await one(f.pool, 'SELECT physical_pattern_positions($1) AS v', [bad]), null, String(bad));
  });

  // ---------------------------------------------------------------- G16, G17: legacy data and migration 0009

  const to0008 = (f: FreshSchema) => runMigrations(f.pool, { lockKey: f.lockKey, migrations: loadMigrations().filter((m) => m.id <= '0008') });
  // A round written with raw SQL on a 0008 schema (the services read the 0009 column), with its transition and audit record.
  const legacyRound = (f: FreshSchema, id: string) => uow(f.pool).run(async (tx) => {
    await tx.query(
      `INSERT INTO physical_rounds (id, state, draw_mode, price_santim, winners_bp, operator_bp, player_limit, created_by, deck_id)
       VALUES ($1, 'selling', 'auto', 1000, 8500, 1500, 20, 'op-1', (SELECT deck_id FROM physical_active_deck))`, [id]);
    await tx.query(`INSERT INTO physical_round_transitions (round_id, from_state, to_state, command, actor_id) VALUES ($1, NULL, 'selling', 'create', 'op-1')`, [id]);
    await tx.audit.append({ actorId: 'op-1', action: 'round.created', roundId: id, payload: { drawMode: 'auto', priceSantim: 1000, winnersBp: 8500, operatorBp: 1500, playerLimit: 20 } });
  });
  const legacyCancel = (f: FreshSchema, id: string) => uow(f.pool).run(async (tx) => {
    await tx.query('SELECT id FROM physical_rounds WHERE id = $1 FOR UPDATE', [id]);
    const row = (await tx.query(`UPDATE physical_rounds SET state = 'cancelled', version = version + 1, ended_at = now(), cancel_reason = 'legacy' WHERE id = $1 RETURNING version`, [id])).rows[0]!;
    await tx.query(`INSERT INTO physical_round_transitions (round_id, from_state, to_state, command, actor_id, reason) VALUES ($1, 'selling', 'cancelled', 'cancel', 'op-1', 'legacy')`, [id]);
    await tx.audit.append({ actorId: 'op-1', action: 'round.cancelled', roundId: id, payload: { command: 'cancel', from: 'selling', to: 'cancelled', version: Number(row['version']), reason: 'legacy' } });
  });
  const ROUNDS_0008 = ['id', 'round_number', 'state', 'draw_mode', 'price_santim', 'winners_bp', 'operator_bp', 'player_limit', 'ball_order', 'order_salt',
    'order_commitment', 'created_at', 'created_by', 'started_at', 'ended_at', 'cancel_reason', 'version', 'deck_id'];
  async function snapshot(f: FreshSchema): Promise<Record<string, string>> {
    const md5 = async (sql: string) => String(await one(f.pool, sql));
    const cols = ROUNDS_0008.map((c) => `r.${c}::text`).join(", '|', ");
    return {
      physical_rounds: await md5(`SELECT count(*) || ':' || coalesce(md5(string_agg(concat(${cols}), '#' ORDER BY r.id)), '-') AS v FROM physical_rounds r`),
      physical_round_transitions: await md5(`SELECT count(*) || ':' || coalesce(md5(string_agg(t::text, '#' ORDER BY t.id)), '-') AS v FROM physical_round_transitions t`),
      physical_settings: await md5(`SELECT count(*) || ':' || coalesce(md5(string_agg(s::text, '#' ORDER BY s.key)), '-') AS v FROM physical_settings s`),
      physical_audit: await md5(`SELECT count(*) || ':' || coalesce(md5(string_agg(a::text, '#' ORDER BY a.seq)), '-') AS v FROM physical_audit a`),
      physical_card_decks: await md5(`SELECT count(*) || ':' || coalesce(md5(string_agg(d::text, '#' ORDER BY d.id)), '-') AS v FROM physical_card_decks d`),
    };
  }

  pgTest('P15 (G16) migration 0009 on a schema with a live round is refused and creates nothing', async () => {
    const f = await db.fresh({ poolMax: 2, migrate: false });
    await to0008(f);
    await useGameFixture(f, { auditSecret: SECRET });
    await legacyRound(f, 'g16-live');
    await assert.rejects(runMigrations(f.pool, { lockKey: f.lockKey }), /finish or cancel every round before migration 0009/);
    assert.equal(await one(f.pool, `SELECT to_regclass('physical_round_patterns')::text AS v`), null);
    assert.equal(await one(f.pool, `SELECT count(*)::int AS v FROM information_schema.columns WHERE table_schema = $1 AND table_name = 'physical_rounds' AND column_name = 'draw_interval_ms'`, [f.schema]), 0);
    assert.equal(await one(f.pool, `SELECT count(*)::int AS v FROM physical_schema_migrations WHERE id = '0009'`), 0);
  });

  pgTest('P16 (G17) legacy data: 0009 on a schema with final rounds changes no legacy row and writes no audit record', async () => {
    const f = await db.fresh({ poolMax: 3, migrate: false });
    await to0008(f);
    await useGameFixture(f, { auditSecret: SECRET });
    await legacyRound(f, 'g17-a');
    await legacyCancel(f, 'g17-a');
    await legacyRound(f, 'g17-b');
    await legacyCancel(f, 'g17-b');
    const before = await snapshot(f);
    const chainBefore = await verifyChain(f.pool);
    assert.equal(chainBefore.ok, true);
    assert.deepEqual((await runMigrations(f.pool, { lockKey: f.lockKey })).applied, ['0009', '0010', '0011', '0012', '0013', '0014', '0015', '0016', '0017', '0018', '0019', '0020']);
    assert.deepEqual(await snapshot(f), before, 'every legacy table identical (physical_rounds over its 0008 columns)');
    assert.deepEqual(await verifyChain(f.pool), chainBefore, '0009 wrote no audit record');
    assert.deepEqual((await f.pool.query('SELECT id, draw_interval_ms FROM physical_rounds ORDER BY id')).rows, [{ id: 'g17-a', draw_interval_ms: null }, { id: 'g17-b', draw_interval_ms: null }]);
    const r = await rounds(f.pool).get('g17-a');
    assert.ok(r !== null);
    assert.equal(r.drawIntervalMs, null);
    const sel = await patterns(f.pool).get('g17-b', { withPrevious: true });
    assert.deepEqual([sel.selection.revision, sel.selection.locked, sel.previous], [0, true, null]);
    // a new round after the migration follows the new rules
    const next = await newRound(f);
    await assert.rejects(rounds(f.pool).start({ roundId: next, actorId: 'op-1' }), RoundPatternsNotSetError);
  });

  // ---------------------------------------------------------------- K4-K6: held concurrency

  pgTest('P17 (K4/R4) an identical retry while the original is held waits for it: commit -> a replay; rollback -> it saves; one revision', async () => {
    for (const outcome of ['commit', 'rollback'] as const) {
      const f = await fresh(6);
      const id = await newRound(f);
      const other = f.makePool(3);
      const h = hold(f.pool, PATTERN_INSERT);
      const first = settle(savedBy(f.pool, id, h.runner, {}));
      const pid = await h.reached;
      const retry = settle(savedBy(other, id, uow(other), {}));
      await assertWaits(f, retry, pid);
      h.release(outcome);
      const a = await first;
      const b = value(await retry);
      if (outcome === 'commit') {
        assert.equal(value(a).replayed, false);
        assert.equal(b.replayed, true, 'never a false 409');
      } else {
        assert.equal(a.ok, false);
        assert.equal(b.replayed, false, 'the retry saved it');
      }
      assert.equal(b.selection.revision, 1, outcome);
      assert.equal(await count(f.pool, 'SELECT count(*)::int AS n FROM physical_round_patterns'), 1, outcome);
      assert.equal(await count(f.pool, `SELECT count(*)::int AS n FROM physical_audit WHERE action = 'round.patterns.set'`), 1, outcome);
    }
  });

  pgTest('P18 (K5/R5) another admin with the identical request id while the original is held: it waits, then idempotency_conflict', async () => {
    const f = await fresh(6);
    const id = await newRound(f);
    const other = f.makePool(3);
    const h = hold(f.pool, PATTERN_INSERT);
    const first = settle(savedBy(f.pool, id, h.runner, {}));
    const pid = await h.reached;
    const stranger = settle(savedBy(other, id, uow(other), { actorId: 'admin-2' }));
    await assertWaits(f, stranger, pid);
    h.release('commit');
    value(await first);
    const s = await stranger;
    assert.equal(s.ok, false);
    assert.equal(codeOf(s.ok ? null : s.error), 'idempotency_conflict');
    const after = await savedBy(other, id, uow(other), { actorId: 'admin-2' }).catch((e: unknown) => e);
    assert.equal(codeOf(after), 'idempotency_conflict', 'and after it too');
    assert.equal(await count(f.pool, 'SELECT count(*)::int AS n FROM physical_round_patterns'), 1);
  });

  pgTest('P19 (K6) save vs cancel: a held cancel makes the save wait, then patterns_locked; a held save makes the cancel wait', async () => {
    {
      const f = await fresh(6);
      const id = await newRound(f);
      const other = f.makePool(3);
      const h = hold(f.pool, ROUND_UPDATE);
      const c = settle(new RoundService({ entitlement: ENTITLED, uow: h.runner, db: f.pool, sales: sold(3), commission: { approvedOperatorBp: async () => OP } }).cancel({ role: 'main_admin', roundId: id, actorId: 'admin-2', reason: 'test' }));
      const pid = await h.reached;
      const s = settle(savedBy(other, id, uow(other), {}));
      await assertWaits(f, s, pid);
      h.release('commit');
      value(await c);
      const r = await s;
      assert.equal(codeOf(r.ok ? null : r.error), 'patterns_locked');
      assert.equal(await count(f.pool, 'SELECT count(*)::int AS n FROM physical_round_patterns'), 0);
    }
    {
      const f = await fresh(6);
      const id = await newRound(f);
      const other = f.makePool(3);
      const h = hold(f.pool, PATTERN_INSERT);
      const s = settle(savedBy(f.pool, id, h.runner, {}));
      const pid = await h.reached;
      const c = settle(rounds(other).cancel({ role: 'main_admin', roundId: id, actorId: 'admin-2', reason: 'test' }));
      await assertWaits(f, c, pid);
      h.release('commit');
      assert.equal(value(await s).selection.revision, 1);
      assert.equal(value(await c).state, 'cancelled');
      assert.equal((await verifyChain(f.pool)).ok, true);
    }
  });
});
