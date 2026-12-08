// Rounds (Stage 4D): create a round, move it through the state machine, read it.
//
// Every command is one UnitOfWork transaction, in the lock order UnitOfWork asks for:
//   create   read the active deck under its share lock (P5-B1), read the approved commission, insert the round on that deck (the
//            one-live-round index decides a race; migration 0008 refuses a round without the active deck), insert the "create"
//            transition, audit round.created
//            Refusal order: commission_not_approved, then round_already_live, then no_active_deck.
//   move     lock the round row (FOR UPDATE), recheck the permission where it depends on the state, decide with nextState(),
//            update the row, insert the transition, audit the command
//   start    (P5-C) after nextState() (not found, state, no_sales), the round must have a pattern selection (patterns_not_set).
//            Migration 0009 refuses the start without one too, and copies the approved draw interval into an auto round; the service
//            never sends the interval, it reads it back with the round.
// Migration 0002 checks at COMMIT that the round, its history and its audit records agree, and refuses the commit otherwise.
// Anything that fails rolls the whole command back.
//
// The decisions come from the Stage 1 domain: nextState() for every move, authorize() for the cancel permission,
// createBallOrder() / newCommitmentSalt() / commitBallOrder() for the hidden order of a server drawn round, parseDrawMode() for the
// mode. This file only adds the snapshot values and the inputs the domain does not check (actor, id, cancel reason, commission).
//
// Hidden data: the ball order and salt are generated here at start, written once, and never returned. Reads go through RoundView,
// which has no field for them (see roundRepository.ts). Audit payloads carry the public commitment only. A database error raised
// while a round row is written is cleaned in roundRepository.ts so its detail (the failing row) cannot carry them either.
//
// Recovery (Stage 4G). recoverPause() is the only writer of 'round.recovered': at boot, before the HTTP server starts, a round
// still drawing after a crash is paused as actor 'system'. Called by src/services/recoveryService.ts only, never bound to a route.
//
// Automatic pause (P5-E). pauseAuto() is the pause the automatic drawing scheduler makes, as actor AUTO_DRAW_ACTOR, with the cause as
// the transition reason and in the round.paused payload. Called by the scheduler only, never bound to a route.
//
// Permissions. Routes call domain/permissions.ts authorize() before calling this service, and do the fresh check and the PIN that
// authorize() asks for. Where the answer depends on the round state (cancel), this service checks again on the LOCKED row, so a
// state change between the route's check and the transaction can never let a command through that the new state forbids.
//
// New business (B1). create() runs the new-business check (src/services/newBusiness.ts: account, suspension, subscription) first in
// its transaction, with the caller's role. No other command does: a round already created may start, draw and finish after its
// operator's subscription expires or is suspended.
import { randomUUID } from 'node:crypto';
import { BALL_COUNT, commitBallOrder, createBallOrder, hasServerBallOrder, newCommitmentSalt, parseDrawMode, type DrawMode } from '../domain/draw.ts';
import { ROLES, authorize, type DenialReason, type Role } from '../domain/permissions.ts';
import { AUTO_DRAW_ACTOR, AUTO_PAUSE_CAUSES, RECOVERED_ACTION, RECOVERY_ACTOR, RECOVERY_CAUSE, isAutoPauseCause, type AutoPauseCause } from '../domain/roundHistory.ts';
import { nextState, type RoundCommand, type RoundState, type TransitionFailureCode } from '../domain/roundStateMachine.ts';
import type { SqlQueryable } from '../db/pgTypes.ts';
import { LIST_LIMIT_MAX, PostgresRoundRepository, RoundWriteError, type RoundChange, type RoundStore, type RoundTransitionView, type RoundView } from '../db/roundRepository.ts';
import { PostgresActiveSalesCounter } from '../db/salesRepository.ts';
import { postgresActiveDeck, type ActiveDeckLock } from '../db/deckRepository.ts';
import { postgresPatternSelection, type PatternSelectionCheck } from '../db/patternRepository.ts';
import type { Tx } from '../db/unitOfWork.ts';
import { postgresEntitlement, type EntitlementReader } from '../db/entitlementRepository.ts';
import { enforceNewBusiness } from './newBusiness.ts';
import { PostgresMoneyRepository } from '../db/moneyRepository.ts';
import { refundEverySale, type RefundStore } from './refunds.ts';

