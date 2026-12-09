// @ts-check
// The dashboard's HTTP client for the physicalbackend (Stage S3a). The only module that sends requests to it (login goes to the
// admin API from session.js). One wrapper per audited endpoint, nothing else: the dashboard never calls a route the backend
// does not have.
// Every request:
//   - takes a session snapshot { token, epoch, signal }. No session: no request at all (ApiError no_session).
//   - sends the token in the Authorization header only, never in the URL; credentials 'omit', cache 'no-store', redirects
//     refused, no referrer. Nothing is logged and nothing is stored.
//   - is aborted when its session epoch ends (sign-out, expiry, another sign-in), when the caller's signal aborts, or after
//     timeoutMs. An answer that arrives after its epoch ended is dropped (ApiError stale_session): it never reaches the page.
//   - 401 -> session.expired(message, epoch), then ApiError session_ended. 401 is always a session failure (src/http/errors.ts).
//   - (B3d) 403 with a code of SESSION_ENDING_403 is a session failure too: physicalbackend/src/auth/guard.ts answers it on every
//     request of a Physical operator session whose account was disabled or suspended meanwhile, or that must change its password
//     first. The same as a 401: session.expired, then ApiError session_ended. Other 403s (subscription_suspended of the subscription
//     gate included) are refusals of one request; the session goes on.
//   - any other error -> ApiError { status, code, message, details, retryAfterMs }: the backend's code and message when the body is
//     the documented { error, code } JSON, else a code derived from the status. Messages are bounded plain text (safeMessage).
//   - a success body is checked against the documented response and COPIED field by field (like the backend DTOs): a missing or
//     mistyped field is ApiError bad_response, and a field the documentation does not name is not passed on.
// The backend decides every rule (state, permission, PIN, price, duplicates); nothing here repeats one.

import { safeMessage } from './session.js';

export const DEFAULT_TIMEOUT_MS = 15_000;
const ROUND_STATES = ['selling', 'drawing', 'paused', 'win_pending', 'won', 'settled', 'cancelled']; // W1e: win_pending (the backend's W1 state)
const DRAW_MODES = ['auto', 'manual-server', 'manual-keyed'];
const ROLES = ['operator', 'main_admin'];
const DECK_STATUSES = ['pending', 'active', 'retired'];
// P5-C: the pattern ids of physicalbackend/src/domain/patterns.ts, in its order (test/api.test.js checks them against it). Only
// for checking answers: what the patterns are and look like comes from GET /patterns.
const PLAN_CODES = ['7d', '15d', '30d'];
const SUBSCRIPTION_STATUSES = ['none', 'active', 'expired', 'suspended'];
const PAYMENT_STATUSES = ['pending', 'flagged', 'approved', 'rejected', 'expired'];
const PATTERN_IDS = ['row1', 'row2', 'row3', 'row4', 'row5', 'colB', 'colI', 'colN', 'colG', 'colO', 'diag1', 'diag2', 'corners'];
// W1e: the claim results and board statuses of physicalbackend/src/domain/claim.ts (test/api.test.js checks them against it).
const CLAIM_RESULTS = ['not_registered', 'not_sold', 'not_won', 'candidate', 'winner']; // W2: winner, in a won round
const DETECTION_STATUSES = ['pending', 'verified', 'rejected'];
const CLAIM_STATUSES = [...DETECTION_STATUSES, 'not_won', 'not_sold', 'not_registered'];
const CODE = /^[a-z][a-z0-9_]{0,63}$/;
const SAFE_WORD = /^[A-Za-z][A-Za-z0-9_]{0,39}$/;
const ID = /^[A-Za-z0-9_-]{1,64}$/;
// B3d: the guard's 403 codes that mean the session itself can no longer act (physicalbackend/src/auth/guard.ts).
export const SESSION_ENDING_403 = Object.freeze(['account_disabled', 'account_suspended', 'password_change_required']);

export class ApiError extends Error {
  /**
   * @param {number} status  0 when no HTTP answer was used
   * @param {string} code
   * @param {string} message
   * @param {{ details?: Readonly<Record<string, unknown>>, retryAfterMs?: number }} [extra]
   */
  constructor(status, code, message, extra = {}) {
    super(message);
    this.name = 'ApiError';
    this.status = status;
    this.code = code;
    this.details = extra.details ?? {};
    this.retryAfterMs = extra.retryAfterMs ?? 0;
  }
}

// ---- response checks -------------------------------------------------------------------------------------------------------

class Shape extends Error {}
/** @param {string} what @returns {never} */
const bad = (what) => {
  throw new Shape(what);
};
/** @param {unknown} v @returns {Record<string, unknown>} */
const obj = (v) => (typeof v === 'object' && v !== null && !Array.isArray(v) ? /** @type {Record<string, unknown>} */ (v) : bad('object'));
/** @param {unknown} v @returns {string} */
const str = (v) => (typeof v === 'string' ? v : bad('string'));
/** @param {unknown} v @returns {number} */
const int = (v) => (Number.isSafeInteger(v) ? /** @type {number} */ (v) : bad('integer'));
/** @param {unknown} v @returns {number} */
const count = (v) => (int(v) >= 0 ? /** @type {number} */ (v) : bad('count'));
/** @param {unknown} v @returns {boolean} */
const bool = (v) => (typeof v === 'boolean' ? v : bad('boolean'));
/** @template T @param {(v: unknown) => T} f @returns {(v: unknown) => T | null} */
const nullable = (f) => (v) => (v === null ? null : f(v));
/** @param {readonly string[]} values @returns {(v: unknown) => string} */
const oneOf = (values) => (v) => (typeof v === 'string' && values.includes(v) ? v : bad('value'));
/** @template T @param {(v: unknown) => T} f @returns {(v: unknown) => T[]} */
const list = (f) => (v) => (Array.isArray(v) ? v.map(f) : bad('array'));
/** @param {unknown} v */
const ball = (v) => (int(v) >= 1 && /** @type {number} */ (v) <= 75 ? /** @type {number} */ (v) : bad('ball'));

/** @param {unknown} v */
export const round = (v) => {
  const r = obj(v);
  return {
    id: str(r['id']),
    roundNumber: int(r['roundNumber']),
    state: oneOf(ROUND_STATES)(r['state']),
    drawMode: oneOf(DRAW_MODES)(r['drawMode']),
    priceSantim: count(r['priceSantim']),
    winnersBp: count(r['winnersBp']),
    operatorBp: count(r['operatorBp']),
    playerLimit: count(r['playerLimit']),
    orderCommitment: nullable(str)(r['orderCommitment']),
    createdAt: str(r['createdAt']),
    createdBy: str(r['createdBy']),
    startedAt: nullable(str)(r['startedAt']),
    endedAt: nullable(str)(r['endedAt']),
    cancelReason: nullable(str)(r['cancelReason']),
    version: int(r['version']),
    // P5-C: the round routes add the automatic draw interval fixed at start (null before it, and for manual rounds); the overview
    // round (GET /dashboard) does not carry it, so it is copied only when the answer has it.
    ...(r['drawIntervalMs'] !== undefined ? { drawIntervalMs: nullable(count)(r['drawIntervalMs']) } : {}),
  };
};
/** @param {unknown} v */
export const draw = (v) => {
  const d = obj(v);
  return { sequence: int(d['sequence']), ball: ball(d['ball']), source: oneOf(['server', 'keyed'])(d['source']), drawnBy: str(d['drawnBy']), drawnAt: str(d['drawnAt']) };
};
/** @param {unknown} v */
const drawResult = (v) => {
  const o = obj(v);
  return { draw: draw(o['draw']), drawCount: count(o['drawCount']), remaining: count(o['remaining']) };
};
/**
 * P5-E: the autoDraw block of GET /rounds/:id and of a heartbeat answer (src/routes/rounds.ts autoDrawDto). The pause cause is
 * passed on as a code word; autoDrawRules.js words the known ones and gives an unknown one the generic text.
 * @param {unknown} v
 */
