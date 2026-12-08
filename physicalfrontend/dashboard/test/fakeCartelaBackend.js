// Stage S3d-2a: the cartela routes added to test/fakeBackend.js (S3d-1, frozen) through its `over` table, without changing it.
// Each route decides with the backend's own code, imported read-only: the list parser and the cartela rules
// (domain/cartela.ts), the service's checks in the same order (services/cartelaService.ts registerList / register and
// #registerNumbers: the length limit, rejected pieces, empty, then all or nothing), its error classes, and the route's own
// answers (routes/cartelas.ts: cartelaDto, saleDto, registrationError, and errors.ts for everything else).
//   GET /cartelas, POST /cartelas, GET /rounds/:id/sales (read: the S3d-2a tab reads the sold numbers)
//   P5-B1: GET /decks, POST /decks, POST /decks/:deckId/activate, answered with routes/decks.ts deckDto. One active deck D1 by
//   default (opts.decks: false for none). The PIN is DECK_PIN; a repeated clientRequestId answers 200 with the same deck and
//   creates nothing. fakeBackend routes only /rounds/:id by pattern, so each activate path is its own key (decks 1 to 9).
// A sale is made "elsewhere" (selling is S3d-2b) with sellElsewhere: it is stored here and fakeBackend's sell(1) counts it and
// sends the real sales.changed event.
import { AT, json } from './fakeBackend.js';

const BACKEND = new URL('../../../physicalbackend/src/', import.meta.url);
const load = (p) => import(new URL(p, BACKEND).href);
const { formatCartelaCode, parseNumberList, resolveCartela, CARTELA_MAX } = await load('domain/cartela.ts');
const { CartelaAlreadyRegisteredError, CartelaValidationError, MAX_LIST_LENGTH } = await load('services/cartelaService.ts');
const { RoundNotFoundError } = await load('services/roundService.ts');
const { cartelaDto, registrationError, saleDto } = await load('routes/cartelas.ts');
const { RequestInputError } = await load('http/request.ts');
const { deckDto } = await load('routes/decks.ts');

export const DECK_PIN = '482916';

const MAX_ECHO = 32; // cartelaService.ts
const echo = (value) => {
  const s = typeof value === 'string' ? value : typeof value === 'number' ? String(value) : `<${value === null ? 'null' : typeof value}>`;
  return s.length > MAX_ECHO ? `${s.slice(0, MAX_ECHO)}...` : s;
};

/**
 * @param {ReturnType<typeof import('./fakeBackend.js').fakeBackend>} be
 * @param {{ registered?: number[], registeredBy?: string }} [opts]
 */
