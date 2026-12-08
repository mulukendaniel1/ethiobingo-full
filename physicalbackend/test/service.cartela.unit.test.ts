// Stage 4C unit tests: CartelaService against a scripted transaction runner. No PostgreSQL needed.
// The fake keeps a committed set of registered numbers and the rows of the open transaction, so it can show what commits and what
// rolls back. Real SQL, the 0002 commit check and concurrency are in test/pg.cartela.test.ts.
// P5-B1: registration is into the active deck (a fake deck lock, deck 5). `registered` is the deck's set; `known` is every number
// that was ever registered (physical_cartelas). A command writes cartela.registered for the numbers new to `known`, then
// deck.cartelas.registered for all its numbers.
import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import {
  CARTELA_REGISTERED_ACTION,
  DECK_CARTELAS_REGISTERED_ACTION,
  CartelaActorError,
  CartelaAlreadyRegisteredError,
  CartelaNoActiveDeckError,
  CartelaService,
  CartelaValidationError,
  MAX_LIST_LENGTH,
  type TxRunner,
} from '../src/services/cartelaService.ts';
import { formatCartelaCode } from '../src/domain/cartela.ts';
import type { AuditEntryInput, AuditRecord } from '../src/lib/audit.ts';
import type { SqlQueryable, SqlResult } from '../src/db/pgTypes.ts';
import type { Tx } from '../src/db/unitOfWork.ts';
import type { ActiveDeckLock } from '../src/db/deckRepository.ts';

const res = (rows: Array<Record<string, unknown>> = []): SqlResult => ({ rows, rowCount: rows.length });

class FakeRunner implements TxRunner {
  registered = new Set<number>(); // in the active deck
  known = new Set<number>(); // ever registered (physical_cartelas)
  audits: AuditEntryInput[] = [];
  runs = 0;
  commits = 0;
  rollbacks = 0;
  queries = 0; // statements sent through tx.query
  appendCalls = 0; // calls to tx.audit.append, successful or not
  failAudit = false;

  async run<T>(fn: (tx: Tx) => Promise<T>): Promise<T> {
    this.runs++;
    const rows = new Set<number>();
    const knownRows = new Set<number>();
    const audits: AuditEntryInput[] = [];
    const tx: Tx = {
      query: async (text: string, values: unknown[] = []) => {
        this.queries++;
        const t = text.trim();
        if (/^INSERT INTO physical_cartelas/.test(t)) {
          const fresh = (values[0] as number[]).filter((n) => !this.known.has(n) && !knownRows.has(n));
          fresh.forEach((n) => knownRows.add(n));
          return res(fresh.map((n) => ({ number: n })));
        }
        assert.match(t, /^INSERT INTO physical_deck_cartelas/, 'the service writes cartelas and deck registrations only');
        assert.equal(values[0], 5, 'into the active deck');
        const inserted = (values[1] as number[]).filter((n) => !this.registered.has(n) && !rows.has(n));
        inserted.forEach((n) => rows.add(n));
        return res(inserted.map((n) => ({ number: n })));
      },
      audit: {
        append: async (input: AuditEntryInput): Promise<AuditRecord> => {
          this.appendCalls++;
          if (this.failAudit) throw new Error('audit append failed');
          audits.push(input);
          return { seq: this.audits.length + audits.length } as AuditRecord;
        },
        verify: async () => ({ ok: true, count: 0, head: null }),
      },
    };
    try {
      const out = await fn(tx);
      if (audits.length === 0) throw new Error('no audit record'); // what UnitOfWork does
      rows.forEach((n) => this.registered.add(n));
      knownRows.forEach((n) => this.known.add(n));
      this.audits.push(...audits);
      this.commits++;
      return out;
    } catch (err) {
      this.rollbacks++;
      throw err;
    }
  }
}

const noReads: SqlQueryable = {
  async query() {
    throw new Error('this test does not read');
  },
};
const deckLock = (deckId: number | null = 5): ActiveDeckLock & { modes: string[] } => {
  const modes: string[] = [];
  return { modes, lockActive: async (_db, mode) => (modes.push(mode), deckId), activeDeckId: async () => deckId };
};
const setup = (deckId: number | null = 5) => {
  const uow = new FakeRunner();
  const decks = deckLock(deckId);
  return { uow, decks, svc: new CartelaService({ uow, db: noReads, decks }) };
};
const deckRecord = (numbers: number[], actorId = 'op-1') => ({ actorId, action: DECK_CARTELAS_REGISTERED_ACTION, payload: { deckId: 5, count: numbers.length, numbers } });
const range = (a: number, b: number) => Array.from({ length: b - a + 1 }, (_, i) => a + i);

