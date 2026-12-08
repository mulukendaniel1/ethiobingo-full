// Cartela sales (Stage 4E): sell one cartela of the selling round to one player, read the sales of a round.
//
// One sale = one UnitOfWork transaction, in the lock order UnitOfWork asks for:
//   0. validate everything BEFORE the transaction: actor, round id, cartela (number or printed code), player label, clientRequestId.
//      An invalid request never takes a connection.
//   1. lock the round row FOR UPDATE (PostgresRoundRepository.lockById). Sales of one round queue here behind each other and behind
//      start and cancel, which lock the same row, so every check below is exact: under READ COMMITTED each later statement sees
//      every sale that committed before this transaction got the lock.
//   2. clientRequestId already used in this round: a replay. Checked BEFORE the state, so a request repeated after selling closed
//      still gets its original answer. Same request (actor, cartela, player): the original sale, replayed: true, nothing written.
//      Anything else: SaleIdempotencyError (409). A replay never writes a sale or an audit record.
//   2b. B1, the new-business check (src/services/newBusiness.ts): the seller's account, subscription suspension and, while the gate
//      is on, an active subscription, on rows locked FOR SHARE. After the replay, so a sale made before the refusal still answers.
//   3. checkSale() (src/domain/cartela.ts) on the LOCKED state: selling, registered, not sold in this round.
//   4. player limit: a player not yet in the round is refused once the round has player_limit distinct players. Known players may buy
//      more cartelas. Whether a label is a known player is decided by PostgreSQL (physical_player_key), never here.
//   5. insert the sale; the price is the round's snapshot (salesRepository.ts; the 0003 trigger checks all of this again)
//   6. one sale.created audit record: { saleId, cartelaNumber, priceSantim, newPlayer, playerCount } and nothing else
//   7. COMMIT. Migration 0003 refuses the commit unless step 6 matches the sale.
// Anything that fails rolls the whole sale back.
//
// Privacy. A player label may be a name or a phone number. It is never put into an audit payload, an error, or a log line, and the
// player key is never returned at all. Refused database writes arrive as SaleWriteError (cleaned in salesRepository.ts).
//
// Permissions. Routes call authorize(role, 'cartela.sell') before calling this service (operator action, no fresh check, no PIN).
import { randomUUID } from 'node:crypto';
import { checkSale, formatCartelaCode, resolveCartela, type CartelaInputFailure } from '../domain/cartela.ts';
import type { RoundState } from '../domain/roundStateMachine.ts';
import { PostgresDeckRepository } from '../db/deckRepository.ts';
import type { SqlQueryable } from '../db/pgTypes.ts';
import { PostgresRoundRepository, type RoundStore } from '../db/roundRepository.ts';
import { CLIENT_REQUEST_ID_RE, PLAYER_LABEL_MAX, PostgresSalesRepository, SaleWriteError, type SaleStore, type SaleView } from '../db/salesRepository.ts';
import type { TxRunner } from './roundService.ts';
import type { Role } from '../domain/permissions.ts';
import { postgresEntitlement, type EntitlementReader } from '../db/entitlementRepository.ts';
import { enforceNewBusiness } from './newBusiness.ts';

export const SALE_CREATED_ACTION = 'sale.created';
export const PLAYER_LABEL_RAW_MAX = 200; // UTF-16 units of raw input accepted before normalization; bounds the work and the request

const ACTOR_RE = /^[A-Za-z0-9_.:-]{1,64}$/; // physical_sales_actor_ck and the audit actor rule
const ROUND_ID_RE = /^[A-Za-z0-9_.:-]{1,64}$/; // physical_rounds_id_ck

// The same rule as migration 0003 (physical_player_label() and physical_sales_label_*_ck), checked here only to refuse early with a
// clear reason. The database applies the rule again to what it stores and is the authority; test/pg.sale.test.ts compares the two.
const LETTERS = '0-9A-Za-z\\u00c0-\\u00d6\\u00d8-\\u00f6\\u00f8-\\u024f\\u1200-\\u135a\\u1380-\\u138f\\u2d80-\\u2dde\\uab01-\\uab2e';
const LABEL_CHARS_RE = new RegExp(`^[${LETTERS} .'-]+$`, 'u');
const LABEL_LETTER_RE = new RegExp(`[${LETTERS}]`, 'u');

