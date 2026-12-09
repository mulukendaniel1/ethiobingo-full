// @ts-check
// The Round tab (Stage S3d-1): the live round as GET /dashboard and GET /rounds/:id/draws last returned it, and the round
// control buttons. Built once and updated in place, so the keyed ball input keeps its text and its focus across updates (a
// container is refilled only when the elements it should hold change). Text only (dom.js). It sends nothing itself: every button
// calls a handler, and roundActions.js does the work.
// A button appears only when GET /session lists its action for this account; it is enabled by the rules.js hints and the draw
// list state (roundActions.js drawState); the backend decides again. Start asks first, because it closes selling. The offered
// draw modes can be created. Nothing here says what the TV screen shows: the header shows the TV window state only.
// P5-D keyed double entry: step 1 takes the ball number and Next holds it in this closure only (keyedEntry.js), bound to the round
// and the confirmed draw count; the first field is then emptied and hidden. Step 2 starts empty, refuses paste and drop, and Record
// ball sends both entries in one request. The held entry and both fields are cleared when the pair is sent (whatever the answer),
// on Clear, and whenever the round, its state or its draw count changes. A page reload loses it.
//   clear()  drops the held entry and empties both fields and the note; dashboard.js calls it when the Round tab is left and on
//            pagehide (P5-D fix), so a page kept in the back/forward cache holds no entry.
// P5-E automatic drawing: an auto round has no Draw next and no keyed entry. Its panel shows the interval, what the server is
// doing (drawing, stopped, all balls drawn, or why it paused) and the heartbeat connection, as autoDraw.js last saw them
// (handler autoView); the words are autoDrawRules.js. Pause and Resume are the usual buttons.

import { el, setChildren } from './dom.js';
import { emptyState, setStatusLine } from './components.js';
import { formatTimestamp } from './timeFormat.js';
import { autoPanelText } from './autoDrawRules.js';
import { KEYED_TEXT, firstEntry, parseBall, stillValid } from './keyedEntry.js';
import { stateLabel } from './overviewView.js';
import { DRAWS_BUSY, DRAW_HINT, ROUND_BUSY, ballLetter, drawState, drawsOf, liveRoundOf } from './roundActions.js';
import { NOT_AVAILABLE, OFFERED_DRAW_MODES, drawKind, drawModeLabel, formatEtb, isAutoMode, roundButtons } from './rules.js';
import { WIN_CHECK_BUSY, WIN_CHECK_LABEL, mayWinCheck, winCheckLines, winCheckStateOf } from './winCheck.js';

/** @typedef {import('./store.js').DashboardState} DashboardState */
/** @typedef {import('./keyedEntry.js').HeldEntry} HeldEntry */
/** @typedef {import('./keyedEntry.js').KeyedTarget} KeyedTarget */
/** @typedef {import('./autoDraw.js').AutoView} AutoView */

/**
 * @typedef {object} RoundHandlers
 * @property {(mode: string) => unknown} onCreate
 * @property {(name: string) => unknown} onCommand  start, pause or resume
 * @property {() => unknown} onDrawNext
 * @property {(entry: { held: HeldEntry, second: string }) => Promise<boolean>} onDrawKeyed  both entries (P5-D); true when drawn
 * @property {() => unknown} onReload
 * @property {() => AutoView | null} [autoView]  P5-E: what autoDraw.js last saw of the live auto round
 * @property {() => unknown} [onWinCheck]  WIN CHECK: the server checks every sold cartela (winCheck.js); never decides anything
 */

/** @param {Document} doc @param {Element} parent @param {readonly (Node | null)[]} nodes */
function place(doc, parent, nodes) {
  const want = /** @type {Node[]} */ (nodes.filter((n) => n !== null));
  const now = parent.childNodes;
  if (want.length === now.length && want.every((n, i) => now[i] === n)) return; // unchanged: a focused input keeps its focus
  setChildren(doc, parent, want);
}

/** @param {Document} doc @param {string} label @param {import('./dom.js').Child} value @param {string} role */
const stat = (doc, label, value, role) => el(doc, 'div', { attrs: { class: 'stat' } }, el(doc, 'dt', {}, label), el(doc, 'dd', { attrs: { 'data-role': role } }, value));

