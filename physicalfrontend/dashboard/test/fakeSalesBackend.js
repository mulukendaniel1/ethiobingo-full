// Stage S3d-2b: the sale routes added to test/fakeBackend.js (S3d-1) and test/fakeCartelaBackend.js (S3d-2a), both frozen,
// through the `over` table, without changing them. A sale is decided by the backend's own SaleService
// (physicalbackend/src/services/saleService.ts), imported read-only and run over in-memory stores: its checks in its order
// (input, the round lock, the request id before the round state, checkSale, the player limit), its error classes and, through
// errors.ts, every status, code, field, reason and message. The answers are the route's own (routes/cartelas.ts saleDto).
//   POST /rounds/:id/sales   the real service; then the real sales.changed event (fakeBackend sell(1))
//   GET  /rounds/:id/sales   replaces fakeCartelaBackend's: players counted by player key, as the backend does
//   GET  /rounds             newest first, ?limit=N
// Player identity is PostgreSQL's (migration 0003: physical_player_label, then physical_player_key = lower, NFC); here it is
// the same steps in JavaScript, which match it for Latin and Ethiopic labels.
// The seller is the caller: Authorization 'Bearer other' is another operator, any other token the account of GET /session.
// Test controls: holdEvents (a committed sale's event waits until deliverHeld), commitAs (a sale committed by the backend
// outside any dashboard request, such as an earlier request that took long), closeRound (the round is cancelled, with its
// event), pushSalesChanged (a delayed sales.changed for a round).
import { AT, json } from './fakeBackend.js';

const BACKEND = new URL('../../../physicalbackend/src/', import.meta.url);
const load = (p) => import(new URL(p, BACKEND).href);
const { SaleService } = await load('services/saleService.ts');
const { saleDto } = await load('routes/cartelas.ts');
const { RequestInputError } = await load('http/request.ts');
const { RoundNotFoundError } = await load('services/roundService.ts');
const { formatCartelaCode } = await load('domain/cartela.ts');
const { mapAuditRow } = await load('realtime/auditEvents.ts');
const { formatSseEvent } = await load('realtime/events.ts');

const labelOf = (raw) => raw.normalize('NFC').replace(/\s+/gu, ' ').replace(/^ +| +$/g, ''); // physical_player_label
const keyOf = (raw) => labelOf(raw).toLowerCase().normalize('NFC'); // physical_player_key
export const OTHER_OPERATOR = 'u_other_operator';

/**
 * @param {ReturnType<typeof import('./fakeBackend.js').fakeBackend>} be
 * @param {ReturnType<typeof import('./fakeCartelaBackend.js').withCartelas>} cb
 */
