// Operator dashboard B1: migration 0006 and the operator, PIN and settings services against a real PostgreSQL test database.
// Every write goes through UnitOfWork, so each commit also passes the 0006 commit-time audit checks. Raw writes without the audit
// record, and changes the guards forbid, are refused by the database itself.
import { ENTITLED } from './helpers/entitlement.ts';
import { describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { AuditLog } from '../src/lib/audit.ts';
import { PostgresAuditStore } from '../src/db/postgresAuditStore.ts';
import { TxDatabaseError, UnitOfWork } from '../src/db/unitOfWork.ts';
import type { SqlPool, SqlQueryable } from '../src/db/pgTypes.ts';
import { loadMigrations, checksumOf } from '../src/db/migrate.ts';
import { OperatorService, OperatorServiceError } from '../src/services/operatorService.ts';
import { PinLockedError, PinService, PinServiceError } from '../src/services/pinService.ts';
import { SettingInputError, SettingsService, SettingsServiceError } from '../src/services/settingsService.ts';
import { RoundCommissionError, RoundService } from '../src/services/roundService.ts';
import { MemoryPinAttemptLimiter } from '../src/lib/pinAttempts.ts';
import { hashPin } from '../src/lib/pinHash.ts';
import { SETTING_KEYS, SETTING_RULES } from '../src/domain/settings.ts';
import { TestDb, pgConfigured, pgTest, type FreshSchema } from './helpers/pgTestDb.ts';
import { useGameFixture } from './helpers/gameFixture.ts';

const SECRET = randomBytes(36).toString('base64url');
let db: TestDb;

const uow = (pool: SqlPool) => new UnitOfWork({ pool, auditSecret: SECRET });
const operators = (pool: SqlPool) => new OperatorService({ uow: uow(pool), db: pool });
const cheapHash = (pin: string) => hashPin(pin, { N: 1024, r: 8, p: 1 });
const pins = (pool: SqlPool, attempts = new MemoryPinAttemptLimiter()) => new PinService({ uow: uow(pool), db: pool, attempts, hash: cheapHash });
const settings = (pool: SqlPool) => new SettingsService({ uow: uow(pool), db: pool });
const verifyChain = (p: SqlPool) => new AuditLog(new PostgresAuditStore(p), SECRET).verify();
const one = async (p: SqlQueryable, sql: string, values: unknown[] = []) => (await p.query(sql, values)).rows[0]?.['v'];
const audits = async (p: SqlQueryable, prefix: string) =>
  (await p.query(`SELECT action, actor_id, payload FROM physical_audit WHERE action LIKE $1 ORDER BY seq`, [`${prefix}%`])).rows.map((r) => [
    String(r['action']), String(r['actor_id']), JSON.parse(String(r['payload'])),
  ]);
const dbCode = (e: unknown) => (e instanceof TxDatabaseError ? e.code : (e as { code?: unknown })?.code);

async function refusal(p: Promise<unknown>): Promise<unknown> {
  try {
    await p;
  } catch (err) {
    return err;
  }
  assert.fail('expected a refusal');
}
const codeOf = async (p: Promise<unknown>) => ((await refusal(p)) as { code?: unknown }).code;

describe('operator dashboard B1 against a real PostgreSQL test database', () => {
  before(async () => {
    if (pgConfigured) db = await TestDb.open();
  });
  after(async () => {
    await db?.close();
  });

  const fresh = (max = 3): Promise<FreshSchema> => db.fresh({ poolMax: max });
  // P5-B1: the two tests that create rounds give the schema an active deck first (test/helpers/gameFixture.ts).
  const freshWithDeck = async (max = 3): Promise<FreshSchema> => {
    const f = await fresh(max);
    await useGameFixture(f, { auditSecret: SECRET });
    return f;
  };

  pgTest('migration 0006 is recorded with its checksum; tables, the partial unique index and every trigger exist and are enabled', async () => {
    const f = await fresh(1);
    const m = loadMigrations().find((x) => x.id === '0006');
    assert.equal(m?.file, '0006_physical_operators_settings.sql');
    assert.equal(await one(f.pool, `SELECT checksum AS v FROM physical_schema_migrations WHERE id = '0006'`), checksumOf(m!.sql));
    const triggers = (await f.pool.query(
      `SELECT c.relname || '.' || t.tgname AS name, t.tgenabled AS e FROM pg_trigger t JOIN pg_class c ON c.oid = t.tgrelid JOIN pg_namespace n ON n.oid = c.relnamespace
        WHERE n.nspname = $1 AND NOT t.tgisinternal AND c.relname IN ('physical_operators', 'physical_operator_pins', 'physical_settings') ORDER BY 1`,
      [f.schema],
    )).rows;
    assert.deepEqual(triggers.map((r) => r['name']), [
      'physical_operator_pins.physical_operator_pins_commit_check', 'physical_operator_pins.physical_operator_pins_guard',
      'physical_operator_pins.physical_operator_pins_no_truncate',
      'physical_operators.physical_operators_commit_check', 'physical_operators.physical_operators_no_delete',
      'physical_operators.physical_operators_no_truncate', 'physical_operators.physical_operators_update_guard',
      'physical_settings.physical_settings_commit_check', 'physical_settings.physical_settings_guard',
      'physical_settings.physical_settings_no_delete', 'physical_settings.physical_settings_no_truncate',
    ]);
    assert.ok(triggers.every((r) => r['e'] === 'O'));
    assert.equal(await one(f.pool, `SELECT indexdef AS v FROM pg_indexes WHERE schemaname = $1 AND indexname = 'physical_operators_active_uq'`, [f.schema]),
      `CREATE UNIQUE INDEX physical_operators_active_uq ON ${f.schema}.physical_operators USING btree (user_id) WHERE (removed_at IS NULL)`);
    await f.pool.end();
  });

  // ------------------------------------------------------------------ allowlist
  pgTest('allowlist: add, duplicate, list, roleFor, remove, re-add; every change audited; the chain verifies', async () => {
    const f = await fresh();
    const s = operators(f.pool);
    assert.equal(await s.roleFor({ userId: 'op-1', isMainAdmin: false }), null, 'not on the list: no role');
    await s.add({ actorId: 'admin-1', userId: 'op-1' });
    assert.equal(await codeOf(s.add({ actorId: 'admin-1', userId: 'op-1' })), 'already_operator');
    assert.equal(await s.isOperator('op-1'), true);
    assert.equal(await s.roleFor({ userId: 'op-1', isMainAdmin: false }), 'operator');
    assert.equal(await s.roleFor({ userId: 'boss', isMainAdmin: true }), 'main_admin', 'a main admin needs no entry');
    assert.deepEqual((await s.list()).map((o) => [o.userId, o.addedBy]), [['op-1', 'admin-1']]);
    await s.remove({ actorId: 'admin-2', userId: 'op-1' });
    assert.equal(await codeOf(s.remove({ actorId: 'admin-2', userId: 'op-1' })), 'not_operator');
    assert.equal(await s.roleFor({ userId: 'op-1', isMainAdmin: false }), null, 'removed: no role at once (never cached)');
    await s.add({ actorId: 'admin-1', userId: 'op-1' });
    assert.equal(await s.isOperator('op-1'), true);
    assert.equal(Number(await one(f.pool, `SELECT count(*)::int AS v FROM physical_operators WHERE user_id = 'op-1'`)), 2, 'a re-add is a new row');
    assert.deepEqual(await audits(f.pool, 'operator.'), [
      ['operator.added', 'admin-1', { userId: 'op-1' }], ['operator.removed', 'admin-2', { userId: 'op-1' }], ['operator.added', 'admin-1', { userId: 'op-1' }],
    ]);
    for (const bad of ['', 'has space', 'x'.repeat(65)]) {
      const e = await refusal(s.add({ actorId: 'admin-1', userId: bad }));
      assert.ok(e instanceof OperatorServiceError && e.code === 'invalid_input');
    }
    assert.equal((await verifyChain(f.pool)).ok, true);
    await f.pool.end();
  });

  pgTest('allowlist: the database refuses writes without the audit record, changes other than a removal, deletes and truncates', async () => {
    const f = await fresh();
    await operators(f.pool).add({ actorId: 'admin-1', userId: 'op-1' });
    const raw = [
      `INSERT INTO physical_operators (user_id, added_by) VALUES ('op-2', 'admin-1')`,
      `UPDATE physical_operators SET removed_by = 'admin-1', removed_at = now() WHERE user_id = 'op-1'`,
    ];
    for (const sql of raw) {
      const e = await refusal(f.pool.query(sql));
      assert.equal(dbCode(e), '23514', sql);
      assert.match((e as Error).message, /without a matching operator\.(added|removed) audit record/);
    }
    // Inside a UnitOfWork with an audit record for ANOTHER user: still refused.
    const wrong = await refusal(uow(f.pool).run(async (tx) => {
      await tx.query(`INSERT INTO physical_operators (user_id, added_by) VALUES ('op-2', 'admin-1')`);
      await tx.audit.append({ actorId: 'admin-1', action: 'operator.added', payload: { userId: 'op-3' } });
    }));
    assert.equal(dbCode(wrong), '23514');
    const changes = [
      `UPDATE physical_operators SET user_id = 'op-9' WHERE user_id = 'op-1'`,
      `UPDATE physical_operators SET added_by = 'admin-9' WHERE user_id = 'op-1'`,
      `DELETE FROM physical_operators`,
      `TRUNCATE physical_operators`,
    ];
    for (const sql of changes) assert.ok(dbCode(await refusal(f.pool.query(sql))) !== undefined, sql);
    assert.equal(await operators(f.pool).isOperator('op-1'), true);
    assert.equal(await operators(f.pool).isOperator('op-2'), false);
    await f.pool.end();
  });

  pgTest('allowlist: two concurrent adds of the same id give exactly one entry', async () => {
    const f = await fresh(4);
    const s = operators(f.pool);
    const out = await Promise.allSettled([1, 2, 3].map(() => s.add({ actorId: 'admin-1', userId: 'op-1' })));
    assert.equal(out.filter((o) => o.status === 'fulfilled').length, 1);
    assert.ok(out.filter((o) => o.status === 'rejected').every((o) => (o as PromiseRejectedResult).reason.code === 'already_operator'));
    assert.equal(Number(await one(f.pool, `SELECT count(*)::int AS v FROM physical_operators WHERE removed_at IS NULL`)), 1);
    await f.pool.end();
  });

  // ------------------------------------------------------------------ PINs
  pgTest('PIN: set, verify, change, reset; every check audited; no PIN or hash in any audit record or error', async () => {
    const f = await fresh();
    const s = pins(f.pool);
    assert.equal(await s.isSet('op-1'), false);
    assert.equal(await codeOf(s.verify({ actorId: 'op-1', pin: '482916' })), 'pin_not_set');
    await s.set({ actorId: 'op-1', pin: '482916' });
    assert.equal(await s.isSet('op-1'), true);
    assert.equal(await codeOf(s.set({ actorId: 'op-1', pin: '590341' })), 'pin_already_set');
    await s.verify({ actorId: 'op-1', pin: '482916' });
    assert.equal(await codeOf(s.verify({ actorId: 'op-1', pin: '482917' })), 'pin_rejected');
    assert.equal(await codeOf(s.change({ actorId: 'op-1', currentPin: '000001', newPin: '590341' })), 'pin_rejected');
    await s.change({ actorId: 'op-1', currentPin: '482916', newPin: '590341' });
    assert.equal(await codeOf(s.verify({ actorId: 'op-1', pin: '482916' })), 'pin_rejected', 'the old PIN no longer works');
    await s.verify({ actorId: 'op-1', pin: '590341' });
    assert.equal(Number(await one(f.pool, `SELECT version AS v FROM physical_operator_pins WHERE user_id = 'op-1'`)), 2);
    await s.reset({ actorId: 'admin-1', userId: 'op-1' });
    assert.equal(await s.isSet('op-1'), false);
    assert.equal(await codeOf(s.reset({ actorId: 'admin-1', userId: 'op-1' })), 'pin_not_set');
    await s.set({ actorId: 'op-1', pin: '771204' });
    const log = await audits(f.pool, 'pin.');
    assert.deepEqual(log.map(([a, actor]) => `${a}:${actor}`), [
      'pin.set:op-1', 'pin.verified:op-1', 'pin.failed:op-1', 'pin.failed:op-1', 'pin.verified:op-1', 'pin.changed:op-1', 'pin.failed:op-1',
      'pin.verified:op-1', 'pin.reset:admin-1', 'pin.set:op-1',
    ]);
    assert.ok(log.every(([, , p]) => JSON.stringify(p) === JSON.stringify({ userId: 'op-1' })), 'payload names only the user');
    const allAudit = String(await one(f.pool, `SELECT string_agg(payload, '|') AS v FROM physical_audit`));
    const hash = String(await one(f.pool, `SELECT pin_hash AS v FROM physical_operator_pins WHERE user_id = 'op-1'`));
    for (const secret of ['482916', '590341', '771204', hash, hash.split('$')[5]!]) assert.ok(!allAudit.includes(secret));
    const e = await refusal(s.verify({ actorId: 'op-1', pin: '482916' }));
    assert.ok(!JSON.stringify({ m: (e as Error).message, ...(e as object) }).includes('482916'));
    assert.equal((await verifyChain(f.pool)).ok, true);
    await f.pool.end();
  });

  pgTest('PIN: invalid formats are refused before any work; the stored value is an scrypt hash, never the PIN', async () => {
    const f = await fresh();
    const s = pins(f.pool);
    for (const bad of ['12345', '1234567', 'abcdef', '111111', 123456]) {
      const e = await refusal(s.set({ actorId: 'op-1', pin: bad }));
      assert.ok(e instanceof PinServiceError && e.code === 'invalid_pin', String(bad));
    }
    assert.equal(Number(await one(f.pool, `SELECT count(*)::int AS v FROM physical_audit`)), 0, 'nothing written');
    await s.set({ actorId: 'op-1', pin: '482916' });
    const hash = String(await one(f.pool, `SELECT pin_hash AS v FROM physical_operator_pins WHERE user_id = 'op-1'`));
    assert.match(hash, /^scrypt\$1024\$8\$1\$/);
    assert.ok(!hash.includes('482916'));
    await f.pool.end();
  });

  pgTest('PIN: 5 wrong PINs lock it (also against the right PIN) and every attempt is audited; a reset clears the lock', async () => {
    const f = await fresh();
    let now = 5_000_000;
    const limiter = new MemoryPinAttemptLimiter({ now: () => now });
    const s = pins(f.pool, limiter);
    await s.set({ actorId: 'op-1', pin: '482916' });
    for (let i = 0; i < 4; i += 1) assert.equal(await codeOf(s.verify({ actorId: 'op-1', pin: '000001' })), 'pin_rejected');
    const fifth = await refusal(s.verify({ actorId: 'op-1', pin: '000001' }));
    assert.ok(fifth instanceof PinLockedError);
    assert.equal(fifth.retryAfterMs, 900_000);
    assert.equal(await codeOf(s.verify({ actorId: 'op-1', pin: '482916' })), 'pin_locked', 'even the right PIN while locked');
    assert.equal(await codeOf(s.change({ actorId: 'op-1', currentPin: '482916', newPin: '590341' })), 'pin_locked');
    assert.equal((await audits(f.pool, 'pin.failed')).length, 5, 'a locked attempt is refused before it is checked');
    now += 900_000;
    await s.verify({ actorId: 'op-1', pin: '482916' });
    for (let i = 0; i < 5; i += 1) await refusal(s.verify({ actorId: 'op-1', pin: '000001' }));
    await s.reset({ actorId: 'admin-1', userId: 'op-1' });
    await s.set({ actorId: 'op-1', pin: '590341' });
    await s.verify({ actorId: 'op-1', pin: '590341' });
    await f.pool.end();
  });

  pgTest('PIN: the database refuses writes without the audit record, a version jump, a new PIN not at version 1, a malformed hash', async () => {
    const f = await fresh();
    const h = await cheapHash('482916');
    const e1 = await refusal(f.pool.query(`INSERT INTO physical_operator_pins (user_id, pin_hash, set_by, version) VALUES ('op-1', $1, 'op-1', 1)`, [h]));
    assert.equal(dbCode(e1), '23514');
    assert.match((e1 as Error).message, /without a matching pin\.set audit record/);
    await pins(f.pool).set({ actorId: 'op-1', pin: '482916' });
    for (const [sql, values] of [
      [`UPDATE physical_operator_pins SET pin_hash = $1, version = version + 1 WHERE user_id = 'op-1'`, [h]],
      [`DELETE FROM physical_operator_pins WHERE user_id = 'op-1'`, []],
      [`UPDATE physical_operator_pins SET version = version + 2 WHERE user_id = 'op-1'`, []],
      [`UPDATE physical_operator_pins SET user_id = 'op-9', version = version + 1 WHERE user_id = 'op-1'`, []],
      [`UPDATE physical_operator_pins SET pin_hash = '482916', version = version + 1 WHERE user_id = 'op-1'`, []],
      [`TRUNCATE physical_operator_pins`, []],
    ] as const) assert.ok(dbCode(await refusal(f.pool.query(sql, [...values]))) !== undefined, sql);
    const e2 = await refusal(uow(f.pool).run(async (tx) => {
      await tx.query(`INSERT INTO physical_operator_pins (user_id, pin_hash, set_by, version) VALUES ('op-2', $1, 'op-2', 2)`, [h]);
      await tx.audit.append({ actorId: 'op-2', action: 'pin.set', payload: { userId: 'op-2' } });
    }));
    assert.match((e2 as Error).message, /a new PIN starts at version 1/);
    await pins(f.pool).verify({ actorId: 'op-1', pin: '482916' });
    await f.pool.end();
  });

  pgTest('PIN: a change that loses to a concurrent reset changes nothing', async () => {
    const f = await fresh();
    const s = pins(f.pool);
    await s.set({ actorId: 'op-1', pin: '482916' });
    let reset = false;
    // The reset lands after the current PIN was verified and before the new hash is stored.
    const racing = new PinService({ uow: uow(f.pool), db: f.pool, attempts: new MemoryPinAttemptLimiter(), hash: async (p) => {
      if (!reset) {
        reset = true;
        await s.reset({ actorId: 'admin-1', userId: 'op-1' });
      }
      return cheapHash(p);
    } });
    assert.equal(await codeOf(racing.change({ actorId: 'op-1', currentPin: '482916', newPin: '590341' })), 'pin_changed_concurrently');
    assert.equal(await s.isSet('op-1'), false, 'the reset stands');
    await f.pool.end();
  });

  // ------------------------------------------------------------------ settings
  pgTest('settings: defaults before approval; approve and change with versions; conflicts and invalid input refused; audited', async () => {
    const f = await fresh();
    const s = settings(f.pool);
    assert.deepEqual((await s.list()).map((v) => [v.key, v.value, v.approved, v.version]), [
      ['operator_commission_bp', null, false, 0], ['auto_draw_interval_ms', 2000, false, 0],
    ]);
    assert.equal(await s.autoDrawIntervalMs(), 2000);
    const v1 = await s.update({ actorId: 'admin-1', key: 'operator_commission_bp', value: 2000, expectedVersion: 0 });
    assert.deepEqual([v1.value, v1.approved, v1.version, v1.updatedBy], [2000, true, 1, 'admin-1']);
    assert.equal(await codeOf(s.update({ actorId: 'admin-2', key: 'operator_commission_bp', value: 2500, expectedVersion: 0 })), 'version_conflict');
    const v2 = await s.update({ actorId: 'admin-2', key: 'operator_commission_bp', value: 2500, expectedVersion: 1 });
    assert.deepEqual([v2.value, v2.version], [2500, 2]);
    await s.update({ actorId: 'admin-1', key: 'auto_draw_interval_ms', value: 6000, expectedVersion: 0 });
    assert.equal(await s.autoDrawIntervalMs(), 6000);
    const bad: Array<[unknown, unknown, unknown, string]> = [
      ['price', 1, 0, 'key'], ['operator_commission_bp', 5001, 2, 'value'], ['operator_commission_bp', 1.5, 2, 'value'],
      ['auto_draw_interval_ms', 999, 1, 'value'], ['operator_commission_bp', 100, -1, 'expectedVersion'], ['operator_commission_bp', 100, '2', 'expectedVersion'],
    ];
    for (const [key, value, expectedVersion, field] of bad) {
      const e = await refusal(s.update({ actorId: 'admin-1', key, value, expectedVersion }));
      assert.ok(e instanceof SettingInputError && e.field === field, `${String(key)} ${String(value)}`);
    }
    assert.ok((await refusal(s.update({ actorId: 'bad actor', key: 'auto_draw_interval_ms', value: 2000, expectedVersion: 1 }))) instanceof SettingsServiceError);
    assert.deepEqual(await audits(f.pool, 'settings.'), [
      ['settings.changed', 'admin-1', { setting: 'operator_commission_bp', from: null, to: 2000, version: 1 }],
      ['settings.changed', 'admin-2', { setting: 'operator_commission_bp', from: 2000, to: 2500, version: 2 }],
      ['settings.changed', 'admin-1', { setting: 'auto_draw_interval_ms', from: null, to: 6000, version: 1 }],
    ]);
    assert.equal((await verifyChain(f.pool)).ok, true);
    await f.pool.end();
  });

  pgTest('settings: the 0006 CHECK accepts exactly the ranges of src/domain/settings.ts; raw writes, deletes and version jumps refused', async () => {
    const f = await fresh();
    const write = (key: string, value: number) => uow(f.pool).run(async (tx) => {
      await tx.query(`INSERT INTO physical_settings (key, value, version, updated_by) VALUES ($1, $2, 1, 'admin-1')`, [key, value]);
      await tx.audit.append({ actorId: 'admin-1', action: 'settings.changed', payload: { setting: key } });
      throw new Error('rollback on purpose');
    });
    for (const key of SETTING_KEYS) {
      const { min, max } = SETTING_RULES[key];
      for (const ok of [min, max]) assert.match(((await refusal(write(key, ok))) as Error).message, /on purpose/, `${key} ${ok} accepted`);
      for (const no of [min - 1, max + 1]) assert.equal(dbCode(await refusal(write(key, no))), '23514', `${key} ${no} refused`);
    }
    assert.equal(dbCode(await refusal(write('price', 1000))), '23514', 'an unknown key is refused');
    assert.equal(dbCode(await refusal(f.pool.query(`INSERT INTO physical_settings (key, value, version, updated_by) VALUES ('auto_draw_interval_ms', 2000, 1, 'admin-1')`))), '23514');
    await settings(f.pool).update({ actorId: 'admin-1', key: 'auto_draw_interval_ms', value: 5000, expectedVersion: 0 }); // not the default
    for (const sql of [
      `UPDATE physical_settings SET value = 3000, version = version + 1`,
      `UPDATE physical_settings SET version = version + 2`,
      `DELETE FROM physical_settings`,
      `TRUNCATE physical_settings`,
    ]) assert.ok(dbCode(await refusal(f.pool.query(sql))) !== undefined, sql);
    assert.equal(await settings(f.pool).autoDrawIntervalMs(), 5000);
    await f.pool.end();
  });

  pgTest('settings feed RoundService: no approved commission refuses creation; the approved value is snapshotted', async () => {
    const f = await freshWithDeck();
    const s = settings(f.pool);
    const rounds = new RoundService({ entitlement: ENTITLED, uow: uow(f.pool), db: f.pool, commission: s.commissionSource() });
    assert.ok((await refusal(rounds.create({ actorId: 'op-1', drawMode: 'auto' }))) instanceof RoundCommissionError);
    await s.update({ actorId: 'admin-1', key: 'operator_commission_bp', value: 1800, expectedVersion: 0 });
    const r = await rounds.create({ actorId: 'op-1', drawMode: 'auto' });
    assert.deepEqual([r.operatorBp, r.winnersBp], [1800, 8200]);
    await s.update({ actorId: 'admin-1', key: 'operator_commission_bp', value: 2400, expectedVersion: 1 });
    assert.deepEqual([(await rounds.get(r.id))?.operatorBp], [1800], 'a later change never alters an existing round');
    await f.pool.end();
  });

  pgTest('settings: a commission change waits for a round creation reading it FOR SHARE, so the round gets the value it read', async () => {
    const f = await freshWithDeck(4);
    const s = settings(f.pool);
    await s.update({ actorId: 'admin-1', key: 'operator_commission_bp', value: 1000, expectedVersion: 0 });
    let releaseCreate!: () => void;
    const held = new Promise<void>((r) => (releaseCreate = r));
    let readIt!: () => void;
    const hasRead = new Promise<void>((r) => (readIt = r));
    const base = s.commissionSource();
    const rounds = new RoundService({ entitlement: ENTITLED, uow: uow(f.pool), db: f.pool, commission: { approvedOperatorBp: async (q) => {
      const v = await base.approvedOperatorBp(q);
      readIt();
      await held; // keep the creation transaction open with the FOR SHARE lock held
      return v;
    } } });
    const creating = rounds.create({ actorId: 'op-1', drawMode: 'auto' });
    await hasRead;
    let changed = false;
    const changing = s.update({ actorId: 'admin-1', key: 'operator_commission_bp', value: 3000, expectedVersion: 1 }).then((v) => {
      changed = true;
      return v;
    });
    await new Promise((r) => setTimeout(r, 300));
    assert.equal(changed, false, 'the change waits for the creation');
    releaseCreate();
    const r = await creating;
    assert.equal((await changing).value, 3000);
    assert.equal(r.operatorBp, 1000, 'the round has the value it read');
    await f.pool.end();
  });
});
