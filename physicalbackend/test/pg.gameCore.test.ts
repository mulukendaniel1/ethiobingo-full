// Stage 4A: migration 0002 (cartelas, rounds, round transitions) against a real PostgreSQL test database.
// The tests write rows the way the Stage 4B services will: state change, transition row and audit record in ONE transaction.
// They also write rows the wrong way, and expect the database to refuse.
import { describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { AuditLog } from '../src/lib/audit.ts';
import { PostgresAuditStore } from '../src/db/postgresAuditStore.ts';
import { withTransaction, type SqlClient, type SqlQueryable } from '../src/db/pgTypes.ts';
import { ROUND_COMMANDS, ROUND_STATES, nextState, type RoundCommand, type RoundState } from '../src/domain/roundStateMachine.ts';
import { CARTELA_MAX, formatCartelaCode } from '../src/domain/cartela.ts';
import { DRAW_MODES, commitBallOrder, createBallOrder, newCommitmentSalt, type DrawMode } from '../src/domain/draw.ts';
import { TestDb, pgConfigured, pgTest, type FreshSchema } from './helpers/pgTestDb.ts';
import { useGameFixture } from './helpers/gameFixture.ts';
import { insertSelectionSql } from './helpers/patternFixture.ts';

const SECRET = randomBytes(36).toString('base64url');
let db: TestDb;

const AUDIT_ACTION: Record<string, string> = {
  create: 'round.created',
  start: 'round.started',
  pause: 'round.paused',
  resume: 'round.resumed',
  cancel: 'round.cancelled',
  detect_win: 'win.detected', // W1b
  declare_win: 'win.determined',
  reject_win: 'win.rejected', // W1b, for W2
  settle: 'settlement.computed',
};

const audit = (c: SqlQueryable, action: string, roundId: string | null, actor = 'op-1') =>
  new AuditLog(new PostgresAuditStore(c), SECRET).append({ actorId: actor, action, roundId, payload: { note: 'test' } });

async function code(promise: Promise<unknown>): Promise<string> {
  try {
    await promise;
  } catch (err) {
    return String((err as { code?: string }).code ?? 'no-code') + '|' + String((err as Error).message);
  }
  return 'OK';
}
const refused = async (promise: Promise<unknown>, pattern: RegExp, label: string) => {
  const r = await code(promise);
  assert.notEqual(r, 'OK', `${label}: the database accepted it`);
  assert.match(r, pattern, label);
};
const accepted = async (promise: Promise<unknown>, label: string) => {
  const r = await code(promise);
  assert.equal(r, 'OK', `${label}: ${r}`);
};

const count = async (q: SqlQueryable, table: string): Promise<number> =>
  Number((await q.query(`SELECT count(*)::int AS n FROM ${table}`)).rows[0]?.['n']);

interface RoundOpts {
  id: string;
  mode: DrawMode;
  price: number;
  winners: number;
  operator: number;
  limit: number;
}
const roundOpts = (o: Partial<RoundOpts> = {}): RoundOpts => ({ id: 'r1', mode: 'auto', price: 1000, winners: 8000, operator: 2000, limit: 20, ...o });

const insertRound = (c: SqlQueryable, o: RoundOpts) =>
  c.query(
    `INSERT INTO physical_rounds (id, state, draw_mode, price_santim, winners_bp, operator_bp, player_limit, created_by, deck_id)
     VALUES ($1, 'selling', $2, $3, $4, $5, $6, 'op-1', 1)`,
    [o.id, o.mode, o.price, o.winners, o.operator, o.limit],
  );

const insertTransition = (c: SqlQueryable, t: { round: string; from: string | null; to: string; command: string; actor?: string; reason?: string | null }) =>
  c.query(
    `INSERT INTO physical_round_transitions (round_id, from_state, to_state, command, actor_id, reason) VALUES ($1, $2, $3, $4, $5, $6)`,
    [t.round, t.from, t.to, t.command, t.actor ?? 'op-1', t.reason ?? null],
  );

// The correct way to create a round. P5-C: with the fixture pattern selection (one round.patterns.set record), so it can start.
async function createRound(f: FreshSchema, o: RoundOpts = roundOpts()): Promise<string> {
  await withTransaction(f.pool, async (c) => {
    await insertRound(c, o);
    await insertTransition(c, { round: o.id, from: null, to: 'selling', command: 'create' });
    await audit(c, 'round.created', o.id);
    await insertSelectionSql(c, { auditSecret: SECRET, roundId: o.id });
  });
  return o.id;
}

// The correct way to move a round. Uses the real domain state machine to pick the target state.
async function move(f: FreshSchema, id: string, command: RoundCommand, reason?: string): Promise<RoundState> {
  return withTransaction(f.pool, async (c) => {
    const row = (await c.query(`SELECT state, draw_mode FROM physical_rounds WHERE id = $1 FOR UPDATE`, [id])).rows[0];
    assert.ok(row);
    const res = nextState(String(row['state']) as RoundState, command, { soldCount: 1 });
    assert.ok(res.ok, `domain refuses ${command} from ${String(row['state'])}`);
    await updateRound(c, id, String(row['draw_mode']) as DrawMode, res.to, command, reason);
    await insertTransition(c, { round: id, from: res.from, to: res.to, command, reason: reason ?? null });
    await audit(c, AUDIT_ACTION[command] ?? 'x.none', id);
    return res.to;
  });
}

async function updateRound(c: SqlQueryable, id: string, mode: DrawMode, to: string, command: string, reason?: string): Promise<void> {
  if (command === 'start') {
    if (mode === 'manual-keyed') {
      await c.query(`UPDATE physical_rounds SET state = $2, version = version + 1, started_at = now() WHERE id = $1`, [id, to]);
    } else {
      const order = createBallOrder();
      const salt = newCommitmentSalt();
      await c.query(
        `UPDATE physical_rounds SET state = $2, version = version + 1, started_at = now(), ball_order = $3::smallint[], order_salt = $4, order_commitment = $5 WHERE id = $1`,
        [id, to, `{${order.join(',')}}`, salt, commitBallOrder(order, salt)],
      );
    }
  } else if (command === 'cancel' || command === 'reject_win') {
    await c.query(`UPDATE physical_rounds SET state = $2, version = version + 1, ended_at = now(), cancel_reason = $3 WHERE id = $1`, [id, to, reason ?? null]);
  } else if (command === 'declare_win') {
    await c.query(`UPDATE physical_rounds SET state = $2, version = version + 1, ended_at = now() WHERE id = $1`, [id, to]);
  } else {
    await c.query(`UPDATE physical_rounds SET state = $2, version = version + 1 WHERE id = $1`, [id, to]);
  }
}

// P5-B1: every schema gets an active deck first (test/helpers/gameFixture.ts), so rounds can be created and cartelas registered.
// The raw round inserts below carry deck_id 1, the fixture's deck (migration 0008 requires the active deck on a new round).
const fresh = async () => {
  const f = await db.fresh({ poolMax: 4 });
  await useGameFixture(f, { auditSecret: SECRET });
  return f;
};
// W1c: a schema migrated up to 0014 only. From 0015 on, detect_win needs the draw that completed a sold card in the same transaction
// (test/pg.winVerification.test.ts); the hand-made detection below checks the 0014 live slot alone.
const freshAt0014 = async () => {
  const { loadMigrations, runMigrations } = await import('../src/db/migrate.ts');
  const f = await db.fresh({ poolMax: 4, migrate: false });
  await runMigrations(f.pool, { lockKey: f.lockKey, migrations: loadMigrations().filter((m) => m.id <= '0014') });
  await useGameFixture(f, { auditSecret: SECRET });
  return f;
};

describe('migration 0002 against a real PostgreSQL test database', () => {
  before(async () => {
    if (pgConfigured) db = await TestDb.open();
  });
  after(async () => {
    await db?.close();
  });

  // ------------------------------------------------------------------ naming and migration

  pgTest('every table, function and trigger the migration made starts with physical_', async () => {
    const f = await fresh();
    const tables = (await f.pool.query(`SELECT tablename AS n FROM pg_tables WHERE schemaname = $1`, [f.schema])).rows.map((r) => String(r['n']));
    const funcs = (await f.pool.query(`SELECT p.proname AS n FROM pg_proc p JOIN pg_namespace s ON s.oid = p.pronamespace WHERE s.nspname = $1`, [f.schema])).rows.map((r) => String(r['n']));
    const trigs = (await f.pool.query(`SELECT t.tgname AS n FROM pg_trigger t JOIN pg_class c ON c.oid = t.tgrelid JOIN pg_namespace s ON s.oid = c.relnamespace WHERE s.nspname = $1 AND NOT t.tgisinternal`, [f.schema])).rows.map((r) => String(r['n']));
    for (const n of [...tables, ...funcs, ...trigs]) assert.match(n, /^physical_/, n);
    for (const t of ['physical_audit', 'physical_cartelas', 'physical_rounds', 'physical_round_transitions', 'physical_schema_migrations']) assert.ok(tables.includes(t), t);
  });

  pgTest('running the migrations again changes nothing', async () => {
    const f = await fresh();
    const { runMigrations } = await import('../src/db/migrate.ts');
    const again = await runMigrations(f.pool, { lockKey: f.lockKey });
    assert.equal(again.applied.length, 0);
    assert.ok(again.alreadyApplied.length >= 2);
  });

  // ------------------------------------------------------------------ SQL helpers against the domain code

  pgTest('SQL printed code equals formatCartelaCode for every cartela 1 to 400', async () => {
    const f = await fresh();
    const rows = (await f.pool.query(`SELECT n, physical_cartela_code(n) AS c FROM generate_series(1, 400) AS n ORDER BY n`)).rows;
    assert.equal(rows.length, CARTELA_MAX);
    for (const r of rows) assert.equal(r['c'], formatCartelaCode(Number(r['n'])), `cartela ${String(r['n'])}`);
  });

  pgTest('SQL commitment equals commitBallOrder, and the order check accepts only a full order', async () => {
    const f = await fresh();
    for (let i = 0; i < 5; i++) {
      const order = createBallOrder();
      const salt = newCommitmentSalt();
      const lit = `{${order.join(',')}}`;
      const row = (await f.pool.query(`SELECT physical_commit_ball_order($1::smallint[], $2) AS c, physical_is_ball_order($1::smallint[]) AS ok`, [lit, salt])).rows[0];
      assert.equal(row?.['c'], commitBallOrder(order, salt));
      assert.equal(row?.['ok'], true);
    }
    const bad = async (lit: string) => (await f.pool.query(`SELECT physical_is_ball_order($1::smallint[]) AS ok`, [lit])).rows[0]?.['ok'];
    const full = Array.from({ length: 75 }, (_, i) => i + 1);
    assert.equal(await bad(`{${full.slice(0, 74).join(',')}}`), false, 'too short');
    assert.equal(await bad(`{${[...full.slice(0, 74), 74].join(',')}}`), false, 'duplicate');
    assert.equal(await bad(`{${[...full.slice(0, 74), 76].join(',')}}`), false, 'out of range');
    assert.equal(await bad(`{${[...full.slice(0, 74), 0].join(',')}}`), false, 'zero');
  });

  pgTest('the SQL move table equals the domain state machine for all 36 state pairs and all 6 commands', async () => {
    const f = await fresh();
    for (const from of ROUND_STATES) {
      for (const to of ROUND_STATES) {
        const sql = (await f.pool.query(`SELECT physical_round_command($1, $2) AS c`, [from, to])).rows[0]?.['c'] ?? null;
        const viaDomain = ROUND_COMMANDS.filter((c) => {
          const r = nextState(from, c, { soldCount: 1 });
          return r.ok && r.to === to;
        });
        assert.ok(viaDomain.length <= 1, `${from} to ${to} must map to at most one command`);
        assert.equal(sql, viaDomain[0] ?? null, `${from} to ${to}`);
      }
    }
  });

  // ------------------------------------------------------------------ cartelas

  const registerOne = (c: SqlQueryable, n: number, printed = formatCartelaCode(n), actor = 'op-1') =>
    c.query(`INSERT INTO physical_cartelas (number, printed_code, registered_by) VALUES ($1, $2, $3)`, [n, printed, actor]);

  pgTest('cartelas: registering with its audit record commits, numbers 1 and 400 included', async () => {
    const f = await fresh();
    await withTransaction(f.pool, async (c) => {
      await registerOne(c, 1);
      await registerOne(c, 400);
      await audit(c, 'cartela.registered', null);
    });
    assert.equal(await count(f.pool, 'physical_cartelas'), 2);
  });

  pgTest('cartelas: a bulk registration of all 400 numbers with ONE audit record commits', async () => {
    const f = await fresh();
    await withTransaction(f.pool, async (c) => {
      await c.query(
        `INSERT INTO physical_cartelas (number, printed_code, registered_by) SELECT n, physical_cartela_code(n), 'op-1' FROM generate_series(1, 400) AS n`,
      );
      await audit(c, 'cartela.registered', null);
    });
    assert.equal(await count(f.pool, 'physical_cartelas'), 400);
  });

  pgTest('cartelas: out of range, wrong printed code and duplicates are refused', async () => {
    const f = await fresh();
    const attempt = (fn: (c: SqlQueryable) => Promise<unknown>) =>
      withTransaction(f.pool, async (c) => {
        await fn(c);
        await audit(c, 'cartela.registered', null);
      });
    await refused(attempt((c) => registerOne(c, 0, 'PB-000-0')), /23514/, 'number 0');
    await refused(attempt((c) => registerOne(c, 401, 'PB-401-0')), /23514/, 'number 401');
    await refused(attempt((c) => registerOne(c, 7, 'PB-007-0')), /23514/, 'wrong check digit');
    await refused(attempt((c) => registerOne(c, 7, formatCartelaCode(8))), /23514/, 'code of another cartela');
    await refused(attempt((c) => registerOne(c, 7, formatCartelaCode(7).toLowerCase())), /23514/, 'lower case');
    await accepted(attempt((c) => registerOne(c, 7)), 'valid');
    await refused(attempt((c) => registerOne(c, 7)), /23505/, 'duplicate number');
    assert.equal(await count(f.pool, 'physical_cartelas'), 1);
  });

  pgTest('cartelas: COMMIT is refused without an audit record, with a wrong action, a wrong actor, or an old record', async () => {
    const f = await fresh();
    await refused(withTransaction(f.pool, (c) => registerOne(c, 1)), /23514.*audit/s, 'no audit');
    await refused(withTransaction(f.pool, async (c) => { await registerOne(c, 1); await audit(c, 'sale.created', null); }), /23514/, 'wrong action');
    await refused(withTransaction(f.pool, async (c) => { await registerOne(c, 1); await audit(c, 'cartela.registered', null, 'someone-else'); }), /23514/, 'wrong actor');
    await withTransaction(f.pool, (c) => audit(c, 'cartela.registered', null)); // an audit record in an earlier transaction
    await refused(withTransaction(f.pool, (c) => registerOne(c, 1)), /23514/, 'old audit record');
    assert.equal(await count(f.pool, 'physical_cartelas'), 0);
  });

  pgTest('cartelas: update, delete and truncate are refused', async () => {
    const f = await fresh();
    await withTransaction(f.pool, async (c) => { await registerOne(c, 5); await audit(c, 'cartela.registered', null); });
    await refused(f.pool.query(`UPDATE physical_cartelas SET registered_by = 'x'`), /append-only/, 'update');
    await refused(f.pool.query(`DELETE FROM physical_cartelas`), /append-only/, 'delete');
    // Since 0003 physical_sales references physical_cartelas: a plain TRUNCATE is refused by the foreign key, CASCADE by the trigger.
    await refused(f.pool.query(`TRUNCATE physical_cartelas`), /0A000/, 'truncate');
    await refused(f.pool.query(`TRUNCATE physical_cartelas CASCADE`), /append-only/, 'truncate cascade');
    assert.equal(await count(f.pool, 'physical_cartelas'), 1);
  });

  // ------------------------------------------------------------------ rounds: creation

  pgTest('rounds: a round of every draw mode is created with its transition and audit record', async () => {
    for (const mode of DRAW_MODES) {
      const f = await fresh();
      await createRound(f, roundOpts({ mode }));
      const r = (await f.pool.query(`SELECT state, version, ball_order, order_salt, order_commitment, round_number FROM physical_rounds`)).rows[0];
      assert.equal(r?.['state'], 'selling');
      assert.equal(Number(r?.['version']), 1);
      assert.equal(r?.['ball_order'], null);
      assert.equal(r?.['order_salt'], null);
      assert.equal(r?.['order_commitment'], null);
      assert.equal(await count(f.pool, 'physical_round_transitions'), 1);
    }
  });

  pgTest('rounds: column rules (price, split, player limit, id, mode, state, version)', async () => {
    const f = await fresh();
    const tryRound = (o: RoundOpts) => createRound(f, o);
    for (const price of [0, 1, 999, 1001, 2000, 100000]) await refused(tryRound(roundOpts({ id: `p${price}`, price })), /23514.*physical_rounds_price_ck/s, `price ${price}`);
    await refused(tryRound(roundOpts({ winners: 7000, operator: 2000 })), /23514/, 'split below 10000');
    await refused(tryRound(roundOpts({ winners: 8999, operator: 2000 })), /23514/, 'split above 10000');
    await refused(tryRound(roundOpts({ winners: 4000, operator: 6000 })), /23514/, 'operator above 5000');
    for (const limit of [0, 1, 19, 21, 400, 401]) await refused(tryRound(roundOpts({ id: `l${limit}`, limit })), /23514.*physical_rounds_limit_ck/s, `limit ${limit}`);
    await refused(tryRound(roundOpts({ id: 'bad id!' })), /23514/, 'id pattern');
    await refused(tryRound(roundOpts({ mode: 'turbo' as DrawMode })), /23514/, 'mode');
    await accepted(tryRound(roundOpts({ id: 'exact', price: 1000, limit: 20 })), 'exactly 1000 santim and 20 players');
    assert.equal(await count(f.pool, 'physical_rounds'), 1);
    await move(f, 'exact', 'cancel', 'next case');
    await accepted(tryRound(roundOpts({ id: 'edge', winners: 10000, operator: 0 })), 'split edge values at the fixed price and limit');
    await refused(f.pool.query(`INSERT INTO physical_rounds (id, state, draw_mode, price_santim, winners_bp, operator_bp, player_limit, created_by) VALUES ('x', 'drawing', 'auto', 1000, 8000, 2000, 20, 'op-1')`), /23514|check_violation|selling/, 'new round not selling');
    await refused(f.pool.query(`INSERT INTO physical_rounds (id, state, draw_mode, price_santim, winners_bp, operator_bp, player_limit, created_by, version) VALUES ('y', 'selling', 'auto', 1000, 8000, 2000, 20, 'op-1', 2)`), /selling with version 1/, 'new round version 2');
  });

  pgTest('rounds: creation is refused without a transition, without an audit record, or with a wrong audit action or actor', async () => {
    const f = await fresh();
    const o = roundOpts();
    await refused(withTransaction(f.pool, async (c) => { await insertRound(c, o); await audit(c, 'round.created', o.id); }), /23514/, 'no transition');
    await refused(withTransaction(f.pool, async (c) => { await insertRound(c, o); await insertTransition(c, { round: o.id, from: null, to: 'selling', command: 'create' }); }), /23514.*audit/s, 'no audit');
    await refused(withTransaction(f.pool, async (c) => { await insertRound(c, o); await insertTransition(c, { round: o.id, from: null, to: 'selling', command: 'create' }); await audit(c, 'round.paused', o.id); }), /23514/, 'wrong action');
    await refused(withTransaction(f.pool, async (c) => { await insertRound(c, o); await insertTransition(c, { round: o.id, from: null, to: 'selling', command: 'create' }); await audit(c, 'round.created', 'other-round'); }), /23514/, 'audit for another round');
    await refused(withTransaction(f.pool, async (c) => { await insertRound(c, o); await insertTransition(c, { round: o.id, from: null, to: 'selling', command: 'create' }); await audit(c, 'round.created', o.id, 'someone-else'); }), /23514/, 'audit by another actor');
    await refused(withTransaction(f.pool, async (c) => { await insertTransition(c, { round: o.id, from: null, to: 'selling', command: 'create' }); }), /23503/, 'transition without a round');
    assert.equal(await count(f.pool, 'physical_rounds'), 0);
    assert.equal(await count(f.pool, 'physical_round_transitions'), 0);
  });

  pgTest('rounds: only one live round at a time, and a cancelled round frees the slot', async () => {
    const f = await fresh();
    await createRound(f, roundOpts({ id: 'a' }));
    await refused(createRound(f, roundOpts({ id: 'b' })), /23505/, 'second live round');
    await move(f, 'a', 'cancel', 'wrong venue');
    await accepted(createRound(f, roundOpts({ id: 'b' })), 'after cancel');
    assert.equal(await count(f.pool, 'physical_rounds'), 2);
  });

  // ------------------------------------------------------------------ rounds: permitted moves

  pgTest('rounds: start, pause, resume and cancel keep history and audit together', async () => {
    const f = await fresh();
    const id = await createRound(f);
    assert.equal(await move(f, id, 'start'), 'drawing');
    assert.equal(await move(f, id, 'pause'), 'paused');
    assert.equal(await move(f, id, 'resume'), 'drawing');
    assert.equal(await move(f, id, 'cancel', 'machine broke'), 'cancelled');
    const r = (await f.pool.query(`SELECT state, version, cancel_reason, started_at IS NOT NULL AS s, ended_at IS NOT NULL AS e FROM physical_rounds`)).rows[0];
    assert.equal(r?.['state'], 'cancelled');
    assert.equal(Number(r?.['version']), 5);
    assert.equal(r?.['cancel_reason'], 'machine broke');
    assert.equal(r?.['s'], true);
    assert.equal(r?.['e'], true);
    const t = (await f.pool.query(`SELECT command FROM physical_round_transitions ORDER BY id`)).rows.map((x) => x['command']);
    assert.deepEqual(t, ['create', 'start', 'pause', 'resume', 'cancel']);
    const a = (await f.pool.query(`SELECT action FROM physical_audit WHERE round_id = 'r1' ORDER BY seq`)).rows.map((x) => x['action']);
    assert.deepEqual(a, ['round.created', 'round.patterns.set', 'round.started', 'round.paused', 'round.resumed', 'round.cancelled']); // P5-C: createRound saves the selection
    assert.equal((await new AuditLog(new PostgresAuditStore(f.pool), SECRET).verify()).ok, true);
  });

  pgTest('rounds: the ball order is stored at start, matches its commitment, and a keyed round has none', async () => {
    const f = await fresh();
    await createRound(f, roundOpts({ id: 'srv', mode: 'manual-server' }));
    await move(f, 'srv', 'start');
    const r = (await f.pool.query(`SELECT cardinality(ball_order) AS n, order_salt, order_commitment, physical_commit_ball_order(ball_order, order_salt) AS c FROM physical_rounds WHERE id = 'srv'`)).rows[0];
    assert.equal(Number(r?.['n']), 75);
    assert.match(String(r?.['order_salt']), /^[0-9a-f]{64}$/);
    assert.equal(r?.['order_commitment'], r?.['c']);
    await move(f, 'srv', 'cancel', 'done');
    await createRound(f, roundOpts({ id: 'key', mode: 'manual-keyed' }));
    await move(f, 'key', 'start');
    const k = (await f.pool.query(`SELECT ball_order, order_salt, order_commitment FROM physical_rounds WHERE id = 'key'`)).rows[0];
    assert.deepEqual([k?.['ball_order'], k?.['order_salt'], k?.['order_commitment']], [null, null, null]);
  });

  pgTest('rounds: a win_pending and then a won round hold the live slot until it is settled', async () => {
    const f = await freshAt0014();
    await createRound(f, roundOpts({ id: 'w' }));
    await move(f, 'w', 'start');
    assert.equal(await move(f, 'w', 'detect_win'), 'win_pending');
    await refused(createRound(f, roundOpts({ id: 'n' })), /23505/, 'new round while win_pending');
    assert.equal(await move(f, 'w', 'declare_win'), 'won');
    await refused(createRound(f, roundOpts({ id: 'n' })), /23505/, 'new round while won');
    assert.equal(await move(f, 'w', 'settle'), 'settled');
    await accepted(createRound(f, roundOpts({ id: 'n' })), 'after settle');
  });

  // ------------------------------------------------------------------ rounds: protection against direct changes

  pgTest('protection: a direct UPDATE of the state is refused at COMMIT, alone or with only one of the two records', async () => {
    const f = await fresh();
    const id = await createRound(f, roundOpts({ mode: 'manual-keyed' }));
    const direct = `UPDATE physical_rounds SET state = 'drawing', version = version + 1, started_at = now() WHERE id = $1`;
    await refused(f.pool.query(direct, [id]), /23514.*transition history/s, 'plain UPDATE');
    await refused(withTransaction(f.pool, async (c) => { await c.query(direct, [id]); await insertTransition(c, { round: id, from: 'selling', to: 'drawing', command: 'start' }); }), /23514.*audit/s, 'no audit');
    await refused(withTransaction(f.pool, async (c) => { await c.query(direct, [id]); await audit(c, 'round.started', id); }), /23514.*transition history/s, 'no transition');
    await refused(withTransaction(f.pool, async (c) => { await insertTransition(c, { round: id, from: 'selling', to: 'drawing', command: 'start' }); await audit(c, 'round.started', id); }), /23514.*transition history/s, 'transition without the update');
    const s = (await f.pool.query(`SELECT state, version FROM physical_rounds`)).rows[0];
    assert.equal(s?.['state'], 'selling');
    assert.equal(Number(s?.['version']), 1);
    assert.equal(await count(f.pool, 'physical_round_transitions'), 1);
  });

  pgTest('protection: an audit record from an earlier transaction, another round, another actor or another action does not count', async () => {
    const f = await fresh();
    await createRound(f, roundOpts({ id: 'a', mode: 'manual-keyed' }));
    const step = (auditFn: (c: SqlQueryable) => Promise<unknown>) =>
      withTransaction(f.pool, async (c) => {
        await updateRound(c, 'a', 'manual-keyed', 'drawing', 'start');
        await insertTransition(c, { round: 'a', from: 'selling', to: 'drawing', command: 'start' });
        await auditFn(c);
      });
    await withTransaction(f.pool, (c) => audit(c, 'round.started', 'a')); // an old, committed record
    await refused(step(async () => undefined), /23514.*audit/s, 'old record only');
    await refused(step((c) => audit(c, 'round.started', 'zzz')), /23514/, 'other round');
    await refused(step((c) => audit(c, 'round.started', 'a', 'other-actor')), /23514/, 'other actor');
    await refused(step((c) => audit(c, 'round.paused', 'a')), /23514/, 'other action');
    await accepted(step((c) => audit(c, 'round.started', 'a')), 'the right record');
  });

  pgTest('protection: two transitions in one transaction need two audit records', async () => {
    const f = await fresh();
    const id = await createRound(f, roundOpts({ mode: 'manual-keyed' }));
    await move(f, id, 'start');
    const both = (records: number) =>
      withTransaction(f.pool, async (c) => {
        await c.query(`UPDATE physical_rounds SET state = 'paused', version = version + 1 WHERE id = $1`, [id]);
        await insertTransition(c, { round: id, from: 'drawing', to: 'paused', command: 'pause' });
        await c.query(`UPDATE physical_rounds SET state = 'drawing', version = version + 1 WHERE id = $1`, [id]);
        await insertTransition(c, { round: id, from: 'paused', to: 'drawing', command: 'resume' });
        await audit(c, 'round.paused', id);
        if (records > 1) await audit(c, 'round.resumed', id);
      });
    await refused(both(1), /23514.*audit/s, 'one record for two moves');
    await accepted(both(2), 'two records for two moves');
  });

  pgTest('protection: a repeated command in one transaction needs one audit record for each repeat', async () => {
    const f = await fresh();
    const id = await createRound(f, roundOpts({ mode: 'manual-keyed' }));
    await move(f, id, 'start');
    const threeMoves = (records: string[]) =>
      withTransaction(f.pool, async (c) => {
        const steps: Array<[string, string, string]> = [['drawing', 'paused', 'pause'], ['paused', 'drawing', 'resume'], ['drawing', 'paused', 'pause']];
        for (const [from, to, command] of steps) {
          await c.query(`UPDATE physical_rounds SET state = $2, version = version + 1 WHERE id = $1`, [id, to]);
          await insertTransition(c, { round: id, from, to, command });
        }
        for (const action of records) await audit(c, action, id);
      });
    await refused(threeMoves(['round.paused', 'round.resumed']), /23514.*audit/s, 'pause, resume, pause with two records');
    await accepted(threeMoves(['round.paused', 'round.resumed', 'round.paused']), 'three records');
  });

  pgTest('protection: the recovery pause uses round.recovered, and no other command may', async () => {
    const f = await fresh();
    const id = await createRound(f, roundOpts({ mode: 'manual-keyed' }));
    await move(f, id, 'start');
    const asPause = (action: string, actor = 'system') =>
      withTransaction(f.pool, async (c) => {
        await c.query(`UPDATE physical_rounds SET state = 'paused', version = version + 1 WHERE id = $1`, [id]);
        await insertTransition(c, { round: id, from: 'drawing', to: 'paused', command: 'pause', actor, reason: 'recovered after restart' });
        await audit(c, action, id, actor);
      });
    await refused(asPause('round.cancelled'), /23514/, 'cancel audit for a pause');
    await accepted(asPause('round.recovered'), 'recovery pause');
  });

  pgTest('protection: moves the state machine does not allow are refused immediately', async () => {
    const f = await fresh();
    const id = await createRound(f, roundOpts({ mode: 'manual-keyed' }));
    const jump = (to: string) => f.pool.query(`UPDATE physical_rounds SET state = $2, version = version + 1 WHERE id = $1`, [id, to]);
    await refused(jump('paused'), /cannot move from selling to paused/, 'selling to paused');
    await refused(jump('won'), /cannot move from selling to won/, 'selling to won');
    await refused(jump('settled'), /cannot move from selling to settled/, 'selling to settled');
    await move(f, id, 'cancel', 'stop');
    for (const to of ROUND_STATES) await refused(jump(to), /cannot move from cancelled|must change the state/, `cancelled to ${to}`);
  });

  pgTest('protection: version must grow by exactly 1, and an update must change the state', async () => {
    const f = await fresh();
    const id = await createRound(f, roundOpts({ mode: 'manual-keyed' }));
    await refused(f.pool.query(`UPDATE physical_rounds SET state = 'drawing', version = version + 2, started_at = now() WHERE id = $1`, [id]), /version must grow by exactly 1/, 'jump');
    await refused(f.pool.query(`UPDATE physical_rounds SET state = 'drawing', started_at = now() WHERE id = $1`, [id]), /version must grow by exactly 1/, 'no bump');
    await refused(f.pool.query(`UPDATE physical_rounds SET version = version + 1 WHERE id = $1`, [id]), /must change the state/, 'version only');
    await refused(f.pool.query(`UPDATE physical_rounds SET state = state WHERE id = $1`, [id]), /must change the state/, 'no-op');
  });

  pgTest('protection: fixed columns never change', async () => {
    const f = await fresh();
    const id = await createRound(f);
    for (const set of [
      `id = 'renamed'`, `round_number = 99`, `draw_mode = 'manual-keyed'`, `price_santim = 5000`, `winners_bp = 7000, operator_bp = 3000`,
      `player_limit = 30`, `created_by = 'mallory'`, `created_at = now() - interval '1 day'`,
    ]) {
      await refused(f.pool.query(`UPDATE physical_rounds SET ${set}, state = 'cancelled', version = version + 1, ended_at = now(), cancel_reason = 'x' WHERE id = $1`, [id]), /never change|428C9|can only be updated to DEFAULT/, set);
    }
    assert.equal((await f.pool.query(`SELECT state FROM physical_rounds`)).rows[0]?.['state'], 'selling');
  });

  pgTest('protection: ball order, salt and start time are set once, as a whole, at start only', async () => {
    const f = await fresh();
    await createRound(f, roundOpts({ id: 'r1', mode: 'auto' }));
    const order = createBallOrder();
    const salt = newCommitmentSalt();
    const lit = `{${order.join(',')}}`;
    const start = (set: string, args: unknown[] = []) =>
      withTransaction(f.pool, async (c) => {
        await c.query(`UPDATE physical_rounds SET state = 'drawing', version = version + 1, started_at = now(), ${set} WHERE id = 'r1'`, args);
        await insertTransition(c, { round: 'r1', from: 'selling', to: 'drawing', command: 'start' });
        await audit(c, 'round.started', 'r1');
      });
    await refused(start(`ball_order = NULL`), /23514/, 'started without an order');
    await refused(start(`ball_order = $1::smallint[]`, [lit]), /23514/, 'order without salt and commitment');
    await refused(start(`ball_order = $1::smallint[], order_salt = $2, order_commitment = $3`, [lit, salt, 'a'.repeat(64)]), /23514/, 'wrong commitment');
    const short = `{${order.slice(0, 74).join(',')}}`;
    await refused(start(`ball_order = $1::smallint[], order_salt = $2, order_commitment = $3`, [short, salt, commitBallOrder(order, salt)]), /23514/, 'short order');
    await accepted(start(`ball_order = $1::smallint[], order_salt = $2, order_commitment = $3`, [lit, salt, commitBallOrder(order, salt)]), 'complete order');
    // After the start, nothing about the order or start time may change, on any later move.
    const later = (set: string) =>
      f.pool.query(`UPDATE physical_rounds SET state = 'paused', version = version + 1, ${set} WHERE id = 'r1'`);
    await refused(later(`ball_order = '{${createBallOrder().join(',')}}'::smallint[]`), /fixed once the round has started|23514/, 'change order');
    await refused(later(`order_salt = '${newCommitmentSalt()}'`), /fixed once the round has started|23514/, 'change salt');
    await refused(later(`order_commitment = '${'b'.repeat(64)}'`), /fixed once the round has started|23514/, 'change commitment');
    await refused(later(`started_at = now() + interval '1 hour'`), /fixed once the round has started/, 'change start time');
  });

  pgTest('protection: a keyed round refuses a ball order, a server round refuses to start without one', async () => {
    const f = await fresh();
    await createRound(f, roundOpts({ id: 'k', mode: 'manual-keyed' }));
    const order = createBallOrder();
    const salt = newCommitmentSalt();
    await refused(
      withTransaction(f.pool, async (c) => {
        await c.query(
          `UPDATE physical_rounds SET state = 'drawing', version = version + 1, started_at = now(), ball_order = $1::smallint[], order_salt = $2, order_commitment = $3 WHERE id = 'k'`,
          [`{${order.join(',')}}`, salt, commitBallOrder(order, salt)],
        );
        await insertTransition(c, { round: 'k', from: 'selling', to: 'drawing', command: 'start' });
        await audit(c, 'round.started', 'k');
      }),
      /23514/,
      'keyed round with an order',
    );
    await move(f, 'k', 'cancel', 'x');
    await createRound(f, roundOpts({ id: 's', mode: 'auto' }));
    await refused(
      withTransaction(f.pool, async (c) => {
        await c.query(`UPDATE physical_rounds SET state = 'drawing', version = version + 1, started_at = now() WHERE id = 's'`);
        await insertTransition(c, { round: 's', from: 'selling', to: 'drawing', command: 'start' });
        await audit(c, 'round.started', 's');
      }),
      /23514/,
      'server round without an order',
    );
  });

  pgTest('protection: cancellation needs a non-empty reason of at most 500 characters, and only a cancellation has one', async () => {
    const f = await fresh();
    const id = await createRound(f, roundOpts({ mode: 'manual-keyed' }));
    const cancelWith = (reason: string | null) =>
      withTransaction(f.pool, async (c) => {
        await c.query(`UPDATE physical_rounds SET state = 'cancelled', version = version + 1, ended_at = now(), cancel_reason = $2 WHERE id = $1`, [id, reason]);
        await insertTransition(c, { round: id, from: 'selling', to: 'cancelled', command: 'cancel', reason });
        await audit(c, 'round.cancelled', id);
      });
    await refused(cancelWith(null), /23514/, 'no reason');
    await refused(cancelWith(''), /23514/, 'empty reason');
    await refused(cancelWith('   '), /23514/, 'blank reason');
    await refused(cancelWith('x'.repeat(501)), /23514/, '501 characters');
    await accepted(cancelWith('x'.repeat(500)), '500 characters');
    const f2 = await fresh();
    const id2 = await createRound(f2, roundOpts({ mode: 'manual-keyed' }));
    await refused(f2.pool.query(`UPDATE physical_rounds SET state = 'drawing', version = version + 1, started_at = now(), cancel_reason = 'x' WHERE id = $1`, [id2]), /23514|reason belongs/, 'reason on a start');
  });

  pgTest('protection: the cancel reason in the round must equal the one in the transition', async () => {
    const f = await fresh();
    const id = await createRound(f, roundOpts({ mode: 'manual-keyed' }));
    await refused(
      withTransaction(f.pool, async (c) => {
        await c.query(`UPDATE physical_rounds SET state = 'cancelled', version = version + 1, ended_at = now(), cancel_reason = 'reason A' WHERE id = $1`, [id]);
        await insertTransition(c, { round: id, from: 'selling', to: 'cancelled', command: 'cancel', reason: 'reason B' });
        await audit(c, 'round.cancelled', id);
      }),
      /23514.*cancel reason/s,
      'mismatched reasons',
    );
  });

  pgTest('protection: ended_at follows the state', async () => {
    const f = await fresh();
    const id = await createRound(f, roundOpts({ mode: 'manual-keyed' }));
    await refused(
      withTransaction(f.pool, async (c) => {
        await c.query(`UPDATE physical_rounds SET state = 'cancelled', version = version + 1, cancel_reason = 'x' WHERE id = $1`, [id]);
        await insertTransition(c, { round: id, from: 'selling', to: 'cancelled', command: 'cancel', reason: 'x' });
        await audit(c, 'round.cancelled', id);
      }),
      /23514/,
      'cancelled without ended_at',
    );
    await refused(f.pool.query(`UPDATE physical_rounds SET state = 'drawing', version = version + 1, started_at = now(), ended_at = now() WHERE id = $1`, [id]), /23514/, 'drawing with ended_at');
  });

  // ------------------------------------------------------------------ transitions table

  pgTest('transitions: wrong command for the pair, broken chain and first-row rules are refused', async () => {
    const f = await fresh();
    const id = await createRound(f, roundOpts({ mode: 'manual-keyed' }));
    const doMove = (t: { from: string | null; to: string; command: string }) =>
      withTransaction(f.pool, async (c) => {
        await c.query(`UPDATE physical_rounds SET state = 'drawing', version = version + 1, started_at = now() WHERE id = $1`, [id]);
        await insertTransition(c, { round: id, ...t });
        await audit(c, 'round.started', id);
      });
    await refused(doMove({ from: 'selling', to: 'drawing', command: 'pause' }), /23514/, 'wrong command');
    await refused(doMove({ from: 'paused', to: 'drawing', command: 'resume' }), /previous to_state/, 'chain: wrong from_state');
    await refused(doMove({ from: null, to: 'selling', command: 'create' }), /previous to_state/, 'a second create');
    await refused(f.pool.query(`INSERT INTO physical_round_transitions (round_id, from_state, to_state, command, actor_id) VALUES ('nope', NULL, 'selling', 'create', 'op-1')`), /23503/, 'unknown round');
    await accepted(doMove({ from: 'selling', to: 'drawing', command: 'start' }), 'correct move');
  });

  pgTest('transitions: update, delete and truncate are refused, and a forged tx_id is replaced', async () => {
    const f = await fresh();
    await createRound(f);
    await refused(f.pool.query(`UPDATE physical_round_transitions SET reason = 'x'`), /append-only/, 'update');
    await refused(f.pool.query(`DELETE FROM physical_round_transitions`), /append-only/, 'delete');
    await refused(f.pool.query(`TRUNCATE physical_round_transitions`), /append-only/, 'truncate');
    await withTransaction(f.pool, async (c) => {
      await c.query(`UPDATE physical_rounds SET state = 'cancelled', version = version + 1, ended_at = now(), cancel_reason = 'x' WHERE id = 'r1'`);
      await c.query(
        `INSERT INTO physical_round_transitions (round_id, from_state, to_state, command, actor_id, reason, tx_id) VALUES ('r1', 'selling', 'cancelled', 'cancel', 'op-1', 'x', '1'::xid8)`,
      );
      const ok = (await c.query(`SELECT bool_and(tx_id = pg_current_xact_id() OR command = 'create') AS ok FROM physical_round_transitions WHERE command = 'cancel'`)).rows[0];
      assert.equal(ok?.['ok'], true, 'tx_id must be stamped by the database');
      await audit(c, 'round.cancelled', 'r1');
    });
  });

  pgTest('rounds: delete and truncate are refused', async () => {
    const f = await fresh();
    await createRound(f);
    await refused(f.pool.query(`DELETE FROM physical_rounds`), /append-only/, 'delete');
    await refused(f.pool.query(`TRUNCATE physical_rounds CASCADE`), /append-only/, 'truncate');
    assert.equal(await count(f.pool, 'physical_rounds'), 1);
  });

  // ------------------------------------------------------------------ concurrency and the audit chain

  pgTest('concurrency: two sessions creating a live round at once give exactly one winner', async () => {
    const f = await fresh();
    const results = await Promise.all(['p', 'q', 'r', 's'].map((id) => code(createRound(f, roundOpts({ id })))));
    assert.equal(results.filter((r) => r === 'OK').length, 1, results.join(' || '));
    assert.equal(await count(f.pool, 'physical_rounds'), 1);
    assert.equal(await count(f.pool, 'physical_round_transitions'), 1);
  });

  pgTest('concurrency: two sessions moving one round at once leave a consistent history', async () => {
    const f = await fresh();
    const id = await createRound(f, roundOpts({ mode: 'manual-keyed' }));
    const writers = [f.makePool(2), f.makePool(2)];
    const go = (pool: FreshSchema['pool'], cmd: 'start' | 'cancel') =>
      withTransaction(pool, async (c) => {
        const cur = String((await c.query(`SELECT state FROM physical_rounds WHERE id = $1 FOR UPDATE`, [id])).rows[0]?.['state']);
        const res = nextState(cur as RoundState, cmd, { soldCount: 1 });
        if (!res.ok) throw new Error(`domain: ${res.code}`);
        await updateRound(c, id, 'manual-keyed', res.to, cmd, 'race');
        await insertTransition(c, { round: id, from: res.from, to: res.to, command: cmd, reason: cmd === 'cancel' ? 'race' : null });
        await audit(c, AUDIT_ACTION[cmd] ?? 'x.none', id);
      });
    const out = await Promise.all([code(go(writers[0]!, 'start')), code(go(writers[1]!, 'cancel'))]);
    assert.ok(out.filter((r) => r === 'OK').length >= 1, out.join(' || '));
    const r = (await f.pool.query(`SELECT state, version FROM physical_rounds`)).rows[0];
    assert.equal(Number(r?.['version']), await count(f.pool, 'physical_round_transitions'));
    assert.equal((await new AuditLog(new PostgresAuditStore(f.pool), SECRET).verify()).ok, true);
  });
});
