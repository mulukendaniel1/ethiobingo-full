// PostgreSQL access to physical_sales (migrations/0003_physical_sales.sql). SQL and row mapping only: the sale rules are in
// src/domain/cartela.ts and the sales service decides. Depends only on SqlQueryable, never on the driver.
//
// Writes must run on a Tx from UnitOfWork.run: migration 0003 refuses the COMMIT of a sale without its own sale.created audit record
// from the same transaction. The insert trigger locks the round row FOR UPDATE; the service takes that lock first itself
// (PostgresRoundRepository.lockById) so the lock order stays round, then audit. Reads may use the pool.
//
// Player identity. PostgreSQL is the authority: a label given to this file is the operator's raw text, and every statement that
// stores or compares it sends it through physical_player_label() and physical_player_key() inside the statement. Nothing here
// normalizes or lower-cases a label in JavaScript.
//
// Privacy. A player label never appears in an error from this file. A refused write is replaced by a SaleWriteError, which drops
// detail ("Failing row contains (...)" holds the label), where, internalQuery and the original error, and replaces the server
// message too if it ever contains the label.
import { isValidCartelaNumber } from '../domain/cartela.ts';
import type { SqlQueryable } from './pgTypes.ts';

export interface SaleView {
  readonly id: string;
  readonly roundId: string;
  readonly cartelaNumber: number;
  readonly playerLabel: string; // normalized by the database
  readonly playerKey: string; // the identity players are counted by
  readonly priceSantim: number;
  readonly clientRequestId: string;
  readonly soldBy: string;
  readonly soldAt: string; // ISO-8601 UTC
}

export interface NewSale {
  readonly id: string;
  readonly roundId: string;
  readonly cartelaNumber: number;
  readonly rawPlayerLabel: string; // as the operator typed it; the database normalizes it
  readonly priceSantim: number;
  readonly clientRequestId: string;
  readonly soldBy: string;
}

// The data a sales service needs from storage. PostgresSalesRepository is the real one; unit tests pass a fake.
export interface SaleStore {
  insertSale(sale: NewSale): Promise<SaleView>;
  findByRequestId(roundId: string, clientRequestId: string): Promise<SaleView | null>;
  findActiveByCartela(roundId: string, cartelaNumber: number): Promise<SaleView | null>;
  playerKeyOf(rawPlayerLabel: string): Promise<string | null>;
  hasPlayer(roundId: string, rawPlayerLabel: string): Promise<boolean>;
  distinctPlayers(roundId: string): Promise<number>;
  list(roundId: string): Promise<SaleView[]>;
  count(roundId: string): Promise<number>;
}

export class SaleRowError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'SaleRowError';
  }
}

// A refused sale write. Keeps only the SQLSTATE, the constraint and table names and a server message that holds no label.
export class SaleWriteError extends Error {
  readonly code: string | null;
  readonly constraint: string | null;
  readonly table: string | null;
  constructor(code: string | null, constraint: string | null, table: string | null, message: string) {
    super(message);
    this.name = 'SaleWriteError';
    this.code = code;
    this.constraint = constraint;
    this.table = table;
  }
}

const ERROR_NAME_RE = /^[A-Za-z0-9_]{1,63}$/;
const errorField = (err: unknown, key: string, re: RegExp): string | null => {
  const v = typeof err === 'object' && err !== null ? (err as Record<string, unknown>)[key] : undefined;
  return typeof v === 'string' && re.test(v) ? v : null;
};

// Both the message and the label are folded the same way before comparing (NFC, whitespace squeezed, lower-cased), so a label
// cannot slip through in another form. Only for this leak check: identity is decided by the database, never by this.
const fold = (s: string): string => s.normalize('NFC').replace(/\s+/gu, ' ').trim().toLowerCase();

function mentions(message: string, label: string): boolean {
  const m = fold(message);
  const l = fold(label);
  if (l === '') return false;
  return m.includes(l) || l.split(' ').some((word) => [...word].length >= 3 && m.includes(word)); // a single name is a leak too
}

// `label` is the raw label the statement carried. A server message that mentions it, or any word of it, is replaced.
export function cleanSaleError(err: unknown, label: string | null): SaleWriteError {
  const code = errorField(err, 'code', /^[0-9A-Z]{5}$/);
  const constraint = errorField(err, 'constraint', ERROR_NAME_RE);
  const table = errorField(err, 'table', ERROR_NAME_RE);
  const raw = err instanceof Error ? err.message : '';
  const leaks = label !== null && mentions(raw, label);
  const message = raw !== '' && !leaks ? raw : `sale refused by the database${code ? ` (SQLSTATE ${code})` : ''}${constraint ? `, constraint ${constraint}` : ''}`;
  return new SaleWriteError(code, constraint, table, message);
}

