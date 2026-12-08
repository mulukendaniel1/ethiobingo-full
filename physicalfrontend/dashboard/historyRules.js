// @ts-check
// Round history rules (Stage S3e-5): who sees the history, what the page shows of a round, and the filters. Pure functions; the
// backend decides every request again (routes/rounds.ts: GET /rounds needs dashboard.view, GET /rounds/:id/draws needs
// draw.history.view; permissions.ts gives both to an operator and to the main admin).
//   source   GET /rounds?limit=50, newest first (db/roundRepository.ts list: ORDER BY round_number DESC). The backend takes no
//            offset, cursor, status, date or search (http/request.ts limitParam reads ?limit= only), so there is no paging and
//            every filter here applies to the loaded rounds only; the section says so.
//   rounds   number, id, state, draw mode, when and by whom it was created ("You" for this account), started, ended or
//            cancelled, the ticket price, both shares, the player limit, the public order commitment and a cancel reason.
//            Never the version. No winner: the backend keeps no winner data and routes no winner declaration (routes/rounds.ts).
//   filters  a status (one backend state, or all), the creation date from and to (the venue's day: GET /dashboard
//            day.timeZone; UTC without it), and a search: a round number (digits, a # in front allowed) or part of a round id.

import { stateLabel } from './overviewView.js';
import { ballLetter } from './roundActions.js';
import { ROUND_STATES, drawModeLabel, formatEtb } from './rules.js';
import { bpToPercent, changedAt } from './settingsRules.js';
import { formatTimestamp } from './timeFormat.js';
import { idRef } from './components.js';

/** @typedef {import('./store.js').DashboardState} DashboardState */
/**
 * A round as the history keeps it: the fields of GET /rounds that the section shows. The version is not kept.
 * @typedef {{
 *   id: string, roundNumber: number, state: string, drawMode: string, priceSantim: number, winnersBp: number, operatorBp: number,
 *   playerLimit: number, orderCommitment: string | null, createdAt: string, createdBy: string, startedAt: string | null,
 *   endedAt: string | null, cancelReason: string | null,
 * }} HistoryRound
 */
/** @typedef {{ status: string, from: string, to: string, query: string }} HistoryFilters */
/** @typedef {{ id: string, title: string, state: string, stateText: string, createdText: string, created: import('./components.js').Cell, endText: string }} HistoryRow */

export const HISTORY_LIMIT = 50; // the owner's decision (S3d); GET /rounds allows 1 to 200
export const QUERY_MAX = 64;

export const STATUS_FILTERS = Object.freeze([
  Object.freeze({ id: 'all', label: 'All statuses' }),
  ...ROUND_STATES.map((st) => Object.freeze({ id: st, label: stateLabel(st) })),
]);
/** @type {readonly string[]} */
export const STATUS_IDS = Object.freeze(STATUS_FILTERS.map((f) => f.id));

export const NO_FILTERS = Object.freeze({ status: 'all', from: '', to: '', query: '' });

export const FILTER_PROBLEM = Object.freeze({
  from: 'Enter the From date as a date (YYYY-MM-DD), or leave it empty.',
  to: 'Enter the To date as a date (YYYY-MM-DD), or leave it empty.',
  order: 'The From date is after the To date: no round can match.',
  query: `A search is at most ${QUERY_MAX} characters.`,
});

/** 'view' when this account may read the round list, else 'none'. @param {DashboardState} s @returns {'view' | 'none'} */
export function historyChoice(s) {
  const info = s.sessionInfo;
  if (s.sessionStatus !== 'signed_in' || info === null) return 'none';
  return info.actions.includes('dashboard.view') ? 'view' : 'none';
}

/** Whether this account may read the drawn balls of a round. @param {DashboardState} s */
export function canSeeDraws(s) {
  return s.sessionStatus === 'signed_in' && s.sessionInfo !== null && s.sessionInfo.actions.includes('draw.history.view');
}

/** The fields the history keeps of a GET /rounds round. @param {HistoryRound & { version?: unknown }} r @returns {HistoryRound} */
export function historyRound(r) {
  return {
    id: r.id, roundNumber: r.roundNumber, state: r.state, drawMode: r.drawMode, priceSantim: r.priceSantim, winnersBp: r.winnersBp,
    operatorBp: r.operatorBp, playerLimit: r.playerLimit, orderCommitment: r.orderCommitment, createdAt: r.createdAt,
    createdBy: r.createdBy, startedAt: r.startedAt, endedAt: r.endedAt, cancelReason: r.cancelReason,
  };
}

/** A date input: '' (no limit), a real calendar date as YYYY-MM-DD, or null when it is neither. @param {unknown} text */
export function checkDate(text) {
  if (typeof text !== 'string') return null;
  const t = text.trim();
  if (t === '') return '';
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(t);
  if (!m) return null;
  const [y, mo, d] = [Number(m[1]), Number(m[2]), Number(m[3])];
  const at = new Date(Date.UTC(y, mo - 1, d));
  return at.getUTCFullYear() === y && at.getUTCMonth() === mo - 1 && at.getUTCDate() === d ? t : null;
}

/**
 * The filters as typed, checked. @param {HistoryFilters} f
 * @returns {{ ok: true, filters: HistoryFilters } | { ok: false, problem: string }}
 */
