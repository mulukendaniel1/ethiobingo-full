// PostgreSQL access to physical_cartelas (migrations/0002_physical_game_core.sql). SQL and row mapping only: the rules are in
// src/domain/cartela.ts and src/services/cartelaService.ts decides. Depends only on SqlQueryable, never on the driver.
//
// Writes must run on a Tx from UnitOfWork.run: migration 0002 refuses the COMMIT of a registration without a cartela.registered audit
// record from the same transaction and the same actor. Reads may use the pool.
//
// Insert order. Rows are inserted in ascending number order inside one statement. Two registrations that overlap then always meet on
// their lowest shared number first, so one waits for the other and they never deadlock on each other's rows.
//
// Decks (P5-B1, migration 0008). physical_cartelas keeps one row per number ever registered; which deck a cartela is registered in is
// physical_deck_cartelas (src/db/deckRepository.ts). The *InDeck reads below return the registrations of one deck, with the deck's
// registration time and actor.
import { CARTELA_MAX, formatCartelaCode, isValidCartelaNumber } from '../domain/cartela.ts';
import type { SqlQueryable } from './pgTypes.ts';

export interface RegisteredCartela {
  readonly number: number;
  readonly code: string; // printed code PB-ddd-c
  readonly registeredAt: string; // ISO-8601 UTC
  readonly registeredBy: string;
}

// A cartela registered in a deck.
export interface DeckCartela extends RegisteredCartela {
  readonly deckId: number;
}

export class CartelaRowError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'CartelaRowError';
  }
}

const COLUMNS = 'number, printed_code, registered_at, registered_by';
const DECK_COLUMNS = 'd.deck_id, c.number, c.printed_code, d.registered_at, d.registered_by';
const DECK_FROM = 'physical_deck_cartelas d JOIN physical_cartelas c ON c.number = d.number';

// A stored row is checked against the domain rules, never trusted as is.
export function rowToCartela(row: Record<string, unknown>): RegisteredCartela {
  const n = Number(row['number']);
  if (!isValidCartelaNumber(n)) throw new CartelaRowError('stored cartela number is outside 1 to 400');
  const code = String(row['printed_code']);
  if (code !== formatCartelaCode(n)) throw new CartelaRowError(`stored printed code of cartela ${n} does not match its number`);
  const at = row['registered_at'];
  const when = at instanceof Date ? at : new Date(String(at));
  if (Number.isNaN(when.getTime())) throw new CartelaRowError(`stored registration time of cartela ${n} is not a time`);
  return { number: n, code, registeredAt: when.toISOString(), registeredBy: String(row['registered_by']) };
}

export function rowToDeckCartela(row: Record<string, unknown>): DeckCartela {
  const deckId = Number(row['deck_id']);
  if (!Number.isSafeInteger(deckId) || deckId < 1) throw new CartelaRowError('stored deck id is not a deck id');
  return { ...rowToCartela(row), deckId };
}

// Ascending, unique, every number valid, at most 400. Throws RangeError for anything else: callers validate first, this is a backstop.
function sortedNumbers(numbers: readonly number[]): number[] {
  if (numbers.length > CARTELA_MAX) throw new RangeError(`at most ${CARTELA_MAX} cartelas per statement`);
  const out = [...numbers].sort((a, b) => a - b);
  out.forEach((n, i) => {
    if (!isValidCartelaNumber(n)) throw new RangeError(`cartela number must be an integer from 1 to ${CARTELA_MAX}`);
    if (i > 0 && out[i - 1] === n) throw new RangeError(`cartela ${n} is listed twice`);
  });
  return out;
}

export class PostgresCartelaRepository {
  readonly #db: SqlQueryable;

  constructor(db: SqlQueryable) {
    this.#db = db;
  }

  // Inserts every number that is not registered yet and returns the ones it inserted, ascending. A number that is already registered,
  // or that a concurrent transaction registers first, is skipped (ON CONFLICT DO NOTHING waits for that transaction to end). The caller
  // compares the result with its request and decides. The printed codes come from the domain, and the 0002 CHECK compares them with the
  // database's own Damm digit.
  async insertNew(numbers: readonly number[], actorId: string): Promise<number[]> {
    const sorted = sortedNumbers(numbers);
    if (sorted.length === 0) return [];
    const res = await this.#db.query(
      `INSERT INTO physical_cartelas (number, printed_code, registered_by)
       SELECT t.n, t.code, $3 FROM unnest($1::smallint[], $2::text[]) AS t(n, code) ORDER BY t.n
       ON CONFLICT DO NOTHING
       RETURNING number`,
      [sorted, sorted.map(formatCartelaCode), actorId],
    );
    const inserted = res.rows.map((r) => Number(r['number'])).sort((a, b) => a - b);
    const asked = new Set(sorted);
    if (inserted.some((n) => !asked.has(n))) throw new CartelaRowError('the database returned a cartela that was not requested');
    return inserted;
  }

  async findByNumbers(numbers: readonly number[]): Promise<RegisteredCartela[]> {
    const sorted = sortedNumbers(numbers);
    if (sorted.length === 0) return [];
    const res = await this.#db.query(`SELECT ${COLUMNS} FROM physical_cartelas WHERE number = ANY ($1::smallint[]) ORDER BY number`, [sorted]);
    return res.rows.map(rowToCartela);
  }

  async list(): Promise<RegisteredCartela[]> {
    const res = await this.#db.query(`SELECT ${COLUMNS} FROM physical_cartelas ORDER BY number`);
    return res.rows.map(rowToCartela);
  }

  async count(): Promise<number> {
    const res = await this.#db.query('SELECT count(*)::int AS n FROM physical_cartelas');
    const n = Number(res.rows[0]?.['n']);
    if (!Number.isInteger(n) || n < 0) throw new CartelaRowError('cartela count is not a whole number');
    return n;
  }

  async findInDeck(deckId: number, numbers: readonly number[]): Promise<DeckCartela[]> {
    const sorted = sortedNumbers(numbers);
    if (sorted.length === 0) return [];
    const res = await this.#db.query(`SELECT ${DECK_COLUMNS} FROM ${DECK_FROM} WHERE d.deck_id = $1 AND d.number = ANY ($2::smallint[]) ORDER BY d.number`, [deckId, sorted]);
    return res.rows.map(rowToDeckCartela);
  }

  async listInDeck(deckId: number): Promise<DeckCartela[]> {
    const res = await this.#db.query(`SELECT ${DECK_COLUMNS} FROM ${DECK_FROM} WHERE d.deck_id = $1 ORDER BY d.number`, [deckId]);
    return res.rows.map(rowToDeckCartela);
  }

  async countInDeck(deckId: number): Promise<number> {
    const res = await this.#db.query('SELECT count(*)::int AS n FROM physical_deck_cartelas WHERE deck_id = $1', [deckId]);
    const n = Number(res.rows[0]?.['n']);
    if (!Number.isInteger(n) || n < 0) throw new CartelaRowError('cartela count is not a whole number');
    return n;
  }
}
