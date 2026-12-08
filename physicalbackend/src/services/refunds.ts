// W2 (RULES.md "Refunds"): every cancellation refunds every sale of the round in full, in the cancelling transaction. Shared by
// RoundService.cancel (cause round_cancelled) and WinDecisionService.reject (cause win_rejected). Called on the transaction AFTER the
// round row lock and the cancel / reject_win transition: migration 0018 refuses a refund without that transition by the same actor,
// and refuses the commit without one refund per sale and one exact refund.created record per refund.
import { randomUUID } from 'node:crypto';
import type { RefundCause, SaleForRefund } from '../db/moneyRepository.ts';
import type { Tx } from '../db/unitOfWork.ts';
import type { SqlQueryable } from '../db/pgTypes.ts';

export const REFUND_CREATED_ACTION = 'refund.created';

// The slice of PostgresMoneyRepository a cancellation needs, so unit tests can pass a fake.
export interface RefundStore {
  salesForRefund(roundId: string): Promise<SaleForRefund[]>;
  insertRefund(r: { readonly id: string; readonly roundId: string; readonly sale: SaleForRefund; readonly cause: RefundCause; readonly createdBy: string }): Promise<void>;
}

export interface CreatedRefund {
  readonly id: string;
  readonly cartelaNumber: number;
  readonly amountSantim: number;
  readonly cause: RefundCause;
}

export async function refundEverySale(
  tx: Tx,
  store: (db: SqlQueryable) => RefundStore,
  cmd: { readonly roundId: string; readonly actorId: string; readonly cause: RefundCause; readonly newId?: () => string },
): Promise<CreatedRefund[]> {
  const refunds = store(tx);
  const newId = cmd.newId ?? randomUUID;
  const out: CreatedRefund[] = [];
  for (const sale of await refunds.salesForRefund(cmd.roundId)) {
    const id = newId();
    await refunds.insertRefund({ id, roundId: cmd.roundId, sale, cause: cmd.cause, createdBy: cmd.actorId });
    await tx.audit.append({
      actorId: cmd.actorId,
      action: REFUND_CREATED_ACTION,
      roundId: cmd.roundId,
      payload: { refundId: id, saleId: sale.saleId, cartelaNumber: sale.cartelaNumber, amountSantim: sale.priceSantim, cause: cmd.cause },
    });
    out.push({ id, cartelaNumber: sale.cartelaNumber, amountSantim: sale.priceSantim, cause: cmd.cause });
  }
  return out;
}
