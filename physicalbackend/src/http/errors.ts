// Shared HTTP error mapping (operator dashboard B2). Every route turns a thrown error into a response here, and nowhere else.
//   service errors   the approved services' own errors: their code picks the status, their message (written in this codebase, never
//                    holding a PIN, hash, ball order or salt) is returned with the code and the safe extra fields listed below.
//   request errors   RequestInputError from src/http/request.ts.
//   database errors  never returned: no message, no SQL, no detail, no constraint. Unavailable or busy -> 503 with Retry-After,
//                    anything else -> 500. Only the error kind and SQLSTATE are logged.
//   anything else    500 with a constant body; only the error name class is logged.
//   B3 fence       SessionRevokedError (the token was revoked while the request ran) -> the guard's own 401, built by
//                  failureResponse, never a body of its own. Session context errors (missing, unexpected, conflict) are wiring
//                  errors -> 500 with the constant body. A revocation answer that was not certain -> 503, like an unavailable database.
// 401 stays reserved for session failures (src/auth/guard.ts): no mapping below produces it except through failureResponse.
// B3b: the one exception is invalid_credentials, answered only by POST /auth/login, which has no session to end.
import { failureResponse, jsonResponse } from '../auth/guard.ts';
import { SessionStoreError } from '../db/accountSessionReader.ts';
import { LoginAttemptsUnavailableError } from '../lib/loginAttempts.ts';
import { SessionFenceChangedError } from '../services/accountSessionService.ts';
import { AccountSessionError, LoginLockedError } from '../services/accountSessionService.ts';
import { AccountAdminError } from '../services/accountAdminService.ts';
import { RevocationStoreError } from '../db/revocationRepository.ts';
import { SessionContextMissingError, SessionContextUnexpectedError, SessionRevokedError, TxDatabaseError, TxError, WritesStoppedError, sanitizeDbError } from '../db/unitOfWork.ts';
import { log } from '../lib/log.ts';
import { PinAttemptsUnavailableError } from '../lib/pinAttempts.ts';
import { SessionContextError } from '../lib/sessionContext.ts';
import { CartelaServiceError } from '../services/cartelaService.ts';
import { DeckServiceError } from '../services/deckService.ts';
import { DrawServiceError } from '../services/drawService.ts';
import { OperatorServiceError } from '../services/operatorService.ts';
import { PatternServiceError } from '../services/patternService.ts';
import { ClaimServiceError } from '../services/claimService.ts';
import { WinDecisionError } from '../services/winDecisionService.ts';
import { PaymentServiceError } from '../services/paymentService.ts';
import { HistoryServiceError } from '../services/historyService.ts';
import { PinLockedError, PinServiceError } from '../services/pinService.ts';
import { RoundServiceError } from '../services/roundService.ts';
import { SaleServiceError } from '../services/saleService.ts';
import { SettingsServiceError } from '../services/settingsService.ts';
import { SubscriptionServiceError } from '../services/subscriptionService.ts';
import { NewBusinessRefusedError } from '../services/newBusiness.ts';
import { RequestInputError } from './request.ts';

export interface ErrorLogger {
  error(message: string, fields: Record<string, unknown>): void;
}
const defaultLogger: ErrorLogger = { error: (m, f) => log.error(m, f) };

