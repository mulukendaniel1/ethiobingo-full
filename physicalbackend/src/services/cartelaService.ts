// Cartela registration (Stage 4C). Marks which of the 400 cards this venue owns (docs/physical-bingo/OPERATOR_DASHBOARD.md, decision 3).
//
// One registration command = one UnitOfWork transaction:
//   1. validate everything BEFORE the transaction (src/domain/cartela.ts). An invalid request never takes a connection.
//   2. insert the cartela rows, ascending (cartelaRepository.ts)
//   3. any number that was already registered, or that a concurrent command registered first: throw, so the whole command rolls back
//   4. ONE cartela.registered audit record for the whole command, same actor, same transaction
//   5. COMMIT. Migration 0002 refuses the commit if step 4 is missing or was written by another actor.
// All or nothing: a request either registers every number it lists or none of them.
//
// Lock order is the one UnitOfWork asks for: business rows first (step 2), audit lock and head last (step 4).
//
// Decks (P5-B1, migration 0008). A cartela is registered INTO THE ACTIVE DECK:
//   1b. the active deck under lockActive('share') on physical_active_deck, before any write. No active deck: no_active_deck.
//       Registrations never block each other here; a deck activation waits for them and they wait for it.
//   2.  the number is inserted into physical_cartelas only if it was never registered before (then cartela.registered names it), and
//       into physical_deck_cartelas for the active deck. Already in this deck: already_registered, the whole command rolls back.
//   4.  audit: cartela.registered { count, numbers } for the numbers new to physical_cartelas (only if there are any), then
//       deck.cartelas.registered { deckId, count, numbers } for the whole command. Migration 0008 checks the second at COMMIT.
// The reads (list, count, find) return the registrations of the active deck.
import { CARTELA_MAX, checkRegistration, formatCartelaCode, parseNumberList, resolveCartela, type CartelaInputFailure } from '../domain/cartela.ts';
import { PostgresCartelaRepository, type DeckCartela } from '../db/cartelaRepository.ts';
import { PostgresDeckRepository, postgresActiveDeck, type ActiveDeckLock } from '../db/deckRepository.ts';
import type { SqlQueryable } from '../db/pgTypes.ts';
import type { Tx } from '../db/unitOfWork.ts';

export const CARTELA_REGISTERED_ACTION = 'cartela.registered';
export const DECK_CARTELAS_REGISTERED_ACTION = 'deck.cartelas.registered';

// Same pattern as physical_cartelas_actor_ck and the audit actor rule, checked here so a bad actor is refused before any write.
const ACTOR_RE = /^[A-Za-z0-9_.:-]{1,64}$/;
const MAX_ECHO = 32; // characters of a refused input that are echoed back in an error
// Longest number list registerList accepts. Every number 1 to 400 written out one by one ("1, 2, ..., 400") is 1,890 characters,
// so this leaves room for any real list while bounding the work and the size of the error.
export const MAX_LIST_LENGTH = 4096;

export type CartelaServiceErrorCode = 'invalid_actor' | 'invalid_input' | 'already_registered' | 'no_active_deck';

export class CartelaServiceError extends Error {
  readonly code: CartelaServiceErrorCode;
  constructor(code: CartelaServiceErrorCode, message: string) {
    super(message);
    this.name = 'CartelaServiceError';
    this.code = code;
  }
}

export class CartelaActorError extends CartelaServiceError {
  constructor() {
    super('invalid_actor', 'actor id must be 1 to 64 characters: letters, digits, _ . : -');
    this.name = 'CartelaActorError';
  }
}

//   empty, format, range, check  from resolveCartela / parseCartelaCode
//   duplicate                    the same cartela appears twice in one request
//   too_many                     more than 400 entries in one request
//   list_piece                   a piece of a number list that parseNumberList rejected
//   too_long                     a number list longer than MAX_LIST_LENGTH characters
export type InvalidCartelaReason = CartelaInputFailure | 'duplicate' | 'too_many' | 'list_piece' | 'too_long';

