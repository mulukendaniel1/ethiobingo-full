// Stage 4E: migration 0003 (physical_sales) against a real PostgreSQL test database, with plain SQL and no sales service.
// It proves what the database itself refuses whatever the application does: player label form and identity, the player limit,
// the selling state, the price snapshot, uniqueness, the per-sale audit record and its payload, and append-only rows.
// The sales service, replays and service-level concurrency are in test/pg.sale.test.ts.
import { ENTITLED } from './helpers/entitlement.ts';
import { describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { inspect } from 'node:util';
import { AuditLog } from '../src/lib/audit.ts';
import { PostgresAuditStore } from '../src/db/postgresAuditStore.ts';
import { TxDatabaseError, UnitOfWork, type Tx } from '../src/db/unitOfWork.ts';
import { checksumOf, loadMigrations } from '../src/db/migrate.ts';
import type { SqlPool } from '../src/db/pgTypes.ts';
import { CartelaService } from '../src/services/cartelaService.ts';
import { RoundService, type ApprovedCommissionSource } from '../src/services/roundService.ts';
import { TestDb, pgConfigured, pgTest, type FreshSchema } from './helpers/pgTestDb.ts';
import { useGameFixture } from './helpers/gameFixture.ts';
import { selectingBeforeStart } from './helpers/patternFixture.ts';
import { drawUntilWin, sellForWin } from './helpers/winPending.ts';
import { confirmWinForTest } from './helpers/winDecision.ts'; // W2: from 0016 only the main admin's confirmation reaches won
import { payPayoutsForTest } from './helpers/payPayouts.ts'; // P5-H: from 0019 a won round settles only with every payout paid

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
// P5-C: a round starts only with a pattern selection: the round services below save the fixture selection first
// (selectingBeforeStart, test/helpers/patternFixture.ts: one round.patterns.set record per started round).
const rounds = (pool: SqlPool) => selectingBeforeStart(new RoundService({ entitlement: ENTITLED, uow: uow(pool), db: pool, sales: { countActiveSales: async () => 1 }, commission: approved }), pool, SECRET);
const count = async (p: SqlPool, table: string) => Number((await p.query(`SELECT count(*)::int AS n FROM ${table}`)).rows[0]?.['n']);
const verifyChain = (p: SqlPool) => new AuditLog(new PostgresAuditStore(p), SECRET).verify();
const reqId = () => randomBytes(8).toString('hex');

async function failure(p: Promise<unknown>): Promise<unknown> {
  try {
    await p;
  } catch (err) {
    return err;
  }
  return null;
}

// A selling round with cartelas 1..n registered.
async function setup(f: FreshSchema, n = 30) {
  await new CartelaService({ uow: uow(f.pool), db: f.pool }).registerList({ actorId: 'admin-1', list: `1-${n}` });
  const round = await rounds(f.pool).create({ actorId: 'op-1', drawMode: 'auto' });
  return round.id;
}

interface SaleRow {
  id?: string;
  roundId: string;
  cartela: number;
  label: string;
  price?: number;
  requestId?: string;
  actor?: string;
}

const INSERT = `INSERT INTO physical_sales (id, round_id, cartela_number, player_label, price_santim, client_request_id, sold_by)
                VALUES ($1, $2, $3, $4, $5, $6, $7)`;

const insertSale = (tx: Tx, s: SaleRow & { id: string }) =>
  tx.query(INSERT, [s.id, s.roundId, s.cartela, s.label, s.price ?? 1000, s.requestId ?? reqId(), s.actor ?? 'op-1']);

const salePayload = (s: { id: string; cartela: number; price?: number }, extra: Record<string, unknown> = {}) => ({
  saleId: s.id, cartelaNumber: s.cartela, priceSantim: s.price ?? 1000, newPlayer: true, playerCount: 1, ...extra,
});

// One sale with its approved audit record, in one UnitOfWork transaction. Returns the sale id.
async function sell(pool: SqlPool, s: SaleRow): Promise<string> {
  const id = s.id ?? randomUUID();
  await uow(pool).run(async (tx) => {
    await insertSale(tx, { ...s, id });
    await tx.audit.append({ actorId: s.actor ?? 'op-1', action: 'sale.created', roundId: s.roundId, payload: salePayload({ id, cartela: s.cartela, ...(s.price ? { price: s.price } : {}) }) });
  });
  return id;
}

const code = (e: unknown) => (e as { code?: string } | null)?.code ?? String(e);
const players = async (p: SqlPool, roundId: string) =>
  Number((await p.query(`SELECT count(DISTINCT player_key)::int AS n FROM physical_sales WHERE round_id = $1`, [roundId])).rows[0]?.['n']);

describe('migration 0003: physical_sales against a real PostgreSQL test database', () => {
  before(async () => {
    if (pgConfigured) db = await TestDb.open();
  });
  after(async () => {
    await db?.close();
  });

  // ------------------------------------------------------------------ the migration

  pgTest('0003 is applied once with its checksum; the table, functions and triggers exist', async () => {
    const f = await fresh();
    const m = loadMigrations().find((x) => x.id === '0003');
    assert.ok(m, '0003 is in the migrations folder');
    assert.equal(m.file, '0003_physical_sales.sql');
    const rows = (await f.pool.query(`SELECT id, checksum FROM physical_schema_migrations ORDER BY id`)).rows;
    assert.deepEqual(rows.map((r) => r['id']), ['0001', '0002', '0003', '0004', '0005', '0006', '0007', '0008', '0009', '0010', '0011', '0012', '0013', '0014', '0015', '0016', '0017', '0018', '0019', '0020']);
    assert.equal(rows[2]?.['checksum'], checksumOf(m.sql));
    const trig = (await f.pool.query(`SELECT tgname FROM pg_trigger WHERE tgrelid = 'physical_sales'::regclass AND NOT tgisinternal ORDER BY 1`)).rows.map((r) => r['tgname']);
    // physical_sales_deck_check: migration 0008 (P5-B1), the sold cartela must be registered in the round's deck.
    assert.deepEqual(trig, ['physical_sales_commit_check', 'physical_sales_deck_check', 'physical_sales_insert_guard', 'physical_sales_no_change', 'physical_sales_no_truncate']);
    const gen = (await f.pool.query(`SELECT attgenerated FROM pg_attribute WHERE attrelid = 'physical_sales'::regclass AND attname = 'player_key'`)).rows[0]?.['attgenerated'];
    assert.equal(gen, 's', 'player_key is a stored generated column');
    await f.pool.end();
  });

  // ------------------------------------------------------------------ player label form and identity (PostgreSQL is the authority)

  pgTest('physical_player_label: NFC, whitespace runs become one space, trimmed', async () => {
    const f = await fresh();
    const cases: Array<[string, string]> = [
      ['  Abebe   Kebede  ', 'Abebe Kebede'],
      ['Abebe\t\n Kebede', 'Abebe Kebede'],
      [' Abebe　 Kebede ', 'Abebe Kebede'], // no-break, ideographic, em and narrow spaces
      ['José', 'José'], // decomposed é becomes the composed one
      ['  አበበ   ከበደ ', 'አበበ ከበደ'], // አበበ ከበደ
      ['', ''],
    ];
    for (const [raw, want] of cases) {
      const got = (await f.pool.query(`SELECT physical_player_label($1) AS v`, [raw])).rows[0]?.['v'];
      assert.equal(got, want, JSON.stringify(raw));
    }
    await f.pool.end();
  });

  pgTest('physical_player_key: case, Unicode-equivalent forms and whitespace give one identity; different names stay different', async () => {
    const f = await fresh();
    const key = async (raw: string) => String((await f.pool.query(`SELECT physical_player_key(physical_player_label($1)) AS k`, [raw])).rows[0]?.['k']);
    const same = [
      ['Abebe Kebede', 'ABEBE KEBEDE', '  abebe   kebede '],
      ['Élodie', 'élodie', 'ÉLODIE', 'élodie'], // Élodie: composed, decomposed, upper and lower case
      ['Āda', 'āDA'], // Latin Extended-A: Āda / āDA
      ['አበበ', ' አበበ '], // Ethiopic has no case; whitespace only
    ];
    for (const group of same) {
      const keys = await Promise.all(group.map(key));
      assert.equal(new Set(keys).size, 1, `${JSON.stringify(group)} -> ${JSON.stringify(keys)}`);
    }
    const different = ['Abebe', 'Abeba', 'አበበ', 'አበባ', 'Elodie', 'Élodie'];
    assert.equal(new Set(await Promise.all(different.map(key))).size, different.length, 'distinct names keep distinct keys (accents count)');
    await f.pool.end();
  });

  // The key is Unicode SIMPLE lowercase mapping (lower() with pg_c_utf8, PostgreSQL 17+), not full case folding (casefold(), only in 18).
  // These pin the edge cases where the two differ, so a change of rule or of PostgreSQL version cannot shift identities unnoticed.
  pgTest('physical_player_key Unicode edge cases: simple lowercase mapping, pinned', async () => {
    const f = await fresh();
    const key = async (raw: string) => String((await f.pool.query(`SELECT physical_player_key(physical_player_label($1)) AS k`, [raw])).rows[0]?.['k']);
    const label = async (raw: string) => String((await f.pool.query(`SELECT physical_player_label($1) AS v`, [raw])).rows[0]?.['v']);
    // Inputs that NFC would change are built from code points, so no editor can normalize them away in this file.
    const cp = (...points: number[]) => String.fromCodePoint(...points);
    const KELVIN = cp(0x212a), ANGSTROM = cp(0x212b), RING = cp(0x030a), ACUTE = cp(0x0301), DOT_BELOW = cp(0x0323);
    const pinned: Array<[string, string, string]> = [
      ['İstanbul', 'istanbul', 'dotted capital I lowers to plain i'],
      ['Istanbul', 'istanbul', 'capital I lowers to plain i (no Turkish rule)'],
      ['ıman', 'ıman', 'dotless i stays dotless'],
      ['ſam', 'ſam', 'long s stays long s (simple folding would give s)'],
      ['Straße', 'straße', 'sharp s stays sharp s (full folding would give ss)'],
      ['ŉ', 'ŉ', 'n preceded by apostrophe is unchanged (full folding would split it)'],
      ['ǰ', 'ǰ', 'j with caron is unchanged (full folding would split it)'],
      ['Ǆ', 'ǆ', 'DZ caron digraph lowers to dz caron'],
      ['ǅ', 'ǆ', 'Dz caron titlecase digraph lowers to dz caron'],
      ['Ÿ', 'ÿ', 'Y diaeresis lowers to y diaeresis'],
      [`${KELVIN}ebede`, 'kebede', 'Kelvin sign: NFC makes it K, then k'],
      [`${ANGSTROM}sa`, 'åsa', 'Angstrom sign: NFC makes it A ring, then a ring'],
      [`A${RING}sa`, 'åsa', 'A + combining ring: NFC composes it'],
      ['አበበ ከበደ', 'አበበ ከበደ', 'Ethiopic has no case: unchanged'],
    ];
    for (const [raw, want, why] of pinned) assert.equal(await key(raw), want, `${why}: ${JSON.stringify(raw)}`);

    assert.equal(await key('İstanbul'), await key('Istanbul'), 'İstanbul and Istanbul are one player');
    assert.notEqual(await key('ıman'), await key('Iman'), 'ıman and Iman are two players');
    assert.notEqual(await key('ſam'), await key('sam'), 'ſam and sam are two players');
    assert.notEqual(await key('Straße'), await key('Strasse'), 'Straße and Strasse are two players');
    assert.equal(await key('Ǆana'), await key('ǅana'), 'Ǆ and ǅ are one player');
    assert.equal(await key('ǅana'), await key('ǆana'), 'ǅ and ǆ are one player');
    assert.equal(await key('Ÿva'), await key('ÿva'), 'Ÿ and ÿ are one player');

    // NFC turns the compatibility signs into ordinary allowed letters before anything is stored.
    assert.equal(await label(`${KELVIN}ebede`), 'Kebede');
    assert.equal(await label(`${ANGSTROM}sa`), 'Åsa');

    // JavaScript and PostgreSQL agree on the normalized form (NFC, whitespace squeezed, trimmed).
    const js = (raw: string) => raw.normalize('NFC').replace(/\s+/g, ' ').replace(/^ +| +$/g, ''); // JS \s is exactly the migration's set
    for (const raw of [`  Jose${ACUTE} ${cp(0xa0)} A${RING}sa `, `${KELVIN}ebede`, ANGSTROM, cp(0x1100, 0x1161), `አበበ${cp(0x3000)}ከበደ`, `e${ACUTE}${DOT_BELOW}`, `${cp(0xfeff)}Abebe${cp(0x2029)}`]) {
      assert.equal(await label(raw), js(raw), JSON.stringify(raw));
    }
    await f.pool.end();
  });

  pgTest('ſ and s are different player identities end to end: both labels are accepted and counted as two players', async () => {
    const f = await fresh();
    const roundId = await setup(f, 4);
    await sell(f.pool, { roundId, cartela: 1, label: 'sam' });
    await sell(f.pool, { roundId, cartela: 2, label: 'ſam' }); // ſam
    await sell(f.pool, { roundId, cartela: 3, label: 'SAM' }); // same player as sam
    assert.equal(await players(f.pool, roundId), 2);
    const keys = (await f.pool.query(`SELECT DISTINCT player_key COLLATE "C" AS k FROM physical_sales WHERE round_id = $1 ORDER BY 1`, [roundId])).rows.map((r) => r['k']);
    assert.deepEqual(keys, ['sam', 'ſam']);
    await f.pool.end();
  });

  pgTest('a direct insert cannot store a label that is not normalized, too long, empty, or outside the allowed characters', async () => {
    const f = await fresh();
    const roundId = await setup(f, 40);
    const refused: Array<[string, string]> = [
      [' Abebe', 'physical_sales_label_1_form_ck'],
      ['Abebe  Kebede', 'physical_sales_label_1_form_ck'],
      ['José', 'physical_sales_label_1_form_ck'], // decomposed: must arrive in NFC
      ['Abebe Kebede', 'physical_sales_label_1_form_ck'],
      ['', 'physical_sales_label_2_length_ck'],
      ['x'.repeat(41), 'physical_sales_label_2_length_ck'],
      ['አ'.repeat(41), 'physical_sales_label_2_length_ck'],
      ['Abebe!', 'physical_sales_label_3_chars_ck'],
      ['Abebe።', 'physical_sales_label_3_chars_ck'], // Ethiopic full stop ።
      ['፩፪', 'physical_sales_label_3_chars_ck'], // Ethiopic numerals
      ['Abebe 😀', 'physical_sales_label_3_chars_ck'], // emoji
      ['Abebe​Kebede', 'physical_sales_label_3_chars_ck'], // zero-width space
      ['<script>', 'physical_sales_label_3_chars_ck'],
      ['.-\'', 'physical_sales_label_3_chars_ck'], // no letter or digit at all
    ];
    let n = 1;
    for (const [label, constraint] of refused) {
      const e = await failure(sell(f.pool, { roundId, cartela: n++, label }));
      assert.ok(e instanceof TxDatabaseError, `${JSON.stringify(label)}: ${String(e)}`);
      assert.deepEqual([e.code, e.constraint], ['23514', constraint], JSON.stringify(label));
      if (label.length >= 3) assert.ok(!inspect(e, { depth: 10 }).includes(label) && !JSON.stringify(e).includes(label), 'the label never appears in the error');
    }
    assert.equal(await count(f.pool, 'physical_sales'), 0);
    assert.equal(await count(f.pool, "physical_audit WHERE action = 'sale.created'"), 0);

    const accepted = ['Abebe Kebede', "O'Neil-Smith Jr.", 'አበበ ከበደ', '0911223344', 'x'.repeat(40), 'አ'.repeat(40), 'José', 'Āda', 'ⶀⶁ', 'ꬁꬂ'];
    for (const label of accepted) await sell(f.pool, { roundId, cartela: n++, label });
    assert.equal(await count(f.pool, 'physical_sales'), accepted.length);
    await f.pool.end();
  });

  pgTest('player_key is generated by the database: an insert cannot choose it', async () => {
    const f = await fresh();
    const roundId = await setup(f, 2);
    const e = await failure(uow(f.pool).run(async (tx) => {
      await tx.query(`INSERT INTO physical_sales (id, round_id, cartela_number, player_label, player_key, price_santim, client_request_id, sold_by)
                      VALUES ($1, $2, 1, 'Abebe', 'someone-else', 1000, $3, 'op-1')`, [randomUUID(), roundId, reqId()]);
    }));
    assert.equal(code(e), '428C9', 'cannot insert a non-DEFAULT value into a generated column');
    await sell(f.pool, { roundId, cartela: 2, label: 'ABEBE' });
    const k = (await f.pool.query(`SELECT player_label, player_key FROM physical_sales`)).rows[0];
    assert.deepEqual([k?.['player_label'], k?.['player_key']], ['ABEBE', 'abebe']);
    await f.pool.end();
  });

  // ------------------------------------------------------------------ the player limit

  pgTest('player limit: 20 distinct players; a new 21st is refused; a known player (any case) may buy more', async () => {
    const f = await fresh();
    const roundId = await setup(f, 30);
    for (let i = 1; i <= 20; i++) await sell(f.pool, { roundId, cartela: i, label: `Player ${i}` });
    assert.equal(await players(f.pool, roundId), 20);
    const e = await failure(sell(f.pool, { roundId, cartela: 21, label: 'Newcomer' }));
    assert.ok(e instanceof TxDatabaseError);
    assert.equal(e.code, '23514');
    assert.match(e.message, /already has 20 players, the limit/);
    assert.ok(!e.message.includes('Newcomer'), 'the refused label is not in the message');
    await sell(f.pool, { roundId, cartela: 21, label: 'PLAYER 7' }); // same player as "Player 7"
    await sell(f.pool, { roundId, cartela: 22, label: 'player 7' });
    assert.equal(await players(f.pool, roundId), 20);
    assert.equal(await count(f.pool, 'physical_sales'), 22);
    await f.pool.end();
  });

  pgTest('player limit under concurrency: 19 players, then 6 new players at once on 3 pools: exactly one is accepted', async () => {
    const f = await fresh(2);
    const roundId = await setup(f, 30);
    for (let i = 1; i <= 19; i++) await sell(f.pool, { roundId, cartela: i, label: `Player ${i}` });
    const pools = [f.pool, f.makePool(2), f.makePool(2)];
    const results = await Promise.all(Array.from({ length: 6 }, (_, i) => failure(sell(pools[i % 3]!, { roundId, cartela: 20 + i, label: `New ${i}` }))));
    assert.equal(results.filter((r) => r === null).length, 1, results.map((r) => (r === null ? 'OK' : code(r))).join(' / '));
    assert.ok(results.every((r) => r === null || (r instanceof TxDatabaseError && /the limit/.test(r.message))));
    assert.equal(await players(f.pool, roundId), 20);
    assert.equal(await count(f.pool, "physical_audit WHERE action = 'sale.created'"), 20, 'refused sales left no audit record');
    assert.equal((await verifyChain(f.pool)).ok, true);
    for (const p of pools) await p.end();
  });

  // ------------------------------------------------------------------ selling state, price, uniqueness, registration

  pgTest('sales are refused once the round is drawing, paused, win_pending, won, settled or cancelled, and in an unknown round', async () => {
    const f = await fresh();
    await new CartelaService({ uow: uow(f.pool), db: f.pool }).registerList({ actorId: 'admin-1', list: '1-20' });
    const svc = rounds(f.pool);
    const at = async (state: string) => {
      const r = await svc.create({ actorId: 'op-1', drawMode: 'auto' });
      if (state === 'cancelled') return (await svc.cancel({ role: 'main_admin', roundId: r.id, actorId: 'admin-1', reason: 'test' })).id;
      const wins = state === 'win_pending' || state === 'won' || state === 'settled';
      if (wins) await sellForWin(f, { auditSecret: SECRET, roundId: r.id }); // W1c: a win needs a sold card (cartela 1)
      await svc.start({ roundId: r.id, actorId: 'op-1' });
      if (state === 'paused') await svc.pause({ roundId: r.id, actorId: 'op-1' });
      if (wins) await drawUntilWin(f, { auditSecret: SECRET, roundId: r.id });
      if (state === 'won' || state === 'settled') await confirmWinForTest(f, { auditSecret: SECRET, roundId: r.id }); // W2: the main admin's confirmation (0016)
      if (state === 'settled') await payPayoutsForTest(f, { auditSecret: SECRET, roundId: r.id }); // P5-H: 0019 settles only with every payout paid
      if (state === 'settled') await svc.settle({ roundId: r.id, actorId: 'system' });
      return r.id;
    };
    let n = 1;
    for (const state of ['drawing', 'paused', 'win_pending', 'won', 'settled', 'cancelled']) {
      const roundId = await at(state);
      const e = await failure(sell(f.pool, { roundId, cartela: n++, label: 'Abebe' }));
      assert.ok(e instanceof TxDatabaseError, state);
      assert.equal(e.code, '23514', state);
      assert.match(e.message, new RegExp(`is ${state}, sales are allowed only while selling`), state);
      // A live round blocks the next create: end it.
      if (state === 'drawing' || state === 'paused') await svc.cancel({ role: 'main_admin', roundId, actorId: 'admin-1', reason: 'next' });
      if (state === 'win_pending') await confirmWinForTest(f, { auditSecret: SECRET, roundId }); // W2: the main admin's confirmation (0016)
      if (state === 'won' || state === 'win_pending') await payPayoutsForTest(f, { auditSecret: SECRET, roundId: roundId }); // P5-H: 0019 settles only with every payout paid
      if (state === 'won' || state === 'win_pending') await svc.settle({ roundId, actorId: 'system' });
    }
    const unknown = await failure(sell(f.pool, { roundId: 'no-such-round', cartela: 1, label: 'Abebe' }));
    assert.equal(code(unknown), '23503');
    assert.equal(await count(f.pool, 'physical_sales'), 3, 'W1c: only the sales made while selling, one per won round; every refused sale wrote nothing');
    await f.pool.end();
  });

  pgTest('the price must be the round snapshot; an unregistered cartela, a second sale of a cartela and a reused request id are refused', async () => {
    const f = await fresh();
    const roundId = await setup(f, 5);
    const price = await failure(sell(f.pool, { roundId, cartela: 1, label: 'Abebe', price: 999 }));
    assert.match(String((price as Error).message), /price must be the round price snapshot/);
    const unregistered = await failure(sell(f.pool, { roundId, cartela: 6, label: 'Abebe' }));
    assert.deepEqual([code(unregistered), (unregistered as TxDatabaseError).constraint], ['23503', 'physical_sales_cartela_fk']);
    await sell(f.pool, { roundId, cartela: 1, label: 'Abebe', requestId: 'request-0001' });
    const twice = await failure(sell(f.pool, { roundId, cartela: 1, label: 'Kebede' }));
    assert.deepEqual([code(twice), (twice as TxDatabaseError).constraint], ['23505', 'physical_sales_cartela_uq']);
    const sameRequest = await failure(sell(f.pool, { roundId, cartela: 2, label: 'Abebe', requestId: 'request-0001' }));
    assert.deepEqual([code(sameRequest), (sameRequest as TxDatabaseError).constraint], ['23505', 'physical_sales_request_uq']);
    for (const bad of ['short', 'has space!', 'x'.repeat(65)]) {
      const e = await failure(sell(f.pool, { roundId, cartela: 3, label: 'Abebe', requestId: bad }));
      assert.deepEqual([code(e), (e as TxDatabaseError).constraint], ['23514', 'physical_sales_request_ck'], bad);
    }
    assert.equal(await count(f.pool, 'physical_sales'), 1);
    await f.pool.end();
  });

  pgTest('sold_at and tx_id are set by the database, not by the insert', async () => {
    const f = await fresh();
    const roundId = await setup(f, 1);
    const id = randomUUID();
    await uow(f.pool).run(async (tx) => {
      await tx.query(`INSERT INTO physical_sales (id, round_id, cartela_number, player_label, price_santim, client_request_id, sold_by, sold_at, tx_id)
                      VALUES ($1, $2, 1, 'Abebe', 1000, $3, 'op-1', '2000-01-01T00:00:00Z', '1'::xid8)`, [id, roundId, reqId()]);
      await tx.audit.append({ actorId: 'op-1', action: 'sale.created', roundId, payload: salePayload({ id, cartela: 1 }) });
    });
    const row = (await f.pool.query(`SELECT sold_at > now() - interval '1 hour' AS fresh, tx_id::text <> '1' AS own, a.xmin::text = s.tx_id::text AS same
                                       FROM physical_sales s JOIN physical_audit a ON a.action = 'sale.created'`)).rows[0];
    assert.deepEqual([row?.['fresh'], row?.['own'], row?.['same']], [true, true, true]);
    await f.pool.end();
  });

  // ------------------------------------------------------------------ the per-sale audit record (commit-time check)

  pgTest('at COMMIT every sale needs exactly one matching sale.created record with the approved payload and nothing else', async () => {
    const f = await fresh();
    const roundId = await setup(f, 20);
    const other = 'other-round';
    let n = 1;
    const attempt = async (audits: (s: { id: string; cartela: number }) => Array<{ actorId: string; roundId: string | null; payload: Record<string, unknown> }>) => {
      const s = { id: randomUUID(), cartela: n++ };
      return failure(uow(f.pool).run(async (tx) => {
        await insertSale(tx, { ...s, roundId, label: 'Abebe' });
        for (const a of audits(s)) await tx.audit.append({ action: 'sale.created', ...a });
        if (audits(s).length === 0) await tx.audit.append({ actorId: 'op-1', action: 'round.paused', roundId, payload: {} }); // some other record
      }));
    };
    const cases: Array<[string, (s: { id: string; cartela: number }) => Array<{ actorId: string; roundId: string | null; payload: Record<string, unknown> }>]> = [
      ['no sale.created record', () => []],
      ['another actor', (s) => [{ actorId: 'op-2', roundId, payload: salePayload(s) }]],
      ['another round', (s) => [{ actorId: 'op-1', roundId: other, payload: salePayload(s) }]],
      ['no round', (s) => [{ actorId: 'op-1', roundId: null, payload: salePayload(s) }]],
      ['another sale id', (s) => [{ actorId: 'op-1', roundId, payload: salePayload({ ...s, id: randomUUID() }) }]],
      ['another cartela', (s) => [{ actorId: 'op-1', roundId, payload: salePayload({ ...s, cartela: s.cartela + 100 }) }]],
      ['another price', (s) => [{ actorId: 'op-1', roundId, payload: salePayload({ ...s, price: 1001 }) }]],
      ['an extra field (player label)', (s) => [{ actorId: 'op-1', roundId, payload: salePayload(s, { playerLabel: 'Abebe' }) }]],
      ['an extra field (phone)', (s) => [{ actorId: 'op-1', roundId, payload: salePayload(s, { phone: '0911223344' }) }]],
      ['a missing field', (s) => {
        const { newPlayer: _drop, ...p } = salePayload(s);
        return [{ actorId: 'op-1', roundId, payload: p }];
      }],
      ['two records naming the sale', (s) => [{ actorId: 'op-1', roundId, payload: salePayload(s) }, { actorId: 'op-1', roundId, payload: salePayload(s) }]],
    ];
    for (const [label, audits] of cases) {
      const e = await attempt(audits);
      assert.ok(e instanceof TxDatabaseError, `${label}: ${String(e)}`);
      assert.equal(e.code, '23514', label);
      assert.match(e.message, /needs exactly one matching sale\.created audit record/, label);
    }
    assert.equal(await count(f.pool, 'physical_sales'), 0);
    assert.equal(await count(f.pool, "physical_audit WHERE action = 'sale.created'"), 0, 'every refused transaction rolled its audit records back');
    await sell(f.pool, { roundId, cartela: 20, label: 'Abebe' });
    assert.equal((await verifyChain(f.pool)).ok, true);
    await f.pool.end();
  });

  pgTest('one transaction may hold several sales, each with its own record', async () => {
    const f = await fresh();
    const roundId = await setup(f, 3);
    await uow(f.pool).run(async (tx) => {
      for (const cartela of [1, 2, 3]) {
        const id = randomUUID();
        await insertSale(tx, { id, roundId, cartela, label: 'Abebe' });
        await tx.audit.append({ actorId: 'op-1', action: 'sale.created', roundId, payload: salePayload({ id, cartela }) });
      }
    });
    assert.equal(await count(f.pool, 'physical_sales'), 3);
    await f.pool.end();
  });

  // ------------------------------------------------------------------ append-only

  pgTest('a sale row is never updated, deleted or truncated', async () => {
    const f = await fresh();
    const roundId = await setup(f, 1);
    await sell(f.pool, { roundId, cartela: 1, label: 'Abebe' });
    for (const sql of [`UPDATE physical_sales SET player_label = 'Kebede'`, `UPDATE physical_sales SET price_santim = 1`, `DELETE FROM physical_sales`, `TRUNCATE physical_sales CASCADE`]) {
      await assert.rejects(f.pool.query(sql), /append-only/, sql);
    }
    // W1c: physical_win_candidates (0015) references the sales, so a plain TRUNCATE is refused by the foreign key first (CASCADE above
    // reaches the append-only triggers).
    await assert.rejects(f.pool.query(`TRUNCATE physical_sales`), /cannot truncate a table referenced in a foreign key constraint/);
    assert.equal((await f.pool.query(`SELECT player_label FROM physical_sales`)).rows[0]?.['player_label'], 'Abebe');
    await f.pool.end();
  });

  // ------------------------------------------------------------------ privacy of database messages

  pgTest('messages raised by the database for a refused sale never contain the player label', async () => {
    const f = await fresh();
    const roundId = await setup(f, 25);
    for (let i = 1; i <= 20; i++) await sell(f.pool, { roundId, cartela: i, label: `Player ${i}` });
    const label = 'Secret Person 0911223344';
    // Raw connection, no UnitOfWork: these are the server's own messages (DETAIL is checked separately: UnitOfWork drops it).
    const c = await f.pool.connect();
    const messages: string[] = [];
    try {
      for (const sql of [
        [INSERT, [randomUUID(), roundId, 21, label, 1000, reqId(), 'op-1']], // limit
        [INSERT, [randomUUID(), roundId, 22, label, 999, reqId(), 'op-1']], // price
      ] as const) {
        await c.query('BEGIN');
        await c.query(sql[0], [...sql[1]]).catch((e: Error) => messages.push(e.message));
        await c.query('ROLLBACK');
      }
      await c.query('BEGIN');
      await c.query(INSERT, [randomUUID(), roundId, 21, 'Player 1', 1000, reqId(), 'op-1']);
      await c.query('COMMIT').catch((e: Error) => messages.push(e.message)); // no audit record
    } finally {
      await c.query('ROLLBACK').catch(() => undefined);
      c.release();
    }
    assert.equal(messages.length, 3, messages.join(' | '));
    for (const m of messages) {
      assert.ok(!m.includes('Secret') && !m.includes('0911223344') && !m.includes('Player 1'), m);
    }
    await f.pool.end();
  });
});
