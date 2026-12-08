// Round and draw routes of the operator dashboard (Stage 4H). Plain Request -> Response handlers with no framework dependency;
// src/http/roundRoutes.ts mounts them in Elysia.
// Every handler: requireAccess first (identity, role from the allowlist, permissions.ts, freshness, PIN), then validated input, then
// one approved service call, then an explicit response object (roundDto, drawDto). Any throw becomes a response in src/http/errors.ts.
//
// Hidden data. RoundView and DrawView carry no ball order and no salt (roundRepository.ts, drawRepository.ts), and the DTOs below copy
// named fields only, so a field added to a view later is not returned until it is added here. The order commitment is public: it is
// published when a server drawn round starts.
//
// Not here, on purpose: RoundService.recoverPause (crash recovery at boot), declareWin and settle (the later winner and money
// workflows), and RoundService.pauseAuto (the scheduler's own pause). test/server.routes.test.ts checks that no route reaches them.
//
// Automatic drawing (P5-E, plan §1.3, §4.2, §4.3, §7). Only the scheduler draws on an auto round, and the routes reach it through
// three synchronous calls made after a successful commit: arm (and AutoDrawHeartbeats.touch for the caller's session) after a start or
// resume, disarm after a pause or cancel. A refused or failed request never reaches it (E-10): no pause, no disarm, no timer change.
//   POST /rounds/:id/auto/heartbeat   empty body, draw.auto. No database write, no audit, no event. The heartbeat is keyed by the
//                                     caller's token fingerprint and recorded at the monotonic time it is accepted.
//   POST /rounds/:id/draws and /draws/keyed on an auto round: 409 wrong_draw_mode after one read of the round, before any transaction.
//   GET /rounds/:id                   the autoDraw block next to `round` (null for manual rounds); `round` itself is unchanged.
import { performance } from 'node:perf_hooks';
import { parseBearerHeader, tokenFingerprint } from '../auth/bearer.ts';
import { jsonResponse } from '../auth/guard.ts';
import type { RoundTransitionView, RoundView } from '../db/roundRepository.ts';
import type { DrawView } from '../db/drawRepository.ts';
import type { Action } from '../domain/permissions.ts';
import { RECOVERY_ACTOR, isAutoPauseCause } from '../domain/roundHistory.ts';
import { confirmPin, requireAccess, type AccessDeps, type AccessResult } from '../http/access.ts';
import { errorResponse } from '../http/errors.ts';
import { RequestInputError, idParam, limitParam, readJsonObject } from '../http/request.ts';
import { HEARTBEAT_GRACE_MS, type AutoDrawHeartbeats } from '../services/autoDrawHeartbeats.ts';
import { AutoDrawSchedulerError, type AutoDrawScheduler, type AutoDrawStatus } from '../services/autoDrawScheduler.ts';
import { DrawModeError, DrawRoundNotDrawingError, type DrawResult, type DrawService } from '../services/drawService.ts';
import { RoundNotFoundError, type RoundService } from '../services/roundService.ts';

// The scheduler and its heartbeat store, created once by startServer. Absent (composeApp without them, the route tests): nothing is
// ever armed, so a heartbeat finds no armed round and the autoDraw block reports 'idle'.
export interface AutoDrawRouteDeps {
  readonly heartbeats: AutoDrawHeartbeats;
  readonly scheduler: Pick<AutoDrawScheduler, 'arm' | 'disarm' | 'status'>;
  readonly monotonic?: () => number; // the scheduler's clock; default performance.now()
}

export interface RoundRouteDeps extends AccessDeps {
  readonly rounds: RoundService;
  readonly draws: DrawService;
  readonly autoDraw?: AutoDrawRouteDeps;
}

export type PauseCause = 'auto_heartbeat_lost' | 'auto_late_tick' | 'auto_slow_draw' | 'auto_draw_failed' | 'restart' | 'operator';

// Why a paused round is paused, from its last transition: an automatic cause, the restart recovery, or an operator.
export function pauseCauseOf(transitions: readonly RoundTransitionView[]): PauseCause | null {
  const last = transitions.at(-1);
  if (last === undefined || last.toState !== 'paused') return null;
  if (isAutoPauseCause(last.reason)) return last.reason;
  return last.actorId === RECOVERY_ACTOR ? 'restart' : 'operator';
}

