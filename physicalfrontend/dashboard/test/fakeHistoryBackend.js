// Stage S3e-5: the round history routes added to test/fakeBackend.js (S3d-1, frozen) through its `over` table, without changing
// it. They run the backend's own code, imported read-only: the real route handlers (routes/rounds.ts createRoundHandlers: list
// for GET /rounds with limitParam and RoundService.list's range check, get for GET /rounds/:id, draws for GET /rounds/:id/draws
// with its round read first), the real requireAccess (http/access.ts, permissions.ts: dashboard.view and draw.history.view), the
// real RoundService and DrawService with their real Postgres repositories (db/roundRepository.ts, db/drawRepository.ts: the SQL,
// rowToRound and rowToDraw) and errors.ts for every answer. Only these stand in:
//   - the database: exactly the three SELECT statements those reads send (the round list, one round by id, the draws of one
//     round), answered from fakeBackend's own rounds and draws as Postgres rows. Any other statement throws, and every
//     statement is kept in `statements`, so a test sees that the history never writes. A transaction throws: nothing here
//     runs one.
//   - the authenticator (fakeBackend's session account at the time of the request) and the allowlist (its role; notOperator:
//     not on the allowlist, 403 not_operator).
//   GET /rounds, GET /rounds/:id, GET /rounds/:id/draws
// Test controls: notOperator, addRound (a past round, with its drawn balls, straight into fakeBackend's state), statements, and
// fakeBackend's own controls (hold, loseAnswer, calls, count).
import { AT } from './fakeBackend.js';

const BACKEND = new URL('../../../physicalbackend/src/', import.meta.url);
const load = (p) => import(new URL(p, BACKEND).href);
const { createRoundHandlers } = await load('routes/rounds.ts');
const { RoundService } = await load('services/roundService.ts');
const { DrawService } = await load('services/drawService.ts');
const { PUBLIC_COLUMNS } = await load('db/roundRepository.ts');
const { DRAW_COLUMNS } = await load('db/drawRepository.ts');
const { drawSourceFor } = await load('domain/draw.ts');

const QUIET_LOG = { error() {} };
const LIST_SQL = `SELECT ${PUBLIC_COLUMNS} FROM physical_rounds ORDER BY round_number DESC LIMIT $1`;
const BY_ID_SQL = `SELECT ${PUBLIC_COLUMNS} FROM physical_rounds WHERE id = $1`;
const DRAWS_SQL = `SELECT ${DRAW_COLUMNS} FROM physical_draws WHERE round_id = $1 ORDER BY seq`;

/** A fakeBackend round as the physical_rounds row Postgres would return. */
const roundRow = (r) => ({
  id: r.id, round_number: String(r.roundNumber), state: r.state, draw_mode: r.drawMode, price_santim: String(r.priceSantim),
  winners_bp: r.winnersBp, operator_bp: r.operatorBp, player_limit: r.playerLimit, order_commitment: r.orderCommitment,
  created_at: new Date(r.createdAt), created_by: r.createdBy, started_at: r.startedAt === null ? null : new Date(r.startedAt),
  ended_at: r.endedAt === null ? null : new Date(r.endedAt), cancel_reason: r.cancelReason, version: r.version,
});

/** @param {ReturnType<typeof import('./fakeBackend.js').fakeBackend>} be */
export function withHistory(be) {
  const control = { notOperator: false };
  const statements = [];
  const query = async (text, values = []) => {
    const sql = text.replace(/\s+/g, ' ').trim();
    statements.push(sql);
    if (sql === LIST_SQL) return { rows: [...be.state.rounds.values()].sort((a, b) => b.roundNumber - a.roundNumber).slice(0, values[0]).map(roundRow) };
    if (sql === BY_ID_SQL) {
      const r = be.state.rounds.get(values[0]);
      return { rows: r === undefined ? [] : [roundRow(r)] };
    }
    if (sql === DRAWS_SQL) {
      const id = values[0];
      return { rows: be.drawsOf(id).map((d) => ({ id: `d_${id}_${d.sequence}`, round_id: id, seq: d.sequence, ball: d.ball, source: d.source, drawn_by: d.drawnBy, drawn_at: new Date(d.drawnAt) })) };
    }
    throw new Error(`fake history backend: unexpected statement ${sql}`);
  };
  const db = { query };
  const uow = { run: async () => { throw new Error('fake history backend: no transaction: the history only reads'); } };
  const unused = { async approvedOperatorBp() { throw new Error('fake history backend: no create'); } };
  const rounds = new RoundService({ uow, db, commission: unused, sales: { async countActiveSales() { throw new Error('fake history backend: no sale count'); } } });
  const draws = new DrawService({ uow, db });

  const auth = {
    async authenticate() {
      const s = be.state.session;
      return { ok: true, identity: { userId: s.userId, isMainAdmin: s.role === 'main_admin' }, source: 'cache' };
    },
  };
  const operators = { roleFor: async () => (control.notOperator ? null : be.state.session.role) };
  const pins = { isSet: async () => { throw new Error('fake history backend: no PIN'); }, verify: async () => { throw new Error('fake history backend: no PIN'); } };
  const h = createRoundHandlers({ auth, operators, pins, rounds, draws, logger: QUIET_LOG });
  const request = (c) => new Request(`http://fake${c.path}${new URL(c.url).search}`, { method: 'GET', headers: { authorization: c.auth ?? '' } });

  be.over['GET /rounds'] = (c) => h.list(request(c));
  be.over['GET /rounds/:id'] = (c) => h.get(request(c), { roundId: c.id });
  be.over['GET /rounds/:id/draws'] = (c) => h.draws(request(c), { roundId: c.id });

  return {
    control,
    statements,
    /**
     * A round of the past, with its drawn balls, as the backend would have stored it.
     * @param {{ n: number, state?: string, drawMode?: string, createdAt?: string, createdBy?: string, startedAt?: string | null, endedAt?: string | null, cancelReason?: string | null, orderCommitment?: string | null, balls?: number[] }} o
     */
    addRound(o) {
      const state = o.state ?? 'cancelled';
      const drawMode = o.drawMode ?? 'manual-server';
      const r = {
        id: `r_${o.n}`, roundNumber: o.n, state, drawMode, priceSantim: 1000, winnersBp: 8500, operatorBp: 1500, playerLimit: 100,
        orderCommitment: o.orderCommitment ?? null, createdAt: o.createdAt ?? AT, createdBy: o.createdBy ?? 'u1',
        startedAt: o.startedAt ?? null, endedAt: o.endedAt ?? (state === 'cancelled' ? AT : null),
        cancelReason: o.cancelReason ?? (state === 'cancelled' ? 'power cut' : null), version: 3,
      };
      be.state.rounds.set(r.id, r);
      be.state.draws.set(r.id, (o.balls ?? []).map((ball, i) => ({ sequence: i + 1, ball, source: drawSourceFor(drawMode), drawnBy: 'u1', drawnAt: AT })));
      if (be.state.n < o.n) be.state.n = o.n;
      return r;
    },
  };
}