export const SALE_COLUMNS = 'id, round_id, cartela_number, player_label, player_key, price_santim, client_request_id, sold_by, sold_at';
export const CLIENT_REQUEST_ID_RE = /^[A-Za-z0-9_-]{8,64}$/; // same rule as physical_sales_request_ck
export const PLAYER_LABEL_MAX = 40; // same rule as physical_sales_label_2_length_ck

// Normalize-then-key, entirely in the database. $n is the raw label.
const keyOf = (n: number): string => `physical_player_key(physical_player_label($${n}::text))`;

function toInt(value: unknown, what: string): number {
  const n = typeof value === 'string' ? Number(value) : value;
  if (typeof n !== 'number' || !Number.isSafeInteger(n)) throw new SaleRowError(`stored ${what} is not a safe integer`);
  return n;
}

function text(value: unknown, what: string): string {
  if (typeof value !== 'string' || value === '') throw new SaleRowError(`stored ${what} is not text`);
  return value;
}

// A stored row is checked, never trusted as is. No message names the label or the key.
export function rowToSale(row: Record<string, unknown>): SaleView {
  const id = text(row['id'], 'sale id');
  const cartelaNumber = toInt(row['cartela_number'], `cartela number of sale ${id}`);
  if (!isValidCartelaNumber(cartelaNumber)) throw new SaleRowError(`stored cartela number of sale ${id} is outside 1 to 400`);
  const priceSantim = toInt(row['price_santim'], `price of sale ${id}`);
  if (priceSantim <= 0) throw new SaleRowError(`stored price of sale ${id} is not positive`);
  const playerLabel = text(row['player_label'], `player label of sale ${id}`);
  if ([...playerLabel].length > PLAYER_LABEL_MAX) throw new SaleRowError(`stored player label of sale ${id} is longer than ${PLAYER_LABEL_MAX} characters`);
  const playerKey = text(row['player_key'], `player key of sale ${id}`);
  const clientRequestId = text(row['client_request_id'], `client request id of sale ${id}`);
  if (!CLIENT_REQUEST_ID_RE.test(clientRequestId)) throw new SaleRowError(`stored client request id of sale ${id} is malformed`);
  const at = row['sold_at'];
  const when = at instanceof Date ? at : new Date(String(at));
  if (Number.isNaN(when.getTime())) throw new SaleRowError(`stored sale time of sale ${id} is not a time`);
  return {
    id,
    roundId: text(row['round_id'], `round id of sale ${id}`),
    cartelaNumber,
    playerLabel,
    playerKey,
    priceSantim,
    clientRequestId,
    soldBy: text(row['sold_by'], `seller of sale ${id}`),
    soldAt: when.toISOString(),
  };
}

// Backstops: callers validate first. Messages never echo a label.
function assertCartela(n: number): void {
  if (!isValidCartelaNumber(n)) throw new RangeError('cartela number must be an integer from 1 to 400');
}
function assertRequestId(id: string): void {
  if (typeof id !== 'string' || !CLIENT_REQUEST_ID_RE.test(id)) throw new RangeError('clientRequestId must be 8 to 64 letters, digits, _ or -');
}
function assertLabelText(raw: string): void {
  if (typeof raw !== 'string') throw new TypeError('player label must be text');
}

export class PostgresSalesRepository implements SaleStore {
  readonly #db: SqlQueryable;

  constructor(db: SqlQueryable) {
    this.#db = db;
  }

