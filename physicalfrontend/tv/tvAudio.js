// @ts-check
// The TV display's number announcements: B1 to O75, one recorded voice file per ball in ../sounds/ (B7.mp3, I20.mp3, ...).
// No DOM, no network call of its own: the page hands it one audio element and the browser loads the file as media.
//   - only a ball the model has just accepted from a live draw.number is announced, never a ball from a snapshot, a replayed id
//     or a repeat (the model ignores those, so the drawn list does not grow), and never the same ball twice in a round;
//   - a burst of draws (a reconnect that replays what was missed) waits settleMs and announces only the newest ball;
//   - latest wins: a new announcement stops the one playing; an older clip's late answer from play() changes nothing;
//   - pause, cancel, a finished round, a stream reset or a lost session stop the sound; a resume replays nothing;
//   - browsers refuse sound until the viewer clicks or presses a key on the page: the page shows a hint, and unlock() (called from
//     that click or key) turns sound on for the next ball. A refused ball is dropped, not played late.
// P5-I win sound (bingowin.mp3): only when a live win.determined moved the round on screen to won with its winners; never from
// a snapshot (a reload or a reconnect too old for the replay), a replayed id the model ignored, a detection or a rejection; and at
// most once per round, whatever arrives later. It stops a ball that is waiting or playing.
// Nothing is stored and nothing is logged.
import { COLUMNS, isBall } from './tvModel.js';

/** @typedef {import('./tvModel.js').TvState} TvState */
/** @typedef {import('./tvModel.js').TvMessage} TvMessage */
/** @typedef {{ kind: 'announce', roundId: string, number: number } | { kind: 'win', roundId: string } | { kind: 'stop' } | { kind: 'reset' }} AudioAction */
/** @typedef {'locked' | 'on' | 'blocked'} SoundState  locked: no click or key yet; blocked: the browser refused a ball */
/**
 * @typedef {object} AudioLike  the one HTMLAudioElement of the page, or a fake in the tests
 * @property {string} src
 * @property {boolean} muted
 * @property {() => void} pause
 * @property {() => Promise<void> | void} play
 */
/**
 * @typedef {object} AnnouncerOptions
 * @property {AudioLike} audio
 * @property {string} [baseUrl]    default '../sounds/'
 * @property {number} [settleMs]   default 150
 * @property {(state: SoundState) => void} [onState]
 */

export const SOUND_BASE = '../sounds/';
export const SETTLE_MS = 150;
export const WIN_SOUND = 'bingowin.mp3'; // P5-I
const WON_KEPT = 50; // the rounds whose win sound has played, newest kept

/** The file of a ball, from the board's columns: 7 -> B7.mp3, 75 -> O75.mp3. @param {number} n */
export function soundFile(n) {
  if (!isBall(n)) throw new RangeError('not a ball');
  return `${COLUMNS[Math.floor((n - 1) / 15)]?.[0]}${n}.mp3`;
}

/**
 * What the sound does after the model applied one message.
 * @param {TvState} prev  the state before apply()
 * @param {TvState} next  the state after apply()
 * @param {TvMessage} msg
 * @returns {AudioAction | null}
 */
export function audioAction(prev, next, msg) {
  if (next.roundId !== prev.roundId) return { kind: 'reset' }; // another round, or none: forget what was announced
  // P5-I: the live confirmation of the round on screen, accepted by the model (a replayed id leaves the state as it was).
  if (msg.type === 'win.determined' && !next.resync && next.roundId !== null && prev.state !== 'won' && next.state === 'won' && next.winners.length > 0) {
    return { kind: 'win', roundId: next.roundId };
  }
  if (next.resync || msg.type === 'game.snapshot' || next.state !== 'drawing') return { kind: 'stop' };
  if (msg.type !== 'draw.number' || next.roundId === null || next.drawn.length !== prev.drawn.length + 1) return null;
  const n = next.drawn.at(-1);
  const d = msg.data;
  const sent = typeof d === 'object' && d !== null ? /** @type {Record<string, unknown>} */ (d)['number'] : undefined;
  return n !== undefined && sent === n ? { kind: 'announce', roundId: next.roundId, number: n } : null;
}

