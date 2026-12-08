// @ts-check
// The winning patterns card (P5-C), on the Round tab below the round panel (roundView.js is not changed). Built once and updated
// in place. Text only (dom.js). It sends nothing itself: the form calls a handler and patternActions.js does the work.
//   shows    the live round's saved selection: the 13 patterns of GET /patterns as small 5 x 5 pictures (FREE centre marked),
//            the selected ones marked, the revision, when and by whom it was saved, and for an auto round the draw interval. A
//            selling round without a selection says that the main admin must select them before the round can start. After the
//            start the selection is marked locked.
//   who      patternRules.js patternChoice: every dashboard role reads it; only the main admin edits it, while the round is selling.
//            An operator gets no checkbox, no PIN field and no earlier round's patterns (patternActions.js never reads them).
//   editor   one checkbox per pattern. With no saved selection, the latest earlier round's patterns are pre-checked and labelled
//            "not saved yet" (C-2). Changing a checkbox starts a draft on the revision shown; when another admin saves meanwhile
//            (the patterns.changed event reloads the card), the draft is kept and marked, and its save is refused as a version
//            conflict, after which the saved selection is shown again. Discard my changes drops the draft.
//   PIN      a password field that this page never fills in. On submit it is read and emptied at once, before any check; the PIN
//            is never kept here, never shown and never put into a message.
//   busy     while a save runs every control is disabled, and each one checks it again.
//   clear()  drops the draft and empties the PIN; dashboard.js calls it on every session change (sign-in, sign-out, expiry,
//            another account), when the Round tab is left and on pagehide. A new session also clears it here on the next update.
// Nothing is sent again by itself.

import { el, setChildren } from './dom.js';
import { sectionError } from './components.js';
import { PIN_LENGTH, PIN_PROBLEM, checkPinFormat } from './pinRules.js';
import { SELECTION_PROBLEM, checkSelection, intervalText, patternCells, patternChoice, prefillText, savedText } from './patternRules.js';
import { PATTERNS_BUSY, PATTERN_SAVE_BUSY, patternStateOf } from './patternActions.js';
import { liveRoundOf } from './roundActions.js';

/** @typedef {import('./store.js').DashboardState} DashboardState */
/** @typedef {import('./patternRules.js').PatternDef} PatternDef */
/** @typedef {import('./patternActions.js').SaveOutcome} SaveOutcome */

/**
 * @typedef {object} PatternHandlers
 * @property {(roundId: string, roundNumber: number, picked: string[], expectedRevision: number, pin: string) => Promise<SaveOutcome>} onSave  POST /rounds/:id/patterns
 * @property {() => Promise<unknown>} onReload  the selection again (after a load failed)
 */

export const LOCKED_TEXT = 'Locked: the round has started, so these winning patterns are fixed.';

/** @param {Document} doc @param {Element} parent @param {readonly (Node | null)[]} nodes */
function place(doc, parent, nodes) {
  const want = /** @type {Node[]} */ (nodes.filter((n) => n !== null));
  const now = parent.childNodes;
  if (want.length === now.length && want.every((n, i) => now[i] === n)) return; // unchanged: a focused input keeps its focus
  setChildren(doc, parent, want);
}

/**
 * @param {Document} doc
 * @param {PatternHandlers} h
 * @returns {{ element: HTMLElement, update: (s: DashboardState) => void, clear: () => void }}
 */
