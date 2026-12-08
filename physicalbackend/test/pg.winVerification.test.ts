// W1c: migration 0015 (winner detection bound in the database, the claim check table) and its rollback script, against throw-away
// pt_<random> schemas of the PostgreSQL test database only. What is shown:
//   the draw service detects inside the draw: every sold card the ball completes, several on one ball, server and keyed rounds; the
//   round is win_pending in the same transaction, with candidates, the detect_win transition and both audit records;
//   two draws at once: exactly one commits and detects, the other is refused; nothing is drawn after the detection;
//   direct SQL cannot leave a completion undetected, invent or alter a candidate, detect without the draw, or misstate the
//   win.detected record; each refusal differs from the accepted detection (the positive control) in one fact only;
//   the claim check table records the facts as they are and needs its claim.checked record; one check per cartela per draw count;
//   0015 refuses a schema with a live round; the rollback removes exactly what 0015 created, refuses once any candidate or check
//   exists, and 0015 applies again.
import { ENTITLED } from './helpers/entitlement.ts';
import { describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { AuditLog } from '../src/lib/audit.ts';
import { PostgresAuditStore } from '../src/db/postgresAuditStore.ts';
import { UnitOfWork, type Tx } from '../src/db/unitOfWork.ts';
import { loadMigrations, runMigrations } from '../src/db/migrate.ts';
import { readSnapshot } from '../src/db/readSnapshot.ts';
import { validateAllRounds } from '../src/db/historyReader.ts';
import { withTransaction, type SqlPool, type SqlQueryable } from '../src/db/pgTypes.ts';
import { DrawRoundNotDrawingError, DrawService, DrawStaleError, WIN_DETECTED_ACTION } from '../src/services/drawService.ts';
import { RoundService, type ApprovedCommissionSource } from '../src/services/roundService.ts';
import { TestDb, pgConfigured, pgTest, type FreshSchema } from './helpers/pgTestDb.ts';
import { useGameFixture } from './helpers/gameFixture.ts';
import { selectingBeforeStart } from './helpers/patternFixture.ts';
import { drawUntilWin, sellForWin } from './helpers/winPending.ts';

const SECRET = randomBytes(36).toString('base64url');
const ROLLBACK_SQL = readFileSync(fileURLToPath(new URL('../src/db/rollback/0015_physical_win_verification.rollback.sql', import.meta.url)), 'utf8');
const UP_TO_0014 = loadMigrations().filter((m) => m.id <= '0014');
// W2: this file checks 0015 and its rollback, so the schemas of the migration and rollback tests stop at 0015 (0016 to 0018 have
// their own rollbacks, checked in test/pg.winDecision.test.ts; the 0015 rollback refuses while a later migration is recorded).
const UP_TO_0015 = loadMigrations().filter((m) => m.id <= '0015');
const ADMIN = 'main_admin' as const;

let db: TestDb;

const uow = (pool: SqlPool) => new UnitOfWork({ pool, auditSecret: SECRET });
const approved: ApprovedCommissionSource = { approvedOperatorBp: async () => 1500 };
const rounds = (pool: SqlPool) => selectingBeforeStart(new RoundService({ entitlement: ENTITLED, uow: uow(pool), db: pool, sales: { countActiveSales: async () => 1 }, commission: approved }), pool, SECRET);
const draws = (pool: SqlPool) => new DrawService({ uow: uow(pool), db: pool });
const verifyChain = (p: SqlPool) => new AuditLog(new PostgresAuditStore(p), SECRET).verify();
const one = async (p: SqlQueryable, sql: string, values: unknown[] = []) => (await p.query(sql, values)).rows[0]?.['v'];
const num = async (p: SqlQueryable, sql: string, values: unknown[] = []) => Number(await one(p, sql, values));
const recorded0015 = (p: SqlQueryable) => num(p, `SELECT count(*)::int AS v FROM physical_schema_migrations WHERE id = '0015'`);
const validate = (pool: SqlPool) => readSnapshot(pool, (q) => validateAllRounds(q));

async function failure(p: Promise<unknown>): Promise<Error & { code?: string; constraint?: string }> {
  try {
    await p;
  } catch (err) {
    return err as Error & { code?: string; constraint?: string };
  }
  assert.fail('expected a refusal');
}

async function fresh(poolMax = 3): Promise<FreshSchema> {
  const f = await db.fresh({ poolMax });
  await useGameFixture(f, { auditSecret: SECRET });
  return f;
}

// A schema migrated up to 0014 only, with the test deck: the state 0015 starts from.
async function at0014(poolMax = 3): Promise<FreshSchema> {
  const f = await db.fresh({ poolMax, migrate: false });
  await runMigrations(f.pool, { lockKey: f.lockKey, migrations: UP_TO_0014 });
  await useGameFixture(f, { auditSecret: SECRET });
  return f;
}

// W2: a schema migrated up to 0015 only, with the test deck.
async function at0015(poolMax = 3): Promise<FreshSchema> {
  const f = await db.fresh({ poolMax, migrate: false });
  await runMigrations(f.pool, { lockKey: f.lockKey, migrations: UP_TO_0015 });
  await useGameFixture(f, { auditSecret: SECRET });
  return f;
}

// The row1 numbers (cells 0..4) of the given cards of the active deck.
async function row1(pool: SqlPool, numbers: number[]): Promise<Map<number, number[]>> {
  const res = await pool.query(`SELECT c.number, c.cells FROM physical_cards c JOIN physical_active_deck a ON a.deck_id = c.deck_id WHERE c.number = ANY ($1)`, [numbers]);
  return new Map(res.rows.map((r) => [Number(r['number']), (r['cells'] as number[]).slice(0, 5).map(Number)]));
}

// A manual-keyed round with the given cartelas sold, started, and its keyed draws so far.
async function keyedRound(f: FreshSchema, sold: number[]): Promise<{ id: string; key: (n: number, ball: number, pool?: SqlPool) => ReturnType<DrawService['drawKeyed']> }> {
  const id = (await rounds(f.pool).create({ actorId: 'op-1', drawMode: 'manual-keyed' })).id;
  for (const c of sold) await sellForWin(f, { auditSecret: SECRET, roundId: id, cartela: c });
  await rounds(f.pool).start({ roundId: id, actorId: 'op-1' });
  return { id, key: (n, ball, pool = f.pool) => draws(pool).drawKeyed({ roundId: id, actorId: 'op-2', expectedDrawCount: n, ball, ballConfirm: ball }) };
}

// A keyed draw written by hand, as 0004 accepts it (row, draw.number record), with `extra` in the same transaction.
type Drawn = { id: string; seq: number; ball: number };
function rawDraw(pool: SqlPool, roundId: string, ball: number, extra?: (tx: Tx, d: Drawn) => Promise<void>) {
  return uow(pool).run(async (tx) => {
    await tx.query(`SELECT id FROM physical_rounds WHERE id = $1 FOR UPDATE`, [roundId]);
    const seq = Number((await tx.query(`SELECT count(*)::int AS n FROM physical_draws WHERE round_id = $1`, [roundId])).rows[0]?.['n']) + 1;
    const d = { id: randomUUID(), seq, ball };
    await tx.query(`INSERT INTO physical_draws (id, round_id, seq, ball, source, drawn_by) VALUES ($1, $2, $3, $4, 'keyed', 'op-2')`, [d.id, roundId, seq, ball]);
    await tx.audit.append({ actorId: 'op-2', action: 'draw.number', roundId, payload: { drawId: d.id, seq, ball, source: 'keyed' } });
    await extra?.(tx, d);
  });
}

// The detection written by hand: candidate rows, the move, the transition and the win.detected record (actor op-2, as the draw).
async function rawDetect(tx: Tx, roundId: string, d: Drawn, candidates: Array<[number, string[]]>, cartelas: number[]): Promise<void> {
  for (const [n, p] of candidates) {
    await tx.query(`INSERT INTO physical_win_candidates (round_id, cartela_number, draw_seq, patterns) VALUES ($1, $2, $3, $4::text[])`, [roundId, n, d.seq, p]);
  }
  const v = Number((await tx.query(`UPDATE physical_rounds SET state = 'win_pending', version = version + 1 WHERE id = $1 RETURNING version`, [roundId])).rows[0]?.['version']);
  await tx.query(`INSERT INTO physical_round_transitions (round_id, from_state, to_state, command, actor_id) VALUES ($1, 'drawing', 'win_pending', 'detect_win', 'op-2')`, [roundId]);
  await tx.audit.append({ actorId: 'op-2', action: WIN_DETECTED_ACTION, roundId,
    payload: { command: 'detect_win', from: 'drawing', to: 'win_pending', version: v, drawId: d.id, seq: d.seq, ball: d.ball, cartelas } });
}

// A claim check written by hand with its claim.checked record (W1d writes it through its service).
function rawClaim(pool: SqlPool, o: { roundId: string; cartela: number; drawCount: number; state: string; result: string; patterns: string[]; request: string; audit?: boolean }) {
  return uow(pool).run(async (tx) => {
    const id = `claim-${randomUUID()}`;
    await tx.query(`INSERT INTO physical_claim_checks (id, round_id, cartela_number, draw_count, round_state, result, patterns, client_request_id, checked_by)
      VALUES ($1, $2, $3, $4, $5, $6, $7::text[], $8, 'op-1')`, [id, o.roundId, o.cartela, o.drawCount, o.state, o.result, o.patterns, o.request]);
    await tx.audit.append({ actorId: 'op-1', action: o.audit === false ? 'claim.other' : 'claim.checked', roundId: o.roundId,
      payload: { claimId: id, cartelaNumber: o.cartela, drawCount: o.drawCount, state: o.state, result: o.result, patterns: o.patterns } });
  });
}

async function runRollback(pool: SqlPool): Promise<void> {
  const client = await pool.connect();
  try {
    await client.query(ROLLBACK_SQL);
  } catch (err) {
    await client.query('ROLLBACK').catch(() => undefined);
    throw err;
  } finally {
    client.release(true);
  }
}

// Every relation, function and user trigger of the test schema, by name.
async function objects(pool: SqlPool): Promise<string[]> {
  return (await pool.query(`SELECT 'r:' || relname AS o FROM pg_class WHERE relnamespace = current_schema()::regnamespace
    UNION ALL SELECT 'f:' || proname FROM pg_proc WHERE pronamespace = current_schema()::regnamespace
    UNION ALL SELECT 't:' || tgname FROM pg_trigger t JOIN pg_class c ON c.oid = t.tgrelid WHERE c.relnamespace = current_schema()::regnamespace AND NOT t.tgisinternal
    ORDER BY 1`)).rows.map((r) => String(r['o']));
}

describe('W1c: migration 0015 (winner detection in the database) and its rollback against a real PostgreSQL test database', () => {
  before(async () => {
    if (pgConfigured) db = await TestDb.open();
  });
  after(async () => {
    await db?.close();
  });

  // ------------------------------------------------------------------ the draw service

  pgTest('a server drawn round: the draw that completes a sold card stops the round; candidates, transition and records agree with the database', async () => {
    const f = await fresh(3);
    const id = (await rounds(f.pool).create({ actorId: 'op-1', drawMode: 'auto' })).id;
    for (const c of [1, 2, 3]) await sellForWin(f, { auditSecret: SECRET, roundId: id, cartela: c });
    await rounds(f.pool).start({ roundId: id, actorId: 'op-1' });
    const r = await drawUntilWin(f, { auditSecret: SECRET, roundId: id, actorId: 'op-2' });
    const seq = r.drawCount;
    assert.ok(r.win !== null && r.win.cartelas.length >= 1 && r.win.cartelas.every((c) => [1, 2, 3].includes(c)));
    assert.equal(await one(f.pool, `SELECT state AS v FROM physical_rounds WHERE id = $1`, [id]), 'win_pending');
    const stored = (await f.pool.query(`SELECT cartela_number AS c, draw_seq AS s, patterns AS p FROM physical_win_candidates WHERE round_id = $1 ORDER BY 1`, [id])).rows;
    const recomputed = (await f.pool.query(`SELECT cartela_number AS c, patterns AS p FROM physical_round_completions($1, $2) ORDER BY 1`, [id, seq])).rows;
    assert.deepEqual(stored.map((x) => [Number(x['c']), Number(x['s']), x['p']]), recomputed.map((x) => [Number(x['c']), seq, x['p']]));
    assert.deepEqual(stored.map((x) => Number(x['c'])), r.win!.cartelas);
    for (let s = 1; s < seq; s += 1) assert.equal(await num(f.pool, `SELECT count(*)::int AS v FROM physical_round_completions($1, $2)`, [id, s]), 0, `draw ${s} completed nothing`);
    const t = (await f.pool.query(`SELECT from_state, to_state, command, actor_id FROM physical_round_transitions WHERE round_id = $1 ORDER BY version DESC LIMIT 1`, [id])).rows[0];
    assert.deepEqual(t, { from_state: 'drawing', to_state: 'win_pending', command: 'detect_win', actor_id: 'op-2' });
    const rec = (await f.pool.query(`SELECT actor_id, payload FROM physical_audit WHERE round_id = $1 AND action = 'win.detected'`, [id])).rows;
    assert.equal(rec.length, 1);
    const drawRow = (await f.pool.query(`SELECT id, ball FROM physical_draws WHERE round_id = $1 AND seq = $2`, [id, seq])).rows[0]!;
    const version = await num(f.pool, `SELECT version AS v FROM physical_rounds WHERE id = $1`, [id]);
    assert.deepEqual([rec[0]!['actor_id'], JSON.parse(String(rec[0]!['payload']))], ['op-2',
      { command: 'detect_win', from: 'drawing', to: 'win_pending', version, drawId: drawRow['id'], seq, ball: Number(drawRow['ball']), cartelas: r.win!.cartelas }]);
    assert.ok((await failure(draws(f.pool).drawNext({ roundId: id, actorId: 'op-1', expectedDrawCount: seq }))) instanceof DrawRoundNotDrawingError);
    assert.equal(await num(f.pool, `SELECT count(*)::int AS v FROM physical_draws WHERE round_id = $1`, [id]), seq, 'nothing drawn after the detection');
    assert.equal((await validate(f.pool)).damaged, null);
    assert.equal((await verifyChain(f.pool)).ok, true);
    await f.pool.end();
  });

  pgTest('a keyed round: two sold cards completed by the same ball are both candidates of that one draw; a third sold card is not', async () => {
    const f = await fresh(3);
    // Two cards of the deck sharing their first row1 number (column B): that number completes both.
    const pair = (await f.pool.query(`SELECT a.number AS a, b.number AS b FROM physical_cards a JOIN physical_cards b ON b.deck_id = a.deck_id AND b.number > a.number
      AND b.cells[1] = a.cells[1] JOIN physical_active_deck d ON d.deck_id = a.deck_id ORDER BY a.number, b.number LIMIT 1`)).rows[0]!;
    const [a, b] = [Number(pair['a']), Number(pair['b'])];
    const rows = await row1(f.pool, [a, b]);
    const shared = rows.get(a)![0]!;
    const third = (await f.pool.query(`SELECT c.number AS v FROM physical_cards c JOIN physical_active_deck d ON d.deck_id = c.deck_id
      WHERE c.number NOT IN ($1, $2) AND NOT (c.cells[1:5] && $3::smallint[]) ORDER BY c.number LIMIT 1`, [a, b, [...rows.get(a)!, ...rows.get(b)!]])).rows[0]!['v'];
    const r = await keyedRound(f, [a, b, Number(third)]);
    const before = [...new Set([...rows.get(a)!, ...rows.get(b)!])].filter((n) => n !== shared);
    for (const [i, n] of before.entries()) assert.equal((await r.key(i, n)).win, null, `ball ${n} completes nothing yet`);
    const det = await r.key(before.length, shared);
    assert.deepEqual(det.win, { cartelas: [a, b].sort((x, y) => x - y) });
    assert.deepEqual((await f.pool.query(`SELECT cartela_number AS c, draw_seq AS s, patterns AS p FROM physical_win_candidates WHERE round_id = $1 ORDER BY 1`, [r.id])).rows
      .map((x) => [Number(x['c']), Number(x['s']), x['p']]), [a, b].sort((x, y) => x - y).map((c) => [c, before.length + 1, ['row1']]));
    assert.equal(await num(f.pool, `SELECT count(*)::int AS v FROM physical_round_transitions WHERE round_id = $1 AND command = 'detect_win'`, [r.id]), 1);
    assert.equal(await num(f.pool, `SELECT count(*)::int AS v FROM physical_audit WHERE round_id = $1 AND action = 'win.detected'`, [r.id]), 1);
    assert.equal((await verifyChain(f.pool)).ok, true);
    await f.pool.end();
  });

  pgTest('two draws at once, both keying the completing ball: exactly one commits and detects; the other is refused; one detection', async () => {
    const f = await fresh(3);
    const other = f.makePool(2);
    const need = (await row1(f.pool, [1])).get(1)!;
    const r = await keyedRound(f, [1]);
    for (let i = 0; i < 4; i += 1) await r.key(i, need[i]!);
    const out = await Promise.allSettled([r.key(4, need[4]!), r.key(4, need[4]!, other)]);
    const ok = out.filter((o) => o.status === 'fulfilled');
    assert.equal(ok.length, 1, JSON.stringify(out.map((o) => o.status)));
    assert.deepEqual((ok[0] as PromiseFulfilledResult<Awaited<ReturnType<typeof r.key>>>).value.win, { cartelas: [1] });
    const lost = (out.find((o) => o.status === 'rejected') as PromiseRejectedResult).reason;
    assert.ok(lost instanceof DrawRoundNotDrawingError || lost instanceof DrawStaleError, String(lost));
    assert.equal(await num(f.pool, `SELECT count(*)::int AS v FROM physical_draws WHERE round_id = $1`, [r.id]), 5);
    assert.equal(await num(f.pool, `SELECT count(*)::int AS v FROM physical_win_candidates WHERE round_id = $1`, [r.id]), 1);
    assert.equal(await num(f.pool, `SELECT count(*)::int AS v FROM physical_round_transitions WHERE round_id = $1 AND command = 'detect_win'`, [r.id]), 1);
    assert.equal((await verifyChain(f.pool)).ok, true);
    await other.end();
    await f.pool.end();
  });

  // ------------------------------------------------------------------ direct SQL

  pgTest('direct SQL: a completion cannot stay undetected, a candidate cannot be invented or altered, a detection cannot be misstated', async () => {
    const f = await fresh(3);
    const need = (await row1(f.pool, [1])).get(1)!;
    const r = await keyedRound(f, [1, 2]);
    for (let i = 0; i < 4; i += 1) await r.key(i, need[i]!);
    const notCard = (await f.pool.query(`SELECT x AS v FROM generate_series(1, 75) x WHERE x <> ALL ((SELECT cells FROM physical_cards c JOIN physical_active_deck d ON d.deck_id = c.deck_id WHERE c.number = 1)::int[])
      AND x <> ALL ((SELECT cells FROM physical_cards c JOIN physical_active_deck d ON d.deck_id = c.deck_id WHERE c.number = 2)::int[]) AND x <> ALL ($1::int[]) LIMIT 1`, [need])).rows[0]!['v'];
    const last = need[4]!;
    const refusedWith = async (p: Promise<unknown>, re: RegExp) => assert.match((await failure(p)).message, re);

    await refusedWith(rawDraw(f.pool, r.id, last), /draw 5 of round .* completed a sold card; the round must move to win_pending in the same transaction/);
    await refusedWith(rawDraw(f.pool, r.id, last, (tx, d) => rawDetect(tx, r.id, d, [], [1])), /the candidates of draw 5 .* must be exactly the sold cards that ball completed/);
    await refusedWith(rawDraw(f.pool, r.id, last, (tx, d) => rawDetect(tx, r.id, d, [[1, ['row1']], [2, ['row1']]], [1, 2])), /must be exactly the sold cards/);
    await refusedWith(rawDraw(f.pool, r.id, last, (tx, d) => rawDetect(tx, r.id, d, [[1, ['row1', 'colB']]], [1])), /must be exactly the sold cards/);
    await refusedWith(rawDraw(f.pool, r.id, last, (tx, d) => rawDetect(tx, r.id, d, [[1, ['row1']]], [1, 2])), /needs exactly one matching win.detected audit record/);
    await refusedWith(rawDraw(f.pool, r.id, last, (tx, d) => rawDetect(tx, r.id, { ...d, ball: d.ball === 75 ? 74 : 75 }, [[1, ['row1']]], [1])), /needs exactly one matching win.detected audit record/);
    await refusedWith(rawDraw(f.pool, r.id, Number(notCard), (tx, d) => rawDetect(tx, r.id, d, [[1, ['row1']]], [1])), /must be exactly the sold cards/);
    await refusedWith(rawDraw(f.pool, r.id, Number(notCard), (tx, d) => rawDetect(tx, r.id, d, [], [])), /moved to win_pending, but draw 5 completed no sold card/);
    // A detection with no draw of its own.
    await refusedWith(uow(f.pool).run(async (tx) => {
      await tx.query(`SELECT id FROM physical_rounds WHERE id = $1 FOR UPDATE`, [r.id]);
      const d = (await tx.query(`SELECT id, seq, ball FROM physical_draws WHERE round_id = $1 AND seq = 4`, [r.id])).rows[0]!;
      await rawDetect(tx, r.id, { id: String(d['id']), seq: 4, ball: Number(d['ball']) }, [], [1]);
    }), /needs the draw that completed the cards, in the same transaction/);
    assert.deepEqual([await one(f.pool, `SELECT state AS v FROM physical_rounds WHERE id = $1`, [r.id]), await num(f.pool, `SELECT count(*)::int AS v FROM physical_draws WHERE round_id = $1`, [r.id])],
      ['drawing', 4], 'nothing committed');

    // The positive control: the same detection, every fact right, commits.
    await rawDraw(f.pool, r.id, last, (tx, d) => rawDetect(tx, r.id, d, [[1, ['row1']]], [1]));
    assert.equal(await one(f.pool, `SELECT state AS v FROM physical_rounds WHERE id = $1`, [r.id]), 'win_pending');
    // Written only by the draw's own transaction, and never changed.
    await refusedWith(withTransaction(f.pool, (c) => c.query(`INSERT INTO physical_win_candidates (round_id, cartela_number, draw_seq, patterns) VALUES ($1, 2, 5, ARRAY['row1'])`, [r.id])),
      /a candidate is written only by the transaction of the draw that completed it/);
    await failure(f.pool.query(`UPDATE physical_win_candidates SET patterns = ARRAY['colB'] WHERE round_id = $1`, [r.id]));
    await failure(f.pool.query(`DELETE FROM physical_win_candidates WHERE round_id = $1`, [r.id]));
    assert.equal(await num(f.pool, `SELECT count(*)::int AS v FROM physical_win_candidates WHERE round_id = $1`, [r.id]), 1);
    assert.equal((await validate(f.pool)).damaged, null);
    assert.equal((await verifyChain(f.pool)).ok, true);
    await f.pool.end();
  });

  // ------------------------------------------------------------------ the claim check table (written by W1d)

  pgTest('claim checks: the row must state the facts as they are, with its claim.checked record; one per cartela per draw count and per request', async () => {
    const f = await fresh(3);
    const need = (await row1(f.pool, [1])).get(1)!;
    const r = await keyedRound(f, [1, 2]);
    for (let i = 0; i < 5; i += 1) await r.key(i, need[i]!);
    const base = { roundId: r.id, drawCount: 5, state: 'win_pending' };
    await rawClaim(f.pool, { ...base, cartela: 1, result: 'candidate', patterns: ['row1'], request: 'request-0001' });
    await rawClaim(f.pool, { ...base, cartela: 2, result: 'not_won', patterns: [], request: 'request-0002' });
    await rawClaim(f.pool, { ...base, cartela: 399, result: 'not_registered', patterns: [], request: 'request-0003' });
    const facts = /must record the round state, the draw count and the result as they are now/;
    assert.match((await failure(rawClaim(f.pool, { ...base, cartela: 3, result: 'not_won', patterns: [], request: 'request-0004' }))).message, facts, 'registered? no: not_registered');
    assert.match((await failure(rawClaim(f.pool, { ...base, cartela: 2, drawCount: 4, result: 'not_won', patterns: [], request: 'request-0005' }))).message, facts);
    assert.match((await failure(rawClaim(f.pool, { ...base, cartela: 2, state: 'drawing', result: 'not_won', patterns: [], request: 'request-0006' }))).message, facts);
    assert.match((await failure(rawClaim(f.pool, { ...base, cartela: 2, result: 'candidate', patterns: ['row1'], request: 'request-0007' }))).message, facts);
    assert.match((await failure(rawClaim(f.pool, { ...base, cartela: 1, result: 'candidate', patterns: ['row1'], request: 'request-0008' }))).message, /physical_claim_checks_once_uq/);
    assert.match((await failure(rawClaim(f.pool, { ...base, cartela: 3, result: 'not_registered', patterns: [], request: 'request-0001' }))).message, /physical_claim_checks_request_uq/);
    assert.match((await failure(rawClaim(f.pool, { ...base, cartela: 3, result: 'not_registered', patterns: [], request: 'request-0009', audit: false }))).message,
      /needs exactly one matching claim.checked audit record/);
    assert.equal(await num(f.pool, `SELECT count(*)::int AS v FROM physical_claim_checks`), 3);
    await failure(f.pool.query(`UPDATE physical_claim_checks SET result = 'not_won'`));
    assert.equal((await verifyChain(f.pool)).ok, true);
    await f.pool.end();
  });

  // ------------------------------------------------------------------ precondition and rollback

  pgTest('0015 on a schema with a live round is refused and changes nothing; after the round is cancelled it applies', async () => {
    const f = await at0014(3);
    const before = await objects(f.pool);
    const id = (await rounds(f.pool).create({ actorId: 'op-1', drawMode: 'auto' })).id;
    assert.match((await failure(runMigrations(f.pool, { lockKey: f.lockKey, migrations: UP_TO_0015 }))).message, /finish or cancel every round before migration 0015/);
    assert.equal(await recorded0015(f.pool), 0);
    assert.deepEqual(await objects(f.pool), before, 'nothing created');
    await rounds(f.pool).cancel({ role: ADMIN, roundId: id, actorId: 'admin-1', reason: 'before 0015' });
    assert.deepEqual((await runMigrations(f.pool, { lockKey: f.lockKey, migrations: UP_TO_0015 })).applied, ['0015']);
    await f.pool.end();
  });

  pgTest('rollback: removes exactly what 0015 created, the audit log untouched; 0015 applies again to the same result', async () => {
    const ref = await at0014(1);
    const at14 = await objects(ref.pool);
    await ref.pool.end();
    const f = await at0015(2); // W2
    const full = await objects(f.pool);
    assert.ok(full.includes('r:physical_win_candidates') && full.includes('r:physical_claim_checks') && full.includes('t:physical_draws_win_check'));
    const id = (await rounds(f.pool).create({ actorId: 'op-1', drawMode: 'auto' })).id;
    await rounds(f.pool).cancel({ role: ADMIN, roundId: id, actorId: 'admin-1', reason: 'before the rollback' });
    const audits = await num(f.pool, `SELECT count(*)::int AS v FROM physical_audit`);
    await runRollback(f.pool);
    assert.deepEqual(await objects(f.pool), at14);
    assert.equal(await recorded0015(f.pool), 0);
    assert.equal(await num(f.pool, `SELECT count(*)::int AS v FROM physical_audit`), audits);
    assert.equal((await verifyChain(f.pool)).ok, true);
    assert.deepEqual((await runMigrations(f.pool, { lockKey: f.lockKey, migrations: UP_TO_0015 })).applied, ['0015']);
    assert.deepEqual(await objects(f.pool), full);
    assert.match((await failure(runRollback(f.pool).then(() => runRollback(f.pool)))).message, /migration 0015 is not recorded here/);
    await f.pool.end();
  });

  pgTest('rollback: refused, with nothing changed, while a round is live, once a candidate exists, and after a later migration', async () => {
    const f = await at0015(2); // W2
    const full = await objects(f.pool);
    const id = (await rounds(f.pool).create({ actorId: 'op-1', drawMode: 'manual-keyed' })).id;
    assert.match((await failure(runRollback(f.pool))).message, /finish or cancel every round first/);
    await f.pool.query(`INSERT INTO physical_schema_migrations (id, name, checksum) VALUES ('0016', 'physical_later', repeat('0', 64))`);
    assert.match((await failure(runRollback(f.pool))).message, /a later migration is recorded/);
    await f.pool.query(`DELETE FROM physical_schema_migrations WHERE id = '0016'`);
    await rounds(f.pool).cancel({ role: ADMIN, roundId: id, actorId: 'admin-1', reason: 'next' });
    const need = (await row1(f.pool, [1])).get(1)!;
    const r = await keyedRound(f, [1]);
    for (let i = 0; i < 5; i += 1) await r.key(i, need[i]!);
    await rounds(f.pool).declareWin({ roundId: r.id, actorId: 'system' });
    await rounds(f.pool).settle({ roundId: r.id, actorId: 'system' });
    assert.match((await failure(runRollback(f.pool))).message, /win candidates or claim checks exist/);
    assert.deepEqual(await objects(f.pool), full);
    assert.equal(await recorded0015(f.pool), 1);
    await f.pool.end();
  });
});