export function withSales(be, cb) {
  const listOf = (roundId) => (cb.sales.get(roundId) ?? []).map((s) => ({ ...s, playerKey: s.playerKey ?? keyOf(s.playerLabel) }));
  let n = 0;
  const store = {
    async insertSale(x) {
      n += 1;
      const rec = { id: x.id, roundId: x.roundId, cartelaNumber: x.cartelaNumber, cartelaCode: formatCartelaCode(x.cartelaNumber), playerLabel: labelOf(x.rawPlayerLabel), playerKey: keyOf(x.rawPlayerLabel), priceSantim: x.priceSantim, clientRequestId: x.clientRequestId, soldBy: x.soldBy, soldAt: `2026-11-20T10:${String(n % 60).padStart(2, '0')}:00.000Z` };
      cb.sales.set(x.roundId, [...(cb.sales.get(x.roundId) ?? []), rec]);
      return rec;
    },
    findByRequestId: async (roundId, id) => listOf(roundId).find((s) => s.clientRequestId === id) ?? null,
    findActiveByCartela: async (roundId, number) => listOf(roundId).find((s) => s.cartelaNumber === number) ?? null,
    playerKeyOf: async (raw) => keyOf(raw) || null,
    hasPlayer: async (roundId, raw) => listOf(roundId).some((s) => s.playerKey === keyOf(raw)),
    distinctPlayers: async (roundId) => new Set(listOf(roundId).map((s) => s.playerKey)).size,
    list: async (roundId) => listOf(roundId),
    count: async (roundId) => listOf(roundId).length,
  };
  // one unit of work at a time, as the round row lock makes it; a failed one leaves the sales as they were
  let queue = Promise.resolve();
  const uow = {
    run(fn) {
      const next = queue.then(async () => {
        const before = new Map([...cb.sales].map(([k, v]) => [k, [...v]]));
        try {
          return await fn({ audit: { append: async () => ({ seq: 0 }) } });
        } catch (err) {
          cb.sales.clear();
          for (const [k, v] of before) cb.sales.set(k, v);
          throw err;
        }
      });
      queue = next.catch(() => undefined);
      return next;
    },
  };
  const rounds = { lockById: async (id) => be.state.rounds.get(id) ?? null, findById: async (id) => be.state.rounds.get(id) ?? null };
  // B1: the new-business check is not what these flows test; an entitled operator (the fake has no database to read).
  const entitlement = async () => ({ onAllowlist: true, gateEnabled: false, subscription: null, now: new Date() });
  const service = new SaleService({ entitlement, uow, db: {}, sales: () => store, rounds: () => rounds, cartelas: () => ({ isRegistered: async (num) => cb.cartelas.has(num) }) });

  const held = [];
  const fake = { holdEvents: false, service };

  const push = (action, payload, r) => {
    be.state.seq += 1;
    const m = mapAuditRow({ seq: be.state.seq, at: AT, action, roundId: r.id, payload: JSON.stringify(payload), drawMode: r.drawMode, drawnCount: be.drawsOf(r.id).length, soldCount: (cb.sales.get(r.id) ?? []).length });
    if (!m.ok) throw new Error(`fake sales backend: event not mapped: ${m.why}`);
    const wire = formatSseEvent(m.event);
    for (const s of be.streams) s.push(wire);
  };
  /** The sales.changed of a committed sale: now, or held until deliverHeld. */
  const afterCommit = (roundId) => {
    if (fake.holdEvents) {
      be.state.soldCount += roundId === be.state.live ? 1 : 0;
      held.push(roundId);
    } else if (roundId === be.state.live) {
      be.sell(1);
    }
  };
  const sellAs = async (actorId, roundId, body) => {
    const r = await service.sell({ actorId, roundId, cartela: body.cartela, playerLabel: body.playerLabel, clientRequestId: body.clientRequestId });
    if (!r.replayed) afterCommit(roundId);
    return r;
  };

  be.over['POST /rounds/:id/sales'] = async (c) => {
    for (const k of Object.keys(c.body)) if (!['cartela', 'playerLabel', 'clientRequestId'].includes(k)) throw new RequestInputError(400, 'unknown_field', 'the body has a field this request does not accept', k);
    const r = await sellAs(c.auth === 'Bearer other' ? OTHER_OPERATOR : be.state.session.userId, c.id, c.body);
    if (r.replayed) return json(200, { replayed: true, sale: saleDto(r.sale) });
    return json(201, { replayed: false, sale: saleDto(r.sale), newPlayer: r.newPlayer, playerCount: r.playerCount });
  };
  be.over['GET /rounds/:id/sales'] = async (c) => {
    if (!be.state.rounds.has(c.id)) throw new RoundNotFoundError(c.id);
    const list = await store.list(c.id);
    return json(200, { roundId: c.id, saleCount: list.length, playerCount: await store.distinctPlayers(c.id), sales: list.map(saleDto) });
  };
  be.over['GET /rounds'] = (c) => {
    const limit = Number(new URL(c.url).searchParams.get('limit') ?? '50');
    const list = [...be.state.rounds.values()].sort((a, b) => b.roundNumber - a.roundNumber).slice(0, limit);
    return json(200, { rounds: list.map((r) => ({ ...r })) });
  };

  return Object.assign(fake, {
    /** A sale the backend commits outside any dashboard request (the seller, the round and the body are given). */
    commitAs: sellAs,
    /** The held sales.changed events, now, in order. */
    deliverHeld() {
      for (const roundId of held.splice(0)) push('sale.created', {}, be.state.rounds.get(roundId));
    },
    /** A delayed sales.changed for a round, as a replay after a reconnect would bring it. */
    pushSalesChanged(roundId) {
      push('sale.created', {}, be.state.rounds.get(roundId));
    },
    /** The round is cancelled, with its round.cancelled event (selling stops; the sales stay). */
    closeRound(roundId) {
      const r = be.state.rounds.get(roundId);
      const next = { ...r, state: 'cancelled', endedAt: AT, cancelReason: 'test', version: r.version + 1 };
      be.state.rounds.set(roundId, next);
      push('round.cancelled', { from: r.state, to: 'cancelled' }, next);
    },
    /** A sale of the live round by another operator, through the real service and its event. */
    sellElsewhere(cartela, playerLabel = 'Abebe Kebede') {
      return sellAs(OTHER_OPERATOR, be.state.live, { cartela, playerLabel, clientRequestId: `elsewhere_${cartela}_${be.state.live}` });
    },
  });
}
