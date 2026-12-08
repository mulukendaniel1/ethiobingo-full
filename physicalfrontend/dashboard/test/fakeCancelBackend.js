// Stage S3e-3: the round cancel route added to test/fakeBackend.js (S3d-1, frozen) through its `over` table, on top of
// test/fakeAccessBackend.js (S3e-1, frozen), without changing either. It runs the backend's own code, imported read-only: the
// real route handler (routes/rounds.ts createRoundHandlers: cancel, with its order of checks: access 'dashboard.view', the
// round id, the round read, access 'round.cancel' on that state with the fresh online check, the body with only its allowed
// fields, the PIN, the work; and get for GET /rounds/:id), the real requireAccess and confirmPin (http/access.ts,
// permissions.ts), the real PinService of fakeAccessBackend (attempt limiter, hashing), the real RoundService
// (services/roundService.ts: the reason check, the permission decided again on the locked row, nextState, the transition and
// the audit record) and errors.ts for every answer. Only three things stand in: the round store (the RoundStore interface of
// db/roundRepository.ts over the fake's own rounds, inside a transaction that is undone when it throws), the authenticator
// (the account a token was issued to, fixed when that token first reads GET /session) and the allowlist (that account's role).
// A committed cancel is sent on the open event streams from its real audit record (mapAuditRow + formatSseEvent), so the
// event carries what the backend's would: no reason.
//   POST /rounds/:id/cancel, GET /rounds/:id
// Test controls: freshDown (the fresh online check cannot be done: 503 without a code), onLock (runs once when the cancel locks
// the round row, after the route's own check: a change made in between), cancelElsewhere (another account cancels),
// startElsewhere (another operator starts the round), transitions and roundAudit (what the cancels wrote), and the controls of
// fakeAccessBackend.
import { AT } from './fakeBackend.js';
import { withAccess } from './fakeAccessBackend.js';

const BACKEND = new URL('../../../physicalbackend/src/', import.meta.url);
const load = (p) => import(new URL(p, BACKEND).href);
const { createRoundHandlers } = await load('routes/rounds.ts');
const { RoundService } = await load('services/roundService.ts');
const { mapAuditRow } = await load('realtime/auditEvents.ts');
const { formatSseEvent } = await load('realtime/events.ts');

const QUIET_LOG = { error() {} };

/**
 * @param {ReturnType<typeof import('./fakeBackend.js').fakeBackend>} be
 * @param {{ pinSetFor?: string[] }} [opts]
 */
export async function withCancel(be, opts = {}) {
  const ab = await withAccess(be, { pinSetFor: opts.pinSetFor ?? [] });
  const control = Object.assign(ab.control, { freshDown: false, onLock: null }); // one control object: fakeAccessBackend's and these
  const transitions = [];
  const audit = [];

  // RoundStore (db/roundRepository.ts) over the fake's rounds: only what a cancel and a read use.
  const view = (r) => (r === undefined ? null : { ...r });
  let pending = null; // the transaction's transitions, kept until it commits
  let undo = null; // the rows the transaction changed, as they were: a rollback undoes only its own writes
  const store = {
    findById: async (id) => view(be.state.rounds.get(id)),
    async lockById(id) {
      const hook = control.onLock;
      control.onLock = null;
      if (hook) await hook(id);
      return view(be.state.rounds.get(id));
    },
    async applyChange(ch) {
      const r = be.state.rounds.get(ch.id);
      if (r === undefined || r.state !== ch.fromState || r.version !== ch.fromVersion) throw new Error('fake round store: the row changed under its lock');
      undo.push(r);
      be.state.rounds.set(ch.id, {
        ...r,
        state: ch.toState,
        version: r.version + 1,
        ...(ch.setStarted ? { startedAt: AT } : {}),
        ...(ch.setEnded ? { endedAt: AT } : {}),
        cancelReason: ch.cancelReason,
      });
    },
    insertTransition: async (t) => { pending.push({ ...t }); },
    findLive: async () => { throw new Error('fake round store: findLive is not used by a cancel'); },
    list: async () => { throw new Error('fake round store: list is not used by a cancel'); },
    insertRound: async () => { throw new Error('fake round store: insertRound is not used by a cancel'); },
    listTransitions: async () => { throw new Error('fake round store: listTransitions is not used by a cancel'); },
  };
  const emit = (record) => {
    be.state.seq += 1;
    const r = be.state.rounds.get(record.roundId);
    const m = mapAuditRow({ seq: be.state.seq, at: AT, action: record.action, roundId: record.roundId, payload: JSON.stringify(record.payload), drawMode: r.drawMode, drawnCount: be.drawsOf(r.id).length, soldCount: be.state.soldCount });
    if (!m.ok) throw new Error(`fake cancel backend: event not mapped: ${m.why}`);
    const wire = formatSseEvent(m.event);
    for (const s of be.streams) s.push(wire);
  };
  const uow = {
    async run(fn) {
      const records = [];
      pending = [];
      undo = [];
      const tx = { query: async () => { throw new Error('fake cancel backend: no SQL'); }, audit: { append: async (e) => { records.push(e); return e; } } };
      try {
        const r = await fn(tx);
        transitions.push(...pending); // committed with its transition and audit record, or not at all
        audit.push(...records);
        for (const rec of records) emit(rec);
        return r;
      } catch (err) {
        for (const r of undo.reverse()) be.state.rounds.set(r.id, r);
        throw err;
      } finally {
        pending = null;
        undo = null;
      }
    },
  };
  const unused = { async approvedOperatorBp() { throw new Error('fake cancel backend: no create'); } };
  const rounds = new RoundService({ uow, db: { query: async () => { throw new Error('fake cancel backend: no SQL'); } }, commission: unused, sales: { async countActiveSales() { return be.state.soldCount; } }, store: () => store, refunds: () => ({ salesForRefund: async () => [], insertRefund: async () => { throw new Error('fake cancel backend: no sale rows to refund'); } }) }); // W2: a cancel refunds every sale; this fake keeps no sale rows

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
  const draws = { history: async () => [], drawNext: async () => { throw new Error('fake cancel backend: no draw'); } };
  const h = createRoundHandlers({ auth, operators, pins: ab.pins, rounds, draws, logger: QUIET_LOG });
  const request = (c, method) => new Request(`http://fake${c.path}`, {
    method,
    headers: { authorization: c.auth ?? '', ...(method === 'GET' ? {} : { 'content-type': 'application/json' }) },
    ...(method === 'GET' ? {} : { body: JSON.stringify(c.body ?? {}) }),
  });

  be.over['POST /rounds/:id/cancel'] = (c) => h.cancel(request(c, 'POST'), { roundId: c.id });
  be.over['GET /rounds/:id'] = (c) => h.get(request(c, 'GET'), { roundId: c.id });

  return {
    ...ab,
    control,
    rounds,
    transitions,
    roundAudit: audit,
    /** Another account cancels the round meanwhile, through the real service. */
    cancelElsewhere: (roundId, reason = 'cancelled at the other desk', by = 'u_main_admin') => rounds.cancel({ roundId, actorId: by, role: 'main_admin', reason }),
    /** Another operator starts the round meanwhile (selling -> drawing), with its event, as fakeBackend's own start route. */
    startElsewhere: (roundId) => {
      const r = be.state.rounds.get(roundId);
      be.state.rounds.set(roundId, { ...r, state: 'drawing', startedAt: AT, version: r.version + 1 });
      emit({ action: 'round.started', roundId, payload: { command: 'start', from: r.state, to: 'drawing', version: r.version + 1 } });
    },
  };
}
