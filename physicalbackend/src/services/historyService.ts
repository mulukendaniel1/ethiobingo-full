// P5-J: the record of an ended round and the integrity of the stored game (owner decision D4, 2026-12-08). Read only: no unit of
// work, no lock, no write, no audit record.
//   reveal(roundId)  the server's ball order and salt of an ENDED server-drawn round (src/db/revealReader.ts decides in SQL), checked
//                    against the commitment published at the start (domain/draw.ts verifyReveal), and the drawn balls checked against
//                    the first balls of that order. A refusal names no ball and no salt.
//   integrity()      checked now, with the application's own checks: the audit chain (AuditLog.verify, the HMAC check boot runs) and
//                    every round's history (validateAllRounds, the boot check); with what boot found and recovered at this start.
// Winners, payouts, refunds and the money of a round are not here: GET /rounds/:id/win (W2) and GET /rounds/:id/payments (P5-H)
// already answer them, and the dashboard reconciles them (owner decision D2: reconciliation stays in the application).
import { PostgresDrawRepository } from '../db/drawRepository.ts';
import { validateAllRounds } from '../db/historyReader.ts';
import type { SqlQueryable } from '../db/pgTypes.ts';
import { ENDED_STATES, PostgresRevealReader } from '../db/revealReader.ts';
import { PostgresRoundRepository, type RoundView } from '../db/roundRepository.ts';
import { verifyReveal } from '../domain/draw.ts';
import type { DamageAt, DamageCode } from '../domain/roundHistory.ts';
import type { VerifyResult } from '../lib/audit.ts';

export type HistoryErrorCode = 'round_not_found' | 'round_not_ended' | 'no_ball_order' | 'integrity_unavailable';

export class HistoryServiceError extends Error {
  readonly code: HistoryErrorCode;
  constructor(code: HistoryErrorCode, message: string) {
    super(message);
    this.name = 'HistoryServiceError';
    this.code = code;
  }
}

export interface Reveal {
  readonly round: RoundView;
  readonly order: readonly number[];
  readonly salt: string;
  readonly commitment: string;
  readonly commitmentValid: boolean; // the order and salt give the commitment published at the start
  readonly drawn: readonly number[]; // the balls drawn, in order
  readonly drawnMatchOrder: boolean; // every drawn ball is the order's ball at that position
}

export type AuditCheck = { readonly ok: true; readonly records: number; readonly lastSeq: number | null } | { readonly ok: false; readonly seq: number | null; readonly reason: string };

export interface Integrity {
  readonly checkedAt: string; // ISO-8601 UTC
  readonly audit: AuditCheck;
  readonly rounds: { readonly checked: number; readonly damaged: { readonly roundId: string; readonly code: DamageCode; readonly at: DamageAt } | null };
  readonly boot: BootIntegrity | null; // null when the server has no boot report (route tests)
}

// What bootPostgres found at this start (PostgresRuntime.chain and .recovery).
export interface BootIntegrity {
  readonly auditRecords: number;
  readonly lastSeq: number | null;
  readonly roundsValidated: number;
  readonly recovered: readonly string[]; // round ids paused by boot recovery
}

export interface HistoryServiceDeps {
  readonly db: SqlQueryable;
  // The application's AuditLog (PostgresRuntime.audit): it holds the audit secret; this service never sees it.
  readonly audit?: { verify(): Promise<VerifyResult> };
  readonly boot?: BootIntegrity;
  readonly now?: () => Date;
}

const ENDED: ReadonlySet<string> = new Set(ENDED_STATES);

export class HistoryService {
  readonly #db: SqlQueryable;
  readonly #audit: HistoryServiceDeps['audit'];
  readonly #boot: BootIntegrity | null;
  readonly #now: () => Date;

  constructor(deps: HistoryServiceDeps) {
    this.#db = deps.db;
    this.#audit = deps.audit;
    this.#boot = deps.boot ?? null;
    this.#now = deps.now ?? (() => new Date());
  }

  async reveal(roundId: string): Promise<Reveal> {
    const round = await new PostgresRoundRepository(this.#db).findById(roundId);
    if (round === null) throw new HistoryServiceError('round_not_found', `round ${roundId} does not exist`);
    if (!ENDED.has(round.state)) throw new HistoryServiceError('round_not_ended', `round ${roundId} is ${round.state}: the ball order is shown only after the round ended`);
    if (round.drawMode === 'manual-keyed') throw new HistoryServiceError('no_ball_order', `round ${roundId} is manual-keyed: its balls were read from the ball machine, there is no server order`);
    const o = await new PostgresRevealReader(this.#db).readEndedOrder(roundId);
    if (o === null) throw new HistoryServiceError('no_ball_order', `round ${roundId} ended before it started: no ball order was made`);
    const drawn = (await new PostgresDrawRepository(this.#db).listDraws(roundId)).map((d) => d.ball);
    return {
      round,
      order: o.order,
      salt: o.salt,
      commitment: o.commitment,
      commitmentValid: round.orderCommitment === o.commitment && verifyReveal(o.commitment, o.order, o.salt),
      drawn,
      drawnMatchOrder: drawn.length <= o.order.length && drawn.every((b, i) => o.order[i] === b),
    };
  }

  async integrity(): Promise<Integrity> {
    if (this.#audit === undefined) throw new HistoryServiceError('integrity_unavailable', 'the audit chain check is not available on this server');
    const v = await this.#audit.verify();
    const audit: AuditCheck = v.ok ? { ok: true, records: v.count, lastSeq: v.head === null ? null : v.head.seq } : { ok: false, seq: v.seq, reason: v.reason };
    const h = await validateAllRounds(this.#db);
    return {
      checkedAt: this.#now().toISOString(),
      audit,
      rounds: { checked: h.roundsChecked, damaged: h.damaged === null ? null : { roundId: h.damaged.roundId, code: h.damaged.check.code, at: h.damaged.check.at } },
      boot: this.#boot,
    };
  }
}
