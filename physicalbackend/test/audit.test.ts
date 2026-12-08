import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { AuditError, AuditLog, type AuditRecord } from '../src/lib/audit.ts';
import { AlwaysConflictStore, MemoryAuditStore } from './helpers/memoryAuditStore.ts';

import { randomBytes } from 'node:crypto';

// Generated at run time: no secret-shaped literal lives in the repo.
const SECRET = randomBytes(36).toString('base64url');
const OTHER_SECRET = randomBytes(36).toString('base64url');
const MARK = `M${randomBytes(6).toString('hex')}`; // unique marker used to prove a value never reaches storage

function setup(secret = SECRET) {
  const store = new MemoryAuditStore();
  let t = Date.UTC(2026, 9, 21, 12, 0, 0);
  const log = new AuditLog(store, secret, { now: () => new Date((t += 1000)) });
  return { store, log };
}

async function seed(n = 6) {
  const s = setup();
  for (let i = 1; i <= n; i++) {
    await s.log.append({ actorId: 'op-1', action: 'sale.created', sessionId: 's1', roundId: 'r1', payload: { cartela: i, priceSantim: 1000 } });
  }
  return s;
}

function expectBroken(r: Awaited<ReturnType<AuditLog['verify']>>, seq: number | null) {
  assert.equal(r.ok, false);
  if (!r.ok) assert.equal(r.seq, seq);
}

describe('audit chain: normal operation', () => {
  test('records are numbered from 1, linked, and verify', async () => {
    const { store, log } = await seed(6);
    assert.deepEqual(store.records.map((r) => r.seq), [1, 2, 3, 4, 5, 6]);
    for (let i = 1; i < store.records.length; i++) assert.equal(store.records[i]!.prevHash, store.records[i - 1]!.hash);
    const v = await log.verify({ batch: 2 }); // small batch exercises paging
    assert.equal(v.ok, true);
    if (v.ok) assert.equal(v.count, 6);
  });
  test('an empty log verifies', async () => {
    const v = await setup().log.verify();
    assert.deepEqual(v, { ok: true, count: 0, head: null });
  });
  test('25 concurrent appends produce contiguous seq 1..25 and a valid chain', async () => {
    const { store, log } = setup();
    await Promise.all(Array.from({ length: 25 }, (_, i) => log.append({ actorId: 'op-1', action: 'draw.number', payload: { i } })));
    assert.deepEqual(store.records.map((r) => r.seq).sort((a, b) => a - b), Array.from({ length: 25 }, (_, i) => i + 1));
    assert.equal((await log.verify()).ok, true);
  });
  test('two writers (two processes) sharing one store: 2 x 25 concurrent appends all succeed', async () => {
    const store = new MemoryAuditStore();
    const a = new AuditLog(store, SECRET);
    const b = new AuditLog(store, SECRET);
    await Promise.all([
      ...Array.from({ length: 25 }, (_, i) => a.append({ actorId: 'op-a', action: 'sale.created', payload: { i } })),
      ...Array.from({ length: 25 }, (_, i) => b.append({ actorId: 'op-b', action: 'sale.created', payload: { i } })),
    ]);
    assert.deepEqual(store.records.map((r) => r.seq).sort((p, q) => p - q), Array.from({ length: 50 }, (_, i) => i + 1));
    assert.equal((await a.verify()).ok, true);
  });
  test('a rejected append does not block the ones queued after it', async () => {
    const { log } = setup();
    const bad = log.append({ actorId: 'has space', action: 'sale.created' });
    const good = log.append({ actorId: 'op-1', action: 'sale.created' });
    await assert.rejects(bad, AuditError);
    assert.equal((await good).seq, 1);
  });
  test('append gives up after repeated conflicts instead of looping forever', async () => {
    const log = new AuditLog(new AlwaysConflictStore(), SECRET);
    await assert.rejects(log.append({ actorId: 'op-1', action: 'sale.created' }), AuditError);
  });
});

