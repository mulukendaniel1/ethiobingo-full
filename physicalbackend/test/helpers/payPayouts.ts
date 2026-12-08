// P5-H test helper. Test schemas only: it works through f.pool, whose search_path is the test's own pt_<random> schema.
//
// From migration 0019 a won round reaches settled only once every payout is recorded paid (physical_settle_check, at COMMIT).
// payPayoutsForTest records every pending payout of the round as paid through PaymentService, as the main admin would after
// paying the winners, each with its own clientRequestId and payout.paid audit record. Tests that settle a won round call it
// first; schemas migrated up to 0018 or earlier do not need it.
import { randomUUID } from 'node:crypto';
import { PostgresPaymentRepository } from '../../src/db/paymentRepository.ts';
import { UnitOfWork } from '../../src/db/unitOfWork.ts';
import { PaymentService } from '../../src/services/paymentService.ts';
import type { FreshSchema } from './pgTestDb.ts';

export async function payPayoutsForTest(
  f: Pick<FreshSchema, 'pool'>,
  opts: { readonly auditSecret: string; readonly roundId: string; readonly actorId?: string },
): Promise<number> {
  const pending = (await new PostgresPaymentRepository(f.pool).ofRound('payout', opts.roundId)).filter((p) => p.status === 'pending');
  const payments = new PaymentService({ uow: new UnitOfWork({ pool: f.pool, auditSecret: opts.auditSecret }), db: f.pool });
  for (const p of pending) {
    await payments.payPayout({ actorId: opts.actorId ?? 'admin-1', payoutId: p.id, clientRequestId: `tp${randomUUID().replaceAll('-', '')}` });
  }
  return pending.length;
}
