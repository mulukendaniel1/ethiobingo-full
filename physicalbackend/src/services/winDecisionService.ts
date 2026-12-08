// The main admin's decision on a detected win (W2, P5-G; RULES.md "Finding and declaring winners", "Settlement", "Payouts",
// "Refunds"). Routes call authorize(role, 'win.declare') first: main admin only, a fresh online check and the PIN.
//
// confirm: the main admin compares each candidate's paper card with the stored grid and types the fingerprint printed on it.
//   0. validate BEFORE the transaction: actor, round id, one entry per cartela (number or printed code) with an 8 hex fingerprint.
//   1. lock the round row FOR UPDATE.
//   2. already decided: the same decision with the same input is a replay (the original result, nothing written); anything else is
//      win_already_decided (409). Not win_pending: win_not_pending (409).
//   3. the cartelas must be exactly the round's candidates (all together, none added or left out): win_cards_mismatch (422).
//   4. every fingerprint must be the card's stored one: fingerprint_mismatch (422). A mismatch writes nothing.
//   5. win_pending -> won (declare_win), one win per candidate, the settlement (domain/settlement.ts, from the round's sales, its
//      operator_bp snapshot and the wins), one pending payout per win, then win.determined { command, from, to, version, cartelas,
//      settlement, patternCells } and one payout.created { payoutId, cartelaNumber, amountSantim } per payout. patternCells (plan v4,
//      migration 0020): per cartela, in the order of cartelas, the card positions its winning patterns cover. Never a player label:
//      the audit trail keeps no name (0003; owner decision 2026-12-09).
// reject: the paper does not match. A reason of 5 to 500 characters.
//   1-2 as above (a replay is the same reason). 3. win_pending -> cancelled (reject_win) with the reason, win.rejected
//   { command, from, to, version, reason }, then one refund per sale (cause win_rejected) with its refund.created record.
// Migrations 0016 to 0018 check every row against the round's own facts and refuse the commit without the exact audit records.
// One decision per round (physical_round_transitions_one_decision). Anything that fails rolls the whole decision back.
// Never a player label or a seller in a result, an audit payload or an event (D9).
import { randomUUID } from 'node:crypto';
import { resolveCartela } from '../domain/cartela.ts';
import { patternCells, type PatternId } from '../domain/patterns.ts';
import type { RoundState } from '../domain/roundStateMachine.ts';
import { computeSettlement, type Settlement } from '../domain/settlement.ts';
import { PostgresMoneyRepository, type DecisionCandidate, type PayoutView, type RefundView, type WinView } from '../db/moneyRepository.ts';
import type { SqlQueryable } from '../db/pgTypes.ts';
import { PostgresRoundRepository, type RoundStore, type RoundView } from '../db/roundRepository.ts';
import { ROUND_AUDIT_ACTION, type TxRunner } from './roundService.ts';
import { refundEverySale } from './refunds.ts';

export const PAYOUT_CREATED_ACTION = 'payout.created';
export const REJECT_REASON_MIN = 5;
export const REJECT_REASON_MAX = 500;
export const FINGERPRINT_RE = /^[0-9a-f]{8}$/;

const ACTOR_RE = /^[A-Za-z0-9_.:-]{1,64}$/;
const ROUND_ID_RE = /^[A-Za-z0-9_.:-]{1,64}$/;

export type WinDecisionErrorCode = 'invalid_actor' | 'invalid_input' | 'round_not_found' | 'win_not_pending' | 'win_already_decided' | 'win_cards_mismatch' | 'fingerprint_mismatch';

export class WinDecisionError extends Error {
  readonly code: WinDecisionErrorCode;
  readonly field?: string;
  constructor(code: WinDecisionErrorCode, message: string, field?: string) {
    super(message);
    this.name = 'WinDecisionError';
    this.code = code;
    if (field !== undefined) this.field = field;
  }
}

export interface FingerprintEntry {
  readonly cartelaNumber: number;
  readonly fingerprint: string;
}

export type WinDecision =
  | { readonly decision: 'confirmed'; readonly replay: boolean; readonly round: RoundView; readonly wins: readonly WinView[]; readonly settlement: Settlement; readonly payouts: readonly PayoutView[] }
  | { readonly decision: 'rejected'; readonly replay: boolean; readonly round: RoundView; readonly reason: string; readonly refunds: readonly RefundView[] };

// What GET /rounds/:roundId/win shows: the decision (or none yet) with its money records. Numbers only (D9).
export interface WinDecisionView {
  readonly round: { readonly id: string; readonly roundNumber: number; readonly state: RoundState };
  readonly decision: 'pending' | 'confirmed' | 'rejected' | 'none';
  readonly wins: readonly { readonly cartelaNumber: number; readonly patterns: readonly PatternId[] }[];
  readonly settlement: Settlement | null;
  readonly payouts: readonly PayoutView[];
  readonly refunds: readonly RefundView[];
  readonly reason: string | null;
}

