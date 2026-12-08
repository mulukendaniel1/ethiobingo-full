// Stage 4G: migration 0005 (an explicit version on every round transition) against a real PostgreSQL test database.
// Proves: the schema it creates; the one-time backfill on real histories built by the services (versions follow the old id order,
// nothing else changes); the insert and commit rules after it; the append-only protection; concurrent writers; and that the migration
// refuses an inconsistent history, rolls back completely (the append-only trigger included) and is safe to run concurrently.
// Rows that may hold the hidden ball order are compared by md5 only, so a failure message never prints them.
import { ENTITLED } from './helpers/entitlement.ts';
import { describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { AuditLog } from '../src/lib/audit.ts';
import { PostgresAuditStore } from '../src/db/postgresAuditStore.ts';
import { TxDatabaseError, UnitOfWork } from '../src/db/unitOfWork.ts';
import type { SqlPool, SqlQueryable } from '../src/db/pgTypes.ts';
import { checksumOf, loadMigrations, parseMigration, runMigrations, type Migration } from '../src/db/migrate.ts';
import { PostgresRoundRepository, type RoundStore } from '../src/db/roundRepository.ts';
import { RoundService, type ApprovedCommissionSource } from '../src/services/roundService.ts';
import { DrawService } from '../src/services/drawService.ts';
import { createBallOrder, type DrawMode } from '../src/domain/draw.ts';
import { TestDb, pgConfigured, pgTest, type FreshSchema } from './helpers/pgTestDb.ts';
import { useGameFixture } from './helpers/gameFixture.ts';
import { selectingBeforeStart } from './helpers/patternFixture.ts';
import { DamageRefusedError, triggerStates, withTriggersDisabled, type TriggerRef } from './helpers/damage.ts';

const SECRET = randomBytes(36).toString('base64url');
let db: TestDb;
// P5-B1: a migrated schema gets an active deck first (test/helpers/gameFixture.ts), so rounds can be created and cartelas registered.
const fresh = async (o: { poolMax: number }): Promise<FreshSchema> => {
  const f = await db.fresh(o);
  await useGameFixture(f, { auditSecret: SECRET });
  return f;
};

const T = 'physical_round_transitions';
const NO_CHANGE: TriggerRef = [T, 'physical_round_transitions_no_change'];
const INSERT_GUARD: TriggerRef = [T, 'physical_transition_insert_guard'];
const COMMIT_CHECK: TriggerRef = [T, 'physical_transition_commit_check'];
const VERSION_GUARD: TriggerRef = [T, 'physical_transition_version_guard'];
const ALL_TRANSITION_TRIGGERS: readonly TriggerRef[] = [
  NO_CHANGE, [T, 'physical_round_transitions_no_truncate'], INSERT_GUARD, COMMIT_CHECK, VERSION_GUARD, [T, 'physical_transition_version_check'],
];

const uow = (pool: SqlPool) => new UnitOfWork({ pool, auditSecret: SECRET });
const approved: ApprovedCommissionSource = { approvedOperatorBp: async () => 1500 };
// P5-C: a round starts only with a pattern selection: the round services below save the fixture selection first
// (selectingBeforeStart, test/helpers/patternFixture.ts: one round.patterns.set record per started round).
const rounds = (pool: SqlPool, store?: (q: SqlQueryable) => RoundStore) =>
  selectingBeforeStart(new RoundService({ entitlement: ENTITLED, uow: uow(pool), db: pool, sales: { countActiveSales: async () => 1 }, commission: approved, ...(store ? { store } : {}) }), pool, SECRET);
const draws = (pool: SqlPool) => new DrawService({ uow: uow(pool), db: pool });
const cancel = (pool: SqlPool, roundId: string) => rounds(pool).cancel({ roundId, actorId: 'admin-1', role: 'main_admin', reason: 'test' });
const verifyChain = (p: SqlPool) => new AuditLog(new PostgresAuditStore(p), SECRET).verify();
const one = async (p: SqlQueryable, sql: string, values: unknown[] = []) => (await p.query(sql, values)).rows[0]?.['v'];

// P5-B1: the services read physical_active_deck and write physical_rounds.deck_id (migration 0008), which a 0004 schema does not
// have. After 0004 a stand-in of exactly those two objects is added (a plain deck_id column and a one-row pointer to deck 1), so the
// history below is still built through the real services. Migration 0005 touches neither object, and the fingerprints read the
// same columns before and after it, so what this file measures is unchanged.
// P5-C, the same way: the services read physical_rounds.draw_interval_ms and physical_round_patterns (migration 0009). The stand-in
// is a plain column and a plain table without the 0009 triggers; the round services save the fixture selection there before a
// start (selectingBeforeStart). Migration 0005 touches neither, and the fingerprints do not read them.
const upTo0004 = async (f: FreshSchema, pool: SqlPool = f.pool) => {
  const res = await runMigrations(pool, { lockKey: f.lockKey, migrations: loadMigrations().filter((m) => m.id <= '0004') });
  await pool.query('ALTER TABLE physical_rounds ADD COLUMN deck_id integer');
  await pool.query('CREATE TABLE physical_active_deck (singleton boolean PRIMARY KEY DEFAULT true CHECK (singleton), deck_id integer)');
  await pool.query('INSERT INTO physical_active_deck (deck_id) VALUES (1)');
  await pool.query('ALTER TABLE physical_rounds ADD COLUMN draw_interval_ms integer');
  await pool.query(`CREATE TABLE physical_round_patterns (round_id text NOT NULL, revision integer NOT NULL, patterns text[] NOT NULL, set_by text NOT NULL,
    set_at timestamptz NOT NULL DEFAULT now(), client_request_id text NOT NULL UNIQUE, PRIMARY KEY (round_id, revision))`);
  // W1c: every draw reads the sold cards with their cells from physical_cards (0008); these rounds sell nothing, so it stays empty.
  await pool.query('CREATE TABLE physical_cards (deck_id integer NOT NULL, number smallint NOT NULL, cells smallint[] NOT NULL, PRIMARY KEY (deck_id, number))');
  return res;
};
// This file tests migration 0005: "all" means every migration up to 0005, so a later migration does not change what is measured.
const migrateAll = (f: FreshSchema, pool: SqlPool = f.pool, migrations: readonly Migration[] = loadMigrations().filter((m) => m.id <= '0005')) =>
  runMigrations(pool, { lockKey: f.lockKey, migrations });

const hasVersionColumn = async (f: FreshSchema) =>
  Number(await one(f.pool, `SELECT count(*)::int AS v FROM information_schema.columns WHERE table_schema = $1 AND table_name = $2 AND column_name = 'version'`, [f.schema, T])) === 1;
const applied = async (p: SqlQueryable) => (await p.query(`SELECT id FROM physical_schema_migrations ORDER BY id`)).rows.map((r) => String(r['id']));
const noChangeState = async (f: FreshSchema) => (await triggerStates(f.pool, f.schema, [NO_CHANGE]))[0];
const versionsOf = async (p: SqlQueryable, roundId: string) =>
  (await p.query(`SELECT version, command FROM ${T} WHERE round_id = $1 ORDER BY version`, [roundId])).rows.map((r) => [Number(r['version']), String(r['command'])] as const);

// Fingerprints of every table the migration must not change, plus the transitions without the new column. md5 only: no row is printed.
async function fingerprint(p: SqlQueryable): Promise<Record<string, string>> {
  const md5 = async (sql: string) => String(await one(p, sql));
  return {
    rounds: await md5(`SELECT coalesce(md5(string_agg(r::text, '|' ORDER BY r.round_number)), '-') AS v FROM physical_rounds r`),
    draws: await md5(`SELECT coalesce(md5(string_agg(d::text, '|' ORDER BY d.round_id, d.seq)), '-') AS v FROM physical_draws d`),
    sales: await md5(`SELECT coalesce(md5(string_agg(s::text, '|' ORDER BY s.id)), '-') AS v FROM physical_sales s`),
    audit: await md5(`SELECT coalesce(md5(string_agg(a::text, '|' ORDER BY a.seq)), '-') AS v FROM physical_audit a`),
    transitions: await md5(
      `SELECT coalesce(md5(string_agg(concat_ws(',', id, round_id, from_state, to_state, command, actor_id, at, reason, tx_id::text), '|' ORDER BY id)), '-') AS v FROM ${T}`,
    ),
  };
}

// One transaction with two moves (pause then resume), written straight in SQL as 0002 allows.
const pauseAndResumeInOneTx = (pool: SqlPool, roundId: string) =>
  uow(pool).run(async (tx) => {
    await tx.query(`SELECT id FROM physical_rounds WHERE id = $1 FOR UPDATE`, [roundId]);
    await tx.query(`UPDATE physical_rounds SET state = 'paused', version = version + 1 WHERE id = $1`, [roundId]);
    await tx.query(`INSERT INTO ${T} (round_id, from_state, to_state, command, actor_id) VALUES ($1, 'drawing', 'paused', 'pause', 'op-1')`, [roundId]);
    await tx.query(`UPDATE physical_rounds SET state = 'drawing', version = version + 1 WHERE id = $1`, [roundId]);
    await tx.query(`INSERT INTO ${T} (round_id, from_state, to_state, command, actor_id) VALUES ($1, 'paused', 'drawing', 'resume', 'op-1')`, [roundId]);
    await tx.audit.append({ actorId: 'op-1', action: 'round.paused', roundId, payload: { command: 'pause' } });
    await tx.audit.append({ actorId: 'op-1', action: 'round.resumed', roundId, payload: { command: 'resume' } });
  });

// Real histories through the services: every mode; cancelled before and after draws; pause and resume cycles; a two-move
// transaction; one round with all 75 balls; and a last round left live (paused). W1b: these histories are built before 0005, so
// before 0014 too; a win there would be the legacy drawing -> won that 0014 refuses (B1), so the rounds that used to end won and
// settled (kinds 3 and 5) end cancelled after their draws. Won and settled histories are covered by test/pg.roundHistory.test.ts.
async function buildHistory(pool: SqlPool, n: number): Promise<string[]> {
  const modes: DrawMode[] = ['auto', 'manual-server', 'manual-keyed'];
  const rs = rounds(pool);
  const ds = draws(pool);
  const ids: string[] = [];
  const drawSome = async (id: string, mode: DrawMode, k: number, from: number, keyed: number[]) => {
    for (let i = 0; i < k; i += 1) {
      if (mode === 'manual-keyed') await ds.drawKeyed({ roundId: id, actorId: 'op-1', expectedDrawCount: from + i, ball: keyed[from + i], ballConfirm: keyed[from + i] });
      else await ds.drawNext({ roundId: id, actorId: 'op-1', expectedDrawCount: from + i });
    }
    return from + k;
  };
  for (let i = 0; i <= n; i += 1) {
    const mode = modes[i % 3]!;
    const keyed = [...createBallOrder()];
    const id = (await rs.create({ actorId: 'op-1', drawMode: mode })).id;
    ids.push(id);
    const kind = i === n ? 'live' : i % 6;
    if (kind === 0) {
      await cancel(pool, id);
      continue;
    }
    await rs.start({ roundId: id, actorId: 'op-1' });
    let drawn = await drawSome(id, mode, kind === 5 && i === 5 ? 75 : 1 + (i % 9), 0, keyed);
    if (kind === 1) {
      await cancel(pool, id);
    } else if (kind === 2) {
      await rs.pause({ roundId: id, actorId: 'op-1' });
      await rs.resume({ roundId: id, actorId: 'op-1' });
      drawn = await drawSome(id, mode, 2, drawn, keyed);
      await rs.pause({ roundId: id, actorId: 'op-1' });
      await cancel(pool, id);
    } else if (kind === 3 || kind === 5) {
      await cancel(pool, id); // W1b: formerly won and settled, see above
    } else if (kind === 4) {
      await pauseAndResumeInOneTx(pool, id);
      await drawSome(id, mode, 1, drawn, keyed);
      await cancel(pool, id);
    } else {
      await rs.pause({ roundId: id, actorId: 'op-1' }); // the live round stays paused
    }
  }
  return ids;
}

async function refusal(p: Promise<unknown>): Promise<unknown> {
  try {
    await p;
  } catch (err) {
    return err;
  }
  assert.fail('expected a refusal');
}
const dbCode = (e: unknown) => (e instanceof TxDatabaseError ? e.code : (e as { code?: unknown })?.code);

describe('migration 0005: explicit transition versions', () => {
  before(async () => {
    if (pgConfigured) db = await TestDb.open();
  });
  after(async () => {
    await db?.close();
  });

  // ------------------------------------------------------------------ fresh database

  pgTest('fresh database: 0005 is recorded with its checksum; column, constraints and triggers are exactly as designed and enabled', async () => {
    const f = await fresh({ poolMax: 2 });
    const m = loadMigrations().find((x) => x.id === '0005');
    assert.ok(m);
    assert.equal(m.file, '0005_physical_transition_version.sql');
    const rows = (await f.pool.query(`SELECT id, checksum FROM physical_schema_migrations ORDER BY id`)).rows;
    assert.deepEqual(rows.map((r) => r['id']), ['0001', '0002', '0003', '0004', '0005', '0006', '0007', '0008', '0009', '0010', '0011', '0012', '0013', '0014', '0015', '0016', '0017', '0018', '0019', '0020']);
    assert.equal(rows[4]?.['checksum'], checksumOf(m.sql));

    const col = (await f.pool.query(
      `SELECT data_type, is_nullable, column_default FROM information_schema.columns WHERE table_schema = $1 AND table_name = $2 AND column_name = 'version'`,
      [f.schema, T],
    )).rows[0];
    assert.deepEqual([col?.['data_type'], col?.['is_nullable'], col?.['column_default']], ['integer', 'NO', null]);

    const cons = Object.fromEntries((await f.pool.query(
      `SELECT conname, pg_get_constraintdef(oid) AS def FROM pg_constraint WHERE conrelid = $1::regclass AND conname LIKE '%version%' AND contype NOT IN ('n', 't')`, [T],
    )).rows.map((r) => [String(r['conname']), String(r['def'])]));
    assert.deepEqual(cons, {
      physical_round_transitions_version_ck: 'CHECK (((version IS NOT NULL) AND (version >= 1)))',
      physical_round_transitions_version_uq: 'UNIQUE (round_id, version)',
    });

    const trig = (await f.pool.query(
      `SELECT tgname, tgenabled, tgdeferrable, tginitdeferred, pg_get_triggerdef(oid) AS def FROM pg_trigger WHERE tgrelid = $1::regclass AND NOT tgisinternal ORDER BY tgname`, [T],
    )).rows;
    // W1c: a fully migrated database also has the 0015 detection check on this table (test/pg.winVerification.test.ts).
    assert.deepEqual(trig.map((r) => r['tgname']), [...ALL_TRANSITION_TRIGGERS.map(([, n]) => n), 'physical_detect_win_check', 'physical_declare_win_check', 'physical_cancellation_check', 'physical_settle_check'].sort()); // W2: 0016 and 0018; P5-H: 0019
    for (const r of trig) assert.equal(r['tgenabled'], 'O', String(r['tgname']));
    const byName = new Map(trig.map((r) => [String(r['tgname']), r]));
    assert.match(String(byName.get('physical_transition_version_guard')?.['def']), /BEFORE INSERT ON .*physical_round_transitions FOR EACH ROW EXECUTE FUNCTION .*physical_transition_version_guard\(\)/);
    const check = byName.get('physical_transition_version_check');
    assert.equal(check?.['tgdeferrable'], true);
    assert.equal(check?.['tginitdeferred'], true);
    assert.match(String(check?.['def']), /AFTER INSERT ON .*physical_round_transitions DEFERRABLE INITIALLY DEFERRED FOR EACH ROW/);
    await f.pool.end();
  });

  pgTest('fresh database: the application writes versions 1, 2, 3 ... without sending them; running the migrations again changes nothing', async () => {
    const f = await fresh({ poolMax: 2 });
    const rs = rounds(f.pool);
    const r = await rs.create({ actorId: 'op-1', drawMode: 'auto' });
    await rs.start({ roundId: r.id, actorId: 'op-1' });
    await rs.pause({ roundId: r.id, actorId: 'op-1' });
    await rs.resume({ roundId: r.id, actorId: 'op-1' });
    await cancel(f.pool, r.id);
    assert.deepEqual(await versionsOf(f.pool, r.id), [[1, 'create'], [2, 'start'], [3, 'pause'], [4, 'resume'], [5, 'cancel']]);
    assert.equal((await rs.get(r.id))?.version, 5);
    const again = await migrateAll(f, f.pool, loadMigrations()); // a fresh database has every migration: run them all again
    assert.deepEqual(again.applied, []);
    assert.deepEqual(again.alreadyApplied, ['0001', '0002', '0003', '0004', '0005', '0006', '0007', '0008', '0009', '0010', '0011', '0012', '0013', '0014', '0015', '0016', '0017', '0018', '0019', '0020']);
    await f.pool.end();
  });

  // ------------------------------------------------------------------ existing history

  pgTest('existing history (31 rounds from the services, every mode, cancelled and live): versions follow the old id order, nothing else changes', async () => {
    const f = await db.fresh({ poolMax: 2, migrate: false });
    await upTo0004(f);
    assert.equal(await hasVersionColumn(f), false);
    const ids = await buildHistory(f.pool, 30);
    const states = (await f.pool.query(`SELECT state, count(*)::int AS n FROM physical_rounds GROUP BY state ORDER BY state`)).rows.map((r) => `${r['state']}:${r['n']}`);
    assert.deepEqual(states, ['cancelled:30', 'paused:1']);
    const modes = (await f.pool.query(`SELECT DISTINCT draw_mode AS m FROM physical_rounds ORDER BY 1`)).rows.map((r) => r['m']);
    assert.deepEqual(modes, ['auto', 'manual-keyed', 'manual-server']);
    assert.equal(Number(await one(f.pool, `SELECT max(n)::int AS v FROM (SELECT count(*) AS n FROM physical_draws GROUP BY round_id) x`)), 75);

    const before = await fingerprint(f.pool);
    const byIdBefore = (await f.pool.query(`SELECT id, round_id FROM ${T} ORDER BY id`)).rows.map((r) => [String(r['id']), String(r['round_id'])]);
    const versionsBefore = new Map((await f.pool.query(`SELECT id, version FROM physical_rounds`)).rows.map((r) => [String(r['id']), Number(r['version'])]));

    const res = await migrateAll(f);
    assert.deepEqual(res.applied, ['0005']);
    assert.equal(await hasVersionColumn(f), true);
    assert.deepEqual(await fingerprint(f.pool), before, 'rounds, draws, sales, audit and every transition column are unchanged');

    // Versions = position in the old id order, per round; count and round version unchanged; the highest version ends in the state.
    const rows = (await f.pool.query(`SELECT id, round_id, version FROM ${T} ORDER BY id`)).rows;
    assert.deepEqual(rows.map((r) => [String(r['id']), String(r['round_id'])]), byIdBefore);
    const pos = new Map<string, number>();
    for (const r of rows) {
      const k = String(r['round_id']);
      pos.set(k, (pos.get(k) ?? 0) + 1);
      assert.equal(Number(r['version']), pos.get(k), `transition ${String(r['id'])}`);
    }
    for (const id of ids) {
      const v = await versionsOf(f.pool, id);
      assert.equal(v.length, versionsBefore.get(id), id);
      assert.deepEqual(v.map(([n]) => n), Array.from({ length: v.length }, (_, i) => i + 1), id);
      assert.equal(v[0]![1], 'create');
      const last = await one(f.pool, `SELECT to_state AS v FROM ${T} WHERE round_id = $1 ORDER BY version DESC LIMIT 1`, [id]);
      assert.equal(last, await one(f.pool, `SELECT state AS v FROM physical_rounds WHERE id = $1`, [id]));
    }
    assert.equal((await verifyChain(f.pool)).ok, true);

    // The application continues on top of the numbered history.
    const live = ids.at(-1)!;
    const v0 = versionsBefore.get(live)!;
    await rounds(f.pool).resume({ roundId: live, actorId: 'op-1' });
    await cancel(f.pool, live);
    assert.deepEqual((await versionsOf(f.pool, live)).slice(-2), [[v0 + 1, 'resume'], [v0 + 2, 'cancel']]);
    const next = await rounds(f.pool).create({ actorId: 'op-1', drawMode: 'manual-keyed' });
    assert.deepEqual(await versionsOf(f.pool, next.id), [[1, 'create']]);
    await f.pool.end();
  });

  pgTest('an empty database before 0005: the migration applies with nothing to number', async () => {
    const f = await db.fresh({ poolMax: 2, migrate: false });
    await upTo0004(f);
    assert.deepEqual((await migrateAll(f)).applied, ['0005']);
    assert.equal(Number(await one(f.pool, `SELECT count(*)::int AS v FROM ${T}`)), 0);
    assert.equal(await noChangeState(f), 'O');
    await f.pool.end();
  });

  // ------------------------------------------------------------------ insert and commit rules

  pgTest('insert rules: left out is assigned; the exact next version is accepted; duplicate, gap, 0 and negative are refused at once', async () => {
    const f = await fresh({ poolMax: 2 });
    const rs = rounds(f.pool);
    const r = await rs.create({ actorId: 'op-1', drawMode: 'auto' });
    await rs.start({ roundId: r.id, actorId: 'op-1' }); // versions 1, 2
    const pauseWith = (version: number | null) =>
      uow(f.pool).run(async (tx) => {
        await tx.query(`SELECT id FROM physical_rounds WHERE id = $1 FOR UPDATE`, [r.id]);
        await tx.query(`UPDATE physical_rounds SET state = 'paused', version = version + 1 WHERE id = $1`, [r.id]);
        await tx.query(`INSERT INTO ${T} (round_id, from_state, to_state, command, actor_id, version) VALUES ($1, 'drawing', 'paused', 'pause', 'op-1', $2)`, [r.id, version]);
        await tx.audit.append({ actorId: 'op-1', action: 'round.paused', roundId: r.id, payload: { command: 'pause' } });
      });
    for (const [why, v] of [['duplicate', 2], ['gap', 4], ['zero', 0], ['negative', -1], ['far gap', 1000]] as const) {
      const e = await refusal(pauseWith(v));
      assert.equal(dbCode(e), '23514', why);
      assert.match((e as Error).message, /the next version of round .* is 3/, why);
    }
    assert.deepEqual(await versionsOf(f.pool, r.id), [[1, 'create'], [2, 'start']], 'nothing was written');
    await pauseWith(3); // the exact next version
    assert.deepEqual((await versionsOf(f.pool, r.id)).at(-1), [3, 'pause']);
    await rs.resume({ roundId: r.id, actorId: 'op-1' }); // left out: assigned
    assert.deepEqual((await versionsOf(f.pool, r.id)).at(-1), [4, 'resume']);
    await f.pool.end();
  });

  pgTest('existing error behaviour is kept: no round (23503), wrong chain, a transition without the round change; two moves in one transaction', async () => {
    const f = await fresh({ poolMax: 2 });
    const unknown = await refusal(f.pool.query(`INSERT INTO ${T} (round_id, from_state, to_state, command, actor_id) VALUES ('nope', NULL, 'selling', 'create', 'op-1')`));
    assert.equal(dbCode(unknown), '23503');

    const rs = rounds(f.pool);
    const r = await rs.create({ actorId: 'op-1', drawMode: 'auto' });
    await rs.start({ roundId: r.id, actorId: 'op-1' });
    const chain = await refusal(uow(f.pool).run(async (tx) => {
      await tx.query(`UPDATE physical_rounds SET state = 'paused', version = version + 1 WHERE id = $1`, [r.id]);
      await tx.query(`INSERT INTO ${T} (round_id, from_state, to_state, command, actor_id) VALUES ($1, 'paused', 'drawing', 'resume', 'op-1')`, [r.id]);
      await tx.audit.append({ actorId: 'op-1', action: 'round.resumed', roundId: r.id });
    }));
    assert.match((chain as Error).message, /previous to_state/, 'the 0002 chain message still comes first');

    const noUpdate = await refusal(uow(f.pool).run(async (tx) => {
      await tx.query(`INSERT INTO ${T} (round_id, from_state, to_state, command, actor_id) VALUES ($1, 'drawing', 'paused', 'pause', 'op-1')`, [r.id]);
      await tx.audit.append({ actorId: 'op-1', action: 'round.paused', roundId: r.id });
    }));
    assert.equal(dbCode(noUpdate), '23514');
    assert.match((noUpdate as Error).message, /does not match its transition history/, 'the 0002 commit message still comes first');

    await pauseAndResumeInOneTx(f.pool, r.id);
    assert.deepEqual(await versionsOf(f.pool, r.id), [[1, 'create'], [2, 'start'], [3, 'pause'], [4, 'resume']]);
    assert.equal((await rs.get(r.id))?.version, 4);
    await f.pool.end();
  });

  pgTest('backstops with only the version guard switched off: a duplicate hits the UNIQUE constraint, a gap and 0 are refused', async () => {
    const f = await fresh({ poolMax: 2 });
    const rs = rounds(f.pool);
    const r = await rs.create({ actorId: 'op-1', drawMode: 'auto' });
    await rs.start({ roundId: r.id, actorId: 'op-1' });
    const pauseWith = (version: number) =>
      uow(f.pool).run(async (tx) => {
        await tx.query(`SELECT id FROM physical_rounds WHERE id = $1 FOR UPDATE`, [r.id]);
        await tx.query(`UPDATE physical_rounds SET state = 'paused', version = version + 1 WHERE id = $1`, [r.id]);
        await tx.query(`INSERT INTO ${T} (round_id, from_state, to_state, command, actor_id, version) VALUES ($1, 'drawing', 'paused', 'pause', 'op-1', $2)`, [r.id, version]);
        await tx.audit.append({ actorId: 'op-1', action: 'round.paused', roundId: r.id, payload: { command: 'pause' } });
      });
    await withTriggersDisabled(f, [VERSION_GUARD], async () => {
      const dup = await refusal(pauseWith(2));
      assert.equal(dbCode(dup), '23505');
      assert.equal((dup as TxDatabaseError).constraint, 'physical_round_transitions_version_uq');
      const gap = await refusal(pauseWith(5));
      assert.equal(dbCode(gap), '23514');
      assert.match((gap as Error).message, /the versions of round .* must run 1 to 3 \(found 3 rows, highest 5\)/, 'refused at COMMIT');
      const zero = await refusal(pauseWith(0));
      assert.equal(dbCode(zero), '23514');
      assert.equal((zero as TxDatabaseError).constraint, 'physical_round_transitions_version_ck');
    });
    assert.deepEqual(await triggerStates(f.pool, f.schema, ALL_TRANSITION_TRIGGERS), ALL_TRANSITION_TRIGGERS.map(() => 'O'));
    assert.deepEqual(await versionsOf(f.pool, r.id), [[1, 'create'], [2, 'start']]);
    await f.pool.end();
  });

  pgTest('append-only after the migration: version and every other column cannot be updated; delete and truncate are refused', async () => {
    const f = await fresh({ poolMax: 2 });
    await rounds(f.pool).create({ actorId: 'op-1', drawMode: 'auto' });
    for (const [why, sql] of [
      ['update version', `UPDATE ${T} SET version = version + 10`],
      ['update reason', `UPDATE ${T} SET reason = 'x'`],
      ['delete', `DELETE FROM ${T}`],
      ['truncate', `TRUNCATE ${T}`],
    ] as const) {
      const e = await refusal(f.pool.query(sql));
      assert.match((e as Error).message, /append-only/, why);
    }
    assert.equal(Number(await one(f.pool, `SELECT count(*)::int AS v FROM ${T}`)), 1);
    await f.pool.end();
  });

  // ------------------------------------------------------------------ concurrent writers

  pgTest('concurrent writers, 10 rounds: 6 pause/resume commands at once on 3 pools; versions stay gapless, unique and in chain order', async () => {
    const f = await fresh({ poolMax: 2 });
    const pools = [f.pool, f.makePool(2), f.makePool(2)];
    for (let n = 0; n < 10; n += 1) {
      const rs = rounds(f.pool);
      const r = await rs.create({ actorId: 'op-1', drawMode: 'auto' });
      await rs.start({ roundId: r.id, actorId: 'op-1' });
      const out = await Promise.allSettled(Array.from({ length: 6 }, (_, i) =>
        i % 2 === 0 ? rounds(pools[i % 3]!).pause({ roundId: r.id, actorId: 'op-1' }) : rounds(pools[i % 3]!).resume({ roundId: r.id, actorId: 'op-1' })));
      const ok = out.filter((x) => x.status === 'fulfilled').length;
      const view = await rs.get(r.id);
      const v = (await f.pool.query(`SELECT version, from_state, to_state FROM ${T} WHERE round_id = $1 ORDER BY version`, [r.id])).rows;
      assert.equal(v.length, 2 + ok, `round ${n}`);
      assert.equal(view?.version, v.length);
      assert.deepEqual(v.map((x) => Number(x['version'])), Array.from({ length: v.length }, (_, i) => i + 1));
      for (let i = 1; i < v.length; i += 1) assert.equal(v[i]!['from_state'], v[i - 1]!['to_state'], `round ${n}: chain at version ${i + 1}`);
      assert.equal(v.at(-1)!['to_state'], view?.state);
      const byId = (await f.pool.query(`SELECT version FROM ${T} WHERE round_id = $1 ORDER BY id`, [r.id])).rows.map((x) => Number(x['version']));
      assert.deepEqual(byId, v.map((x) => Number(x['version'])), 'versions advance together with the old id order');
      await cancel(f.pool, r.id);
    }
    for (const p of pools) await p.end();
  });

  pgTest('a move holds the round lock: a second move that PostgreSQL reports blocked waits, then gets the next version', async () => {
    const f = await fresh({ poolMax: 2 });
    const other = f.makePool(1);
    const probe = f.makePool(1);
    const rs = rounds(f.pool);
    const r = await rs.create({ actorId: 'op-1', drawMode: 'auto' });
    await rs.start({ roundId: r.id, actorId: 'op-1' });
    let second: Promise<unknown> = Promise.resolve();
    await rounds(f.pool, afterLockRound(async (tx) => {
      const pid = await backendPid(tx);
      second = settle(rounds(other).resume({ roundId: r.id, actorId: 'op-2' }));
      await waitUntilBlockedBy(probe, pid);
    })).pause({ roundId: r.id, actorId: 'op-1' });
    const late = await second;
    assert.ok(!(late instanceof Error), String(late));
    assert.deepEqual(await versionsOf(f.pool, r.id), [[1, 'create'], [2, 'start'], [3, 'pause'], [4, 'resume']]);
    for (const p of [f.pool, other, probe]) await p.end();
  });

  // ------------------------------------------------------------------ the migration refuses inconsistent history and rolls back

  const DAMAGE: readonly TriggerRef[] = [NO_CHANGE, INSERT_GUARD, COMMIT_CHECK];
  const damaged: Array<[string, RegExp, (c: SqlQueryable, id: string) => Promise<void>]> = [
    ['the first transition is not create', /the first transition of round .* is not create/, async (c, id) => {
      await c.query(`DELETE FROM ${T} WHERE round_id = $1 AND command = 'create'`, [id]);
    }],
    ['a broken chain', /transition chain of round .* is broken/, async (c, id) => {
      await c.query(`DELETE FROM ${T} WHERE round_id = $1 AND command = 'start'`, [id]);
      await c.query(`INSERT INTO ${T} (round_id, from_state, to_state, command, actor_id) VALUES ($1, 'paused', 'drawing', 'resume', 'op-1')`, [id]);
    }],
    ['count differs from version', /transition count of round .* differs from its version/, async (c, id) => {
      await c.query(`DELETE FROM ${T} WHERE round_id = $1 AND command = 'start'`, [id]);
    }],
    // create, start, pause (state paused, version 3): the pause is replaced by a cancel. The chain and the count hold, the end differs.
    ['the last transition does not end in the state', /the last transition of round .* does not end in its state/, async (c, id) => {
      await c.query(`DELETE FROM ${T} WHERE round_id = $1 AND command = 'pause'`, [id]);
      await c.query(`INSERT INTO ${T} (round_id, from_state, to_state, command, actor_id, reason) VALUES ($1, 'drawing', 'cancelled', 'cancel', 'op-1', 'x')`, [id]);
    }],
  ];

  for (const [why, message, damage] of damaged) {
    pgTest(`an inconsistent history is refused before anything changes (${why}): no column, trigger on, no 0005 row, data unchanged`, async () => {
      const f = await db.fresh({ poolMax: 2, migrate: false });
      await upTo0004(f);
      const rs = rounds(f.pool);
      const keep = (await rs.create({ actorId: 'op-1', drawMode: 'auto' })).id;
      await cancel(f.pool, keep); // a healthy round next to the damaged one
      const id = (await rs.create({ actorId: 'op-1', drawMode: 'auto' })).id;
      await rs.start({ roundId: id, actorId: 'op-1' });
      await draws(f.pool).drawNext({ roundId: id, actorId: 'op-1', expectedDrawCount: 0 });
      if (why === 'the last transition does not end in the state') await rs.pause({ roundId: id, actorId: 'op-1' });
      await withTriggersDisabled(f, DAMAGE, (c) => damage(c, id));
      assert.deepEqual(await triggerStates(f.pool, f.schema, DAMAGE), ['O', 'O', 'O'], 'the damage helper switched every trigger on again');
      const before = await fingerprint(f.pool);
      const e = await refusal(migrateAll(f));
      assert.match((e as Error).message, message);
      assert.match((e as Error).message, /nothing was changed/);
      assert.equal(await hasVersionColumn(f), false, 'no column');
      assert.equal(await noChangeState(f), 'O', 'append-only trigger on');
      assert.deepEqual(await applied(f.pool), ['0001', '0002', '0003', '0004'], 'no 0005 row');
      assert.deepEqual(await fingerprint(f.pool), before, 'data unchanged');
      await f.pool.end();
    });
  }

  for (const [where, inject] of [
    ['right after the append-only trigger is switched off', (sql: string) => {
      const at = 'ALTER TABLE physical_round_transitions DISABLE TRIGGER physical_round_transitions_no_change;\n';
      assert.equal(sql.split(at).length, 2, 'the statement occurs once');
      return sql.replace(at, `${at}SELECT 1 / 0;\n`);
    }],
    ['right after the backfill', (sql: string) => {
      const at = ' WHERE t.id = n.id;\n';
      assert.equal(sql.split(at).length, 2);
      return sql.replace(at, `${at}SELECT 1 / 0;\n`);
    }],
    ['at the very end', (sql: string) => `${sql}\nSELECT 1 / 0;\n`],
  ] as const) {
    pgTest(`a failure ${where} rolls everything back: no column, the trigger is on, no 0005 row; the real migration then applies`, async () => {
      const f = await db.fresh({ poolMax: 2, migrate: false });
      await upTo0004(f);
      await buildHistory(f.pool, 6);
      const before = await fingerprint(f.pool);
      const real = loadMigrations();
      const m5 = real.find((m) => m.id === '0005')!;
      const failing = parseMigration(m5.file, inject(m5.sql));
      const e = await refusal(migrateAll(f, f.pool, [...real.filter((m) => m.id <= '0004'), failing]));
      assert.match(String((e as Error).message), /division by zero/);
      assert.equal(await hasVersionColumn(f), false);
      assert.equal(await noChangeState(f), 'O');
      assert.deepEqual(await applied(f.pool), ['0001', '0002', '0003', '0004']);
      assert.deepEqual(await fingerprint(f.pool), before);
      assert.deepEqual((await migrateAll(f)).applied, ['0005']);
      assert.equal(await noChangeState(f), 'O');
      await f.pool.end();
    });
  }

  pgTest('three runners at once on existing history: exactly one applies 0005; the result is the same as a single run', async () => {
    const f = await db.fresh({ poolMax: 2, migrate: false });
    await upTo0004(f);
    await buildHistory(f.pool, 6);
    const pools = [f.pool, f.makePool(2), f.makePool(2)];
    const out = await Promise.all(pools.map((p) => migrateAll(f, p)));
    assert.deepEqual(out.map((r) => r.applied).filter((a) => a.length > 0), [['0005']]);
    assert.deepEqual(await applied(f.pool), ['0001', '0002', '0003', '0004', '0005']);
    assert.equal(Number(await one(f.pool, `SELECT count(*)::int AS v FROM (SELECT version, row_number() OVER (PARTITION BY round_id ORDER BY id) AS p FROM ${T}) x WHERE version <> p`)), 0);
    for (const p of pools.slice(1)) await p.end();
    await f.pool.end();
  });

  pgTest('a writer holding the rounds table past lock_timeout: the migration fails cleanly with nothing changed, then applies', async () => {
    const f = await db.fresh({ poolMax: 2, migrate: false });
    await upTo0004(f);
    await buildHistory(f.pool, 3);
    const before = await fingerprint(f.pool);
    const holderPool = f.makePool(1);
    const holder = await holderPool.connect();
    await holder.query('BEGIN');
    await holder.query('LOCK TABLE physical_rounds IN ROW EXCLUSIVE MODE'); // what an UPDATE of a round takes; conflicts with SHARE
    const t0 = Date.now();
    const e = await refusal(migrateAll(f));
    const waited = Date.now() - t0;
    await holder.query('ROLLBACK');
    holder.release();
    await holderPool.end();
    assert.match(String((e as Error).message), /lock timeout|canceling statement due to lock timeout/i);
    assert.ok(waited >= 4_000, `waited ${waited} ms`);
    assert.equal(await hasVersionColumn(f), false);
    assert.equal(await noChangeState(f), 'O');
    assert.deepEqual(await fingerprint(f.pool), before);
    assert.deepEqual((await migrateAll(f)).applied, ['0005']);
    await f.pool.end();
  });

  // ------------------------------------------------------------------ the damage helper (D6)

  pgTest('damage helper: only pt_ schemas, only its own current_schema, only existing named triggers; never ALL or USER', async () => {
    const f = await fresh({ poolMax: 2 });
    const g = await fresh({ poolMax: 1 });
    const run = (target: { schema: string; pool: SqlPool }, t: readonly TriggerRef[]) => refusal(withTriggersDisabled(target, t, async () => undefined));
    for (const s of ['public', 'pt_bad', 'pt_0123456789ab; DROP SCHEMA x', 'PT_0123456789AB', '']) {
      assert.ok((await run({ schema: s, pool: f.pool }, [NO_CHANGE])) instanceof DamageRefusedError, s);
    }
    assert.ok((await run({ schema: g.schema, pool: f.pool }, [NO_CHANGE])) instanceof DamageRefusedError, 'another schema than the connection works in');
    for (const t of [[T, 'ALL'], [T, 'USER'], [T, 'physical_no_such_trigger'], ['physical_rounds', 'physical_round_transitions_no_change'], [T, 'x; DROP TABLE y']] as const) {
      assert.ok((await run(f, [t])) instanceof DamageRefusedError, t.join('.'));
    }
    assert.ok((await run(f, [])) instanceof DamageRefusedError, 'no trigger named');
    assert.deepEqual(await triggerStates(f.pool, f.schema, ALL_TRANSITION_TRIGGERS), ALL_TRANSITION_TRIGGERS.map(() => 'O'));
    await g.pool.end();
    await f.pool.end();
  });

  pgTest('damage helper: triggers are on again after the callback throws, and only the named triggers of its own schema were ever off', async () => {
    const f = await fresh({ poolMax: 2 });
    const g = await fresh({ poolMax: 1 });
    const seen: string[][] = [];
    const boom = await refusal(withTriggersDisabled(f, [NO_CHANGE, INSERT_GUARD], async () => {
      seen.push(await triggerStates(f.pool, f.schema, ALL_TRANSITION_TRIGGERS));
      seen.push(await triggerStates(g.pool, g.schema, ALL_TRANSITION_TRIGGERS));
      throw new Error('callback failed on purpose');
    }));
    assert.equal((boom as Error).message, 'callback failed on purpose', 'the callback error is the one reported');
    assert.deepEqual(seen[0], ['D', 'O', 'D', 'O', 'O', 'O'], 'only the two named triggers were off');
    assert.deepEqual(seen[1], ALL_TRANSITION_TRIGGERS.map(() => 'O'), 'the other schema was never touched');
    assert.deepEqual(await triggerStates(f.pool, f.schema, ALL_TRANSITION_TRIGGERS), ALL_TRANSITION_TRIGGERS.map(() => 'O'), 'on again after the throw');
    // A transaction the callback left open is rolled back before the triggers are switched on.
    await refusal(withTriggersDisabled(f, [NO_CHANGE], async (c) => {
      await c.query('BEGIN');
      await c.query(`SELECT 1 FROM ${T}`);
      throw new Error('left a transaction open');
    }));
    assert.equal(await noChangeState(f), 'O');
    await g.pool.end();
    await f.pool.end();
  });
});

// ------------------------------------------------------------------ helpers

const delay = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
const settle = <T>(p: Promise<T>): Promise<T | Error> => p.catch((e: unknown) => (e instanceof Error ? e : new Error(String(e))));
const backendPid = async (q: SqlQueryable): Promise<number> => Number((await q.query('SELECT pg_backend_pid() AS pid')).rows[0]?.['pid']);

async function waitUntilBlockedBy(probe: SqlPool, pid: number): Promise<void> {
  for (let i = 0; i < 1000; i++) {
    const n = Number(await one(probe, `SELECT count(*)::int AS v FROM pg_stat_activity WHERE $1::int = ANY (pg_blocking_pids(pid))`, [pid]));
    if (n > 0) return;
    await delay(5);
  }
  throw new Error(`no backend became blocked by ${pid}`);
}

// A RoundService store whose lockById runs `hook` once, inside the transaction, right after the round row is locked.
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