// Snapshot taken at round creation (RULES.md "Units"). The database refuses any other price or player limit
// (physical_rounds_price_ck, physical_rounds_limit_ck) and an operator share outside 0 to 5000 (physical_rounds_operator_ck).
// The operator commission has NO default (owner decision). It comes from the approved setting (ApprovedCommissionSource), in basis
// points, 0 to 5000 (0 to 50 %). The winners' share is always the rest: 10000 - operator (physical_rounds_split_ck).
export const ROUND_PRICE_SANTIM = 1000;
export const ROUND_PLAYER_LIMIT = 20;
export const MIN_OPERATOR_BP = 0;
export const MAX_OPERATOR_BP = 5000;
export const TOTAL_BP = 10000;
export const CANCEL_REASON_MAX = 500; // characters (code points), as char_length() counts them

// The audit action of each command. Must stay inside physical_round_audit_actions() in migration 0002; test/pg.round.test.ts compares them.
// 'round.recovered' (the recovery pause after a crash) is written by recoverPause() only, with RECOVERY_REASON on its transition.
// P5-H (owner decision, 2026-12-08): the close has its own audit record, round.closed, written after the settle move's
// settlement.computed in the same transaction. Migration 0019 refuses a settle without exactly one matching record. No amount.
export const ROUND_CLOSED_ACTION = 'round.closed';
export const roundClosedPayload = (roundId: string, from: string, version: number) => ({ roundId, from, to: 'settled', version });

export const ROUND_AUDIT_ACTION: Readonly<Record<RoundCommand | 'create', string>> = {
  create: 'round.created',
  start: 'round.started',
  pause: 'round.paused',
  resume: 'round.resumed',
  cancel: 'round.cancelled',
  detect_win: 'win.detected', // W1: written by the draw that completes a card, never by #move
  declare_win: 'win.determined',
  reject_win: 'win.rejected', // W2
  settle: 'settlement.computed',
};

// The reason stored on the recovery pause transition. The history validator requires a reason on exactly the recovery pauses.
export const RECOVERY_REASON = 'recovered after a server restart';

const ACTOR_RE = /^[A-Za-z0-9_.:-]{1,64}$/; // physical_rounds_actor_ck, physical_round_transitions_actor_ck, audit actor rule
const ROUND_ID_RE = /^[A-Za-z0-9_.:-]{1,64}$/; // physical_rounds_id_ck

// Read-only collaborators get this view of the transaction: the same connection and snapshot, but SELECT only (a lock such as
// FOR SHARE is fine) and no audit. tx.query already refuses multi-statement text, so a SELECT cannot hide a second statement.
// A guard against mistakes in our own code, like UnitOfWork's allow list, not a sandbox.
export class ReadOnlyStatementError extends Error {
  constructor() {
    super('this collaborator is read-only: only SELECT statements are allowed');
    this.name = 'ReadOnlyStatementError';
  }
}
function readOnly(tx: Tx): SqlQueryable {
  return {
    query: (text, values) => (typeof text === 'string' && /^\s*SELECT\b/i.test(text) ? tx.query(text, values) : Promise.reject(new ReadOnlyStatementError())),
  };
}

// Number of non-voided sales in a round. Called inside the start transaction AFTER the round row is locked (FOR UPDATE).
// RULES.md: at least one sale is required before the first draw, and nextState() refuses 'start' without one.
// Contract, kept by the Stage 4E implementation:
//   - read-only. It gets a SELECT-only view of the transaction and no audit access.
//   - the sale registration path MUST lock the same round row FOR UPDATE and check that the round is still 'selling' inside the
//     sale transaction (SaleService does; the 0003 insert trigger locks it again). FOR SHARE is not enough: two sales holding it
//     would not block each other and could both pass the player limit. The lock conflicts with start's FOR UPDATE, so a sale and a
//     start are serialized: no sale can commit into a round that has started, and the count start reads cannot miss a sale that
//     committed first.
// The real counter is PostgresActiveSalesCounter (salesRepository.ts), the default below.
export interface ActiveSalesCounter {
  countActiveSales(db: SqlQueryable, roundId: string): Promise<number>;
}

