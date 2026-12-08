// Winning patterns of a round (P5-C): read the 13 patterns, read a round's selection, save a new selection.
//
// Who: the routes check authorize(role, 'round.patterns.set') for the save (main admin only, fresh check, PIN) and 'dashboard.view'
// for the reads. This service checks the actor and the inputs and never decides a permission. The previous round's selection is
// read only when the caller asks for it (the route does so for a main admin only), so an operator's read never touches it.
//
// set is one UnitOfWork transaction, in this order (plan P5-C v2, section 4: the P5-B1 request ownership):
//   1. lock the round row FOR UPDATE (not found: round_not_found). A retry of the same request waits here for the original.
//   2. repeat lookup by clientRequestId. The same admin, round, patterns and expected revision: a replay, answered with the stored
//      revision and nothing written (also after the round started). Anything else: idempotency_conflict, revealing nothing.
//   3. the round must be selling (patterns_locked)
//   4. expectedRevision must be the current revision, 0 when there is none (version_conflict)
//   5. insert revision + 1, then round.patterns.set { roundId, revision, patterns }. Migration 0009 checks both at COMMIT.
// A 23505 on the request id (a retry that raced the original past step 2) is answered by looking the request up again.
import { PATTERNS, isCanonicalSelection, numbersNeeded, validateSelection, type PatternDefinition, type PatternId, type SelectionFailure } from '../domain/patterns.ts';
import { PostgresPatternRepository, type PatternRevisionView, type PatternStore, type PreviousSelection } from '../db/patternRepository.ts';
import type { SqlQueryable } from '../db/pgTypes.ts';
import { PostgresRoundRepository, type RoundStore, type RoundView } from '../db/roundRepository.ts';
import type { Tx } from '../db/unitOfWork.ts';

export const PATTERNS_SET_ACTION = 'round.patterns.set';

const ACTOR_RE = /^[A-Za-z0-9_.:-]{1,64}$/;
const ROUND_ID_RE = /^[A-Za-z0-9_.:-]{1,64}$/; // physical_rounds_id_ck
const REQUEST_RE = /^[A-Za-z0-9_-]{8,64}$/; // physical_round_patterns_request_ck
export const EXPECTED_REVISION_MAX = 1_000_000;

export type PatternServiceErrorCode = 'invalid_actor' | 'invalid_input' | 'round_not_found' | 'idempotency_conflict' | 'patterns_locked' | 'version_conflict';

export class PatternServiceError extends Error {
  readonly code: PatternServiceErrorCode;
  constructor(code: PatternServiceErrorCode, message: string) {
    super(message);
    this.name = 'PatternServiceError';
    this.code = code;
  }
}

export type PatternInputField = 'roundId' | 'patterns' | 'expectedRevision' | 'clientRequestId';

export class PatternInputError extends PatternServiceError {
  readonly field: PatternInputField;
  readonly reason: SelectionFailure | 'invalid';
  constructor(field: PatternInputField, reason: SelectionFailure | 'invalid', message: string) {
    super('invalid_input', message);
    this.name = 'PatternInputError';
    this.field = field;
    this.reason = reason;
  }
}

const SELECTION_MESSAGES: Readonly<Record<SelectionFailure, string>> = {
  not_a_list: 'patterns must be a list of pattern ids',
  empty: 'select at least one pattern',
  too_many: `select at most ${PATTERNS.length} patterns`,
  not_a_string: 'every pattern id must be text',
  unknown: 'a pattern id is not one of the 13 patterns',
  duplicate: 'a pattern is selected twice',
};

// The checks a route runs before the PIN, and the service again. Each throws a PatternInputError.
export function checkRoundId(value: unknown): string {
  if (typeof value !== 'string' || !ROUND_ID_RE.test(value)) throw new PatternInputError('roundId', 'invalid', 'round id must be 1 to 64 characters: letters, digits, _ . : -');
  return value;
}

