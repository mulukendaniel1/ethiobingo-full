// The informational claim check (W1d, RULES.md "Claim check (informational)"). A player calls BINGO; an operator or the main admin
// enters the cartela number or printed code and gets the server's own answer: not_registered, not_sold, not_won or candidate (with
// its patterns). A check never changes the round, never adds a candidate and is never shown on the TV.
//
// One check = one UnitOfWork transaction:
//   0. validate BEFORE the transaction: actor, round id, cartela (number or printed code), clientRequestId. Nothing else can be sent:
//      the result, the patterns, the state and the draw count are never taken from the caller (forged claims are impossible).
//   1. lock the round row FOR UPDATE. Draws and checks of one round queue here, so the facts below are those of this moment.
//   2. clientRequestId already used in this round, by a check or by a duplicate: a replay. Checked BEFORE the state, so a retry after
//      the round moved on still gets its original answer. Same actor and cartela: the original answer, replayed, nothing written.
//      Anything else: ClaimIdempotencyError (409).
//   3. the state must be drawing, paused or win_pending (canCheckClaim, owner decision D6).
//   4. the same cartela was already checked at this draw count (D3, physical_claim_checks_once_uq): a duplicate. It is answered with
//      the original check and recorded as ONE claim.duplicate audit record { claimId, cartelaNumber, drawCount, clientRequestId },
//      claimId naming the original check, in this same transaction under the same round lock. No check row is written.
//   5. otherwise the facts (registered in the round's deck, sold, candidate patterns) -> decideClaim -> the check row -> one
//      claim.checked record { claimId, cartelaNumber, drawCount, state, result, patterns }. 0015 recomputes all of it on insert and
//      refuses the commit without exactly that record.
// Anything that fails rolls the whole check back.
//
// Permissions. Routes call authorize(role, 'claim.check') first: operators and main admins, no fresh check, no PIN, and no
// subscription gate (owner decision D5: a check is not new business).
//
// The claim board (W1e, board()): a read only, on one read snapshot. The round, its draw count, its detected win (the completing
// ball and every candidate's cartela number and patterns, D9: never a player or a seller) with its status, and its newest checks
// with their status and duplicate count. Nothing is written and nothing is locked.
//
// WIN CHECK (winCheck(), owner approval 2026-12-09): a read only, on one read snapshot, under the same permission. Every sold card
// of the round against its selected patterns and the balls drawn so far, by domain/winDetection.ts winCheck (detectWinners with the
// last ball). It never moves the round, never adds a candidate and writes nothing: the round stops only through the draw that
// completes a card (drawService.ts). It also says whether its answer matches the detection the draws stored; a mismatch or a
// fault is reported, never repaired. Cartela numbers, codes and patterns only: never a player, a seller or a ball order.
import { randomUUID } from 'node:crypto';
import { resolveCartela, formatCartelaCode, type CartelaInputFailure } from '../domain/cartela.ts';
import { canCheckClaim, claimStatus, decideClaim, detectionStatus, isPendingConfirmation, type ClaimResult, type ClaimStatus, type DetectionStatus } from '../domain/claim.ts';
import type { DrawMode } from '../domain/draw.ts';
import type { PatternId } from '../domain/patterns.ts';
import type { RoundState } from '../domain/roundStateMachine.ts';
import { CLAIM_DUPLICATE_ACTION, PostgresClaimRepository, type ClaimCheckView, type ClaimListRow, type ClaimStore } from '../db/claimRepository.ts';
import type { SqlQueryable } from '../db/pgTypes.ts';
import { PostgresDrawRepository } from '../db/drawRepository.ts';
import { PostgresRoundRepository, type RoundStore, type RoundView } from '../db/roundRepository.ts';
import { CLIENT_REQUEST_ID_RE } from '../db/salesRepository.ts';
import { TxDatabaseError } from '../db/unitOfWork.ts';
import { PostgresWinRepository, type WinDetectionView } from '../db/winRepository.ts';
import { winCheck, type SoldCard, type WinDetectionFailure } from '../domain/winDetection.ts';
import type { TxRunner } from './roundService.ts';

export const CLAIM_CHECKED_ACTION = 'claim.checked';
export { CLAIM_DUPLICATE_ACTION };

const ACTOR_RE = /^[A-Za-z0-9_.:-]{1,64}$/; // physical_claim_checks_actor_ck and the audit actor rule
const ROUND_ID_RE = /^[A-Za-z0-9_.:-]{1,64}$/; // physical_rounds_id_ck

