// P5-B1: the read-only card deck tool (src/db/deckCli.ts). Usage and the database-name guard need no database; show and verify run
// on a throw-away test schema. Every read is in a READ ONLY snapshot, so the tool cannot write; the tests also check nothing changed.
import { describe, before, after, test } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { physicalDatabaseOf, runDeckCli, type DeckCliIo } from '../src/db/deckCli.ts';
import type { SqlPool } from '../src/db/pgTypes.ts';
import { withTriggersDisabled } from './helpers/damage.ts';
import { useGameFixture } from './helpers/gameFixture.ts';
import { TestDb, pgConfigured, pgTest, type FreshSchema } from './helpers/pgTestDb.ts';

const SECRET = randomBytes(36).toString('base64url');

function capture(): DeckCliIo & { outLines: string[]; errLines: string[] } {
  const outLines: string[] = [];
  const errLines: string[] = [];
  return { outLines, errLines, out: (l) => void outLines.push(l), err: (l) => void errLines.push(l) };
}

// A pool that must never be used: usage errors are found before any connection.
const unusedPool: SqlPool = {
  query: async () => assert.fail('no query expected'),
  connect: async () => assert.fail('no connection expected'),
  end: async () => undefined,
};

describe('deckCli: usage and the database guard (no database)', () => {
  test('a bad command or deck id is exit 2 with the usage line, and no connection is taken', async () => {
    for (const args of [[], ['list'], ['verify'], ['show', '0'], ['show', '01'], ['verify', 'x'], ['show', '1', 'extra'], ['create'], ['activate', '1']]) {
      const io = capture();
      assert.equal(await runDeckCli(args, unusedPool, io), 2, args.join(' '));
      assert.equal(io.outLines.length, 0);
      assert.equal(io.errLines.length, 1);
    }
  });

  test('physicalDatabaseOf accepts only a database whose name starts with "physical"', () => {
    assert.equal(physicalDatabaseOf('postgres://u@127.0.0.1:5434/physical_bingo_test'), 'physical_bingo_test');
    assert.equal(physicalDatabaseOf('postgres://u@127.0.0.1:5432/physical_bingo_local'), 'physical_bingo_local');
    for (const url of ['postgres://u@127.0.0.1:5432/postgres', 'postgres://u@127.0.0.1:5432/erp', 'postgres://u@127.0.0.1:5432/', 'not a url', 'postgres://h/physical-x']) {
      assert.equal(physicalDatabaseOf(url), null, url);
    }
  });
});

describe('deckCli against a real PostgreSQL test database', () => {
  let db: TestDb;
  before(async () => {
    if (pgConfigured) db = await TestDb.open();
  });
  after(async () => {
    await db?.close();
  });

  const snapshot = async (f: FreshSchema) =>
    String((await f.pool.query(`SELECT md5(coalesce(string_agg(t::text, '|' ORDER BY t::text), '')) AS h FROM (
      SELECT d::text AS t FROM physical_card_decks d UNION ALL SELECT a::text FROM physical_active_deck a UNION ALL SELECT x::text FROM physical_audit x) s`)).rows[0]?.['h']);

  pgTest('show: no deck yet, then every deck and the active one; show <id>: card and registration counts; nothing is written', async () => {
    const f = await db.fresh({ poolMax: 2 });
    const empty = capture();
    assert.equal(await runDeckCli(['show'], f.pool, empty), 0);
    assert.deepEqual(JSON.parse(empty.outLines[0]!), { activeDeckId: null, decks: [] });
    await useGameFixture(f, { auditSecret: SECRET, register: '1-12' });
    const before = await snapshot(f);
    const all = capture();
    assert.equal(await runDeckCli(['show'], f.pool, all), 0);
    const listed = JSON.parse(all.outLines[0]!) as { activeDeckId: number; decks: Array<Record<string, unknown>> };
    assert.equal(listed.activeDeckId, 1);
    assert.deepEqual(listed.decks.map((d) => [d['id'], d['label'], d['status']]), [[1, 'D1', 'active']]);
    const one = capture();
    assert.equal(await runDeckCli(['show', '1'], f.pool, one), 0);
    const shown = JSON.parse(one.outLines[0]!) as { cardCount: number; registered: number; deck: Record<string, unknown> };
    assert.deepEqual([shown.cardCount, shown.registered, shown.deck['label']], [400, 12, 'D1']);
    const missing = capture();
    assert.equal(await runDeckCli(['show', '7'], f.pool, missing), 2);
    assert.match(missing.errLines[0]!, /deck 7 does not exist/);
    assert.equal(await snapshot(f), before, 'the tool wrote nothing');
    await f.pool.end();
  });

  pgTest('verify: an intact deck is exit 0 with no problem; a damaged deck hash is exit 1 and named twice (here and in PostgreSQL)', async () => {
    const f = await db.fresh({ poolMax: 2 });
    await useGameFixture(f, { auditSecret: SECRET });
    const ok = capture();
    assert.equal(await runDeckCli(['verify', '1'], f.pool, ok), 0);
    assert.deepEqual(JSON.parse(ok.outLines[0]!), { deckId: 1, ok: true, cardCount: 400, problems: [] });
    await withTriggersDisabled(f, [['physical_card_decks', 'physical_card_decks_update_guard'], ['physical_card_decks', 'physical_card_decks_change_check']], (c) =>
      c.query(`UPDATE physical_card_decks SET deck_hash = $1 WHERE id = 1`, ['f'.repeat(64)]));
    const bad = capture();
    assert.equal(await runDeckCli(['verify', '1'], f.pool, bad), 1);
    const report = JSON.parse(bad.outLines[0]!) as { ok: boolean; problems: string[] };
    assert.equal(report.ok, false);
    assert.deepEqual(report.problems, ['the deck hash computed here does not match the stored hash', 'the deck hash computed by PostgreSQL does not match the stored hash']);
    const none = capture();
    assert.equal(await runDeckCli(['verify', '3'], f.pool, none), 2);
    await f.pool.end();
  });

  pgTest('a database failure is exit 1 with the error class only, no message text', async () => {
    const failing: SqlPool = {
      query: async () => { throw Object.assign(new Error('password authentication failed for user "x"'), { code: '28P01' }); },
      connect: async () => { throw Object.assign(new Error('password authentication failed for user "x"'), { code: '28P01' }); },
      end: async () => undefined,
    };
    const io = capture();
    assert.equal(await runDeckCli(['show'], failing, io), 1);
    assert.deepEqual(io.errLines, ['database error: Error']);
  });
});