// The automatic drawing block (plan §7). Named fields only.
export function autoDrawDto(r: RoundView, status: AutoDrawStatus, pauseCause: PauseCause | null) {
  return { state: status.state, reason: status.reason, pauseCause, intervalMs: r.drawIntervalMs ?? null, graceMs: HEARTBEAT_GRACE_MS };
}

const IDLE_STATUS: AutoDrawStatus = { state: 'idle', reason: null };

// The heartbeat takes no body: one byte is refused. The body itself is read, never a header (auth.static: the only header read is
// Authorization).
async function assertEmptyBody(request: Request): Promise<void> {
  const refuse = () => new RequestInputError(400, 'invalid_body', 'the heartbeat takes no body');
  if (request.body === null) return;
  const reader = request.body.getReader();
  for (;;) {
    const { done, value } = await reader.read();
    if (done) return;
    if (value.byteLength > 0) {
      await reader.cancel().catch(() => {});
      throw refuse();
    }
  }
}

type Caller = Extract<AccessResult, { ok: true }>;
type Handler = (request: Request, params?: Record<string, string | undefined>) => Promise<Response>;

// The round as the dashboard sees it. orderCommitment is the PUBLIC commitment (null until a server drawn round starts).
export function roundDto(r: RoundView) {
  return {
    id: r.id,
    roundNumber: r.roundNumber,
    state: r.state,
    drawMode: r.drawMode,
    priceSantim: r.priceSantim,
    winnersBp: r.winnersBp,
    operatorBp: r.operatorBp,
    playerLimit: r.playerLimit,
    orderCommitment: r.orderCommitment,
    createdAt: r.createdAt,
    createdBy: r.createdBy,
    startedAt: r.startedAt,
    endedAt: r.endedAt,
    cancelReason: r.cancelReason,
    version: r.version,
    deckId: r.deckId, // P5-B1: null only for rounds created before migration 0008
  };
}

// The round as the round routes answer it (P5-C): roundDto and the draw interval, fixed at the start of an auto round (null otherwise).
// roundDto itself stays as it was: the dashboard overview (src/routes/dashboard.ts) copies it and is not part of P5-C.
export function roundResponseDto(r: RoundView) {
  return { ...roundDto(r), drawIntervalMs: r.drawIntervalMs ?? null };
}

// A drawn ball. Only balls already drawn ever exist as a DrawView.
export function drawDto(d: DrawView) {
  return { sequence: d.sequence, ball: d.ball, source: d.source, drawnBy: d.drawnBy, drawnAt: d.drawnAt };
}

function drawResultDto(r: DrawResult) {
  // W1c: win is null, or the cartela numbers this ball completed (the round is now win_pending). Numbers only, never a player (D9).
  return { draw: drawDto(r.draw), drawCount: r.drawCount, remaining: r.remaining, win: r.win === null ? null : { cartelas: [...r.win.cartelas] } };
}