describe('CartelaService.register: success', () => {
  test('numbers, digit strings and printed codes register together: one cartela.registered and one deck.cartelas.registered record', async () => {
    const { uow, svc, decks } = setup();
    const out = await svc.register({ actorId: 'op-1', cartelas: [12, '3', formatCartelaCode(400).toLowerCase(), ` ${formatCartelaCode(7)} `] });
    assert.deepEqual(out.numbers, [3, 7, 12, 400]);
    assert.deepEqual(out.codes, [3, 7, 12, 400].map(formatCartelaCode));
    assert.equal(out.deckId, 5);
    assert.equal(out.auditSeq, 2);
    assert.deepEqual(decks.modes, ['share']);
    assert.deepEqual([...uow.registered].sort((a, b) => a - b), [3, 7, 12, 400]);
    assert.deepEqual(uow.audits, [
      { actorId: 'op-1', action: CARTELA_REGISTERED_ACTION, payload: { count: 4, numbers: [3, 7, 12, 400] } },
      deckRecord([3, 7, 12, 400]),
    ]);
    assert.equal(uow.commits, 1);
  });

  test('P5-B1: numbers already known (an earlier deck) write only deck.cartelas.registered', async () => {
    const { uow, svc } = setup();
    uow.known = new Set([1, 2]);
    const out = await svc.register({ actorId: 'op-1', cartelas: [1, 2, 3] });
    assert.deepEqual(out.numbers, [1, 2, 3]);
    assert.deepEqual(uow.audits, [{ actorId: 'op-1', action: CARTELA_REGISTERED_ACTION, payload: { count: 1, numbers: [3] } }, deckRecord([1, 2, 3])]);
    const again = setup();
    again.uow.known = new Set([1, 2]);
    await again.svc.register({ actorId: 'op-1', cartelas: [1, 2] });
    assert.deepEqual(again.uow.audits, [deckRecord([1, 2])]);
  });

  test('P5-B1: no active deck refuses before any write', async () => {
    const { uow, svc } = setup(null);
    await assert.rejects(svc.register({ actorId: 'op-1', cartelas: [1] }), (e: unknown) => e instanceof CartelaNoActiveDeckError && e.code === 'no_active_deck');
    assert.equal(uow.queries, 0);
    assert.equal(uow.audits.length, 0);
    assert.equal(uow.rollbacks, 1);
  });

  test('all 400 in one command: one transaction, one audit record', async () => {
    const { uow, svc } = setup();
    const out = await svc.register({ actorId: 'op-1', cartelas: range(1, 400) });
    assert.equal(out.numbers.length, 400);
    assert.equal(uow.runs, 1);
    assert.equal(uow.audits.length, 2);
  });

  test('registerList parses ranges and lists, overlaps count once', async () => {
    const { uow, svc } = setup();
    const out = await svc.registerList({ actorId: 'op-1', list: '1-5, 4 10-12' });
    assert.deepEqual(out.numbers, [1, 2, 3, 4, 5, 10, 11, 12]);
    assert.deepEqual(uow.audits[0]?.payload, { count: 8, numbers: [1, 2, 3, 4, 5, 10, 11, 12] });
  });

  test('registerList: every number written out (1, 2, ..., 400) fits, and a list of exactly MAX_LIST_LENGTH characters is accepted', async () => {
    const all = range(1, 400).join(', ');
    assert.ok(all.length < MAX_LIST_LENGTH, `${all.length} characters`);
    assert.equal((await setup().svc.registerList({ actorId: 'op-1', list: all })).numbers.length, 400);
    const padded = `1-400${' '.repeat(MAX_LIST_LENGTH - 5)}`;
    assert.equal(padded.length, MAX_LIST_LENGTH);
    assert.equal((await setup().svc.registerList({ actorId: 'op-1', list: padded })).numbers.length, 400);
  });
});

