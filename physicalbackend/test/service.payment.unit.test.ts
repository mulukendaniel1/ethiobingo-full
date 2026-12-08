// P5-H: PaymentService over in-memory fakes. Recording payouts and refunds as paid (first time, replay, a second request, a reused
// clientRequestId, the round state), closing a won round (pending payouts refused, the settle move and its audit record, replay), the
// Money tab totals, and refusals before any transaction. The database rules of 0019 are tested in test/pg.payments.test.ts.
import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import type { PayoutView } from '../src/db/moneyRepository.ts';
import type { MoneyKind, PaymentRecord } from '../src/db/paymentRepository.ts';
import type { RoundChange, RoundStore, RoundView, NewTransition } from '../src/db/roundRepository.ts';
import type { Tx } from '../src/db/unitOfWork.ts';
import type { RoundState } from '../src/domain/roundStateMachine.ts';
import type { Settlement } from '../src/domain/settlement.ts';
import type { AuditEntryInput, AuditRecord } from '../src/lib/audit.ts';
import { PaymentService, PaymentServiceError, type PaymentStore } from '../src/services/paymentService.ts';

const SETTLEMENT: Settlement = { poolSantim: 3000, operatorBp: 1500, operatorBaseSantim: 450, winnersPoolSantim: 2550, winnerCount: 2, perWinnerSantim: 1275, leftoverSantim: 0, operatorFinalSantim: 450 };
const ADMIN = 'admin-1';

class Fake {
  roundState: RoundState = 'won';
  version = 5;
  records: PaymentRecord[] = [];
  audits: AuditEntryInput[] = [];
  changes: RoundChange[] = [];
  transitions: NewTransition[] = [];
  runs = 0;

  constructor() {
    const base = { roundId: 'r-1', roundNumber: 3, status: 'pending' as const, createdAt: '2026-12-08T10:00:00.000Z', paidAt: null, paidBy: null, paidRequestId: null };
    this.records = [
      { ...base, kind: 'payout', id: 'po-7', cartelaNumber: 7, amountSantim: 1275, cause: null },
      { ...base, kind: 'payout', id: 'po-9', cartelaNumber: 9, amountSantim: 1275, cause: null },
      { ...base, kind: 'refund', id: 'rf-2', roundId: 'r-2', roundNumber: 2, cartelaNumber: 2, amountSantim: 1000, cause: 'win_rejected' },
    ];
  }

  round(id: string): RoundView | null {
    if (id !== 'r-1' && id !== 'r-2') return null;
    return { id, roundNumber: id === 'r-1' ? 3 : 2, state: id === 'r-1' ? this.roundState : 'cancelled', version: this.version } as unknown as RoundView;
  }

  async run<T>(fn: (tx: Tx) => Promise<T>): Promise<T> {
    this.runs++;
    const saved = { records: this.records.map((r) => ({ ...r })), audits: [...this.audits], changes: [...this.changes], transitions: [...this.transitions], state: this.roundState };
    const tx = {
      query: async () => { throw new Error('the fakes answer every statement'); },
      audit: { append: async (input: AuditEntryInput): Promise<AuditRecord> => { this.audits.push(input); return {} as AuditRecord; } },
    } as unknown as Tx;
    try {
      return await fn(tx);
    } catch (err) {
      this.records = saved.records;
      this.audits = saved.audits;
      this.changes = saved.changes;
      this.transitions = saved.transitions;
      this.roundState = saved.state;
      throw err;
    }
  }

  rounds = (): RoundStore => ({
    lockById: async (id: string) => this.round(id),
    findById: async (id: string) => this.round(id),
    applyChange: async (c: RoundChange) => { this.changes.push(c); this.roundState = c.toState; this.version++; },
    insertTransition: async (t: NewTransition) => { this.transitions.push(t); },
  } as unknown as RoundStore);

