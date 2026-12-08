// Test helpers for winner detection. Test schemas only: they work through f.pool, whose search_path is the test's own pt_<random>
// schema.
//
// W1c (migration 0015 applied): a round reaches win_pending only through the draw that completed a sold card, so a test that needs a
// win sells a cartela while the round is selling (sellForWin) and then draws through the real DrawService until that draw detects the
// win (drawUntilWin). Every row and audit record passes the 0004, 0014 and 0015 commit checks.
//   keyed rounds: drawUntilWin keys the numbers the sold card still needs for the round's first selected pattern, so the win is exact;
//                 winningNumbers gives those numbers, so a test can key the other balls first (the win on the 75th ball)
//   server rounds: drawUntilWin draws the committed order until the detection; how many balls that takes depends on the order
//
// W1b (schemas migrated up to 0014 only, test/pg.winPending.test.ts): detectWinForTest stands in for the detection. In ONE
// transaction, in the order the real draw uses (round row lock, draw, draw audit, round change, transition, transition audit): the
// next ball of the round is drawn, the round moves drawing -> win_pending, and the detect_win transition and its win.detected record
// are written by the draw's actor. The cartela numbers are taken as given: nothing in 0014 checks them. 0015 refuses it.
import { randomUUID } from 'node:crypto';
import { PostgresDrawRepository } from '../../src/db/drawRepository.ts';
import { PostgresRoundRepository } from '../../src/db/roundRepository.ts';
import { UnitOfWork } from '../../src/db/unitOfWork.ts';
import { PostgresWinRepository } from '../../src/db/winRepository.ts';
import { drawSourceFor } from '../../src/domain/draw.ts';
import { cellOfPosition, patternById } from '../../src/domain/patterns.ts';
import { CartelaService } from '../../src/services/cartelaService.ts';
import { DRAW_NUMBER_ACTION, DrawService, type DrawResult } from '../../src/services/drawService.ts';
import { ROUND_AUDIT_ACTION } from '../../src/services/roundService.ts';
import { SaleService } from '../../src/services/saleService.ts';
import { ENTITLED } from './entitlement.ts';
import type { FreshSchema } from './pgTestDb.ts';

export interface WinOptions {
  readonly auditSecret: string; // the test's own secret: these records join the same audit chain
  readonly roundId: string;
}

// W1c. Registers the cartela in the active deck when it is not yet, then sells it in the selling round.
export async function sellForWin(f: Pick<FreshSchema, 'pool'>, opts: WinOptions & { readonly cartela?: number; readonly actorId?: string }): Promise<number> {
  const cartela = opts.cartela ?? 1;
  const uow = new UnitOfWork({ pool: f.pool, auditSecret: opts.auditSecret });
  const registered = await f.pool.query(
    `SELECT 1 FROM physical_deck_cartelas dc JOIN physical_active_deck a ON a.deck_id = dc.deck_id WHERE dc.number = $1`, [cartela]);
  if (registered.rows.length === 0) await new CartelaService({ uow, db: f.pool }).registerList({ actorId: 'admin-fixture', list: String(cartela) });
  await new SaleService({ entitlement: ENTITLED, uow, db: f.pool }).sell({
    actorId: opts.actorId ?? 'op-1', roundId: opts.roundId, cartela, playerLabel: 'Abebe', clientRequestId: `win-sale-${cartela}-${opts.roundId}`.replace(/[^A-Za-z0-9_-]/g, '_').slice(0, 64),
  });
  return cartela;
}

// W1c. The numbers the round's first sold card needs for the round's first selected pattern (the free centre left out).
export async function winningNumbers(f: Pick<FreshSchema, 'pool'>, roundId: string): Promise<number[]> {
  const round = await new PostgresRoundRepository(f.pool).findById(roundId);
  if (round === null || round.deckId === null) throw new Error(`winningNumbers: round ${roundId} has no deck`);
  const wins = new PostgresWinRepository(f.pool);
  const cards = await wins.soldCards(round.id, round.deckId);
  const patterns = await wins.selection(round.id);
  if (cards.length === 0 || patterns === null) throw new Error(`winningNumbers: round ${roundId} has no sale or no pattern selection`);
  const cells = cards[0]!.cells;
  return patternById(patterns[0]!).positions.map(cellOfPosition).filter((i): i is number => i !== null).map((i) => cells[i]!);
}

