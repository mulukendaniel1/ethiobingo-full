// @ts-check
// The TV display page (Stage 4K-b). Read only: its one network call is GET /tv/events (tvStream.js); it has no forms, no inputs
// and one button (Full screen). Everything shown is written with textContent, never as HTML.
// The operator dashboard opens this page in a second window (same browser, same origin, same operator session: tvSession.js)
// and the operator drags it to the HDMI/VGA screen and presses Full screen (browsers only allow fullscreen after a click or key).
// Each new ball is also announced from ../sounds/ (tvAudio.js); browsers allow that sound only after the same click or key.
// P5-I: once the main admin confirms the win, the header shows the winning cartela numbers (#winners) and the win sound plays once.
import { audioAction, createAnnouncer } from './tvAudio.js';
import { COLUMNS, apply, initialState, view } from './tvModel.js';
import { createTvStream } from './tvStream.js';
import { readOperatorToken } from './tvSession.js';

/** @param {string} id @returns {HTMLElement} */
function el(id) {
  const e = document.getElementById(id);
  if (e === null) throw new Error(`missing #${id}`);
  return e;
}

const apiBase = document.querySelector('meta[name="physical-api-base"]')?.getAttribute('content') ?? '';
const root = el('tv');
const statusEl = el('status');
const winnersEl = el('winners'); // P5-I
const currentEl = el('current');
const letterEl = el('current-letter');
const numberEl = el('current-number');
const countEl = el('count');
const previousCallEl = el('previous-call');
const remainingEl = el('remaining');
const letterCountsEl = el('letter-counts');
const previousEl = el('previous');
const banner = el('banner');
const fullscreenButton = el('fullscreen');
const soundHint = el('sound-hint');

// S4-TV-UI-1 figures, all derived from the model's view: total calls is its count, numbers remaining is BALLS minus that count,
// the previous call is the first of its previous balls, and each letter's count is the drawn balls in that letter's 15 numbers.
const BALLS = COLUMNS.length * 15; // 75

/** @type {Map<number, HTMLElement>} */
const cells = new Map();
/** @type {Array<{ readonly first: number, readonly count: HTMLElement }>} */
const letterCounts = [];
for (const [letter, first] of COLUMNS) {
  const item = document.createElement('li');
  item.dataset['letter'] = letter;
  const tile = document.createElement('span');
  tile.className = 'lc-letter';
  tile.textContent = letter;
  const count = document.createElement('span');
  count.className = 'lc-count';
  const of = document.createElement('span');
  of.className = 'lc-of';
  of.textContent = 'of 15';
  item.append(tile, count, of);
  letterCountsEl.append(item);
  letterCounts.push({ first, count });

  const row = document.createElement('div');
  row.className = 'row';
  row.dataset['letter'] = letter;
  const head = document.createElement('div');
  head.className = 'letter';
  head.textContent = letter;
  row.append(head);
  for (let n = first; n < first + 15; n += 1) {
    const cell = document.createElement('div');
    cell.className = 'cell';
    cell.textContent = String(n);
    row.append(cell);
    cells.set(n, cell);
  }
  el('board').append(row);
}

let state = initialState();

function render() {
  const v = view(state);
  root.dataset['status'] = v.statusKey;
  statusEl.textContent = v.status;
  winnersEl.hidden = v.winners.length === 0; // P5-I: confirmed winners only (tvModel.js)
  winnersEl.textContent = v.winnerLine;
  letterEl.textContent = v.current === null ? '' : v.current.label.slice(0, 1);
  // The ball colour comes from its letter (tv.css); no ball, no colour.
  if (v.current === null) delete currentEl.dataset['letter'];
  else currentEl.dataset['letter'] = v.current.label.slice(0, 1);
  numberEl.textContent = v.current === null ? '–' : String(v.current.number);
  countEl.textContent = String(v.count);
  remainingEl.textContent = String(BALLS - v.count);
  previousCallEl.textContent = v.previous[0]?.label ?? '–';
  previousEl.replaceChildren(...v.previous.map((b) => {
    const li = document.createElement('li');
    li.title = b.label;
    li.dataset['letter'] = b.label.slice(0, 1);
    const letter = document.createElement('span');
    letter.className = 'prev-letter';
    letter.textContent = b.label.slice(0, 1);
    const number = document.createElement('span');
    number.className = 'prev-number';
    number.textContent = String(b.number);
    li.append(letter, number);
    return li;
  }));
  for (const { first, count } of letterCounts) {
    let k = 0;
    for (const n of v.drawn) if (n >= first && n < first + 15) k += 1;
    count.textContent = String(k);
  }
  for (const [n, cell] of cells) {
    cell.classList.toggle('drawn', v.drawn.has(n));
    cell.classList.toggle('latest', v.current !== null && v.current.number === n);
  }
}

