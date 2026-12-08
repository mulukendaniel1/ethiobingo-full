// Ball draws (Stage 4F): draw the next ball of a drawing round, read the draw history of a round.
//
// Two commands, one per kind of draw mode (RULES.md "Draw modes"):
//   drawNext   auto and manual-server rounds: the server draws the next ball of the order committed when the round started
//   drawKeyed  manual-keyed rounds: the operator types the number read from the physical ball machine
// Revealing the order at the end is a later stage. Winner detection (W1c) is part of every draw, steps 6a to 6c below.
//
// One draw = one UnitOfWork transaction, in the lock order UnitOfWork asks for:
//   0. validate everything BEFORE the transaction: actor, round id, expectedDrawCount, both keyed entries (ball and ballConfirm,
//      P5-D). An invalid request never takes a connection.
//   1. lock the round row FOR UPDATE (PostgresRoundRepository.lockById). Draws of one round queue here behind each other and behind
//      pause, resume and cancel, which lock the same row. Under READ COMMITTED every later statement sees every draw that committed
//      before this transaction got the lock.
//   2. canDraw() on the LOCKED state: only 'drawing'. Then the command must fit the round's draw mode.
//   3. read the draw history (balls only) and compare its length with expectedDrawCount (checkExpectedDrawCount, RULES.md
//      "Concurrency and duplicates"). Another draw in between: DrawStaleError (409), nothing is drawn.
//   4. all 75 balls drawn: DrawExhaustedError.
//   4a. keyed only (P5-D double entry, RULES.md "Draw modes"): the two entries must be the same number. When they differ nothing is
//      drawn: one draw.keyed_rejected audit record { roundId, expectedDrawCount } is written (never the entered numbers), the
//      transaction COMMITS, and only then DrawKeyedMismatchError (422) is thrown. A mismatch is audited only here, on a drawing
//      manual-keyed round with a fresh count and fewer than 75 draws; every earlier refusal writes nothing.
//   5. the ball:
//        server  read the committed order (PostgresCommittedOrderReader) and check it against the commitment published at start
//                (CommittedOrder.matches, verifyReveal). It must also agree with every ball already drawn. Any mismatch:
//                DrawCommitmentError, and nothing is drawn. Then the next ball (CommittedOrder.ballAfter, nextBallFromOrder).
//                A replacement order is never generated here.
//        keyed   validateKeyedNumber(): a whole number 1 to 75 not yet drawn.
//   6. insert the draw: sequence number = history length + 1, source from drawSourceFor(mode) (drawRepository.ts; the 0004 trigger
//      checks all of this again, including the committed order)
//   6a. W1c winner detection (RULES.md "Finding and declaring winners", D1, D2): the sold cards of the round with their cells and the
//      round's pattern selection are read under the round lock (WinStore), and detectWinners() finds every sold card this ball
//      completed. None: nothing more. Some: 6b and 6c, so the drawing stops in the same transaction as the ball that completed them.
//   6b. one physical_win_candidates row per completed card (cartela number and patterns only, D9)
//   6c. the round moves drawing -> win_pending (detect_win), version + 1, by the draw's actor
//   7. one draw.number audit record: { drawId, seq, ball, source } and nothing else; after a detection also one win.detected record:
//      { command, from, to, version, drawId, seq, ball, cartelas } (the cartela numbers ascending, no player name)
//   8. COMMIT. Migration 0004 refuses the commit unless step 7 matches the draw; migration 0015 recomputes 6a from the database and
//      refuses any other candidates, a missing or extra detection, or a win.detected record that does not match.
// Anything that fails rolls the whole draw back.
//
// Hidden data. The order and salt exist here only inside a sealed CommittedOrder, inside the transaction. Results carry the new draw
// and counts only, errors carry no ball of the order, the order or the salt, and audit payloads hold the drawn ball only.
// Database refusals never leave this service as database errors: a refused statement (DrawWriteError) and a refused COMMIT
// (TxDatabaseError: the 0004 audit check, a deadlock, a serialization failure) both become DrawRefusedError, which keeps the
// SQLSTATE and the constraint name only. No schema name, table name or server message reaches the caller.
//
// Permissions. Routes call authorize(role, 'draw.manual') (drawNext, drawKeyed) before calling this service. This service decides
// nothing about roles.
import { randomUUID } from 'node:crypto';
import { BALL_COUNT, checkExpectedDrawCount, drawSourceFor, hasServerBallOrder, validateKeyedNumber, type DrawMode, type KeyedFailure } from '../domain/draw.ts';
import { canDraw, nextState, type RoundState } from '../domain/roundStateMachine.ts';
import { candidateCartelas, detectWinners, type WinCandidate } from '../domain/winDetection.ts';
import { PostgresWinRepository, type WinStore } from '../db/winRepository.ts';
import type { SqlQueryable } from '../db/pgTypes.ts';
import { PostgresRoundRepository, type RoundStore, type RoundView } from '../db/roundRepository.ts';
import { DrawWriteError, PostgresCommittedOrderReader, PostgresDrawRepository, type CommittedOrderReader, type DrawStore, type DrawView } from '../db/drawRepository.ts';
import { TxDatabaseError } from '../db/unitOfWork.ts';
import type { TxRunner } from './roundService.ts';