const autoDrawBlock = (v) => {
  const a = obj(v);
  return {
    state: oneOf(['running', 'stopped', 'all_balls_drawn', 'idle'])(a['state']),
    reason: nullable((x) => (typeof x === 'string' && CODE.test(x) ? x : bad('reason')))(a['reason']),
    pauseCause: nullable((x) => (typeof x === 'string' && CODE.test(x) ? x : bad('pauseCause')))(a['pauseCause']),
    intervalMs: nullable(count)(a['intervalMs']),
    graceMs: count(a['graceMs']),
  };
};
/**
 * W1e: one claim check (src/routes/claims.ts claimDto). Numbers, codes and patterns only: never a player, a seller or the request.
 * @param {unknown} v
 */
const claimCheck = (v) => {
  const c = obj(v);
  return {
    id: str(c['id']), cartelaNumber: int(c['cartelaNumber']), cartelaCode: str(c['cartelaCode']), drawCount: count(c['drawCount']),
    state: oneOf(ROUND_STATES)(c['state']), result: oneOf(CLAIM_RESULTS)(c['result']), patterns: list(oneOf(PATTERN_IDS))(c['patterns']),
    pendingConfirmation: bool(c['pendingConfirmation']), checkedBy: str(c['checkedBy']), checkedAt: str(c['checkedAt']),
  };
};
/** W1e: GET /rounds/:roundId/claims (claimBoardDto): the round, its detected win or null, the newest checks. @param {unknown} v */
const claimBoard = (v) => {
  const b = obj(v);
  const r = obj(b['round']);
  return {
    round: { id: str(r['id']), roundNumber: int(r['roundNumber']), state: oneOf(ROUND_STATES)(r['state']), drawMode: oneOf(DRAW_MODES)(r['drawMode']), drawCount: count(r['drawCount']) },
    detection: nullable((x) => {
      const d = obj(x);
      return {
        status: oneOf(DETECTION_STATUSES)(d['status']), drawSeq: count(d['drawSeq']), ball: ball(d['ball']), detectedAt: str(d['detectedAt']),
        cartelas: list((y) => { const c = obj(y); return { cartelaNumber: int(c['cartelaNumber']), cartelaCode: str(c['cartelaCode']), patterns: list(oneOf(PATTERN_IDS))(c['patterns']) }; })(d['cartelas']),
      };
    })(b['detection']),
    claims: list((x) => ({ ...claimCheck(x), status: oneOf(CLAIM_STATUSES)(obj(x)['status']), duplicates: count(obj(x)['duplicates']) }))(b['claims']),
    total: count(b['total']),
  };
};
/**
 * WIN CHECK: GET /rounds/:roundId/win-check (src/routes/claims.ts winCheckDto): every sold cartela on the balls drawn so far, by the
 * server's own detection. Cartela numbers, codes and patterns only. @param {unknown} v
 */