export interface InvalidCartelaInput {
  readonly index: number | null; // position in the request, null for a problem with the request as a whole
  readonly input: string; // the refused value, shortened
  readonly reason: InvalidCartelaReason;
}

export class CartelaValidationError extends CartelaServiceError {
  readonly invalid: readonly InvalidCartelaInput[];
  constructor(invalid: readonly InvalidCartelaInput[]) {
    super('invalid_input', `${invalid.length} invalid cartela input(s): nothing was registered`);
    this.name = 'CartelaValidationError';
    this.invalid = invalid;
  }
}

export class CartelaAlreadyRegisteredError extends CartelaServiceError {
  readonly numbers: readonly number[]; // ascending
  constructor(numbers: readonly number[]) {
    super('already_registered', `already registered: ${numbers.join(', ')}. Nothing was registered.`);
    this.name = 'CartelaAlreadyRegisteredError';
    this.numbers = numbers;
  }
}

// No deck is active: a main admin must create and activate one first. Nothing was registered.
export class CartelaNoActiveDeckError extends CartelaServiceError {
  constructor() {
    super('no_active_deck', 'no card deck is active: a main admin must create and activate one first');
    this.name = 'CartelaNoActiveDeckError';
  }
}

export interface RegistrationResult {
  readonly deckId: number;
  readonly numbers: readonly number[]; // ascending
  readonly codes: readonly string[]; // printed codes, same order as numbers
  readonly auditSeq: number; // the deck.cartelas.registered record
}

// The slice of UnitOfWork the service needs, so unit tests can pass a scripted runner.
export interface TxRunner {
  run<T>(fn: (tx: Tx) => Promise<T>): Promise<T>;
}

export interface CartelaServiceOptions {
  readonly uow: TxRunner; // every write
  readonly db: SqlQueryable; // reads (the pool)
  readonly decks?: ActiveDeckLock; // default: physical_active_deck
}

const echo = (value: unknown): string => {
  const s = typeof value === 'string' ? value : typeof value === 'number' ? String(value) : `<${value === null ? 'null' : typeof value}>`;
  return s.length > MAX_ECHO ? `${s.slice(0, MAX_ECHO)}...` : s;
};

function assertActor(actorId: unknown): asserts actorId is string {
  if (typeof actorId !== 'string' || !ACTOR_RE.test(actorId)) throw new CartelaActorError();
}

export class CartelaService {
  readonly #uow: TxRunner;
  readonly #db: SqlQueryable;
  readonly #decks: ActiveDeckLock;

  constructor(opts: CartelaServiceOptions) {
    this.#uow = opts.uow;
    this.#db = opts.db;
    this.#decks = opts.decks ?? postgresActiveDeck;
  }

  // Registers cartelas given one by one: numbers 1 to 400 (number or digits) or printed codes PB-ddd-c.
  async register(cmd: { readonly actorId: string; readonly cartelas: readonly unknown[] }): Promise<RegistrationResult> {
    assertActor(cmd.actorId);
    const items: readonly unknown[] = Array.isArray(cmd.cartelas) ? cmd.cartelas : [];
    if (items.length === 0) throw new CartelaValidationError([{ index: null, input: '', reason: 'empty' }]);
    if (items.length > CARTELA_MAX) throw new CartelaValidationError([{ index: null, input: String(items.length), reason: 'too_many' }]);
    const invalid: InvalidCartelaInput[] = [];
    const seen = new Set<number>();
    // An index loop, not forEach: forEach skips the holes of a sparse array (new Array(3)), which would let a request with no
    // cartelas through. Here a hole reads as undefined and is refused as empty at its own position.
    for (let index = 0; index < items.length; index += 1) {
      const item = items[index];
      const r = resolveCartela(item);
      if (!r.ok) invalid.push({ index, input: echo(item), reason: r.reason });
      else if (seen.has(r.number)) invalid.push({ index, input: echo(item), reason: 'duplicate' });
      else seen.add(r.number);
    }
    if (invalid.length > 0) throw new CartelaValidationError(invalid);
    return this.#registerNumbers(cmd.actorId, [...seen]);
  }

