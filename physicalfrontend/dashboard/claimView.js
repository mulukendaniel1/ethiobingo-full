// @ts-check
// The claims card (W1e), on the Round tab below the winning patterns card. Built once and updated in place. Text only (dom.js). It
// sends nothing itself: the form calls a handler and claimActions.js does the work.
//   win      while the live round has a detected win: "Possible BINGO", its status badge (pending, verified, rejected), the round
//            number, the completing ball, when it was detected and every candidate cartela with its printed code and patterns.
//            W2: the main admin (win.declare) confirms with one fingerprint field per candidate and the PIN, or rejects with a
//            reason and the PIN (claimRules.js decisionChoice). Anyone else sees the buttons disabled. The PIN and fingerprint
//            fields are emptied at once on submit; nothing typed is kept or shown. The TV shows "Checking a possible BINGO"
//            meanwhile, never a cartela. A cancelled round's board stays readable after the live round ended.
//   check    a cartela number or printed code; the answer is the server's own (claimActions.js says it). Offered with claim.check
//            while the round is drawing, paused or win_pending. While a check runs the form is disabled.
//   claims   the newest checks: cartela number and code, draw count, status badge, duplicate count, when. Never a player, a
//            seller or a request id (D9).
//   clear()  empties the cartela field and what the form said; dashboard.js calls it on a session change, when the Round tab is
//            left and on pagehide. A new session also clears it here on the next update.
// Nothing is sent again by itself.

import { el, setChildren } from './dom.js';
import { emptyState, sectionError, statusBadge } from './components.js';
import { formatTimestamp } from './timeFormat.js';
import { CARTELA_PROBLEM, DECISION_TEXT, REJECT_REASON_MAX, REJECT_REASON_MIN, TV_TEXT, ballText, checkCartelaInput, checkFingerprint, checkRejectReason, claimChoice, decisionChoice, duplicateText, statusOf } from './claimRules.js';
import { CLAIMS_BUSY, CLAIM_CHECK_BUSY, WIN_DECISION_BUSY, claimStateOf } from './claimActions.js';
import { PIN_LENGTH, PIN_PROBLEM, checkPinFormat } from './pinRules.js';
import { patternStateOf } from './patternActions.js';
import { liveRoundOf } from './roundActions.js';

/** @typedef {import('./store.js').DashboardState} DashboardState */
/** @typedef {import('./claimActions.js').CheckOutcome} CheckOutcome */
/** @typedef {import('./claimActions.js').DecisionOutcome} DecisionOutcome */

/**
 * @typedef {object} ClaimHandlers
 * @property {(roundId: string, roundNumber: number, cartela: number | string) => Promise<CheckOutcome>} onCheck  POST /rounds/:id/claims
 * @property {() => Promise<unknown>} onReload  the board again (after a load failed)
 * @property {(roundId: string, roundNumber: number, what: { kind: 'confirm', cards: { cartela: number, fingerprint: string }[] } | { kind: 'reject', reason: string }, pin: string) => Promise<DecisionOutcome>} [onDecide]  W2
 */

/** @param {Document} doc @param {Element} parent @param {readonly (Node | null)[]} nodes */
function place(doc, parent, nodes) {
  const want = /** @type {Node[]} */ (nodes.filter((n) => n !== null));
  const now = parent.childNodes;
  if (want.length === now.length && want.every((n, i) => now[i] === n)) return; // unchanged: a focused input keeps its focus
  setChildren(doc, parent, want);
}

/**
 * @param {Document} doc
 * @param {ClaimHandlers} h
 * @returns {{ element: HTMLElement, update: (s: DashboardState) => void, clear: () => void }}
 */
