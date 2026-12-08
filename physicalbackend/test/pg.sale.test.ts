// Stage 4E: SaleService against a real PostgreSQL test database (migration 0003, the real repositories and UnitOfWork).
// Proves sales, replays and refusals end to end, the player limit with PostgreSQL as the identity authority, rollback, concurrency on
// several pools, and that RoundService.start counts real sales. The database guards on their own are in test/pg.salesSchema.test.ts.
// Pools are small and closed by every test: the shared test server allows 100 connections and test files run in parallel.
import { ENTITLED } from './helpers/entitlement.ts';
import { describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { inspect } from 'node:util';
import { AuditLog } from '../src/lib/audit.ts';
import { PostgresAuditStore } from '../src/db/postgresAuditStore.ts';
import { TxDatabaseError, UnitOfWork, type Tx } from '../src/db/unitOfWork.ts';
import type { SqlClient, SqlPool, SqlQueryable } from '../src/db/pgTypes.ts';
import { PostgresRoundRepository, type RoundStore } from '../src/db/roundRepository.ts';
import { PostgresSalesRepository, type SaleStore } from '../src/db/salesRepository.ts';
import { CartelaService } from '../src/services/cartelaService.ts';
import { RoundService, RoundTransitionError, type ApprovedCommissionSource, type TxRunner } from '../src/services/roundService.ts';
import {
  SaleAlreadySoldError,
  SaleIdempotencyError,
  SaleNotRegisteredError,
  SalePlayerLimitError,
  SaleRoundNotFoundError,
  SaleRoundNotSellingError,
  SaleService,
  validatePlayerLabel,
  type SaleResult,
} from '../src/services/saleService.ts';
import { formatCartelaCode } from '../src/domain/cartela.ts';
import { formatLogLine } from '../src/lib/log.ts';
import { TestDb, pgConfigured, pgTest, type FreshSchema } from './helpers/pgTestDb.ts';
import { useGameFixture } from './helpers/gameFixture.ts';
import { selectingBeforeStart } from './helpers/patternFixture.ts';

const SECRET = randomBytes(36).toString('base64url');
let db: TestDb;

// P5-B1: every schema gets an active deck first (test/helpers/gameFixture.ts); setup() registers its cartelas into that deck.
const fresh = async (max = 2): Promise<FreshSchema> => {
  const f = await db.fresh({ poolMax: max });
  await useGameFixture(f, { auditSecret: SECRET });
  return f;
};
const uow = (pool: SqlPool) => new UnitOfWork({ pool, auditSecret: SECRET });
const approved: ApprovedCommissionSource = { approvedOperatorBp: async () => 1500 };
// No `sales` option: RoundService uses the real PostgresActiveSalesCounter.
// P5-C: a round starts only with a pattern selection: the round services below save the fixture selection first
// (selectingBeforeStart, test/helpers/patternFixture.ts: one round.patterns.set record per started round).
const rounds = (pool: SqlPool) => selectingBeforeStart(new RoundService({ entitlement: ENTITLED, uow: uow(pool), db: pool, commission: approved }), pool, SECRET);
const sales = (pool: SqlPool, runner: TxRunner = uow(pool)) => new SaleService({ entitlement: ENTITLED, uow: runner, db: pool });
const req = () => randomBytes(8).toString('hex');
const count = async (p: SqlPool, sql: string, values: unknown[] = []) => Number((await p.query(sql, values)).rows[0]?.['n']);
const saleCount = (p: SqlPool, roundId: string) => count(p, `SELECT count(*)::int AS n FROM physical_sales WHERE round_id = $1`, [roundId]);
const saleAudits = (p: SqlPool, roundId: string) => count(p, `SELECT count(*)::int AS n FROM physical_audit WHERE action = 'sale.created' AND round_id = $1`, [roundId]);
const playerCount = (p: SqlPool, roundId: string) => count(p, `SELECT count(DISTINCT player_key)::int AS n FROM physical_sales WHERE round_id = $1`, [roundId]);
const verifyChain = (p: SqlPool) => new AuditLog(new PostgresAuditStore(p), SECRET).verify();
const cp = (...points: number[]) => String.fromCodePoint(...points);

// A selling round with cartelas 1..n registered.
async function setup(f: FreshSchema, n = 30): Promise<string> {
  await new CartelaService({ uow: uow(f.pool), db: f.pool }).registerList({ actorId: 'admin-1', list: `1-${n}` });
  return (await rounds(f.pool).create({ actorId: 'op-1', drawMode: 'auto' })).id;
}

async function refusal(p: Promise<unknown>): Promise<unknown> {
  try {
    await p;
  } catch (err) {
    return err;
  }
  assert.fail('expected a refusal');
}

function assertNoLabel(value: unknown, words: readonly string[]): void {
  const seen = [String(value), JSON.stringify(value), inspect(value, { depth: 6, showHidden: true }), formatLogLine('error', 'sale', { err: value })];
  for (const s of seen) for (const w of words) assert.ok(!s.toLowerCase().includes(w.toLowerCase()), `label leaked (${w}): ${s}`);
}

describe('SaleService against a real PostgreSQL test database', () => {
  before(async () => {
    if (pgConfigured) db = await TestDb.open();
  });
  after(async () => {
    await db?.close();
  });

  // ------------------------------------------------------------------ one sale

  pgTest('a sale writes one row and one sale.created record with exactly the approved payload; the chain verifies', async () => {
    const f = await fresh();
    const roundId = await setup(f);
    const res = await sales(f.pool).sell({ actorId: 'op-1', roundId, cartela: 12, playerLabel: `  Abebe ${cp(0xa0)}  Kebede `, clientRequestId: req() });
    assert.equal(res.replayed, false);
    if (res.replayed) return;
    assert.equal(res.sale.playerLabel, 'Abebe Kebede', 'stored as PostgreSQL normalized it');
    assert.equal(res.sale.priceSantim, 1000);
    assert.equal(res.newPlayer, true);
    assert.equal(res.playerCount, 1);
    assert.ok(!('playerKey' in res.sale));
    assert.equal(await saleCount(f.pool, roundId), 1);
    const audit = (await f.pool.query(`SELECT seq, actor_id, round_id, payload FROM physical_audit WHERE action = 'sale.created'`)).rows;
    assert.equal(audit.length, 1);
    assert.equal(Number(audit[0]!['seq']), res.auditSeq);
    assert.equal(audit[0]!['actor_id'], 'op-1');
    assert.equal(audit[0]!['round_id'], roundId);
    assert.deepEqual(JSON.parse(String(audit[0]!['payload'])), { saleId: res.sale.id, cartelaNumber: 12, priceSantim: 1000, newPlayer: true, playerCount: 1 });
    const everything = JSON.stringify((await f.pool.query(`SELECT * FROM physical_audit`)).rows);
    assertNoLabel(everything, ['Abebe', 'Kebede']);
    assert.equal((await verifyChain(f.pool)).ok, true);
    await f.pool.end();
  });

  pgTest('the service label check agrees with the database rule on every sample', async () => {
    const f = await fresh(1);
    // A scratch copy of physical_sales with its CHECK constraints and generated key, but without triggers or foreign keys.
    await f.pool.query(`CREATE TABLE label_probe (LIKE physical_sales INCLUDING DEFAULTS INCLUDING CONSTRAINTS INCLUDING GENERATED)`);
    const samples = [
      'Abebe', '  Abebe   Kebede ', `Jose${cp(0x301)}`, 'አበበ ከበደ', "O'Neil-Smith Jr.", '123', 'a'.repeat(40), 'a'.repeat(41), 'አ'.repeat(40), 'አ'.repeat(41),
      `${cp(0x17f)}am`, `${cp(0x130)}stanbul`, `${cp(0x212a)}ebede`, 'Δημήτρης', '...', "'-'", '<b>', 'a@b', '+251911223344', `a${cp(0x1361)}`,
      `a${cp(0x200b)}b`, `a${cp(0x85)}b`, cp(0xfeff), `${cp(0xfeff)}Abebe${cp(0x2029)}`, '   ', '', `a${cp(0x1f600)}`, `x${cp(0x1249)}`, `${cp(0xab2e)}`, `${cp(0xab2f)}`,
    ];
    for (const [i, raw] of samples.entries()) {
      const js = validatePlayerLabel(raw);
      const pg = await f.pool
        .query(
          `INSERT INTO label_probe (id, round_id, cartela_number, player_label, price_santim, client_request_id, sold_by)
           VALUES ($1, 'r', 1, physical_player_label($2::text), 1000, 'probe-req-1', 'op') RETURNING player_label`,
          [`p${i}`, raw],
        )
        .then((r) => ({ ok: true as const, label: String(r.rows[0]?.['player_label']) }), () => ({ ok: false as const }));
      assert.equal(js.ok, pg.ok, `${JSON.stringify(raw)}: service ${js.ok ? 'accepts' : 'refuses'}, database ${pg.ok ? 'accepts' : 'refuses'}`);
      if (js.ok && pg.ok) assert.equal(js.label, pg.label, JSON.stringify(raw));
    }
    await f.pool.end();
  });

  // ------------------------------------------------------------------ refusals

  pgTest('refusals: unknown round, unregistered, already sold, not selling; nothing is written and no label leaks', async () => {
    const f = await fresh();
    const roundId = await setup(f, 10);
    const svc = sales(f.pool);
    await svc.sell({ actorId: 'op-1', roundId, cartela: 1, playerLabel: 'Almaz Tesfaye', clientRequestId: req() });
    const base = { actorId: 'op-1', roundId, playerLabel: 'Almaz Tesfaye' };
    // Started one at a time: a refusal must not reject before the test awaits it.
    const cases: Array<[() => Promise<unknown>, new (...a: never[]) => Error]> = [
      [() => svc.sell({ ...base, roundId: 'no-such-round', cartela: 2, clientRequestId: req() }), SaleRoundNotFoundError],
      [() => svc.sell({ ...base, cartela: 11, clientRequestId: req() }), SaleNotRegisteredError],
      [() => svc.sell({ ...base, cartela: 1, clientRequestId: req() }), SaleAlreadySoldError],
    ];
    for (const [run, cls] of cases) {
      const err = await refusal(run());
      assert.ok(err instanceof cls, String(err));
      assertNoLabel(err, ['Almaz', 'Tesfaye']);
    }
    await rounds(f.pool).start({ roundId, actorId: 'op-1' });
    const late = await refusal(svc.sell({ ...base, cartela: 2, clientRequestId: req() }));
    assert.ok(late instanceof SaleRoundNotSellingError);
    assert.equal(late.state, 'drawing');
    assert.equal(await saleCount(f.pool, roundId), 1);
    assert.equal(await saleAudits(f.pool, roundId), 1);
    assert.equal((await verifyChain(f.pool)).ok, true);
    await f.pool.end();
  });

  pgTest('a sale into a cancelled round is refused', async () => {
    const f = await fresh();
    const roundId = await setup(f, 5);
    await rounds(f.pool).cancel({ roundId, actorId: 'op-1', role: 'operator', reason: 'test' });
    const err = await refusal(sales(f.pool).sell({ actorId: 'op-1', roundId, cartela: 1, playerLabel: 'Almaz', clientRequestId: req() }));
    assert.ok(err instanceof SaleRoundNotSellingError);
    assert.equal(err.state, 'cancelled');
    assert.equal(await saleCount(f.pool, roundId), 0);
    await f.pool.end();
  });

  // ------------------------------------------------------------------ player limit, identity from PostgreSQL

  pgTest('player limit: 20 players by PostgreSQL identity; the 21st new player is refused; variants of known players may buy more', async () => {
    const f = await fresh();
    const roundId = await setup(f, 30);
    const svc = sales(f.pool);
    const names = Array.from({ length: 20 }, (_, i) => `Player ${String.fromCharCode(65 + i)}`);
    names[0] = `Jose${cp(0x301)}`; // decomposed: the same player as the composed form below
    names[1] = 'አበበ ከበደ';
    names[2] = `${cp(0x130)}stanbul`; // the same player as Istanbul
    for (const [i, name] of names.entries()) await svc.sell({ actorId: 'op-1', roundId, cartela: i + 1, playerLabel: name, clientRequestId: req() });
    assert.equal(await playerCount(f.pool, roundId), 20);
    const err = await refusal(svc.sell({ actorId: 'op-1', roundId, cartela: 21, playerLabel: 'Newcomer', clientRequestId: req() }));
    assert.ok(err instanceof SalePlayerLimitError);
    assert.equal(err.playerLimit, 20);
    const refusedLong = await refusal(svc.sell({ actorId: 'op-1', roundId, cartela: 21, playerLabel: `${cp(0x17f)}am`, clientRequestId: req() }));
    assert.ok(refusedLong instanceof SalePlayerLimitError, 'ſam is a new player (not sam)');
    let cartela = 21;
    for (const known of [`Jos${cp(0xe9)}`, 'JOSÉ', '  አበበ   ከበደ ', 'Istanbul', 'player t']) {
      const r = await svc.sell({ actorId: 'op-1', roundId, cartela: cartela++, playerLabel: known, clientRequestId: req() });
      assert.ok(!r.replayed && r.newPlayer === false && r.playerCount === 20, `${known} is a known player`);
    }
    assert.equal(await playerCount(f.pool, roundId), 20);
    await f.pool.end();
  });

  // ------------------------------------------------------------------ idempotency

  pgTest('replay: the same request returns the original sale and writes nothing, also after start and after cancel', async () => {
    const f = await fresh();
    const roundId = await setup(f, 5);
    const svc = sales(f.pool);
    const c = { actorId: 'op-1', roundId, cartela: 3, playerLabel: 'Almaz', clientRequestId: req() };
    const first = await svc.sell(c);
    const again = await svc.sell({ ...c, cartela: formatCartelaCode(3), playerLabel: '  ALMAZ ' });
    assert.equal(again.replayed, true);
    assert.deepEqual(again.sale, first.sale);
    await rounds(f.pool).start({ roundId, actorId: 'op-1' });
    const afterStart = await svc.sell(c);
    assert.equal(afterStart.replayed, true, 'honoured after selling closed');
    const conflict = await refusal(svc.sell({ ...c, cartela: 4 }));
    assert.ok(conflict instanceof SaleIdempotencyError);
    assert.equal(conflict.saleId, first.sale.id);
    assert.ok((await refusal(svc.sell({ ...c, playerLabel: 'Almaz T' }))) instanceof SaleIdempotencyError);
    assert.ok((await refusal(svc.sell({ ...c, actorId: 'op-2' }))) instanceof SaleIdempotencyError);
    assert.equal(await saleCount(f.pool, roundId), 1);
    assert.equal(await saleAudits(f.pool, roundId), 1, 'a replay never writes a second audit record');
    assert.equal((await verifyChain(f.pool)).ok, true);
    await f.pool.end();
  });

  // ------------------------------------------------------------------ rollback

  pgTest('rollback: a failure after the insert or at the audit write leaves no sale and no audit record', async () => {
    const f = await fresh();
    const roundId = await setup(f, 5);
    const real = uow(f.pool);
    const auditBefore = await count(f.pool, `SELECT count(*)::int AS n FROM physical_audit`);
    // Fails the audit append of the sale (the business row is already inserted at that point).
    const failingAudit: TxRunner = {
      run: (fn) => real.run((tx: Tx) => fn({ ...tx, audit: { ...tx.audit, append: () => Promise.reject(new Error('injected audit failure')) } })),
    };
    assert.match(String(await refusal(sales(f.pool, failingAudit).sell({ actorId: 'op-1', roundId, cartela: 1, playerLabel: 'Almaz', clientRequestId: req() }))), /injected audit failure/);
    // Fails right after the insert, before the audit.
    const failingInsert = new SaleService({ entitlement: ENTITLED,
      uow: real,
      db: f.pool,
      sales: (q): SaleStore => {
        const repo = new PostgresSalesRepository(q);
        return {
          insertSale: async (s) => {
            await repo.insertSale(s);
            throw new Error('injected failure after insert');
          },
          findByRequestId: (r, id) => repo.findByRequestId(r, id),
          findActiveByCartela: (r, n) => repo.findActiveByCartela(r, n),
          playerKeyOf: (raw) => repo.playerKeyOf(raw),
          hasPlayer: (r, raw) => repo.hasPlayer(r, raw),
          distinctPlayers: (r) => repo.distinctPlayers(r),
          list: (r) => repo.list(r),
          count: (r) => repo.count(r),
        };
      },
    });
    assert.match(String(await refusal(failingInsert.sell({ actorId: 'op-1', roundId, cartela: 2, playerLabel: 'Almaz', clientRequestId: req() }))), /injected failure after insert/);
    assert.equal(await saleCount(f.pool, roundId), 0);
    assert.equal(await count(f.pool, `SELECT count(*)::int AS n FROM physical_audit`), auditBefore);
    // The cartelas and the request ids are free again.
    const ok = await sales(f.pool).sell({ actorId: 'op-1', roundId, cartela: 1, playerLabel: 'Almaz', clientRequestId: req() });
    assert.equal(ok.replayed, false);
    assert.equal((await verifyChain(f.pool)).ok, true);
    await f.pool.end();
  });

  // ------------------------------------------------------------------ RoundService.start with the real counter

  pgTest('RoundService.start counts real sales: refused with none, allowed after one, and no sale enters afterwards', async () => {
    const f = await fresh();
    const roundId = await setup(f, 5);
    const rs = rounds(f.pool);
    const none = await refusal(rs.start({ roundId, actorId: 'op-1' }));
    assert.ok(none instanceof RoundTransitionError, String(none));
    assert.equal((await rs.get(roundId))?.state, 'selling');
    const c = { actorId: 'op-1', roundId, cartela: 1, playerLabel: 'Almaz', clientRequestId: req() };
    await sales(f.pool).sell(c);
    assert.equal((await rs.start({ roundId, actorId: 'op-1' })).state, 'drawing');
    assert.ok((await refusal(sales(f.pool).sell({ ...c, cartela: 2, clientRequestId: req() }))) instanceof SaleRoundNotSellingError);
    assert.equal((await sales(f.pool).sell(c)).replayed, true);
    assert.equal(await saleCount(f.pool, roundId), 1);
    await f.pool.end();
  });

  // ------------------------------------------------------------------ concurrency (3 small pools)

  pgTest('concurrency: 10 sales of the same cartela at once: exactly one sale, nine already_sold', async () => {
    const f = await fresh(2);
    const roundId = await setup(f, 5);
    const pools = [f.pool, f.makePool(2), f.makePool(2)];
    const out = await Promise.allSettled(
      Array.from({ length: 10 }, (_, i) => sales(pools[i % 3]!).sell({ actorId: 'op-1', roundId, cartela: 5, playerLabel: `Player ${String.fromCharCode(65 + i)}`, clientRequestId: req() })),
    );
    assert.equal(out.filter((o) => o.status === 'fulfilled').length, 1);
    for (const o of out) if (o.status === 'rejected') assert.ok(o.reason instanceof SaleAlreadySoldError, String(o.reason));
    assert.equal(await saleCount(f.pool, roundId), 1);
    assert.equal(await saleAudits(f.pool, roundId), 1);
    for (const p of pools) await p.end();
  });

  pgTest('concurrency: 10 requests with the same clientRequestId at once: one sale, nine replays, one audit record', async () => {
    const f = await fresh(2);
    const roundId = await setup(f, 5);
    const pools = [f.pool, f.makePool(2), f.makePool(2)];
    const c = { actorId: 'op-1', roundId, cartela: 2, playerLabel: 'Almaz', clientRequestId: req() };
    const out: SaleResult[] = await Promise.all(Array.from({ length: 10 }, (_, i) => sales(pools[i % 3]!).sell(c)));
    assert.equal(out.filter((r) => !r.replayed).length, 1);
    assert.equal(out.filter((r) => r.replayed).length, 9);
    assert.equal(new Set(out.map((r) => r.sale.id)).size, 1, 'every answer is the same sale');
    assert.equal(await saleCount(f.pool, roundId), 1);
    assert.equal(await saleAudits(f.pool, roundId), 1);
    for (const p of pools) await p.end();
  });

  pgTest('concurrency: 19 players, then 5 new players at once: exactly one is accepted', async () => {
    const f = await fresh(2);
    const roundId = await setup(f, 30);
    for (let i = 1; i <= 19; i++) await sales(f.pool).sell({ actorId: 'op-1', roundId, cartela: i, playerLabel: `Player ${i}`, clientRequestId: req() });
    const pools = [f.pool, f.makePool(2), f.makePool(2)];
    const out = await Promise.allSettled(
      Array.from({ length: 5 }, (_, i) => sales(pools[i % 3]!).sell({ actorId: 'op-1', roundId, cartela: 20 + i, playerLabel: `Newcomer ${i}`, clientRequestId: req() })),
    );
    assert.equal(out.filter((o) => o.status === 'fulfilled').length, 1);
    for (const o of out) if (o.status === 'rejected') assert.ok(o.reason instanceof SalePlayerLimitError, String(o.reason));
    assert.equal(await playerCount(f.pool, roundId), 20);
    for (const p of pools) await p.end();
  });

  pgTest('concurrency: 30 sales of different cartelas at once all commit; audit records are contiguous and the chain verifies', async () => {
    const f = await fresh(2);
    const roundId = await setup(f, 30);
    const pools = [f.pool, f.makePool(2), f.makePool(2)];
    const out = await Promise.all(
      Array.from({ length: 30 }, (_, i) => sales(pools[i % 3]!).sell({ actorId: 'op-1', roundId, cartela: i + 1, playerLabel: `Player ${i % 10}`, clientRequestId: req() })),
    );
    assert.ok(out.every((r) => !r.replayed));
    assert.equal(await saleCount(f.pool, roundId), 30);
    assert.equal(await playerCount(f.pool, roundId), 10);
    const counts = out.flatMap((r) => (r.replayed ? [] : [r])).sort((a, b) => a.auditSeq - b.auditSeq).map((r) => r.playerCount);
    for (let i = 1; i < counts.length; i++) assert.ok(counts[i]! >= counts[i - 1]!, 'player counts grow with the chain order');
    assert.equal(counts.at(-1), 10);
    const seqs = (await f.pool.query(`SELECT seq FROM physical_audit ORDER BY seq`)).rows.map((r) => Number(r['seq']));
    seqs.forEach((s, i) => assert.equal(s, i + 1));
    assert.equal((await verifyChain(f.pool)).ok, true);
    for (const p of pools) await p.end();
  });

  // ------------------------------------------------------------------ a replay ends in ROLLBACK, never in COMMIT

  pgTest('replay and conflict: the transaction ends with ROLLBACK, takes no audit lock, inserts nothing; only a real sale commits', async () => {
    const f = await fresh();
    const roundId = await setup(f, 5);
    const rec = recording(f.pool);
    const svc = new SaleService({ entitlement: ENTITLED, uow: uow(rec.pool), db: rec.pool });
    const c = { actorId: 'op-1', roundId, cartela: 1, playerLabel: 'Almaz', clientRequestId: req() };
    await svc.sell(c);
    assert.ok(rec.log.includes('COMMIT') && rec.log.some((s) => s.startsWith('INSERT INTO physical_sales')), 'the real sale commits');
    const auditsBefore = await count(f.pool, `SELECT count(*)::int AS n FROM physical_audit`);
    for (const [what, run] of [
      ['replay', () => svc.sell(c)],
      ['conflict', () => svc.sell({ ...c, cartela: 2 }).catch((e: unknown) => e)],
    ] as const) {
      rec.log.length = 0;
      const out = await run();
      if (what === 'replay') assert.equal((out as SaleResult).replayed, true);
      else assert.ok(out instanceof SaleIdempotencyError);
      assert.equal(rec.log[0], 'BEGIN ISOLATION LEVEL READ COMMITTED', what);
      assert.equal(rec.log.at(-1), 'ROLLBACK', `${what} ends with ROLLBACK`);
      assert.ok(!rec.log.includes('COMMIT'), `${what} never commits`);
      assert.ok(!rec.log.some((s) => /^(INSERT|UPDATE|DELETE)\b/.test(s)), `${what} writes nothing: ${rec.log.join(' | ')}`);
      assert.ok(!rec.log.some((s) => s.includes('pg_advisory_xact_lock')), `${what} never takes the audit lock`);
      assert.ok(rec.log.some((s) => s.includes('FOR UPDATE')), `${what} still locks the round first`);
    }
    assert.equal(await count(f.pool, `SELECT count(*)::int AS n FROM physical_audit`), auditsBefore, 'no audit record');
    assert.equal(await saleCount(f.pool, roundId), 1);
    assert.equal((await verifyChain(f.pool)).ok, true);
    await f.pool.end();
  });

  // ------------------------------------------------------------------ commit-time failure injection

  pgTest('commit-time failure: an audit record that does not match the sale is refused at COMMIT; nothing is kept and no label leaks', async () => {
    const f = await fresh();
    const roundId = await setup(f, 5);
    const real = uow(f.pool);
    const tamper = (change: (payload: Record<string, unknown>) => Record<string, unknown>): TxRunner => ({
      run: (fn) => real.run((tx: Tx) => fn({ ...tx, audit: { ...tx.audit, append: (input) => tx.audit.append({ ...input, payload: change(input.payload ?? {}) }) } })),
    });
    const auditsBefore = await count(f.pool, `SELECT count(*)::int AS n FROM physical_audit`);
    const variants: Array<[string, (p: Record<string, unknown>) => Record<string, unknown>]> = [
      ['another sale id', (p) => ({ ...p, saleId: 'someone-else' })],
      ['another cartela', (p) => ({ ...p, cartelaNumber: 99 })],
      ['a label added to the payload', (p) => ({ ...p, playerLabel: 'Almaz Tesfaye' })],
    ];
    for (const [what, change] of variants) {
      const err = await refusal(sales(f.pool, tamper(change)).sell({ actorId: 'op-1', roundId, cartela: 1, playerLabel: 'Almaz Tesfaye', clientRequestId: req() }));
      assert.ok(err instanceof TxDatabaseError, `${what}: ${String(err)}`);
      assert.equal(err.code, '23514', what);
      assert.match(err.message, /needs exactly one matching sale\.created audit record/, what);
      assertNoLabel(err, ['Almaz', 'Tesfaye']);
    }
    assert.equal(await saleCount(f.pool, roundId), 0);
    assert.equal(await count(f.pool, `SELECT count(*)::int AS n FROM physical_audit`), auditsBefore);
    // The pool is healthy and the cartela and request ids are free: an honest sale goes through.
    assert.equal((await sales(f.pool).sell({ actorId: 'op-1', roundId, cartela: 1, playerLabel: 'Almaz Tesfaye', clientRequestId: req() })).replayed, false);
    assert.equal((await verifyChain(f.pool)).ok, true);
    await f.pool.end();
  });

  // ------------------------------------------------------------------ deterministic lock order (round row first)
  // A hook runs right after one command has locked the round row. It starts the other command and waits until PostgreSQL reports it
  // blocked by this backend (pg_blocking_pids), so the order is forced, not hoped for.

  pgTest('start holds the round lock: a sale that arrives waits, then is refused (round_not_selling); no sale enters the started round', async () => {
    const f = await fresh(2);
    const roundId = await setup(f, 5);
    await sales(f.pool).sell({ actorId: 'op-1', roundId, cartela: 1, playerLabel: 'Almaz', clientRequestId: req() });
    const other = f.makePool(1);
    const probe = f.makePool(1);
    let sale: Promise<unknown> = Promise.resolve();
    const rs = selectingBeforeStart(new RoundService({ entitlement: ENTITLED,
      uow: uow(f.pool), db: f.pool, commission: approved,
      store: afterLock(async (tx) => {
        const pid = await backendPid(tx);
        sale = settle(sales(other).sell({ actorId: 'op-1', roundId, cartela: 2, playerLabel: 'Almaz', clientRequestId: req() }));
        await waitUntilBlockedBy(probe, pid);
      }),
    }), f.pool, SECRET);
    assert.equal((await rs.start({ roundId, actorId: 'op-1' })).state, 'drawing');
    const late = await sale;
    assert.ok(late instanceof SaleRoundNotSellingError, String(late));
    assert.equal(late.state, 'drawing');
    assert.equal(await saleCount(f.pool, roundId), 1);
    await assertSalesBefore(f.pool, roundId, 'round.started');
    for (const p of [f.pool, other, probe]) await p.end();
  });

  pgTest('a sale holds the round lock: start waits, then counts that sale (it would be refused with zero sales)', async () => {
    const f = await fresh(2);
    const roundId = await setup(f, 5);
    const other = f.makePool(1);
    const probe = f.makePool(1);
    let start: Promise<unknown> = Promise.resolve();
    const svc = new SaleService({ entitlement: ENTITLED,
      uow: uow(f.pool), db: f.pool,
      rounds: afterLock(async (tx) => {
        const pid = await backendPid(tx);
        start = settle(rounds(other).start({ roundId, actorId: 'op-1' }));
        await waitUntilBlockedBy(probe, pid);
      }),
    });
    assert.equal((await svc.sell({ actorId: 'op-1', roundId, cartela: 1, playerLabel: 'Almaz', clientRequestId: req() })).replayed, false);
    const started = await start;
    assert.ok(!(started instanceof Error), String(started));
    assert.equal((started as { state: string }).state, 'drawing', 'start saw the sale that committed while it waited');
    await assertSalesBefore(f.pool, roundId, 'round.started');
    for (const p of [f.pool, other, probe]) await p.end();
  });

  pgTest('cancel holds the round lock: a sale that arrives waits, then is refused; a sale holding the lock commits before the cancel', async () => {
    const f = await fresh(2);
    const other = f.makePool(1);
    const probe = f.makePool(1);
    // 1. cancel first
    const r1 = await setup(f, 5);
    let sale: Promise<unknown> = Promise.resolve();
    const rs = new RoundService({ entitlement: ENTITLED,
      uow: uow(f.pool), db: f.pool, commission: approved,
      store: afterLock(async (tx) => {
        const pid = await backendPid(tx);
        sale = settle(sales(other).sell({ actorId: 'op-1', roundId: r1, cartela: 1, playerLabel: 'Almaz', clientRequestId: req() }));
        await waitUntilBlockedBy(probe, pid);
      }),
    });
    assert.equal((await rs.cancel({ roundId: r1, actorId: 'op-1', role: 'operator', reason: 'lock order test' })).state, 'cancelled');
    const late = await sale;
    assert.ok(late instanceof SaleRoundNotSellingError, String(late));
    assert.equal(late.state, 'cancelled');
    assert.equal(await saleCount(f.pool, r1), 0);
    // 2. the sale first (a new round: the cancelled one is no longer live)
    const r2 = (await rounds(f.pool).create({ actorId: 'op-1', drawMode: 'auto' })).id;
    let cancel: Promise<unknown> = Promise.resolve();
    const svc = new SaleService({ entitlement: ENTITLED,
      uow: uow(f.pool), db: f.pool,
      rounds: afterLock(async (tx) => {
        const pid = await backendPid(tx);
        cancel = settle(rounds(other).cancel({ roundId: r2, actorId: 'op-1', role: 'operator', reason: 'lock order test' }));
        await waitUntilBlockedBy(probe, pid);
      }),
    });
    assert.equal((await svc.sell({ actorId: 'op-1', roundId: r2, cartela: 1, playerLabel: 'Almaz', clientRequestId: req() })).replayed, false);
    const cancelled = await cancel;
    assert.equal((cancelled as { state?: string }).state, 'cancelled', String(cancelled));
    assert.equal(await saleCount(f.pool, r2), 1, 'the sale that held the lock is kept (refunds are the money phase)');
    await assertSalesBefore(f.pool, r2, 'round.cancelled');
    for (const p of [f.pool, other, probe]) await p.end();
  });

  // ------------------------------------------------------------------ race loops (no forced order)

  pgTest('race loop: sales against start, 10 rounds: every sale either commits before the start or is refused round_not_selling', async () => {
    const f = await fresh(2);
    await new CartelaService({ uow: uow(f.pool), db: f.pool }).registerList({ actorId: 'admin-1', list: '1-10' });
    const pools = [f.pool, f.makePool(2), f.makePool(2)];
    let accepted = 0;
    let refused = 0;
    for (let it = 0; it < 10; it++) {
      const roundId = (await rounds(f.pool).create({ actorId: 'op-1', drawMode: 'auto' })).id;
      await sales(f.pool).sell({ actorId: 'op-1', roundId, cartela: 1, playerLabel: 'First', clientRequestId: req() });
      const racers = Array.from({ length: 6 }, (_, i) =>
        settle(sales(pools[(i + it) % 3]!).sell({ actorId: 'op-1', roundId, cartela: i + 2, playerLabel: `Player ${i}`, clientRequestId: req() })),
      );
      const start = settle(delay(it % 4).then(() => rounds(pools[it % 3]!).start({ roundId, actorId: 'op-1' })));
      const outs = await Promise.all(racers);
      const started = await start;
      assert.equal((started as { state?: string }).state, 'drawing', String(started));
      for (const o of outs) {
        if (o instanceof Error) {
          assert.ok(o instanceof SaleRoundNotSellingError && o.state === 'drawing', String(o));
          refused++;
        } else accepted++;
      }
      assert.equal(await saleCount(f.pool, roundId), 1 + outs.filter((o) => !(o instanceof Error)).length);
      await assertSalesBefore(f.pool, roundId, 'round.started');
      await rounds(f.pool).cancel({ roundId, actorId: 'admin-1', role: 'main_admin', reason: 'race test' });
    }
    assert.equal(accepted + refused, 60);
    assert.equal((await verifyChain(f.pool)).ok, true);
    for (const p of pools) await p.end();
  });

  pgTest('race loop: sales against an operator cancel, 10 rounds: every sale either commits before the cancel or is refused', async () => {
    const f = await fresh(2);
    await new CartelaService({ uow: uow(f.pool), db: f.pool }).registerList({ actorId: 'admin-1', list: '1-10' });
    const pools = [f.pool, f.makePool(2), f.makePool(2)];
    for (let it = 0; it < 10; it++) {
      const roundId = (await rounds(f.pool).create({ actorId: 'op-1', drawMode: 'auto' })).id;
      const racers = Array.from({ length: 6 }, (_, i) =>
        settle(sales(pools[(i + it) % 3]!).sell({ actorId: 'op-1', roundId, cartela: i + 1, playerLabel: `Player ${i}`, clientRequestId: req() })),
      );
      const cancel = settle(delay(it % 4).then(() => rounds(pools[it % 3]!).cancel({ roundId, actorId: 'op-1', role: 'operator', reason: 'race test' })));
      const outs = await Promise.all(racers);
      assert.equal(((await cancel) as { state?: string }).state, 'cancelled');
      for (const o of outs) if (o instanceof Error) assert.ok(o instanceof SaleRoundNotSellingError && o.state === 'cancelled', String(o));
      assert.equal(await saleCount(f.pool, roundId), outs.filter((o) => !(o instanceof Error)).length);
      await assertSalesBefore(f.pool, roundId, 'round.cancelled');
    }
    assert.equal((await verifyChain(f.pool)).ok, true);
    for (const p of pools) await p.end();
  });
});

// ------------------------------------------------------------------ helpers for the lock-order and race tests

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

// A round store whose lockById runs `hook` once, inside the transaction, right after the round row is locked.
function afterLock(hook: (tx: SqlQueryable) => Promise<void>): (q: SqlQueryable) => RoundStore {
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

// Every sale.created record of the round comes before the round's `action` record in the chain (the chain is appended in commit
// order under the audit lock, after the round lock).
async function assertSalesBefore(p: SqlPool, roundId: string, action: string): Promise<void> {
  const r = (await p.query(
    `SELECT max(seq) FILTER (WHERE action = 'sale.created') AS last_sale, min(seq) FILTER (WHERE action = $2) AS moved
       FROM physical_audit WHERE round_id = $1`,
    [roundId, action],
  )).rows[0];
  assert.ok(r && r['moved'] !== null, `${action} recorded`);
  if (r['last_sale'] !== null) assert.ok(Number(r['last_sale']) < Number(r['moved']), `every sale precedes ${action}`);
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