describe('audit chain: tampering is detected', () => {
  test('editing any single field of a record breaks verification at that record', async () => {
    const edits: Array<[string, (r: AuditRecord) => void]> = [
      ['payload value', (r) => { r.payload['priceSantim'] = 1; }],
      ['payload added key', (r) => { r.payload['extra'] = 1; }],
      ['actorId', (r) => { r.actorId = 'op-2'; }],
      ['action', (r) => { r.action = 'sale.voided'; }],
      ['roundId', (r) => { r.roundId = 'r2'; }],
      ['sessionId', (r) => { r.sessionId = null; }],
      ['at', (r) => { r.at = '2020-01-01T00:00:00.000Z'; }],
      ['hash', (r) => { r.hash = 'a'.repeat(64); }],
    ];
    for (const [name, edit] of edits) {
      const { store, log } = await seed(6);
      edit(store.records[2]!);
      expectBroken(await log.verify(), 3);
      void name;
    }
  });
  test('editing prevHash breaks the chain', async () => {
    const { store, log } = await seed(6);
    store.records[3]!.prevHash = 'b'.repeat(64);
    expectBroken(await log.verify(), 4);
  });
  test('deleting a middle record is detected', async () => {
    const { store, log } = await seed(6);
    store.records.splice(2, 1);
    expectBroken(await log.verify(), 3);
  });
  test('deleting the first record is detected', async () => {
    const { store, log } = await seed(6);
    store.records.shift();
    expectBroken(await log.verify(), 1);
  });
  test('reordering records is detected', async () => {
    const { store, log } = await seed(6);
    [store.records[1], store.records[2]] = [store.records[2]!, store.records[1]!];
    expectBroken(await log.verify(), 2);
  });
  test('a whole chain rebuilt with a DIFFERENT secret fails verification', async () => {
    const victim = await seed(6);
    const attackerStore = new MemoryAuditStore();
    const attacker = new AuditLog(attackerStore, OTHER_SECRET);
    for (let i = 1; i <= 6; i++) {
      await attacker.append({ actorId: 'op-1', action: 'sale.created', sessionId: 's1', roundId: 'r1', payload: { cartela: i, priceSantim: 1000 } });
    }
    assert.equal((await attacker.verify()).ok, true); // self-consistent under the attacker's secret
    victim.store.records = attackerStore.records; // swapped into the victim's database
    expectBroken(await victim.log.verify(), 1);
  });
  test('malformed stored records are reported, not crashed on', async () => {
    const { store, log } = await seed(3);
    (store.records[1] as unknown as { payload: unknown }).payload = 'oops';
    expectBroken(await log.verify(), 2);
  });
});

describe('audit chain: tail truncation needs an anchor', () => {
  test('KNOWN LIMIT: removing the newest records is invisible without an anchor', async () => {
    const { store, log } = await seed(6);
    store.records.splice(4, 2);
    const v = await log.verify();
    assert.equal(v.ok, true); // documented limit of any hash chain
  });
  test('with an anchor taken earlier, truncation is detected', async () => {
    const { store, log } = await seed(6);
    const anchor = await log.anchor();
    assert.ok(anchor);
    assert.equal((await log.verify({ anchor })).ok, true);
    store.records.splice(4, 2);
    expectBroken(await log.verify({ anchor }), 6);
  });
  test('an anchor whose hash no longer matches is detected', async () => {
    const { log } = await seed(6);
    const anchor = await log.anchor();
    expectBroken(await log.verify({ anchor: { seq: anchor!.seq, hash: 'c'.repeat(64) } }), 6);
  });
});