export interface MoneyStore {
  decisionCandidates(roundId: string): Promise<DecisionCandidate[]>;
  insertWin(w: { readonly roundId: string; readonly candidate: DecisionCandidate; readonly declaredBy: string }): Promise<void>;
  insertSettlement(roundId: string, s: Settlement, computedBy: string): Promise<void>;
  insertPayout(p: { readonly id: string; readonly roundId: string; readonly cartelaNumber: number; readonly amountSantim: number; readonly createdBy: string }): Promise<void>;
  salesForRefund: PostgresMoneyRepository['salesForRefund'];
  insertRefund: PostgresMoneyRepository['insertRefund'];
  wins(roundId: string): Promise<WinView[]>;
  settlement(roundId: string): Promise<Settlement | null>;
  payouts(roundId: string): Promise<PayoutView[]>;
  refunds(roundId: string): Promise<RefundView[]>;
}

export interface WinDecisionServiceOptions {
  readonly uow: TxRunner;
  readonly db: SqlQueryable;
  readonly rounds?: (db: SqlQueryable) => RoundStore;
  readonly money?: (db: SqlQueryable) => MoneyStore;
  readonly newId?: () => string;
}

// Thrown inside the transaction to end it without writing (UnitOfWork refuses a commit without an audit record, and a replay must
// not write one). Caught outside, where the original decision is read on the pool (as ClaimService does).
class ReplaySignal extends Error {
  constructor() {
    super('replay');
    this.name = 'ReplaySignal';
  }
}

function assertIds(actorId: unknown, roundId: unknown): asserts roundId is string {
  if (typeof actorId !== 'string' || !ACTOR_RE.test(actorId)) throw new WinDecisionError('invalid_actor', 'actor id must be 1 to 64 characters: letters, digits, _ . : -');
  if (typeof roundId !== 'string' || !ROUND_ID_RE.test(roundId)) throw new WinDecisionError('invalid_input', 'round id must be 1 to 64 characters: letters, digits, _ . : -', 'roundId');
}

// One entry per cartela: { cartela: number or printed code, fingerprint: 8 hex, any case, spaces around ignored }. Ascending.
export function parseFingerprints(input: unknown): FingerprintEntry[] {
  if (!Array.isArray(input) || input.length < 1 || input.length > 400) throw new WinDecisionError('invalid_input', 'enter the fingerprint of every candidate card', 'cards');
  const out = new Map<number, string>();
  for (const e of input) {
    if (typeof e !== 'object' || e === null || Array.isArray(e)) throw new WinDecisionError('invalid_input', 'each card needs a cartela and a fingerprint', 'cards');
    const keys = Object.keys(e);
    if (keys.length !== 2 || !keys.includes('cartela') || !keys.includes('fingerprint')) throw new WinDecisionError('invalid_input', 'each card needs a cartela and a fingerprint, nothing else', 'cards');
    const c = resolveCartela((e as Record<string, unknown>)['cartela']);
    if (!c.ok) throw new WinDecisionError('invalid_input', 'a cartela number or printed code is not valid', 'cartela');
    const raw = (e as Record<string, unknown>)['fingerprint'];
    const fp = typeof raw === 'string' ? raw.trim().toLowerCase() : '';
    if (!FINGERPRINT_RE.test(fp)) throw new WinDecisionError('invalid_input', `the fingerprint of cartela ${c.number} must be the 8 characters printed on the card`, 'fingerprint');
    if (out.has(c.number)) throw new WinDecisionError('invalid_input', `cartela ${c.number} is entered twice`, 'cartela');
    out.set(c.number, fp);
  }
  return [...out.entries()].sort((a, b) => a[0] - b[0]).map(([cartelaNumber, fingerprint]) => ({ cartelaNumber, fingerprint }));
}

export function validateRejectReason(value: unknown): string {
  if (typeof value !== 'string' || value.includes('\u0000')) throw new WinDecisionError('invalid_input', 'a rejection reason is required', 'reason');
  const reason = value.trim();
  const n = Array.from(reason).length;
  if (n < REJECT_REASON_MIN || n > REJECT_REASON_MAX) throw new WinDecisionError('invalid_input', `a rejection reason is ${REJECT_REASON_MIN} to ${REJECT_REASON_MAX} characters`, 'reason');
  return reason;
}