const winCheckView = (v) => {
  const b = obj(v);
  const r = obj(b['round']);
  return {
    round: { id: str(r['id']), roundNumber: int(r['roundNumber']), state: oneOf(ROUND_STATES)(r['state']), drawCount: count(r['drawCount']) },
    soldCount: count(b['soldCount']),
    patterns: list(oneOf(PATTERN_IDS))(b['patterns']),
    winners: list((x) => { const c = obj(x); return { cartelaNumber: int(c['cartelaNumber']), cartelaCode: str(c['cartelaCode']), patterns: list(oneOf(PATTERN_IDS))(c['patterns']) }; })(b['winners']),
    fault: nullable((x) => { const f = obj(x); return { code: str(f['code']), cartelaNumber: nullable(int)(f['cartelaNumber']) }; })(b['fault']),
    matchesDetection: bool(b['matchesDetection']),
  };
};
/** W2: a decision as POST /rounds/:id/win/confirm and /reject answer it (src/routes/wins.ts winDecisionDto): what was decided and the round. @param {unknown} v */
const winDecision = (v) => {
  const b = obj(v);
  return { decision: oneOf(['confirmed', 'rejected'])(b['decision']), replay: bool(b['replay']), round: round(b['round']) };
};
// P5-H: the Money tab. Payouts and refunds as GET /money and the recordings answer them: numbers only, never a player, a seller,
// who paid or the request (D9).
const MONEY_STATUSES = ['pending', 'paid'];
const REFUND_CAUSES = ['round_cancelled', 'win_rejected'];
/** @param {unknown} v */
const paymentRecord = (v) => {
  const r = obj(v);
  const kind = oneOf(['payout', 'refund'])(r['kind']);
  return {
    kind,
    id: str(r['id']),
    roundId: str(r['roundId']),
    roundNumber: count(r['roundNumber']),
    cartelaNumber: count(r['cartelaNumber']),
    amountSantim: count(r['amountSantim']),
    status: oneOf(MONEY_STATUSES)(r['status']),
    cause: kind === 'refund' ? oneOf(REFUND_CAUSES)(r['cause']) : r['cause'] === null ? null : bad('cause'),
    createdAt: str(r['createdAt']),
    paidAt: nullable(str)(r['paidAt']),
  };
};
/** @param {unknown} v */
const moneyTotals = (v) => {
  const t = obj(v);
  return { pendingCount: count(t['pendingCount']), pendingSantim: count(t['pendingSantim']), paidCount: count(t['paidCount']), paidSantim: count(t['paidSantim']) };
};
/** @param {unknown} v */
const settledRound = (v) => {
  const r = obj(v);
  return {
    roundId: str(r['roundId']),
    roundNumber: count(r['roundNumber']),
    state: oneOf(ROUND_STATES)(r['state']),
    poolSantim: count(r['poolSantim']),
    operatorFinalSantim: count(r['operatorFinalSantim']),
    winnersPoolSantim: count(r['winnersPoolSantim']),
    winnerCount: count(r['winnerCount']),
    perWinnerSantim: count(r['perWinnerSantim']),
  };
};
/** @param {unknown} v */
const moneyOverview = (v) => {
  const b = obj(v);
  const st = obj(b['settlements']);
  return {
    settlements: { rounds: count(st['rounds']), poolSantim: count(st['poolSantim']), operatorFinalSantim: count(st['operatorFinalSantim']), winnersPoolSantim: count(st['winnersPoolSantim']) },
    payouts: moneyTotals(b['payouts']),
    refunds: moneyTotals(b['refunds']),
    outstandingSantim: count(b['outstandingSantim']),
    payoutRecords: list(paymentRecord)(b['payoutRecords']),
    refundRecords: list(paymentRecord)(b['refundRecords']),
    rounds: list(settledRound)(b['rounds']),
  };
};
/** @param {unknown} v */
const paymentResult = (v) => {
  const b = obj(v);
  return { replay: bool(b['replay']), record: paymentRecord(b['record']) };
};
/** @param {unknown} v */
const closeResult = (v) => {
  const b = obj(v);
  return { replay: bool(b['replay']), round: round(b['round']) };
};
/** P5-J: a settlement as GET /rounds/:id/win and GET /rounds/:id/payments answer it (integer santim). @param {unknown} v */
const settlement = (v) => {
  const s = obj(v);
  return {
    poolSantim: count(s['poolSantim']), operatorBp: count(s['operatorBp']), operatorBaseSantim: count(s['operatorBaseSantim']),
    winnersPoolSantim: count(s['winnersPoolSantim']), winnerCount: count(s['winnerCount']), perWinnerSantim: count(s['perWinnerSantim']),
    leftoverSantim: count(s['leftoverSantim']), operatorFinalSantim: count(s['operatorFinalSantim']),
  };
};
/** P5-J: GET /rounds/:id/win (src/routes/wins.ts winViewDto): the decision, the confirmed wins with their patterns, the money. @param {unknown} v */
const winView = (v) => {
  const b = obj(v);
  const r = obj(b['round']);
  return {
    round: { id: str(r['id']), roundNumber: count(r['roundNumber']), state: oneOf(ROUND_STATES)(r['state']) },
    decision: oneOf(['pending', 'confirmed', 'rejected', 'none'])(b['decision']),
    wins: list((/** @type {unknown} */ w) => ({ cartelaNumber: count(obj(w)['cartelaNumber']), patterns: list(str)(obj(w)['patterns']) }))(b['wins']),
    settlement: nullable(settlement)(b['settlement']),
    payouts: list((/** @type {unknown} */ p) => {
      const x = obj(p);
      return { id: str(x['id']), cartelaNumber: count(x['cartelaNumber']), amountSantim: count(x['amountSantim']), status: oneOf(MONEY_STATUSES)(x['status']) };
    })(b['payouts']),
    refunds: list((/** @type {unknown} */ p) => {
      const x = obj(p);
      return { id: str(x['id']), cartelaNumber: count(x['cartelaNumber']), amountSantim: count(x['amountSantim']), cause: oneOf(REFUND_CAUSES)(x['cause']), status: oneOf(MONEY_STATUSES)(x['status']) };
    })(b['refunds']),
    reason: nullable(str)(b['reason']),
  };
};
/** P5-J: GET /rounds/:id/payments (main admin): every payout and refund of one round with when it was paid. @param {unknown} v */
const roundPaymentsView = (v) => {
  const b = obj(v);
  return { round: round(b['round']), settlement: nullable(settlement)(b['settlement']), payouts: list(paymentRecord)(b['payouts']), refunds: list(paymentRecord)(b['refunds']), outstandingSantim: count(b['outstandingSantim']) };
};
/** P5-J: GET /rounds/:id/reveal: the ball order and salt of an ended server-drawn round and the server's checks. @param {unknown} v */
const revealView = (v) => {
  const b = obj(v);
  return {
    round: round(b['round']), commitment: str(b['commitment']), order: list(count)(b['order']), salt: str(b['salt']),
    commitmentValid: bool(b['commitmentValid']), drawn: list(count)(b['drawn']), drawnMatchOrder: bool(b['drawnMatchOrder']),
  };
};
/** P5-J: GET /integrity (main admin): the audit chain, every round's history, and what boot found. @param {unknown} v */
const integrityView = (v) => {
  const b = obj(v);
  const a = obj(b['audit']);
  const r = obj(b['rounds']);
  const audit = a['ok'] === true
    ? { ok: /** @type {const} */ (true), records: count(a['records']), lastSeq: nullable(count)(a['lastSeq']) }
    : a['ok'] === false ? { ok: /** @type {const} */ (false), seq: nullable(count)(a['seq']), reason: str(a['reason']) } : bad('ok');
  const damaged = nullable((/** @type {unknown} */ d) => ({ roundId: str(obj(d)['roundId']), code: str(obj(d)['code']), at: oneOf(['round', 'transition', 'draw', 'audit'])(obj(d)['at']) }))(r['damaged']);
  const boot = nullable((/** @type {unknown} */ x) => {
    const o = obj(x);
    return { auditRecords: count(o['auditRecords']), lastSeq: nullable(count)(o['lastSeq']), roundsValidated: count(o['roundsValidated']), recovered: list(str)(o['recovered']) };
  })(b['boot']);
  return { checkedAt: str(b['checkedAt']), audit, rounds: { checked: count(r['checked']), damaged }, boot };
};
/** @param {unknown} v */
const cartela = (v) => {
  const c = obj(v);
  return { number: int(c['number']), code: str(c['code']), registeredAt: str(c['registeredAt']), registeredBy: str(c['registeredBy']) };
};
/** P5-B1: a card deck as GET /decks and the deck commands answer it. @param {unknown} v */
const deck = (v) => {
  const d = obj(v);
  return {
    id: deckId(d['id']),
    label: str(d['label']),
    status: oneOf(DECK_STATUSES)(d['status']),
    cardCount: count(d['cardCount']),
    deckHash: str(d['deckHash']),
    createdAt: str(d['createdAt']),
    createdBy: str(d['createdBy']),
    activatedAt: nullable(str)(d['activatedAt']),
    retiredAt: nullable(str)(d['retiredAt']),
  };
};
/** P5-C: one winning pattern as GET /patterns lists it. @param {unknown} v */
const patternDef = (v) => {
  const p = obj(v);
  return { id: oneOf(PATTERN_IDS)(p['id']), label: str(p['label']), positions: list((x) => (int(x) >= 0 && /** @type {number} */ (x) <= 24 ? /** @type {number} */ (x) : bad('position')))(p['positions']), numbersNeeded: count(p['numbersNeeded']) };
};
/** P5-C: a round's current pattern selection (GET and POST /rounds/:roundId/patterns). @param {unknown} v */
const selection = (v) => {
  const b = obj(v);
  return {
    roundId: str(b['roundId']),
    roundNumber: int(b['roundNumber']),
    revision: count(b['revision']),
    patterns: list(oneOf(PATTERN_IDS))(b['patterns']),
    setBy: nullable(str)(b['setBy']),
    setAt: nullable(str)(b['setAt']),
    locked: bool(b['locked']),
  };
};
/** @param {unknown} v */
const deckId = (v) => (int(v) >= 1 ? /** @type {number} */ (v) : bad('deck id'));
/** @param {unknown} v */
const sale = (v) => {
  const s = obj(v);
  return {
    id: str(s['id']),
    cartelaNumber: int(s['cartelaNumber']),
    cartelaCode: str(s['cartelaCode']),
    playerLabel: str(s['playerLabel']),
    priceSantim: count(s['priceSantim']),
    clientRequestId: str(s['clientRequestId']),
    soldBy: str(s['soldBy']),
    soldAt: str(s['soldAt']),
  };
};
/** @param {unknown} v */
const setting = (v) => {
  const s = obj(v);
  return {
    key: str(s['key']),
    value: nullable(int)(s['value']),
    approved: bool(s['approved']),
    version: count(s['version']),
    min: int(s['min']),
    max: int(s['max']),
    defaultValue: nullable(int)(s['defaultValue']),
    updatedBy: nullable(str)(s['updatedBy']),
    updatedAt: nullable(str)(s['updatedAt']),
  };
};
/** @param {unknown} v */
const overview = (v) => {
  const o = obj(v);
  const day = obj(o['day']);
  const cartelas = obj(o['cartelas']);
  const today = obj(o['today']);
  const liveRaw = o['liveRound'];
  const live = liveRaw === null ? null : obj(liveRaw);
  return {
    generatedAt: str(o['generatedAt']),
    day: { date: str(day['date']), timeZone: str(day['timeZone']), from: str(day['from']), to: str(day['to']) },
    cartelas: { registered: count(cartelas['registered']), max: count(cartelas['max']) },
    liveRound: live === null ? null : {
      round: round(live['round']),
      drawCount: count(live['drawCount']),
      remaining: count(live['remaining']),
      lastDraw: nullable(draw)(live['lastDraw']),
      saleCount: count(live['saleCount']),
      playerCount: count(live['playerCount']),
      poolSantim: count(live['poolSantim']),
    },
    today: {
      roundsCreated: count(today['roundsCreated']),
      roundsStarted: count(today['roundsStarted']),
      roundsCancelled: count(today['roundsCancelled']),
      saleCount: count(today['saleCount']),
      salesSantim: count(today['salesSantim']),
      cancelledSaleCount: count(today['cancelledSaleCount']),
      cancelledSalesSantim: count(today['cancelledSalesSantim']),
    },
  };
};
/** @param {unknown} v */
const sessionInfo = (v) => {
  const s = obj(v);
  return { userId: str(s['userId']), isMainAdmin: bool(s['isMainAdmin']), role: oneOf(ROLES)(s['role']), actions: list(str)(s['actions']), pinSet: bool(s['pinSet']) };
};
// ---- operator subscriptions (the Subscriptions tab, main admin only; routes/subscriptions.ts)
/** @param {unknown} v */
const plan = (v) => {
  const p = obj(v);
  return { code: oneOf(PLAN_CODES)(p['code']), days: count(p['days']), priceSantim: nullable(count)(p['priceSantim']), active: bool(p['active']), version: count(p['version']), updatedBy: str(p['updatedBy']), updatedAt: str(p['updatedAt']) };
};
/** @param {unknown} v */
const subscription = (v) => {
  const s = obj(v);
  return {
    userId: str(s['userId']), endsAt: str(s['endsAt']), suspendedAt: nullable(str)(s['suspendedAt']), suspendedBy: nullable(str)(s['suspendedBy']),
    suspendReason: nullable(str)(s['suspendReason']), version: count(s['version']), updatedBy: str(s['updatedBy']), updatedAt: str(s['updatedAt']),
  };
};
/** @param {unknown} v */
const payment = (v) => {
  const p = obj(v);
  return {
    id: str(p['id']), userId: str(p['userId']), planCode: oneOf(PLAN_CODES)(p['planCode']), days: count(p['days']), priceSantim: count(p['priceSantim']),
    provider: oneOf(['telebirr', 'cash'])(p['provider']), transactionId: nullable(str)(p['transactionId']), receiptId: nullable(count)(p['receiptId']),
    status: oneOf(PAYMENT_STATUSES)(p['status']), flagCodes: list(str)(p['flagCodes']), review: nullable(oneOf(['auto', 'manual']))(p['review']),
    decisionReason: nullable(str)(p['decisionReason']), createdBy: str(p['createdBy']), createdAt: str(p['createdAt']), expiresAt: str(p['expiresAt']),
    decidedBy: nullable(str)(p['decidedBy']), decidedAt: nullable(str)(p['decidedAt']), version: count(p['version']), overdue: bool(p['overdue']),
  };
};
// the subscription gate (B2: changed with PATCH /subscriptions/gate, subscription.gate.change)
/** @param {unknown} v */
const subscriptionGate = (v) => {
  const g = obj(v);
  return { enabled: bool(g['enabled']), version: count(g['version']), updatedBy: str(g['updatedBy']), updatedAt: str(g['updatedAt']) };
};
/** @param {unknown} v */
const subscriptionOverview = (v) => {
  const b = obj(v);
  return {
    now: str(b['now']),
    gate: subscriptionGate(b['gate']),
    plans: list(plan)(b['plans']),
    operators: list((x) => {
      const o = obj(x);
      return { userId: str(o['userId']), onAllowlist: bool(o['onAllowlist']), status: oneOf(SUBSCRIPTION_STATUSES)(o['status']), subscription: nullable(subscription)(o['subscription']), lastPlanCode: nullable(oneOf(PLAN_CODES))(o['lastPlanCode']), lastPaidAt: nullable(str)(o['lastPaidAt']) };
    })(b['operators']),
    payments: list(payment)(b['payments']),
  };
};
/** @param {unknown} v */
const historyRecord = (v) => {
  const r = obj(v);
  return { seq: count(r['seq']), at: str(r['at']), actorId: str(r['actorId']), action: str(r['action']), payload: obj(r['payload']) };
};
// ---- the operator's own subscription (subscription.pay: operators only; routes/subscriptions.ts mineDto, myPaymentDto)
/** @param {unknown} v */
const myPayment = (v) => {
  const p = obj(v);
  return {
    id: str(p['id']), planCode: oneOf(PLAN_CODES)(p['planCode']), days: count(p['days']), priceSantim: count(p['priceSantim']), provider: oneOf(['telebirr', 'cash'])(p['provider']),
    transactionId: nullable(str)(p['transactionId']), status: oneOf(PAYMENT_STATUSES)(p['status']), decisionReason: nullable(str)(p['decisionReason']),
    createdAt: str(p['createdAt']), expiresAt: str(p['expiresAt']), decidedAt: nullable(str)(p['decidedAt']), overdue: bool(p['overdue']),
  };
};
/** @param {unknown} v */
const mySubscription = (v) => {
  const b = obj(v);
  return {
    now: str(b['now']), userId: str(b['userId']), status: oneOf(SUBSCRIPTION_STATUSES)(b['status']),
    subscription: nullable((/** @type {unknown} */ x) => {
      const s = obj(x);
      return { endsAt: str(s['endsAt']), suspendedAt: nullable(str)(s['suspendedAt']), suspendReason: nullable(str)(s['suspendReason']) };
    })(b['subscription']),
    plans: list((/** @type {unknown} */ x) => {
      const p = obj(x);
      return { code: oneOf(PLAN_CODES)(p['code']), days: count(p['days']), priceSantim: count(p['priceSantim']) };
    })(b['plans']),
    payments: list(myPayment)(b['payments']),
  };
};
// B3d: a Physical operator account as the main admin sees it (GET /operators/accounts), and the answer of a creation or a password
// reset. The temporary password is copied out once for the caller and never kept here.
/** @param {unknown} v */
export const operatorAccount = (v) => {
  const a = obj(v);
  return {
    userId: str(a['userId']), username: str(a['username']), fullName: str(a['fullName']), phone: str(a['phone']), location: str(a['location']),
    mustChangePassword: bool(a['mustChangePassword']), version: count(a['version']), createdAt: str(a['createdAt']), createdBy: str(a['createdBy']),
    onAllowlist: bool(a['onAllowlist']), suspended: bool(a['suspended']),
  };
};
/** @param {unknown} v */
const issuedPassword = (v) => {
  const b = obj(v);
  const a = obj(b['account']);
  const temporaryPassword = str(b['temporaryPassword']);
  if (temporaryPassword === '') bad('temporaryPassword');
  return {
    account: { userId: str(a['userId']), username: str(a['username']), fullName: str(a['fullName']), phone: str(a['phone']), location: str(a['location']), mustChangePassword: bool(a['mustChangePassword']), version: count(a['version']) },
    temporaryPassword,
  };
};

