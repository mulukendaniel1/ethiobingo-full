// @ts-check
// The overview (Stage S3b): GET /dashboard as the backend computed it, plus the last five balls of the live round from
// GET /rounds/:id/draws. Everything shown comes from those answers (checked by api.js); nothing is computed here except the ETB
// text of santim amounts and the order of the last five. No pool split, prize or commission is calculated: "Pool" is the
// backend's poolSantim (the sales total) as it is. Text only (dom.js).
// What this version cannot do is stated beside the round, with no button standing in for it (rules.js NOT_AVAILABLE).

import { el } from './dom.js';
import { emptyState } from './components.js';
import { formatTimestamp } from './timeFormat.js';
import { NOT_AVAILABLE, drawModeLabel, formatEtb } from './rules.js';

const STATE_LABEL = /** @type {Readonly<Record<string, string>>} */ ({
  selling: 'Selling cartelas',
  drawing: 'Drawing',
  paused: 'Paused',
  win_pending: 'Possible BINGO: waiting for the main admin', // W1e
  won: 'Won',
  settled: 'Settled',
  cancelled: 'Cancelled',
});

/** @param {unknown} state */
export function stateLabel(state) {
  return typeof state === 'string' && Object.hasOwn(STATE_LABEL, state) ? /** @type {string} */ (STATE_LABEL[state]) : 'Unknown state';
}

/**
 * @typedef {Awaited<ReturnType<ReturnType<typeof import('./api.js').createApi>['overview']>>} Overview
 * @typedef {{ overview: Overview, lastFive: readonly number[] }} OverviewData
 */

/** @param {Document} doc @param {string} label @param {import('./dom.js').Child} value @param {string} role */
const stat = (doc, label, value, role) => el(doc, 'div', { attrs: { class: 'stat' } }, el(doc, 'dt', {}, label), el(doc, 'dd', { attrs: { 'data-role': role } }, value));

/**
 * @param {Document} doc
 * @param {{ data: OverviewData | null, loading: boolean, onRefresh: () => void }} input
 * @returns {HTMLElement}
 */
export function renderOverview(doc, input) {
  const refresh = el(doc, 'button', { attrs: { type: 'button', class: 'secondary', 'data-role': 'overview-refresh' }, disabled: input.loading, on: { click: () => input.onRefresh() } }, input.loading ? 'Refreshing…' : 'Refresh');
  const head = el(doc, 'div', { attrs: { class: 'overview-head' } }, el(doc, 'h2', {}, 'Overview'), refresh);
  if (input.data === null) {
    return el(doc, 'section', { attrs: { class: 'overview', 'aria-busy': input.loading ? 'true' : 'false', 'data-role': 'overview' } }, head,
      input.loading // redesign UI-3: nothing loaded is the shared empty state; loading stays a line
        ? el(doc, 'p', { attrs: { class: 'muted', 'data-role': 'overview-empty' } }, 'Loading the overview…')
        : emptyState(doc, 'overview-empty', 'No overview loaded yet.'));
  }
  const o = input.data.overview;
  const live = o.liveRound;

  const roundCard = live === null
    ? el(doc, 'article', { attrs: { class: 'card round', 'data-role': 'round-card' } },
      el(doc, 'h3', {}, 'Current round'),
      emptyState(doc, 'round-none', 'No live round.'),
      el(doc, 'p', { attrs: { class: 'note' } }, NOT_AVAILABLE.autoDraw))
    : el(doc, 'article', { attrs: { class: 'card round', 'data-role': 'round-card', 'data-state': live.round.state } },
      el(doc, 'h3', {}, `Round ${live.round.roundNumber}`),
      el(doc, 'dl', {},
        stat(doc, 'Status', stateLabel(live.round.state), 'round-state'),
        stat(doc, 'Draw mode', drawModeLabel(live.round.drawMode), 'round-mode'),
        stat(doc, 'Drawn', `${live.drawCount} of 75`, 'round-drawn'),
        stat(doc, 'Remaining', live.remaining, 'round-remaining'),
        stat(doc, 'Price per cartela', formatEtb(live.round.priceSantim), 'round-price'),
      ),
      el(doc, 'ul', { attrs: { class: 'notes' } },
        el(doc, 'li', {}, NOT_AVAILABLE.ending),
        el(doc, 'li', {}, NOT_AVAILABLE.winner),
        el(doc, 'li', {}, NOT_AVAILABLE.settlement),
        live.round.drawMode === 'auto' ? el(doc, 'li', {}, NOT_AVAILABLE.autoDraw) : null,
      ));

  const current = live?.lastDraw?.ball ?? null;
  const ballCard = el(doc, 'article', { attrs: { class: 'card balls', 'data-role': 'ball-card' } },
    el(doc, 'h3', {}, 'Current ball'),
    el(doc, 'p', { attrs: { class: 'current-ball', 'data-role': 'current-ball', 'aria-live': 'polite' } }, current === null ? '—' : current),
    el(doc, 'h4', {}, 'Last five'),
    input.data.lastFive.length === 0
      ? emptyState(doc, 'last-five-none', 'No ball drawn yet.')
      : el(doc, 'ol', { attrs: { class: 'last-five', 'data-role': 'last-five' } }, input.data.lastFive.map((b) => el(doc, 'li', {}, b))),
  );

  const cartelaCard = el(doc, 'article', { attrs: { class: 'card', 'data-role': 'cartela-card' } },
    el(doc, 'h3', {}, 'Cartelas'),
    el(doc, 'dl', {},
      stat(doc, 'Registered', `${o.cartelas.registered} of ${o.cartelas.max}`, 'cartelas-registered'),
      live === null ? null : stat(doc, 'Sold this round', live.saleCount, 'cartelas-sold'),
      live === null ? null : stat(doc, 'Players this round', `${live.playerCount} of ${live.round.playerLimit}`, 'players'),
    ));

  const salesCard = el(doc, 'article', { attrs: { class: 'card', 'data-role': 'sales-card' } },
    el(doc, 'h3', {}, 'Sales'),
    el(doc, 'dl', {},
      live === null ? null : stat(doc, 'Pool this round (sales total)', formatEtb(live.poolSantim), 'pool'),
      stat(doc, 'Sales today', `${o.today.saleCount} (${formatEtb(o.today.salesSantim)})`, 'sales-today'),
      stat(doc, 'Cancelled sales today', `${o.today.cancelledSaleCount} (${formatEtb(o.today.cancelledSalesSantim)})`, 'sales-cancelled'),
      stat(doc, 'Rounds today', `${o.today.roundsCreated} created, ${o.today.roundsStarted} started, ${o.today.roundsCancelled} cancelled`, 'rounds-today'),
    ),
    el(doc, 'p', { attrs: { class: 'note' } }, NOT_AVAILABLE.voids));

  return el(doc, 'section', { attrs: { class: 'overview', 'aria-busy': input.loading ? 'true' : 'false', 'data-role': 'overview' } },
    head,
    el(doc, 'p', { attrs: { class: 'muted', 'data-role': 'overview-day' } }, `Business day ${o.day.date} (${o.day.timeZone}). Updated ${formatTimestamp(o.generatedAt)}.`), // redesign UI-3: the shared format
    el(doc, 'div', { attrs: { class: 'grid' } }, roundCard, ballCard, cartelaCard, salesCard),
  );
}
