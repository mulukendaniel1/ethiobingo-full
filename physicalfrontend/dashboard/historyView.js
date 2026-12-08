// @ts-check
// The Round history section (Stage S3e-5), below the cancel card on the Round tab (roundView.js, cancelView.js and navView.js,
// frozen, are not changed). Built once and updated in place. Text only (dom.js). Read only: it sends nothing itself, and it has
// no control that changes a round, draws a ball or sells; its buttons call handlers and historyActions.js reads.
//   who      historyRules.js historyChoice: an account whose actions include dashboard.view (an operator or the main admin).
//            Any other account gets nothing here. The drawn balls only with draw.history.view; without it the details say so.
//   shown    nothing is loaded until Show round history; Hide round history hides the list and the details.
//   list     the newest rounds as last loaded (at most 50; the section says when older ones are not shown): number, status,
//            when and by whom it was created ("You" for this account) and how it ended. Details opens one round.
//   filters  status buttons (the current one disabled, "(shown)"), the creation date from and to, and a search by round number or
//            round id. They apply to the loaded rounds only: the backend takes no filter. A date that is not a date, or From after
//            To, is said and nothing is filtered by it. Clear filters empties them. They are kept while the session lasts.
//   details  one round's details (historyRules.js detailRows) and its drawn balls in the order drawn; Close details.
//   states   loading, empty, no match and the load failures are said in the section; Reload history is disabled while loading.

import { el, setChildren } from './dom.js';
import { emptyState, idChip, renderCell, sectionError } from './components.js';
import { HISTORY_BUSY, HISTORY_DRAWS_BUSY, historyDetailOf, historyStateOf } from './historyActions.js';
import { HISTORY_LIMIT, NO_FILTERS, STATUS_FILTERS, ballsText, canSeeDraws, checkFilters, detailRows, filterRounds, historyChoice, historyRow } from './historyRules.js';

/** @typedef {import('./store.js').DashboardState} DashboardState */
/** @typedef {import('./historyRules.js').HistoryFilters} HistoryFilters */

/**
 * @typedef {object} HistoryHandlers
 * @property {() => unknown} onShow
 * @property {() => unknown} onHide
 * @property {() => unknown} onReload
 * @property {(roundId: string) => unknown} onSelect
 * @property {() => unknown} onCloseDetail
 * @property {(id: string) => void} [onCopy]  a copy button of an id was clicked (redesign UI-3)
 */

/** @param {Document} doc @param {Element} parent @param {readonly (Node | null)[]} nodes */
function place(doc, parent, nodes) {
  const want = /** @type {Node[]} */ (nodes.filter((n) => n !== null));
  const now = parent.childNodes;
  if (want.length === now.length && want.every((n, i) => now[i] === n)) return; // unchanged: a focused input keeps its focus
  setChildren(doc, parent, want);
}

/**
 * @param {Document} doc @param {string} text @param {string} role @param {() => void} onClick @param {Record<string, string>} [attrs]
 * @returns {HTMLButtonElement}
 */
function button(doc, text, role, onClick, attrs = {}) {
  const b = /** @type {HTMLButtonElement} */ (el(doc, 'button', { attrs: { type: 'button', class: 'secondary', 'data-role': role, ...attrs } }, text));
  b.addEventListener('click', () => {
    if (!b.disabled) onClick();
  });
  return b;
}

const plural = (/** @type {number} */ n) => `${n} round${n === 1 ? '' : 's'}`;

/**
 * @param {Document} doc
 * @param {HistoryHandlers} h
 * @param {Element | null} [extra]  P5-J: the record of an ended round (recordView.js), shown below the details while the history is shown
 * @returns {{ element: HTMLElement, update: (s: DashboardState) => void }}
 */