export function checkPatterns(value: unknown): readonly PatternId[] {
  const r = validateSelection(value);
  if (!r.ok) throw new PatternInputError('patterns', r.reason, SELECTION_MESSAGES[r.reason]);
  return r.patterns;
}

export function checkExpectedRevision(value: unknown): number {
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 0 || value > EXPECTED_REVISION_MAX) {
    throw new PatternInputError('expectedRevision', 'invalid', 'expectedRevision must be the current revision: a whole number from 0');
  }
  return value;
}

export function checkRequestId(value: unknown): string {
  if (typeof value !== 'string' || !REQUEST_RE.test(value)) throw new PatternInputError('clientRequestId', 'invalid', 'clientRequestId must be 8 to 64 characters: letters, digits, _ -');
  return value;
}

export interface PatternTxRunner {
  run<T>(fn: (tx: Tx) => Promise<T>): Promise<T>;
}

export interface PatternServiceOptions {
  readonly uow: PatternTxRunner;
  readonly db: SqlQueryable; // reads (the pool)
  readonly store?: (db: SqlQueryable) => PatternStore; // default: PostgresPatternRepository
  readonly rounds?: (db: SqlQueryable) => RoundStore; // default: PostgresRoundRepository
}

// A round's current selection. revision 0 and no patterns when none was saved. locked: the round is no longer selling.
export interface RoundSelection {
  readonly roundId: string;
  readonly roundNumber: number;
  readonly revision: number;
  readonly patterns: readonly PatternId[];
  readonly setBy: string | null;
  readonly setAt: string | null;
  readonly locked: boolean;
}

export interface RoundSelectionRead {
  readonly selection: RoundSelection;
  readonly previous?: PreviousSelection | null; // only when asked for (main admin)
}

export interface PatternSetResult {
  readonly selection: RoundSelection;
  readonly replayed: boolean;
}

export interface PatternListItem extends PatternDefinition {
  readonly numbersNeeded: number;
}

function assertActor(actorId: unknown): asserts actorId is string {
  if (typeof actorId !== 'string' || !ACTOR_RE.test(actorId)) throw new PatternServiceError('invalid_actor', 'actor id must be 1 to 64 characters: letters, digits, _ . : -');
}

const notFound = (roundId: string) => new PatternServiceError('round_not_found', `round ${roundId} does not exist`);
// The same request id from another admin or for another request: refused, and nothing about the original request is revealed.
const requestConflict = () => new PatternServiceError('idempotency_conflict', 'this clientRequestId was already used for another request: send a new one');

const field = (err: unknown, key: string): unknown => (typeof err === 'object' && err !== null ? (err as Record<string, unknown>)[key] : undefined);
const isRequestConflict = (err: unknown): boolean => field(err, 'code') === '23505' && field(err, 'constraint') === 'physical_round_patterns_request_uq';
const isLockedRefusal = (err: unknown): boolean => field(err, 'code') === '23514' && field(err, 'constraint') === 'physical_round_patterns_locked';

const sameList = (a: readonly string[], b: readonly string[]): boolean => a.length === b.length && a.every((x, i) => x === b[i]);

function selectionOf(round: RoundView, rev: PatternRevisionView | null): RoundSelection {
  return {
    roundId: round.id,
    roundNumber: round.roundNumber,
    revision: rev?.revision ?? 0,
    patterns: rev === null ? [] : [...rev.patterns],
    setBy: rev?.setBy ?? null,
    setAt: rev?.setAt ?? null,
    locked: round.state !== 'selling',
  };
}

// Thrown inside the transaction to end it without writing (UnitOfWork refuses a commit without an audit record, and a repeat must
// not write one). Caught outside the transaction and turned into the replay result.
class ReplaySignal extends Error {
  readonly result: PatternSetResult;
  constructor(result: PatternSetResult) {
    super('replay');
    this.name = 'ReplaySignal';
    this.result = result;
  }
}

export class PatternService {
  readonly #uow: PatternTxRunner;
  readonly #db: SqlQueryable;
  readonly #store: (db: SqlQueryable) => PatternStore;
  readonly #rounds: (db: SqlQueryable) => RoundStore;