/**
 * @param {Document} doc @param {string} text @param {string} role @param {() => void} onClick @param {string} [cls]
 * @returns {HTMLButtonElement}
 */
function button(doc, text, role, onClick, cls) {
  const b = /** @type {HTMLButtonElement} */ (el(doc, 'button', { attrs: { type: 'button', 'data-role': role, ...(cls ? { class: cls } : {}) } }, text));
  b.addEventListener('click', () => {
    if (!b.disabled) onClick();
  });
  return b;
}

/**
 * @param {Document} doc
 * @param {RoundHandlers} h
 * @returns {{ element: HTMLElement, update: (s: DashboardState) => void, clear: () => void }}
 */
export function buildRoundPanel(doc, h) {
  /** @type {DashboardState | null} */ let last = null;
  let confirming = false;
  let confirmKey = '';
  const again = () => {
    if (last !== null) update(last);
  };

  const reload = button(doc, 'Reload the board', 'round-reload', () => h.onReload(), 'secondary');
  const status = el(doc, 'div', { attrs: { 'data-role': 'round-status' } });

  const createButtons = OFFERED_DRAW_MODES.map((mode) => button(doc, `Create round: ${drawModeLabel(mode)}`, `create-${mode}`, () => h.onCreate(mode)));
  const createText = el(doc, 'p', { attrs: { 'data-role': 'round-create-text' } }, 'No live round. Create one:');
  const createBox = el(doc, 'div', { attrs: { class: 'header-controls', 'data-role': 'round-create' } });

  const start = button(doc, 'Start round', 'round-start', () => {
    confirming = true;
    again();
  });
  const startQuestion = el(doc, 'p', { attrs: { 'data-role': 'round-start-question' } });
  const startConfirm = button(doc, 'Start round: selling closes', 'round-start-confirm', () => {
    confirming = false;
    void h.onCommand('start');
    again();
  });
  const startCancel = button(doc, 'Keep selling', 'round-start-cancel', () => {
    confirming = false;
    again();
  }, 'secondary');
  const pause = button(doc, 'Pause', 'round-pause', () => void h.onCommand('pause'), 'secondary');
  const resume = button(doc, 'Resume', 'round-resume', () => void h.onCommand('resume'));
  // WIN CHECK (owner approval 2026-12-09): the gold button beside Resume; its answer is shown below the commands.
  const winCheckButton = button(doc, WIN_CHECK_LABEL, 'round-win-check', () => void h.onWinCheck?.());
  const winCheckBox = el(doc, 'div', { attrs: { 'aria-live': 'polite', 'data-role': 'win-check-result' } });
  const commands = el(doc, 'div', { attrs: { class: 'header-controls', 'data-role': 'round-commands' } });
  const commandHint = el(doc, 'p', { attrs: { class: 'note', 'data-role': 'round-hint' } });

  const nextButton = button(doc, 'Draw next ball', 'draw-next', () => void h.onDrawNext());

  // P5-D keyed double entry. `held` and `target` exist only in this closure.
  /** @type {HeldEntry | null} */ let held = null;
  /** @type {KeyedTarget | null} */ let target = null;
  const keyedNote = el(doc, 'p', { attrs: { class: 'note', 'aria-live': 'polite', 'data-role': 'keyed-note' } });
  const ballInput = /** @type {HTMLInputElement} */ (el(doc, 'input', { attrs: { id: 'keyed-ball', name: 'ball', type: 'text', inputmode: 'numeric', maxlength: '2', autocomplete: 'off', spellcheck: 'false', 'data-role': 'keyed-ball' } }));
  const refuse = (/** @type {Event} */ e) => e.preventDefault(); // the second entry is typed, never pasted or dropped
  const confirmInput = /** @type {HTMLInputElement} */ (el(doc, 'input', {
    attrs: { id: 'keyed-confirm', name: 'ball-confirm', type: 'text', inputmode: 'numeric', maxlength: '2', autocomplete: 'off', spellcheck: 'false', 'data-role': 'keyed-confirm' },
    on: { paste: refuse, drop: refuse },
  }));
  const keyedNext = /** @type {HTMLButtonElement} */ (el(doc, 'button', { attrs: { type: 'submit', 'data-role': 'keyed-next' } }, 'Next'));
  const keyedButton = /** @type {HTMLButtonElement} */ (el(doc, 'button', { attrs: { type: 'submit', 'data-role': 'draw-keyed' } }, 'Record ball'));
  /** Drops the held entry and empties both fields. @param {string} note */
  const forget = (note) => {
    held = null;
    ballInput.value = '';
    confirmInput.value = '';
    keyedNote.textContent = note;
  };
  const keyedClear = button(doc, 'Clear', 'keyed-clear', () => {
    forget('');
    again();
  }, 'secondary');
  const firstForm = el(doc, 'form', {
    attrs: { novalidate: true, 'aria-label': 'Ball from the machine', 'data-role': 'keyed-first-form' },
    on: {
      submit: (e) => {
        e.preventDefault();
        if (keyedNext.disabled || target === null) return;
        const r = firstEntry(ballInput.value, target);
        if (!r.ok) {
          keyedNote.textContent = r.message; // the text stays, so the operator can correct it
          return;
        }
        forget('');
        held = r.held; // the number now lives only here; the field is empty and hidden
        again();
        confirmInput.focus();
      },
    },
  }, el(doc, 'label', { attrs: { for: 'keyed-ball' } }, 'Ball number from the machine'), ballInput, keyedNext);
  const heldText = el(doc, 'label', { attrs: { for: 'keyed-confirm', 'data-role': 'keyed-held' } }, KEYED_TEXT.held);
  const keyedForm = el(doc, 'form', {
    attrs: { novalidate: true, 'aria-label': 'The same ball again', 'data-role': 'draw-keyed-form' },
    on: {
      submit: (e) => {
        e.preventDefault();
        if (keyedButton.disabled || held === null) return;
        const second = confirmInput.value;
        const p = parseBall(second);
        if (!p.ok) {
          confirmInput.value = '';
          keyedNote.textContent = p.message; // the first entry stays held; type the second again
          return;
        }
        const entry = { held, second };
        forget(''); // cleared before the answer: every outcome needs a fresh pair
        again();
        void h.onDrawKeyed(entry);
      },
    },
  }, heldText, confirmInput, keyedButton, keyedClear);
  const drawBox = el(doc, 'div', { attrs: { 'data-role': 'round-draw' } });
  // P5-E: the automatic drawing panel, shown for an auto round instead of the draw controls
  const autoInterval = el(doc, 'p', { attrs: { 'data-role': 'auto-interval' } });
  const autoStatus = el(doc, 'p', { attrs: { 'aria-live': 'polite', 'data-role': 'auto-status' } });
  const autoConnection = el(doc, 'p', { attrs: { class: 'note', 'aria-live': 'polite', 'data-role': 'auto-connection' } });
  const autoPanel = el(doc, 'div', { attrs: { 'data-role': 'auto-panel' } }, el(doc, 'h4', {}, 'Automatic drawing'), autoInterval, autoStatus, autoConnection);
  const drawHint = el(doc, 'p', { attrs: { class: 'note', 'aria-live': 'polite', 'data-role': 'draw-hint' } });

  const listInfo = el(doc, 'p', { attrs: { class: 'muted', 'data-role': 'draw-list-info' } });
  const list = el(doc, 'ol', { attrs: { 'data-role': 'draw-list' } });

  const element = el(doc, 'section', { attrs: { class: 'overview', 'data-role': 'round-panel' } },
    el(doc, 'div', { attrs: { class: 'overview-head' } }, el(doc, 'h2', {}, 'Round control'), reload),
    el(doc, 'div', { attrs: { class: 'grid' } },
      el(doc, 'article', { attrs: { class: 'card round', 'data-role': 'round-control' } },
        el(doc, 'h3', {}, 'Current round'), status, createBox, commands, commandHint, winCheckBox, drawBox, drawHint),
      el(doc, 'article', { attrs: { class: 'card', 'data-role': 'draw-history' } }, el(doc, 'h3', {}, 'Drawn balls'), listInfo, list),
      el(doc, 'article', { attrs: { class: 'card', 'data-role': 'round-notes' } },
        el(doc, 'h3', {}, 'Not in this version'),
        el(doc, 'ul', { attrs: { class: 'notes' } },
          el(doc, 'li', {}, NOT_AVAILABLE.ending),
          el(doc, 'li', {}, NOT_AVAILABLE.winner), el(doc, 'li', {}, NOT_AVAILABLE.settlement)))));

  /** @param {DashboardState} s */
  function update(s) {
    last = s;
    const actions = s.sessionInfo?.actions ?? [];
    const has = (/** @type {string} */ a) => actions.includes(a);
    const live = liveRoundOf(s);
    const busy = s.busy[ROUND_BUSY] === true;
    element.setAttribute('aria-busy', busy || s.busy['overview'] === true || s.busy[DRAWS_BUSY] === true ? 'true' : 'false');
    reload.disabled = s.busy['overview'] === true || s.busy[DRAWS_BUSY] === true;

    // The start question is forgotten when the round or its state changes.
    const key = live === null ? '' : `${live.round.id}:${live.round.state}`;
    if (key !== confirmKey) {
      confirming = false;
      confirmKey = key;
    }

    if (s.overview === null) {
      setChildren(doc, status, el(doc, 'p', { attrs: { class: 'muted', 'data-role': 'round-loading' } }, 'Loading the round…'));
    } else if (live === null) {
      setChildren(doc, status, emptyState(doc, 'round-none', 'No live round.')); // redesign UI-3: the shared empty state
    } else {
      const r = live.round;
      const av = h.autoView?.() ?? null;
      const intervalMs = av !== null && av.roundId === r.id ? av.block?.intervalMs : undefined;
      setChildren(doc, status, el(doc, 'dl', {},
        stat(doc, 'Round', r.roundNumber, 'rc-number'),
        stat(doc, 'Status', stateLabel(r.state), 'rc-state'),
        stat(doc, 'Draw mode', drawModeLabel(r.drawMode, intervalMs), 'rc-mode'),
        stat(doc, 'Drawn', `${live.drawCount} of 75`, 'rc-drawn'),
        stat(doc, 'Remaining', live.remaining, 'rc-remaining'),
        stat(doc, 'Last ball', live.lastDraw === null ? '—' : `${ballLetter(live.lastDraw.ball)} ${live.lastDraw.ball}`, 'rc-last'),
        stat(doc, 'Cartelas sold', live.saleCount, 'rc-sold'),
        stat(doc, 'Players', `${live.playerCount} of ${r.playerLimit}`, 'rc-players'),
        stat(doc, 'Price per cartela', formatEtb(r.priceSantim), 'rc-price'),
        stat(doc, 'Started', r.startedAt == null ? 'Not started' : formatTimestamp(r.startedAt), 'rc-started'))); // redesign UI-3: the shared format
    }

    const b = roundButtons(live === null ? null : live.round, { soldCount: live?.saleCount ?? 0, role: s.sessionInfo?.role, actions });

    // create: no live round, and the account may create one
    for (const c of createButtons) c.disabled = busy || !b.create;
    place(doc, createBox, s.overview !== null && live === null && has('round.create') ? [createText, ...createButtons] : []);

    // start, pause, resume
    if (confirming && (!b.start || live === null)) confirming = false;
    start.disabled = busy || !b.start;
    startConfirm.disabled = busy || !b.start;
    pause.disabled = busy || !b.pause;
    resume.disabled = busy || !b.resume;
    const checkable = h.onWinCheck !== undefined && live !== null && mayWinCheck(s, live.round);
    winCheckButton.disabled = s.busy[WIN_CHECK_BUSY] === true;
    if (live === null) {
      place(doc, commands, []);
      commandHint.textContent = '';
    } else if (confirming) {
      startQuestion.textContent = `Start round ${live.round.roundNumber}? Selling closes: no more cartelas can be sold in this round.`;
      place(doc, commands, [startQuestion, startConfirm, startCancel]);
      commandHint.textContent = '';
    } else {
      place(doc, commands, [has('round.start') ? start : null, has('round.pause') ? pause : null, has('round.resume') ? resume : null, checkable ? winCheckButton : null]);
      commandHint.textContent = live.round.state === 'selling' && has('round.start')
        ? (live.saleCount < 1 ? 'Start needs at least 1 sold cartela.' : 'Start closes selling: no more cartelas can be sold in this round.')
        : '';
    }

    // WIN CHECK: the last answer for this live round (cartela numbers, codes and pattern names only), or why it failed
    const wc = winCheckStateOf(s);
    if (!checkable || live === null || wc.roundId !== live.round.id || (wc.result === null && wc.error === null)) {
      setChildren(doc, winCheckBox);
    } else if (wc.result === null) {
      setChildren(doc, winCheckBox, el(doc, 'p', { attrs: { class: 'note', 'data-role': 'win-check-error' } }, wc.error ?? ''));
    } else {
      const lines = winCheckLines(wc.result);
      setChildren(doc, winCheckBox,
        el(doc, 'p', { attrs: { 'data-role': 'win-check-heading' } }, el(doc, 'strong', {}, lines.heading)),
        ...(lines.winners.length === 0 ? [] : [el(doc, 'ul', { attrs: { 'data-role': 'win-check-winners' } }, ...lines.winners.map((w) => el(doc, 'li', {}, w)))]),
        el(doc, 'p', { attrs: { class: 'note', 'data-role': 'win-check-note' } }, lines.note),
      );
    }

    // drawing: by hand, the server's next ball or the number typed from the machine (twice, P5-D); an auto round: the server
    const ds = drawState(s);
    const keyed = live !== null && drawKind(live.round.drawMode) === 'keyed';
    const auto = live !== null && isAutoMode(live.round.drawMode);
    target = keyed && has('draw.manual') && b.draw && ds.ok ? { roundId: ds.roundId, drawCount: ds.expectedDrawCount } : null;
    if (held !== null && !stillValid(held, target)) forget(KEYED_TEXT.dropped); // the round, its state or its count changed
    if (auto) {
      const av = h.autoView?.() ?? null;
      const mine = av !== null && av.roundId === live.round.id ? av : null;
      const t = autoPanelText({ roundState: live.round.state, connection: mine?.connection ?? null, block: mine?.block ?? null, current: mine !== null && mine.blockVersion === live.round.version });
      autoInterval.textContent = t.interval;
      autoStatus.textContent = t.status;
      autoConnection.textContent = t.connection;
      place(doc, drawBox, [autoPanel]);
      drawHint.textContent = '';
    } else if (live === null || !has('draw.manual')) {
      place(doc, drawBox, []);
      drawHint.textContent = '';
    } else {
      const enabled = !busy && b.draw && ds.ok;
      nextButton.disabled = !enabled;
      keyedNext.disabled = !enabled;
      keyedButton.disabled = !enabled;
      keyedClear.disabled = busy;
      place(doc, drawBox, keyed ? [held === null ? firstForm : keyedForm, keyedNote] : [nextButton]);
      drawHint.textContent = !ds.ok
        ? DRAW_HINT[ds.why]
        : busy ? 'Working…' : keyed ? (held === null ? KEYED_TEXT.first : KEYED_TEXT.second) : 'Each click draws one ball from the order the server committed to when the round started.';
    }

    // the drawn balls, oldest first
    const d = drawsOf(s);
    if (live === null || d === null || d.roundId !== live.round.id) {
      setChildren(doc, list);
      setStatusLine(doc, listInfo, live === null ? 'No live round.' : 'Loading the drawn balls…', live === null); // redesign UI-3
    } else {
      setChildren(doc, list, d.draws.map((x) => el(doc, 'li', {}, `${x.sequence}. ${ballLetter(x.ball)} ${x.ball}${x.source === 'keyed' ? ' (keyed)' : ''}`)));
      setStatusLine(doc, listInfo, `${d.drawCount} drawn${d.confirmed ? '' : ' (reloading…)'}`, d.draws.length === 0);
    }
  }

  /** Leaving the tab or the page: nothing typed or held stays. */
  function clear() {
    forget('');
    again();
  }

  return { element, update, clear };
}