  payments = (): PaymentStore => ({
    roundOf: async (kind: MoneyKind, id: string) => this.records.find((r) => r.kind === kind && r.id === id)?.roundId ?? null,
    lock: async (kind: MoneyKind, id: string) => this.records.find((r) => r.kind === kind && r.id === id) ?? null,
    find: async (kind: MoneyKind, id: string) => { const r = this.records.find((x) => x.kind === kind && x.id === id); return r === undefined ? null : { ...r }; },
    requestUsed: async (kind: MoneyKind, req: string) => this.records.some((r) => r.kind === kind && r.paidRequestId === req),
    markPaid: async (kind: MoneyKind, p: { id: string; paidBy: string; requestId: string }) => {
      const i = this.records.findIndex((r) => r.kind === kind && r.id === p.id && r.status === 'pending');
      if (i < 0) throw new Error('not pending');
      this.records[i] = { ...this.records[i]!, status: 'paid', paidBy: p.paidBy, paidRequestId: p.requestId, paidAt: '2026-12-08T11:00:00.000Z' };
    },
    ofRound: async (kind: MoneyKind, roundId: string) => this.records.filter((r) => r.kind === kind && r.roundId === roundId),
    list: async (kind: MoneyKind) => this.records.filter((r) => r.kind === kind),
    totals: async (kind: MoneyKind) => {
      const of = this.records.filter((r) => r.kind === kind);
      const sum = (s: string) => of.filter((r) => r.status === s).reduce((a, r) => a + r.amountSantim, 0);
      return { pendingCount: of.filter((r) => r.status === 'pending').length, pendingSantim: sum('pending'), paidCount: of.filter((r) => r.status === 'paid').length, paidSantim: sum('paid') };
    },
    settlements: async () => [],
    settlementTotals: async () => ({ rounds: 1, poolSantim: 3000, operatorFinalSantim: 450, winnersPoolSantim: 2550 }),
  });

  money = () => ({
    settlement: async () => SETTLEMENT,
    payouts: async (roundId: string): Promise<PayoutView[]> =>
      this.records.filter((r) => r.kind === 'payout' && r.roundId === roundId).map((r) => ({ id: r.id, cartelaNumber: r.cartelaNumber, amountSantim: r.amountSantim, status: r.status })),
  });

  service(): PaymentService {
    return new PaymentService({ uow: this, db: { query: async () => ({ rows: [] }) } as never, rounds: this.rounds, payments: this.payments, money: this.money });
  }
}

const refused = (code: string) => (err: unknown) => err instanceof PaymentServiceError && err.code === code;

describe('PaymentService: recording a payout or a refund as paid', () => {
  test('a pending payout of a won round: paid by the main admin, one payout.paid record with the stored amount', async () => {
    const f = new Fake();
    const r = await f.service().payPayout({ actorId: ADMIN, payoutId: 'po-7', clientRequestId: 'pay-po-7-0001' });
    assert.equal(r.replay, false);
    assert.equal(r.record.status, 'paid');
    assert.equal(r.record.amountSantim, 1275);
    assert.deepEqual(f.audits, [{ actorId: ADMIN, action: 'payout.paid', roundId: 'r-1', payload: { payoutId: 'po-7', cartelaNumber: 7, amountSantim: 1275, clientRequestId: 'pay-po-7-0001' } }]);
  });

  test('the same request again is a replay: the original record, nothing written; another request is already_paid', async () => {
    const f = new Fake();
    const s = f.service();
    await s.payPayout({ actorId: ADMIN, payoutId: 'po-7', clientRequestId: 'pay-po-7-0001' });
    const again = await s.payPayout({ actorId: ADMIN, payoutId: 'po-7', clientRequestId: 'pay-po-7-0001' });
    assert.equal(again.replay, true);
    assert.equal(again.record.paidRequestId, 'pay-po-7-0001');
    assert.equal(f.audits.length, 1);
    await assert.rejects(s.payPayout({ actorId: ADMIN, payoutId: 'po-7', clientRequestId: 'pay-po-7-0002' }), refused('already_paid'));
    assert.equal(f.audits.length, 1);
  });

  test('a clientRequestId that already paid another payout is refused (request_id_reused), nothing written', async () => {
    const f = new Fake();
    const s = f.service();
    await s.payPayout({ actorId: ADMIN, payoutId: 'po-7', clientRequestId: 'pay-shared-01' });
    await assert.rejects(s.payPayout({ actorId: ADMIN, payoutId: 'po-9', clientRequestId: 'pay-shared-01' }), refused('request_id_reused'));
    assert.equal(f.records.find((r) => r.id === 'po-9')?.status, 'pending');
    assert.equal(f.audits.length, 1);
  });

  test('a payout is paid only while its round is won', async () => {
    const f = new Fake();
    f.roundState = 'settled';
    await assert.rejects(f.service().payPayout({ actorId: ADMIN, payoutId: 'po-7', clientRequestId: 'pay-po-7-0001' }), refused('round_not_won'));
    assert.equal(f.audits.length, 0);
  });

  test('a refund of a cancelled round: refund.paid with the stored amount', async () => {
    const f = new Fake();
    const r = await f.service().payRefund({ actorId: ADMIN, refundId: 'rf-2', clientRequestId: 'refund-rf-2-01' });
    assert.equal(r.record.status, 'paid');
    assert.deepEqual(f.audits, [{ actorId: ADMIN, action: 'refund.paid', roundId: 'r-2', payload: { refundId: 'rf-2', cartelaNumber: 2, amountSantim: 1000, clientRequestId: 'refund-rf-2-01' } }]);
  });

  test('unknown records answer not found; a bad id, request id or actor is refused before any transaction', async () => {
    const f = new Fake();
    const s = f.service();
    await assert.rejects(s.payPayout({ actorId: ADMIN, payoutId: 'po-404', clientRequestId: 'pay-po-404-01' }), refused('payout_not_found'));
    await assert.rejects(s.payRefund({ actorId: ADMIN, refundId: 'rf-404', clientRequestId: 'refund-404-01' }), refused('refund_not_found'));
    const runs = f.runs;
    await assert.rejects(s.payPayout({ actorId: ADMIN, payoutId: 'po 7', clientRequestId: 'pay-po-7-0001' }), refused('invalid_input'));
    await assert.rejects(s.payPayout({ actorId: ADMIN, payoutId: 'po-7', clientRequestId: 'short' }), refused('invalid_input'));
    await assert.rejects(s.payPayout({ actorId: ADMIN, payoutId: 'po-7', clientRequestId: 42 }), refused('invalid_input'));
    await assert.rejects(s.payPayout({ actorId: 'bad actor', payoutId: 'po-7', clientRequestId: 'pay-po-7-0001' }), refused('invalid_actor'));
    assert.equal(f.runs, runs);
  });
});

