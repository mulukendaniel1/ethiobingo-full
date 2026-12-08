// Stage S3e-4: the operator routes added to test/fakeBackend.js (S3d-1, frozen) through its `over` table, on top of
// test/fakeSettingsBackend.js (S3e-2, frozen: the Settings tab's routes and, under it, the PIN routes of fakeAccessBackend.js),
// without changing any of them. They run the backend's own code, imported read-only: the real route handlers (routes/access.ts
// createAccessHandlers: operatorList, operatorAdd, operatorRemove and pinReset, with their order of checks: access with the
// fresh online check, the body with only its allowed fields, the user id, the PIN, the work), the real requireAccess and
// confirmPin (http/access.ts, permissions.ts), the real OperatorService (services/operatorService.ts: the role from the
// allowlist read on every request, the id checks, already_operator and not_operator, the audit records), the real PinService
// of fakeAccessBackend (verify and reset: attempt limiter, hashing, pin_not_set) and errors.ts for every answer.
// Only these stand in: the table physical_operators (the four statements of db/operatorRepository.ts, answered from memory,
// inside a transaction that is undone when it throws, and that refuses the COMMIT of an addition or a removal without its
// audit record from the same transaction and actor, as migration 0006 does), the authenticator (the account a token was
// issued to, fixed when that token first reads GET /session; main admin when the session says so) and one fault: clearDown,
// a Redis failure in PinService.reset's last step (attempts.clear, after the commit), answered as the real code answers it
// (PinAttemptsUnavailableError: 503 pin_check_unavailable) once the real reset has run.
//   GET /operators, POST /operators, POST /operators/<id>/remove, POST /operators/<id>/pin-reset
// fakeBackend keys a request by its literal path, so the two routes with an id are found through a lookup behind `over`.
// Test controls: freshDown (the fresh online check cannot be done: 503 without a code), clearDown, addElsewhere and
// removeElsewhere (another main admin, through the real service), demote (the operator routes' authenticator no longer says
// the account is a main admin), active (the allowlist now), operatorAudit, and the controls of fakeSettingsBackend and
// fakeAccessBackend.
import { withSettings } from './fakeSettingsBackend.js';

const BACKEND = new URL('../../../physicalbackend/src/', import.meta.url);
const load = (p) => import(new URL(p, BACKEND).href);
const { createAccessHandlers } = await load('routes/access.ts');
const { OperatorService } = await load('services/operatorService.ts');
const { PinAttemptsUnavailableError } = await load('lib/pinAttempts.ts');

const QUIET_LOG = { error() {} };

/** physical_operators in memory: exactly the statements of db/operatorRepository.ts. */
function operatorTable(clock) {
  let rows = []; // { id, user_id, added_by, added_at, removed_by, removed_at }
  let seq = 0;
  const active = (u) => rows.find((r) => r.user_id === u && r.removed_at === null);
  const query = async (text, values = []) => {
    const sql = text.replace(/\s+/g, ' ').trim();
    if (sql === 'SELECT 1 FROM physical_operators WHERE user_id = $1 AND removed_at IS NULL') return { rows: active(values[0]) ? [{ '?column?': 1 }] : [] };
    if (sql === 'SELECT user_id, added_by, added_at FROM physical_operators WHERE removed_at IS NULL ORDER BY added_at, id') {
      const live = rows.filter((r) => r.removed_at === null).sort((a, b) => a.added_at - b.added_at || a.id - b.id);
      return { rows: live.map((r) => ({ user_id: r.user_id, added_by: r.added_by, added_at: new Date(r.added_at) })) };
    }
    if (sql === 'INSERT INTO physical_operators (user_id, added_by) VALUES ($1, $2) ON CONFLICT (user_id) WHERE removed_at IS NULL DO NOTHING RETURNING id') {
      if (active(values[0])) return { rows: [] };
      seq += 1;
      rows.push({ id: seq, user_id: values[0], added_by: values[1], added_at: clock(), removed_by: null, removed_at: null, op: 'INSERT' });
      return { rows: [{ id: seq }] };
    }
    if (sql === 'UPDATE physical_operators SET removed_by = $2, removed_at = now() WHERE user_id = $1 AND removed_at IS NULL RETURNING id') {
      const r = active(values[0]);
      if (!r) return { rows: [] };
      Object.assign(r, { removed_by: values[1], removed_at: clock(), op: 'UPDATE' });
      return { rows: [{ id: r.id }] };
    }
    throw new Error(`fake operator table: unexpected statement ${sql}`);
  };
  return {
    db: { query },
    snapshot: () => ({ rows: rows.map((r) => ({ ...r, op: null })), seq }),
    restore: (s) => { rows = s.rows; seq = s.seq; },
    changed: () => rows.filter((r) => r.op !== null),
    settle: () => { for (const r of rows) r.op = null; },
    active: () => rows.filter((r) => r.removed_at === null).map((r) => r.user_id),
  };
}

/**
 * @param {ReturnType<typeof import('./fakeBackend.js').fakeBackend>} be
 * @param {{ pinSetFor?: string[], operators?: string[], commissionBp?: number, intervalMs?: number }} [opts]
 */