export const DRAW_NUMBER_ACTION = 'draw.number';
export const DRAW_KEYED_REJECTED_ACTION = 'draw.keyed_rejected'; // P5-D: never an event (not in EVENT_AUDIT_ACTIONS), never history
export const WIN_DETECTED_ACTION = 'win.detected'; // W1c: the detect_win transition of the draw that completed the cards

const ACTOR_RE = /^[A-Za-z0-9_.:-]{1,64}$/; // physical_draws_actor_ck and the audit actor rule
const ROUND_ID_RE = /^[A-Za-z0-9_.:-]{1,64}$/; // physical_rounds_id_ck

export type DrawServiceErrorCode =
  | 'invalid_actor'
  | 'invalid_input'
  | 'round_not_found'
  | 'round_not_drawing'
  | 'wrong_draw_mode'
  | 'stale'
  | 'all_balls_drawn'
  | 'already_drawn'
  | 'keyed_mismatch'
  | 'commitment_mismatch'
  | 'draw_refused';

export class DrawServiceError extends Error {
  readonly code: DrawServiceErrorCode;
  constructor(code: DrawServiceErrorCode, message: string) {
    super(message);
    this.name = 'DrawServiceError';
    this.code = code;
  }
}

export class DrawActorError extends DrawServiceError {
  constructor() {
    super('invalid_actor', 'actor id must be 1 to 64 characters: letters, digits, _ . : -');
    this.name = 'DrawActorError';
  }
}

export type DrawInputField = 'roundId' | 'expectedDrawCount' | 'ball' | 'ballConfirm';
export type DrawInputReason = 'invalid' | 'missing' | Exclude<KeyedFailure, 'already_drawn'>;

export class DrawInputError extends DrawServiceError {
  readonly field: DrawInputField;
  readonly reason: DrawInputReason;
  constructor(field: DrawInputField, reason: DrawInputReason, message: string) {
    super('invalid_input', message);
    this.name = 'DrawInputError';
    this.field = field;
    this.reason = reason;
  }
}

export class DrawRoundNotFoundError extends DrawServiceError {
  constructor(roundId: string) {
    super('round_not_found', `round ${roundId} does not exist`);
    this.name = 'DrawRoundNotFoundError';
  }
}

// HTTP 409: paused, selling, won, settled or cancelled.
export class DrawRoundNotDrawingError extends DrawServiceError {
  readonly state: RoundState;
  constructor(roundId: string, state: RoundState) {
    super('round_not_drawing', `round ${roundId} is ${state}: balls are drawn only while it is drawing`);
    this.name = 'DrawRoundNotDrawingError';
    this.state = state;
  }
}

