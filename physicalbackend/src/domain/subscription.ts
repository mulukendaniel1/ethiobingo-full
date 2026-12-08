// Operator subscriptions (phase P1, owner decisions D1-D7 of 2026-12-02). Pure functions, no I/O.
//   plans         7, 15 or 30 days. The main admin sets each price (santim) and offers it; a plan without a price is never offered.
//   payments      one per attempt: pending, then flagged, approved, rejected or expired. Days and price are copied from the plan
//                 when the payment is created. Approved: automatically (a clean Telebirr receipt) or by the main admin.
//   subscription  one per operator who ever paid: active while not suspended and now < endsAt. Grace 0 (D6). A renewal counts from
//                 the later of now and the old end, so paying early loses nothing. Suspension does not pause expiry (D6).
//   gate          off until the main admin turns it on for this venue (D7). The main admin is never gated.
//   new business  (B1) creating a round and selling a cartela: newBusinessDecision() below, three separate checks.
// The SQL copy of the codes, ranges and statuses is migration 0011; test/pg.subscriptionSchema.test.ts compares the two.
import type { Role } from './permissions.ts';

export const PLAN_CODES = ['7d', '15d', '30d'] as const;
export type PlanCode = (typeof PLAN_CODES)[number];
export const PLAN_DAYS: Readonly<Record<PlanCode, number>> = { '7d': 7, '15d': 15, '30d': 30 };

// 1 ETB to 1 000 000 ETB.
export const PLAN_PRICE_MIN_SANTIM = 100;
export const PLAN_PRICE_MAX_SANTIM = 100_000_000;

export const PAYMENT_STATUSES = ['pending', 'flagged', 'approved', 'rejected', 'expired'] as const;
export type PaymentStatus = (typeof PAYMENT_STATUSES)[number];
export const PAYMENT_PROVIDERS = ['telebirr', 'cash'] as const;
export type PaymentProvider = (typeof PAYMENT_PROVIDERS)[number];
export const FLAG_CODES = ['amount_mismatch', 'transaction_mismatch', 'receiver_mismatch', 'sender_mismatch', 'outside_window'] as const;
export type FlagCode = (typeof FLAG_CODES)[number];

// A payment waits 24 hours for its receipt. A receipt may be dated up to 10 minutes before the payment was created (the phone's
// clock and the server's differ, and an operator may pay a moment before pressing the button).
export const PAYMENT_WINDOW_MS = 24 * 60 * 60 * 1000;
export const RECEIPT_EARLY_ALLOWANCE_MS = 10 * 60 * 1000;
export const GRACE_MS = 0;
export const DAY_MS = 24 * 60 * 60 * 1000;

const TRANSACTION_ID = /^[A-Z0-9]{6,32}$/;
const REASON_MAX = 500;

export function parsePlanCode(value: unknown): PlanCode | null {
  return typeof value === 'string' && (PLAN_CODES as readonly string[]).includes(value) ? (value as PlanCode) : null;
}

export function parsePriceSantim(value: unknown): number | null {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= PLAN_PRICE_MIN_SANTIM && value <= PLAN_PRICE_MAX_SANTIM
    ? value
    : null;
}

// Telebirr transaction ids are upper-case letters and digits. Typed ids are trimmed and upper-cased; nothing else is accepted.
export function normalizeTransactionId(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const id = value.trim().toUpperCase();
  return TRANSACTION_ID.test(id) ? id : null;
}

// A human decision's reason: 1 to 500 characters after trimming, counted in code points.
export function parseReason(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const r = value.trim();
  const n = [...r].length;
  return n >= 1 && n <= REASON_MAX ? r : null;
}

// ---- payments

const NEXT: Readonly<Record<PaymentStatus, readonly PaymentStatus[]>> = {
  pending: ['pending', 'flagged', 'approved', 'rejected', 'expired'],
  flagged: ['flagged', 'approved', 'rejected', 'expired'],
  approved: [],
  rejected: [],
  expired: [],
};

export function isFinalPayment(status: PaymentStatus): boolean {
  return NEXT[status].length === 0;
}

export function canTransition(from: PaymentStatus, to: PaymentStatus): boolean {
  return NEXT[from].includes(to);
}

export function paymentExpiresAt(createdAt: Date): Date {
  return new Date(createdAt.getTime() + PAYMENT_WINDOW_MS);
}

export function isPaymentOverdue(expiresAt: Date, now: Date): boolean {
  return now.getTime() >= expiresAt.getTime();
}

export interface PaymentForMatch {
  readonly transactionId: string;
  readonly priceSantim: number;
  readonly createdAt: Date;
  readonly expiresAt: Date;
}

export interface ReceiptForMatch {
  readonly transactionId: string;
  readonly amountSantim: number;
  readonly receiverName: string;
  readonly smsSender: string;
  readonly paidAt: Date;
}

