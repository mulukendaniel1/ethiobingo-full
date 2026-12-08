// Cartela and sale routes of the operator dashboard (Stage 4I). Plain Request -> Response handlers with no framework dependency;
// src/http/cartelaRoutes.ts mounts them in Elysia.
// Every handler: requireAccess first (identity, role from the allowlist, permissions.ts), then validated input, then one approved
// service call, then an explicit response object (cartelaDto, saleDto). Any throw becomes a response in src/http/errors.ts, except
// the two registration errors below, which add their detail here (registrationError) with the same status, code and message.
//
// Privacy. A player label may be a name or a phone number. It is returned only inside a sale, to an allowlisted operator. It is never
// logged (errors.ts logs only codes) and never written to an audit payload (SaleService). The player key and audit sequence numbers
// are never returned: the DTOs below copy named fields only.
//
// Duplicates and concurrency are decided by the services inside one transaction each: a sale locks its round row, a clientRequestId
// repeated in the same round replays the original sale, and the unique indexes of migrations 0002 and 0003 are the final guard.
import { jsonResponse } from '../auth/guard.ts';
import type { DeckCartela } from '../db/cartelaRepository.ts';
import type { Action } from '../domain/permissions.ts';
import { requireAccess, type AccessDeps, type AccessResult } from '../http/access.ts';
import { errorResponse } from '../http/errors.ts';
import { idParam, readJsonObject, RequestInputError } from '../http/request.ts';
import { CartelaAlreadyRegisteredError, CartelaValidationError, type CartelaService } from '../services/cartelaService.ts';
import { RoundNotFoundError, type RoundService } from '../services/roundService.ts';
import type { SaleRecord, SaleService } from '../services/saleService.ts';

export interface CartelaRouteDeps extends AccessDeps {
  readonly cartelas: CartelaService;
  readonly sales: SaleService;
  readonly rounds: RoundService;
}

type Caller = Extract<AccessResult, { ok: true }>;
type Handler = (request: Request, params?: Record<string, string | undefined>) => Promise<Response>;

// P5-B1: a registration in the active deck. registeredAt and registeredBy are those of the deck registration.
export function cartelaDto(c: DeckCartela) {
  return { number: c.number, code: c.code, deckId: c.deckId, registeredAt: c.registeredAt, registeredBy: c.registeredBy };
}

// A sale as the dashboard sees it. playerLabel is the label as the database normalized it; the player key is never returned.
export function saleDto(s: SaleRecord) {
  return {
    id: s.id,
    cartelaNumber: s.cartelaNumber,
    cartelaCode: s.cartelaCode,
    playerLabel: s.playerLabel,
    priceSantim: s.priceSantim,
    clientRequestId: s.clientRequestId,
    soldBy: s.soldBy,
    soldAt: s.soldAt,
  };
}

// Registration detail (D1). Same status, code and message as errors.ts gives these errors, plus which items were refused and why:
// position and reason only, never the refused input itself. A refused already-registered command names the numbers (not secret).
export function registrationError(err: unknown): Response | null {
  if (err instanceof CartelaValidationError) {
    return jsonResponse(400, { error: err.message, code: err.code, invalid: err.invalid.map((i) => ({ index: i.index, reason: i.reason })) });
  }
  if (err instanceof CartelaAlreadyRegisteredError) {
    return jsonResponse(409, { error: err.message, code: err.code, numbers: [...err.numbers] });
  }
  return null;
}

