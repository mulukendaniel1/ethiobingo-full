// Stage S3e-2: the settings routes added to test/fakeBackend.js (S3d-1, frozen) through its `over` table, on top of
// test/fakeAccessBackend.js (S3e-1, frozen), without changing either. They run the backend's own code, imported read-only: the
// real route handlers (routes/access.ts createAccessHandlers: settingsList and settingsUpdate, with their order of checks:
// access with the fresh online check, the body with only its allowed fields, the key, the PIN, the work), the real
// requireAccess and confirmPin (http/access.ts, permissions.ts), the real PinService of fakeAccessBackend (attempt limiter,
// hashing), the real SettingsService (services/settingsService.ts: key and value checks, expectedVersion, the audit record)
// and errors.ts for every answer. Only three things stand in: the table physical_settings (the four statements of
// db/settingsRepository.ts, answered from memory, inside a transaction that is undone when it throws), the authenticator (the
// account a token was issued to, fixed when that token first reads GET /session) and the allowlist (that account's role).
//   GET /settings, PATCH /settings/operator_commission_bp, PATCH /settings/auto_draw_interval_ms
// Test controls: freshDown (the fresh online check cannot be done: 503 without a code), setElsewhere (another main admin
// changes a setting), audit (the settings records written), row (a stored setting), and the controls of fakeAccessBackend.
import { withAccess } from './fakeAccessBackend.js';

const BACKEND = new URL('../../../physicalbackend/src/', import.meta.url);
const load = (p) => import(new URL(p, BACKEND).href);
const { createAccessHandlers } = await load('routes/access.ts');
const { SettingsService } = await load('services/settingsService.ts');

const QUIET_LOG = { error() {} };
export const SETTING_KEYS = Object.freeze(['operator_commission_bp', 'auto_draw_interval_ms']);

/** physical_settings in memory: exactly the statements of db/settingsRepository.ts. */
function settingsTable(clock) {
  let rows = new Map(); // key -> { key, value, version, updated_by, updated_at }
  const COLS = 'key, value, version, updated_by, updated_at';
  const out = (r) => ({ ...r, updated_at: new Date(r.updated_at) });
  const query = async (text, values = []) => {
    const sql = text.replace(/\s+/g, ' ').trim();
    if (sql === `SELECT ${COLS} FROM physical_settings ORDER BY key`) return { rows: [...rows.values()].sort((a, b) => (a.key < b.key ? -1 : 1)).map(out) };
    if (new RegExp(`^SELECT ${COLS} FROM physical_settings WHERE key = \\$1( FOR SHARE| FOR UPDATE)?$`).test(sql)) {
      const r = rows.get(values[0]);
      return { rows: r === undefined ? [] : [out(r)] };
    }
    if (sql === `INSERT INTO physical_settings (key, value, version, updated_by) VALUES ($1, $2, 1, $3) ON CONFLICT (key) DO NOTHING RETURNING ${COLS}`) {
      if (rows.has(values[0])) return { rows: [] };
      const r = { key: values[0], value: values[1], version: 1, updated_by: values[2], updated_at: clock() };
      rows.set(values[0], r);
      return { rows: [out(r)] };
    }
    if (sql === `UPDATE physical_settings SET value = $2, version = version + 1, updated_by = $3, updated_at = now() WHERE key = $1 AND version = $4 RETURNING ${COLS}`) {
      const r = rows.get(values[0]);
      if (r === undefined || r.version !== values[3]) return { rows: [] };
      const next = { ...r, value: values[1], version: r.version + 1, updated_by: values[2], updated_at: clock() };
      rows.set(values[0], next);
      return { rows: [out(next)] };
    }
    throw new Error(`fake settings table: unexpected statement ${sql}`);
  };
  return {
    db: { query },
    get: (key) => (rows.has(key) ? { ...rows.get(key) } : null),
    snapshot: () => new Map([...rows].map(([k, v]) => [k, { ...v }])),
    restore: (m) => { rows = m; },
  };
}

/**
 * @param {ReturnType<typeof import('./fakeBackend.js').fakeBackend>} be
 * @param {{ pinSetFor?: string[], commissionBp?: number, intervalMs?: number }} [opts]
 */
export async function withSettings(be, opts = {}) {
  const ab = await withAccess(be, { pinSetFor: opts.pinSetFor ?? [] });
  let nowMs = Date.UTC(2026, 10, 20, 9, 0, 0);
  const table = settingsTable(() => nowMs);
  const audit = [];
  const control = Object.assign(ab.control, { freshDown: false }); // one control object: fakeAccessBackend's and these
  const uow = {
    async run(fn) {
      const before = table.snapshot();
      const records = [];
      const tx = { query: table.db.query, audit: { append: async (e) => { records.push(e); return e; } } };
      try {
        const r = await fn(tx);
        audit.push(...records); // committed with its audit records, or not at all
        return r;
      } catch (err) {
        table.restore(before);
        throw err;
      }
    },
  };
  const settings = new SettingsService({ uow, db: table.db });

  // The account a token was issued to: fixed when that token first reads GET /session, as the guard's identity would be.
  const identities = new Map();
  const current = () => ({ userId: be.state.session.userId, role: be.state.session.role });
  const accessSession = be.over['GET /session'];
  be.over['GET /session'] = (c) => {
    if (!identities.has(c.auth)) identities.set(c.auth, current());
    return accessSession(c);
  };
  const who = (request) => identities.get(request.headers.get('authorization')) ?? current();
  const auth = {
    async authenticate(request, o = {}) {
      if (o.fresh === true && control.freshDown) return { ok: false, kind: 'unavailable', reason: 'timeout' };
      const id = who(request);
      return { ok: true, identity: { userId: id.userId, isMainAdmin: id.role === 'main_admin' }, source: o.fresh === true ? 'upstream' : 'cache' };
    },
  };
  const operators = {
    async roleFor(identity) {
      if (ab.control.notOperator) return null;
      return [...identities.values(), current()].find((x) => x.userId === identity.userId)?.role ?? null;
    },
  };
  const h = createAccessHandlers({ auth, operators, pins: ab.pins, settings, logger: QUIET_LOG });
  const request = (c, method) => new Request(`http://fake${c.path}`, {
    method,
    headers: { authorization: c.auth ?? '', ...(method === 'GET' ? {} : { 'content-type': 'application/json' }) },
    ...(method === 'GET' ? {} : { body: JSON.stringify(c.body ?? {}) }),
  });

  be.over['GET /settings'] = (c) => h.settingsList(request(c, 'GET'));
  for (const key of SETTING_KEYS) be.over[`PATCH /settings/${key}`] = (c) => h.settingsUpdate(request(c, 'PATCH'), { key });

  if (opts.commissionBp !== undefined) await settings.update({ actorId: 'u_main_admin', key: 'operator_commission_bp', value: opts.commissionBp, expectedVersion: 0 });
  if (opts.intervalMs !== undefined) await settings.update({ actorId: 'u_main_admin', key: 'auto_draw_interval_ms', value: opts.intervalMs, expectedVersion: 0 });
  audit.length = 0;

  return {
    ...ab,
    control,
    settingsAudit: audit,
    settings,
    row: (key) => table.get(key),
    /** Another main admin changes a setting meanwhile (SettingsService.update with the version it saw). */
    async setElsewhere(key, value, by = 'u_other_admin') {
      const r = table.get(key);
      return settings.update({ actorId: by, key, value, expectedVersion: r?.version ?? 0 });
    },
    advanceClock: (ms) => { nowMs += ms; },
  };
}
