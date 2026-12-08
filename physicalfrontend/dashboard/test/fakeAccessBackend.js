// Stage S3e-1: the PIN routes added to test/fakeBackend.js (S3d-1, frozen) through its `over` table, without changing it.
// They run the backend's own code, imported read-only: the real PinService (services/pinService.ts: its order of checks, its
// errors, its audit records), the real attempt limiter (lib/pinAttempts.ts MemoryPinAttemptLimiter, with a clock the test
// moves), the real scrypt hashing (lib/pinHash.ts, with cheaper parameters, as PinServiceOptions.hash allows for tests), the
// real body check (http/request.ts readJsonObject) and errors.ts for every answer. Only two things stand in: the table
// physical_operator_pins (the five statements of db/pinRepository.ts, answered from memory, inside a transaction that is
// undone when it throws) and the caller (the account a token was issued to, fixed when that token first reads GET /session;
// routes/access.ts runs requireAccess 'dashboard.view' first, which any operator passes).
//   GET /pin, POST /pin, POST /pin/change; GET /session answers pinSet from the same table.
// Test controls: limiterDown (the limiter cannot be asked: 503), notOperator (requireAccess refuses: 403 not_operator),
// resetPin (a main admin resets the PIN elsewhere), setElsewhere (the account sets its PIN from another tab), advance (the
// limiter's clock), audit (the audit records written).
import { json } from './fakeBackend.js';

const BACKEND = new URL('../../../physicalbackend/src/', import.meta.url);
const load = (p) => import(new URL(p, BACKEND).href);
const { PinService } = await load('services/pinService.ts');
const { MemoryPinAttemptLimiter, PinAttemptsUnavailableError } = await load('lib/pinAttempts.ts');
const { hashPin } = await load('lib/pinHash.ts');
const { readJsonObject } = await load('http/request.ts');
const { errorResponse, forbidden } = await load('http/errors.ts');
const { actionsFor } = await load('domain/permissions.ts');

const QUIET_LOG = { error() {} };
const CHEAP = { N: 1024, r: 8, p: 1 }; // test parameters: the format and the comparison are the real ones

/** physical_operator_pins in memory: exactly the statements of db/pinRepository.ts. */
function pinTable() {
  let rows = new Map(); // user_id -> { pin_hash, version }
  const query = async (text, values = []) => {
    const sql = text.replace(/\s+/g, ' ').trim();
    const [userId] = values;
    if (sql === 'SELECT 1 FROM physical_operator_pins WHERE user_id = $1') return { rows: rows.has(userId) ? [{ '?column?': 1 }] : [] };
    if (/^SELECT pin_hash, version FROM physical_operator_pins WHERE user_id = \$1( FOR UPDATE)?$/.test(sql)) {
      const r = rows.get(userId);
      return { rows: r === undefined ? [] : [{ pin_hash: r.pin_hash, version: r.version }] };
    }
    if (sql === 'INSERT INTO physical_operator_pins (user_id, pin_hash, set_by, version) VALUES ($1, $2, $3, 1) ON CONFLICT (user_id) DO NOTHING RETURNING version') {
      if (rows.has(userId)) return { rows: [] };
      rows.set(userId, { pin_hash: values[1], version: 1 });
      return { rows: [{ version: 1 }] };
    }
    if (sql === 'UPDATE physical_operator_pins SET pin_hash = $2, set_by = $3, set_at = now(), version = version + 1 WHERE user_id = $1 AND version = $4 RETURNING version') {
      const r = rows.get(userId);
      if (r === undefined || r.version !== values[3]) return { rows: [] };
      rows.set(userId, { pin_hash: values[1], version: r.version + 1 });
      return { rows: [{ version: r.version + 1 }] };
    }
    if (sql === 'DELETE FROM physical_operator_pins WHERE user_id = $1 RETURNING user_id') {
      const had = rows.delete(userId);
      return { rows: had ? [{ user_id: userId }] : [] };
    }
    throw new Error(`fake pin table: unexpected statement ${sql}`);
  };
  return {
    db: { query },
    has: (userId) => rows.has(userId),
    version: (userId) => rows.get(userId)?.version ?? null,
    snapshot: () => new Map([...rows].map(([k, v]) => [k, { ...v }])),
    restore: (m) => { rows = m; },
    delete: (userId) => rows.delete(userId),
  };
}

/**
 * @param {ReturnType<typeof import('./fakeBackend.js').fakeBackend>} be
 * @param {{ pinSetFor?: string[], startMs?: number }} [opts]
 */
export async function withAccess(be, opts = {}) {
  const table = pinTable();
  const audit = [];
  let nowMs = opts.startMs ?? Date.UTC(2026, 10, 20, 9, 0, 0);
  const limiter = new MemoryPinAttemptLimiter({ now: () => nowMs });
  const control = { limiterDown: false, notOperator: false };
  const attempts = {
    begin: (u) => (control.limiterDown ? Promise.reject(new PinAttemptsUnavailableError()) : limiter.begin(u)),
    failed: (u) => (control.limiterDown ? Promise.reject(new PinAttemptsUnavailableError()) : limiter.failed(u)),
    succeeded: (u) => limiter.succeeded(u),
    clear: (u) => limiter.clear(u),
  };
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
  const pins = new PinService({ uow, db: table.db, attempts, hash: (pin) => hashPin(pin, CHEAP) });
  const identities = new Map(); // bearer token -> the account it was issued to, fixed at GET /session (the guard's identity)
  const actor = (c) => identities.get(c.auth) ?? be.state.session.userId;
  for (const u of opts.pinSetFor ?? []) await pins.set({ actorId: u, pin: '271828' });
  audit.length = 0;

  /** routes/access.ts route(): requireAccess, then the body (only the allowed fields), then the work; errors.ts for any throw. */
  const route = (fields, work) => async (c) => {
    try {
      if (control.notOperator) return forbidden('not_operator', 'This account is not a physical bingo operator');
      let body = {};
      if (fields !== null) {
        const request = new Request('http://fake/pin', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(c.body ?? {}) });
        body = await readJsonObject(request, fields);
      }
      return await work(body, c);
    } catch (err) {
      return errorResponse(err, QUIET_LOG);
    }
  };

  be.over['GET /session'] = route(null, async (_b, c) => {
    const s = be.state.session;
    if (!identities.has(c.auth)) identities.set(c.auth, s.userId);
    return json(200, { ...s, actions: actionsFor(s.role), pinSet: await pins.isSet(s.userId) });
  });
  be.over['GET /pin'] = route(null, async (_b, c) => json(200, { set: await pins.isSet(actor(c)) }));
  be.over['POST /pin'] = route(['newPin'], async (body, c) => {
    await pins.set({ actorId: actor(c), pin: body['newPin'] });
    return json(201, { set: true });
  });
  be.over['POST /pin/change'] = route(['currentPin', 'newPin'], async (body, c) => {
    await pins.change({ actorId: actor(c), currentPin: body['currentPin'], newPin: body['newPin'] });
    return json(200, { changed: true });
  });

  return {
    control,
    audit,
    pins,
    isSet: (userId) => table.has(userId),
    version: (userId) => table.version(userId),
    /** A main admin resets this account's PIN elsewhere (PinService.reset: delete, audit, attempts cleared). */
    resetPin: (userId, by = 'u_main_admin') => pins.reset({ actorId: by, userId }),
    /** The account sets its PIN from another tab. */
    setElsewhere: (userId, pin) => pins.set({ actorId: userId, pin }),
    advance: (ms) => { nowMs += ms; },
  };
}