// Status for each service error code. A code missing here is a programming error and answers 500.
const STATUS: Readonly<Record<string, number>> = {
  invalid_input: 400,
  invalid_pin: 400,
  invalid_actor: 403, // the caller's own account id is not usable here
  permission_denied: 403,
  pin_rejected: 403,
  pin_locked: 403,
  pin_not_set: 403,
  round_not_found: 404,
  not_registered: 404,
  round_not_selling: 409,
  round_not_drawing: 409,
  round_already_live: 409,
  transition_refused: 409,
  commission_not_approved: 409,
  wrong_draw_mode: 409,
  stale: 409,
  all_balls_drawn: 409,
  already_drawn: 409,
  keyed_mismatch: 422, // P5-D: the two keyed entries differ; nothing was drawn, the attempt was audited
  already_sold: 409,
  already_registered: 409,
  player_limit_reached: 409,
  idempotency_conflict: 409,
  already_operator: 409,
  not_operator: 409,
  pin_already_set: 409,
  pin_changed_concurrently: 409,
  version_conflict: 409,
  draw_refused: 409,
  no_active_deck: 409, // P5-B1: round creation and registration need an active card deck
  deck_not_found: 404,
  deck_range_invalid: 422,
  deck_round_live: 409,
  deck_already_active: 409,
  deck_retired: 409,
  deck_pending_activation: 409,
  patterns_not_set: 409, // P5-C: a round starts only after a main admin selected its winning patterns
  patterns_locked: 409, // P5-C: the patterns are fixed once the round is no longer selling
  round_not_claimable: 409, // W1d: a claim is checked only while drawing, paused or win_pending
  claim_refused: 409, // W1d: the database refused a claim check the service should not have sent
  win_not_pending: 409, // W2: only a detected win waiting for the main admin is confirmed or rejected
  win_already_decided: 409, // W2: one decision per round; the same request again is a replay (200)
  win_cards_mismatch: 422, // W2: the cards entered are not exactly the round's candidates; nothing written
  fingerprint_mismatch: 422, // W2: a fingerprint is not the stored card's; nothing written
  payout_not_found: 404, // P5-H
  refund_not_found: 404, // P5-H
  already_paid: 409, // P5-H: recorded paid by another request; the same request again is a replay (200)
  request_id_reused: 409, // P5-H: the clientRequestId already recorded another payout or refund
  round_not_won: 409, // P5-H: a payout is paid and a round closed only while it is won
  payouts_pending: 409, // P5-H: a round is closed only when every payout is paid
  round_not_ended: 409, // P5-J: the ball order is shown only after the round is won, settled or cancelled
  no_ball_order: 409, // P5-J: a manual-keyed round, or one cancelled before its start, has no server ball order
  integrity_unavailable: 503, // P5-J: the server was composed without its AuditLog
  commitment_mismatch: 500, // stored data is damaged: drawing stops; the message names no ball and no salt
  // Operator subscriptions (the Subscriptions tab)
  plan_not_found: 404,
  payment_not_found: 404,
  subscription_not_found: 404,
  payment_final: 409, // already approved, rejected or expired
  payment_overdue: 409, // waited past its window: it can only be rejected
  transaction_required: 409, // a Telebirr payment without its transaction id is never approved
  already_suspended: 409,
  not_suspended: 409,
  // An operator's payment request
  plan_not_offered: 409, // the plan is inactive or has no price
  price_changed: 409, // the plan's price is not the one the operator was shown
  payment_open: 409, // the operator already has a payment waiting for a decision
  transaction_in_use: 409, // the Telebirr transaction id backs another open or approved payment
  // B1: a new round or a new sale refused (src/services/newBusiness.ts). 403, never 401: the operator stays signed in.
  account_disabled: 403, // the operator is no longer on the allowlist
  subscription_suspended: 403, // the main admin suspended the subscription; refuses whether the gate is on or off
  subscription_inactive: 403, // the gate is on and there is no active approved subscription
  // B3b, Physical account sign-in (src/services/accountSessionService.ts)
  invalid_credentials: 401, // a wrong password and an unknown username answer exactly the same
  login_locked: 429, // too many failed sign-ins for this username (Retry-After)
  not_physical_account: 403, // a password change or account view with an Online Bingo session
  current_password_incorrect: 403,
  password_rejected: 400, // the new password breaks a policy rule, named in `reason`
  // B3c, main admin account management (src/services/accountAdminService.ts); invalid_input, invalid_actor and version_conflict above
  username_taken: 409,
  phone_taken: 409,
  account_not_found: 404,
};

const SERVICE_ERRORS = [CartelaServiceError, ClaimServiceError, WinDecisionError, PaymentServiceError, HistoryServiceError, DeckServiceError, DrawServiceError, OperatorServiceError, PatternServiceError, PinServiceError, RoundServiceError, SaleServiceError, SettingsServiceError, SubscriptionServiceError, NewBusinessRefusedError, AccountSessionError, AccountAdminError];

// Extra fields a client may see: they hold only names and reasons this codebase defines, or numbers.
const SAFE_EXTRA = ['field', 'reason'] as const;
const SAFE_WORD = /^[A-Za-z][A-Za-z0-9_]{0,39}$/;

function serviceBody(err: Error & { code: string }): Record<string, unknown> {
  const body: Record<string, unknown> = { error: err.message, code: err.code };
  for (const k of SAFE_EXTRA) {
    const v = (err as unknown as Record<string, unknown>)[k];
    if (typeof v === 'string' && SAFE_WORD.test(v)) body[k] = v;
  }
  return body;
}

// SQLSTATE classes and driver errors that mean "the database cannot answer right now".
const UNAVAILABLE_CODES = new Set(['57P01', '57P02', '57P03', '53300', '53200', '53100']);
const BUSY_CODES = new Set(['40001', '40P01', '55P03']);
const TRANSPORT_CODES = new Set(['ECONNREFUSED', 'ECONNRESET', 'ETIMEDOUT', 'EPIPE', 'ENOTFOUND', 'EHOSTUNREACH', 'EAI_AGAIN']);
const TRANSPORT_MESSAGE = /timeout exceeded when trying to connect|Connection terminated|connection is closed|Client has encountered a connection error/i;

type DbKind = 'unavailable' | 'busy' | 'failed';

