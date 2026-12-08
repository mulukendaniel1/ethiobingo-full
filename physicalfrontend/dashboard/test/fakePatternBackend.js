// P5-C: the winning pattern routes added to test/fakeBackend.js (S3d-1, frozen) through its `over` table, on top of
// test/fakeAccessBackend.js (S3e-1, frozen), without changing either. It runs the backend's own code, imported read-only: the
// real route handlers (routes/patterns.ts createPatternHandlers: access first, the body with only its allowed fields, the
// inputs before the PIN, then the PIN), the real requireAccess and confirmPin (http/access.ts, permissions.ts: the save is the
// main admin's, with the fresh online check), the real PinService of fakeAccessBackend, the real PatternService
// (services/patternService.ts: the checks, the order lock -> repeat -> patterns_locked -> version_conflict -> insert, the audit
// record) and errors.ts for every answer. Only three things stand in: the pattern rows and the round rows (the PatternStore and
// RoundStore interfaces over the fake's own data, inside a transaction that is undone when it throws), the authenticator (the
// account a token was issued to, fixed when that token first reads GET /session) and the allowlist (that account's role).
// A committed save is sent on the open event streams from its real audit record (mapAuditRow + formatSseEvent), so the event
// carries what the backend's would: { roundId, revision } only.
//   GET /patterns, GET /rounds/:id/patterns, POST /rounds/:id/patterns
//   POST /rounds/:id/start  fakeBackend's own start, refused first with the backend's RoundPatternsNotSetError when the round has
//                           no selection (RoundService.start, P5-C)
// Test controls: saveElsewhere (another main admin saves through the real service), revisions and patternAudit (what the saves
// wrote), freshDown, and the controls of fakeAccessBackend.
import { AT, json } from './fakeBackend.js';
import { withAccess } from './fakeAccessBackend.js';

const BACKEND = new URL('../../../physicalbackend/src/', import.meta.url);
const load = (p) => import(new URL(p, BACKEND).href);
const { createPatternHandlers } = await load('routes/patterns.ts');
const { PatternService } = await load('services/patternService.ts');
const { RoundPatternsNotSetError, RoundNotFoundError, RoundTransitionError } = await load('services/roundService.ts');
const { nextState } = await load('domain/roundStateMachine.ts');
const { hasServerBallOrder } = await load('domain/draw.ts');
const { mapAuditRow } = await load('realtime/auditEvents.ts');
const { formatSseEvent } = await load('realtime/events.ts');
const { errorResponse } = await load('http/errors.ts');

const QUIET_LOG = { error() {} };

/**
 * @param {ReturnType<typeof import('./fakeBackend.js').fakeBackend>} be
 * @param {{ pinSetFor?: string[] }} [opts]
 */