export class WinDecisionService {
  readonly #uow: TxRunner;
  readonly #db: SqlQueryable;
  readonly #rounds: (db: SqlQueryable) => RoundStore;
  readonly #money: (db: SqlQueryable) => MoneyStore;
  readonly #newId: () => string;

  constructor(opts: WinDecisionServiceOptions) {
    this.#uow = opts.uow;
    this.#db = opts.db;
    this.#rounds = opts.rounds ?? ((q) => new PostgresRoundRepository(q));
    this.#money = opts.money ?? ((q) => new PostgresMoneyRepository(q));
    this.#newId = opts.newId ?? randomUUID;
  }

  async confirm(cmd: { readonly actorId: string; readonly roundId: unknown; readonly cards: unknown }): Promise<WinDecision> {
    assertIds(cmd.actorId, cmd.roundId);
    const roundId = cmd.roundId;
    const actorId = cmd.actorId;
    const entered = parseFingerprints(cmd.cards);
    return this.#replayable(roundId, () => this.#uow.run(async (tx) => {
      const rounds = this.#rounds(tx);
      const money = this.#money(tx);
      const cur = await rounds.lockById(roundId);
      if (cur === null) throw new WinDecisionError('round_not_found', `round ${roundId} does not exist`);
      const history = await rounds.listTransitions(roundId);
      const decided = history.find((t) => t.command === 'declare_win' || t.command === 'reject_win');
      if (decided !== undefined) {
        if (decided.command === 'declare_win') {
          const wins = await money.wins(roundId);
          const same = wins.length === entered.length && wins.every((w, i) => w.cartelaNumber === entered[i]!.cartelaNumber && w.fingerprint === entered[i]!.fingerprint);
          if (same) throw new ReplaySignal();
        }
        throw new WinDecisionError('win_already_decided', `the win of round ${roundId} was already ${decided.command === 'declare_win' ? 'confirmed' : 'rejected'}`);
      }
      if (cur.state !== 'win_pending') throw new WinDecisionError('win_not_pending', `round ${roundId} is ${cur.state}: only a detected win waiting for the main admin can be confirmed`);
      const candidates = await money.decisionCandidates(roundId);
      const want = candidates.map((c) => c.cartelaNumber);
      const got = entered.map((e) => e.cartelaNumber);
      if (want.length === 0 || want.length !== got.length || want.some((n, i) => n !== got[i])) {
        throw new WinDecisionError('win_cards_mismatch', `enter every candidate card, and only those: cartela ${want.join(', ')}`, 'cards');
      }
      const wrong = candidates.filter((c, i) => c.fingerprint !== entered[i]!.fingerprint).map((c) => c.cartelaNumber);
      if (wrong.length > 0) throw new WinDecisionError('fingerprint_mismatch', `the fingerprint does not match the stored card for cartela ${wrong.join(', ')}: nothing was recorded`, 'fingerprint');

      const pool = (await money.salesForRefund(roundId)).reduce((sum, s) => sum + s.priceSantim, 0);
      const settlement = computeSettlement({ poolSantim: pool, operatorBp: cur.operatorBp, winnerCount: candidates.length });
      await rounds.applyChange({ id: roundId, fromState: cur.state, fromVersion: cur.version, toState: 'won', setStarted: false, setEnded: true, ballOrder: null, cancelReason: null });
      await rounds.insertTransition({ roundId, fromState: cur.state, toState: 'won', command: 'declare_win', actorId, reason: null });
      for (const c of candidates) await money.insertWin({ roundId, candidate: c, declaredBy: actorId });
      await money.insertSettlement(roundId, settlement, actorId);
      const payouts: Array<{ id: string; cartelaNumber: number }> = [];
      for (const c of candidates) {
        const id = this.#newId();
        await money.insertPayout({ id, roundId, cartelaNumber: c.cartelaNumber, amountSantim: settlement.perWinnerSantim, createdBy: actorId });
        payouts.push({ id, cartelaNumber: c.cartelaNumber });
      }
      await tx.audit.append({
        actorId,
        action: ROUND_AUDIT_ACTION.declare_win,
        roundId,
        payload: { command: 'declare_win', from: cur.state, to: 'won', version: cur.version + 1, cartelas: want, settlement: { ...settlement }, patternCells: candidates.map((c) => patternCells(c.patterns)) },
      });
      for (const p of payouts) {
        await tx.audit.append({ actorId, action: PAYOUT_CREATED_ACTION, roundId, payload: { payoutId: p.id, cartelaNumber: p.cartelaNumber, amountSantim: settlement.perWinnerSantim } });
      }
      return this.#confirmed(money, await this.#mustRead(rounds, roundId), roundId, false);
    }));
  }

  async reject(cmd: { readonly actorId: string; readonly roundId: unknown; readonly reason: unknown }): Promise<WinDecision> {
    assertIds(cmd.actorId, cmd.roundId);
    const roundId = cmd.roundId;
    const actorId = cmd.actorId;
    const reason = validateRejectReason(cmd.reason);
    return this.#replayable(roundId, () => this.#uow.run(async (tx) => {
      const rounds = this.#rounds(tx);
      const money = this.#money(tx);
      const cur = await rounds.lockById(roundId);
      if (cur === null) throw new WinDecisionError('round_not_found', `round ${roundId} does not exist`);
      const decided = (await rounds.listTransitions(roundId)).find((t) => t.command === 'declare_win' || t.command === 'reject_win');
      if (decided !== undefined) {
        if (decided.command === 'reject_win' && decided.reason === reason) throw new ReplaySignal();
        throw new WinDecisionError('win_already_decided', `the win of round ${roundId} was already ${decided.command === 'declare_win' ? 'confirmed' : 'rejected'}`);
      }
      if (cur.state !== 'win_pending') throw new WinDecisionError('win_not_pending', `round ${roundId} is ${cur.state}: only a detected win waiting for the main admin can be rejected`);
      await rounds.applyChange({ id: roundId, fromState: cur.state, fromVersion: cur.version, toState: 'cancelled', setStarted: false, setEnded: true, ballOrder: null, cancelReason: reason });
      await rounds.insertTransition({ roundId, fromState: cur.state, toState: 'cancelled', command: 'reject_win', actorId, reason });
      await tx.audit.append({
        actorId,
        action: ROUND_AUDIT_ACTION.reject_win,
        roundId,
        payload: { command: 'reject_win', from: cur.state, to: 'cancelled', version: cur.version + 1, reason },
      });
      await refundEverySale(tx, (q) => this.#money(q), { roundId, actorId, cause: 'win_rejected', newId: this.#newId });
      return { decision: 'rejected', replay: false, round: await this.#mustRead(rounds, roundId), reason, refunds: await money.refunds(roundId) } as const;
    }));
  }

  // GET /rounds/:roundId/win: the decision and its money records, read on the pool. Any state.
  async view(roundIdInput: unknown): Promise<WinDecisionView> {
    assertIds('reader', roundIdInput);
    const roundId = roundIdInput;
    const rounds = this.#rounds(this.#db);
    const money = this.#money(this.#db);
    const round = await rounds.findById(roundId);
    if (round === null) throw new WinDecisionError('round_not_found', `round ${roundId} does not exist`);
    const t = (await rounds.listTransitions(roundId)).find((x) => x.command === 'declare_win' || x.command === 'reject_win');
    const decision = t?.command === 'declare_win' ? 'confirmed' : t?.command === 'reject_win' ? 'rejected' : round.state === 'win_pending' ? 'pending' : 'none';
    return {
      round: { id: round.id, roundNumber: round.roundNumber, state: round.state },
      decision,
      wins: (await money.wins(roundId)).map((w) => ({ cartelaNumber: w.cartelaNumber, patterns: w.patterns })),
      settlement: await money.settlement(roundId),
      payouts: await money.payouts(roundId),
      refunds: await money.refunds(roundId),
      reason: t?.command === 'reject_win' ? t.reason : null,
    };
  }

  // A replay answers the original decision, read on the pool after the transaction ended without writing. A decision is final, so
  // what is read is what was decided.
  async #replayable(roundId: string, run: () => Promise<WinDecision>): Promise<WinDecision> {
    try {
      return await run();
    } catch (err) {
      if (!(err instanceof ReplaySignal)) throw err;
      const rounds = this.#rounds(this.#db);
      const money = this.#money(this.#db);
      const round = await this.#mustRead(rounds, roundId);
      if (round.state === 'cancelled') {
        const t = (await rounds.listTransitions(roundId)).find((x) => x.command === 'reject_win');
        return { decision: 'rejected', replay: true, round, reason: t?.reason ?? '', refunds: await money.refunds(roundId) };
      }
      return this.#confirmed(money, round, roundId, true);
    }
  }

  async #confirmed(money: MoneyStore, round: RoundView, roundId: string, replay: boolean): Promise<WinDecision> {
    const settlement = await money.settlement(roundId);
    if (settlement === null) throw new Error(`round ${roundId} is confirmed without a settlement`); // the 0016 commit check makes this unreachable
    return { decision: 'confirmed', replay, round, wins: await money.wins(roundId), settlement, payouts: await money.payouts(roundId) };
  }

  async #mustRead(rounds: RoundStore, id: string): Promise<RoundView> {
    const v = await rounds.findById(id);
    if (v === null) throw new WinDecisionError('round_not_found', `round ${id} does not exist`);
    return v;
  }
}