export type ClaimServiceErrorCode = 'invalid_actor' | 'invalid_input' | 'round_not_found' | 'round_not_claimable' | 'idempotency_conflict' | 'claim_refused';

export class ClaimServiceError extends Error {
  readonly code: ClaimServiceErrorCode;
  constructor(code: ClaimServiceErrorCode, message: string) {
    super(message);
    this.name = 'ClaimServiceError';
    this.code = code;
  }
}

export class ClaimActorError extends ClaimServiceError {
  constructor() {
    super('invalid_actor', 'actor id must be 1 to 64 characters: letters, digits, _ . : -');
    this.name = 'ClaimActorError';
  }
}

export type ClaimInputField = 'roundId' | 'cartela' | 'clientRequestId';

export class ClaimInputError extends ClaimServiceError {
  readonly field: ClaimInputField;
  readonly reason: CartelaInputFailure | 'invalid';
  constructor(field: ClaimInputField, reason: CartelaInputFailure | 'invalid', message: string) {
    super('invalid_input', message);
    this.name = 'ClaimInputError';
    this.field = field;
    this.reason = reason;
  }
}

export class ClaimRoundNotFoundError extends ClaimServiceError {
  constructor(roundId: string) {
    super('round_not_found', `round ${roundId} does not exist`);
    this.name = 'ClaimRoundNotFoundError';
  }
}

export class ClaimRoundNotClaimableError extends ClaimServiceError {
  readonly state: RoundState; // the locked state
  constructor(roundId: string, state: RoundState) {
    super('round_not_claimable', `round ${roundId} is ${state}: a claim is checked only while the round is drawing, paused or waiting for the main admin`);
    this.name = 'ClaimRoundNotClaimableError';
    this.state = state;
  }
}

// The clientRequestId was already used in this round for a different check (another cartela or another checker). HTTP 409.
export class ClaimIdempotencyError extends ClaimServiceError {
  readonly clientRequestId: string;
  constructor(clientRequestId: string) {
    super('idempotency_conflict', `clientRequestId ${clientRequestId} was already used in this round for a different claim check`);
    this.name = 'ClaimIdempotencyError';
    this.clientRequestId = clientRequestId;
  }
}

// The database refused the check for a reason the checks above should already have caught. Keeps the SQLSTATE and constraint only.
export class ClaimRefusedError extends ClaimServiceError {
  readonly sqlState: string | null;
  readonly constraint: string | null;
  constructor(sqlState: string | null, constraint: string | null) {
    super('claim_refused', `the claim check was refused by the database${sqlState ? ` (SQLSTATE ${sqlState})` : ''}`);
    this.name = 'ClaimRefusedError';
    this.sqlState = sqlState;
    this.constraint = constraint;
  }
}

export interface ClaimRecord {
  readonly id: string;
  readonly roundId: string;
  readonly cartelaNumber: number;
  readonly cartelaCode: string; // printed code PB-ddd-c
  readonly drawCount: number;
  readonly state: RoundState; // the round state when it was checked
  readonly result: ClaimResult;
  readonly patterns: readonly PatternId[];
  readonly pendingConfirmation: boolean; // a candidate while the round waits for the main admin
  readonly checkedBy: string;
  readonly checkedAt: string;
}

// replayed: the same request was answered before, nothing written now. duplicate: the cartela was already checked at this draw count,
// the answer is the original check. A new duplicate wrote its claim.duplicate record (auditSeq); a replayed one wrote nothing.
export type ClaimCheckResult =
  | { readonly replayed: false; readonly duplicate: false; readonly claim: ClaimRecord; readonly auditSeq: number }
  | { readonly replayed: false; readonly duplicate: true; readonly claim: ClaimRecord; readonly auditSeq: number }
  | { readonly replayed: true; readonly duplicate: boolean; readonly claim: ClaimRecord };

// W1e: the claim board's reads, all on one snapshot. PostgreSQL by default; unit tests pass a fake.
export interface ClaimBoardReads {
  round(roundId: string): Promise<RoundView | null>;
  drawCount(roundId: string): Promise<number>;
  detection(roundId: string): Promise<WinDetectionView | null>;
  checks(roundId: string, limit: number): Promise<{ readonly checks: readonly ClaimListRow[]; readonly total: number }>;
}

