// @ts-check
// The record of an ended round (P5-J, owner decision D4), inside the round history's details (historyView.js hosts the element).
// Built once and updated in place. Text only (dom.js). Read only: it sends nothing itself; its one button asks for the integrity
// checks (main admin). It shows:
//   winners     the decision and each confirmed cartela with its winning patterns; never a player name (owner decision D1).
//   money       the reconciliation checks (recordRules.js reconcile; a failed check is marked FAILED), then every payout and refund
//               with its status, and for the main admin when it was paid.
//   reveal      for a server-drawn round, the server's two checks, the published commitment, the salt and the ball order; for a
//               manual-keyed round, or one cancelled before its start, why there is none.
//   integrity   main admin only: Check integrity, then the audit chain, the round histories and what the server found at start.

import { el, setChildren } from './dom.js';
import { historyDetailOf } from './historyActions.js';
import { INTEGRITY_BUSY, RECORD_BUSY, recordStateOf } from './recordActions.js';
import {
  allOk, decisionText, hasServerOrder, integrityLines, mayCheckIntegrity, maySeeReveal, maySeeWinners, noRevealText, paymentLines,
  reconcile, revealLines, winnerLines,
} from './recordRules.js';

/** @typedef {import('./store.js').DashboardState} DashboardState */

/** @param {boolean | null} ok */
const mark = (ok) => (ok === null ? '' : ok ? 'OK: ' : 'FAILED: ');

/**
 * @param {Document} doc
 * @param {{ onCheckIntegrity: () => unknown }} h
 * @returns {{ element: HTMLElement, update: (s: DashboardState) => void }}
 */
export function buildRecordSection(doc, h) {
  const element = el(doc, 'section', { attrs: { 'aria-label': 'Round record', 'data-role': 'record' } });
  const integrityButton = /** @type {HTMLButtonElement} */ (el(doc, 'button', { attrs: { type: 'button', class: 'secondary', 'data-role': 'record-integrity-check' } }, 'Check integrity'));
  integrityButton.addEventListener('click', () => {
    if (!integrityButton.disabled) void h.onCheckIntegrity();
  });
  let key = '';

  /** @param {string} title @param {string} role @param {readonly (string | { text: string, ok: boolean | null })[]} lines */
  const block = (title, role, lines) => el(doc, 'div', { attrs: { 'data-role': role } }, el(doc, 'h4', {}, title),
    el(doc, 'ul', {}, lines.map((l) => typeof l === 'string'
      ? el(doc, 'li', {}, l)
      : el(doc, 'li', { attrs: l.ok === false ? { 'data-state': 'failed' } : l.ok === true ? { 'data-state': 'ok' } : {} }, `${mark(l.ok)}${l.text}`))));
  /** @param {string} role @param {string} text */
  const note = (role, text) => el(doc, 'p', { attrs: { class: 'note', 'data-role': role } }, text);

  /** @param {DashboardState} s */
  function update(s) {
    const r = recordStateOf(s);
    const open = historyDetailOf(s);
    const busy = s.busy[RECORD_BUSY] === true;
    const integrityBusy = s.busy[INTEGRITY_BUSY] === true;
    const k = JSON.stringify([r, open?.round ?? null, busy, integrityBusy, maySeeWinners(s), maySeeReveal(s), mayCheckIntegrity(s)]);
    if (k === key) return;
    key = k;
    /** @type {HTMLElement[]} */
    const parts = [];
    if (open !== null && r.roundId === open.round.id) {
      const round = open.round;
      if (!r.ended) {
        parts.push(note('record-not-ended', 'Winners, money and the ball order are shown once this round has ended.'));
      } else {
        if (!maySeeWinners(s)) parts.push(note('record-winners-none', 'This account may not see the winners and money.'));
        else if (r.errors.win !== null) parts.push(note('record-win-error', r.errors.win));
        else if (r.win === null) parts.push(note('record-win-loading', busy ? 'Loading the winners and money…' : 'The winners and money are not loaded.'));
        else {
          const winners = winnerLines(r.win);
          parts.push(block('Winners', 'record-winners', [decisionText(r.win.decision, round.state), ...winners, ...(r.win.reason === null ? [] : [`Reason: ${r.win.reason}`])]));
          const checks = reconcile(round, r.win);
          parts.push(block(allOk(checks) ? 'Reconciliation: all checks pass' : 'Reconciliation: a check FAILED', 'record-reconcile', checks.map((c) => ({ ok: c.ok, text: `${c.label}: ${c.text}` }))));
          const lines = paymentLines(r.win, r.payments);
          parts.push(block('Payouts and refunds', 'record-payments', lines.length === 0 ? ['No payout or refund.'] : lines));
          if (r.errors.payments !== null) parts.push(note('record-payments-error', r.errors.payments));
        }
        if (!hasServerOrder(round)) parts.push(note('record-reveal-none', 'No server ball order: the balls of this round were keyed from the ball machine.'));
        else if (!maySeeReveal(s)) parts.push(note('record-reveal-none', 'This account may not see the ball order.'));
        else if (r.noReveal !== null) parts.push(note('record-reveal-none', noRevealText(r.noReveal)));
        else if (r.errors.reveal !== null) parts.push(note('record-reveal-error', r.errors.reveal));
        else if (r.reveal === null) parts.push(note('record-reveal-loading', busy ? 'Loading the ball order…' : 'The ball order is not loaded.'));
        else parts.push(block('Ball order (revealed after the round ended)', 'record-reveal', revealLines(r.reveal).map((l) => ({ ok: l.ok, text: `${l.label}: ${l.text}` }))));
      }
    }
    if (mayCheckIntegrity(s)) {
      integrityButton.disabled = integrityBusy;
      integrityButton.textContent = integrityBusy ? 'Checking…' : 'Check integrity';
      parts.push(el(doc, 'div', { attrs: { 'data-role': 'record-integrity' } }, el(doc, 'h4', {}, 'Integrity'),
        note('record-integrity-intro', 'Checks the audit chain and every round history now. Read only.'), el(doc, 'div', { attrs: { class: 'header-controls' } }, integrityButton),
        r.integrityError !== null ? note('record-integrity-error', r.integrityError) : null,
        r.integrity === null ? null : el(doc, 'ul', { attrs: { 'data-role': 'record-integrity-result' } }, integrityLines(r.integrity).map((l) =>
          el(doc, 'li', { attrs: { 'data-state': l.ok ? 'ok' : 'failed' } }, `${mark(l.ok)}${l.label}: ${l.text}`))),
        r.integrity === null ? null : note('record-integrity-at', `Checked ${r.integrity.checkedAt}.`)));
    }
    setChildren(doc, element, parts);
  }

  return { element, update };
}
