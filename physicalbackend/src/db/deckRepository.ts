// PostgreSQL access to the card decks of migration 0008: physical_card_decks, physical_cards, physical_active_deck and
// physical_deck_cartelas. SQL and row mapping only: src/domain/cardDeck.ts holds the rules and src/services/deckService.ts decides.
// Depends only on SqlQueryable.
//
// The lock object is the single row of physical_active_deck (lockActive):
//   'share'   round creation and cartela registration. They never block each other.
//   'update'  deck activation. It waits for every share holder and blocks new ones until it ends.
// A share holder that waited for an activation reads the NEW deck: PostgreSQL re-reads the newest version of the locked row.
// Deck creation takes no lock here (physical_card_decks_one_pending serializes it).
import { isValidCells } from '../domain/cardDeck.ts';
import type { SqlQueryable } from './pgTypes.ts';

export type DeckStatus = 'pending' | 'active' | 'retired';

export interface DeckView {
  readonly id: number;
  readonly label: string;
  readonly status: DeckStatus;
  readonly cardCount: number;
  readonly deckHash: string;
  readonly createdAt: string; // ISO-8601 UTC
  readonly createdBy: string;
  readonly createRequestId: string;
  readonly activatedAt: string | null;
  readonly activateRequestId: string | null;
  readonly retiredAt: string | null;
}

export interface CardView {
  readonly deckId: number;
  readonly number: number;
  readonly cells: readonly number[]; // c0..c23
  readonly fingerprint: string;
}

export interface DeckCartelaRow {
  readonly deckId: number;
  readonly number: number;
  readonly registeredAt: string;
  readonly registeredBy: string;
}

export class DeckRowError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'DeckRowError';
  }
}

const DECK_COLUMNS = 'id, label, card_count, deck_hash, created_by, created_at, create_request_id, activated_at, activate_request_id, retired_at';

function toInt(value: unknown, what: string): number {
  const n = typeof value === 'string' ? Number(value) : value;
  if (typeof n !== 'number' || !Number.isSafeInteger(n)) throw new DeckRowError(`stored ${what} is not a safe integer`);
  return n;
}

function toIso(value: unknown, what: string): string {
  const d = value instanceof Date ? value : new Date(String(value));
  if (Number.isNaN(d.getTime())) throw new DeckRowError(`stored ${what} is not a time`);
  return d.toISOString();
}

const isoOrNull = (value: unknown, what: string): string | null => (value === null || value === undefined ? null : toIso(value, what));
const textOrNull = (value: unknown): string | null => (value === null || value === undefined ? null : String(value));

export function rowToDeck(row: Record<string, unknown>): DeckView {
  const id = toInt(row['id'], 'deck id');
  const label = String(row['label']);
  if (label !== `D${id}`) throw new DeckRowError(`stored label of deck ${id} does not match its id`);
  const activatedAt = isoOrNull(row['activated_at'], 'activation time');
  const retiredAt = isoOrNull(row['retired_at'], 'retirement time');
  return {
    id,
    label,
    status: retiredAt !== null ? 'retired' : activatedAt !== null ? 'active' : 'pending',
    cardCount: toInt(row['card_count'], 'card count'),
    deckHash: String(row['deck_hash']),
    createdAt: toIso(row['created_at'], 'creation time'),
    createdBy: String(row['created_by']),
    createRequestId: String(row['create_request_id']),
    activatedAt,
    activateRequestId: textOrNull(row['activate_request_id']),
    retiredAt,
  };
}

export function rowToCard(row: Record<string, unknown>): CardView {
  const deckId = toInt(row['deck_id'], 'deck id');
  const number = toInt(row['number'], 'card number');
  const raw = row['cells'];
  const cells = Array.isArray(raw) ? raw.map((c) => toInt(c, 'cell')) : [];
  if (!isValidCells(cells)) throw new DeckRowError(`stored cells of card ${number} in deck ${deckId} are not a valid card`);
  const fingerprint = String(row['fingerprint']);
  if (!/^[0-9a-f]{8}$/.test(fingerprint)) throw new DeckRowError(`stored fingerprint of card ${number} in deck ${deckId} is not 8 hex characters`);
  return { deckId, number, cells, fingerprint };
}

function rowToDeckCartela(row: Record<string, unknown>): DeckCartelaRow {
  return {
    deckId: toInt(row['deck_id'], 'deck id'),
    number: toInt(row['number'], 'cartela number'),
    registeredAt: toIso(row['registered_at'], 'registration time'),
    registeredBy: String(row['registered_by']),
  };
}

// The active deck as services read it: lockActive inside a transaction, activeDeckId anywhere. Unit tests pass a fake.
export interface ActiveDeckLock {
  lockActive(db: SqlQueryable, mode: 'share' | 'update'): Promise<number | null>;
  activeDeckId(db: SqlQueryable): Promise<number | null>;
}