// drawNext on a manual-keyed round, or drawKeyed on a server drawn round.
export class DrawModeError extends DrawServiceError {
  readonly drawMode: DrawMode;
  constructor(roundId: string, drawMode: DrawMode) {
    super(
      'wrong_draw_mode',
      drawMode === 'manual-keyed'
        ? `round ${roundId} is manual-keyed: the operator enters each ball`
        : `round ${roundId} is ${drawMode}: the server draws each ball from the committed order`,
    );
    this.name = 'DrawModeError';
    this.drawMode = drawMode;
  }
}

// HTTP 409: another draw happened since the caller last looked. Nothing was drawn. The caller refreshes and decides again.
export class DrawStaleError extends DrawServiceError {
  readonly expectedDrawCount: number;
  readonly drawCount: number;
  constructor(expected: number, actual: number) {
    super('stale', `the round has ${actual} draws, not ${expected}: refresh and try again`);
    this.name = 'DrawStaleError';
    this.expectedDrawCount = expected;
    this.drawCount = actual;
  }
}

export class DrawExhaustedError extends DrawServiceError {
  constructor(roundId: string) {
    super('all_balls_drawn', `all ${BALL_COUNT} balls of round ${roundId} have been drawn`);
    this.name = 'DrawExhaustedError';
  }
}

// A keyed number that is already in the history. HTTP 409.
export class DrawAlreadyDrawnError extends DrawServiceError {
  readonly ball: number;
  constructor(ball: number) {
    super('already_drawn', `ball ${ball} has already been drawn in this round`);
    this.name = 'DrawAlreadyDrawnError';
    this.ball = ball;
  }
}

// P5-D: the two keyed entries differ. HTTP 422. Nothing was drawn; one draw.keyed_rejected audit record was committed. The error
// holds neither entered number.
export class DrawKeyedMismatchError extends DrawServiceError {
  constructor() {
    super('keyed_mismatch', 'the two entries are different, so nothing was recorded: read the ball again and enter it twice');
    this.name = 'DrawKeyedMismatchError';
  }
}

// The stored order does not match the commitment published at start, or it disagrees with the balls already drawn. Drawing from it
// would break the fairness proof, so nothing is drawn. Needs an administrator. The message names no ball, order or salt.
export class DrawCommitmentError extends DrawServiceError {
  constructor(roundId: string) {
    super('commitment_mismatch', `the stored ball order of round ${roundId} does not match its published commitment: drawing is stopped`);
    this.name = 'DrawCommitmentError';
  }
}

// The database refused the draw for a reason the checks above should already have caught. Keeps the SQLSTATE and constraint only.
export class DrawRefusedError extends DrawServiceError {
  readonly sqlState: string | null;
  readonly constraint: string | null;
  constructor(sqlState: string | null, constraint: string | null) {
    super('draw_refused', `the draw was refused by the database${sqlState ? ` (SQLSTATE ${sqlState})` : ''}`);
    this.name = 'DrawRefusedError';
    this.sqlState = sqlState;
    this.constraint = constraint;
  }
}

export interface DrawResult {
  readonly draw: DrawView; // the new ball and its sequence number
  readonly drawCount: number; // balls drawn in the round, this one included
  readonly remaining: number; // balls still undrawn
  readonly auditSeq: number;
  // W1c: the sold cards this ball completed (cartela numbers ascending), or null. Not null means the round is now win_pending.
  readonly win: { readonly cartelas: readonly number[] } | null;
}

export interface DrawServiceOptions {
  readonly uow: TxRunner; // every write
  readonly db: SqlQueryable; // reads (the pool)
  readonly draws?: (db: SqlQueryable) => DrawStore; // default: PostgresDrawRepository
  readonly rounds?: (db: SqlQueryable) => Pick<RoundStore, 'lockById'>; // default: PostgresRoundRepository
  readonly orders?: (db: SqlQueryable) => CommittedOrderReader; // default: PostgresCommittedOrderReader
  readonly wins?: (db: SqlQueryable) => WinStore; // W1c, default: PostgresWinRepository
  readonly moves?: (db: SqlQueryable) => Pick<RoundStore, 'applyChange' | 'insertTransition'>; // W1c detect_win, default: PostgresRoundRepository
  readonly newId?: () => string; // default: randomUUID
}