// The operator commission a main admin approved. Owner decision:
//   - it lives in PostgreSQL as a persistent setting (dedicated settings stage, before routes; not built yet)
//   - only a main admin with authorize(role, 'settings.change') (fresh check and PIN) sets or changes it
//   - operators never submit or choose it: create() has no commission input at all
//   - null means no approved value: round creation is refused
// Read inside the create transaction through the same read-only view. The settings stage should read its row FOR SHARE, so a change
// of the setting and a round creation are serialized and the round snapshots exactly the value that was approved at that moment.
export interface ApprovedCommissionSource {
  approvedOperatorBp(db: SqlQueryable): Promise<number | null>;
}

export type RoundServiceErrorCode =
  | 'invalid_actor'
  | 'invalid_input'
  | 'round_not_found'
  | 'round_already_live'
  | 'transition_refused'
  | 'permission_denied'
  | 'commission_not_approved'
  | 'no_active_deck'
  | 'patterns_not_set';

export class RoundServiceError extends Error {
  readonly code: RoundServiceErrorCode;
  constructor(code: RoundServiceErrorCode, message: string) {
    super(message);
    this.name = 'RoundServiceError';
    this.code = code;
  }
}

export class RoundActorError extends RoundServiceError {
  constructor() {
    super('invalid_actor', 'actor id must be 1 to 64 characters: letters, digits, _ . : -');
    this.name = 'RoundActorError';
  }
}

export type RoundInputField = 'roundId' | 'drawMode' | 'reason' | 'limit';
export type RoundInputReason = 'invalid' | 'empty' | 'too_long' | 'out_of_range';

export class RoundInputError extends RoundServiceError {
  readonly field: RoundInputField;
  readonly reason: RoundInputReason;
  constructor(field: RoundInputField, reason: RoundInputReason, message: string) {
    super('invalid_input', message);
    this.name = 'RoundInputError';
    this.field = field;
    this.reason = reason;
  }
}

export class RoundNotFoundError extends RoundServiceError {
  constructor(id: string) {
    super('round_not_found', `round ${id} does not exist`);
    this.name = 'RoundNotFoundError';
  }
}

export class RoundAlreadyLiveError extends RoundServiceError {
  readonly liveRoundId: string | null;
  constructor(liveRoundId: string | null) {
    super('round_already_live', `another round is still live${liveRoundId ? ` (${liveRoundId})` : ''}: finish or cancel it first`);
    this.name = 'RoundAlreadyLiveError';
    this.liveRoundId = liveRoundId;
  }
}

export class RoundTransitionError extends RoundServiceError {
  readonly reason: TransitionFailureCode;
  readonly from: RoundState;
  readonly command: RoundCommand;
  constructor(reason: TransitionFailureCode, from: RoundState, command: RoundCommand, message: string) {
    super('transition_refused', message);
    this.name = 'RoundTransitionError';
    this.reason = reason;
    this.from = from;
    this.command = command;
  }
}

// The role may not run this command on the round in its CURRENT (locked) state. HTTP 403, like every authorize() denial.
export class RoundPermissionError extends RoundServiceError {
  readonly reason: DenialReason;
  readonly state: RoundState | null; // the locked state the decision was made on, null when refused before the transaction
  constructor(reason: DenialReason, state: RoundState | null) {
    super('permission_denied', `not allowed${state ? ` while the round is ${state}` : ''} (${reason})`);
    this.name = 'RoundPermissionError';
    this.reason = reason;
    this.state = state;
  }
}

