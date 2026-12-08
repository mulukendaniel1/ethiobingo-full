// Card deck routes (P5-B1). Plain Request -> Response handlers; src/http/deckRoutes.ts mounts them in Elysia.
//   GET  /decks                       cartela.view       every deck, newest first, and the active deck id
//   GET  /decks/:deckId/cards         cartela.view       the stored cards ?from=1&to=400 of a deck
//   POST /decks                       card.deck.manage   create a deck { clientRequestId, pin }: main admin, fresh check, PIN
//   POST /decks/:deckId/activate      card.deck.manage   activate a deck { clientRequestId, pin }: main admin, fresh check, PIN
// Order in every handler: access (authentication, role, permissions.ts, freshness) -> body -> ids and clientRequestId -> PIN -> work.
// Input is checked before the PIN, so a malformed request never spends a PIN attempt. No response holds a PIN or a hash of one.
import { jsonResponse } from '../auth/guard.ts';
import type { CardView, DeckView } from '../db/deckRepository.ts';
import { cellsToGrid } from '../domain/cardDeck.ts';
import type { Action } from '../domain/permissions.ts';
import { confirmPin, requireAccess, type AccessDeps, type AccessResult } from '../http/access.ts';
import { errorResponse } from '../http/errors.ts';
import { readJsonObject } from '../http/request.ts';
import { DeckInputError, DeckRangeError, parseDeckId, type DeckService } from '../services/deckService.ts';
import { formatCartelaCode } from '../domain/cartela.ts';

export interface DeckRouteDeps extends AccessDeps {
  readonly decks: DeckService;
}

type Caller = Extract<AccessResult, { ok: true }>;
type Handler = (request: Request, params?: Record<string, string | undefined>) => Promise<Response>;

const REQUEST_RE = /^[A-Za-z0-9_-]{8,64}$/;

export function deckDto(d: DeckView) {
  return {
    id: d.id,
    label: d.label,
    status: d.status,
    cardCount: d.cardCount,
    deckHash: d.deckHash,
    createdAt: d.createdAt,
    createdBy: d.createdBy,
    activatedAt: d.activatedAt,
    retiredAt: d.retiredAt,
  };
}

export function cardDto(c: CardView) {
  return { deckId: c.deckId, number: c.number, code: formatCartelaCode(c.number), cells: [...c.cells], grid: cellsToGrid(c.cells), fingerprint: c.fingerprint };
}

function deckIdOf(params: Record<string, string | undefined>): number {
  const id = parseDeckId(params['deckId']);
  if (id === null) throw new DeckInputError('deckId', 'deck id must be a whole number from 1');
  return id;
}

function requestIdOf(body: Record<string, unknown>): string {
  const v = body['clientRequestId'];
  if (typeof v !== 'string' || !REQUEST_RE.test(v)) throw new DeckInputError('clientRequestId', 'clientRequestId must be 8 to 64 characters: letters, digits, _ -');
  return v;
}

// from and to (the ?from=&to= of GET /decks/:deckId/cards, passed in by src/http/deckRoutes.ts) as whole numbers. Missing: the whole
// deck. Nothing in them takes part in who the caller is or what they may do.
function rangeOf(params: Record<string, string | undefined>): { readonly from: number; readonly to: number } {
  const num = (raw: string | undefined, fallback: number): number => {
    if (raw === undefined) return fallback;
    if (!/^[0-9]{1,3}$/.test(raw)) throw new DeckRangeError();
    return Number(raw);
  };
  return { from: num(params['from'], 1), to: num(params['to'], 400) };
}

export function createDeckHandlers(deps: DeckRouteDeps) {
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
    // GET /decks
    list: route('cartela.view', async () => {
      const r = await deps.decks.list();
      return jsonResponse(200, { activeDeckId: r.activeDeckId, decks: r.decks.map(deckDto) });
    }),

    // GET /decks/:deckId/cards?from=&to=
    cards: route('cartela.view', async (_caller, _body, params) => {
      const deckId = deckIdOf(params);
      const { from, to } = rangeOf(params);
      const cards = await deps.decks.cards(deckId, from, to);
      return jsonResponse(200, { deckId, from, to, cards: cards.map(cardDto) });
    }),

    // POST /decks { clientRequestId, pin }: 201 for a new deck, 200 for a repeat of the same request.
    create: route('card.deck.manage', async ({ identity }, body) => {
      const r = await deps.decks.create({ actorId: identity.userId, clientRequestId: body['clientRequestId'] });
      return jsonResponse(r.replayed ? 200 : 201, { replayed: r.replayed, deck: deckDto(r.deck) });
    }, { fields: ['clientRequestId', 'pin'], check: (body) => void requestIdOf(body) }),

    // POST /decks/:deckId/activate { clientRequestId, pin }
    activate: route('card.deck.manage', async ({ identity }, body, params) => {
      const r = await deps.decks.activate({ actorId: identity.userId, deckId: deckIdOf(params), clientRequestId: body['clientRequestId'] });
      return jsonResponse(200, { replayed: r.replayed, deck: deckDto(r.deck), previousDeckId: r.previousDeckId });
    }, {
      fields: ['clientRequestId', 'pin'],
      check: (body, params) => {
        deckIdOf(params);
        requestIdOf(body);
      },
    }),
  } satisfies Record<string, Handler>;
}