export type SaleServiceErrorCode =
  | 'invalid_actor'
  | 'invalid_input'
  | 'round_not_found'
  | 'round_not_selling'
  | 'not_registered'
  | 'already_sold'
  | 'player_limit_reached'
  | 'idempotency_conflict';

export class SaleServiceError extends Error {
  readonly code: SaleServiceErrorCode;
  constructor(code: SaleServiceErrorCode, message: string) {
    super(message);
    this.name = 'SaleServiceError';
    this.code = code;
  }
}

export class SaleActorError extends SaleServiceError {
  constructor() {
    super('invalid_actor', 'actor id must be 1 to 64 characters: letters, digits, _ . : -');
    this.name = 'SaleActorError';
  }
}

export type SaleInputField = 'roundId' | 'cartela' | 'playerLabel' | 'clientRequestId';
export type PlayerLabelFailure = 'empty' | 'too_long' | 'invalid_characters';
export type SaleInputReason = CartelaInputFailure | PlayerLabelFailure | 'invalid';

// Never echoes the refused value: for the label that would put personal data into an error.
export class SaleInputError extends SaleServiceError {
  readonly field: SaleInputField;
  readonly reason: SaleInputReason;
  constructor(field: SaleInputField, reason: SaleInputReason, message: string) {
    super('invalid_input', message);
    this.name = 'SaleInputError';
    this.field = field;
    this.reason = reason;
  }
}

export class SaleRoundNotFoundError extends SaleServiceError {
  constructor(roundId: string) {
    super('round_not_found', `round ${roundId} does not exist`);
    this.name = 'SaleRoundNotFoundError';
  }
}

export class SaleRoundNotSellingError extends SaleServiceError {
  readonly state: RoundState; // the locked state
  constructor(roundId: string, state: RoundState) {
    super('round_not_selling', `round ${roundId} is ${state}: cartelas can be sold only while it is selling`);
    this.name = 'SaleRoundNotSellingError';
    this.state = state;
  }
}

export class SaleNotRegisteredError extends SaleServiceError {
  readonly cartelaNumber: number;
  constructor(cartelaNumber: number) {
    super('not_registered', `cartela ${cartelaNumber} is not registered`);
    this.name = 'SaleNotRegisteredError';
    this.cartelaNumber = cartelaNumber;
  }
}

export class SaleAlreadySoldError extends SaleServiceError {
  readonly cartelaNumber: number;
  constructor(cartelaNumber: number) {
    super('already_sold', `cartela ${cartelaNumber} is already sold in this round`);
    this.name = 'SaleAlreadySoldError';
    this.cartelaNumber = cartelaNumber;
  }
}

export class SalePlayerLimitError extends SaleServiceError {
  readonly playerLimit: number;
  constructor(playerLimit: number) {
    super('player_limit_reached', `the round already has ${playerLimit} players: only a player already in the round can buy more cartelas`);
    this.name = 'SalePlayerLimitError';
    this.playerLimit = playerLimit;
  }
}

// The clientRequestId was already used in this round for a different sale (another cartela, player or seller). HTTP 409.
export class SaleIdempotencyError extends SaleServiceError {
  readonly clientRequestId: string;
  readonly saleId: string; // the sale that owns the id
  constructor(clientRequestId: string, saleId: string) {
    super('idempotency_conflict', `clientRequestId ${clientRequestId} was already used in this round for a different sale (${saleId})`);
    this.name = 'SaleIdempotencyError';
    this.clientRequestId = clientRequestId;
    this.saleId = saleId;
  }
}

// What a caller gets back. The player key is internal and never part of it.
export interface SaleRecord {
  readonly id: string;
  readonly roundId: string;
  readonly cartelaNumber: number;
  readonly cartelaCode: string; // printed code PB-ddd-c
  readonly playerLabel: string; // as the database normalized and stored it
  readonly priceSantim: number;
  readonly clientRequestId: string;
  readonly soldBy: string;
  readonly soldAt: string;
}

