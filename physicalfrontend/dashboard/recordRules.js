// @ts-check
// The record of an ended round (P5-J, owner decision D4): pure rules, no DOM, no request. Shown inside the round history's details
// (historyView.js) for a round that is won, settled or cancelled, manual-keyed rounds included.
//   winners     GET /rounds/:id/win (dashboard.view): the decision, each confirmed cartela with its winning patterns, the reason of a
//               rejection. Cartela numbers and patterns only: never a player name (owner decision D1).
//   money       the settlement and every payout and refund with its status (GET /rounds/:id/win); for the main admin also when each
//               was paid (GET /rounds/:id/payments, payment.record).
//   reconcile   in the application (owner decision D2: no database view): the settlement split adds up, each payout is the
//               per-winner share, the payouts and the operator's final share make the pool, each refund is the ticket price, and
//               what is still to pay. Each check is said with its figures; a failed check is shown, never hidden.
//   reveal      GET /rounds/:id/reveal (draw.history.view): the ball order and salt of an ended server-drawn round, with the server's
//               two checks (the order and salt give the published commitment; the drawn balls are the first balls of the order).
//   integrity   GET /integrity (audit.view, main admin): the audit chain and every round's history, checked when asked.

import { ballLetter } from './roundActions.js';
import { formatEtb } from './rules.js';

/** @typedef {import('./store.js').DashboardState} DashboardState */
/** @typedef {ReturnType<typeof import('./api.js').createApi>} Api */
/** @typedef {Awaited<ReturnType<Api['roundWin']>>} WinView */
/** @typedef {Awaited<ReturnType<Api['roundPayments']>>} RoundPayments */
/** @typedef {Awaited<ReturnType<Api['reveal']>>} RevealView */
/** @typedef {Awaited<ReturnType<Api['integrity']>>} IntegrityView */
/** @typedef {{ id: string, state: string, drawMode: string, priceSantim: number }} RecordRound */
/** @typedef {{ label: string, ok: boolean, text: string }} Check */

export const ENDED_STATES = Object.freeze(['won', 'settled', 'cancelled']);

/** @param {DashboardState} s @param {string} action */
const may = (s, action) => s.sessionStatus === 'signed_in' && s.sessionInfo !== null && s.sessionInfo.actions.includes(action);

/** Has the round ended (won, settled or cancelled)? @param {{ state: string }} r */
export const isEnded = (r) => ENDED_STATES.includes(r.state);
/** May this account read the winners and the money of a round? (GET /rounds/:id/win) @param {DashboardState} s */
export const maySeeWinners = (s) => may(s, 'dashboard.view');
/** May this account read when each payment was paid? (GET /rounds/:id/payments, main admin) @param {DashboardState} s */
export const maySeePaymentTimes = (s) => may(s, 'payment.record');
/** May this account read the ball order of an ended round? (GET /rounds/:id/reveal) @param {DashboardState} s */
export const maySeeReveal = (s) => may(s, 'draw.history.view');
/** May this account run the integrity checks? (GET /integrity, main admin) @param {DashboardState} s */
export const mayCheckIntegrity = (s) => may(s, 'audit.view');
/** Did the server draw this round from a committed order? A manual-keyed round was read from the ball machine. @param {{ drawMode: string }} r */
export const hasServerOrder = (r) => r.drawMode !== 'manual-keyed';

/** @param {readonly number[]} xs */
const sum = (xs) => xs.reduce((a, b) => a + b, 0);
/** "1 payout", "2 payouts". @param {number} k @param {string} word */
const n = (k, word) => `${k} ${word}${k === 1 ? '' : 's'}`;

/** @param {WinView['decision']} d @param {string} state */
export function decisionText(d, state) {
  if (d === 'confirmed') return 'BINGO confirmed by the main admin.';
  if (d === 'rejected') return 'BINGO rejected by the main admin: the round was cancelled and its sales refunded.';
  if (d === 'pending') return 'A BINGO is waiting for the main admin.';
  return state === 'cancelled' ? 'No winner: the round was cancelled.' : 'No winner.';
}