function assertActor(actorId: unknown): asserts actorId is string {
  if (typeof actorId !== 'string' || !ACTOR_RE.test(actorId)) throw new DrawActorError();
}

function assertRoundId(roundId: unknown): asserts roundId is string {
  if (typeof roundId !== 'string' || !ROUND_ID_RE.test(roundId)) throw new DrawInputError('roundId', 'invalid', 'round id must be 1 to 64 characters: letters, digits, _ . : -');
}

// A whole number from 0 to 75. RULES.md: every draw request carries it.
function assertExpectedCount(value: unknown): asserts value is number {
  if (value === undefined || value === null) throw new DrawInputError('expectedDrawCount', 'missing', 'expectedDrawCount is required: the number of draws the caller has seen');
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 0 || value > BALL_COUNT) {
    throw new DrawInputError('expectedDrawCount', 'invalid', `expectedDrawCount must be a whole number from 0 to ${BALL_COUNT}`);
  }
}

const KEYED_MESSAGES: Readonly<Record<Exclude<KeyedFailure, 'already_drawn'>, string>> = {
  not_a_whole_number: 'the ball must be a whole number',
  out_of_range: 'the ball must be from 1 to 75',
};

const CONFIRM_MESSAGES: Readonly<Record<Exclude<KeyedFailure, 'already_drawn'>, string>> = {
  not_a_whole_number: 'the second entry (ballConfirm) must be a whole number',
  out_of_range: 'the second entry (ballConfirm) must be from 1 to 75',
};

type Wanted = { readonly kind: 'server' } | { readonly kind: 'keyed'; readonly ball: number; readonly ballConfirm: number };

// What a draw transaction committed: a draw, or (keyed double entry) only the draw.keyed_rejected record.
const KEYED_REJECTED = Symbol('keyed rejected');

export class DrawService {
  readonly #uow: TxRunner;
  readonly #db: SqlQueryable;
  readonly #draws: (db: SqlQueryable) => DrawStore;
  readonly #rounds: (db: SqlQueryable) => Pick<RoundStore, 'lockById'>;
  readonly #orders: (db: SqlQueryable) => CommittedOrderReader;
  readonly #wins: (db: SqlQueryable) => WinStore;
  readonly #moves: (db: SqlQueryable) => Pick<RoundStore, 'applyChange' | 'insertTransition'>;
  readonly #newId: () => string;

  constructor(opts: DrawServiceOptions) {
    this.#uow = opts.uow;
    this.#db = opts.db;
    this.#draws = opts.draws ?? ((q) => new PostgresDrawRepository(q));
    this.#rounds = opts.rounds ?? ((q) => new PostgresRoundRepository(q));
    this.#wins = opts.wins ?? ((q) => new PostgresWinRepository(q));
    this.#moves = opts.moves ?? ((q) => new PostgresRoundRepository(q));
    this.#orders = opts.orders ?? ((q) => new PostgresCommittedOrderReader(q));
    this.#newId = opts.newId ?? randomUUID;
  }

  // auto and manual-server: the next ball of the committed order.
  drawNext(cmd: { readonly roundId: string; readonly actorId: string; readonly expectedDrawCount: unknown }): Promise<DrawResult> {
    return this.#draw(cmd.roundId, cmd.actorId, cmd.expectedDrawCount, () => ({ kind: 'server' }));
  }