// WIN CHECK: its reads, all on one snapshot. PostgreSQL by default; unit tests pass a fake.
export interface WinCheckReads {
  round(roundId: string): Promise<RoundView | null>;
  balls(roundId: string): Promise<readonly number[]>; // in draw order
  soldCards(roundId: string, deckId: number): Promise<readonly SoldCard[]>;
  selection(roundId: string): Promise<readonly PatternId[] | null>;
  detection(roundId: string): Promise<WinDetectionView | null>;
}

export interface WinCheckResult {
  readonly round: { readonly id: string; readonly roundNumber: number; readonly state: RoundState; readonly drawCount: number };
  readonly soldCount: number;
  readonly patterns: readonly PatternId[]; // the round's selection, empty when it has none
  readonly winners: readonly { readonly cartelaNumber: number; readonly cartelaCode: string; readonly patterns: readonly PatternId[] }[];
  readonly fault: { readonly code: WinDetectionFailure; readonly cartelaNumber: number | null } | null;
  readonly matchesDetection: boolean; // the winners are exactly the stored detection (cartelas and patterns); false with a fault
}

export const CLAIM_BOARD_LIMIT = 100; // the newest checks the board lists; `total` says how many the round has

export interface ClaimListItem extends ClaimRecord {
  readonly status: ClaimStatus; // pending, verified or rejected for a candidate (the detected win's status), else the result
  readonly duplicates: number; // claim.duplicate records naming this check
}

export interface ClaimBoard {
  readonly round: { readonly id: string; readonly roundNumber: number; readonly state: RoundState; readonly drawMode: DrawMode; readonly drawCount: number };
  // null until a draw completes a sold card. W1 knows only pending; verified and rejected come with W2's confirm and reject.
  readonly detection: {
    readonly status: DetectionStatus;
    readonly drawSeq: number;
    readonly ball: number;
    readonly detectedAt: string;
    readonly cartelas: readonly { readonly cartelaNumber: number; readonly cartelaCode: string; readonly patterns: readonly PatternId[] }[];
  } | null;
  readonly claims: readonly ClaimListItem[]; // newest first, at most CLAIM_BOARD_LIMIT
  readonly total: number;
}

export interface ClaimServiceOptions {
  readonly uow: TxRunner; // every write
  readonly db: SqlQueryable; // reads (the pool)
  readonly claims?: (db: SqlQueryable) => ClaimStore; // default: PostgresClaimRepository
  readonly rounds?: (db: SqlQueryable) => Pick<RoundStore, 'lockById'>; // default: PostgresRoundRepository
  readonly newId?: () => string; // default: randomUUID
  // W1e: runs the board's reads on one read snapshot (server.ts: readSnapshot on the pool). Default: straight on `db`.
  readonly read?: <T>(fn: (q: SqlQueryable) => Promise<T>) => Promise<T>;
  readonly boardReads?: (q: SqlQueryable) => ClaimBoardReads; // default: the PostgreSQL repositories
  readonly winCheckReads?: (q: SqlQueryable) => WinCheckReads; // default: the PostgreSQL repositories
}

function postgresBoardReads(q: SqlQueryable): ClaimBoardReads {
  const claims = new PostgresClaimRepository(q);
  return {
    round: (id) => new PostgresRoundRepository(q).findById(id),
    drawCount: (id) => claims.drawCount(id),
    detection: (id) => new PostgresWinRepository(q).detection(id),
    checks: (id, limit) => claims.listForRound(id, limit),
  };
}

function postgresWinCheckReads(q: SqlQueryable): WinCheckReads {
  const wins = new PostgresWinRepository(q);
  return {
    round: (id) => new PostgresRoundRepository(q).findById(id),
    balls: async (id) => (await new PostgresDrawRepository(q).listDraws(id)).map((d) => d.ball),
    soldCards: (id, deckId) => wins.soldCards(id, deckId),
    selection: (id) => wins.selection(id),
    detection: (id) => wins.detection(id),
  };
}

function toRecord(c: ClaimCheckView): ClaimRecord {
  return {
    id: c.id,
    roundId: c.roundId,
    cartelaNumber: c.cartelaNumber,
    cartelaCode: formatCartelaCode(c.cartelaNumber),
    drawCount: c.drawCount,
    state: c.roundState,
    result: c.result,
    patterns: [...c.patterns],
    pendingConfirmation: isPendingConfirmation(c.result, c.roundState),
    checkedBy: c.checkedBy,
    checkedAt: c.checkedAt,
  };
}