describe('audit entries: secrets and bad input', () => {
  test('secret-like keys and bearer/JWT/URI credentials are redacted before storage', async () => {
    const { store, log } = setup();
    const b64 = (v: unknown) => Buffer.from(typeof v === 'string' ? v : JSON.stringify(v)).toString('base64url');
    const jwtLike = `${b64({ alg: 'HS256', typ: 'JWT' })}.${b64({ id: MARK })}.${b64(randomBytes(24).toString('hex'))}`;
    await log.append({
      actorId: 'op-1',
      action: 'auth.checked',
      payload: {
        token: `${MARK}-token`,
        password: `${MARK}-password`,
        operatorPin: `${MARK}-pin`,
        serverSeed: `${MARK}-seed`,
        drawSequence: [1, 2, 3],
        displayToken: `${MARK}-display`,
        nested: { authorization: `${MARK}-auth`, safe: 7 },
        seedHash: 'a'.repeat(64),
        note: `header was Bearer ${MARK}-bearer and ${jwtLike} and mongodb://user:${MARK}-uri@host/db`,
        keyed: true,
      },
    });
    const stored = JSON.stringify(store.records);
    assert.ok(!stored.includes(MARK), 'a secret marker reached the stored record');
    assert.ok(!stored.includes(jwtLike));
    const p = store.records[0]!.payload as Record<string, unknown>;
    assert.equal(p['token'], '[redacted]');
    assert.equal(p['serverSeed'], '[redacted]');
    assert.equal(p['drawSequence'], '[redacted]');
    assert.equal(p['seedHash'], 'a'.repeat(64)); // commitments are kept
    assert.equal(p['keyed'], true); // "keyed" is not "key"
    assert.equal((p['nested'] as Record<string, unknown>)['safe'], 7);
    assert.equal((await log.verify()).ok, true);
  });
  test('password and PIN hashes, by key or as encoded strings, never reach a stored audit record', async () => {
    const { store, log } = setup();
    const { hashPassword } = await import('../src/lib/passwordHash.ts');
    const argon = await hashPassword(`Mk7!${MARK}`);
    const scrypt = `scrypt$16384$8$1$${randomBytes(16).toString('base64url')}$${randomBytes(32).toString('base64url')}`;
    await log.append({
      actorId: 'main-admin',
      action: 'account.password.reset',
      payload: {
        userId: 'pa_aaaaaaaaaaaaaaaaaaaaaaaaaa',
        version: 2,
        passwordHash: argon,
        account: { password_hash: argon, pinHash: scrypt },
        note: `was ${argon} and pin ${scrypt}`,
        list: [argon],
        seedHash: 'b'.repeat(64),
      },
    });
    const stored = JSON.stringify(store.records);
    for (const part of [argon.split('$').at(-1)!, argon.split('$').at(-2)!, scrypt.split('$').at(-1)!, '$argon2', 'scrypt$']) {
      assert.ok(!stored.includes(part), `${part} reached the stored record`);
    }
    const p = store.records[0]!.payload as Record<string, unknown>;
    assert.equal(p['passwordHash'], '[redacted]');
    assert.deepEqual(p['account'], { password_hash: '[redacted]', pinHash: '[redacted]' });
    assert.deepEqual(p['list'], ['[redacted]']);
    assert.equal(p['userId'], 'pa_aaaaaaaaaaaaaaaaaaaaaaaaaa');
    assert.equal(p['version'], 2);
    assert.equal(p['seedHash'], 'b'.repeat(64)); // commitments are kept
    assert.equal((await log.verify()).ok, true);
  });
  test('invalid payloads are rejected', async () => {
    const { log } = setup();
    const deep: Record<string, unknown> = {};
    let cur = deep;
    for (let i = 0; i < 9; i++) { const n: Record<string, unknown> = {}; cur['n'] = n; cur = n; }
    const bad: Array<[string, Record<string, unknown>]> = [
      ['$ key', { $gt: 1 }],
      ['dotted key', { 'a.b': 1 }],
      ['__proto__ key', JSON.parse('{"__proto__": {"x": 1}}') as Record<string, unknown>],
      ['undefined', { a: undefined }],
      ['NaN', { a: Number.NaN }],
      ['Infinity', { a: Infinity }],
      ['unsafe integer', { a: 2 ** 60 }],
      ['function', { a: () => 1 }],
      ['bigint', { a: 10n }],
      ['Date', { a: new Date() }],
      ['too deep', deep],
      ['too large', { a: 'x'.repeat(20_000) }],
      ['NUL in a value', { a: 'ab\u0000cd' }],
      ['NUL in a key', { 'a\u0000b': 1 }],
    ];
    for (const [name, payload] of bad) {
      await assert.rejects(log.append({ actorId: 'op-1', action: 'sale.created', payload }), AuditError, name);
    }
  });
  test('invalid actor, action and ids are rejected', async () => {
    const { log } = setup();
    for (const e of [
      { actorId: 'has space', action: 'sale.created' },
      { actorId: '', action: 'sale.created' },
      { actorId: 'op-1', action: 'Sale Created' },
      { actorId: 'op-1', action: 'x' },
      { actorId: 'op-1', action: 'sale.created', sessionId: 'a b' },
      { actorId: 'op-1', action: 'sale.created', roundId: '../x' },
    ]) await assert.rejects(log.append(e), AuditError, JSON.stringify(e));
  });
  test('a short audit secret is rejected', () => {
    assert.throws(() => new AuditLog(new MemoryAuditStore(), 'short'), AuditError);
  });
});