export function buildClaimCard(doc, h) {
  /** @type {DashboardState | null} */ let last = null;
  /** @type {unknown} */ let sessionKey = null;
  /** @type {{ roundId: string, roundNumber: number } | null} */ let shown = null; // the round the form checks
  const again = () => {
    if (last !== null) update(last);
  };

  const status = el(doc, 'p', { attrs: { 'data-role': 'claim-status' } });
  const loadError = sectionError(doc, 'claim-load-error', 'Claims', () => void h.onReload());

  // the detected win
  const winBadge = el(doc, 'span', { attrs: { 'data-role': 'win-badge' } });
  const winRound = el(doc, 'p', { attrs: { 'data-role': 'win-round' } });
  const winBall = el(doc, 'p', { attrs: { 'data-role': 'win-ball' } });
  const winList = el(doc, 'ul', { attrs: { 'data-role': 'win-cartelas' } });
  /** @type {'confirm' | 'reject' | null} */ let opened = null; // W2: the decision form shown
  /** @type {{ roundId: string, roundNumber: number, cartelas: number[] } | null} */ let offer = null;
  const confirmBtn = /** @type {HTMLButtonElement} */ (el(doc, 'button', { attrs: { type: 'button', 'data-role': 'win-confirm' }, on: { click: () => openForm('confirm') } }, 'Confirm…'));
  const rejectBtn = /** @type {HTMLButtonElement} */ (el(doc, 'button', { attrs: { type: 'button', class: 'secondary', 'data-role': 'win-reject' }, on: { click: () => openForm('reject') } }, 'Reject…'));
  confirmBtn.disabled = true; // enabled only for the main admin while the win is pending (update)
  rejectBtn.disabled = true;
  const decision = el(doc, 'p', { attrs: { class: 'note', 'data-role': 'win-decision' } }, DECISION_TEXT);
  const tvLine = el(doc, 'p', { attrs: { class: 'note', 'data-role': 'win-tv' } }, TV_TEXT);
  const decideError = el(doc, 'p', { attrs: { class: 'note', 'aria-live': 'polite', 'data-role': 'win-decide-error' } });
  const fpBox = el(doc, 'div', { attrs: { 'data-role': 'win-fingerprints' } });
  /** @type {Map<number, HTMLInputElement>} */ const fpFields = new Map();
  const reasonField = /** @type {HTMLInputElement} */ (el(doc, 'input', { attrs: { id: 'win-reason', name: 'win-reason', type: 'text', autocomplete: 'off', 'data-role': 'win-reason' } }));
  const reasonBox = el(doc, 'div', {}, el(doc, 'label', { attrs: { for: 'win-reason' } }, `Reason for rejecting (${REJECT_REASON_MIN} to ${REJECT_REASON_MAX} characters)`), reasonField);
  const decidePin = /** @type {HTMLInputElement} */ (el(doc, 'input', {
    attrs: { id: 'win-pin', name: 'win-pin', type: 'password', inputmode: 'numeric', autocomplete: 'current-password', spellcheck: 'false', maxlength: String(PIN_LENGTH), 'data-role': 'win-pin' },
  }));
  const decideSubmit = /** @type {HTMLButtonElement} */ (el(doc, 'button', { attrs: { type: 'submit', 'data-role': 'win-decide-submit' } }));
  const decideBack = /** @type {HTMLButtonElement} */ (el(doc, 'button', { attrs: { type: 'button', class: 'secondary', 'data-role': 'win-decide-back' }, on: { click: () => { closeForm(); again(); } } }, 'Back'));
  const decideForm = el(doc, 'form', {
    attrs: { novalidate: true, 'aria-label': 'Decide the possible BINGO', 'data-role': 'win-decide-form' },
    on: { submit: (e) => { e.preventDefault(); submitDecision(); } },
  }, fpBox, reasonBox, el(doc, 'label', { attrs: { for: 'win-pin' } }, 'Your PIN'), decidePin, el(doc, 'div', { attrs: { class: 'header-controls' } }, decideSubmit, decideBack), decideError);
  const decideSlot = el(doc, 'div', { attrs: { 'data-role': 'win-decide-slot' } });
  const winPanel = el(doc, 'section', { attrs: { 'aria-label': 'Possible BINGO', 'data-role': 'win-panel' } },
    el(doc, 'h4', {}, 'Possible BINGO'), winBadge, winRound, winBall, winList, el(doc, 'div', { attrs: { class: 'header-controls' } }, confirmBtn, rejectBtn), decideSlot, decision, tvLine);

  /** W2: opens the confirm or reject form for the win offered now. @param {'confirm' | 'reject'} kind */
  function openForm(kind) {
    if (offer === null || h.onDecide === undefined) return;
    closeForm();
    opened = kind;
    for (const n of offer.cartelas) {
      fpFields.set(n, /** @type {HTMLInputElement} */ (el(doc, 'input', { attrs: { id: `win-fp-${n}`, type: 'text', autocomplete: 'off', spellcheck: 'false', maxlength: '12', 'data-role': 'win-fingerprint', name: `win-fp-${n}` } })));
    }
    setChildren(doc, fpBox, kind === 'confirm' ? offer.cartelas.map((n) => el(doc, 'div', {}, el(doc, 'label', { attrs: { for: `win-fp-${n}` } }, `Fingerprint printed on cartela ${n}`), /** @type {HTMLInputElement} */ (fpFields.get(n)))) : []);
    again();
  }

  /** W2: closes the decision form; every field is emptied. */
  function closeForm() {
    opened = null;
    for (const f of fpFields.values()) f.value = '';
    fpFields.clear();
    setChildren(doc, fpBox, []);
    reasonField.value = '';
    decidePin.value = '';
    decideError.textContent = '';
  }

  /** W2: reads the form, empties the PIN and fingerprint fields at once, checks as the backend does, then sends. */
  function submitDecision() {
    if (decideSubmit.disabled || offer === null || opened === null || h.onDecide === undefined) return;
    const pin = decidePin.value;
    decidePin.value = '';
    const typed = [...fpFields.entries()].map(([n, f]) => ({ n, v: f.value }));
    for (const f of fpFields.values()) f.value = '';
    decideError.textContent = '';
    /** @type {{ kind: 'confirm', cards: { cartela: number, fingerprint: string }[] } | { kind: 'reject', reason: string }} */ let what;
    if (opened === 'confirm') {
      /** @type {{ cartela: number, fingerprint: string }[]} */ const cards = [];
      for (const x of typed) {
        const c = checkFingerprint(x.v);
        if (!c.ok) {
          decideError.textContent = `Enter the 8-character fingerprint printed on cartela ${x.n} (0-9 and a-f).`;
          return;
        }
        cards.push({ cartela: x.n, fingerprint: c.fingerprint });
      }
      what = { kind: 'confirm', cards };
    } else {
      const r = checkRejectReason(reasonField.value);
      if (!r.ok) {
        decideError.textContent = `Enter a reason of ${REJECT_REASON_MIN} to ${REJECT_REASON_MAX} characters.`;
        return;
      }
      what = { kind: 'reject', reason: r.reason };
    }
    const f = checkPinFormat(pin);
    if (!f.ok) {
      decideError.textContent = pin === '' ? 'Enter your PIN.' : `The PIN ${PIN_PROBLEM[f.reason]}.`;
      return;
    }
    void h.onDecide(offer.roundId, offer.roundNumber, what, f.pin).then((o) => {
      if (o.kind === 'decided' || o.kind === 'unknown') closeForm();
      again();
    });
  }

  // the check form
  const formError = el(doc, 'p', { attrs: { class: 'note', 'aria-live': 'polite', 'data-role': 'claim-form-error' } });
  const cartelaField = /** @type {HTMLInputElement} */ (el(doc, 'input', {
    attrs: { id: 'claim-cartela', name: 'claim-cartela', type: 'text', inputmode: 'text', autocomplete: 'off', spellcheck: 'false', maxlength: '12', 'data-role': 'claim-cartela' },
  }));
  const submit = /** @type {HTMLButtonElement} */ (el(doc, 'button', { attrs: { type: 'submit', 'data-role': 'claim-submit' } }));
  const form = el(doc, 'form', {
    attrs: { novalidate: true, 'aria-label': 'Check a claimed cartela', 'data-role': 'claim-form' },
    on: {
      submit: (e) => {
        e.preventDefault();
        if (submit.disabled || shown === null) return;
        formError.textContent = '';
        const c = checkCartelaInput(cartelaField.value);
        if (!c.ok) {
          formError.textContent = CARTELA_PROBLEM[c.code];
          return;
        }
        void h.onCheck(shown.roundId, shown.roundNumber, c.cartela).then((o) => {
          if (o.kind === 'checked' || o.kind === 'gone') cartelaField.value = '';
          again();
        });
      },
    },
  },
  el(doc, 'label', { attrs: { for: 'claim-cartela' } }, 'Cartela number or printed code'), cartelaField, el(doc, 'div', { attrs: { class: 'header-controls' } }, submit));

  // the checks
  const list = el(doc, 'ul', { attrs: { 'data-role': 'claim-list' } });
  const none = emptyState(doc, 'claim-empty', 'No claim checked in this round yet.');
  const more = el(doc, 'p', { attrs: { class: 'note', 'data-role': 'claim-more' } });

  const box = el(doc, 'div', { attrs: { 'data-role': 'claim-box' } });
  const card = el(doc, 'article', { attrs: { class: 'card', 'data-role': 'claim-card' } }, el(doc, 'h3', {}, 'Claims and winners'), box, formError);
  const element = el(doc, 'div', { attrs: { 'data-role': 'claim-panel' } });

  /** Empties the cartela field and what the form said. */
  function clear() {
    cartelaField.value = '';
    formError.textContent = '';
    closeForm(); // W2
  }

  /** @param {DashboardState} s */
  function update(s) {
    last = s;
    if (s.sessionInfo !== sessionKey) { // another session: nothing of the last one stays
      sessionKey = s.sessionInfo;
      clear();
    }
    const live = liveRoundOf(s);
    const c = claimChoice(s, live);
    const st = claimStateOf(s);
    const board = st.board;
    const ended = live === null && c.kind === 'none' && s.sessionStatus === 'signed_in' && (s.sessionInfo?.actions ?? []).includes('claim.check')
      && board !== null && board.detection !== null && board.round.state === 'cancelled'; // W2: a rejected BINGO's board stays readable
    if (ended && board !== null) {
      shown = null;
      offer = null;
      if (opened !== null) closeForm();
      showBoard(s, board, null, []);
      return;
    }
    if (c.kind === 'none' || live === null) {
      shown = null;
      offer = null;
      if (opened !== null) closeForm();
      place(doc, element, []);
      return;
    }
    const loading = s.busy[CLAIMS_BUSY] === true;
    loadError.show(st.loadError ? `The claims could not be loaded: ${st.loadError}` : '', loading);
    const failed = st.loadError ? [loadError.element] : [];
    const busy = s.busy[CLAIM_CHECK_BUSY] === true;
    shown = c.kind === 'check' ? { roundId: live.round.id, roundNumber: live.round.roundNumber } : null;
    submit.disabled = busy;
    cartelaField.disabled = busy;
    submit.textContent = busy ? 'Checking…' : 'Check cartela';
    element.setAttribute('aria-busy', busy ? 'true' : 'false');
    if (board === null || board.round.id !== live.round.id) {
      status.textContent = loading ? 'Loading the claims…' : 'The claims are not loaded yet.';
      place(doc, box, [...failed, status, c.kind === 'check' ? form : null]);
      place(doc, element, [card]);
      return;
    }

    showBoard(s, board, c.kind === 'check' ? form : null, failed);
  }

  /**
   * The board: the detected win with the decision controls, the form, the checks.
   * @param {DashboardState} s @param {NonNullable<ReturnType<typeof claimStateOf>['board']>} board @param {Node | null} formNode @param {Node[]} failed
   */
  function showBoard(s, board, formNode, failed) {
    const d = decisionChoice(s, board); // W2
    const nextOffer = d.kind === 'offer' && h.onDecide !== undefined ? { roundId: d.roundId, roundNumber: d.roundNumber, cartelas: d.cartelas } : null;
    if (opened !== null && (nextOffer === null || offer === null || nextOffer.roundId !== offer.roundId)) closeForm();
    offer = nextOffer;
    const deciding = s.busy[WIN_DECISION_BUSY] === true;
    confirmBtn.disabled = offer === null || deciding;
    rejectBtn.disabled = offer === null || deciding;
    decideSubmit.disabled = deciding;
    decideSubmit.textContent = deciding ? 'Sending…' : opened === 'reject' ? 'Reject this BINGO' : 'Confirm this BINGO';
    reasonBox.hidden = opened !== 'reject';
    place(doc, decideSlot, [opened === null ? null : decideForm]);
    const defs = patternStateOf(s).defs ?? [];
    /** @param {readonly string[]} ids */
    const patternNames = (ids) => ids.map((id) => defs.find((d) => d.id === id)?.label ?? id).join(', ');

    const det = board.detection;
    if (det !== null) {
      const b = statusOf(det.status);
      setChildren(doc, winBadge, [statusBadge(doc, b.tone, b.text)]);
      winRound.textContent = `Round ${board.round.roundNumber}, detected ${formatTimestamp(det.detectedAt)}`;
      winBall.textContent = `Completed by ball ${det.drawSeq}: ${ballText(det.ball)}`;
      setChildren(doc, winList, det.cartelas.map((x) => el(doc, 'li', { attrs: { 'data-role': 'win-cartela' } },
        el(doc, 'strong', {}, `Cartela ${x.cartelaNumber}`), ` ${x.cartelaCode}: ${patternNames(x.patterns)}`)));
    }

    setChildren(doc, list, board.claims.map((x) => {
      const b = statusOf(x.status);
      const dup = duplicateText(x.duplicates);
      return el(doc, 'li', { attrs: { 'data-role': 'claim-item', 'data-kind': x.status } },
        el(doc, 'strong', {}, `Cartela ${x.cartelaNumber}`), ` ${x.cartelaCode}, after ${x.drawCount} ${x.drawCount === 1 ? 'ball' : 'balls'} `,
        statusBadge(doc, b.tone, b.text),
        dup === '' ? null : el(doc, 'span', { attrs: { class: 'note', 'data-role': 'claim-duplicates' } }, ` ${dup}`),
        el(doc, 'span', { attrs: { class: 'note' } }, ` ${formatTimestamp(x.checkedAt)}`));
    }));
    more.textContent = board.total > board.claims.length ? `Showing the newest ${board.claims.length} of ${board.total} checks.` : '';
    status.textContent = board.claims.length === 0 ? '' : `${board.total} ${board.total === 1 ? 'cartela' : 'cartelas'} checked in round ${board.round.roundNumber}.`;

    place(doc, box, [
      ...failed,
      det === null ? null : winPanel,
      formNode,
      status.textContent === '' ? null : status,
      board.claims.length === 0 ? none : list,
      more.textContent === '' ? null : more,
    ]);
    place(doc, element, [card]);
  }

  return { element, update, clear };
}