// ---- number sound ----------------------------------------------------------------------------------------------------------

/** @type {Readonly<Record<string, string>>} */
const SOUND_HINT_TEXT = Object.freeze({
  locked: 'Click anywhere or press a key to turn on the number sound',
  blocked: 'Sound is blocked by the browser: click anywhere or press a key to turn it on',
});

/** @param {import('./tvAudio.js').SoundState} s */
function showSound(s) {
  soundHint.hidden = s === 'on';
  soundHint.dataset['kind'] = s;
  soundHint.textContent = SOUND_HINT_TEXT[s] ?? '';
}

const audio = new Audio();
audio.preload = 'auto';
const announcer = createAnnouncer({ audio, onState: showSound });
const unlockSound = () => announcer.unlock();
document.addEventListener('pointerdown', unlockSound);
document.addEventListener('keydown', unlockSound);

/** @type {Readonly<Record<string, string>>} */
const BANNER_TEXT = Object.freeze({
  no_session: 'Not connected to an operator session',
  connecting: 'Connecting…',
  reconnecting: 'Reconnecting…',
  session_ended: 'Session ended: sign in again on the operator screen',
  forbidden: 'This account cannot show the TV screen',
  stopped: 'Stopped',
});

/** @param {string} status */
function showStatus(status) {
  if (status === 'live') {
    banner.hidden = true;
    root.classList.remove('stale');
    return;
  }
  banner.hidden = false;
  banner.dataset['kind'] = status;
  banner.textContent = BANNER_TEXT[status] ?? '';
  // Reconnecting keeps the last board, dimmed. A lost session or no session shows no game state at all.
  root.classList.add('stale');
  if (status === 'no_session' || status === 'session_ended' || status === 'forbidden') {
    announcer.reset();
    state = initialState();
    render();
  } else {
    announcer.stop(); // connecting, reconnecting, stopped: the stream is being reset
  }
}

const stream = createTvStream({
  url: `${apiBase}/tv/events`,
  readToken: readOperatorToken,
  onMessage: (msg) => {
    const before = state;
    state = apply(state, msg);
    render();
    announcer.apply(audioAction(before, state, msg));
    if (state.resync) {
      state = { ...initialState(), roundId: state.roundId, state: state.state, drawn: state.drawn, winners: state.winners, winnerPatterns: state.winnerPatterns };
      return { resync: true };
    }
    return undefined;
  },
  onStatus: (status) => showStatus(status),
});

// ---- full screen, cursor and screen sleep ----------------------------------------------------------------------------------

async function enterFullscreen() {
  try {
    if (document.fullscreenElement === null) await document.documentElement.requestFullscreen({ navigationUI: 'hide' });
  } catch {
    /* refused by the browser: the page still works in a window */
  }
}
fullscreenButton.addEventListener('click', () => void enterFullscreen());
document.addEventListener('keydown', (e) => {
  if ((e.key === 'f' || e.key === 'F') && !e.ctrlKey && !e.metaKey && !e.altKey) void enterFullscreen();
});
document.addEventListener('fullscreenchange', () => {
  document.body.classList.toggle('fullscreen', document.fullscreenElement !== null);
  void keepAwake();
});

/** @type {ReturnType<typeof setTimeout> | null} */ let idle = null;
document.addEventListener('mousemove', () => {
  document.body.classList.remove('idle');
  if (idle !== null) clearTimeout(idle);
  idle = setTimeout(() => document.body.classList.add('idle'), 3000);
});

/** @type {WakeLockSentinel | null} */ let wakeLock = null;
async function keepAwake() {
  try {
    if (document.visibilityState === 'visible' && (wakeLock === null || wakeLock.released) && 'wakeLock' in navigator) {
      wakeLock = await navigator.wakeLock.request('screen');
    }
  } catch {
    /* not allowed here: the screen may blank by the laptop's own power settings */
  }
}
document.addEventListener('visibilitychange', () => void keepAwake());

render();
showSound(announcer.state);
showStatus('connecting');
void keepAwake();
stream.start();