export class PostgresDeckRepository {
  readonly #db: SqlQueryable;

  constructor(db: SqlQueryable) {
    this.#db = db;
  }

  // The active deck id (NULL = none), under the lock object. Must run on a Tx.
  async lockActive(mode: 'share' | 'update'): Promise<number | null> {
    const res = await this.#db.query(`SELECT deck_id FROM physical_active_deck WHERE singleton ${mode === 'update' ? 'FOR UPDATE' : 'FOR SHARE'}`);
    const row = res.rows[0];
    if (row === undefined) throw new DeckRowError('the active deck row is missing');
    return row['deck_id'] === null || row['deck_id'] === undefined ? null : toInt(row['deck_id'], 'active deck id');
  }

  // The active deck id without a lock (read snapshots, which are READ ONLY and cannot lock).
  async activeDeckId(): Promise<number | null> {
    const res = await this.#db.query('SELECT deck_id FROM physical_active_deck WHERE singleton');
    const row = res.rows[0];
    if (row === undefined) throw new DeckRowError('the active deck row is missing');
    return row['deck_id'] === null || row['deck_id'] === undefined ? null : toInt(row['deck_id'], 'active deck id');
  }

  // Newest first.
  async list(): Promise<DeckView[]> {
    const res = await this.#db.query(`SELECT ${DECK_COLUMNS} FROM physical_card_decks ORDER BY id DESC`);
    return res.rows.map(rowToDeck);
  }

  async findById(id: number): Promise<DeckView | null> {
    const res = await this.#db.query(`SELECT ${DECK_COLUMNS} FROM physical_card_decks WHERE id = $1`, [id]);
    const row = res.rows[0];
    return row ? rowToDeck(row) : null;
  }

  async findByCreateRequest(requestId: string): Promise<DeckView | null> {
    const res = await this.#db.query(`SELECT ${DECK_COLUMNS} FROM physical_card_decks WHERE create_request_id = $1`, [requestId]);
    const row = res.rows[0];
    return row ? rowToDeck(row) : null;
  }

  async findByActivateRequest(requestId: string): Promise<DeckView | null> {
    const res = await this.#db.query(`SELECT ${DECK_COLUMNS} FROM physical_card_decks WHERE activate_request_id = $1`, [requestId]);
    const row = res.rows[0];
    return row ? rowToDeck(row) : null;
  }

  async nextId(): Promise<number> {
    const res = await this.#db.query('SELECT COALESCE(max(id), 0) + 1 AS n FROM physical_card_decks');
    return toInt(res.rows[0]?.['n'], 'next deck id');
  }