// Thrown inside the transaction to end it without writing (UnitOfWork refuses a commit without an audit record, and a replay must
// not write one). Caught in check() and turned into the replay result.
class ReplaySignal extends Error {
  readonly check: ClaimCheckView;
  readonly duplicate: boolean;
  constructor(check: ClaimCheckView, duplicate: boolean) {
    super('replay');
    this.name = 'ReplaySignal';
    this.check = check;
    this.duplicate = duplicate;
  }
}

export class ClaimService {
  readonly #uow: TxRunner;
  readonly #claims: (db: SqlQueryable) => ClaimStore;
  readonly #rounds: (db: SqlQueryable) => Pick<RoundStore, 'lockById'>;
  readonly #newId: () => string;
  readonly #read: <T>(fn: (q: SqlQueryable) => Promise<T>) => Promise<T>;
  readonly #boardReads: (q: SqlQueryable) => ClaimBoardReads;
  readonly #winCheckReads: (q: SqlQueryable) => WinCheckReads;

  constructor(opts: ClaimServiceOptions) {
    this.#uow = opts.uow;
    this.#claims = opts.claims ?? ((q) => new PostgresClaimRepository(q));
    this.#rounds = opts.rounds ?? ((q) => new PostgresRoundRepository(q));
    this.#newId = opts.newId ?? randomUUID;
    this.#read = opts.read ?? ((fn) => fn(opts.db));
    this.#boardReads = opts.boardReads ?? postgresBoardReads;
    this.#winCheckReads = opts.winCheckReads ?? postgresWinCheckReads;
  }