export async function withPatterns(be, opts = {}) {
  const ab = await withAccess(be, { pinSetFor: opts.pinSetFor ?? [] });
  const control = Object.assign(ab.control, { freshDown: false });
  const revisions = []; // committed: { roundId, revision, patterns, setBy, setAt, clientRequestId }
  const audit = [];

  const view = (r) => (r === undefined ? null : { ...r });
  const rowOf = (x) => (x === undefined ? null : { roundId: x.roundId, revision: x.revision, patterns: [...x.patterns], setBy: x.setBy, setAt: x.setAt });
  const currentOf = (list, roundId) => rowOf(list.filter((x) => x.roundId === roundId).sort((a, b) => b.revision - a.revision)[0]);
  // RoundStore (db/roundRepository.ts): only the two reads a pattern save and read use.
  const roundStore = {
    findById: async (id) => view(be.state.rounds.get(id)),
    lockById: async (id) => view(be.state.rounds.get(id)),
  };
  /** PatternStore (db/patternRepository.ts) over `list`: the committed rows, plus a transaction's own while it runs. */
  const patternStore = (list) => ({
    current: async (roundId) => currentOf(list, roundId),
    findByRequest: async (id) => rowOf(list.find((x) => x.clientRequestId === id)),
    async previousSelection(roundId) {
      const r = be.state.rounds.get(roundId);
      if (r === undefined) return null;
      const earlier = [...be.state.rounds.values()].filter((x) => x.roundNumber < r.roundNumber).sort((a, b) => b.roundNumber - a.roundNumber);
      for (const e of earlier) {
        const c = currentOf(list, e.id);
        if (c !== null) return { roundNumber: e.roundNumber, patterns: c.patterns };
      }
      return null;
    },
    async insert(n) {
      if (list.some((x) => x.clientRequestId === n.clientRequestId)) throw Object.assign(new Error('duplicate'), { code: '23505', constraint: 'physical_round_patterns_request_uq' });
      list.push({ ...n, patterns: [...n.patterns], setAt: AT });
    },
  });
  const emit = (record) => {
    be.state.seq += 1;
    const r = be.state.rounds.get(record.roundId);
    const m = mapAuditRow({ seq: be.state.seq, at: AT, action: record.action, roundId: record.roundId, payload: JSON.stringify(record.payload), drawMode: r.drawMode, drawnCount: be.drawsOf(r.id).length, soldCount: be.state.soldCount });
    if (!m.ok) throw new Error(`fake pattern backend: event not mapped: ${m.why}`);
    const wire = formatSseEvent(m.event);
    for (const s of be.streams) s.push(wire);
  };
  const committed = patternStore(revisions);
  const uow = {
    async run(fn) {
      const own = [...revisions];
      const records = [];
      const tx = { store: patternStore(own), query: async () => { throw new Error('fake pattern backend: no SQL'); }, audit: { append: async (e) => { records.push(e); return e; } } };
      const r = await fn(tx); // throws: nothing of it is kept
      revisions.splice(0, revisions.length, ...own); // committed with its audit record, or not at all
      audit.push(...records);
      for (const rec of records) emit(rec);
      return r;
    },
  };
  const service = new PatternService({ uow, db: { query: async () => { throw new Error('fake pattern backend: no SQL'); } }, store: (q) => q.store ?? committed, rounds: () => roundStore });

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
  const h = createPatternHandlers({ auth, operators, pins: ab.pins, patterns: service, logger: QUIET_LOG });
  const request = (c, method) => new Request(`http://fake${c.path}`, {
    method,
    headers: { authorization: c.auth ?? '', ...(method === 'GET' ? {} : { 'content-type': 'application/json' }) },
    ...(method === 'GET' ? {} : { body: JSON.stringify(c.body ?? {}) }),
  });

  be.over['GET /patterns'] = (c) => h.list(request(c, 'GET'));
  be.over['GET /rounds/:id/patterns'] = (c) => h.get(request(c, 'GET'), { roundId: c.id });
  be.over['POST /rounds/:id/patterns'] = (c) => h.set(request(c, 'POST'), { roundId: c.id });
  // fakeBackend's own start (its command('start')), with the backend's P5-C refusal first: the round has no saved selection.
  be.over['POST /rounds/:id/start'] = async (c) => {
    const r = be.state.rounds.get(c.id);
    if (r === undefined) throw new RoundNotFoundError(c.id);
    const t = nextState(r.state, 'start', { soldCount: be.state.soldCount });
    if (!t.ok) throw new RoundTransitionError(t.code, t.from, 'start', t.message);
    if (currentOf(revisions, r.id) === null) return errorResponse(new RoundPatternsNotSetError(), QUIET_LOG);
    const next = { ...r, state: t.to, startedAt: AT, orderCommitment: hasServerBallOrder(r.drawMode) ? 'a'.repeat(64) : null, version: r.version + 1 };
    be.state.rounds.set(r.id, next);
    be.state.seq += 1;
    const m = mapAuditRow({ seq: be.state.seq, at: AT, action: 'round.started', roundId: r.id, payload: JSON.stringify({ command: 'start', from: r.state, to: t.to, version: next.version }), drawMode: r.drawMode, drawnCount: 0, soldCount: be.state.soldCount });
    if (m.ok) for (const s of be.streams) s.push(formatSseEvent(m.event));
    return json(200, { round: { ...next } });
  };

  return {
    ...ab,
    control,
    service,
    revisions,
    patternAudit: audit,
    /** Another main admin saves meanwhile, through the real service (its event goes to the open streams). */
    saveElsewhere: (roundId, patterns, expectedRevision, by = 'u_admin_2', clientRequestId = `other-${revisions.length + 1}-request`) =>
      service.set({ actorId: by, roundId, patterns, expectedRevision, clientRequestId }),
  };
}