/** A plan code for a path: one of the three plans. @param {unknown} v */
function planSegment(v) {
  if (typeof v !== 'string' || !PLAN_CODES.includes(v)) throw new ApiError(0, 'invalid_input', 'planCode is not a plan');
  return v;
}

/** @param {string} key @returns {(v: unknown) => true} */
const flag = (key) => (v) => (obj(v)[key] === true ? true : bad(key));

// ---- the client ------------------------------------------------------------------------------------------------------------

/** @param {string | null} header */
function retryAfterMs(header) {
  return header !== null && /^[0-9]{1,5}$/.test(header.trim()) ? Number(header.trim()) * 1000 : 0;
}

/** @param {number} status */
function codeForStatus(status) {
  if (status === 400) return 'invalid_input';
  if (status === 403) return 'forbidden';
  if (status === 404) return 'not_found';
  if (status === 409) return 'conflict';
  if (status === 413) return 'too_large';
  if (status === 429) return 'rate_limited';
  if (status === 503) return 'unavailable';
  return status >= 500 ? 'server_error' : 'http_error';
}

/** Only the documented, non-secret extras: field and reason words, refused positions, already registered numbers. @param {Record<string, unknown>} b */
function errorDetails(b) {
  /** @type {Record<string, unknown>} */ const d = {};
  for (const k of ['field', 'reason']) if (typeof b[k] === 'string' && SAFE_WORD.test(/** @type {string} */ (b[k]))) d[k] = b[k];
  const inv = b['invalid'];
  if (Array.isArray(inv) && inv.length <= 1000) {
    const items = inv.filter((i) => typeof i === 'object' && i !== null && Number.isSafeInteger(i.index) && typeof i.reason === 'string' && SAFE_WORD.test(i.reason));
    if (items.length === inv.length) d['invalid'] = items.map((i) => ({ index: i.index, reason: i.reason }));
  }
  const nums = b['numbers'];
  if (Array.isArray(nums) && nums.length <= 1000 && nums.every((n) => Number.isSafeInteger(n))) d['numbers'] = [...nums];
  return Object.freeze(d);
}