export type SaleResult =
  | { readonly replayed: false; readonly sale: SaleRecord; readonly newPlayer: boolean; readonly playerCount: number; readonly auditSeq: number }
  | { readonly replayed: true; readonly sale: SaleRecord };

// Read-only lookup of registered cartelas, so unit tests can pass a fake. P5-B1: "registered" means registered in the round's own deck
// (physical_deck_cartelas). A round without a deck (created before migration 0008) has no registered cartela. The cartela number
// stays the first argument (the pre-P5-B1 signature, so an existing one-argument lookup still fits); the round's deck is the second.
// The default lookup below checks the deck; the trigger physical_sales_deck_check refuses a sale outside the round's deck anyway.
export interface CartelaLookup {
  isRegistered(cartelaNumber: number, deckId: number | null): Promise<boolean>;
}

export interface SaleServiceOptions {
  readonly uow: TxRunner; // every write
  readonly db: SqlQueryable; // reads (the pool)
  readonly sales?: (db: SqlQueryable) => SaleStore; // default: PostgresSalesRepository
  readonly rounds?: (db: SqlQueryable) => Pick<RoundStore, 'lockById' | 'findById'>; // default: PostgresRoundRepository
  readonly cartelas?: (db: SqlQueryable) => CartelaLookup; // default: physical_deck_cartelas through PostgresDeckRepository
  readonly newId?: () => string; // default: randomUUID
  readonly entitlement?: EntitlementReader; // B1; default: the PostgreSQL reader (enforced)
}

// Early check of a raw label with the database's rule. Returns the form the database will store, for the length check only:
// the stored label and the identity always come from PostgreSQL.
export function validatePlayerLabel(value: unknown): { readonly ok: true; readonly label: string } | { readonly ok: false; readonly reason: PlayerLabelFailure } {
  if (typeof value !== 'string') return { ok: false, reason: 'empty' };
  if (value.length > PLAYER_LABEL_RAW_MAX) return { ok: false, reason: 'too_long' };
  // \s is exactly the whitespace set of physical_player_label() (checked over every code point before Phase 3).
  const label = value.normalize('NFC').replace(/\s+/gu, ' ').replace(/^ +| +$/g, '');
  if (label === '') return { ok: false, reason: 'empty' };
  if ([...label].length > PLAYER_LABEL_MAX) return { ok: false, reason: 'too_long' };
  if (!LABEL_CHARS_RE.test(label) || !LABEL_LETTER_RE.test(label)) return { ok: false, reason: 'invalid_characters' };
  return { ok: true, label };
}

export function validateClientRequestId(value: unknown): value is string {
  return typeof value === 'string' && CLIENT_REQUEST_ID_RE.test(value);
}

const LABEL_MESSAGES: Readonly<Record<PlayerLabelFailure, string>> = {
  empty: 'a player label is required',
  too_long: `a player label is at most ${PLAYER_LABEL_MAX} characters after spaces are trimmed and collapsed`,
  invalid_characters: "a player label may contain Latin or Ethiopic letters, digits, spaces and . - ' only, and at least one letter or digit",
};

const LABEL_CONSTRAINTS: ReadonlySet<string> = new Set(['physical_sales_label_1_form_ck', 'physical_sales_label_2_length_ck', 'physical_sales_label_3_chars_ck']);

function toRecord(s: SaleView): SaleRecord {
  return {
    id: s.id,
    roundId: s.roundId,
    cartelaNumber: s.cartelaNumber,
    cartelaCode: formatCartelaCode(s.cartelaNumber),
    playerLabel: s.playerLabel,
    priceSantim: s.priceSantim,
    clientRequestId: s.clientRequestId,
    soldBy: s.soldBy,
    soldAt: s.soldAt,
  };
}

// Thrown inside the transaction to end it without writing (UnitOfWork refuses a commit without an audit record, and a replay must
// not write one). It carries no label. Caught in sell() and turned into the replay result.
class ReplaySignal extends Error {
  readonly sale: SaleView;
  constructor(sale: SaleView) {
    super('replay');
    this.name = 'ReplaySignal';
    this.sale = sale;
  }
}