  // Registers a number list such as "1-50, 61 70-75" (parseNumberList). Overlapping pieces count once. Any rejected piece refuses all.
  async registerList(cmd: { readonly actorId: string; readonly list: string }): Promise<RegistrationResult> {
    assertActor(cmd.actorId);
    if (typeof cmd.list === 'string' && cmd.list.length > MAX_LIST_LENGTH) {
      throw new CartelaValidationError([{ index: null, input: String(cmd.list.length), reason: 'too_long' }]);
    }
    const parsed = parseNumberList(cmd.list);
    if (parsed.rejected.length > 0) {
      throw new CartelaValidationError(parsed.rejected.map((piece) => ({ index: null, input: echo(piece), reason: 'list_piece' as const })));
    }
    if (parsed.numbers.length === 0) throw new CartelaValidationError([{ index: null, input: echo(cmd.list), reason: 'empty' }]);
    return this.#registerNumbers(cmd.actorId, parsed.numbers);
  }

  // The active deck id, or null when none is active.
  activeDeckId(): Promise<number | null> {
    return this.#decks.activeDeckId(this.#db);
  }

  // Every cartela registered in the active deck, ascending. Empty when no deck is active.
  async list(): Promise<DeckCartela[]> {
    const deckId = await this.activeDeckId();
    return deckId === null ? [] : new PostgresCartelaRepository(this.#db).listInDeck(deckId);
  }

  async count(): Promise<number> {
    const deckId = await this.activeDeckId();
    return deckId === null ? 0 : new PostgresCartelaRepository(this.#db).countInDeck(deckId);
  }

  // One cartela of the active deck by number or printed code. null when it is valid but not registered in the active deck.
  async find(input: unknown): Promise<DeckCartela | null> {
    const r = resolveCartela(input);
    if (!r.ok) throw new CartelaValidationError([{ index: null, input: echo(input), reason: r.reason }]);
    const deckId = await this.activeDeckId();
    if (deckId === null) return null;
    const [row] = await new PostgresCartelaRepository(this.#db).findInDeck(deckId, [r.number]);
    return row ?? null;
  }

  async #registerNumbers(actorId: string, numbers: readonly number[]): Promise<RegistrationResult> {
    const sorted = [...numbers].sort((a, b) => a - b);
    // Backstop: a cartela.registered record for zero cartelas must never reach the append-only chain. Refused before any transaction.
    if (sorted.length === 0) throw new CartelaValidationError([{ index: null, input: '', reason: 'empty' }]);
    return this.#uow.run(async (tx) => {
      const deckId = await this.#decks.lockActive(tx, 'share'); // 1b. the lock object, before any write
      if (deckId === null) throw new CartelaNoActiveDeckError();
      const fresh = await new PostgresCartelaRepository(tx).insertNew(sorted, actorId); // numbers never registered before
      const inserted = new Set(await new PostgresDeckRepository(tx).register(deckId, sorted, actorId));
      const refused = sorted.filter((n) => !checkRegistration(!inserted.has(n)).ok);
      if (refused.length > 0) throw new CartelaAlreadyRegisteredError(refused); // rolls back the rows this command did insert
      if (fresh.length > 0) {
        await tx.audit.append({ actorId, action: CARTELA_REGISTERED_ACTION, payload: { count: fresh.length, numbers: fresh } });
      }
      const rec = await tx.audit.append({
        actorId,
        action: DECK_CARTELAS_REGISTERED_ACTION,
        payload: { deckId, count: sorted.length, numbers: sorted },
      });
      return { deckId, numbers: sorted, codes: sorted.map(formatCartelaCode), auditSeq: rec.seq };
    });
  }
}