  constructor(opts: PatternServiceOptions) {
    this.#uow = opts.uow;
    this.#db = opts.db;
    this.#store = opts.store ?? ((q) => new PostgresPatternRepository(q));
    this.#rounds = opts.rounds ?? ((q) => new PostgresRoundRepository(q));
  }

  // The 13 patterns in canonical order.
  list(): PatternListItem[] {
    return PATTERNS.map((p) => ({ id: p.id, label: p.label, positions: [...p.positions], numbersNeeded: numbersNeeded(p.id) }));
  }

  async get(roundId: unknown, opts: { readonly withPrevious: boolean }): Promise<RoundSelectionRead> {
    const id = checkRoundId(roundId);
    const round = await this.#rounds(this.#db).findById(id);
    if (round === null) throw notFound(id);
    const store = this.#store(this.#db);
    const selection = selectionOf(round, await store.current(id));
    if (!opts.withPrevious) return { selection };
    return { selection, previous: await store.previousSelection(id) };
  }

  async set(cmd: { readonly actorId: string; readonly roundId: unknown; readonly patterns: unknown; readonly expectedRevision: unknown; readonly clientRequestId: unknown }): Promise<PatternSetResult> {
    assertActor(cmd.actorId);
    const actorId = cmd.actorId;
    const roundId = checkRoundId(cmd.roundId);
    const patterns = checkPatterns(cmd.patterns);
    const expected = checkExpectedRevision(cmd.expectedRevision);
    const requestId = checkRequestId(cmd.clientRequestId);
    // A stored revision answers this request when it is this admin's, for this round, with the same patterns and expected revision.
    const replayOf = (round: RoundView, prior: PatternRevisionView): PatternSetResult => {
      if (prior.setBy !== actorId || prior.roundId !== roundId || !sameList(prior.patterns, patterns) || prior.revision !== expected + 1) throw requestConflict();
      return { selection: selectionOf(round, prior), replayed: true };
    };
    try {
      return await this.#uow.run(async (tx) => {
        const round = await this.#rounds(tx).lockById(roundId); // 1. business row lock
        if (round === null) throw notFound(roundId);
        const store = this.#store(tx);
        const prior = await store.findByRequest(requestId); // 2. repeat
        if (prior !== null) throw new ReplaySignal(replayOf(round, prior));
        if (round.state !== 'selling') throw new PatternServiceError('patterns_locked', `round ${roundId} is ${round.state}: its patterns are fixed`); // 3.
        const current = await store.current(roundId); // 4.
        const currentRevision = current?.revision ?? 0;
        if (expected !== currentRevision) throw new PatternServiceError('version_conflict', `the selection changed (current revision ${currentRevision}): reload it and try again`);
        const revision = currentRevision + 1; // 5.
        await store.insert({ roundId, revision, patterns, setBy: actorId, clientRequestId: requestId });
        await tx.audit.append({ actorId, action: PATTERNS_SET_ACTION, roundId, payload: { roundId, revision, patterns: [...patterns] } });
        const saved = await store.current(roundId);
        if (saved === null || saved.revision !== revision || !isCanonicalSelection(saved.patterns)) throw new Error('the saved revision cannot be read back'); // unreachable
        return { selection: selectionOf(round, saved), replayed: false };
      });
    } catch (err) {
      if (err instanceof ReplaySignal) return err.result;
      if (isRequestConflict(err)) {
        // Reported only after the other transaction ended: if it was this same request, its revision is committed and visible now.
        const prior = await this.#store(this.#db).findByRequest(requestId);
        const round = await this.#rounds(this.#db).findById(roundId);
        if (prior !== null && round !== null) return replayOf(round, prior);
        throw requestConflict();
      }
      if (isLockedRefusal(err)) throw new PatternServiceError('patterns_locked', `round ${roundId} is no longer selling: its patterns are fixed`);
      throw err;
    }
  }
}