describe('CartelaService.register: invalid input is refused before any transaction', () => {
  const refusedBeforeTx = async (fn: (svc: CartelaService) => Promise<unknown>, check: (err: CartelaValidationError) => void) => {
    const { uow, svc } = setup();
    await assert.rejects(fn(svc), (err: unknown) => {
      assert.ok(err instanceof CartelaValidationError, String(err));
      assert.equal(err.code, 'invalid_input');
      check(err);
      return true;
    });
    assert.equal(uow.runs, 0, 'no transaction may start for an invalid request');
    assert.equal(uow.queries, 0, 'no statement may be sent for an invalid request');
    assert.equal(uow.appendCalls, 0, 'no audit record may be appended for an invalid request');
  };

  test('regression: a sparse array (new Array(3)) is refused, each hole as empty; no query, no audit append', async () => {
    await refusedBeforeTx((s) => s.register({ actorId: 'op-1', cartelas: new Array(3) }), (err) => {
      assert.deepEqual(err.invalid, [
        { index: 0, input: '<undefined>', reason: 'empty' },
        { index: 1, input: '<undefined>', reason: 'empty' },
        { index: 2, input: '<undefined>', reason: 'empty' },
      ]);
    });
    // a hole next to a valid cartela still refuses the whole request
    await refusedBeforeTx((s) => s.register({ actorId: 'op-1', cartelas: [, 5] }), (err) => {
      assert.deepEqual(err.invalid, [{ index: 0, input: '<undefined>', reason: 'empty' }]);
    });
  });

  test('every bad item is reported with its position and reason, and nothing is registered', async () => {
    await refusedBeforeTx(
      (s) => s.register({ actorId: 'op-1', cartelas: [5, 0, 401, 'PB-007-0', 'PB-7', '', 2.5, null, { n: 1 }, 5] }),
      (err) => {
        assert.deepEqual(err.invalid.map((i) => [i.index, i.reason]), [
          [1, 'range'], [2, 'range'], [3, 'check'], [4, 'format'], [5, 'empty'], [6, 'format'], [7, 'empty'], [8, 'empty'], [9, 'duplicate'],
        ]);
        assert.equal(err.invalid[6]?.input, '<null>'); // request index 7
        assert.equal(err.invalid[7]?.input, '<object>'); // request index 8
      },
    );
  });

  test('the same cartela as a number and as a code is a duplicate', async () => {
    await refusedBeforeTx((s) => s.register({ actorId: 'op-1', cartelas: [7, formatCartelaCode(7)] }), (err) => {
      assert.deepEqual(err.invalid, [{ index: 1, input: formatCartelaCode(7), reason: 'duplicate' }]);
    });
  });

  test('an empty request, a request that is not a list, and more than 400 entries', async () => {
    await refusedBeforeTx((s) => s.register({ actorId: 'op-1', cartelas: [] }), (err) => assert.equal(err.invalid[0]?.reason, 'empty'));
    await refusedBeforeTx((s) => s.register({ actorId: 'op-1', cartelas: 'nope' as unknown as unknown[] }), (err) => assert.equal(err.invalid[0]?.reason, 'empty'));
    await refusedBeforeTx((s) => s.register({ actorId: 'op-1', cartelas: range(1, 401) }), (err) => assert.equal(err.invalid[0]?.reason, 'too_many'));
  });

  test('a long refused input is shortened in the error', async () => {
    await refusedBeforeTx((s) => s.register({ actorId: 'op-1', cartelas: ['x'.repeat(500)] }), (err) => {
      assert.equal(err.invalid[0]?.input, `${'x'.repeat(32)}...`);
    });
  });

  test('registerList: any rejected piece refuses the whole list; an empty list is refused', async () => {
    await refusedBeforeTx((s) => s.registerList({ actorId: 'op-1', list: '1-5, 9-3, 0, abc' }), (err) => {
      assert.deepEqual(err.invalid.map((i) => [i.input, i.reason]), [['9-3', 'list_piece'], ['0', 'list_piece'], ['abc', 'list_piece']]);
    });
    await refusedBeforeTx((s) => s.registerList({ actorId: 'op-1', list: ' , ' }), (err) => assert.equal(err.invalid[0]?.reason, 'empty'));
  });

  test('registerList: a list longer than MAX_LIST_LENGTH is refused with one too_long entry, before parsing', async () => {
    await refusedBeforeTx((s) => s.registerList({ actorId: 'op-1', list: `1-400${' '.repeat(MAX_LIST_LENGTH - 4)}` }), (err) => {
      assert.deepEqual(err.invalid, [{ index: null, input: String(MAX_LIST_LENGTH + 1), reason: 'too_long' }]);
    });
    // 1 MB of junk: one error entry, not one per piece
    await refusedBeforeTx((s) => s.registerList({ actorId: 'op-1', list: 'x '.repeat(512 * 1024) }), (err) => {
      assert.deepEqual(err.invalid, [{ index: null, input: String(1024 * 1024), reason: 'too_long' }]);
    });
  });

  test('an invalid actor is refused before any transaction', async () => {
    for (const actorId of ['', 'bad actor', 'x'.repeat(65), 'a;b', 42 as unknown as string]) {
      const { uow, svc } = setup();
      await assert.rejects(svc.register({ actorId, cartelas: [1] }), CartelaActorError, String(actorId));
      await assert.rejects(svc.registerList({ actorId, list: '1' }), CartelaActorError, String(actorId));
      assert.equal(uow.runs, 0);
    }
  });
});