export function buildHistorySection(doc, h, extra = null) {
  /** @type {DashboardState | null} */ let last = null;
  /** @type {unknown} */ let sessionKey = null;
  /** @type {HistoryFilters} */ let filters = { ...NO_FILTERS };
  let listKey = ''; // what the list was built from
  let detailKey = '';
  const again = () => {
    if (last !== null) update(last);
  };

  const showButton = button(doc, 'Show round history', 'history-show', () => void h.onShow());
  const hideButton = button(doc, 'Hide round history', 'history-hide', () => void h.onHide());
  const reloadButton = button(doc, 'Reload history', 'history-reload', () => void h.onReload());
  const headControls = el(doc, 'div', { attrs: { class: 'header-controls' } }, showButton);
  const head = el(doc, 'div', { attrs: { class: 'overview-head' } }, el(doc, 'h3', {}, 'Round history'), headControls);
  const intro = el(doc, 'p', { attrs: { class: 'note', 'data-role': 'history-intro' } }, `Earlier rounds, newest first: at most the newest ${HISTORY_LIMIT}. Read only: nothing here changes a round.`);
  const loadLine = el(doc, 'p', { attrs: { class: 'note', 'aria-live': 'polite', 'data-role': 'history-load' } });
  // redesign UI-3: no rounds is an empty state; a failed load is said in the section with Retry (the same reload)
  const empty = emptyState(doc, 'history-empty', 'No rounds yet. Rounds appear here once one is created.');
  const loadError = sectionError(doc, 'history-error', 'Round history', () => void h.onReload());

  // ---- filters
  const statusButtons = STATUS_FILTERS.map((f) => ({ f, b: button(doc, f.label, `history-status-${f.id}`, () => { filters = { ...filters, status: f.id }; again(); }) }));
  /** @param {string} id @param {'from' | 'to'} key */
  const dateField = (id, key) => {
    const input = /** @type {HTMLInputElement} */ (el(doc, 'input', { attrs: { id, name: id, type: 'date', autocomplete: 'off', 'data-role': id } }));
    input.addEventListener('input', () => { filters = { ...filters, [key]: input.value }; again(); });
    input.addEventListener('change', () => { filters = { ...filters, [key]: input.value }; again(); });
    return input;
  };
  const fromField = dateField('history-from', 'from');
  const toField = dateField('history-to', 'to');
  const searchField = /** @type {HTMLInputElement} */ (el(doc, 'input', {
    attrs: { id: 'history-search', name: 'history-search', type: 'text', autocomplete: 'off', spellcheck: 'false', 'data-role': 'history-search' },
  }));
  searchField.addEventListener('input', () => { filters = { ...filters, query: searchField.value }; again(); });
  const clearButton = button(doc, 'Clear filters', 'history-clear', () => { resetFilters(); again(); });
  const filterProblem = el(doc, 'p', { attrs: { class: 'note', 'aria-live': 'polite', 'data-role': 'history-filter-problem' } });
  const filterBox = el(doc, 'div', { attrs: { 'data-role': 'history-filters' } },
    el(doc, 'div', { attrs: { class: 'header-controls', role: 'group', 'aria-label': 'Round status', 'data-role': 'history-status' } }, statusButtons.map((x) => x.b)),
    el(doc, 'label', { attrs: { for: 'history-from' } }, 'Created from (date)'), fromField,
    el(doc, 'label', { attrs: { for: 'history-to' } }, 'Created to (date)'), toField,
    el(doc, 'label', { attrs: { for: 'history-search' } }, 'Search by round number or round id'), searchField,
    el(doc, 'div', { attrs: { class: 'header-controls' } }, clearButton),
    filterProblem,
    el(doc, 'p', { attrs: { class: 'note', 'data-role': 'history-filter-scope' } }, 'Filters apply to the rounds loaded here, not to older ones.'));
  const resultLine = el(doc, 'p', { attrs: { class: 'note', 'aria-live': 'polite', 'data-role': 'history-result' } });
  const list = el(doc, 'ul', { attrs: { 'data-role': 'history-list' } });

  // ---- details
  const detailTitle = el(doc, 'h4', { attrs: { 'data-role': 'history-detail-title' } });
  const detailList = el(doc, 'dl', { attrs: { 'data-role': 'history-detail-list' } });
  const ballsLine = el(doc, 'p', { attrs: { 'aria-live': 'polite', 'data-role': 'history-balls' } });
  const closeButton = button(doc, 'Close details', 'history-close', () => void h.onCloseDetail());
  const detail = el(doc, 'article', { attrs: { class: 'card round', 'data-role': 'history-detail' } },
    detailTitle, detailList, el(doc, 'h4', {}, 'Drawn balls'), ballsLine, el(doc, 'div', { attrs: { class: 'header-controls' } }, closeButton));

  const body = el(doc, 'div', { attrs: { 'data-role': 'history-body' } });
  const card = el(doc, 'article', { attrs: { class: 'card', 'aria-label': 'Round history', 'data-role': 'history-section' } }, head, intro, loadLine, body);
  const element = el(doc, 'div', { attrs: { 'data-role': 'history' } });

  function resetFilters() {
    filters = { ...NO_FILTERS };
    fromField.value = '';
    toField.value = '';
    searchField.value = '';
  }

  /** @param {DashboardState} s */
  function update(s) {
    last = s;
    if (s.sessionInfo !== sessionKey) { // another session: nothing chosen in the last one stays
      sessionKey = s.sessionInfo;
      resetFilters();
      listKey = '';
      detailKey = '';
    }
    if (historyChoice(s) !== 'view') {
      place(doc, element, []);
      return;
    }
    const st = historyStateOf(s);
    const loading = s.busy[HISTORY_BUSY] === true;
    card.setAttribute('aria-busy', loading ? 'true' : 'false');
    showButton.disabled = st.shown;
    hideButton.disabled = !st.shown;
    reloadButton.disabled = !st.shown || loading;
    reloadButton.textContent = loading ? 'Loading…' : 'Reload history';
    place(doc, headControls, st.shown ? [hideButton, reloadButton] : [showButton]);
    if (!st.shown) {
      loadLine.textContent = '';
      place(doc, body, []);
      place(doc, element, [card]);
      return;
    }

    const rounds = st.rounds;
    loadLine.textContent = loading
      ? 'Loading the round history…'
      : st.error !== null
        ? ''
        : rounds === null
          ? 'The round history is not loaded. Use Reload history.'
          : rounds.length === 0
            ? ''
            : rounds.length >= HISTORY_LIMIT
              ? `The newest ${rounds.length} rounds. Older rounds are not shown: the server sends at most ${HISTORY_LIMIT} here.`
              : `All ${plural(rounds.length)}.`;

    for (const { f, b } of statusButtons) {
      const here = f.id === filters.status;
      b.disabled = here;
      b.textContent = here ? `${f.label} (shown)` : f.label;
    }
    const checked = checkFilters(filters);
    filterProblem.textContent = checked.ok ? '' : checked.problem;
    const zone = /** @type {{ overview?: { day?: { timeZone?: unknown } } } | null} */ (s.overview)?.overview?.day?.timeZone;
    const selfId = s.sessionInfo?.userId ?? null;
    const shown = rounds === null ? [] : checked.ok ? filterRounds(rounds, checked.filters, zone) : rounds;
    resultLine.textContent = rounds === null || rounds.length === 0
      ? ''
      : !checked.ok
        ? `${plural(rounds.length)} shown: the filters above are not applied.`
        : shown.length === 0
          ? 'No round matches these filters.'
          : `${shown.length} of ${plural(rounds.length)} shown.`;

    const rows = shown.map((r) => historyRow(r, selfId, zone));
    const key = JSON.stringify(rows);
    if (key !== listKey) {
      listKey = key;
      setChildren(doc, list, rows.map((r) => el(doc, 'li', { attrs: { 'data-role': 'history-row', 'data-state': r.state } },
        el(doc, 'p', { attrs: { 'data-role': 'history-row-title' } }, `${r.title}: ${r.stateText}`),
        el(doc, 'p', { attrs: { class: 'note', 'data-role': 'history-row-created' } }, renderCell(doc, r.created, h.onCopy), '.'),
        el(doc, 'p', { attrs: { class: 'note', 'data-role': 'history-row-end' } }, `${r.endText}.`),
        el(doc, 'p', { attrs: { class: 'note', 'data-role': 'history-row-id' } }, 'Round id ', idChip(doc, r.id, h.onCopy)),
        el(doc, 'div', { attrs: { class: 'header-controls' } }, button(doc, 'Details', 'history-details', () => void h.onSelect(r.id), { 'aria-label': `Details of ${r.title}` })))));
    }

    const open = historyDetailOf(s);
    if (open !== null) {
      const ballsBusy = s.busy[HISTORY_DRAWS_BUSY] === true;
      const dKey = JSON.stringify([detailRows(open.round, selfId, zone), open.round.state]);
      if (dKey !== detailKey) {
        detailKey = dKey;
        detailTitle.textContent = `Round ${open.round.roundNumber}: details`;
        detail.setAttribute('data-state', open.round.state);
        setChildren(doc, detailList, detailRows(open.round, selfId, zone).map((d) => el(doc, 'div', { attrs: { class: 'stat' } },
          el(doc, 'dt', {}, d.label), el(doc, 'dd', { attrs: { 'data-role': d.role } }, d.cell === undefined ? d.text : renderCell(doc, d.cell, h.onCopy)))));
      }
      ballsLine.textContent = !canSeeDraws(s)
        ? 'This account may not see the drawn balls.'
        : open.error !== null
          ? `${open.error} Use Details to try again.`
          : open.balls === null
            ? ballsBusy ? 'Loading the drawn balls…' : 'The drawn balls are not loaded. Use Details to try again.'
            : open.balls.length === 0
              ? 'No ball was drawn in this round.'
              : `${open.drawCount ?? open.balls.length} drawn, in order: ${ballsText(open.balls)}.`;
    } else {
      detailKey = '';
    }

    loadError.show(!loading && st.error !== null ? st.error : '', loading);
    place(doc, body, [
      loadError.element,
      rounds !== null && rounds.length === 0 && st.error === null && !loading ? empty : null,
      rounds !== null && rounds.length > 0 ? filterBox : null,
      resultLine,
      rounds !== null && shown.length > 0 ? list : null,
      open !== null ? detail : null,
      extra,
    ]);
    place(doc, element, [card]);
  }

  return { element, update };
}
