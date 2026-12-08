// Card decks (P5-B1): create a deck of 400 cards, activate it, read decks and cards.
//
// Who: the routes check authorize(role, 'card.deck.manage') for create and activate (main admin only, fresh check, PIN) and
// 'cartela.view' for the reads. This service checks the actor and the inputs and never decides a permission.
//
// One command = one UnitOfWork transaction:
//   create    1. repeat lookup by clientRequestId (a repeat by the same main admin returns the stored deck, nothing written)
//             2. next id = max + 1; 400 cards generated for it (src/domain/cardDeck.ts)
//             3. INSERT the deck, then its cards. NO lock on physical_active_deck: a creation never blocks round creation or
//                registration. Two creations meet on physical_card_decks_one_pending (at most one deck never activated): the later one
//                waits, then gets 23505. The request id is then looked up again (the other transaction has ended, so its deck is
//                visible if it committed): the same request id of the same admin is a replay, anything else deck_pending_activation.
//                The primary key is the final guard on the id.
//             4. card.deck.created { deckId, label, cardCount, deckHash }. Migration 0008 checks cards, hash and record at COMMIT.
//   activate  1. lockActive('update') on the single physical_active_deck row: waits for every round creation and registration in
//                progress and holds new ones until it ends
//             2. next statement: a live round refuses (deck_round_live)
//             3. repeat lookup by clientRequestId, answered from the original card.deck.activated record (same previousDeckId);
//                target checks (not found, already active, retired)
// Request ids belong to the main admin who sent them: the creator (created_by) or the activating actor (its audit record). Another
// admin reusing one gets idempotency_conflict and never the other admin's result.
//             4. retire the previous deck, activate the target, move the pointer (0008 re-checks each step)
//             5. card.deck.activated { deckId, previousDeckId }. Migration 0008 checks the three changes and the record at COMMIT.
import { DECK_SIZE, deckLabel, generateDeck, type Rng } from '../domain/cardDeck.ts';
import { PostgresDeckRepository, type CardView, type DeckView } from '../db/deckRepository.ts';
import type { SqlQueryable } from '../db/pgTypes.ts';
import type { Tx } from '../db/unitOfWork.ts';

export const DECK_CREATED_ACTION = 'card.deck.created';
export const DECK_ACTIVATED_ACTION = 'card.deck.activated';

const ACTOR_RE = /^[A-Za-z0-9_.:-]{1,64}$/;
const REQUEST_RE = /^[A-Za-z0-9_-]{8,64}$/; // physical_card_decks_*_request_ck

export type DeckServiceErrorCode =
  | 'invalid_actor'
  | 'invalid_input'
  | 'deck_not_found'
  | 'deck_range_invalid'
  | 'deck_round_live'
  | 'deck_already_active'
  | 'deck_retired'
  | 'deck_pending_activation'
  | 'idempotency_conflict';

export class DeckServiceError extends Error {
  readonly code: DeckServiceErrorCode;
  constructor(code: DeckServiceErrorCode, message: string) {
    super(message);
    this.name = 'DeckServiceError';
    this.code = code;
  }
}

export class DeckInputError extends DeckServiceError {
  readonly field: 'deckId' | 'clientRequestId';
  readonly reason: 'invalid';
  constructor(field: DeckInputError['field'], message: string) {
    super('invalid_input', message);
    this.name = 'DeckInputError';
    this.field = field;
    this.reason = 'invalid';
  }
}

export class DeckNotFoundError extends DeckServiceError {
  constructor(id: number) {
    super('deck_not_found', `deck ${id} does not exist`);
    this.name = 'DeckNotFoundError';
  }
}

export class DeckRangeError extends DeckServiceError {
  constructor() {
    super('deck_range_invalid', `the card range must be whole numbers with 1 <= from <= to <= ${DECK_SIZE}`);
    this.name = 'DeckRangeError';
  }
}

export interface DeckTxRunner {
  run<T>(fn: (tx: Tx) => Promise<T>): Promise<T>;
}

export interface DeckServiceOptions {
  readonly uow: DeckTxRunner;
  readonly db: SqlQueryable;
  readonly rng?: Rng; // card generation; default node:crypto randomInt
}

