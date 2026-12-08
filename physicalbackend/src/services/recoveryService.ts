// Recovery after a crash (Stage 4G, Checkpoint C). Not wired into boot yet: Checkpoint D runs it after the instance lock, the
// migrations and the audit chain check, and before service.started and the HTTP server. It never runs while requests are served.
//
//   1. validate  one read snapshot (REPEATABLE READ READ ONLY, src/db/readSnapshot.ts): every round's complete history, batch by batch,
//                through the Checkpoint A validator (D3: draw history and commitments of every round). The rounds still 'drawing' are
//                collected in the same pass. The first damaged round stops everything: RecoveryDamageError, nothing is written.
//   2. recover   each collected round on its own, oldest first: RoundService.recoverPause, one transaction per round (lock the row,
//                re-read and re-validate the history under the lock, pause, audit 'round.recovered'). A round that is no longer drawing
//                once locked is left alone ('skipped'). A busy database (serialization failure, deadlock, lock timeout) is retried, at
//                most RECOVERY_ATTEMPTS attempts per round; any other failure stops recovery and is thrown.
//   Every other round (selling, paused, won, settled, cancelled) is validated and left unchanged (D2). Manual-keyed rounds are paused
//   like the others (D1). One 'round.recovered' per recovered round and no summary record (D4).
//
// Nothing logged or thrown names a ball, an order, a salt or a commitment: damage is reported by code and position only.
import { HISTORY_BATCH_SIZE, PostgresHistoryReader } from '../db/historyReader.ts';
import type { SqlPool, SqlQueryable } from '../db/pgTypes.ts';
import { readSnapshot } from '../db/readSnapshot.ts';
import { TxDatabaseError } from '../db/unitOfWork.ts';
import { describeDamage, validateRoundHistory, type DamageAt, type DamageCode, type HistoryCheck, type RoundHistory } from '../domain/roundHistory.ts';
import type { RoundState } from '../domain/roundStateMachine.ts';
import { log } from '../lib/log.ts';
import type { RecoverPauseResult, RecoveryHistoryCheck } from './roundService.ts';

export const RECOVERY_ATTEMPTS = 3;
export const RECOVERY_RETRY_MS = 200;
const BUSY_CODES: ReadonlySet<string> = new Set(['40001', '40P01', '55P03']);

export class RecoveryError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'RecoveryError';
  }
}

// A round's stored history does not hold together. The server must not start: an operator has to look at it.
export class RecoveryDamageError extends RecoveryError {
  readonly roundId: string;
  readonly code: DamageCode;
  readonly at: DamageAt;
  readonly index: number | null;
  constructor(roundId: string, check: Exclude<HistoryCheck, { ok: true }>) {
    super(describeDamage(roundId, check));
    this.name = 'RecoveryDamageError';
    this.roundId = roundId;
    this.code = check.code;
    this.at = check.at;
    this.index = check.index;
  }
}

export interface RecoveryReport {
  readonly roundsValidated: number;
  readonly recovered: readonly string[]; // paused by this run, in order
  readonly skipped: ReadonlyArray<{ readonly roundId: string; readonly state: RoundState }>; // drawing in the snapshot, not when locked
}

export interface RecoveryLogger {
  info(message: string, fields: Record<string, unknown>): void;
  warn(message: string, fields: Record<string, unknown>): void;
}

export interface HistorySource {
  batches(size?: number): AsyncGenerator<RoundHistory[]>;
  readRound(roundId: string): Promise<RoundHistory | null>;
}

export interface RecoveryOptions {
  readonly pool: SqlPool; // the snapshot connection
  readonly rounds: { recoverPause: (cmd: { readonly roundId: string; readonly checkHistory: RecoveryHistoryCheck }) => Promise<RecoverPauseResult> };
  readonly logger?: RecoveryLogger;
  readonly batchSize?: number;
  // Seams for the unit tests. Defaults: readSnapshot, PostgresHistoryReader, validateRoundHistory, setTimeout.
  readonly snapshot?: <T>(pool: SqlPool, fn: (q: SqlQueryable) => Promise<T>) => Promise<T>;
  readonly history?: (db: SqlQueryable) => HistorySource;
  readonly validate?: (h: RoundHistory) => HistoryCheck;
  readonly sleep?: (ms: number) => Promise<void>;
}

const isBusy = (err: unknown) => err instanceof TxDatabaseError && err.code !== null && BUSY_CODES.has(err.code);

export class RecoveryService {
  readonly #opts: RecoveryOptions;
  readonly #logger: RecoveryLogger;
  readonly #history: (db: SqlQueryable) => HistorySource;
  readonly #validate: (h: RoundHistory) => HistoryCheck;

  constructor(opts: RecoveryOptions) {
    this.#opts = opts;
    this.#logger = opts.logger ?? { info: (m, f) => log.info(m, f), warn: (m, f) => log.warn(m, f) };
    this.#history = opts.history ?? ((db) => new PostgresHistoryReader(db));
    this.#validate = opts.validate ?? validateRoundHistory;
  }

  async run(): Promise<RecoveryReport> {
    const snapshot = this.#opts.snapshot ?? readSnapshot;
    const { roundsValidated, drawing } = await snapshot(this.#opts.pool, async (q) => {
      let count = 0;
      const ids: string[] = [];
      for await (const batch of this.#history(q).batches(this.#opts.batchSize ?? HISTORY_BATCH_SIZE)) {
        for (const h of batch) {
          const check = this.#validate(h);
          count += 1;
          if (!check.ok) throw new RecoveryDamageError(h.round.id, check);
          if (h.round.state === 'drawing') ids.push(h.round.id);
        }
      }
      return { roundsValidated: count, drawing: ids };
    });

    const recovered: string[] = [];
    const skipped: Array<{ roundId: string; state: RoundState }> = [];
    for (const roundId of drawing) {
      const r = await this.#recoverOne(roundId);
      if (r.outcome === 'recovered') {
        recovered.push(roundId);
        this.#logger.info('round recovered after a restart', { roundId, drawCount: r.drawCount });
      } else {
        skipped.push({ roundId, state: r.state });
        this.#logger.info('round not recovered: no longer drawing', { roundId, state: r.state });
      }
    }
    return { roundsValidated, recovered, skipped };
  }

  // The history check run inside the recovery transaction, on the locked round.
  readonly #checkHistory: RecoveryHistoryCheck = async (db, roundId) => {
    const h = await this.#history(db).readRound(roundId);
    if (h === null) throw new RecoveryError(`round ${roundId} could not be read during recovery`);
    const check = this.#validate(h);
    if (!check.ok) throw new RecoveryDamageError(roundId, check);
    return { drawCount: h.draws.length };
  };

  async #recoverOne(roundId: string): Promise<RecoverPauseResult> {
    const sleep = this.#opts.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
    for (let attempt = 1; ; attempt += 1) {
      try {
        return await this.#opts.rounds.recoverPause({ roundId, checkHistory: this.#checkHistory });
      } catch (err) {
        if (!isBusy(err) || attempt >= RECOVERY_ATTEMPTS) throw err;
        this.#logger.warn('round recovery retried: the database was busy', { roundId, attempt, sqlState: (err as TxDatabaseError).code });
        await sleep(RECOVERY_RETRY_MS * attempt);
      }
    }
  }
}