export function checkFilters(f) {
  const from = checkDate(f.from);
  if (from === null) return { ok: false, problem: FILTER_PROBLEM.from };
  const to = checkDate(f.to);
  if (to === null) return { ok: false, problem: FILTER_PROBLEM.to };
  if (from !== '' && to !== '' && from > to) return { ok: false, problem: FILTER_PROBLEM.order };
  const query = typeof f.query === 'string' ? f.query.trim() : '';
  if (query.length > QUERY_MAX) return { ok: false, problem: FILTER_PROBLEM.query };
  return { ok: true, filters: { status: STATUS_IDS.includes(f.status) ? f.status : 'all', from, to, query } };
}

/** The venue's day of a time: YYYY-MM-DD, or null when it is not a time. @param {string} iso @param {unknown} timeZone */
export function dayOf(iso, timeZone) {
  const at = changedAt(iso, timeZone);
  return at === null ? null : at.slice(0, 10);
}

/** @param {HistoryRound} r @param {HistoryFilters} f checked filters @param {unknown} timeZone */
export function matchesRound(r, f, timeZone) {
  if (f.status !== 'all' && r.state !== f.status) return false;
  if (f.from !== '' || f.to !== '') {
    const day = dayOf(r.createdAt, timeZone);
    if (day === null) return false;
    if (f.from !== '' && day < f.from) return false;
    if (f.to !== '' && day > f.to) return false;
  }
  if (f.query !== '') {
    const n = /^#?(\d{1,9})$/.exec(f.query);
    if (n) return r.roundNumber === Number(n[1]);
    return r.id.toLowerCase().includes(f.query.toLowerCase());
  }
  return true;
}

/** @param {readonly HistoryRound[]} list @param {HistoryFilters} f checked filters @param {unknown} timeZone */
export function filterRounds(list, f, timeZone) {
  return list.filter((r) => matchesRound(r, f, timeZone));
}

/** @param {string} by @param {string | null} selfId */
const byText = (by, selfId) => (selfId !== null && by === selfId ? 'You' : by);
/** The one timestamp format (redesign UI-3): null when there is no time, "—" when it is not a time. @param {string | null} iso @param {unknown} _timeZone */
const when = (iso, _timeZone) => (iso === null ? null : formatTimestamp(iso));
/** Who, as an id ("You" for the current account). @param {string} by @param {string | null} selfId @returns {string | import('./components.js').IdCell} */
const byCell = (by, selfId) => (selfId !== null && by === selfId ? 'You' : idRef(by));

/** How the round ended, or where it stands. @param {HistoryRound} r @param {unknown} timeZone */
export function endText(r, timeZone) {
  const ended = when(r.endedAt, timeZone);
  if (r.state === 'cancelled') return ended === null ? 'Cancelled' : `Cancelled ${ended}`;
  if (ended !== null) return `Ended ${ended}`;
  const started = when(r.startedAt, timeZone);
  return started === null ? 'Not started' : `Started ${started}, not ended`;
}

/** One line of the list. @param {HistoryRound} r @param {string | null} selfId @param {unknown} timeZone @returns {HistoryRow} */
export function historyRow(r, selfId, timeZone) {
  return {
    id: r.id,
    title: `Round ${r.roundNumber}`,
    state: r.state,
    stateText: stateLabel(r.state),
    createdText: `Created ${when(r.createdAt, timeZone)} by ${byText(r.createdBy, selfId)}`,
    /** @type {import('./components.js').Cell} the same, the account as an id */
    created: [`Created ${when(r.createdAt, timeZone)} by `, byCell(r.createdBy, selfId)],
    endText: endText(r, timeZone),
  };
}

/** @param {number} bp */
const share = (bp) => `${bpToPercent(bp)}%`;

/**
 * The details of one round, label and text, in the order shown. @param {HistoryRound} r @param {string | null} selfId
 * @param {unknown} timeZone @returns {{ label: string, text: string, role: string, cell?: import('./components.js').Cell }[]}
 */
export function detailRows(r, selfId, timeZone) {
  const rows = [
    { label: 'Round number', text: String(r.roundNumber), role: 'history-detail-number' },
    { label: 'Round id', text: r.id, role: 'history-detail-id', cell: idRef(r.id) },
    { label: 'Status', text: stateLabel(r.state), role: 'history-detail-state' },
    { label: 'Draw mode', text: drawModeLabel(r.drawMode), role: 'history-detail-mode' },
    { label: 'Created', text: when(r.createdAt, timeZone) ?? '—', role: 'history-detail-created' },
    { label: 'Created by', text: byText(r.createdBy, selfId), role: 'history-detail-by', cell: byCell(r.createdBy, selfId) },
    { label: 'Started', text: when(r.startedAt, timeZone) ?? 'Not started', role: 'history-detail-started' },
    { label: r.state === 'cancelled' ? 'Cancelled' : 'Ended', text: when(r.endedAt, timeZone) ?? 'Not ended', role: 'history-detail-ended' },
    { label: 'Ticket price', text: formatEtb(r.priceSantim), role: 'history-detail-price' },
    { label: 'Winners share', text: share(r.winnersBp), role: 'history-detail-winners' },
    { label: 'Operator share', text: share(r.operatorBp), role: 'history-detail-operator' },
    { label: 'Player limit', text: String(r.playerLimit), role: 'history-detail-limit' },
    { label: 'Order commitment', text: r.orderCommitment ?? 'Not published: the round was not started with a server drawn order', role: 'history-detail-commitment' },
  ];
  if (r.cancelReason !== null) rows.push({ label: 'Cancel reason', text: r.cancelReason, role: 'history-detail-reason' });
  return rows;
}

/** The drawn balls in the order they were drawn: "B-7, I-18". @param {readonly number[]} balls */
export function ballsText(balls) {
  return balls.map((b) => `${ballLetter(b)}-${b}`).join(', ');
}