/** One line per confirmed winning cartela: its number and winning patterns. Never a player. @param {WinView} w */
export function winnerLines(w) {
  return w.wins.map((x) => `Cartela ${x.cartelaNumber}: ${x.patterns.length === 0 ? 'no pattern recorded' : x.patterns.join(', ')}`);
}

/**
 * The settlement and its payouts and refunds, checked in the application (owner decision D2). Each check says its figures.
 * @param {RecordRound} round @param {WinView} w
 * @returns {Check[]}
 */
export function reconcile(round, w) {
  /** @type {Check[]} */
  const checks = [];
  const s = w.settlement;
  if (s !== null) {
    checks.push({
      label: 'Split', ok: s.operatorBaseSantim + s.winnersPoolSantim === s.poolSantim,
      text: `Operator base ${formatEtb(s.operatorBaseSantim)} + winners pool ${formatEtb(s.winnersPoolSantim)} = pool ${formatEtb(s.poolSantim)}`,
    });
    checks.push({
      label: 'Winners pool', ok: s.perWinnerSantim * s.winnerCount + s.leftoverSantim === s.winnersPoolSantim,
      text: `${s.winnerCount} x ${formatEtb(s.perWinnerSantim)} + leftover ${formatEtb(s.leftoverSantim)} = ${formatEtb(s.winnersPoolSantim)}`,
    });
    checks.push({
      label: 'Operator final', ok: s.operatorBaseSantim + s.leftoverSantim === s.operatorFinalSantim,
      text: `Operator base ${formatEtb(s.operatorBaseSantim)} + leftover ${formatEtb(s.leftoverSantim)} = ${formatEtb(s.operatorFinalSantim)}`,
    });
    checks.push({
      label: 'Winners', ok: w.wins.length === s.winnerCount && w.payouts.length === s.winnerCount,
      text: `${n(w.wins.length, 'confirmed cartela')}, ${n(w.payouts.length, 'payout')}, settlement for ${s.winnerCount}`,
    });
    const wrong = w.payouts.filter((p) => p.amountSantim !== s.perWinnerSantim).length;
    checks.push({ label: 'Payout amounts', ok: wrong === 0, text: wrong === 0 ? `Each payout is ${formatEtb(s.perWinnerSantim)}` : `${n(wrong, 'payout')} differ from ${formatEtb(s.perWinnerSantim)}` });
    const paidOut = sum(w.payouts.map((p) => p.amountSantim));
    checks.push({
      label: 'Pool', ok: paidOut + s.operatorFinalSantim === s.poolSantim,
      text: `Payouts ${formatEtb(paidOut)} + operator final ${formatEtb(s.operatorFinalSantim)} = pool ${formatEtb(s.poolSantim)}`,
    });
  }
  if (w.refunds.length > 0) {
    const wrong = w.refunds.filter((r) => r.amountSantim !== round.priceSantim).length;
    checks.push({
      label: 'Refunds', ok: wrong === 0,
      text: `${n(w.refunds.length, 'refund')}, ${formatEtb(sum(w.refunds.map((r) => r.amountSantim)))}; ${wrong === 0 ? `each is the ticket price ${formatEtb(round.priceSantim)}` : `${wrong} differ from the ticket price ${formatEtb(round.priceSantim)}`}`,
    });
  }
  const pending = [...w.payouts, ...w.refunds].filter((p) => p.status === 'pending');
  // A settled round was closed with every payout paid (the close refuses otherwise): a pending payout there is a fault.
  const pendingPayouts = w.payouts.filter((p) => p.status === 'pending').length;
  checks.push({
    label: 'Outstanding', ok: !(round.state === 'settled' && pendingPayouts > 0),
    text: pending.length === 0 ? 'Nothing left to pay' : `${pending.length} still to pay: ${formatEtb(sum(pending.map((p) => p.amountSantim)))}`,
  });
  return checks;
}