/** A deck id for a path: a whole number from 1. @param {unknown} v */
function deckSegment(v) {
  if (!Number.isSafeInteger(v) || /** @type {number} */ (v) < 1) throw new ApiError(0, 'invalid_input', 'deckId is not a valid deck id');
  return String(v);
}

/** @param {unknown} v @param {string} name */
function idSegment(v, name) {
  if (typeof v !== 'string' || !ID.test(v)) throw new ApiError(0, 'invalid_input', `${name} is not a valid id`);
  return encodeURIComponent(v);
}

/**
 * @typedef {import('./session.js').SessionSnapshot} SessionSnapshot
 * @typedef {{ snapshot(): SessionSnapshot | null, isCurrent(epoch: number): boolean, expired(message: string, epoch: number): void }} SessionPort
 * @typedef {{ signal?: AbortSignal }} CallOptions
 */

/**
 * @param {{ baseUrl: string, session: SessionPort, fetchImpl?: typeof fetch, timeoutMs?: number }} opts
 */
export function createApi(opts) {
  const fetchImpl = opts.fetchImpl ?? ((input, init) => fetch(input, init));
  const timeoutMs = opts.timeoutMs ?? DEFAULT_TIMEOUT_MS;

  /**
   * @template T
   * @param {'GET' | 'POST' | 'PATCH'} method
   * @param {string} path  starts with /, built only by the wrappers below
   * @param {{ body?: Record<string, unknown>, check: (v: unknown) => T, empty?: boolean } & CallOptions} spec
   * @returns {Promise<T>}
   */
  async function call(method, path, spec) {
    const snap = opts.session.snapshot();
    if (snap === null) throw new ApiError(0, 'no_session', 'Not signed in.');
    const timeout = AbortSignal.timeout(timeoutMs);
    const signal = AbortSignal.any([snap.signal, timeout, ...(spec.signal ? [spec.signal] : [])]);
    /** @type {Record<string, string>} */
    const headers = { Authorization: `Bearer ${snap.token}`, Accept: 'application/json' };
    if (spec.body !== undefined) headers['Content-Type'] = 'application/json';
    const stale = () => !opts.session.isCurrent(snap.epoch);
    const aborted = () => {
      if (snap.signal.aborted || stale()) return new ApiError(0, 'stale_session', 'The session changed; this answer was dropped.');
      if (timeout.aborted) return new ApiError(0, 'timeout', 'The server did not answer in time.');
      return new ApiError(0, 'cancelled', 'The request was cancelled.');
    };
    /** @type {Response} */ let res;
    try {
      res = await fetchImpl(opts.baseUrl + path, {
        method,
        headers,
        ...(spec.body !== undefined ? { body: JSON.stringify(spec.body) } : {}),
        credentials: 'omit',
        cache: 'no-store',
        redirect: 'error',
        referrerPolicy: 'no-referrer',
        signal,
      });
    } catch {
      if (signal.aborted) throw aborted();
      throw new ApiError(0, 'network', 'The server cannot be reached.');
    }
    /** @type {unknown} */ let body = null;
    let parsed = false;
    try {
      if ((res.headers.get('content-type') ?? '').toLowerCase().startsWith('application/json')) {
        body = await res.json();
        parsed = true;
      } else {
        void res.body?.cancel().catch(() => undefined); // not read; never waited for (a cancel can wait on the other side)
      }
    } catch {
      if (signal.aborted) throw aborted();
      parsed = false;
    }
    if (stale()) throw aborted(); // signed out, expired or another account while this request ran: never reaches the page
    const b = parsed && typeof body === 'object' && body !== null && !Array.isArray(body) ? /** @type {Record<string, unknown>} */ (body) : null;

    if (res.status === 401) {
      const message = safeMessage(b?.['error'], 'The session ended.');
      opts.session.expired(message, snap.epoch);
      throw new ApiError(401, 'session_ended', message);
    }
    if (res.status === 403 && typeof b?.['code'] === 'string' && SESSION_ENDING_403.includes(/** @type {string} */ (b['code']))) {
      const message = safeMessage(b['error'], 'The session ended.');
      opts.session.expired(message, snap.epoch);
      throw new ApiError(403, 'session_ended', message);
    }
    if (res.status < 200 || res.status > 299) {
      const code = typeof b?.['code'] === 'string' && CODE.test(/** @type {string} */ (b['code'])) ? /** @type {string} */ (b['code']) : codeForStatus(res.status);
      const fallback = res.status >= 500 ? 'Server problem. Try again.' : `The server refused the request (${res.status}).`;
      throw new ApiError(res.status, code, safeMessage(b?.['error'], fallback), { details: b === null ? {} : errorDetails(b), retryAfterMs: retryAfterMs(res.headers.get('retry-after')) });
    }
    if (spec.empty) {
      if (res.status !== 204) throw new ApiError(res.status, 'bad_response', 'The server sent an unexpected answer.');
      return spec.check(null);
    }
    if (b === null) throw new ApiError(res.status, 'bad_response', 'The server sent an answer the dashboard cannot read.');
    try {
      return spec.check(b);
    } catch (err) {
      if (err instanceof Shape) throw new ApiError(res.status, 'bad_response', 'The server sent an answer the dashboard cannot read.');
      throw err;
    }
  }

  const get = /** @template T @param {string} path @param {(v: unknown) => T} check @param {CallOptions} [o] */ (path, check, o = {}) => call('GET', path, { check, ...o });
  const post = /** @template T @param {string} path @param {Record<string, unknown> | undefined} body @param {(v: unknown) => T} check @param {CallOptions} [o] */ (path, body, check, o = {}) =>
    call('POST', path, { ...(body !== undefined ? { body } : {}), check, ...o });
  const roundOf = /** @param {unknown} v */ (v) => round(obj(v)['round']);

  return {
    // identity and PIN
    session: (/** @type {CallOptions} */ o) => get('/session', sessionInfo, o),
    logout: (/** @type {CallOptions} */ o = {}) => call('POST', '/logout', { check: () => true, empty: true, ...o }),
    pinStatus: (/** @type {CallOptions} */ o) => get('/pin', (v) => ({ set: bool(obj(v)['set']) }), o),
    setPin: (/** @type {string} */ newPin, /** @type {CallOptions} */ o) => post('/pin', { newPin }, flag('set'), o),
    changePin: (/** @type {string} */ currentPin, /** @type {string} */ newPin, /** @type {CallOptions} */ o) => post('/pin/change', { currentPin, newPin }, flag('changed'), o),
    // B3d: the signed-in Physical operator's own password. The three passwords go in the body only. The answer's token replaces
    // the current one (the caller hands it to session.replaceToken); it is never kept here.
    changePassword: (/** @type {string} */ currentPassword, /** @type {string} */ newPassword, /** @type {string} */ confirmPassword, /** @type {CallOptions} */ o) =>
      post('/auth/password', { currentPassword, newPassword, confirmPassword }, (v) => {
        const b = obj(v);
        const a = obj(b['account']);
        return { token: str(b['token']), account: { username: str(a['username']), mustChangePassword: bool(a['mustChangePassword']) } };
      }, o),

    // settings and the operator allowlist (main admin; the backend decides)
    settings: (/** @type {CallOptions} */ o) => get('/settings', (v) => list(setting)(obj(v)['settings']), o),
    changeSetting: (/** @type {string} */ key, /** @type {number} */ value, /** @type {number} */ expectedVersion, /** @type {string} */ pin, /** @type {CallOptions} */ o = {}) =>
      call('PATCH', `/settings/${idSegment(key, 'key')}`, { body: { value, expectedVersion, pin }, check: (v) => setting(obj(v)['setting']), ...o }),
    operators: (/** @type {CallOptions} */ o) =>
      get('/operators', (v) => list((x) => { const r = obj(x); return { userId: str(r['userId']), addedBy: str(r['addedBy']), addedAt: str(r['addedAt']) }; })(obj(v)['operators']), o),
    addOperator: (/** @type {string} */ userId, /** @type {string} */ pin, /** @type {CallOptions} */ o) => post('/operators', { userId, pin }, flag('added'), o),
    removeOperator: (/** @type {string} */ userId, /** @type {string} */ pin, /** @type {CallOptions} */ o) => post(`/operators/${idSegment(userId, 'userId')}/remove`, { pin }, flag('removed'), o),
    resetOperatorPin: (/** @type {string} */ userId, /** @type {string} */ pin, /** @type {CallOptions} */ o) => post(`/operators/${idSegment(userId, 'userId')}/pin-reset`, { pin }, flag('reset'), o),
    // B3d: Physical operator accounts (main admin; the backend decides). Reading needs no PIN; a creation and a password reset need
    // it, and answer the account with a temporary password that the caller shows once.
    operatorAccounts: (/** @type {CallOptions} */ o) => get('/operators/accounts', (v) => list(operatorAccount)(obj(v)['accounts']), o),
    createOperatorAccount: (/** @type {{ username: string, fullName: string, phone: string, location: string }} */ a, /** @type {string} */ pin, /** @type {CallOptions} */ o) =>
      post('/operators/accounts', { username: a.username, fullName: a.fullName, phone: a.phone, location: a.location, pin }, issuedPassword, o),
    resetOperatorPassword: (/** @type {string} */ userId, /** @type {string} */ pin, /** @type {CallOptions} */ o) =>
      post(`/operators/${idSegment(userId, 'userId')}/password-reset`, { pin }, issuedPassword, o),

    // operator subscriptions (main admin; the backend decides). Reading needs no PIN; every change needs it, and expectedVersion
    // is the version shown, so a change made meanwhile is refused (version_conflict) rather than overwritten.
    subscriptions: (/** @type {CallOptions} */ o) => get('/subscriptions', subscriptionOverview, o),
    subscriptionHistory: (/** @type {number | undefined} */ limit, /** @type {CallOptions} */ o) => {
      if (limit !== undefined && !(Number.isInteger(limit) && limit >= 1 && limit <= 500)) throw new ApiError(0, 'invalid_input', 'limit must be a whole number from 1 to 500');
      return get(limit === undefined ? '/subscriptions/history' : `/subscriptions/history?limit=${limit}`, (v) => list(historyRecord)(obj(v)['records']), o);
    },
    changePlan: (/** @type {string} */ code, /** @type {{ priceSantim: number, active: boolean, expectedVersion: number }} */ c, /** @type {string} */ pin, /** @type {CallOptions} */ o = {}) =>
      call('PATCH', `/subscriptions/plans/${planSegment(code)}`, { body: { priceSantim: c.priceSantim, active: c.active, expectedVersion: c.expectedVersion, pin }, check: (v) => plan(obj(v)['plan']), ...o }),
    // B2: turns subscription enforcement on or off (main admin, subscription.gate.change, the PIN). Only true or false is sent.
    setSubscriptionGate: (/** @type {boolean} */ enabled, /** @type {number} */ expectedVersion, /** @type {string} */ pin, /** @type {CallOptions} */ o = {}) => {
      if (typeof enabled !== 'boolean') throw new ApiError(0, 'invalid_input', 'enabled must be true or false');
      return call('PATCH', '/subscriptions/gate', { body: { enabled, expectedVersion, pin }, check: (v) => ({ gate: subscriptionGate(obj(v)['gate']) }), ...o });
    },
    approvePayment: (/** @type {string} */ id, /** @type {string} */ reason, /** @type {number} */ expectedVersion, /** @type {string} */ pin, /** @type {CallOptions} */ o) =>
      post(`/subscriptions/payments/${idSegment(id, 'paymentId')}/approve`, { reason, expectedVersion, pin }, (v) => { const b = obj(v); return { payment: payment(b['payment']), subscription: subscription(b['subscription']) }; }, o),
    rejectPayment: (/** @type {string} */ id, /** @type {string} */ reason, /** @type {number} */ expectedVersion, /** @type {string} */ pin, /** @type {CallOptions} */ o) =>
      post(`/subscriptions/payments/${idSegment(id, 'paymentId')}/reject`, { reason, expectedVersion, pin }, (v) => ({ payment: payment(obj(v)['payment']) }), o),
    suspendSubscription: (/** @type {string} */ userId, /** @type {string} */ reason, /** @type {number} */ expectedVersion, /** @type {string} */ pin, /** @type {CallOptions} */ o) =>
      post(`/subscriptions/operators/${idSegment(userId, 'userId')}/suspend`, { reason, expectedVersion, pin }, (v) => ({ subscription: subscription(obj(v)['subscription']) }), o),
    reinstateSubscription: (/** @type {string} */ userId, /** @type {string} */ reason, /** @type {number} */ expectedVersion, /** @type {string} */ pin, /** @type {CallOptions} */ o) =>
      post(`/subscriptions/operators/${idSegment(userId, 'userId')}/reinstate`, { reason, expectedVersion, pin }, (v) => ({ subscription: subscription(obj(v)['subscription']) }), o),
    // the operator's own subscription (operators only; the backend decides). No PIN, and no operator id is ever sent: the backend
    // takes the operator from the session. priceSantim is the plan price shown, so a price changed meanwhile is refused.
    mySubscription: (/** @type {CallOptions} */ o) => get('/subscriptions/mine', mySubscription, o),
    submitPayment: (/** @type {{ plan: string, provider: 'telebirr' | 'cash', transactionId: string | null, priceSantim: number }} */ r, /** @type {CallOptions} */ o) =>
      post('/subscriptions/payments', { plan: r.plan, provider: r.provider, priceSantim: r.priceSantim, ...(r.transactionId === null ? {} : { transactionId: r.transactionId }) },
        (v) => { const b = obj(v); return { payment: myPayment(b['payment']), expired: nullable(myPayment)(b['expired']) }; }, o),

    // overview and rounds
    overview: (/** @type {CallOptions} */ o) => get('/dashboard', overview, o),
    rounds: (/** @type {number | undefined} */ limit, /** @type {CallOptions} */ o) => {
      if (limit !== undefined && !(Number.isInteger(limit) && limit >= 0 && limit <= 9999)) throw new ApiError(0, 'invalid_input', 'limit must be a whole number');
      return get(limit === undefined ? '/rounds' : `/rounds?limit=${limit}`, (v) => list(round)(obj(v)['rounds']), o);
    },
    liveRound: (/** @type {CallOptions} */ o) => get('/rounds/live', (v) => nullable(round)(obj(v)['round']), o),
    round: (/** @type {string} */ id, /** @type {CallOptions} */ o) => get(`/rounds/${idSegment(id, 'roundId')}`, roundOf, o),
    createRound: (/** @type {string} */ drawMode, /** @type {CallOptions} */ o) => post('/rounds', { drawMode }, roundOf, o),
    startRound: (/** @type {string} */ id, /** @type {CallOptions} */ o) => post(`/rounds/${idSegment(id, 'roundId')}/start`, undefined, roundOf, o),
    pauseRound: (/** @type {string} */ id, /** @type {CallOptions} */ o) => post(`/rounds/${idSegment(id, 'roundId')}/pause`, undefined, roundOf, o),
    resumeRound: (/** @type {string} */ id, /** @type {CallOptions} */ o) => post(`/rounds/${idSegment(id, 'roundId')}/resume`, undefined, roundOf, o),
    cancelRound: (/** @type {string} */ id, /** @type {string} */ reason, /** @type {string} */ pin, /** @type {CallOptions} */ o) => post(`/rounds/${idSegment(id, 'roundId')}/cancel`, { reason, pin }, roundOf, o),

    // winning patterns (P5-C). Reading: every dashboard role. `previous` (the latest earlier round's selection, a starting point for
    // the editor) is in the answer of a main admin only; it is copied only when the answer has the key. Saving: main admin, fresh
    // check and PIN (the backend decides); clientRequestId makes a repeat safe: the same id answers with the same revision.
    patterns: (/** @type {CallOptions} */ o) => get('/patterns', (v) => list(patternDef)(obj(v)['patterns']), o),
    roundPatterns: (/** @type {string} */ id, /** @type {CallOptions} */ o) =>
      get(`/rounds/${idSegment(id, 'roundId')}/patterns`, (v) => {
        const b = obj(v);
        if (b['previous'] === undefined) return { selection: selection(b) };
        return { selection: selection(b), previous: nullable((x) => { const p = obj(x); return { roundNumber: int(p['roundNumber']), patterns: list(oneOf(PATTERN_IDS))(p['patterns']) }; })(b['previous']) };
      }, o),
    savePatterns: (/** @type {string} */ id, /** @type {{ patterns: readonly string[], expectedRevision: number, clientRequestId: string }} */ s, /** @type {string} */ pin, /** @type {CallOptions} */ o) =>
      post(`/rounds/${idSegment(id, 'roundId')}/patterns`, { patterns: [...s.patterns], expectedRevision: s.expectedRevision, clientRequestId: s.clientRequestId, pin }, (v) => ({ replayed: bool(obj(v)['replayed']), selection: selection(v) }), o),

    // draws
    draws: (/** @type {string} */ id, /** @type {CallOptions} */ o) =>
      get(`/rounds/${idSegment(id, 'roundId')}/draws`, (v) => { const b = obj(v); return { roundId: str(b['roundId']), drawCount: count(b['drawCount']), draws: list(draw)(b['draws']) }; }, o),
    drawNext: (/** @type {string} */ id, /** @type {number} */ expectedDrawCount, /** @type {CallOptions} */ o) => post(`/rounds/${idSegment(id, 'roundId')}/draws`, { expectedDrawCount }, drawResult, o),
    // P5-D: the ball entered twice; the backend compares the two (422 keyed_mismatch) and requires both.
    drawKeyed: (/** @type {string} */ id, /** @type {number} */ expectedDrawCount, /** @type {unknown} */ ballNumber, /** @type {unknown} */ ballConfirm, /** @type {CallOptions} */ o) =>
      post(`/rounds/${idSegment(id, 'roundId')}/draws/keyed`, { expectedDrawCount, ball: ballNumber, ballConfirm }, drawResult, o),

    // automatic drawing (P5-E). The heartbeat has no body at all (the backend refuses one byte); it keeps an auto round drawing
    // and answers the scheduler state. roundStatus is GET /rounds/:id with its autoDraw block (null for a manual round).
    autoHeartbeat: (/** @type {string} */ id, /** @type {CallOptions} */ o) =>
      post(`/rounds/${idSegment(id, 'roundId')}/auto/heartbeat`, undefined, (v) => ({ autoDraw: autoDrawBlock(obj(v)['autoDraw']) }), o),
    roundStatus: (/** @type {string} */ id, /** @type {CallOptions} */ o) =>
      get(`/rounds/${idSegment(id, 'roundId')}`, (v) => { const b = obj(v); return { round: round(b['round']), autoDraw: nullable(autoDrawBlock)(b['autoDraw']) }; }, o),

    // cartelas and sales
    cartelas: (/** @type {CallOptions} */ o) => get('/cartelas', (v) => { const b = obj(v); return { count: count(b['count']), cartelas: list(cartela)(b['cartelas']) }; }, o),
    cartela: (/** @type {string | number} */ numberOrCode, /** @type {CallOptions} */ o) => {
      const key = String(numberOrCode).trim();
      if (!/^([0-9]{1,4}|[A-Za-z]{2}-[0-9]{3}-[0-9])$/.test(key)) throw new ApiError(0, 'invalid_input', 'Enter a cartela number or a printed code.');
      return get(`/cartelas/${encodeURIComponent(key)}`, (v) => cartela(obj(v)['cartela']), o);
    },
    registerCartelas: (/** @type {string} */ listText, /** @type {CallOptions} */ o) =>
      post('/cartelas', { list: listText }, (v) => { const b = obj(v); return { numbers: list(int)(b['numbers']), codes: list(str)(b['codes']) }; }, o),

    // card decks (P5-B1). Listing: every role that may view cartelas. Create and activate: main admin, fresh check and PIN (the
    // backend decides). clientRequestId makes a repeat safe: the same id answers with the same deck and writes nothing new.
    decks: (/** @type {CallOptions} */ o) =>
      get('/decks', (v) => { const b = obj(v); return { activeDeckId: nullable(deckId)(b['activeDeckId']), decks: list(deck)(b['decks']) }; }, o),
    createDeck: (/** @type {string} */ clientRequestId, /** @type {string} */ pin, /** @type {CallOptions} */ o) =>
      post('/decks', { clientRequestId, pin }, (v) => { const b = obj(v); return { replayed: bool(b['replayed']), deck: deck(b['deck']) }; }, o),
    activateDeck: (/** @type {number} */ id, /** @type {string} */ clientRequestId, /** @type {string} */ pin, /** @type {CallOptions} */ o) =>
      post(`/decks/${deckSegment(id)}/activate`, { clientRequestId, pin }, (v) => {
        const b = obj(v);
        return { replayed: bool(b['replayed']), deck: deck(b['deck']), previousDeckId: nullable(deckId)(b['previousDeckId']) };
      }, o),
    sales: (/** @type {string} */ id, /** @type {CallOptions} */ o) =>
      get(`/rounds/${idSegment(id, 'roundId')}/sales`, (v) => { const b = obj(v); return { roundId: str(b['roundId']), saleCount: count(b['saleCount']), playerCount: count(b['playerCount']), sales: list(sale)(b['sales']) }; }, o),
    // claims (W1e; the check is W1d's route). Operators and main admins, no PIN (the backend decides). Only the cartela and the
    // clientRequestId are sent: the result is the server's own. A repeat of the same clientRequestId answers the original check;
    // the same cartela at the same draw count answers with the original check too (duplicate: true).
    claimBoard: (/** @type {string} */ id, /** @type {CallOptions} */ o) => get(`/rounds/${idSegment(id, 'roundId')}/claims`, claimBoard, o),
    // WIN CHECK (owner approval 2026-12-09): a read under claim.check. It changes nothing; the answer is the server's own.
    winCheck: (/** @type {string} */ id, /** @type {CallOptions} */ o) => get(`/rounds/${idSegment(id, 'roundId')}/win-check`, winCheckView, o),
    checkClaim: (/** @type {string} */ id, /** @type {{ cartela: string | number, clientRequestId: string }} */ c, /** @type {CallOptions} */ o) =>
      post(`/rounds/${idSegment(id, 'roundId')}/claims`, { cartela: c.cartela, clientRequestId: c.clientRequestId }, (v) => {
        const b = obj(v);
        return { replayed: bool(b['replayed']), duplicate: bool(b['duplicate']), claim: claimCheck(b['claim']) };
      }, o),
    // W2: the main admin's decision on a detected win (win.declare: fresh check and PIN). Confirm sends one { cartela, fingerprint }
    // per candidate, as typed from the paper cards; reject sends the reason. The answer is read for the decision and the round only.
    confirmWin: (/** @type {string} */ id, /** @type {readonly { cartela: number, fingerprint: string }[]} */ cards, /** @type {string} */ pin, /** @type {CallOptions} */ o) =>
      post(`/rounds/${idSegment(id, 'roundId')}/win/confirm`, { cards: cards.map((c) => ({ cartela: c.cartela, fingerprint: c.fingerprint })), pin }, winDecision, o),
    rejectWin: (/** @type {string} */ id, /** @type {string} */ reason, /** @type {string} */ pin, /** @type {CallOptions} */ o) =>
      post(`/rounds/${idSegment(id, 'roundId')}/win/reject`, { reason, pin }, winDecision, o),
    // P5-H: the Money tab (payment.record, main admin: fresh check; the recordings with the PIN) and the close (round.close). A
    // recording sends only its clientRequestId and the PIN: the amount is the stored one.
    money: (/** @type {CallOptions} */ o) => get('/money', moneyOverview, o),
    payPayout: (/** @type {string} */ id, /** @type {string} */ clientRequestId, /** @type {string} */ pin, /** @type {CallOptions} */ o) =>
      post(`/payouts/${idSegment(id, 'payoutId')}/paid`, { clientRequestId, pin }, paymentResult, o),
    payRefund: (/** @type {string} */ id, /** @type {string} */ clientRequestId, /** @type {string} */ pin, /** @type {CallOptions} */ o) =>
      post(`/refunds/${idSegment(id, 'refundId')}/paid`, { clientRequestId, pin }, paymentResult, o),
    closeRound: (/** @type {string} */ id, /** @type {string} */ pin, /** @type {CallOptions} */ o) =>
      post(`/rounds/${idSegment(id, 'roundId')}/close`, { pin }, closeResult, o),
    // P5-J (owner decision D4): the record of an ended round, read only. The winners and the money as the backend keeps them, the
    // payment records with when they were paid (main admin), the ball order once the round ended, and the integrity checks (main admin).
    roundWin: (/** @type {string} */ id, /** @type {CallOptions} */ o) => get(`/rounds/${idSegment(id, 'roundId')}/win`, winView, o),
    roundPayments: (/** @type {string} */ id, /** @type {CallOptions} */ o) => get(`/rounds/${idSegment(id, 'roundId')}/payments`, roundPaymentsView, o),
    reveal: (/** @type {string} */ id, /** @type {CallOptions} */ o) => get(`/rounds/${idSegment(id, 'roundId')}/reveal`, revealView, o),
    integrity: (/** @type {CallOptions} */ o) => get('/integrity', integrityView, o),
    sell: (/** @type {string} */ id, /** @type {{ cartela: string | number, playerLabel: string, clientRequestId: string }} */ s, /** @type {CallOptions} */ o) =>
      post(`/rounds/${idSegment(id, 'roundId')}/sales`, { cartela: s.cartela, playerLabel: s.playerLabel, clientRequestId: s.clientRequestId }, (v) => {
        const b = obj(v);
        if (b['replayed'] === true) return { replayed: true, sale: sale(b['sale']), newPlayer: false, playerCount: null };
        if (b['replayed'] !== false) bad('replayed');
        return { replayed: false, sale: sale(b['sale']), newPlayer: bool(b['newPlayer']), playerCount: count(b['playerCount']) };
      }, o),
  };
}