// No card deck is active (P5-B1). Nothing is created. A main admin must create and activate a deck first.
export class RoundNoActiveDeckError extends RoundServiceError {
  constructor() {
    super('no_active_deck', 'no card deck is active: a main admin must create and activate one before a round can be created');
    this.name = 'RoundNoActiveDeckError';
  }
}

// The round has no winning pattern selection (P5-C). Nothing is written. A main admin must select the patterns first.
export class RoundPatternsNotSetError extends RoundServiceError {
  constructor() {
    super('patterns_not_set', 'the winning patterns are not selected: a main admin must select them before the round can start');
    this.name = 'RoundPatternsNotSetError';
  }
}

export type CommissionFailure = 'missing' | 'invalid' | 'out_of_range';

// No approved commission, or the stored value is not a valid one. Nothing is created. A main admin must approve a value first.
export class RoundCommissionError extends RoundServiceError {
  readonly reason: CommissionFailure;
  constructor(reason: CommissionFailure) {
    super(
      'commission_not_approved',
      reason === 'missing'
        ? 'no approved operator commission: a main admin must set one before a round can be created'
        : `the approved operator commission is not valid (${reason}): it must be a whole number of basis points from ${MIN_OPERATOR_BP} to ${MAX_OPERATOR_BP}`,
    );
    this.name = 'RoundCommissionError';
    this.reason = reason;
  }
}

// Cancel reason: trimmed, 1 to 500 characters, no NUL (PostgreSQL text cannot hold one). Same limits as physical_rounds_reason_ck.
export function validateCancelReason(value: unknown): { readonly ok: true; readonly reason: string } | { readonly ok: false; readonly code: 'empty' | 'too_long' | 'invalid' } {
  if (typeof value !== 'string') return { ok: false, code: 'empty' };
  if (value.includes('\u0000')) return { ok: false, code: 'invalid' };
  const reason = value.trim();
  if (reason === '') return { ok: false, code: 'empty' };
  if (Array.from(reason).length > CANCEL_REASON_MAX) return { ok: false, code: 'too_long' };
  return { ok: true, reason };
}

// Operator commission in basis points. Missing (undefined or null), not a whole number (a number in a string such as "2000" too),
// or outside 0 to 5000 is refused.
export function validateOperatorBp(value: unknown): { readonly ok: true; readonly value: number } | { readonly ok: false; readonly reason: CommissionFailure } {
  if (value === undefined || value === null) return { ok: false, reason: 'missing' };
  if (typeof value !== 'number' || !Number.isInteger(value)) return { ok: false, reason: 'invalid' };
  if (value < MIN_OPERATOR_BP || value > MAX_OPERATOR_BP) return { ok: false, reason: 'out_of_range' };
  return { ok: true, value: value === 0 ? 0 : value }; // -0 becomes 0
}

// recoverPause(): what happened to the round. 'not_drawing': it was no longer drawing once locked, so nothing was written.
export type RecoverPauseResult =
  | { readonly outcome: 'recovered'; readonly round: RoundView; readonly drawCount: number }
  | { readonly outcome: 'not_drawing'; readonly state: RoundState };

// Re-reads the locked round's complete history through the read-only view of the recovery transaction, validates it, and returns
// its number of draws. Throws when the history is damaged, which rolls the recovery transaction back.
export type RecoveryHistoryCheck = (db: SqlQueryable, roundId: string) => Promise<{ readonly drawCount: number }>;

// Thrown inside the recovery transaction to roll it back when the round is no longer drawing; recoverPause() turns it into a result.
class NotDrawingSignal extends Error {
  readonly state: RoundState;
  constructor(state: RoundState) {
    super('the round is no longer drawing');
    this.name = 'NotDrawingSignal';
    this.state = state;
  }
}

// The slice of UnitOfWork the service needs, so unit tests can pass a scripted runner.
export interface TxRunner {
  run<T>(fn: (tx: Tx) => Promise<T>): Promise<T>;
}

