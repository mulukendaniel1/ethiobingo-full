// @ts-check
// The Money tab's rules (P5-H). Pure functions: no DOM, no request. The backend decides every rule (who may record a payment or
// close a round, the amounts, duplicates); these only decide what the page offers and how it words it.
//   who      payment.record (record payouts and refunds as paid, read the Money tab) and round.close: main admin only. The session
//            lists the actions this account may take; an operator sees a hint and no figures.
//   close    offered for a won round once none of its payouts is pending (every pending record is in the overview).
//   words    amounts in ETB from integer santim (rules.js formatEtb); never a player, a seller or who paid.

import { formatEtb } from './rules.js';

/** @typedef {import('./store.js').DashboardState} DashboardState */
/** @typedef {Awaited<ReturnType<ReturnType<typeof import('./api.js').createApi>['money']>>} MoneyOverview */
/** @typedef {MoneyOverview['payoutRecords'][number]} PaymentRecord */

/** @param {DashboardState} s @param {string} action */
const may = (s, action) => (s.sessionInfo?.actions ?? []).includes(action);

/** May this account read the Money tab and record payments? @param {DashboardState} s */
export const mayRecordPayments = (s) => may(s, 'payment.record');

/** May this account close a won round? @param {DashboardState} s */
export const mayCloseRounds = (s) => may(s, 'round.close');

/** @param {PaymentRecord} r */
export function recordLabel(r) {
  return `${r.kind === 'payout' ? 'Payout' : 'Refund'}: round ${r.roundNumber}, cartela ${r.cartelaNumber}, ${formatEtb(r.amountSantim)}`;
}

/** @param {PaymentRecord} r */
export function causeText(r) {
  if (r.kind === 'payout') return 'Winner';
  return r.cause === 'win_rejected' ? 'BINGO rejected' : 'Round cancelled';
}

/**
 * The won rounds of the overview, newest first, each with whether it can be closed now (no pending payout listed for it).
 * @param {MoneyOverview} m
 * @returns {{ roundId: string, roundNumber: number, pendingPayouts: number, closable: boolean }[]}
 */
export function roundsToClose(m) {
  return m.rounds
    .filter((r) => r.state === 'won')
    .map((r) => {
      const pendingPayouts = m.payoutRecords.filter((p) => p.roundId === r.roundId && p.status === 'pending').length;
      return { roundId: r.roundId, roundNumber: r.roundNumber, pendingPayouts, closable: pendingPayouts === 0 };
    });
}

/** @param {MoneyOverview} m */
export const pendingOf = (m) => ({
  payouts: m.payoutRecords.filter((r) => r.status === 'pending'),
  refunds: m.refundRecords.filter((r) => r.status === 'pending'),
});

/** @param {MoneyOverview} m */
export const paidOf = (m) => [...m.payoutRecords, ...m.refundRecords].filter((r) => r.status === 'paid').sort((a, b) => (b.paidAt ?? '').localeCompare(a.paidAt ?? ''));

const CODES = /** @type {Readonly<Record<string, string>>} */ (Object.freeze({
  already_paid: 'It was already recorded as paid by another request: nothing was changed.',
  request_id_reused: 'That request was already used for another record: nothing was changed. Reload and try again.',
  round_not_won: 'That round is not waiting to be paid or closed any more: nothing was changed.',
  payouts_pending: 'Record every payout of the round as paid before closing it: nothing was changed.',
  payout_not_found: 'That payout does not exist: nothing was changed.',
  refund_not_found: 'That refund does not exist: nothing was changed.',
  main_admin_required: 'Only the main admin records payments and closes rounds.',
  pin_rejected: 'The PIN is not correct: nothing was changed.',
  pin_required: 'Enter your PIN.',
}));

/** The words for a definite refusal. Never holds a PIN. @param {unknown} err */
export function moneyRefusalMessage(err) {
  const code = typeof err === 'object' && err !== null && typeof /** @type {{ code?: unknown }} */ (err).code === 'string' ? /** @type {{ code: string }} */ (err).code : '';
  if (CODES[code] !== undefined) return CODES[code];
  return err instanceof Error && err.message !== '' ? `Not recorded: ${err.message}` : 'Not recorded.';
}