export function createRoundHandlers(deps: RoundRouteDeps) {
  // Access check -> body, when the route takes one -> the round id from the path -> PIN, when needed -> the work. The id is checked
  // before the PIN so a malformed request never spends a PIN attempt.
  const route = (
    action: Action,
    work: (caller: Caller, body: Record<string, unknown>, roundId: string, request: Request) => Promise<Response>,
    opts: { readonly fields?: readonly string[]; readonly roundId?: boolean } = {},
  ): Handler => async (request, params = {}) => {
    try {
      const access = await requireAccess(deps, request, action);
      if (!access.ok) return access.response;
      const body = opts.fields === undefined ? {} : await readJsonObject(request, opts.fields);
      const roundId = opts.roundId ? idParam(params['roundId'], 'roundId') : '';
      const refused = await confirmPin(deps, access, body['pin']);
      if (refused !== null) return refused;
      return await work(access, body, roundId, request);
    } catch (err) {
      return errorResponse(err, deps.logger);
    }
  };

  const mustGet = async (roundId: string): Promise<RoundView> => {
    const r = await deps.rounds.get(roundId);
    if (r === null) throw new RoundNotFoundError(roundId);
    return r;
  };

  const auto = deps.autoDraw;
  const monotonic = auto?.monotonic ?? (() => performance.now());

  // The session a heartbeat or a start counts for: the fingerprint of the token that was authenticated (the same one B3 fences on).
  const fingerprintOf = (request: Request): string | null => {
    const parsed = parseBearerHeader(request.headers.get('authorization'));
    return parsed.ok ? tokenFingerprint(parsed.token) : null;
  };

  // After a committed start or resume of an auto round: arm the timer (the first ball one interval later) and count the start as the
  // caller's heartbeat. A scheduler that refuses (stopped at shutdown) leaves the committed round drawing with no timer: the next
  // start's recovery pauses it. The answer is still the committed round.
  const armAfterCommit = (r: RoundView, drawnCount: number, request: Request): void => {
    if (auto === undefined || r.drawMode !== 'auto' || r.state !== 'drawing') return;
    try {
      auto.scheduler.arm(r.id, r.drawIntervalMs ?? Number.NaN, drawnCount);
      const fp = fingerprintOf(request);
      if (fp !== null) auto.heartbeats.touch(r.id, fp, monotonic());
    } catch (err) {
      if (!(err instanceof AutoDrawSchedulerError)) throw err;
      deps.logger?.error('automatic drawing was not armed', { kind: 'auto_draw_arm', code: err.code });
    }
  };

  const move = (action: 'round.start' | 'round.pause' | 'round.resume', command: 'start' | 'pause' | 'resume') =>
    route(action, async ({ identity }, _body, roundId, request) => {
      const round = await deps.rounds[command]({ roundId, actorId: identity.userId });
      if (command === 'pause') auto?.scheduler.disarm(round.id);
      else if (round.drawMode === 'auto' && auto !== undefined) armAfterCommit(round, command === 'start' ? 0 : await deps.draws.count(round.id), request);
      return jsonResponse(200, { round: roundResponseDto(round) });
    }, { roundId: true });

  // The autoDraw block of a round: null for manual rounds; the pause cause only while paused.
  const autoDrawOf = async (r: RoundView) => {
    if (r.drawMode !== 'auto') return null;
    const status = auto === undefined ? IDLE_STATUS : auto.scheduler.status(r.id);
    const cause = r.state === 'paused' ? pauseCauseOf(await deps.rounds.history(r.id)) : null;
    return autoDrawDto(r, status, cause);
  };

  // Only the scheduler draws on an auto round (E-1): refused before any transaction, so nothing is locked, written or audited.
  const refuseAuto = async (roundId: string): Promise<void> => {
    const r = await mustGet(roundId);
    if (r.drawMode === 'auto') throw new DrawModeError(roundId, r.drawMode);
  };

  return {
    // GET /rounds?limit=N: newest first.
    list: route('dashboard.view', async (_caller, _body, _roundId, request) => {
      const limit = limitParam(request);
      return jsonResponse(200, { rounds: (await deps.rounds.list(limit === null ? {} : { limit })).map(roundResponseDto) });
    }),

    // GET /rounds/live: the live round (selling, drawing, paused or won) or null.
    live: route('dashboard.view', async () => {
      const r = await deps.rounds.live();
      return jsonResponse(200, { round: r === null ? null : roundResponseDto(r) });
    }),

    // GET /rounds/:roundId: the round and its automatic drawing block (P5-E).
    get: route('dashboard.view', async (_caller, _body, roundId) => {
      const r = await mustGet(roundId);
      return jsonResponse(200, { round: roundResponseDto(r), autoDraw: await autoDrawOf(r) });
    }, { roundId: true }),

    // POST /rounds { drawMode }: price, player limit and the approved commission are snapshots taken by the service.
    // B1: the caller's role goes with it, for the new-business check (account, suspension, subscription) inside the transaction.
    create: route('round.create', async ({ identity, role }, body) =>
      jsonResponse(201, { round: roundResponseDto(await deps.rounds.create({ actorId: identity.userId, role, drawMode: body['drawMode'] as never })) }),
    { fields: ['drawMode'] }),

    start: move('round.start', 'start'),
    pause: move('round.pause', 'pause'),
    resume: move('round.resume', 'resume'),

    // POST /rounds/:roundId/cancel { reason, pin }. Who may cancel depends on the round state (RULES.md "Cancelled rounds"), so:
    // authenticate first (no round is read for an anonymous caller), read the state, decide round.cancel on it (fresh check and PIN),
    // then the service decides AGAIN on the locked row, so a state change in between can never let the cancel through.
    cancel: async (request, params = {}) => {
      try {
        const known = await requireAccess(deps, request, 'dashboard.view');
        if (!known.ok) return known.response;
        const roundId = idParam(params['roundId'], 'roundId');
        const current = await mustGet(roundId);
        const access = await requireAccess(deps, request, 'round.cancel', { roundState: current.state });
        if (!access.ok) return access.response;
        const body = await readJsonObject(request, ['reason', 'pin']);
        const refused = await confirmPin(deps, access, body['pin']);
        if (refused !== null) return refused;
        const round = await deps.rounds.cancel({ roundId, actorId: access.identity.userId, role: access.role, reason: body['reason'] as string });
        auto?.scheduler.disarm(round.id);
        return jsonResponse(200, { round: roundResponseDto(round) });
      } catch (err) {
        return errorResponse(err, deps.logger);
      }
    },

    // GET /rounds/:roundId/draws: the balls drawn so far, oldest first.
    draws: route('draw.history.view', async (_caller, _body, roundId) => {
      await mustGet(roundId);
      const draws = (await deps.draws.history(roundId)).map(drawDto);
      return jsonResponse(200, { roundId, drawCount: draws.length, draws });
    }, { roundId: true }),

    // POST /rounds/:roundId/draws { expectedDrawCount }: manual-server rounds, the next ball of the committed order. An auto round is
    // refused (P5-E, E-1): only the scheduler draws on it. expectedDrawCount is compared with the stored draws inside the draw
    // transaction, under the round row lock (DrawService).
    drawNext: route('draw.manual', async ({ identity }, body, roundId) => {
      await refuseAuto(roundId);
      return jsonResponse(201, drawResultDto(await deps.draws.drawNext({ roundId, actorId: identity.userId, expectedDrawCount: body['expectedDrawCount'] })));
    }, { fields: ['expectedDrawCount'], roundId: true }),

    // POST /rounds/:roundId/draws/keyed { expectedDrawCount, ball, ballConfirm }: manual-keyed rounds, the number read from the ball
    // machine, entered twice (P5-D). DrawService compares the two entries under the round lock; a mismatch is 422 keyed_mismatch.
    // An auto round is refused before any transaction, so it never gets a draw.keyed_rejected record.
    drawKeyed: route('draw.manual', async ({ identity }, body, roundId) => {
      await refuseAuto(roundId);
      return jsonResponse(201, drawResultDto(await deps.draws.drawKeyed({ roundId, actorId: identity.userId, expectedDrawCount: body['expectedDrawCount'], ball: body['ball'], ballConfirm: body['ballConfirm'] })));
    }, { fields: ['expectedDrawCount', 'ball', 'ballConfirm'], roundId: true }),

    // POST /rounds/:roundId/auto/heartbeat (empty body): an operator dashboard keeps an auto round drawing (P5-E, plan §1.3).
    // Authentication, draw.auto, the round read and the state checks may await; the decision itself (status, then record) is one
    // synchronous step, so a heartbeat handled after an expiry or pause decision finds the round no longer armed: 409, not recorded.
    heartbeat: route('draw.auto', async (_caller, _body, roundId, request) => {
      await assertEmptyBody(request);
      const r = await mustGet(roundId);
      if (r.drawMode !== 'auto') throw new DrawModeError(roundId, r.drawMode);
      if (r.state !== 'drawing') throw new DrawRoundNotDrawingError(roundId, r.state);
      const fp = fingerprintOf(request);
      const status = auto === undefined ? IDLE_STATUS : auto.scheduler.status(roundId);
      if (status.state === 'stopped' || status.state === 'all_balls_drawn') return jsonResponse(200, { autoDraw: autoDrawDto(r, status, null) }); // not recorded
      const result = auto === undefined || status.state !== 'running' || fp === null ? 'not_armed' : auto.heartbeats.record(roundId, fp, monotonic());
      if (result === 'limited') return jsonResponse(429, { error: 'One heartbeat per second per session', code: 'too_many_heartbeats' });
      if (result === 'not_armed') throw new DrawRoundNotDrawingError(roundId, r.state);
      return jsonResponse(200, { autoDraw: autoDrawDto(r, status, null) });
    }, { roundId: true }),
  } satisfies Record<string, Handler>;
}