// The checks in sell() run on the locked round, so the database should never need to refuse. When it does, say why in service terms;
// anything else stays the cleaned SaleWriteError.
function explainWriteError(err: SaleWriteError, cartelaNumber: number): Error {
  if (err.code === '23505' && err.constraint === 'physical_sales_cartela_uq') return new SaleAlreadySoldError(cartelaNumber);
  if (err.code === '23503' && err.constraint === 'physical_sales_cartela_fk') return new SaleNotRegisteredError(cartelaNumber);
  if (err.code === '23514' && err.constraint === 'physical_sales_deck_registered') return new SaleNotRegisteredError(cartelaNumber);
  if (err.code === '23514' && err.constraint !== null && LABEL_CONSTRAINTS.has(err.constraint)) {
    const reason: PlayerLabelFailure = err.constraint === 'physical_sales_label_2_length_ck' ? 'too_long' : 'invalid_characters';
    return new SaleInputError('playerLabel', reason, LABEL_MESSAGES[reason]);
  }
  return err;
}

function assertRoundId(roundId: unknown): asserts roundId is string {
  if (typeof roundId !== 'string' || !ROUND_ID_RE.test(roundId)) throw new SaleInputError('roundId', 'invalid', 'round id must be 1 to 64 characters: letters, digits, _ . : -');
}

export class SaleService {
  readonly #uow: TxRunner;
  readonly #db: SqlQueryable;
  readonly #sales: (db: SqlQueryable) => SaleStore;
  readonly #rounds: (db: SqlQueryable) => Pick<RoundStore, 'lockById' | 'findById'>;
  readonly #cartelas: (db: SqlQueryable) => CartelaLookup;
  readonly #newId: () => string;
  readonly #entitlement: EntitlementReader;

  constructor(opts: SaleServiceOptions) {
    this.#uow = opts.uow;
    this.#db = opts.db;
    this.#sales = opts.sales ?? ((q) => new PostgresSalesRepository(q));
    this.#rounds = opts.rounds ?? ((q) => new PostgresRoundRepository(q));
    this.#cartelas =
      opts.cartelas ??
      ((q) => ({ isRegistered: async (n, deckId) => typeof deckId === 'number' && (await new PostgresDeckRepository(q).isRegistered(deckId, n)) }));
    this.#newId = opts.newId ?? randomUUID;
    this.#entitlement = opts.entitlement ?? postgresEntitlement;
  }