export function buildPatternCard(doc, h) {
  /** @type {DashboardState | null} */ let last = null;
  /** @type {unknown} */ let sessionKey = null;
  /** @type {{ roundId: string, baseRevision: number, picked: string[] } | null} */ let draft = null;
  /** @type {readonly PatternDef[] | null} */ let builtFor = null; // the pattern list the items below were built for
  /** @type {{ def: PatternDef, item: HTMLElement, box: HTMLInputElement, grid: HTMLElement, name: HTMLElement }[]} */ let items = [];
  /** @type {{ roundId: string, roundNumber: number, baseRevision: number } | null} */ let shown = null; // what the editor shows now
  const again = () => {
    if (last !== null) update(last);
  };

  const status = el(doc, 'p', { attrs: { 'data-role': 'pattern-status' } });
  const lockedLine = el(doc, 'p', { attrs: { class: 'note', 'data-role': 'pattern-locked' } }, LOCKED_TEXT);
  const interval = el(doc, 'p', { attrs: { class: 'note', 'data-role': 'pattern-interval' } });
  const prefill = el(doc, 'p', { attrs: { class: 'note', 'data-role': 'pattern-prefill' } });
  const changed = el(doc, 'p', { attrs: { class: 'note', 'aria-live': 'polite', 'data-role': 'pattern-changed' } });
  // redesign UI-3: a failed load is said in the section with Retry, the same read (GET), on a click only
  const loadError = sectionError(doc, 'pattern-load-error', 'Winning patterns', () => void h.onReload());
  const list = el(doc, 'div', { attrs: { class: 'pattern-list', 'data-role': 'pattern-list' } });
  const formError = el(doc, 'p', { attrs: { class: 'note', 'aria-live': 'polite', 'data-role': 'pattern-form-error' } });
  const pinField = /** @type {HTMLInputElement} */ (el(doc, 'input', {
    attrs: { id: 'pattern-pin', name: 'pattern-pin', type: 'password', inputmode: 'numeric', autocomplete: 'current-password', spellcheck: 'false', maxlength: String(PIN_LENGTH), 'data-role': 'pattern-pin' },
  }));
  const submit = /** @type {HTMLButtonElement} */ (el(doc, 'button', { attrs: { type: 'submit', 'data-role': 'pattern-save' } }));
  const discard = /** @type {HTMLButtonElement} */ (el(doc, 'button', {
    attrs: { type: 'button', class: 'secondary', 'data-role': 'pattern-discard' },
    on: {
      click: () => {
        if (discard.disabled) return;
        draft = null;
        formError.textContent = '';
        again();
      },
    },
  }, 'Discard my changes'));
  const controls = el(doc, 'div', { attrs: { class: 'header-controls' } }, submit, discard);
  const form = el(doc, 'form', {
    attrs: { novalidate: true, 'aria-label': 'Save the winning patterns', 'data-role': 'pattern-form' },
    on: {
      submit: (e) => {
        e.preventDefault();
        if (submit.disabled) return;
        const pin = pinField.value;
        pinField.value = ''; // at once, before anything else
        formError.textContent = '';
        if (shown === null || builtFor === null) return;
        const picked = items.filter((x) => x.box.checked).map((x) => x.def.id);
        const c = checkSelection(picked, builtFor);
        if (!c.ok) {
          formError.textContent = SELECTION_PROBLEM[c.code];
          return;
        }
        if (pin === '') {
          formError.textContent = 'Enter your PIN to save the winning patterns.';
          return;
        }
        const f = checkPinFormat(pin);
        if (!f.ok) {
          formError.textContent = `The PIN ${PIN_PROBLEM[f.reason]}.`;
          return;
        }
        void h.onSave(shown.roundId, shown.roundNumber, c.patterns, shown.baseRevision, f.pin).then(apply);
      },
    },
  },
  el(doc, 'label', { attrs: { for: 'pattern-pin' } }, 'Your PIN'), pinField, controls);

  const box = el(doc, 'div', { attrs: { 'data-role': 'pattern-box' } });
  const card = el(doc, 'article', { attrs: { class: 'card', 'data-role': 'pattern-card' } }, el(doc, 'h3', {}, 'Winning patterns'), box, formError);
  const element = el(doc, 'div', { attrs: { 'data-role': 'pattern-panel' } });

  /** One small picture per pattern, built once per pattern list. Labels are text only. @param {readonly PatternDef[]} defs */
  function build(defs) {
    builtFor = defs;
    items = defs.map((def) => {
      const cells = patternCells(def.positions).map((st) => el(doc, 'span', { attrs: { class: `pattern-cell pattern-${st}`, 'data-state': st, 'aria-hidden': 'true' } }, st === 'free' ? 'FREE' : ''));
      const boxEl = /** @type {HTMLInputElement} */ (el(doc, 'input', {
        attrs: { type: 'checkbox', name: 'pattern', 'data-role': 'pattern-check', 'aria-label': def.label },
        on: {
          change: () => {
            if (shown === null) return;
            draft = { roundId: shown.roundId, baseRevision: draft?.baseRevision ?? shown.baseRevision, picked: items.filter((x) => x.box.checked).map((x) => x.def.id) };
            formError.textContent = '';
            again();
          },
        },
      }));
      const grid = el(doc, 'span', { attrs: { class: 'pattern-grid', role: 'img', 'aria-label': `${def.label}: ${def.numbersNeeded} numbers` } }, cells);
      const name = el(doc, 'span', { attrs: { class: 'pattern-name' } }, def.label);
      const item = el(doc, 'label', { attrs: { class: 'pattern-item', 'data-role': 'pattern-item', 'data-kind': def.id } }, boxEl, grid, name);
      return { def, item, box: boxEl, grid, name };
    });
  }

  /** Drops the draft and empties the PIN and what the form said. */
  function clear() {
    draft = null;
    pinField.value = '';
    formError.textContent = '';
  }

  /** What a save came to. A definite answer drops the draft, except a refusal that leaves it worth another try. @param {SaveOutcome} o */
  function apply(o) {
    if (o.kind === 'saved' || o.kind === 'replayed' || o.kind === 'conflict' || o.kind === 'changed' || o.kind === 'gone') draft = null;
    again();
  }

  /** @param {DashboardState} s */
  function update(s) {
    last = s;
    if (s.sessionInfo !== sessionKey) { // another session: nothing of the last one stays
      sessionKey = s.sessionInfo;
      clear();
    }
    const live = liveRoundOf(s);
    const c = patternChoice(s, live);
    if (c.kind === 'none' || live === null) {
      shown = null;
      place(doc, element, []);
      return;
    }
    const st = patternStateOf(s);
    const cur = st.current;
    if (draft !== null && (draft.roundId !== live.round.id || c.kind !== 'edit')) draft = null; // another round, or no longer editable
    const loading = s.busy[PATTERNS_BUSY] === true;
    loadError.show(st.loadError ? `The winning patterns could not be loaded: ${st.loadError}` : '', loading);
    const failed = st.loadError ? [loadError.element] : [];
    if (st.defs === null || cur === null || cur.roundId !== live.round.id) {
      shown = null;
      status.textContent = loading ? 'Loading the winning patterns…' : 'The winning patterns are not loaded yet.';
      place(doc, box, [status, ...failed]);
      place(doc, element, [card]);
      return;
    }
    if (builtFor !== st.defs) build(st.defs);
    const sel = cur.selection;
    const editing = c.kind === 'edit' && !sel.locked;
    const usePrevious = editing && draft === null && sel.revision === 0 && cur.previous !== null;
    const picked = draft !== null ? draft.picked : usePrevious && cur.previous !== null ? cur.previous.patterns : sel.patterns;
    const busy = s.busy[PATTERN_SAVE_BUSY] === true;
    shown = editing ? { roundId: live.round.id, roundNumber: live.round.roundNumber, baseRevision: draft?.baseRevision ?? sel.revision } : null;

    for (const x of items) {
      const on = picked.includes(x.def.id);
      x.box.checked = on;
      x.box.disabled = !editing || busy;
      x.item.setAttribute('data-state', on ? 'picked' : 'not-picked');
      x.item.setAttribute('class', on ? 'pattern-item pattern-picked' : 'pattern-item');
      place(doc, x.item, [editing ? x.box : null, x.grid, x.name]); // a reader gets no checkbox
    }
    const visible = editing ? items : items.filter((x) => sel.patterns.includes(x.def.id)); // a reader sees what is saved
    place(doc, list, visible.map((x) => x.item));

    status.textContent = savedText(sel, s.sessionInfo?.userId ?? null, /** @type {{ overview?: { day?: { timeZone?: unknown } } } | null} */ (s.overview)?.overview?.day?.timeZone);
    const iv = intervalText(live.round, cur.intervalMs);
    interval.textContent = iv ?? '';
    prefill.textContent = usePrevious && cur.previous !== null ? prefillText(cur.previous.roundNumber) : '';
    changed.textContent = draft !== null && draft.baseRevision !== sel.revision
      ? `The saved selection changed to revision ${sel.revision} after you started. Your unsaved choice is kept; saving it is refused until you discard it.`
      : '';
    submit.disabled = busy;
    discard.disabled = busy || draft === null;
    pinField.disabled = busy;
    submit.textContent = busy ? 'Saving…' : 'Save winning patterns';
    element.setAttribute('aria-busy', busy ? 'true' : 'false');
    place(doc, box, [
      ...failed,
      status,
      sel.locked ? lockedLine : null,
      iv === null ? null : interval,
      usePrevious ? prefill : null,
      changed.textContent === '' ? null : changed,
      visible.length > 0 ? list : null,
      editing ? form : null,
    ]);
    place(doc, element, [card]);
  }

  return { element, update, clear };
}