  // manual-keyed: the number the operator read from the physical ball machine, entered twice (P5-D): ball, then ballConfirm. Both are
  // required and only a real whole number is accepted ("7" is refused). There is no single-entry path.
  drawKeyed(cmd: { readonly roundId: string; readonly actorId: string; readonly expectedDrawCount: unknown; readonly ball: unknown; readonly ballConfirm: unknown }): Promise<DrawResult> {
    return this.#draw(cmd.roundId, cmd.actorId, cmd.expectedDrawCount, () => {
      const v = validateKeyedNumber(cmd.ball, []);
      if (!v.ok) throw new DrawInputError('ball', v.code as Exclude<KeyedFailure, 'already_drawn'>, KEYED_MESSAGES[v.code as Exclude<KeyedFailure, 'already_drawn'>]);
      if (cmd.ballConfirm === undefined || cmd.ballConfirm === null) throw new DrawInputError('ballConfirm', 'missing', 'ballConfirm is required: the ball entered a second time');
      const c = validateKeyedNumber(cmd.ballConfirm, []);
      if (!c.ok) throw new DrawInputError('ballConfirm', c.code as Exclude<KeyedFailure, 'already_drawn'>, CONFIRM_MESSAGES[c.code as Exclude<KeyedFailure, 'already_drawn'>]);
      return { kind: 'keyed', ball: v.number, ballConfirm: c.number };
    });
  }

  // The draw history of a round, oldest first. Drawn balls only: an undrawn ball is never returned.
  async history(roundId: string): Promise<DrawView[]> {
    assertRoundId(roundId);
    return this.#draws(this.#db).listDraws(roundId);
  }

  async count(roundId: string): Promise<number> {
    assertRoundId(roundId);
    return this.#draws(this.#db).countDraws(roundId);
  }

  async #draw(roundId: string, actorId: string, expected: unknown, input: () => Wanted): Promise<DrawResult> {
    assertActor(actorId); // 0. before the transaction
    assertRoundId(roundId);
    assertExpectedCount(expected);
    const wanted = input();
    const drawId = this.#newId();

    let outcome: DrawResult | typeof KEYED_REJECTED;
    try {
      outcome = await this.#uow.run(async (tx): Promise<DrawResult | typeof KEYED_REJECTED> => {
        const round = await this.#rounds(tx).lockById(roundId); // 1. business row lock
        if (round === null) throw new DrawRoundNotFoundError(roundId);
        if (!canDraw(round.state)) throw new DrawRoundNotDrawingError(roundId, round.state); // 2. state, then mode
        if (hasServerBallOrder(round.drawMode) !== (wanted.kind === 'server')) throw new DrawModeError(roundId, round.drawMode);

        const draws = this.#draws(tx);
        const drawn = (await draws.listDraws(roundId)).map((d) => d.ball); // 3. history and the expected count
        const fresh = checkExpectedDrawCount(expected, drawn.length);
        if (!fresh.ok) throw new DrawStaleError(expected, drawn.length);
        if (drawn.length >= BALL_COUNT) throw new DrawExhaustedError(roundId); // 4.
        if (wanted.kind === 'keyed' && wanted.ball !== wanted.ballConfirm) { // 4a. the entries differ: audit the attempt, draw nothing
          await tx.audit.append({ actorId, action: DRAW_KEYED_REJECTED_ACTION, roundId, payload: { roundId, expectedDrawCount: expected } });
          return KEYED_REJECTED;
        }

        const ball = wanted.kind === 'server' ? await this.#serverBall(tx, round, drawn) : this.#keyedBall(wanted.ball, drawn); // 5.

        const source = drawSourceFor(round.drawMode);
        const draw = await draws.insertDraw({ id: drawId, roundId, sequence: drawn.length + 1, ball, source, drawnBy: actorId }); // 6.
        const won = await this.#detect(tx, round, drawn, draw.ball); // 6a.
        if (won.length > 0) {
          await this.#wins(tx).insertCandidates(roundId, draw.sequence, won); // 6b.
          const move = nextState(round.state, 'detect_win', { soldCount: won.length }); // 6c.
          if (!move.ok) throw new Error(`detect_win refused on a ${round.state} round`); // unreachable: canDraw() above
          await this.#moves(tx).applyChange({ id: roundId, fromState: round.state, fromVersion: round.version, toState: move.to, setStarted: false, setEnded: false, ballOrder: null, cancelReason: null });
          await this.#moves(tx).insertTransition({ roundId, fromState: round.state, toState: move.to, command: 'detect_win', actorId, reason: null });
        }
        const rec = await tx.audit.append({ // 7. audit lock, head, append (inside tx.audit)
          actorId,
          action: DRAW_NUMBER_ACTION,
          roundId,
          payload: { drawId: draw.id, seq: draw.sequence, ball: draw.ball, source: draw.source },
        });
        const cartelas = candidateCartelas(won);
        if (won.length > 0) {
          await tx.audit.append({
            actorId,
            action: WIN_DETECTED_ACTION,
            roundId,
            payload: { command: 'detect_win', from: round.state, to: 'win_pending', version: round.version + 1, drawId: draw.id, seq: draw.sequence, ball: draw.ball, cartelas: [...cartelas] },
          });
        }
        return { draw, drawCount: draw.sequence, remaining: BALL_COUNT - draw.sequence, auditSeq: rec.seq, win: won.length > 0 ? { cartelas } : null };
      });
    } catch (err) {
      if (err instanceof TxDatabaseError) throw new DrawRefusedError(err.code, err.constraint); // refused at COMMIT, or a statement the repository did not clean
      if (!(err instanceof DrawWriteError)) throw err;
      // Backstops: the round lock serializes draws, so the checks above see every committed draw first. A keyed ball the database
      // already holds is reported as drawn; anything else keeps its SQLSTATE and constraint only.
      if (err.code === '23505' && err.constraint === 'physical_draws_ball_uq' && wanted.kind === 'keyed') throw new DrawAlreadyDrawnError(wanted.ball);
      throw new DrawRefusedError(err.code, err.constraint);
    }
    if (outcome === KEYED_REJECTED) throw new DrawKeyedMismatchError(); // 4a. only after the rejection record committed
    return outcome;
  }

  // W1c, step 6a: every sold card this ball completed. No sold card: nothing to read further. A round with sales has a deck and a
  // selection (0008, 0009); without either the detection cannot be decided, so the draw is refused rather than guessed.
  async #detect(tx: SqlQueryable, round: RoundView, drawnBefore: readonly number[], ball: number): Promise<readonly WinCandidate[]> {
    if (round.deckId === null) return []; // a legacy round (before 0008) has no deck and is final; it never reaches a draw
    const wins = this.#wins(tx);
    const cards = await wins.soldCards(round.id, round.deckId);
    if (cards.length === 0) return [];
    const patterns = await wins.selection(round.id);
    if (patterns === null) throw new Error(`round ${round.id} has sales but no pattern selection`); // 0009 refuses such a start
    return detectWinners({ cards, drawnBefore, ball, patterns });
  }

  // The next ball of the committed order, after proving the order is the one committed to and agrees with the history.
  async #serverBall(tx: SqlQueryable, round: RoundView, drawn: readonly number[]): Promise<number> {
    const committed = await this.#orders(tx).readCommittedOrder(round.id);
    if (committed === null || !committed.matches(round.orderCommitment)) throw new DrawCommitmentError(round.id);
    for (let i = 0; i < drawn.length; i += 1) {
      if (committed.ballAfter(i) !== drawn[i]) throw new DrawCommitmentError(round.id);
    }
    const ball = committed.ballAfter(drawn.length);
    if (ball === null) throw new DrawExhaustedError(round.id); // unreachable: fewer than 75 drawn
    return ball;
  }

  #keyedBall(ball: number, drawn: readonly number[]): number {
    const v = validateKeyedNumber(ball, drawn);
    if (!v.ok) throw v.code === 'already_drawn' ? new DrawAlreadyDrawnError(ball) : new DrawInputError('ball', v.code, KEYED_MESSAGES[v.code]);
    return v.number;
  }
}
