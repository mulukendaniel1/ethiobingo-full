// Winning pattern routes (P5-C). Plain Request -> Response handlers; src/http/patternRoutes.ts mounts them in Elysia.
//   GET /patterns                    dashboard.view       the 13 patterns { id, label, positions, numbersNeeded }, canonical order
//   GET /rounds/:roundId/patterns    dashboard.view       the round's current selection. A main admin also gets `previous`: the
//                                                         selection of the latest earlier round that has one (a starting point for
//                                                         the editor, never saved by this read). Operator answers have no such key.
//   POST /rounds/:roundId/patterns   round.patterns.set   { patterns, expectedRevision, clientRequestId, pin }: main admin, fresh
//                                                         check, PIN. 201 for a new revision, 200 for a repeat of the same request.
//                                                         POST, not the planned PUT: the CORS method list (src/app.ts) has no PUT.
// Order in every handler: access (authentication, role, permissions.ts, freshness) -> body -> round id and inputs -> PIN -> work.
// Input is checked before the PIN, so a malformed request never spends a PIN attempt. No response holds a PIN or a hash of one.
import { jsonResponse } from '../auth/guard.ts';
import type { Action } from '../domain/permissions.ts';
import { confirmPin, requireAccess, type AccessDeps, type AccessResult } from '../http/access.ts';
import { errorResponse } from '../http/errors.ts';
import { idParam, readJsonObject } from '../http/request.ts';
import { checkExpectedRevision, checkPatterns, checkRequestId, type PatternService, type RoundSelection } from '../services/patternService.ts';

export interface PatternRouteDeps extends AccessDeps {
  readonly patterns: PatternService;
}

type Caller = Extract<AccessResult, { ok: true }>;
type Handler = (request: Request, params?: Record<string, string | undefined>) => Promise<Response>;

export function selectionDto(s: RoundSelection) {
  return { roundId: s.roundId, roundNumber: s.roundNumber, revision: s.revision, patterns: [...s.patterns], setBy: s.setBy, setAt: s.setAt, locked: s.locked };
}

export function createPatternHandlers(deps: PatternRouteDeps) {
  const route = (
    action: Action,
    work: (caller: Caller, body: Record<string, unknown>, params: Record<string, string | undefined>) => Promise<Response>,
    opts: { readonly fields?: readonly string[]; readonly check?: (body: Record<string, unknown>, params: Record<string, string | undefined>) => void } = {},
  ): Handler => async (request, params = {}) => {
    try {
      const access = await requireAccess(deps, request, action);
      if (!access.ok) return access.response;
      const body = opts.fields === undefined ? {} : await readJsonObject(request, opts.fields);
      opts.check?.(body, params);
      const refused = await confirmPin(deps, access, body['pin']);
      if (refused !== null) return refused;
      return await work(access, body, params);
    } catch (err) {
      return errorResponse(err, deps.logger);
    }
  };

  return {
    // GET /patterns
    list: route('dashboard.view', async () => jsonResponse(200, { patterns: deps.patterns.list() })),

    // GET /rounds/:roundId/patterns. `previous` is read and returned for a main admin only (C-2).
    get: route('dashboard.view', async ({ role }, _body, params) => {
      const mainAdmin = role === 'main_admin';
      const r = await deps.patterns.get(params['roundId'], { withPrevious: mainAdmin });
      const body: Record<string, unknown> = selectionDto(r.selection);
      if (mainAdmin) body['previous'] = r.previous === null || r.previous === undefined ? null : { roundNumber: r.previous.roundNumber, patterns: [...r.previous.patterns] };
      return jsonResponse(200, body);
    }, { check: (_body, params) => void idParam(params['roundId'], 'roundId') }),

    // POST /rounds/:roundId/patterns { patterns, expectedRevision, clientRequestId, pin }
    set: route('round.patterns.set', async ({ identity }, body, params) => {
      const r = await deps.patterns.set({
        actorId: identity.userId,
        roundId: params['roundId'],
        patterns: body['patterns'],
        expectedRevision: body['expectedRevision'],
        clientRequestId: body['clientRequestId'],
      });
      return jsonResponse(r.replayed ? 200 : 201, { replayed: r.replayed, ...selectionDto(r.selection) });
    }, {
      fields: ['patterns', 'expectedRevision', 'clientRequestId', 'pin'],
      check: (body, params) => {
        idParam(params['roundId'], 'roundId');
        checkPatterns(body['patterns']);
        checkExpectedRevision(body['expectedRevision']);
        checkRequestId(body['clientRequestId']);
      },
    }),
  } satisfies Record<string, Handler>;
}