  // WIN CHECK (GET /rounds/:roundId/win-check): every sold card on the balls drawn so far. Any state; 404 for an unknown round.
  async winCheck(roundIdInput: unknown): Promise<WinCheckResult> {
    if (typeof roundIdInput !== 'string' || !ROUND_ID_RE.test(roundIdInput)) throw new ClaimInputError('roundId', 'invalid', 'round id must be 1 to 64 characters: letters, digits, _ . : -');
    const roundId = roundIdInput;
    return this.#read(async (q) => {
      const reads = this.#winCheckReads(q);
      const round = await reads.round(roundId);
      if (round === null) throw new ClaimRoundNotFoundError(roundId);
      const drawn = await reads.balls(roundId);
      const cards = round.deckId === null ? [] : await reads.soldCards(roundId, round.deckId);
      const patterns = await reads.selection(roundId);
      const stored = await reads.detection(roundId);
      const out = winCheck({ cards, drawn, patterns });
      const winners = out.ok ? out.winners.map((w) => ({ cartelaNumber: w.cartelaNumber, cartelaCode: formatCartelaCode(w.cartelaNumber), patterns: [...w.patterns] })) : [];
      const key = (l: readonly { readonly cartelaNumber: number; readonly patterns: readonly PatternId[] }[]) =>
        JSON.stringify([...l].sort((a, b) => a.cartelaNumber - b.cartelaNumber).map((w) => [w.cartelaNumber, [...w.patterns]]));
      return {
        round: { id: round.id, roundNumber: round.roundNumber, state: round.state, drawCount: drawn.length },
        soldCount: cards.length,
        patterns: patterns === null ? [] : [...patterns],
        winners,
        fault: out.ok ? null : { code: out.fault, cartelaNumber: out.cartelaNumber },
        matchesDetection: out.ok && key(winners) === key(stored === null ? [] : stored.candidates),
      };
    });
  }

  // W1e: the claim board of one round (GET /rounds/:roundId/claims). Any state: a round that never had a check shows none.
  async board(roundIdInput: unknown): Promise<ClaimBoard> {
    if (typeof roundIdInput !== 'string' || !ROUND_ID_RE.test(roundIdInput)) throw new ClaimInputError('roundId', 'invalid', 'round id must be 1 to 64 characters: letters, digits, _ . : -');
    const roundId = roundIdInput;
    return this.#read(async (q) => {
      const reads = this.#boardReads(q);
      const round = await reads.round(roundId);
      if (round === null) throw new ClaimRoundNotFoundError(roundId);
      const drawCount = await reads.drawCount(roundId);
      const found = await reads.detection(roundId);
      const listed = await reads.checks(roundId, CLAIM_BOARD_LIMIT);
      return {
        round: { id: round.id, roundNumber: round.roundNumber, state: round.state, drawMode: round.drawMode, drawCount },
        detection: found === null ? null : {
          status: detectionStatus(round.state),
          drawSeq: found.drawSeq,
          ball: found.ball,
          detectedAt: found.detectedAt,
          cartelas: found.candidates.map((c) => ({ cartelaNumber: c.cartelaNumber, cartelaCode: formatCartelaCode(c.cartelaNumber), patterns: [...c.patterns] })),
        },
        claims: listed.checks.map((x) => ({ ...toRecord(x.check), status: claimStatus(x.check.result, round.state), duplicates: x.duplicates })),
        total: listed.total,
      };
    });
  }

  // Checks one cartela. `cartela` is a number 1 to 400 or a printed code.
  async check(cmd: { readonly actorId: string; readonly roundId: unknown; readonly cartela: unknown; readonly clientRequestId: unknown }): Promise<ClaimCheckResult> {
    const actorId = cmd.actorId;
    if (typeof actorId !== 'string' || !ACTOR_RE.test(actorId)) throw new ClaimActorError();
    if (typeof cmd.roundId !== 'string' || !ROUND_ID_RE.test(cmd.roundId)) throw new ClaimInputError('roundId', 'invalid', 'round id must be 1 to 64 characters: letters, digits, _ . : -');
    const roundId = cmd.roundId;
    const c = resolveCartela(cmd.cartela);
    if (!c.ok) throw new ClaimInputError('cartela', c.reason, 'cartela must be a number from 1 to 400 or a printed code PB-ddd-c');
    const cartelaNumber = c.number;
    if (typeof cmd.clientRequestId !== 'string' || !CLIENT_REQUEST_ID_RE.test(cmd.clientRequestId)) {
      throw new ClaimInputError('clientRequestId', 'invalid', 'clientRequestId must be 8 to 64 characters: letters, digits, _ -');
    }
    const clientRequestId = cmd.clientRequestId;
    const claimId = this.#newId();

    try {
      return await this.#uow.run(async (tx): Promise<ClaimCheckResult> => {
        const claims = this.#claims(tx);
        const round = await this.#rounds(tx).lockById(roundId); // 1. business row lock
        if (round === null) throw new ClaimRoundNotFoundError(roundId);

        const prior = await claims.findByRequestId(roundId, clientRequestId); // 2. replay of a check, in any state
        if (prior !== null) {
          if (prior.checkedBy === actorId && prior.cartelaNumber === cartelaNumber) throw new ReplaySignal(prior, false);
          throw new ClaimIdempotencyError(clientRequestId);
        }
        const priorDuplicate = await claims.findDuplicateByRequestId(roundId, clientRequestId); // 2. replay of a duplicate
        if (priorDuplicate !== null) {
          const original = priorDuplicate.actorId === actorId && priorDuplicate.cartelaNumber === cartelaNumber ? await claims.findById(priorDuplicate.claimId) : null;
          if (original !== null && original.roundId === roundId) throw new ReplaySignal(original, true);
          throw new ClaimIdempotencyError(clientRequestId);
        }

        if (!canCheckClaim(round.state)) throw new ClaimRoundNotClaimableError(roundId, round.state); // 3.

        const drawCount = await claims.drawCount(roundId);
        const same = await claims.findAt(roundId, cartelaNumber, drawCount); // 4. D3 duplicate
        if (same !== null) {
          const rec = await tx.audit.append({
            actorId,
            action: CLAIM_DUPLICATE_ACTION,
            roundId,
            payload: { claimId: same.id, cartelaNumber, drawCount, clientRequestId },
          });
          return { replayed: false, duplicate: true, claim: toRecord(same), auditSeq: rec.seq };
        }

        const decision = decideClaim(await claims.facts(roundId, round.deckId, cartelaNumber)); // 5.
        const check = await claims.insert({
          id: claimId,
          roundId,
          cartelaNumber,
          drawCount,
          roundState: round.state,
          result: decision.result,
          patterns: decision.patterns,
          clientRequestId,
          checkedBy: actorId,
        });
        const rec = await tx.audit.append({
          actorId,
          action: CLAIM_CHECKED_ACTION,
          roundId,
          payload: { claimId: check.id, cartelaNumber, drawCount, state: round.state, result: decision.result, patterns: [...decision.patterns] },
        });
        return { replayed: false, duplicate: false, claim: toRecord(check), auditSeq: rec.seq };
      });
    } catch (err) {
      if (err instanceof ReplaySignal) return { replayed: true, duplicate: err.duplicate, claim: toRecord(err.check) };
      if (err instanceof TxDatabaseError) throw new ClaimRefusedError(err.code, err.constraint); // refused at COMMIT or on insert
      throw err;
    }
  }
}