export function withCartelas(be, opts = {}) {
  const cartelas = new Map(); // number -> RegisteredCartela
  const sales = new Map(); // roundId -> SaleRecord[]
  const add = (n, by) => cartelas.set(n, { number: n, code: formatCartelaCode(n), deckId: decks.activeDeckId ?? 1, registeredAt: AT, registeredBy: by });
  const deckOf = (id, status) => ({ id, label: `D${id}`, status, cardCount: 400, deckHash: 'a'.repeat(64), createdAt: AT, createdBy: 'u_seed_admin', activatedAt: status === 'pending' ? null : AT, retiredAt: status === 'retired' ? AT : null });
  const decks = { activeDeckId: opts.decks === false ? null : 1, list: opts.decks === false ? [] : [deckOf(1, 'active')], creates: new Map(), activations: new Map() };
  for (const n of opts.registered ?? []) add(n, opts.registeredBy ?? 'u_seed_admin');

  // cartelaService.ts #registerNumbers: all or nothing
  const registerNumbers = (numbers) => {
    const sorted = [...numbers].sort((a, b) => a - b);
    if (sorted.length === 0) throw new CartelaValidationError([{ index: null, input: '', reason: 'empty' }]);
    const refused = sorted.filter((n) => cartelas.has(n));
    if (refused.length > 0) throw new CartelaAlreadyRegisteredError(refused);
    for (const n of sorted) add(n, 'u1');
    return { numbers: sorted, codes: sorted.map(formatCartelaCode) };
  };
  // cartelaService.ts registerList
  const registerList = (list) => {
    if (typeof list === 'string' && list.length > MAX_LIST_LENGTH) throw new CartelaValidationError([{ index: null, input: String(list.length), reason: 'too_long' }]);
    const parsed = parseNumberList(list);
    if (parsed.rejected.length > 0) throw new CartelaValidationError(parsed.rejected.map((piece) => ({ index: null, input: echo(piece), reason: 'list_piece' })));
    if (parsed.numbers.length === 0) throw new CartelaValidationError([{ index: null, input: echo(list), reason: 'empty' }]);
    return registerNumbers(parsed.numbers);
  };
  // cartelaService.ts register (the array form; the dashboard sends the list form only)
  const registerArray = (items) => {
    if (items.length === 0) throw new CartelaValidationError([{ index: null, input: '', reason: 'empty' }]);
    if (items.length > CARTELA_MAX) throw new CartelaValidationError([{ index: null, input: String(items.length), reason: 'too_many' }]);
    const invalid = [];
    const seen = new Set();
    for (let index = 0; index < items.length; index += 1) {
      const r = resolveCartela(items[index]);
      if (!r.ok) invalid.push({ index, input: echo(items[index]), reason: r.reason });
      else if (seen.has(r.number)) invalid.push({ index, input: echo(items[index]), reason: 'duplicate' });
      else seen.add(r.number);
    }
    if (invalid.length > 0) throw new CartelaValidationError(invalid);
    return registerNumbers([...seen]);
  };

  be.over['GET /cartelas'] = () => {
    const list = decks.activeDeckId === null ? [] : [...cartelas.values()].sort((a, b) => a.number - b.number).map(cartelaDto);
    return json(200, { deckId: decks.activeDeckId, count: list.length, cartelas: list });
  };
  // routes/decks.ts: body, then PIN, then the command
  const refuse = (status, code, error) => json(status, { error, code });
  const deckBody = (c) => {
    const id = c.body?.clientRequestId;
    if (typeof id !== 'string' || !/^[A-Za-z0-9_-]{8,64}$/.test(id)) return refuse(422, 'invalid_input', 'clientRequestId must be 8 to 64 letters, digits, - or _');
    if (c.body.pin === undefined) return refuse(403, 'pin_required', 'this action needs your PIN');
    if (c.body.pin !== DECK_PIN) return refuse(403, 'pin_rejected', 'wrong PIN');
    return null;
  };
  be.over['GET /decks'] = () => json(200, { activeDeckId: decks.activeDeckId, decks: [...decks.list].reverse().map(deckDto) });
  be.over['POST /decks'] = (c) => {
    const no = deckBody(c);
    if (no !== null) return no;
    const prior = decks.creates.get(c.body.clientRequestId);
    if (prior !== undefined) return json(200, { replayed: true, deck: deckDto(prior) });
    if (decks.list.some((d) => d.status === 'pending')) return refuse(409, 'deck_pending_activation', 'a new deck is waiting to be activated');
    const d = deckOf(decks.list.length + 1, 'pending');
    decks.list.push(d);
    decks.creates.set(c.body.clientRequestId, d);
    return json(201, { replayed: false, deck: deckDto(d) });
  };
  for (let id = 1; id <= 9; id += 1) {
    be.over[`POST /decks/${id}/activate`] = (c) => {
      const no = deckBody(c);
      if (no !== null) return no;
      const prior = decks.activations.get(c.body.clientRequestId);
      if (prior !== undefined) return json(200, { replayed: true, deck: deckDto(prior.deck), previousDeckId: prior.previousDeckId }); // the original result
      const d = decks.list.find((x) => x.id === id);
      if (d === undefined) return refuse(404, 'deck_not_found', `deck ${id} does not exist`);
      if (be.state.live !== null) return refuse(409, 'deck_round_live', 'a round is live');
      if (d.status === 'active') return refuse(409, 'deck_already_active', 'the deck is already active');
      if (d.status === 'retired') return refuse(409, 'deck_retired', 'the deck is retired');
      const previousDeckId = decks.activeDeckId;
      for (const x of decks.list) if (x.status === 'active') Object.assign(x, { status: 'retired', retiredAt: AT });
      Object.assign(d, { status: 'active', activatedAt: AT });
      decks.activeDeckId = id;
      decks.activations.set(c.body.clientRequestId, { deck: d, previousDeckId });
      cartelas.clear(); // the new deck starts with no registered cartela
      return json(200, { replayed: false, deck: deckDto(d), previousDeckId });
    };
  }
  // routes/cartelas.ts register, with its readJsonObject field check and registrationError
  be.over['POST /cartelas'] = (c) => {
    try {
      for (const k of Object.keys(c.body)) if (!['cartelas', 'list'].includes(k)) throw new RequestInputError(400, 'unknown_field', 'the body has a field this request does not accept', k);
      const hasArray = c.body.cartelas !== undefined;
      const hasList = c.body.list !== undefined;
      if (hasArray === hasList) throw new RequestInputError(400, 'invalid_body', 'send either cartelas (an array) or list (a number list), not both');
      if (hasArray && !Array.isArray(c.body.cartelas)) throw new RequestInputError(400, 'invalid_body', 'cartelas must be an array', 'cartelas');
      if (hasList && typeof c.body.list !== 'string') throw new RequestInputError(400, 'invalid_body', 'list must be a string such as "1-20, 35"', 'list');
      if (decks.activeDeckId === null) return refuse(409, 'no_active_deck', 'no card deck is active: the main admin must activate one first');
      const r = hasArray ? registerArray(c.body.cartelas) : registerList(c.body.list);
      return json(201, { numbers: [...r.numbers], codes: [...r.codes] });
    } catch (err) {
      const res = registrationError(err);
      if (res !== null) return res;
      throw err; // errors.ts, through fakeBackend
    }
  };
  be.over['GET /rounds/:id/sales'] = (c) => {
    if (!be.state.rounds.has(c.id)) throw new RoundNotFoundError(c.id);
    const list = sales.get(c.id) ?? [];
    return json(200, { roundId: c.id, saleCount: list.length, playerCount: new Set(list.map((s) => s.playerLabel)).size, sales: list.map(saleDto) });
  };

  return {
    cartelas,
    sales,
    decks,
    /** Another operator registers these numbers (no event: registrations never become one). */
    registerElsewhere(numbers) {
      return registerNumbers(numbers);
    },
    /** A sale of the live round made elsewhere: stored, counted and announced (sales.changed) by fakeBackend. */
    sellElsewhere(cartelaNumber, playerLabel = 'Abebe Kebede') {
      const live = be.state.live;
      if (live === null) throw new Error('no live round');
      const list = sales.get(live) ?? [];
      list.push({ id: `s_${list.length + 1}`, roundId: live, cartelaNumber, cartelaCode: formatCartelaCode(cartelaNumber), playerLabel, priceSantim: 1000, clientRequestId: `req_${live}_${list.length + 1}`, soldBy: 'u_other_operator', soldAt: AT });
      sales.set(live, list);
      be.sell(1);
    },
  };
}