export interface RoundServiceOptions {
  readonly uow: TxRunner; // every write
  readonly db: SqlQueryable; // reads (the pool)
  readonly sales?: ActiveSalesCounter; // default: PostgresActiveSalesCounter (the sales in physical_sales)
  readonly commission: ApprovedCommissionSource;
  readonly store?: (db: SqlQueryable) => RoundStore; // default: PostgresRoundRepository
  readonly newId?: () => string; // default: randomUUID
  readonly rng?: (maxExclusive: number) => number; // ball order shuffle; default: node:crypto randomInt (see createBallOrder)
  readonly decks?: ActiveDeckLock; // default: physical_active_deck
  readonly patterns?: PatternSelectionCheck; // default: physical_round_patterns (P5-C)
  readonly entitlement?: EntitlementReader; // B1, create() only; default: the PostgreSQL reader (enforced)
  readonly refunds?: (db: SqlQueryable) => RefundStore; // W2, cancel() only; default: PostgresMoneyRepository
}

function assertActor(actorId: unknown): asserts actorId is string {
  if (typeof actorId !== 'string' || !ACTOR_RE.test(actorId)) throw new RoundActorError();
}

function assertRoundId(roundId: unknown): asserts roundId is string {
  if (typeof roundId !== 'string' || !ROUND_ID_RE.test(roundId)) throw new RoundInputError('roundId', 'invalid', 'round id must be 1 to 64 characters: letters, digits, _ . : -');
}

const isRole = (value: unknown): value is Role => typeof value === 'string' && (ROLES as readonly string[]).includes(value);

export class RoundService {
  readonly #uow: TxRunner;
  readonly #db: SqlQueryable;
  readonly #sales: ActiveSalesCounter;
  readonly #commission: ApprovedCommissionSource;
  readonly #store: (db: SqlQueryable) => RoundStore;
  readonly #newId: () => string;
  readonly #rng: ((maxExclusive: number) => number) | undefined;
  readonly #decks: ActiveDeckLock;
  readonly #patterns: PatternSelectionCheck;
  readonly #entitlement: EntitlementReader;
  readonly #refunds: (db: SqlQueryable) => RefundStore;

  constructor(opts: RoundServiceOptions) {
    this.#uow = opts.uow;
    this.#db = opts.db;
    this.#sales = opts.sales ?? new PostgresActiveSalesCounter();
    this.#commission = opts.commission;
    this.#store = opts.store ?? ((q) => new PostgresRoundRepository(q));
    this.#newId = opts.newId ?? randomUUID;
    this.#rng = opts.rng;
    this.#decks = opts.decks ?? postgresActiveDeck;
    this.#patterns = opts.patterns ?? postgresPatternSelection;
    this.#entitlement = opts.entitlement ?? postgresEntitlement;
    this.#refunds = opts.refunds ?? ((q) => new PostgresMoneyRepository(q));
  }