  // The deck row and its 400 cards, one statement each. Refusals (23505 on the pending index or the primary key) reach the caller.
  async insertDeck(d: {
    readonly id: number;
    readonly label: string;
    readonly deckHash: string;
    readonly createdBy: string;
    readonly createRequestId: string;
    readonly cards: readonly { readonly number: number; readonly cells: readonly number[]; readonly fingerprint: string }[];
  }): Promise<void> {
    await this.#db.query(
      `INSERT INTO physical_card_decks (id, label, card_count, deck_hash, created_by, create_request_id) VALUES ($1, $2, $3, $4, $5, $6)`,
      [d.id, d.label, d.cards.length, d.deckHash, d.createdBy, d.createRequestId],
    );
    await this.#db.query(
      `INSERT INTO physical_cards (deck_id, number, cells, fingerprint)
       SELECT $1, t.n, string_to_array(t.cells, ',')::smallint[], t.fp
         FROM unnest($2::smallint[], $3::text[], $4::text[]) AS t(n, cells, fp) ORDER BY t.n`,
      [d.id, d.cards.map((c) => c.number), d.cards.map((c) => c.cells.join(',')), d.cards.map((c) => c.fingerprint)],
    );
  }

  async retire(id: number): Promise<void> {
    const res = await this.#db.query('UPDATE physical_card_decks SET retired_at = now() WHERE id = $1 AND retired_at IS NULL AND activated_at IS NOT NULL', [id]);
    if (res.rowCount !== 1) throw new DeckRowError(`deck ${id} could not be retired`);
  }

  async activate(id: number, requestId: string): Promise<void> {
    const res = await this.#db.query('UPDATE physical_card_decks SET activated_at = now(), activate_request_id = $2 WHERE id = $1 AND activated_at IS NULL', [id, requestId]);
    if (res.rowCount !== 1) throw new DeckRowError(`deck ${id} could not be activated`);
  }

  async setActive(id: number, actorId: string): Promise<void> {
    const res = await this.#db.query('UPDATE physical_active_deck SET deck_id = $1, version = version + 1, changed_by = $2 WHERE singleton', [id, actorId]);
    if (res.rowCount !== 1) throw new DeckRowError('the active deck row is missing');
  }

  // The card.deck.activated record of a deck: who activated it and which deck it replaced. Migration 0008
  // (physical_check_deck_activation) admits exactly one such record per activation, by the activating actor, naming deckId and
  // previousDeckId, and a deck is activated once. A repeated activation request is answered from it. null: never activated.
  async activationRecord(deckId: number): Promise<{ readonly actorId: string; readonly previousDeckId: number | null } | null> {
    const res = await this.#db.query(
      `SELECT actor_id, payload FROM physical_audit
        WHERE action = 'card.deck.activated'
          AND (CASE WHEN action = 'card.deck.activated' THEN payload::jsonb END) ->> 'deckId' = $1
        ORDER BY seq`,
      [String(deckId)],
    );
    if (res.rows.length === 0) return null;
    if (res.rows.length > 1) throw new DeckRowError(`deck ${deckId} has more than one activation record`);
    const row = res.rows[0]!;
    let payload: unknown;
    try {
      payload = JSON.parse(String(row['payload']));
    } catch {
      throw new DeckRowError('stored activation record is not JSON');
    }
    const prev = (payload as Record<string, unknown> | null)?.['previousDeckId'];
    if (prev !== null && !(typeof prev === 'number' && Number.isSafeInteger(prev) && prev >= 1)) throw new DeckRowError('stored previousDeckId is not a deck id');
    return { actorId: String(row['actor_id']), previousDeckId: prev };
  }

  // A live round blocks activation. Checked in the statement AFTER lockActive('update'), so it sees every round that committed
  // before the lock was granted.
  async liveRoundId(): Promise<string | null> {
    const res = await this.#db.query(`SELECT id FROM physical_rounds WHERE state IN ('selling', 'drawing', 'paused', 'win_pending', 'won') LIMIT 1`);
    const row = res.rows[0];
    return row ? String(row['id']) : null;
  }

  async cards(deckId: number, from: number, to: number): Promise<CardView[]> {
    const res = await this.#db.query(
      'SELECT deck_id, number, cells, fingerprint FROM physical_cards WHERE deck_id = $1 AND number BETWEEN $2 AND $3 ORDER BY number',
      [deckId, from, to],
    );
    return res.rows.map(rowToCard);
  }

  // Registrations of a deck. `numbers` limits them (ascending); omitted = all.
  async registrations(deckId: number, numbers?: readonly number[]): Promise<DeckCartelaRow[]> {
    const res = numbers === undefined
      ? await this.#db.query('SELECT deck_id, number, registered_at, registered_by FROM physical_deck_cartelas WHERE deck_id = $1 ORDER BY number', [deckId])
      : await this.#db.query(
        'SELECT deck_id, number, registered_at, registered_by FROM physical_deck_cartelas WHERE deck_id = $1 AND number = ANY ($2::smallint[]) ORDER BY number',
        [deckId, [...numbers]],
      );
    return res.rows.map(rowToDeckCartela);
  }

  async countRegistered(deckId: number): Promise<number> {
    const res = await this.#db.query('SELECT count(*)::int AS n FROM physical_deck_cartelas WHERE deck_id = $1', [deckId]);
    return toInt(res.rows[0]?.['n'], 'registration count');
  }

  async isRegistered(deckId: number, number: number): Promise<boolean> {
    const res = await this.#db.query('SELECT 1 FROM physical_deck_cartelas WHERE deck_id = $1 AND number = $2', [deckId, number]);
    return res.rows.length === 1;
  }

  // Inserts the numbers not yet registered in the deck, ascending, and returns the ones it inserted. Must run on a Tx that holds
  // lockActive('share') on this deck.
  async register(deckId: number, numbers: readonly number[], actorId: string): Promise<number[]> {
    if (numbers.length === 0) return [];
    const sorted = [...numbers].sort((a, b) => a - b);
    const res = await this.#db.query(
      `INSERT INTO physical_deck_cartelas (deck_id, number, registered_by)
       SELECT $1, t.n, $3 FROM unnest($2::smallint[]) AS t(n) ORDER BY t.n
       ON CONFLICT DO NOTHING
       RETURNING number`,
      [deckId, sorted, actorId],
    );
    return res.rows.map((r) => toInt(r['number'], 'cartela number')).sort((a, b) => a - b);
  }
}

export const postgresActiveDeck: ActiveDeckLock = {
  lockActive: (db, mode) => new PostgresDeckRepository(db).lockActive(mode),
  activeDeckId: (db) => new PostgresDeckRepository(db).activeDeckId(),
};