// W1c. Draws until a draw detects a win; returns that draw. Refuses when the round has no sale (no win can ever be detected).
export async function drawUntilWin(f: Pick<FreshSchema, 'pool'>, opts: WinOptions & { readonly actorId?: string }): Promise<DrawResult> {
  const actorId = opts.actorId ?? 'op-1';
  const uow = new UnitOfWork({ pool: f.pool, auditSecret: opts.auditSecret });
  const draws = new DrawService({ uow, db: f.pool });
  const round = await new PostgresRoundRepository(f.pool).findById(opts.roundId);
  if (round === null || round.state !== 'drawing') throw new Error(`drawUntilWin: round ${opts.roundId} is not drawing`);
  const drawn = (await new PostgresDrawRepository(f.pool).listDraws(round.id)).map((d) => d.ball);
  const keyed = round.drawMode === 'manual-keyed' ? (await winningNumbers(f, round.id)).filter((n) => !drawn.includes(n)) : [];
  for (let count = drawn.length; count < 75; count += 1) {
    const ball = keyed[count - drawn.length];
    if (round.drawMode === 'manual-keyed' && ball === undefined) break;
    const r = round.drawMode === 'manual-keyed'
      ? await draws.drawKeyed({ roundId: round.id, actorId, expectedDrawCount: count, ball, ballConfirm: ball })
      : await draws.drawNext({ roundId: round.id, actorId, expectedDrawCount: count });
    if (r.win !== null) return r;
  }
  throw new Error(`drawUntilWin: round ${opts.roundId} reached no win`);
}

// ---------------------------------------------------------------------------------------------------------------------------
// W1b: schemas migrated up to 0014 only.

export interface DetectedWin {
  readonly drawId: string;
  readonly seq: number;
  readonly ball: number;
  readonly version: number; // the round version after the detection
}

export interface DetectWinOptions {
  readonly auditSecret: string; // the test's own secret: these records join the same audit chain
  readonly roundId: string;
  readonly actorId?: string; // default op-1: the draw's actor is the transition's actor
  readonly cartelas?: readonly number[]; // default [1]; ascending, 1..400
}

export async function detectWinForTest(f: Pick<FreshSchema, 'pool'>, opts: DetectWinOptions): Promise<DetectedWin> {
  const actorId = opts.actorId ?? 'op-1';
  const cartelas = [...(opts.cartelas ?? [1])];
  const uow = new UnitOfWork({ pool: f.pool, auditSecret: opts.auditSecret });
  return uow.run(async (tx) => {
    const rounds = new PostgresRoundRepository(tx);
    const round = await rounds.lockById(opts.roundId);
    if (round === null || round.state !== 'drawing') throw new Error(`detectWinForTest: round ${opts.roundId} is not drawing`);
    const draws = new PostgresDrawRepository(tx);
    const drawn = (await draws.listDraws(opts.roundId)).map((d) => d.ball);
    const seq = drawn.length + 1;
    // A server drawn round must take the next ball of its committed order (0004 refuses any other); a keyed round any new ball.
    const ball = round.drawMode === 'manual-keyed'
      ? Array.from({ length: 75 }, (_, i) => i + 1).find((b) => !drawn.includes(b))!
      : Number((await tx.query('SELECT ball_order[$2] AS b FROM physical_rounds WHERE id = $1', [opts.roundId, seq])).rows[0]?.['b']);
    const draw = await draws.insertDraw({ id: randomUUID(), roundId: opts.roundId, sequence: seq, ball, source: drawSourceFor(round.drawMode), drawnBy: actorId });
    await tx.audit.append({ actorId, action: DRAW_NUMBER_ACTION, roundId: opts.roundId, payload: { drawId: draw.id, seq: draw.sequence, ball: draw.ball, source: draw.source } });
    const version = round.version + 1;
    await rounds.applyChange({ id: round.id, fromState: 'drawing', fromVersion: round.version, toState: 'win_pending', setStarted: false, setEnded: false, ballOrder: null, cancelReason: null });
    await rounds.insertTransition({ roundId: round.id, fromState: 'drawing', toState: 'win_pending', command: 'detect_win', actorId, reason: null });
    await tx.audit.append({
      actorId, action: ROUND_AUDIT_ACTION.detect_win, roundId: round.id,
      payload: { command: 'detect_win', from: 'drawing', to: 'win_pending', version, drawId: draw.id, seq: draw.sequence, ball: draw.ball, cartelas },
    });
    return { drawId: draw.id, seq: draw.sequence, ball: draw.ball, version };
  });
}
