// Stage 4C: CartelaService and PostgresCartelaRepository against a real PostgreSQL test database.
// Every registration goes through UnitOfWork, so each commit also passes the 0002 commit-time audit check.
// P5-B1: every schema gets an active deck first (test/helpers/gameFixture.ts: F = 2 audit records), and a registration of new numbers
// writes two records, cartela.registered and deck.cartelas.registered, so audit counts and seqs below are F + 2 per command.
import { describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { AuditLog } from '../src/lib/audit.ts';
import { PostgresAuditStore } from '../src/db/postgresAuditStore.ts';
import { UnitOfWork } from '../src/db/unitOfWork.ts';
import type { SqlClient, SqlPool, SqlResult } from '../src/db/pgTypes.ts';
import { formatCartelaCode } from '../src/domain/cartela.ts';
import {
  CartelaAlreadyRegisteredError,
  CartelaService,
  CartelaValidationError,
  MAX_LIST_LENGTH,
  type RegistrationResult,
} from '../src/services/cartelaService.ts';
import { TestDb, pgConfigured, pgTest, type FreshSchema } from './helpers/pgTestDb.ts';
import { FIXTURE_AUDIT_RECORDS as F, useGameFixture } from './helpers/gameFixture.ts';

const SECRET = randomBytes(36).toString('base64url');
let db: TestDb;

const fresh = async (max = 4): Promise<FreshSchema> => {
  const f = await db.fresh({ poolMax: max });
  await useGameFixture(f, { auditSecret: SECRET });
  return f;
};
const service = (pool: SqlPool) => new CartelaService({ uow: new UnitOfWork({ pool, auditSecret: SECRET }), db: pool });
const count = async (p: SqlPool, table: string) => Number((await p.query(`SELECT count(*)::int AS n FROM ${table}`)).rows[0]?.['n']);
const numbers = async (p: SqlPool) => (await p.query(`SELECT number FROM physical_cartelas ORDER BY number`)).rows.map((r) => Number(r['number']));
const verifyChain = (p: SqlPool) => new AuditLog(new PostgresAuditStore(p), SECRET).verify();
const range = (a: number, b: number) => Array.from({ length: b - a + 1 }, (_, i) => a + i);

// Every cartela row has a cartela.registered record written by the SAME transaction (xmin), by the same actor, that lists its number.
// Returns the numbers that break this. Must always be empty.
const unaudited = async (p: SqlPool) =>
  (await p.query(
    `SELECT c.number FROM physical_cartelas c
      WHERE NOT EXISTS (SELECT 1 FROM physical_audit a
                         WHERE a.xmin = c.xmin AND a.action = 'cartela.registered' AND a.actor_id = c.registered_by
                           AND (a.payload::jsonb -> 'numbers') @> to_jsonb(c.number::int))
      ORDER BY c.number`,
  )).rows.map((r) => Number(r['number']));

// A pool whose checked-out connections pass each statement through `change` first: it may rewrite the values or throw.
function intercepted(inner: SqlPool, change: (text: string, values: unknown[] | undefined) => unknown[] | undefined): SqlPool {
  return {
    query: (t, v) => inner.query(t, v),
    async connect(): Promise<SqlClient> {
      const c = await inner.connect();
      return {
        query: async (text: string, values?: unknown[]): Promise<SqlResult> => c.query(text, change(text, values)),
        release: (d) => c.release(d),
      };
    },
    end: () => inner.end(),
  };
}

async function reason(p: Promise<unknown>): Promise<string> {
  try {
    await p;
  } catch (err) {
    if (err instanceof CartelaAlreadyRegisteredError) return 'already_registered';
    return String((err as { code?: string }).code ?? (err as Error).name) + '|' + String((err as Error).message);
  }
  return 'OK';
}

describe('CartelaService against a real PostgreSQL test database', () => {
  before(async () => {
    if (pgConfigured) db = await TestDb.open();
  });
  after(async () => {
    await db?.close();
  });

  // ------------------------------------------------------------------ registration and audit consistency

  pgTest('a registration commits the rows and ONE audit record in the same transaction, by the same actor', async () => {
    const f = await fresh();
    const out = await service(f.pool).register({ actorId: 'op-1', cartelas: [12, formatCartelaCode(3), '400'] });
    assert.deepEqual(out, { deckId: 1, numbers: [3, 12, 400], codes: [3, 12, 400].map(formatCartelaCode), auditSeq: F + 2 });

    const rows = (await f.pool.query(`SELECT number, printed_code, registered_by, xmin::text AS x FROM physical_cartelas ORDER BY number`)).rows;
    assert.deepEqual(rows.map((r) => [Number(r['number']), r['printed_code'], r['registered_by']]), [
      [3, formatCartelaCode(3), 'op-1'], [12, formatCartelaCode(12), 'op-1'], [400, formatCartelaCode(400), 'op-1'],
    ]);
    const audits = (await f.pool.query(`SELECT seq, action, actor_id, round_id, session_id, payload, xmin::text AS x FROM physical_audit WHERE seq > $1 ORDER BY seq`, [F])).rows;
    assert.deepEqual(audits.map((a) => a['action']), ['cartela.registered', 'deck.cartelas.registered']);
    assert.ok(audits.every((a) => a['actor_id'] === 'op-1' && a['round_id'] === null && a['session_id'] === null));
    assert.deepEqual(JSON.parse(String(audits[0]?.['payload'])), { count: 3, numbers: [3, 12, 400] });
    assert.deepEqual(JSON.parse(String(audits[1]?.['payload'])), { deckId: 1, count: 3, numbers: [3, 12, 400] });
    assert.ok(rows.every((r) => r['x'] === audits[0]?.['x'] && r['x'] === audits[1]?.['x']), 'the rows and the audit records must come from one transaction');
    const deckRows = (await f.pool.query(`SELECT deck_id, number, registered_by FROM physical_deck_cartelas ORDER BY number`)).rows;
    assert.deepEqual(deckRows.map((r) => [Number(r['deck_id']), Number(r['number']), r['registered_by']]), [[1, 3, 'op-1'], [1, 12, 'op-1'], [1, 400, 'op-1']]);
    assert.deepEqual(await unaudited(f.pool), []);
    assert.deepEqual(await verifyChain(f.pool), { ok: true, count: F + 2, head: { seq: F + 2, hash: (await f.pool.query(`SELECT hash FROM physical_audit WHERE seq = $1`, [F + 2])).rows[0]?.['hash'] } });
  });

  pgTest('all 400 cartelas from one number list: 400 rows, one audit record, chain verifies', async () => {
    const f = await fresh();
    const out = await service(f.pool).registerList({ actorId: 'op-1', list: '1-200, 150-400' });
    assert.equal(out.numbers.length, 400);
    assert.deepEqual(await numbers(f.pool), range(1, 400));
    assert.equal(await count(f.pool, 'physical_deck_cartelas'), 400);
    assert.equal(await count(f.pool, 'physical_audit'), F + 2);
    assert.deepEqual(await unaudited(f.pool), []);
    assert.equal((await verifyChain(f.pool)).ok, true);
  });

  pgTest('reads: list, count and find by number or printed code', async () => {
    const f = await fresh();
    const svc = service(f.pool);
    await svc.register({ actorId: 'op-1', cartelas: [9, 2] });
    await svc.register({ actorId: 'op-2', cartelas: [5] });
    const all = await svc.list();
    assert.deepEqual(all.map((c) => [c.number, c.code, c.registeredBy]), [[2, formatCartelaCode(2), 'op-1'], [5, formatCartelaCode(5), 'op-2'], [9, formatCartelaCode(9), 'op-1']]);
    assert.ok(all.every((c) => /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/.test(c.registeredAt)));
    assert.equal(await svc.count(), 3);
    assert.equal((await svc.find(formatCartelaCode(5)))?.registeredBy, 'op-2');
    assert.equal((await svc.find('9'))?.number, 9);
    assert.equal(await svc.find(10), null);
    await assert.rejects(svc.find('PB-005-0'), CartelaValidationError);
  });

  // ------------------------------------------------------------------ duplicates

  pgTest('duplicate registration: refused, nothing stored, no audit record, chain unchanged', async () => {
    const f = await fresh();
    const svc = service(f.pool);
    await svc.register({ actorId: 'op-1', cartelas: [7] });
    await assert.rejects(svc.register({ actorId: 'op-1', cartelas: [7] }), (err: unknown) => err instanceof CartelaAlreadyRegisteredError && err.numbers.join() === '7');
    await assert.rejects(svc.register({ actorId: 'op-2', cartelas: [formatCartelaCode(7)] }), CartelaAlreadyRegisteredError);
    assert.deepEqual(await numbers(f.pool), [7]);
    assert.equal(await count(f.pool, 'physical_audit'), F + 2);
    assert.equal((await f.pool.query(`SELECT registered_by FROM physical_cartelas`)).rows[0]?.['registered_by'], 'op-1', 'the first registration stays as it was');
  });

  pgTest('a bulk registration that overlaps registered cartelas stores none of its new numbers', async () => {
    const f = await fresh();
    const svc = service(f.pool);
    await svc.register({ actorId: 'op-1', cartelas: [5, 20] });
    await assert.rejects(svc.registerList({ actorId: 'op-1', list: '1-30' }), (err: unknown) => err instanceof CartelaAlreadyRegisteredError && err.numbers.join() === '5,20');
    assert.deepEqual(await numbers(f.pool), [5, 20]);
    assert.equal(await count(f.pool, 'physical_deck_cartelas'), 2);
    assert.equal(await count(f.pool, 'physical_audit'), F + 2);
    // the same pool is healthy afterwards and the chain continues without a gap
    const next = await svc.registerList({ actorId: 'op-1', list: '1-4' });
    assert.equal(next.auditSeq, F + 4);
    assert.equal((await verifyChain(f.pool)).ok, true);
  });

  // ------------------------------------------------------------------ invalid cartelas

  pgTest('invalid cartelas are refused before the database: no row, no audit record, no transaction', async () => {
    const f = await fresh();
    let connects = 0;
    const counting: SqlPool = { query: (t, v) => f.pool.query(t, v), connect: () => { connects++; return f.pool.connect(); }, end: () => f.pool.end() };
    const svc = service(counting);
    const requests: unknown[][] = [[0], [401], ['PB-007-0'], ['PB-7'], [1, 1], [1.5], [], range(1, 401), new Array(3)];
    for (const cartelas of requests) {
      await assert.rejects(svc.register({ actorId: 'op-1', cartelas }), CartelaValidationError, JSON.stringify(cartelas).slice(0, 40));
    }
    await assert.rejects(svc.registerList({ actorId: 'op-1', list: '1-10, 12-11' }), CartelaValidationError);
    await assert.rejects(svc.registerList({ actorId: 'op-1', list: `1-400${' '.repeat(MAX_LIST_LENGTH)}` }), (err: unknown) =>
      err instanceof CartelaValidationError && err.invalid[0]?.reason === 'too_long');
    await assert.rejects(svc.register({ actorId: 'bad actor', cartelas: [1] }), /actor/);
    assert.equal(connects, 0, 'no connection may be taken for an invalid request');
    assert.equal(await count(f.pool, 'physical_cartelas'), 0);
    assert.equal(await count(f.pool, 'physical_audit'), F);
  });

  // ------------------------------------------------------------------ rollback

  pgTest('rollback: a failing audit write leaves no cartela row, and the next registration continues the chain', async () => {
    const f = await fresh();
    const failing = intercepted(f.pool, (text, values) => {
      if (/^INSERT INTO physical_audit/.test(text.trim())) throw new Error('injected audit failure');
      return values;
    });
    assert.match(await reason(service(failing).register({ actorId: 'op-1', cartelas: [1, 2, 3] })), /injected audit failure/);
    assert.equal(await count(f.pool, 'physical_cartelas'), 0);
    assert.equal(await count(f.pool, 'physical_deck_cartelas'), 0);
    assert.equal(await count(f.pool, 'physical_audit'), F);
    assert.equal((await service(f.pool).register({ actorId: 'op-1', cartelas: [1] })).auditSeq, F + 2);
  });

  pgTest('rollback: a printed code the database disagrees with is refused by the 0002 CHECK, nothing stored', async () => {
    const f = await fresh();
    const tampered = intercepted(f.pool, (text, values) => {
      if (!/^INSERT INTO physical_cartelas/.test(text.trim()) || !values) return values;
      const codes = [...(values[1] as string[])];
      codes[codes.length - 1] = 'PB-999-9';
      return [values[0], codes, values[2]];
    });
    assert.match(await reason(service(tampered).register({ actorId: 'op-1', cartelas: [4, 5, 6] })), /^23514\|/);
    assert.equal(await count(f.pool, 'physical_cartelas'), 0);
    assert.equal(await count(f.pool, 'physical_audit'), F);
  });

  pgTest('rollback: an audit record from another actor fails the 0002 commit check, nothing stored', async () => {
    const f = await fresh();
    // Rewrites the actor of the cartela rows only, so the audit record (op-1) no longer matches registered_by.
    const otherActor = intercepted(f.pool, (text, values) =>
      /^INSERT INTO physical_cartelas/.test(text.trim()) && values ? [values[0], values[1], 'op-2'] : values);
    assert.match(await reason(service(otherActor).register({ actorId: 'op-1', cartelas: [8] })), /^23514\|.*audit/s);
    assert.equal(await count(f.pool, 'physical_cartelas'), 0);
    assert.equal(await count(f.pool, 'physical_audit'), F);
  });

  // ------------------------------------------------------------------ concurrency

  pgTest('concurrency: 12 registrations of the same cartela on 3 pools: exactly one wins, the rest are refused', async () => {
    const f = await fresh(4);
    const svcs = [service(f.pool), service(f.makePool(4)), service(f.makePool(4))];
    const results = await Promise.all(Array.from({ length: 12 }, (_, i) => reason(svcs[i % 3]!.register({ actorId: `op-${i % 3}`, cartelas: [7] }))));
    assert.equal(results.filter((r) => r === 'OK').length, 1, results.join(' / '));
    assert.equal(results.filter((r) => r === 'already_registered').length, 11, results.join(' / '));
    assert.deepEqual(await numbers(f.pool), [7]);
    assert.equal(await count(f.pool, 'physical_audit'), F + 2);
    assert.deepEqual(await unaudited(f.pool), []);
    assert.equal((await verifyChain(f.pool)).ok, true);
  });

  pgTest('concurrency: overlapping bulk registrations never deadlock, are all or nothing, and every stored row is audited', async () => {
    const f = await fresh(4);
    const svcs = [service(f.pool), service(f.makePool(4)), service(f.makePool(4))];
    // Overlapping windows, some listed in descending order: the repository sorts, so they cannot lock rows in opposite orders.
    const requests = Array.from({ length: 15 }, (_, i) => {
      const window = range(1 + i * 20, 40 + i * 20);
      return i % 2 === 0 ? window : window.reverse();
    });
    const settled = await Promise.allSettled(requests.map((cartelas, i) => svcs[i % 3]!.register({ actorId: `op-${i % 3}`, cartelas })));
    const won = settled.filter((s): s is PromiseFulfilledResult<RegistrationResult> => s.status === 'fulfilled').map((s) => s.value);
    const lost = settled.filter((s): s is PromiseRejectedResult => s.status === 'rejected').map((s) => s.reason as unknown);
    assert.deepEqual(lost.filter((e) => !(e instanceof CartelaAlreadyRegisteredError)).map(String), [], 'only already_registered refusals (no 40P01, no 23505)');
    assert.ok(won.length >= 1);
    const expected = won.flatMap((w) => w.numbers).sort((a, b) => a - b);
    assert.equal(new Set(expected).size, expected.length, 'two winners can never share a cartela');
    assert.deepEqual(await numbers(f.pool), expected, 'stored rows are exactly the union of the winning commands');
    assert.equal(await count(f.pool, 'physical_audit'), F + 2 * won.length);
    assert.deepEqual(won.map((w) => w.auditSeq).sort((a, b) => a - b), range(1, won.length).map((i) => F + 2 * i));
    assert.deepEqual(await unaudited(f.pool), []);
    assert.equal((await verifyChain(f.pool)).ok, true);
  });

  pgTest('concurrency: 30 disjoint registrations on 3 pools all commit with a contiguous audit chain', async () => {
    const f = await fresh(4);
    const svcs = [service(f.pool), service(f.makePool(4)), service(f.makePool(4))];
    const results = await Promise.allSettled(range(1, 30).map((n) => svcs[n % 3]!.register({ actorId: 'op-1', cartelas: [n * 10, n * 10 + 1] })));
    assert.deepEqual(results.filter((r) => r.status === 'rejected').map((r) => String((r as PromiseRejectedResult).reason)), []);
    assert.equal(await count(f.pool, 'physical_cartelas'), 60);
    const seqs = (await f.pool.query(`SELECT seq FROM physical_audit ORDER BY seq`)).rows.map((r) => Number(r['seq']));
    assert.deepEqual(seqs, range(1, F + 60));
    assert.deepEqual(await unaudited(f.pool), []);
    assert.equal((await verifyChain(f.pool)).ok, true);
  });
});