// The exact backend routes the wrappers above may reach (method and path pattern). test/api.test.js checks that every wrapper
// uses one of these and that each one is in the audited list; the static page test of S3b checks no other module sends requests.
export const ROUTES = Object.freeze([
  'GET /session', 'POST /logout', 'GET /pin', 'POST /pin', 'POST /pin/change', 'POST /auth/password',
  'GET /settings', 'PATCH /settings/:key', 'GET /operators', 'POST /operators', 'POST /operators/:userId/remove', 'POST /operators/:userId/pin-reset',
  'GET /operators/accounts', 'POST /operators/accounts', 'POST /operators/:userId/password-reset',
  'GET /dashboard', 'GET /rounds', 'GET /rounds/live', 'GET /rounds/:roundId', 'POST /rounds',
  'POST /rounds/:roundId/start', 'POST /rounds/:roundId/pause', 'POST /rounds/:roundId/resume', 'POST /rounds/:roundId/cancel',
  'GET /patterns', 'GET /rounds/:roundId/patterns', 'POST /rounds/:roundId/patterns',
  'GET /rounds/:roundId/draws', 'POST /rounds/:roundId/draws', 'POST /rounds/:roundId/draws/keyed', 'POST /rounds/:roundId/auto/heartbeat',
  'GET /cartelas', 'GET /cartelas/:cartela', 'POST /cartelas', 'GET /rounds/:roundId/sales', 'POST /rounds/:roundId/sales',
  'GET /rounds/:roundId/claims', 'POST /rounds/:roundId/claims', // W1e
  'GET /rounds/:roundId/win-check', // WIN CHECK: a read
  'POST /rounds/:roundId/win/confirm', 'POST /rounds/:roundId/win/reject', // W2
  'GET /money', 'POST /payouts/:payoutId/paid', 'POST /refunds/:refundId/paid', 'POST /rounds/:roundId/close', // P5-H
  'GET /rounds/:roundId/win', 'GET /rounds/:roundId/payments', 'GET /rounds/:roundId/reveal', 'GET /integrity', // P5-J: reads only
  'GET /decks', 'POST /decks', 'POST /decks/:deckId/activate',
  'GET /subscriptions', 'GET /subscriptions/history', 'PATCH /subscriptions/plans/:planCode', 'PATCH /subscriptions/gate', 'POST /subscriptions/payments/:paymentId/approve',
  'POST /subscriptions/payments/:paymentId/reject', 'POST /subscriptions/operators/:userId/suspend', 'POST /subscriptions/operators/:userId/reinstate',
  'GET /subscriptions/mine', 'POST /subscriptions/payments',
]);
