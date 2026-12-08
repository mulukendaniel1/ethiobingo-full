// Mounts the card deck routes (src/routes/decks.ts, P5-B1) as an Elysia plugin: createApp(cfg, deps).use(deckRoutes(...)).
// parse: 'none' leaves the body unread, so src/http/request.ts is the only body parser and its size and field limits always apply.
// Every non-GET route runs its handler inside withSession, so its writes are fenced on the caller's token (src/http/logoutRoutes.ts).
import { Elysia } from 'elysia';
import { createDeckHandlers, type DeckRouteDeps } from '../routes/decks.ts';
import { withSession } from './logoutRoutes.ts';

export function deckRoutes(deps: DeckRouteDeps) {
  const h = createDeckHandlers(deps);
  const none = { parse: 'none' } as const;
  return new Elysia({ name: 'physical-decks' })
    .get('/decks', ({ request }) => h.list(request))
    // The card range is the only query input; it is handed over as two plain values next to the path parameter.
    .get('/decks/:deckId/cards', ({ request, params, query }) => h.cards(request, { deckId: params.deckId, from: query['from'], to: query['to'] }))
    .post('/decks', ({ request }) => withSession(request, () => h.create(request)), none)
    .post('/decks/:deckId/activate', ({ request, params }) => withSession(request, () => h.activate(request, params)), none);
}