describe('PaymentService: closing a won round', () => {
  test('refused while any payout is pending: payouts_pending names the cartelas, nothing written', async () => {
    const f = new Fake();
    const s = f.service();
    await s.payPayout({ actorId: ADMIN, payoutId: 'po-7', clientRequestId: 'pay-po-7-0001' });
    await assert.rejects(s.close({ actorId: ADMIN, roundId: 'r-1' }), (err: unknown) => refused('payouts_pending')(err) && /cartela 9/.test((err as Error).message));
    assert.equal(f.roundState, 'won');
    assert.deepEqual(f.transitions, []);
  });

  test('every payout paid: won -> settled, the settle transition, one settlement.computed and one round.closed record; again is a replay', async () => {
    const f = new Fake();
    const s = f.service();
    await s.payPayout({ actorId: ADMIN, payoutId: 'po-7', clientRequestId: 'pay-po-7-0001' });
    await s.payPayout({ actorId: ADMIN, payoutId: 'po-9', clientRequestId: 'pay-po-9-0001' });
    const c = await s.close({ actorId: ADMIN, roundId: 'r-1' });
    assert.equal(c.replay, false);
    assert.equal(c.round.state, 'settled');
    assert.deepEqual(c.settlement, SETTLEMENT);
    assert.deepEqual(f.transitions, [{ roundId: 'r-1', fromState: 'won', toState: 'settled', command: 'settle', actorId: ADMIN, reason: null }]);
    assert.deepEqual(f.audits.at(-2), { actorId: ADMIN, action: 'settlement.computed', roundId: 'r-1', payload: { command: 'settle', from: 'won', to: 'settled', version: 6 } });
    assert.deepEqual(f.audits.at(-1), { actorId: ADMIN, action: 'round.closed', roundId: 'r-1', payload: { roundId: 'r-1', from: 'won', to: 'settled', version: 6 } });
    const audits = f.audits.length;
    const again = await s.close({ actorId: ADMIN, roundId: 'r-1' });
    assert.equal(again.replay, true);
    assert.equal(f.audits.length, audits);
  });

  test('a round that is not won is not closed', async () => {
    for (const state of ['drawing', 'win_pending', 'cancelled'] as const) {
      const f = new Fake();
      f.roundState = state;
      await assert.rejects(f.service().close({ actorId: ADMIN, roundId: 'r-1' }), refused('round_not_won'), state);
    }
    await assert.rejects(new Fake().service().close({ actorId: ADMIN, roundId: 'r-404' }), refused('round_not_found'));
  });
});

describe('PaymentService: the Money tab', () => {
  test('outstanding is every pending payout and refund; paid ones move to the paid totals', async () => {
    const f = new Fake();
    const s = f.service();
    let m = await s.overview();
    assert.equal(m.outstandingSantim, 1275 + 1275 + 1000);
    assert.deepEqual(m.payouts, { pendingCount: 2, pendingSantim: 2550, paidCount: 0, paidSantim: 0 });
    await s.payRefund({ actorId: ADMIN, refundId: 'rf-2', clientRequestId: 'refund-rf-2-01' });
    m = await s.overview();
    assert.equal(m.outstandingSantim, 2550);
    assert.deepEqual(m.refunds, { pendingCount: 0, pendingSantim: 0, paidCount: 1, paidSantim: 1000 });
    const rp = await s.roundPayments('r-1');
    assert.equal(rp.outstandingSantim, 2550);
    assert.deepEqual(rp.settlement, SETTLEMENT);
  });
});