  // Sells one cartela. `cartela` is a number 1 to 400 or a printed code; `playerLabel` is the label as the operator typed it.
  async sell(cmd: {
    readonly actorId: string;
    readonly roundId: string;
    readonly cartela: unknown;
    readonly playerLabel: unknown;
    readonly clientRequestId: unknown;
    readonly role?: Role; // B1: the caller's role from requireAccess; without one the seller is checked as an operator
  }): Promise<SaleResult> {
    const actorId = cmd.actorId;
    if (typeof actorId !== 'string' || !ACTOR_RE.test(actorId)) throw new SaleActorError();
    assertRoundId(cmd.roundId);
    const roundId = cmd.roundId;
    const c = resolveCartela(cmd.cartela);
    if (!c.ok) throw new SaleInputError('cartela', c.reason, 'cartela must be a number from 1 to 400 or a printed code PB-ddd-c');
    const cartelaNumber = c.number;
    const label = validatePlayerLabel(cmd.playerLabel);
    if (!label.ok) throw new SaleInputError('playerLabel', label.reason, LABEL_MESSAGES[label.reason]);
    const rawLabel = cmd.playerLabel as string;
    if (!validateClientRequestId(cmd.clientRequestId)) {
      throw new SaleInputError('clientRequestId', 'invalid', 'clientRequestId must be 8 to 64 characters: letters, digits, _ -');
    }
    const clientRequestId = cmd.clientRequestId;
    const saleId = this.#newId();

    // The replay check: same seller, same cartela, same player as PostgreSQL identifies players.
    const sameRequest = async (sales: SaleStore, prior: SaleView): Promise<boolean> =>
      prior.soldBy === actorId && prior.cartelaNumber === cartelaNumber && prior.playerKey === (await sales.playerKeyOf(rawLabel));

    try {
      return await this.#uow.run(async (tx): Promise<SaleResult> => {
        const sales = this.#sales(tx);
        const round = await this.#rounds(tx).lockById(roundId); // 1. business row lock
        if (round === null) throw new SaleRoundNotFoundError(roundId);

        const prior = await sales.findByRequestId(roundId, clientRequestId); // 2. replay, in any state
        if (prior !== null) {
          if (await sameRequest(sales, prior)) throw new ReplaySignal(prior);
          throw new SaleIdempotencyError(clientRequestId, prior.id);
        }

        await enforceNewBusiness(this.#entitlement, tx, actorId, cmd.role); // 2b. B1: account, suspension, subscription

        const registered = round.state === 'selling' ? await this.#cartelas(tx).isRegistered(cartelaNumber, round.deckId) : false; // 3. checkSale
        const soldInRound = registered ? (await sales.findActiveByCartela(roundId, cartelaNumber)) !== null : false;
        const check = checkSale({ registered, soldInRound, roundState: round.state });
        if (!check.ok) {
          if (check.code === 'round_not_selling') throw new SaleRoundNotSellingError(roundId, round.state);
          if (check.code === 'not_registered') throw new SaleNotRegisteredError(cartelaNumber);
          throw new SaleAlreadySoldError(cartelaNumber);
        }

        const known = await sales.hasPlayer(roundId, rawLabel); // 4. player limit, identity from PostgreSQL
        const players = await sales.distinctPlayers(roundId);
        if (!known && players >= round.playerLimit) throw new SalePlayerLimitError(round.playerLimit);

        const sale = await sales.insertSale({ // 5. the sale, at the round's price
          id: saleId,
          roundId,
          cartelaNumber,
          rawPlayerLabel: rawLabel,
          priceSantim: round.priceSantim,
          clientRequestId,
          soldBy: actorId,
        });
        const newPlayer = !known;
        const playerCount = newPlayer ? players + 1 : players;
        const rec = await tx.audit.append({ // 6. audit lock, head, append (inside tx.audit)
          actorId,
          action: SALE_CREATED_ACTION,
          roundId,
          payload: { saleId: sale.id, cartelaNumber: sale.cartelaNumber, priceSantim: sale.priceSantim, newPlayer, playerCount },
        });
        return { replayed: false, sale: toRecord(sale), newPlayer, playerCount, auditSeq: rec.seq };
      });
    } catch (err) {
      if (err instanceof ReplaySignal) return { replayed: true, sale: toRecord(err.sale) };
      if (!(err instanceof SaleWriteError)) throw err;
      if (err.code === '23505' && err.constraint === 'physical_sales_request_uq') {
        // A transaction that committed between our lookup and our insert took this clientRequestId. Resolved from the committed row,
        // read outside the (rolled back) transaction. Unreachable while every sale locks the round first; kept as the backstop.
        const sales = this.#sales(this.#db);
        const prior = await sales.findByRequestId(roundId, clientRequestId);
        if (prior !== null && (await sameRequest(sales, prior))) return { replayed: true, sale: toRecord(prior) };
        if (prior !== null) throw new SaleIdempotencyError(clientRequestId, prior.id);
      }
      throw explainWriteError(err, cartelaNumber);
    }
  }

  // The sales of a round in the order they were sold. Read from the pool.
  async list(roundId: string): Promise<SaleRecord[]> {
    assertRoundId(roundId);
    return (await this.#sales(this.#db).list(roundId)).map(toRecord);
  }

  async count(roundId: string): Promise<number> {
    assertRoundId(roundId);
    return this.#sales(this.#db).count(roundId);
  }

  async playerCount(roundId: string): Promise<number> {
    assertRoundId(roundId);
    return this.#sales(this.#db).distinctPlayers(roundId);
  }
}