/** @param {readonly Check[]} checks */
export const allOk = (checks) => checks.every((c) => c.ok);

/**
 * Each payout and refund: what, cartela, amount, status, and when it was paid when the main admin's record has it.
 * @param {WinView} w @param {RoundPayments | null} p
 * @returns {string[]}
 */
export function paymentLines(w, p) {
  /** @param {string} id */
  const paidAt = (id) => [...(p?.payouts ?? []), ...(p?.refunds ?? [])].find((r) => r.id === id)?.paidAt ?? null;
  /** @param {string} id @param {string} status */
  const status = (id, status) => {
    if (status !== 'paid') return 'pending';
    const at = paidAt(id);
    return at === null ? 'paid' : `paid ${at}`;
  };
  return [
    ...w.payouts.map((x) => `Payout: cartela ${x.cartelaNumber}, ${formatEtb(x.amountSantim)}, ${status(x.id, x.status)}`),
    ...w.refunds.map((x) => `Refund (${x.cause === 'win_rejected' ? 'BINGO rejected' : 'round cancelled'}): cartela ${x.cartelaNumber}, ${formatEtb(x.amountSantim)}, ${status(x.id, x.status)}`),
  ];
}

/** @param {readonly number[]} balls */
const balls = (balls) => balls.map((b) => `${ballLetter(b)}-${b}`).join(', ');

/** The reveal, said: the two checks first, then the order and the salt. @param {RevealView} r @returns {{ label: string, ok: boolean | null, text: string }[]} */
export function revealLines(r) {
  return [
    { label: 'Commitment', ok: r.commitmentValid, text: r.commitmentValid ? 'The order and salt give the commitment published at the start.' : 'The order and salt do NOT give the commitment published at the start.' },
    { label: 'Drawn balls', ok: r.drawnMatchOrder, text: r.drawnMatchOrder ? `The drawn balls (${r.drawn.length}) are the first balls of the order.` : 'The drawn balls do NOT follow the order.' },
    { label: 'Commitment published', ok: null, text: r.commitment },
    { label: 'Salt', ok: null, text: r.salt },
    { label: 'Ball order', ok: null, text: balls(r.order) },
  ];
}

/** The reason a round has no reveal, from the backend's code. @param {string} code */
export function noRevealText(code) {
  if (code === 'no_ball_order') return 'No server ball order: the balls were keyed from the ball machine, or the round ended before it started.';
  if (code === 'round_not_ended') return 'The ball order is shown only after the round ends.';
  return '';
}

/** The integrity checks, said. @param {IntegrityView} i @returns {{ label: string, ok: boolean, text: string }[]} */
export function integrityLines(i) {
  const lines = [
    i.audit.ok
      ? { label: 'Audit chain', ok: true, text: `${n(i.audit.records, 'record')} verified, last ${i.audit.lastSeq ?? 'none'}.` }
      : { label: 'Audit chain', ok: false, text: `Broken at record ${i.audit.seq ?? 'unknown'}: ${i.audit.reason}.` },
    i.rounds.damaged === null
      ? { label: 'Round histories', ok: true, text: `${n(i.rounds.checked, 'round')} checked, none damaged.` }
      : { label: 'Round histories', ok: false, text: `Round ${i.rounds.damaged.roundId} is damaged (${i.rounds.damaged.code}, ${i.rounds.damaged.at}).` },
  ];
  if (i.boot !== null) {
    lines.push({
      label: 'At start', ok: true,
      text: `${n(i.boot.auditRecords, 'audit record')}, ${n(i.boot.roundsValidated, 'round')} validated; ${i.boot.recovered.length === 0 ? 'no round recovered' : `recovered: ${i.boot.recovered.join(', ')}`}.`,
    });
  }
  return lines;
}
