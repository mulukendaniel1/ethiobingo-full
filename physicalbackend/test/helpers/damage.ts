// TEST ONLY. Switches named triggers off inside ONE disposable test schema so a test can build a history the guards would refuse.
// Rules (D6):
//  - the schema must be a TestDb throw-away schema (pt_ + 12 hex), and the connection's current_schema() must be that schema;
//  - only the named triggers are switched off, each one schema-qualified, and each must exist in that schema (never ALL or USER);
//  - every trigger is switched on again in `finally`, also when the callback throws, and is checked to be on afterwards;
//  - unique indexes and constraints are never touched;
//  - TestDb.close() drops the schema in the end anyway.
import type { SqlClient, SqlPool } from '../../src/db/pgTypes.ts';

const SCHEMA_RE = /^pt_[0-9a-f]{12}$/;
const NAME_RE = /^physical_[a-z0-9_]{1,55}$/;

export type TriggerRef = readonly [table: string, trigger: string];

export class DamageRefusedError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'DamageRefusedError';
  }
}

export async function withTriggersDisabled<T>(
  target: { readonly schema: string; readonly pool: SqlPool },
  triggers: readonly TriggerRef[],
  fn: (c: SqlClient) => Promise<T>,
): Promise<T> {
  const { schema } = target;
  if (!SCHEMA_RE.test(schema)) throw new DamageRefusedError(`not a disposable test schema: ${JSON.stringify(schema)}`);
  if (triggers.length === 0) throw new DamageRefusedError('name at least one trigger');
  for (const [table, trigger] of triggers) {
    if (!NAME_RE.test(table) || !NAME_RE.test(trigger)) throw new DamageRefusedError(`bad table or trigger name: ${table}.${trigger}`);
  }
  const c = await target.pool.connect();
  let broken = false;
  try {
    const cur = (await c.query('SELECT current_schema() AS s')).rows[0]?.['s'];
    if (cur !== schema) throw new DamageRefusedError(`the connection works in ${String(cur)}, not in ${schema}`);
    for (const [table, trigger] of triggers) {
      const found = await c.query(
        `SELECT 1 FROM pg_trigger t JOIN pg_class r ON r.oid = t.tgrelid JOIN pg_namespace n ON n.oid = r.relnamespace
          WHERE n.nspname = $1 AND r.relname = $2 AND t.tgname = $3 AND NOT t.tgisinternal`,
        [schema, table, trigger],
      );
      if (found.rows.length !== 1) throw new DamageRefusedError(`no trigger ${trigger} on ${schema}.${table}`);
    }
    const off: TriggerRef[] = [];
    try {
      for (const [table, trigger] of triggers) {
        await c.query(`ALTER TABLE ${schema}.${table} DISABLE TRIGGER ${trigger}`);
        off.push([table, trigger]);
      }
      return await fn(c);
    } finally {
      // Roll back whatever the callback left open, then switch every trigger on again, each on its own.
      await c.query('ROLLBACK').catch(() => undefined);
      const failures: string[] = [];
      for (const [table, trigger] of off) {
        try {
          await c.query(`ALTER TABLE ${schema}.${table} ENABLE TRIGGER ${trigger}`);
          const on = (await c.query(
            `SELECT t.tgenabled AS e FROM pg_trigger t JOIN pg_class r ON r.oid = t.tgrelid JOIN pg_namespace n ON n.oid = r.relnamespace
              WHERE n.nspname = $1 AND r.relname = $2 AND t.tgname = $3`,
            [schema, table, trigger],
          )).rows[0]?.['e'];
          if (on !== 'O') failures.push(`${table}.${trigger} is ${String(on)}`);
        } catch (err) {
          failures.push(`${table}.${trigger}: ${err instanceof Error ? err.message : String(err)}`);
        }
      }
      if (failures.length > 0) {
        broken = true;
        // eslint-disable-next-line no-unsafe-finally
        throw new DamageRefusedError(`triggers could not be switched on again: ${failures.join('; ')}`);
      }
    }
  } finally {
    c.release(broken);
  }
}

// Which of the given triggers are switched on ('O') in the schema, for the cleanup tests.
export async function triggerStates(pool: SqlPool, schema: string, triggers: readonly TriggerRef[]): Promise<string[]> {
  const out: string[] = [];
  for (const [table, trigger] of triggers) {
    const r = await pool.query(
      `SELECT t.tgenabled AS e FROM pg_trigger t JOIN pg_class c ON c.oid = t.tgrelid JOIN pg_namespace n ON n.oid = c.relnamespace
        WHERE n.nspname = $1 AND c.relname = $2 AND t.tgname = $3`,
      [schema, table, trigger],
    );
    out.push(String(r.rows[0]?.['e'] ?? 'missing'));
  }
  return out;
}