  // Creates a selling round. Price and player limit are fixed snapshots. The operator commission is NOT an input: it is the value a
  // main admin approved (ApprovedCommissionSource), read inside this transaction and validated before anything is written. No
  // approved value, or an invalid one, refuses the creation. Both shares are stored on the round and in the audit record.
  // B1: `role` is the caller's role from requireAccess; without one the caller is checked as an operator (src/services/newBusiness.ts).
  async create(cmd: { readonly actorId: string; readonly drawMode: DrawMode; readonly role?: Role }): Promise<RoundView> {
    assertActor(cmd.actorId);
    const drawMode = parseDrawMode(cmd.drawMode);
    if (drawMode === null) throw new RoundInputError('drawMode', 'invalid', 'draw mode must be auto, manual-server or manual-keyed');
    const id = this.#newId();
    assertRoundId(id);
    const actorId = cmd.actorId;
    return this.#uow.run(async (tx) => {
      // B1: account, suspension, subscription, on rows locked FOR SHARE, before any other lock and before anything is written.
      await enforceNewBusiness(this.#entitlement, readOnly(tx), actorId, cmd.role);
      // The lock object first: a deck activation in progress is waited for, and this round then gets the new deck.
      const deckId = await this.#decks.lockActive(readOnly(tx), 'share');
      const approved = validateOperatorBp(await this.#commission.approvedOperatorBp(readOnly(tx)));
      if (!approved.ok) throw new RoundCommissionError(approved.reason);
      const operatorBp = approved.value;
      const store = this.#store(tx);
      const snapshot = { priceSantim: ROUND_PRICE_SANTIM, winnersBp: TOTAL_BP - operatorBp, operatorBp, playerLimit: ROUND_PLAYER_LIMIT };
      let inserted: boolean;
      try {
        inserted = await store.insertRound({ id, drawMode, createdBy: actorId, deckId, ...snapshot });
      } catch (err) {
        if (err instanceof RoundWriteError && err.constraint === 'physical_rounds_deck_active') throw new RoundNoActiveDeckError();
        throw err;
      }
      if (!inserted) {
        // The concurrent creator has committed by now (ON CONFLICT waited for it), so this read sees its round.
        throw new RoundAlreadyLiveError((await store.findLive())?.id ?? null);
      }
      if (deckId === null) throw new RoundNoActiveDeckError(); // backstop: the database refuses this insert already
      await store.insertTransition({ roundId: id, fromState: null, toState: 'selling', command: 'create', actorId, reason: null });
      await tx.audit.append({ actorId, action: ROUND_AUDIT_ACTION.create, roundId: id, payload: { drawMode, ...snapshot } });
      return this.#mustRead(store, id);
    });
  }

  start(cmd: { readonly roundId: string; readonly actorId: string }): Promise<RoundView> {
    return this.#move(cmd.roundId, cmd.actorId, 'start', null);
  }

  pause(cmd: { readonly roundId: string; readonly actorId: string }): Promise<RoundView> {
    return this.#move(cmd.roundId, cmd.actorId, 'pause', null);
  }

  resume(cmd: { readonly roundId: string; readonly actorId: string }): Promise<RoundView> {
    return this.#move(cmd.roundId, cmd.actorId, 'resume', null);
  }