export function createCartelaHandlers(deps: CartelaRouteDeps) {
  // Access check -> body, when the route takes one -> path parameters -> the work. No route here needs a PIN (permissions.ts).
  const route = (
    action: Action,
    work: (caller: Caller, body: Record<string, unknown>, params: Record<string, string | undefined>) => Promise<Response>,
    opts: { readonly fields?: readonly string[] } = {},
  ): Handler => async (request, params = {}) => {
    try {
      const access = await requireAccess(deps, request, action);
      if (!access.ok) return access.response;
      const body = opts.fields === undefined ? {} : await readJsonObject(request, opts.fields);
      return await work(access, body, params);
    } catch (err) {
      return registrationError(err) ?? errorResponse(err, deps.logger);
    }
  };

  const mustRound = async (roundId: string): Promise<void> => {
    if ((await deps.rounds.get(roundId)) === null) throw new RoundNotFoundError(roundId);
  };

  return {
    // GET /cartelas: every cartela registered in the active deck, ascending. deckId null and none when no deck is active.
    list: route('cartela.view', async () => {
      const deckId = await deps.cartelas.activeDeckId();
      const cartelas = deckId === null ? [] : (await deps.cartelas.list()).filter((c) => c.deckId === deckId).map(cartelaDto);
      return jsonResponse(200, { deckId, count: cartelas.length, cartelas });
    }),

    // GET /cartelas/:cartela: by number (digits) or printed code PB-ddd-c.
    get: route('cartela.view', async (_caller, _body, params) => {
      const c = await deps.cartelas.find(idParam(params['cartela'], 'cartela'));
      if (c === null) return jsonResponse(404, { error: 'this cartela is not registered', code: 'not_registered' });
      return jsonResponse(200, { cartela: cartelaDto(c) });
    }),

    // POST /cartelas { cartelas: [...] } or { list: "1-20, 35" }: exactly one of the two. All or nothing.
    register: route('cartela.register', async ({ identity }, body) => {
      const hasArray = body['cartelas'] !== undefined;
      const hasList = body['list'] !== undefined;
      if (hasArray === hasList) throw new RequestInputError(400, 'invalid_body', 'send either cartelas (an array) or list (a number list), not both');
      if (hasArray && !Array.isArray(body['cartelas'])) throw new RequestInputError(400, 'invalid_body', 'cartelas must be an array', 'cartelas');
      if (hasList && typeof body['list'] !== 'string') throw new RequestInputError(400, 'invalid_body', 'list must be a string such as "1-20, 35"', 'list');
      const r = hasArray
        ? await deps.cartelas.register({ actorId: identity.userId, cartelas: body['cartelas'] as unknown[] })
        : await deps.cartelas.registerList({ actorId: identity.userId, list: body['list'] as string });
      return jsonResponse(201, { deckId: r.deckId, numbers: [...r.numbers], codes: [...r.codes] });
    }, { fields: ['cartelas', 'list'] }),

    // GET /rounds/:roundId/sales: the sales of a round in the order they were sold.
    sales: route('cartela.view', async (_caller, _body, params) => {
      const roundId = idParam(params['roundId'], 'roundId');
      await mustRound(roundId);
      const sales = (await deps.sales.list(roundId)).map(saleDto);
      return jsonResponse(200, { roundId, saleCount: sales.length, playerCount: await deps.sales.playerCount(roundId), sales });
    }),

    // POST /rounds/:roundId/sales { cartela, playerLabel, clientRequestId }: 201 for a new sale, 200 for a replay of the same request.
    // The price is the round's snapshot and the seller is the caller: neither can be sent.
    // B1: the caller's role goes with it, for the new-business check (account, suspension, subscription) inside the transaction.
    sell: route('cartela.sell', async ({ identity, role }, body, params) => {
      const roundId = idParam(params['roundId'], 'roundId');
      const r = await deps.sales.sell({
        actorId: identity.userId,
        role,
        roundId,
        cartela: body['cartela'],
        playerLabel: body['playerLabel'],
        clientRequestId: body['clientRequestId'],
      });
      if (r.replayed) return jsonResponse(200, { replayed: true, sale: saleDto(r.sale) });
      return jsonResponse(201, { replayed: false, sale: saleDto(r.sale), newPlayer: r.newPlayer, playerCount: r.playerCount });
    }, { fields: ['cartela', 'playerLabel', 'clientRequestId'] }),
  } satisfies Record<string, Handler>;
}