export async function withOperators(be, opts = {}) {
  const sb = await withSettings(be, { pinSetFor: opts.pinSetFor ?? [], commissionBp: opts.commissionBp ?? 1500, intervalMs: opts.intervalMs ?? 5000 });
  let nowMs = Date.UTC(2026, 10, 20, 8, 0, 0);
  const table = operatorTable(() => (nowMs += 1000));
  const audit = [];
  const control = Object.assign(sb.control, { clearDown: false }); // one control object for all the fakes
  const uow = {
    async run(fn) {
      const before = table.snapshot();
      const records = [];
      const tx = { query: table.db.query, audit: { append: async (e) => { records.push(e); return e; } } };
      try {
        const r = await fn(tx);
        // migration 0006 physical_operators_commit_check: each addition or removal needs its record, same actor, same userId
        for (const row of table.changed()) {
          const action = row.op === 'INSERT' ? 'operator.added' : 'operator.removed';
          const actor = row.op === 'INSERT' ? row.added_by : row.removed_by;
          if (!records.some((a) => a.action === action && a.actorId === actor && a.payload?.userId === row.user_id)) throw new Error(`physical_operators: ${row.op.toLowerCase()} without a matching ${action} audit record`);
        }
        table.settle();
        audit.push(...records); // committed with its audit records, or not at all
        return r;
      } catch (err) {
        table.restore(before);
        throw err;
      }
    },
  };
  const operators = new OperatorService({ uow, db: table.db });
  // The real PinService; only the reset's last step can be made to fail as Redis would, after the real reset has run.
  const pins = {
    isSet: (u) => sb.pins.isSet(u),
    verify: (cmd) => sb.pins.verify(cmd),
    async reset(cmd) {
      await sb.pins.reset(cmd);
      if (control.clearDown) throw new PinAttemptsUnavailableError();
    },
  };

  // The account a token was issued to: fixed when that token first reads GET /session, as the guard's identity would be.
  const identities = new Map();
  const current = () => ({ userId: be.state.session.userId, role: be.state.session.role });
  const settingsSession = be.over['GET /session'];
  be.over['GET /session'] = (c) => {
    if (!identities.has(c.auth)) identities.set(c.auth, current());
    return settingsSession(c);
  };
  const who = (request) => identities.get(request.headers.get('authorization')) ?? current();
  const demoted = new Set(); // accounts no longer main admin upstream: the role is then the allowlist's, as resolveRole decides
  const auth = {
    async authenticate(request, o = {}) {
      if (o.fresh === true && control.freshDown) return { ok: false, kind: 'unavailable', reason: 'timeout' };
      const id = who(request);
      return { ok: true, identity: { userId: id.userId, isMainAdmin: id.role === 'main_admin' && !demoted.has(id.userId) }, source: o.fresh === true ? 'upstream' : 'cache' };
    },
  };
  const settings = { list: async () => { throw new Error('fake operator backend: settings are fakeSettingsBackend routes'); }, update: async () => { throw new Error('unused'); } };
  const h = createAccessHandlers({ auth, operators, pins, settings, logger: QUIET_LOG });
  const request = (c, method) => new Request(`http://fake${c.path}`, {
    method,
    headers: { authorization: c.auth ?? '', ...(method === 'GET' ? {} : { 'content-type': 'application/json' }) },
    ...(method === 'GET' ? {} : { body: JSON.stringify(c.body ?? {}) }),
  });

  be.over['GET /operators'] = (c) => h.operatorList(request(c, 'GET'));
  be.over['POST /operators'] = (c) => h.operatorAdd(request(c, 'POST'));
  // POST /operators/<id>/remove and /pin-reset: the id is the decoded path segment, as Elysia hands it to the route.
  const BY_ID = /^POST \/operators\/([^/]+)\/(remove|pin-reset)$/;
  Object.setPrototypeOf(be.over, new Proxy({}, {
    get(_t, key) {
      const m = typeof key === 'string' ? BY_ID.exec(key) : null;
      if (m === null) return Reflect.get(Object.prototype, key);
      const userId = decodeURIComponent(m[1]);
      return (c) => (m[2] === 'remove' ? h.operatorRemove(request(c, 'POST'), { userId }) : h.pinReset(request(c, 'POST'), { userId }));
    },
  }));

  for (const u of opts.operators ?? ['u1']) await operators.add({ actorId: 'u_main_admin', userId: u });
  audit.length = 0;
  sb.audit.length = 0;

  return {
    ...sb,
    control,
    operators,
    operatorAudit: audit,
    active: () => table.active(),
    /** Another main admin adds or removes meanwhile, through the real service. */
    addElsewhere: (userId, by = 'u_other_admin') => operators.add({ actorId: by, userId }),
    removeElsewhere: (userId, by = 'u_other_admin') => operators.remove({ actorId: by, userId }),
    /** The account is no longer a main admin meanwhile (the operator routes only; GET /session is fakeSettingsBackend's). */
    demote: (userId) => { demoted.add(userId); },
  };
}