  // RULES.md "Cancelled rounds": before the first draw any operator may cancel, after it only a main admin, never after a win.
  // The route checks authorize(role, 'round.cancel', { roundState }) first and does the fresh check and PIN it asks for. That state
  // may be stale by the time the transaction runs, so the permission is decided AGAIN here on the locked row, before any write.
  cancel(cmd: { readonly roundId: string; readonly actorId: string; readonly role: Role | null; readonly reason: string }): Promise<RoundView> {
    if (cmd.role !== null && !isRole(cmd.role)) return Promise.reject(new RoundPermissionError('not_authorized', null));
    const role = cmd.role;
    const r = validateCancelReason(cmd.reason);
    if (!r.ok) {
      const msg = r.code === 'too_long' ? `a cancel reason is at most ${CANCEL_REASON_MAX} characters` : r.code === 'empty' ? 'a cancel reason is required' : 'a cancel reason cannot contain a NUL character';
      return Promise.reject(new RoundInputError('reason', r.code, msg));
    }
    return this.#move(cmd.roundId, cmd.actorId, 'cancel', r.reason, (cur) => {
      const decision = authorize(role, 'round.cancel', { roundState: cur.state });
      if (!decision.allowed) throw new RoundPermissionError(decision.reason, cur.state);
    });
  }

  // INTERNAL ONLY. Completion moves for the winner verification and settlement workflows of the later money phase, which call them
  // from inside their own logic. They are not operator commands (OPERATOR_COMMANDS) and must never be bound to an HTTP route.
  // They change the state only: winner scanning and settlement amounts are not done here.
  declareWin(cmd: { readonly roundId: string; readonly actorId: string }): Promise<RoundView> {
    return this.#move(cmd.roundId, cmd.actorId, 'declare_win', null);
  }

  settle(cmd: { readonly roundId: string; readonly actorId: string }): Promise<RoundView> {
    return this.#move(cmd.roundId, cmd.actorId, 'settle', null);
  }

  // INTERNAL ONLY (P5-E, plan §4.4). The automatic pause: the same move as pause(), as AUTO_DRAW_ACTOR, transition reason = cause,
  // one round.paused audit with {command, from, to, version, cause}. An unknown cause is refused before any transaction. A round no
  // longer drawing is refused by nextState() (transition_refused) and nothing is written.
  pauseAuto(cmd: { readonly roundId: string; readonly cause: AutoPauseCause }): Promise<RoundView> {
    if (!isAutoPauseCause(cmd.cause)) return Promise.reject(new RoundInputError('reason', 'invalid', `an automatic pause cause must be one of ${AUTO_PAUSE_CAUSES.join(', ')}`));
    return this.#move(cmd.roundId, AUTO_DRAW_ACTOR, 'pause', cmd.cause);
  }

  // INTERNAL ONLY (Stage 4G, D1 and D4). The recovery pause of one round, in one transaction:
  //   1. lock the round row (FOR UPDATE). No longer drawing (paused, won, ...): roll back, write nothing, report 'not_drawing'.
  //   2. checkHistory: the round's complete history, re-read under the lock and validated. Damaged: it throws and everything rolls back.
  //   3. drawing -> paused (nextState), transition 'pause' by RECOVERY_ACTOR with RECOVERY_REASON, audit 'round.recovered' with
  //      {command, from, to, version, cause: 'restart', drawCount}. The ball order and its commitment are not touched.
  // Draws lock the same row FOR UPDATE, so a draw is either in the history read here or refused afterwards because the round is paused.
  async recoverPause(cmd: { readonly roundId: string; readonly checkHistory: RecoveryHistoryCheck }): Promise<RecoverPauseResult> {
    assertRoundId(cmd.roundId);
    const roundId = cmd.roundId;
    const checkHistory = cmd.checkHistory;
    try {
      return await this.#uow.run(async (tx) => {
        const store = this.#store(tx);
        const cur = await store.lockById(roundId); // 1. business row lock
        if (cur === null) throw new RoundNotFoundError(roundId);
        if (cur.state !== 'drawing') throw new NotDrawingSignal(cur.state);
        const { drawCount } = await checkHistory(readOnly(tx), roundId);
        if (!Number.isInteger(drawCount) || drawCount < 0 || drawCount > BALL_COUNT) throw new RoundServiceError('invalid_input', 'the history check returned an invalid draw count');
        const decision = nextState(cur.state, 'pause', { soldCount: 0 });
        if (!decision.ok) throw new RoundTransitionError(decision.code, decision.from, 'pause', decision.message);
        await store.applyChange({ // 2. business changes
          id: roundId,
          fromState: cur.state,
          fromVersion: cur.version,
          toState: decision.to,
          setStarted: false,
          setEnded: false,
          ballOrder: null,
          cancelReason: null,
        });
        await store.insertTransition({ roundId, fromState: cur.state, toState: decision.to, command: 'pause', actorId: RECOVERY_ACTOR, reason: RECOVERY_REASON });
        await tx.audit.append({ // 3. audit lock, head, append
          actorId: RECOVERY_ACTOR,
          action: RECOVERED_ACTION,
          roundId,
          payload: { command: 'pause', from: cur.state, to: decision.to, version: cur.version + 1, cause: RECOVERY_CAUSE, drawCount },
        });
        return { outcome: 'recovered', round: await this.#mustRead(store, roundId), drawCount } as const;
      });
    } catch (err) {
      if (err instanceof NotDrawingSignal) return { outcome: 'not_drawing', state: err.state };
      throw err;
    }
  }

  async get(roundId: string): Promise<RoundView | null> {
    assertRoundId(roundId);
    return this.#store(this.#db).findById(roundId);
  }

  // The live round (selling, drawing, paused or won), or null.
  live(): Promise<RoundView | null> {
    return this.#store(this.#db).findLive();
  }

  async list(opts: { readonly limit?: number } = {}): Promise<RoundView[]> {
    if (opts.limit !== undefined && (!Number.isInteger(opts.limit) || opts.limit < 1 || opts.limit > LIST_LIMIT_MAX)) {
      throw new RoundInputError('limit', 'out_of_range', `limit must be between 1 and ${LIST_LIMIT_MAX}`);
    }
    return this.#store(this.#db).list(opts);
  }

  async history(roundId: string): Promise<RoundTransitionView[]> {
    assertRoundId(roundId);
    return this.#store(this.#db).listTransitions(roundId);
  }

  // `reason` is the cancel reason, or the automatic pause cause (pauseAuto); null for every other move.
  // `check` runs on the locked row before the domain decision and before any write. It throws to refuse.
  async #move(roundId: string, actorId: string, command: RoundCommand, reason: string | null, check?: (cur: RoundView) => void): Promise<RoundView> {
    assertActor(actorId);
    assertRoundId(roundId);
    return this.#uow.run(async (tx) => {
      const store = this.#store(tx);
      const cur = await store.lockById(roundId); // 1. business row lock
      if (cur === null) throw new RoundNotFoundError(roundId);
      check?.(cur); // permission on the locked state
      const soldCount = command === 'start' ? await this.#sales.countActiveSales(readOnly(tx), roundId) : 0; // only 'start' depends on it
      const decision = nextState(cur.state, command, { soldCount });
      if (!decision.ok) throw new RoundTransitionError(decision.code, decision.from, command, decision.message);
      if (command === 'start' && !(await this.#patterns.hasSelection(readOnly(tx), roundId))) throw new RoundPatternsNotSetError();

      let ballOrder: RoundChange['ballOrder'] = null;
      if (command === 'start' && hasServerBallOrder(cur.drawMode)) {
        const order = createBallOrder(this.#rng);
        const salt = newCommitmentSalt();
        ballOrder = { order, salt, commitment: commitBallOrder(order, salt) };
      }
      try {
        await store.applyChange({ // 2. business changes
          id: roundId,
          fromState: cur.state,
          fromVersion: cur.version,
          toState: decision.to,
          setStarted: command === 'start',
          setEnded: decision.to === 'won' || decision.to === 'cancelled',
          ballOrder,
          cancelReason: command === 'cancel' ? reason : null,
        });
      } catch (err) {
        // Backstop: the locked row's check above makes this unreachable through the service.
        if (err instanceof RoundWriteError && err.constraint === 'physical_rounds_patterns_required') throw new RoundPatternsNotSetError();
        throw err;
      }
      const autoCause = command === 'pause' ? reason : null; // set by pauseAuto only
      await store.insertTransition({ roundId, fromState: cur.state, toState: decision.to, command, actorId, reason: command === 'cancel' ? reason : autoCause });
      await tx.audit.append({ // 3. audit lock, head, append (inside tx.audit)
        actorId,
        action: ROUND_AUDIT_ACTION[command],
        roundId,
        payload: {
          command,
          from: cur.state,
          to: decision.to,
          version: cur.version + 1,
          ...(command === 'cancel' ? { reason } : {}),
          ...(autoCause !== null ? { cause: autoCause } : {}),
          ...(ballOrder ? { orderCommitment: ballOrder.commitment } : {}),
        },
      });
      // P5-H: a settle is the close: its own round.closed record follows (migration 0019 checks it at COMMIT).
      if (command === 'settle') await tx.audit.append({ actorId, action: ROUND_CLOSED_ACTION, roundId, payload: roundClosedPayload(roundId, cur.state, cur.version + 1) });
      // W2 (RULES.md "Refunds"): a cancel refunds every sale in full, in this transaction (migration 0018 checks it at COMMIT).
      if (command === 'cancel') await refundEverySale(tx, this.#refunds, { roundId, actorId, cause: 'round_cancelled' });
      return this.#mustRead(store, roundId);
    });
  }

  async #mustRead(store: RoundStore, id: string): Promise<RoundView> {
    const view = await store.findById(id);
    if (view === null) throw new RoundNotFoundError(id); // unreachable inside the transaction that wrote it
    return view;
  }
}