export interface DeckCreateResult {
  readonly deck: DeckView;
  readonly replayed: boolean;
}

export interface DeckActivateResult {
  readonly deck: DeckView;
  readonly previousDeckId: number | null;
  readonly replayed: boolean;
}

export function isDeckId(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 1;
}

// A deck id from a path ('1', '12'): digits only, no sign, no leading zero.
export function parseDeckId(value: unknown): number | null {
  if (typeof value === 'number') return isDeckId(value) ? value : null;
  if (typeof value !== 'string' || !/^[1-9][0-9]{0,8}$/.test(value)) return null;
  return Number(value);
}

function assertActor(actorId: unknown): asserts actorId is string {
  if (typeof actorId !== 'string' || !ACTOR_RE.test(actorId)) {
    const e = new DeckServiceError('invalid_actor', 'actor id must be 1 to 64 characters: letters, digits, _ . : -');
    throw e;
  }
}

function assertRequestId(value: unknown): asserts value is string {
  if (typeof value !== 'string' || !REQUEST_RE.test(value)) throw new DeckInputError('clientRequestId', 'clientRequestId must be 8 to 64 characters: letters, digits, _ -');
}

const field = (err: unknown, key: string): unknown => (typeof err === 'object' && err !== null ? (err as Record<string, unknown>)[key] : undefined);

// 23505 on the one-pending index or the primary key: another deck that was never activated exists (or was just created).
function isPendingConflict(err: unknown): boolean {
  const c = field(err, 'constraint');
  return field(err, 'code') === '23505' && (c === 'physical_card_decks_one_pending' || c === 'physical_card_decks_pk' || c === 'physical_card_decks_label_uq');
}

function isCreateRequestConflict(err: unknown): boolean {
  return field(err, 'code') === '23505' && field(err, 'constraint') === 'physical_card_decks_create_request_uq';
}

// The same request id from another admin, or for another deck: refused, and nothing about the original request is revealed.
const requestConflict = () => new DeckServiceError('idempotency_conflict', 'this clientRequestId was already used for another request: send a new one');

// A repeat of a creation: only for the admin who created the deck.
function createReplay(prior: DeckView, actorId: string): DeckCreateResult {
  if (prior.createdBy !== actorId) throw requestConflict();
  return { deck: prior, replayed: true };
}

// Thrown inside the transaction to end it without writing (UnitOfWork refuses a commit without an audit record, and a repeat must
// not write one). Caught outside the transaction and turned into the replay result.
class ReplaySignal<T> extends Error {
  readonly result: T;
  constructor(result: T) {
    super('replay');
    this.name = 'ReplaySignal';
    this.result = result;
  }
}

export class DeckService {
  readonly #uow: DeckTxRunner;
  readonly #db: SqlQueryable;
  readonly #rng: Rng | undefined;

  constructor(opts: DeckServiceOptions) {
    this.#uow = opts.uow;
    this.#db = opts.db;
    this.#rng = opts.rng;
  }