  // One cartela, one row. The database normalizes the label, derives the key, checks the round (locked FOR UPDATE by the trigger),
  // the price snapshot and the player limit, and forces sold_at and tx_id. Any refusal comes back as a SaleWriteError.
  async insertSale(s: NewSale): Promise<SaleView> {
    assertCartela(s.cartelaNumber);
    assertRequestId(s.clientRequestId);
    assertLabelText(s.rawPlayerLabel);
    const res = await this.#db.query(
      `INSERT INTO physical_sales (id, round_id, cartela_number, player_label, price_santim, client_request_id, sold_by)
       VALUES ($1, $2, $3, physical_player_label($4::text), $5, $6, $7)
       RETURNING ${SALE_COLUMNS}`,
      [s.id, s.roundId, s.cartelaNumber, s.rawPlayerLabel, s.priceSantim, s.clientRequestId, s.soldBy],
    ).catch((err: unknown) => {
      throw cleanSaleError(err, s.rawPlayerLabel);
    });
    const row = res.rows[0];
    if (res.rows.length !== 1 || row === undefined) throw new SaleRowError(`the database returned ${res.rows.length} rows for sale ${s.id}`);
    const sale = rowToSale(row);
    if (sale.id !== s.id || sale.roundId !== s.roundId || sale.cartelaNumber !== s.cartelaNumber || sale.clientRequestId !== s.clientRequestId) {
      throw new SaleRowError(`the database returned a different sale than ${s.id}`);
    }
    return sale;
  }

  async findByRequestId(roundId: string, clientRequestId: string): Promise<SaleView | null> {
    assertRequestId(clientRequestId);
    const res = await this.#db.query(`SELECT ${SALE_COLUMNS} FROM physical_sales WHERE round_id = $1 AND client_request_id = $2`, [roundId, clientRequestId]);
    const row = res.rows[0];
    return row ? rowToSale(row) : null;
  }

  // Every stored sale is active until the money phase adds voids; that phase narrows this query.
  async findActiveByCartela(roundId: string, cartelaNumber: number): Promise<SaleView | null> {
    assertCartela(cartelaNumber);
    const res = await this.#db.query(`SELECT ${SALE_COLUMNS} FROM physical_sales WHERE round_id = $1 AND cartela_number = $2`, [roundId, cartelaNumber]);
    const row = res.rows[0];
    return row ? rowToSale(row) : null;
  }

  // The key the database would store for this raw label, for comparing a replay with its original sale. null for a label that
  // normalizes to nothing (the insert would refuse it anyway).
  async playerKeyOf(rawPlayerLabel: string): Promise<string | null> {
    assertLabelText(rawPlayerLabel);
    const res = await this.#db.query(`SELECT NULLIF(${keyOf(1)}, '') AS k`, [rawPlayerLabel]).catch((err: unknown) => {
      throw cleanSaleError(err, rawPlayerLabel);
    });
    const k = res.rows[0]?.['k'];
    if (k === null || k === undefined) return null;
    if (typeof k !== 'string') throw new SaleRowError('player key is not text');
    return k;
  }

  async hasPlayer(roundId: string, rawPlayerLabel: string): Promise<boolean> {
    assertLabelText(rawPlayerLabel);
    const res = await this.#db.query(
      `SELECT EXISTS (SELECT 1 FROM physical_sales WHERE round_id = $1 AND player_key = ${keyOf(2)}) AS known`,
      [roundId, rawPlayerLabel],
    ).catch((err: unknown) => {
      throw cleanSaleError(err, rawPlayerLabel);
    });
    const known = res.rows[0]?.['known'];
    if (typeof known !== 'boolean') throw new SaleRowError('player lookup did not return a boolean');
    return known;
  }

  async distinctPlayers(roundId: string): Promise<number> {
    const res = await this.#db.query('SELECT count(DISTINCT player_key)::int AS n FROM physical_sales WHERE round_id = $1', [roundId]);
    return countOf(res.rows[0]?.['n'], 'player count');
  }

  // In the order they were sold. A round holds at most 400 sales (one per cartela), so no limit is needed.
  async list(roundId: string): Promise<SaleView[]> {
    const res = await this.#db.query(`SELECT ${SALE_COLUMNS} FROM physical_sales WHERE round_id = $1 ORDER BY sold_at, id`, [roundId]);
    return res.rows.map(rowToSale);
  }

  async count(roundId: string): Promise<number> {
    const res = await this.#db.query('SELECT count(*)::int AS n FROM physical_sales WHERE round_id = $1', [roundId]);
    return countOf(res.rows[0]?.['n'], 'sale count');
  }
}

function countOf(value: unknown, what: string): number {
  const n = toInt(value, what);
  if (n < 0) throw new SaleRowError(`${what} is negative`);
  return n;
}

// The ActiveSalesCounter of RoundService (src/services/roundService.ts): one read-only SELECT on the transaction's read-only view.
// RoundService.start holds the round row FOR UPDATE when it calls this, and every sale insert locks that same row, so the count
// cannot miss a sale that committed first and no sale can commit after it.
export class PostgresActiveSalesCounter {
  async countActiveSales(db: SqlQueryable, roundId: string): Promise<number> {
    const res = await db.query('SELECT count(*)::int AS n FROM physical_sales WHERE round_id = $1', [roundId]);
    return countOf(res.rows[0]?.['n'], 'active sale count');
  }
}