function databaseKind(err: unknown): { kind: DbKind; sqlState: string | null } | null {
  if (typeof err !== 'object' || err === null) return null;
  const clean = sanitizeDbError(err);
  const code = (clean as { code?: unknown }).code;
  if (clean instanceof TxDatabaseError) {
    const s = clean.code;
    if (s !== null && (s.startsWith('08') || UNAVAILABLE_CODES.has(s))) return { kind: 'unavailable', sqlState: s };
    if (s !== null && BUSY_CODES.has(s)) return { kind: 'busy', sqlState: s };
    return { kind: 'failed', sqlState: s };
  }
  if (typeof code === 'string' && TRANSPORT_CODES.has(code)) return { kind: 'unavailable', sqlState: null };
  if (err instanceof Error && TRANSPORT_MESSAGE.test(err.message)) return { kind: 'unavailable', sqlState: null };
  if (err instanceof TxError) return { kind: 'failed', sqlState: null };
  return null;
}

export function errorResponse(err: unknown, logger: ErrorLogger = defaultLogger): Response {
  if (err instanceof RequestInputError) {
    const body: Record<string, unknown> = { error: err.message, code: err.code };
    if (err.field !== null) body['field'] = err.field;
    return jsonResponse(err.status, body);
  }
  if (err instanceof WritesStoppedError) {
    // The instance lock was lost and the server is stopping. Nothing was written; another instance may take over.
    return jsonResponse(503, { error: err.message, code: err.code }, { 'Retry-After': '5' });
  }
  if (err instanceof SessionRevokedError) {
    // Nothing was written. The same 401 the guard gives a revoked token, so the dashboard ends the session the same way.
    return failureResponse({ ok: false, kind: 'unauthenticated', reason: 'revoked' });
  }
  if (err instanceof SessionContextMissingError || err instanceof SessionContextUnexpectedError || err instanceof SessionContextError) {
    // A route or service wired to the wrong unit of work. Nothing was written. Only the error name is logged.
    logger.error('session context error', { kind: 'session_context', errorType: err.name });
    return jsonResponse(500, { error: 'Internal server error', code: 'internal_error' });
  }
  if (err instanceof RevocationStoreError) {
    logger.error('revocation check failed', { kind: 'revocation_store', sqlState: err.code });
    return jsonResponse(503, { error: 'Database unavailable', code: 'database_unavailable' }, { 'Retry-After': '5' });
  }
  if (err instanceof PinAttemptsUnavailableError) {
    // Redis could not count the attempt, so the PIN was not checked: fail closed.
    logger.error('PIN attempt limiter unavailable', { kind: 'pin_limiter_unavailable' });
    return jsonResponse(503, { error: err.message, code: err.code }, { 'Retry-After': '5' });
  }
  if (err instanceof LoginAttemptsUnavailableError) {
    // B3b: Redis could not count the sign-in attempt, so no password was compared: fail closed.
    logger.error('login attempt limiter unavailable', { kind: 'login_limiter_unavailable' });
    return jsonResponse(503, { error: err.message, code: err.code }, { 'Retry-After': '5' });
  }
  if (err instanceof SessionFenceChangedError) {
    // B3b: the open session kept changing under a sign-in, suspension or removal (SESSION_FENCE_TRIES runs). Nothing was written.
    logger.error('session fence changed', { kind: 'session_fence' });
    return jsonResponse(503, { error: 'Database busy: try again', code: 'database_busy' }, { 'Retry-After': '1' });
  }
  if (err instanceof SessionStoreError) {
    // B3b: the Physical session check inside a write gave no certain answer. Nothing was written.
    logger.error('session check failed', { kind: 'session_store' });
    return jsonResponse(503, { error: 'Database unavailable', code: 'database_unavailable' }, { 'Retry-After': '5' });
  }
  if (SERVICE_ERRORS.some((C) => err instanceof C)) {
    const e = err as Error & { code: string };
    const status = STATUS[e.code] ?? 500;
    if (status === 500) {
      logger.error('request refused by a service', { kind: 'service', code: e.code });
      if (STATUS[e.code] === undefined) return jsonResponse(500, { error: 'Internal server error', code: 'internal_error' });
    }
    const body = serviceBody(e);
    if (err instanceof PinLockedError || err instanceof LoginLockedError) {
      body['retryAfterMs'] = err.retryAfterMs;
      return jsonResponse(status, body, { 'Retry-After': String(Math.max(1, Math.ceil(err.retryAfterMs / 1000))) });
    }
    return jsonResponse(status, body);
  }
  const db = databaseKind(err);
  if (db !== null) {
    logger.error('database error', { kind: `database_${db.kind}`, sqlState: db.sqlState });
    if (db.kind === 'unavailable') return jsonResponse(503, { error: 'Database unavailable', code: 'database_unavailable' }, { 'Retry-After': '5' });
    if (db.kind === 'busy') return jsonResponse(503, { error: 'Database busy: try again', code: 'database_busy' }, { 'Retry-After': '1' });
    return jsonResponse(500, { error: 'Internal server error', code: 'internal_error' });
  }
  logger.error('request failed', { kind: 'unexpected', errorType: err instanceof Error ? err.constructor.name : typeof err });
  return jsonResponse(500, { error: 'Internal server error', code: 'internal_error' });
}

export function forbidden(code: string, message: string): Response {
  return jsonResponse(403, { error: message, code });
}