  async list(): Promise<{ readonly activeDeckId: number | null; readonly decks: DeckView[] }> {
    const repo = new PostgresDeckRepository(this.#db);
    const decks = await repo.list();
    return { activeDeckId: decks.find((d) => d.status === 'active')?.id ?? null, decks };
  }

  get(deckId: number): Promise<DeckView | null> {
    return new PostgresDeckRepository(this.#db).findById(deckId);
  }

  // The stored cards from..to of a deck, ascending.
  async cards(deckId: unknown, from: unknown, to: unknown): Promise<CardView[]> {
    if (!isDeckId(deckId)) throw new DeckInputError('deckId', 'deck id must be a whole number from 1');
    const ok = (v: unknown): v is number => typeof v === 'number' && Number.isInteger(v) && v >= 1 && v <= DECK_SIZE;
    if (!ok(from) || !ok(to) || from > to) throw new DeckRangeError();
    const repo = new PostgresDeckRepository(this.#db);
    if ((await repo.findById(deckId)) === null) throw new DeckNotFoundError(deckId);
    return repo.cards(deckId, from, to);
  }

  async create(cmd: { readonly actorId: string; readonly clientRequestId: unknown }): Promise<DeckCreateResult> {
    assertActor(cmd.actorId);
    assertRequestId(cmd.clientRequestId);
    const actorId = cmd.actorId;
    const requestId = cmd.clientRequestId;
    try {
      return await this.#uow.run(async (tx) => {
        const repo = new PostgresDeckRepository(tx);
        const prior = await repo.findByCreateRequest(requestId);
        if (prior !== null) throw new ReplaySignal<DeckCreateResult>(createReplay(prior, actorId));
        const id = await repo.nextId();
        const generated = generateDeck(id, this.#rng);
        const label = deckLabel(id);
        await repo.insertDeck({ id, label, deckHash: generated.deckHash, createdBy: actorId, createRequestId: requestId, cards: generated.cards });
        await tx.audit.append({ actorId, action: DECK_CREATED_ACTION, payload: { deckId: id, label, cardCount: generated.cards.length, deckHash: generated.deckHash } });
        const deck = await repo.findById(id);
        if (deck === null) throw new DeckNotFoundError(id);
        return { deck, replayed: false };
      });
    } catch (err) {
      if (err instanceof ReplaySignal) return err.result as DeckCreateResult;
      if (isCreateRequestConflict(err) || isPendingConflict(err)) {
        // A unique conflict is reported only after the other transaction ended. If it was this same request (a retry sent while
        // the original was still running), its deck is committed and visible now: answer with it. Never a second deck.
        const deck = await new PostgresDeckRepository(this.#db).findByCreateRequest(requestId);
        if (deck !== null) return createReplay(deck, actorId);
      }
      if (isPendingConflict(err)) {
        throw new DeckServiceError('deck_pending_activation', 'a deck that was never activated already exists: activate it before creating another one');
      }
      throw err;
    }
  }

  async activate(cmd: { readonly actorId: string; readonly deckId: unknown; readonly clientRequestId: unknown }): Promise<DeckActivateResult> {
    assertActor(cmd.actorId);
    if (!isDeckId(cmd.deckId)) throw new DeckInputError('deckId', 'deck id must be a whole number from 1');
    assertRequestId(cmd.clientRequestId);
    const actorId = cmd.actorId;
    const deckId = cmd.deckId;
    const requestId = cmd.clientRequestId;
    try {
      return await this.#activateTx(actorId, deckId, requestId);
    } catch (err) {
      if (err instanceof ReplaySignal) return err.result as DeckActivateResult;
      throw err;
    }
  }

  #activateTx(actorId: string, deckId: number, requestId: string): Promise<DeckActivateResult> {
    return this.#uow.run(async (tx) => {
      const repo = new PostgresDeckRepository(tx);
      const previous = await repo.lockActive('update'); // 1. the lock object
      const live = await repo.liveRoundId(); // 2. the next statement sees every round committed before the lock
      const prior = await repo.findByActivateRequest(requestId); // 3. repeat
      if (prior !== null) {
        const original = await repo.activationRecord(prior.id);
        if (original === null) throw new Error(`deck ${prior.id} is activated but has no activation record`); // 0008 makes this impossible
        if (original.actorId !== actorId || prior.id !== deckId) throw requestConflict();
        throw new ReplaySignal<DeckActivateResult>({ deck: prior, previousDeckId: original.previousDeckId, replayed: true });
      }
      if (live !== null) throw new DeckServiceError('deck_round_live', `round ${live} is still live: finish or cancel it before changing the deck`);
      const target = await repo.findById(deckId);
      if (target === null) throw new DeckNotFoundError(deckId);
      if (target.status === 'active') throw new DeckServiceError('deck_already_active', `deck ${deckId} is already the active deck`);
      if (target.status === 'retired') throw new DeckServiceError('deck_retired', `deck ${deckId} is retired and cannot be activated again`);
      if (previous !== null) await repo.retire(previous); // 4. retire first: physical_card_decks_one_active allows one active deck
      await repo.activate(deckId, requestId);
      await repo.setActive(deckId, actorId);
      await tx.audit.append({ actorId, action: DECK_ACTIVATED_ACTION, payload: { deckId, previousDeckId: previous } }); // 5.
      const deck = await repo.findById(deckId);
      if (deck === null) throw new DeckNotFoundError(deckId);
      return { deck, previousDeckId: previous, replayed: false };
    });
  }
}