describe('CartelaService.register: duplicates and rollback', () => {
  test('registering a number twice is refused and the second command rolls back with no audit record', async () => {
    const { uow, svc } = setup();
    await svc.register({ actorId: 'op-1', cartelas: [7] });
    await assert.rejects(svc.register({ actorId: 'op-1', cartelas: [7] }), (err: unknown) => {
      assert.ok(err instanceof CartelaAlreadyRegisteredError);
      assert.equal(err.code, 'already_registered');
      assert.deepEqual(err.numbers, [7]);
      return true;
    });
    assert.equal(uow.audits.length, 2, 'the first command wrote its two records; the refused one none');
    assert.equal(uow.rollbacks, 1);
  });

  test('a bulk request with some numbers already registered registers none of them and names the taken ones', async () => {
    const { uow, svc } = setup();
    await svc.register({ actorId: 'op-1', cartelas: [3, 8] });
    await assert.rejects(svc.registerList({ actorId: 'op-1', list: '1-10' }), (err: unknown) => {
      assert.ok(err instanceof CartelaAlreadyRegisteredError);
      assert.deepEqual(err.numbers, [3, 8]);
      return true;
    });
    assert.deepEqual([...uow.registered].sort((a, b) => a - b), [3, 8], 'none of 1, 2, 4..7, 9, 10 may stay');
    assert.deepEqual([...uow.known].sort((a, b) => a - b), [3, 8]);
    assert.equal(uow.audits.length, 2);
  });

  test('a failed audit write rolls back the cartela rows', async () => {
    const { uow, svc } = setup();
    uow.failAudit = true;
    await assert.rejects(svc.register({ actorId: 'op-1', cartelas: [1, 2] }), /audit append failed/);
    assert.equal(uow.registered.size, 0);
    assert.equal(uow.rollbacks, 1);
  });
});

describe('CartelaService reads', () => {
  test('find resolves the input first: invalid input never reaches the database', async () => {
    const { svc } = setup(); // noReads throws if a query is sent
    await assert.rejects(svc.find('PB-007-0'), CartelaValidationError);
    await assert.rejects(svc.find(0), CartelaValidationError);
  });

  test('find by number or code returns the row of the active deck, or null when not registered there', async () => {
    const calls: unknown[][] = [];
    const db: SqlQueryable = {
      async query(_t, values = []) {
        calls.push(values);
        const n = (values[1] as number[])[0];
        return res(n === 7 ? [{ deck_id: 5, number: 7, printed_code: formatCartelaCode(7), registered_at: '2026-11-15T10:00:00.000Z', registered_by: 'op-1' }] : []);
      },
    };
    const svc = new CartelaService({ uow: new FakeRunner(), db, decks: deckLock() });
    const found = await svc.find(formatCartelaCode(7));
    assert.deepEqual([found?.number, found?.deckId], [7, 5]);
    assert.equal(await svc.find('8'), null);
    assert.deepEqual(calls, [[5, [7]], [5, [8]]]);
  });

  test('P5-B1: with no active deck, the reads answer empty without a query', async () => {
    const svc = new CartelaService({ uow: new FakeRunner(), db: noReads, decks: deckLock(null) });
    assert.deepEqual(await svc.list(), []);
    assert.equal(await svc.count(), 0);
    assert.equal(await svc.find(7), null);
  });
});