export interface MatchExpectation {
  readonly receiverName: string; // the Physical Bingo Telebirr account name (D1)
  readonly smsSenders: readonly string[]; // exact senders, for example ['127']
}

// Names compare case-insensitively with runs of white space made one space. Exact after that: no partial matches.
export function normalizeName(value: string): string {
  return value.normalize('NFC').trim().replace(/\s+/g, ' ').toLowerCase();
}

// Every check a receipt must pass for an automatic approval. An empty list approves; anything else goes to the main admin.
export function receiptFlags(payment: PaymentForMatch, receipt: ReceiptForMatch, expect: MatchExpectation): FlagCode[] {
  const flags: FlagCode[] = [];
  if (receipt.amountSantim !== payment.priceSantim) flags.push('amount_mismatch');
  if (receipt.transactionId !== payment.transactionId) flags.push('transaction_mismatch');
  const receiver = normalizeName(receipt.receiverName);
  if (receiver === '' || receiver !== normalizeName(expect.receiverName)) flags.push('receiver_mismatch');
  if (!expect.smsSenders.some((s) => s.trim().toLowerCase() === receipt.smsSender.trim().toLowerCase())) flags.push('sender_mismatch');
  const paid = receipt.paidAt.getTime();
  if (!(paid >= payment.createdAt.getTime() - RECEIPT_EARLY_ALLOWANCE_MS && paid <= payment.expiresAt.getTime())) flags.push('outside_window');
  return flags;
}

// ---- subscriptions

export interface SubscriptionState {
  readonly endsAt: Date;
  readonly suspended: boolean;
}

export function isSubscriptionActive(sub: SubscriptionState | null, now: Date): boolean {
  return sub !== null && !sub.suspended && now.getTime() < sub.endsAt.getTime() + GRACE_MS;
}

// The new end after an approved payment: from the later of now and the old end. The database checks the same with now().
export function renewedEnd(currentEnd: Date | null, now: Date, days: number): Date {
  const base = currentEnd === null ? now.getTime() : Math.max(currentEnd.getTime(), now.getTime());
  return new Date(base + days * DAY_MS);
}

export type GateDecision = { readonly allowed: true } | { readonly allowed: false; readonly code: 'subscription_inactive' | 'subscription_suspended' };

// Round creation and sales (enforced from B1 through newBusinessDecision below). A live round is never stopped by the gate.
export function subscriptionGate(input: {
  readonly gateEnabled: boolean;
  readonly role: Role;
  readonly subscription: SubscriptionState | null;
  readonly now: Date;
}): GateDecision {
  if (!input.gateEnabled || input.role === 'main_admin') return { allowed: true };
  if (input.subscription?.suspended) return { allowed: false, code: 'subscription_suspended' };
  return isSubscriptionActive(input.subscription, input.now) ? { allowed: true } : { allowed: false, code: 'subscription_inactive' };
}

// ---- new business (B1, owner decisions of 2026-12-04)
// Creating a round and selling a cartela. Three checks, kept separate and applied in this order; the main admin passes all three.
//   account       the operator must still be on the allowlist (a removed, that is disabled, account)        -> account_disabled
//   suspension    a suspended subscription refuses ALWAYS, whether the gate is on or off                     -> subscription_suspended
//   subscription  only while the gate is on: an active approved subscription (subscriptionGate above)        -> subscription_inactive
// Nothing else is gated: starting a round already created, pausing, resuming, drawing, cancelling and finishing it, registering
// cartelas into a deck, and an operator's own subscription and payment pages. A live round is never stopped.
export type NewBusinessRefusal = 'account_disabled' | 'subscription_suspended' | 'subscription_inactive';
export type NewBusinessDecision = { readonly allowed: true } | { readonly allowed: false; readonly code: NewBusinessRefusal };

export function accountCheck(input: { readonly role: Role; readonly onAllowlist: boolean }): NewBusinessDecision {
  if (input.role === 'main_admin' || input.onAllowlist) return { allowed: true };
  return { allowed: false, code: 'account_disabled' };
}

export function suspensionCheck(input: { readonly role: Role; readonly subscription: SubscriptionState | null }): NewBusinessDecision {
  if (input.role === 'main_admin' || input.subscription?.suspended !== true) return { allowed: true };
  return { allowed: false, code: 'subscription_suspended' };
}

export function newBusinessDecision(input: {
  readonly role: Role;
  readonly onAllowlist: boolean;
  readonly gateEnabled: boolean;
  readonly subscription: SubscriptionState | null;
  readonly now: Date;
}): NewBusinessDecision {
  const account = accountCheck(input);
  if (!account.allowed) return account;
  const suspension = suspensionCheck(input);
  if (!suspension.allowed) return suspension;
  return subscriptionGate(input);
}