/** @param {AnnouncerOptions} opts */
export function createAnnouncer(opts) {
  const { audio } = opts;
  const baseUrl = opts.baseUrl ?? SOUND_BASE;
  const settleMs = opts.settleMs ?? SETTLE_MS;
  /** @type {SoundState} */ let soundState = 'locked';
  /** @type {string | null} */ let roundId = null;
  /** @type {Set<number>} */ const announced = new Set();
  /** @type {number | null} */ let pending = null;
  /** @type {ReturnType<typeof setTimeout> | null} */ let timer = null;
  let generation = 0; // every play and every stop moves it on: an answer for an older generation is ignored
  let active = false; // something is pending or may be playing

  /** @param {SoundState} s */
  const setState = (s) => {
    if (s === soundState) return;
    soundState = s;
    opts.onState?.(s);
  };

  /** @type {string[]} the rounds whose win sound has played (P5-I): never twice for one round, not even after a reset */
  const won = [];

  /** @param {string} file */
  const playNow = (file) => {
    generation += 1;
    const g = generation;
    audio.pause();
    audio.muted = false;
    audio.src = baseUrl + file;
    /** @type {Promise<void> | void} */ let p;
    try {
      p = audio.play();
    } catch {
      return;
    }
    p?.then(
      () => {
        if (g === generation) setState('on');
      },
      (/** @type {unknown} */ err) => {
        // NotAllowedError: no click or key yet. AbortError: a newer ball or a stop paused it. Anything else (a missing or
        // unreadable file): the ball is still on the screen, the sound is skipped.
        if (g !== generation) return;
        active = false;
        if (err instanceof Error && err.name === 'NotAllowedError') setState('blocked');
      },
    );
  };

  const stop = () => {
    if (timer !== null) clearTimeout(timer);
    timer = null;
    pending = null;
    if (!active) return;
    active = false;
    generation += 1;
    audio.pause();
  };

  /** @param {string} round @param {number} n */
  const announce = (round, n) => {
    if (!isBall(n)) return;
    if (round !== roundId) {
      stop();
      roundId = round;
      announced.clear();
    }
    if (announced.has(n)) return;
    announced.add(n);
    pending = n;
    active = true;
    if (timer !== null) clearTimeout(timer);
    timer = setTimeout(() => {
      timer = null;
      const ball = pending;
      pending = null;
      if (ball !== null) playNow(soundFile(ball));
    }, settleMs);
  };

  const reset = () => {
    stop();
    roundId = null;
    announced.clear();
  };

  /** P5-I: the win sound of a round, at once (no settle wait), once. @param {string} round */
  const win = (round) => {
    if (won.includes(round)) return;
    won.push(round);
    if (won.length > WON_KEPT) won.shift();
    stop();
    active = true;
    playNow(WIN_SOUND);
  };

  return {
    announce,
    win,
    stop,
    reset,
    /** @param {AudioAction | null} action */
    apply(action) {
      if (action === null) return;
      if (action.kind === 'announce') announce(action.roundId, action.number);
      else if (action.kind === 'win') win(action.roundId);
      else if (action.kind === 'stop') stop();
      else reset();
    },
    // From a click or a key on the page. Starting the element muted inside that gesture also unlocks it in browsers that unlock
    // per element; the next ball plays unmuted. A ball refused earlier is not played now.
    unlock() {
      if (soundState === 'on') return;
      setState('on');
      if (active) return;
      generation += 1;
      const g = generation;
      audio.muted = true;
      audio.src = baseUrl + soundFile(1);
      try {
        audio.play()?.then(
          () => {
            if (g === generation) audio.pause();
          },
          () => undefined,
        );
      } catch {
        /* nothing to unlock */
      }
    },
    get state() {
      return soundState;
    },
  };
}
