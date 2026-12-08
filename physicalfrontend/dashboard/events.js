// @ts-check
// Live operator events for the dashboard (Stage S3c-1). GET /events read through the frozen tv/tvStream.js, imported as it is.
// Events are SIGNALS, not data: a valid event only says which parts of the page to reload through the frozen api.js wrappers.
// PostgreSQL, through REST, stays the only source of what the page shows. Nothing from an event is ever rendered or stored.
//
// Checking (validateEvent). Every message is checked against the backend's own rules (physicalbackend/src/realtime/events.ts and
// auditEvents.ts; test/events.test.js checks them against those files). Only the 12 types the backend sends on the operator stream
// are accepted. 'session.created' is declared there but never sent, so it is unknown here. Invalid and unknown messages are
// counted and dropped: they change nothing on the page and trigger nothing.
//
// Event ids. On the wire an id is text. The frozen tvStream.js (parseSseBlock) hands over a number only for 1 to 15 decimal
// digits (always exact) and null for anything else, keeping its previous resume point. The backend writes ids only as safe
// integers and reads Last-Event-ID only as 1 to 15 digits (events.ts formatSseEvent, parseLastEventId). So a valid id here is
// 1 to 999999999999999: a number from tvStream.js, or the same value as canonical decimal text. It is kept as that text and ids
// are compared as text (length, then digits), so nothing is ever rounded. tvStream.js alone builds the Last-Event-ID header
// from its own last id; this module never sets, changes or clears it, never asks for a resync, and never invents an id.
//   null id     the event is still checked and, when valid, refreshes; it is never called a duplicate
//   duplicate   an id at or below the last one accepted on the same stream instance: ignored. A game.snapshot is never a
//               duplicate: the server sends one when it starts over (a new connection, or a resume point it cannot replay,
//               such as one above its high-water mark after a database reset), so a snapshot resets the baseline to its id.
//               A snapshot whose payload fails the check still resets the baseline (to its id when that id is valid, else to
//               none) but reloads nothing: otherwise the events after it, numbered from the new start, would all be dropped.
//   gaps        ids are NOT consecutive (audit records that are not events take numbers too): a gap means nothing
//   reconnect   the same instance resumes (tvStream.js sends its own last id) and keeps its baseline, so replayed events
//               already accepted are ignored; a new instance has no resume point and no baseline.
//
// Refreshing (createRefresher). Per part of the page at most one load runs and at most one more is queued behind it, so a burst
// of events (a long replay after a reconnect) costs at most two loads of each part. No timer is used anywhere in this module.
//
// The stream (createLiveUpdates). One tvStream instance at a time, bound to one session epoch: its token getter answers null as
// soon as that epoch ends, so it can never send a newer account's token. Statuses and messages of an instance that was stopped or
// replaced are ignored. The event callback never throws into tvStream.js and never asks it to resync.
//   live again after a break   one recovery refresh of every part (the server replays what was missed, or sends a snapshot)
//   session_ended (401)        the session is checked through REST (api.js handles a 401 there: expiry, back to sign-in).
//                              Still valid, or unknown: a replacement instance, at most maxReplacements per epoch, because a
//                              refused tvStream instance never retries its token. After that the stream stays off.
//   forbidden (403)            checked through REST: no longer allowed -> onNotAllowed (sign out). Otherwise the stream stays
//                              off with a message; it is never retried.
//   503 and network errors     tvStream.js's own backoff; nothing is added here.
// The dashboard plays no sound and takes no game action because of an event.
// W1e: win.detected (the round is win_pending, waiting for the main admin), claim.checked and claim.duplicate reload the claim
// board (the 'claims' part); the cartela numbers they carry are checked but never shown: the board reads them through REST.
// W2: win.determined (the main admin confirmed: the round is won) and win.rejected (the round is cancelled, every sale refunded)
// reload the overview, the round and the board, as win.detected does.
// P5-H: round.closed (the main admin closed the won round: it is settled). Each of the decisions, a cancel and a close reload the
// Money tab (the 'money' part).

import { createTvStream } from '../tv/tvStream.js';

export const OPERATOR_EVENT_TYPES = Object.freeze([
  'game.snapshot',
  'round.created',
  'round.started',
  'round.paused',
  'round.resumed',
  'round.cancelled',
  'draw.number',
  'sales.changed',
  'patterns.changed', // P5-C: a main admin saved a round's winning patterns: { roundId, revision }, never the patterns
  'win.detected', // W1d/W1e: { roundId, state: 'win_pending', drawMode, drawnCount, cartelas }
  'claim.checked', // W1e: { roundId, claimId, cartelaNumber, drawCount, result }, never the checker or the request
  'claim.duplicate', // W1e: { roundId, claimId, cartelaNumber, drawCount }: claimId names the original check
  'win.determined', // W2: { roundId, state: 'won', drawMode, drawnCount, cartelas }
  'win.rejected', // W2: { roundId, state: 'cancelled', drawMode, drawnCount }, never the reason
  'round.closed', // P5-H: { roundId, state: 'settled', drawMode, drawnCount }, never an amount
]);

const ROUND_STATES = Object.freeze(['selling', 'drawing', 'paused', 'win_pending', 'won', 'settled', 'cancelled']);
const CLAIM_RESULTS = Object.freeze(['not_registered', 'not_sold', 'not_won', 'candidate', 'winner']); // src/domain/claim.ts (W2: winner)
const CARTELA_MAX = 400; // src/domain/cartela.ts
const DRAW_MODES = Object.freeze(['auto', 'manual-server', 'manual-keyed']);
const ROUND_ID = /^[A-Za-z0-9_.:-]{1,64}$/; // auditEvents.ts ROUND_ID_RE
const MAX_EVENT_ID = 999_999_999_999_999; // 15 digits: what tvStream.js parses and the backend accepts as Last-Event-ID
const CANONICAL_ID = /^[1-9][0-9]{0,14}$/;
// The state each round event carries (the transition's `to`; round.recovered is sent as round.paused).
const ROUND_EVENT_STATE = /** @type {Readonly<Record<string, string>>} */ (Object.freeze({
  'round.created': 'selling',
  'round.started': 'drawing',
  'round.paused': 'paused',
  'round.resumed': 'drawing',
  'round.cancelled': 'cancelled',
  'win.detected': 'win_pending',
  'win.determined': 'won', // W2
  'win.rejected': 'cancelled', // W2
  'round.closed': 'settled', // P5-H
}));

export const REFRESH_KEYS = Object.freeze(['overview', 'liveRound', 'rounds', 'draws', 'sales', 'patterns', 'claims', 'money']);
const PLAN = /** @type {Readonly<Record<string, readonly string[]>>} */ (Object.freeze({
  'game.snapshot': REFRESH_KEYS,
  'round.created': Object.freeze(['overview', 'liveRound', 'rounds']),
  'round.started': Object.freeze(['overview', 'liveRound', 'rounds']),
  'round.paused': Object.freeze(['overview', 'liveRound', 'rounds']),
  'round.resumed': Object.freeze(['overview', 'liveRound', 'rounds']),
  'round.cancelled': Object.freeze(['overview', 'liveRound', 'rounds', 'money']), // P5-H: its refunds
  'draw.number': Object.freeze(['overview', 'draws']),
  'sales.changed': Object.freeze(['overview', 'sales']),
  'patterns.changed': Object.freeze(['patterns']),
  'win.detected': Object.freeze(['overview', 'liveRound', 'rounds', 'claims']),
  'claim.checked': Object.freeze(['claims']),
  'claim.duplicate': Object.freeze(['claims']),
  'win.determined': Object.freeze(['overview', 'liveRound', 'rounds', 'claims', 'money']), // W2; P5-H: its payouts
  'win.rejected': Object.freeze(['overview', 'liveRound', 'rounds', 'claims', 'money']), // W2; P5-H: its refunds
  'round.closed': Object.freeze(['overview', 'liveRound', 'rounds', 'money']), // P5-H
}));

export const DEFAULT_MAX_REPLACEMENTS = 2;

// ---- event ids -----------------------------------------------------------------------------------------------------------

/**
 * The canonical decimal string of an event id (1 to 999999999999999), null when there is none, or undefined when it is not
 * a valid id. tvStream.js hands over a number of 1 to 15 digits or null; the same value as canonical text is accepted too.
 * @param {unknown} id
 * @returns {string | null | undefined}
 */
export function eventIdOf(id) {
  if (id === null) return null;
  if (typeof id === 'number') return Number.isInteger(id) && id >= 1 && id <= MAX_EVENT_ID ? String(id) : undefined;
  if (typeof id === 'string') return CANONICAL_ID.test(id) ? id : undefined;
  return undefined;
}

/** Compares two canonical id strings exactly: -1, 0 or 1. @param {string} a @param {string} b */
export function compareEventIds(a, b) {
  if (a.length !== b.length) return a.length < b.length ? -1 : 1;
  return a < b ? -1 : a > b ? 1 : 0;
}

// ---- checking ------------------------------------------------------------------------------------------------------------

/** @typedef {{ roundId: string, state: string, drawMode: string, drawnCount: number }} RoundSignal */
/**
 * @typedef {{ id: string | null, type: string, roundId: string | null }} EventSignal
 * @typedef {{ ok: true, event: EventSignal } | { ok: false, reason: string }} Checked
 */

/** @param {unknown} v @returns {v is Record<string, unknown>} */
const isObject = (v) => typeof v === 'object' && v !== null && !Array.isArray(v);
/** @param {unknown} v @returns {v is number} */
const isCount = (v) => typeof v === 'number' && Number.isSafeInteger(v) && v >= 0;
/** @param {unknown} v @returns {v is number} */
const isBall = (v) => typeof v === 'number' && Number.isInteger(v) && v >= 1 && v <= 75;
/** @param {unknown} v @returns {v is string} */
const isRoundId = (v) => typeof v === 'string' && ROUND_ID.test(v);
/** @param {unknown} v @returns {v is number} */
const isCartela = (v) => typeof v === 'number' && Number.isInteger(v) && v >= 1 && v <= CARTELA_MAX;
/** @param {number} ball */
const ballLabel = (ball) => `${ball <= 15 ? 'B' : ball <= 30 ? 'I' : ball <= 45 ? 'N' : ball <= 60 ? 'G' : 'O'}-${ball}`;

/** @param {unknown} v @returns {RoundSignal | null} */
function roundPublic(v) {
  if (!isObject(v)) return null;
  const { roundId, state, drawMode, drawnCount } = v;
  if (!isRoundId(roundId) || typeof state !== 'string' || !ROUND_STATES.includes(state)) return null;
  if (typeof drawMode !== 'string' || !DRAW_MODES.includes(drawMode) || !isCount(drawnCount) || drawnCount > 75) return null;
  return { roundId, state, drawMode, drawnCount };
}

/**
 * Checks one message from tvStream.js ({ id, type, data }). Never throws.
 * @param {unknown} msg
 * @returns {Checked}
 */
export function validateEvent(msg) {
  try {
    if (!isObject(msg)) return { ok: false, reason: 'not_a_message' };
    const type = msg['type'];
    if (typeof type !== 'string' || !OPERATOR_EVENT_TYPES.includes(type)) return { ok: false, reason: 'unknown_type' };
    const id = eventIdOf(msg['id']);
    if (id === undefined) return { ok: false, reason: 'bad_id' };
    const data = msg['data'];
    if (!isObject(data)) return { ok: false, reason: 'bad_data' };

    if (type === 'game.snapshot') {
      const nums = data['drawnNumbers'];
      if (!Array.isArray(nums) || nums.length > 75 || !nums.every(isBall) || new Set(nums).size !== nums.length) return { ok: false, reason: 'bad_drawn_numbers' };
      const last = data['lastNumber'];
      if (last !== (nums.length === 0 ? null : nums[nums.length - 1])) return { ok: false, reason: 'bad_last_number' };
      if (data['round'] === null) return nums.length === 0 ? { ok: true, event: { id, type, roundId: null } } : { ok: false, reason: 'balls_without_round' };
      const r = roundPublic(data['round']);
      if (r === null || r.drawnCount !== nums.length) return { ok: false, reason: 'bad_round' };
      return { ok: true, event: { id, type, roundId: r.roundId } };
    }
    if (type === 'draw.number') {
      const { roundId, number, order, drawnCount, label, source } = data;
      if (!isRoundId(roundId)) return { ok: false, reason: 'bad_round_id' };
      if (!isBall(number)) return { ok: false, reason: 'bad_number' };
      if (!(typeof order === 'number' && Number.isInteger(order) && order >= 1 && order <= 75) || drawnCount !== order) return { ok: false, reason: 'bad_order' };
      if (label !== ballLabel(number)) return { ok: false, reason: 'bad_label' };
      if (source !== 'server' && source !== 'keyed') return { ok: false, reason: 'bad_source' };
      return { ok: true, event: { id, type, roundId } };
    }
    if (type === 'sales.changed') {
      const { roundId, soldCount } = data;
      if (!isRoundId(roundId)) return { ok: false, reason: 'bad_round_id' };
      if (!(isCount(soldCount) && soldCount >= 1)) return { ok: false, reason: 'bad_sold_count' };
      return { ok: true, event: { id, type, roundId } };
    }
    if (type === 'patterns.changed') { // auditEvents.ts: a safe integer revision from 1
      const { roundId, revision } = data;
      if (!isRoundId(roundId)) return { ok: false, reason: 'bad_round_id' };
      if (!(isCount(revision) && revision >= 1)) return { ok: false, reason: 'bad_revision' };
      return { ok: true, event: { id, type, roundId } };
    }
    if (type === 'claim.checked' || type === 'claim.duplicate') { // auditEvents.ts: the claim id rule, cartelas 1..400
      const { roundId, claimId, cartelaNumber, drawCount, result } = data;
      if (!isRoundId(roundId)) return { ok: false, reason: 'bad_round_id' };
      if (!isRoundId(claimId) || !isCartela(cartelaNumber)) return { ok: false, reason: 'bad_claim' };
      if (!(isCount(drawCount) && drawCount <= 75)) return { ok: false, reason: 'bad_draw_count' };
      if (type === 'claim.checked' ? typeof result !== 'string' || !CLAIM_RESULTS.includes(result) : result !== undefined) return { ok: false, reason: 'bad_result' };
      return { ok: true, event: { id, type, roundId } };
    }
    const r = roundPublic(data);
    if (r === null) return { ok: false, reason: 'bad_round' };
    if (type === 'win.detected' || type === 'win.determined') { // auditEvents.ts isCartelaList: ascending, 1..400, at least one
      const c = data['cartelas'];
      if (!Array.isArray(c) || c.length === 0 || !c.every((n, i) => isCartela(n) && (i === 0 || n > c[i - 1]))) return { ok: false, reason: 'bad_cartelas' };
      if (r.drawnCount < 1) return { ok: false, reason: 'bad_round' }; // the detecting draw is the round's last
    }
    if (r.state !== ROUND_EVENT_STATE[type]) return { ok: false, reason: 'state_does_not_fit_type' };
    return { ok: true, event: { id, type, roundId: r.roundId } };
  } catch {
    return { ok: false, reason: 'unreadable' };
  }
}

/** The parts of the page a valid event makes stale. @param {EventSignal} event @returns {readonly string[]} */
export function refreshPlan(event) {
  return PLAN[event.type] ?? [];
}

// ---- refreshing ----------------------------------------------------------------------------------------------------------

/**
 * Per key at most one load running and one queued. Unknown keys and keys without a handler are ignored. Never throws.
 * @param {Readonly<Record<string, () => unknown>>} handlers
 */
export function createRefresher(handlers) {
  /** @type {Map<string, { running: boolean, again: boolean }>} */ const state = new Map();
  /** @type {Record<string, number>} */ const runs = {};
  let stopped = false;

  /** @param {string} key */
  const run = (key) => {
    const h = Object.hasOwn(handlers, key) ? handlers[key] : undefined;
    if (stopped || typeof h !== 'function') return;
    let s = state.get(key);
    if (s === undefined) {
      s = { running: false, again: false };
      state.set(key, s);
    }
    if (s.running) {
      s.again = true;
      return;
    }
    s.running = true;
    runs[key] = (runs[key] ?? 0) + 1;
    const mine = s;
    Promise.resolve()
      .then(() => h())
      .catch(() => undefined) // a failed load shows its own message (dashboard.js); it never breaks the stream
      .finally(() => {
        mine.running = false;
        if (!stopped && mine.again) {
          mine.again = false;
          run(key);
        }
      });
  };

  return {
    /** @param {readonly string[]} keys */
    request(keys) {
      for (const k of new Set(keys)) run(k);
    },
    stop() {
      stopped = true;
      for (const s of state.values()) s.again = false;
    },
    /** Loads started per key, for the tests. */
    runs: () => ({ ...runs }),
  };
}

// ---- the stream ----------------------------------------------------------------------------------------------------------

/**
 * @typedef {import('../tv/tvStream.js').StreamStatus} StreamStatus
 * @typedef {import('../tv/tvStream.js').StreamMessage} StreamMessage
 * @typedef {{ token(): string | null, snapshot(): { epoch: number } | null, isCurrent(epoch: number): boolean }} SessionView
 * @typedef {{
 *   fetchImpl?: typeof fetch, random?: () => number, watchdogMs?: number, baseBackoffMs?: number, maxBackoffMs?: number, tokenPollMs?: number,
 * }} StreamOptions
 * @typedef {{ stream: ReturnType<typeof createTvStream>, alive: boolean, lastId: string | null, wasLive: boolean, broken: boolean }} Instance
 * @typedef {{ epoch: number, refresher: ReturnType<typeof createRefresher>, current: Instance | null, replacements: number, checking: boolean }} Run
 */

/** What a failed REST session check means (api.js ApiError codes). @param {unknown} err @returns {'ended' | 'forbidden' | 'unknown'} */
function checkOutcome(err) {
  const code = typeof err === 'object' && err !== null ? /** @type {{ code?: unknown }} */ (err).code : undefined;
  if (code === 'session_ended' || code === 'stale_session' || code === 'no_session') return 'ended';
  if (code === 'forbidden') return 'forbidden';
  return 'unknown'; // 503, timeout, network: the session may well be valid
}

export const NOTICE_STREAM_UNAVAILABLE = 'Live updates are unavailable for this session (the server refused the stream). The dashboard still works; use Refresh.';
export const NOTICE_STREAM_FORBIDDEN = 'Live updates are not allowed for this account (403). The dashboard still works; use Refresh.';

/**
 * @param {{
 *   url: string,
 *   session: SessionView,
 *   checkSession: () => Promise<unknown>,
 *   refresh: Readonly<Record<string, () => unknown>>,
 *   onStatus?: (status: StreamStatus) => void,
 *   onNotice?: (kind: 'error' | 'info', text: string) => void,
 *   onNotAllowed?: () => void,
 *   createStream?: typeof createTvStream,
 *   streamOptions?: StreamOptions,
 *   maxReplacements?: number,
 * }} opts
 */
export function createLiveUpdates(opts) {
  const make = opts.createStream ?? createTvStream;
  const maxReplacements = opts.maxReplacements ?? DEFAULT_MAX_REPLACEMENTS;
  const stats = { accepted: 0, withoutId: 0, invalid: 0, unknown: 0, duplicates: 0, instances: 0, replacements: 0, recoveries: 0 };

  /** @type {Run | null} */
  let run = null;

  /** @param {() => void} fn */
  const safely = (fn) => {
    try {
      fn();
    } catch {
      /* a failing listener never reaches tvStream.js */
    }
  };

  /** @param {Run} r @param {Instance} inst */
  const isCurrent = (r, inst) => run === r && r.current === inst && inst.alive && opts.session.isCurrent(r.epoch);

  /** @param {Run} r */
  const stopRun = (r) => {
    if (r.current !== null) {
      r.current.alive = false;
      r.current.stream.stop(); // reports 'stopped' at once; ignored, the instance is no longer alive
      r.current = null;
    }
    r.refresher.stop();
  };

  /** @param {Run} r */
  const openInstance = (r) => {
    /** @type {Instance} */
    const inst = { stream: /** @type {any} */ (null), alive: true, lastId: null, wasLive: false, broken: false };
    const epoch = r.epoch;
    inst.stream = make({
      ...(opts.streamOptions ?? {}),
      url: opts.url,
      readToken: () => {
        try {
          return opts.session.isCurrent(epoch) ? opts.session.token() : null;
        } catch {
          return null; // never into tvStream.js
        }
      },
      onMessage: (/** @type {StreamMessage} */ msg) => {
        try {
          if (!isCurrent(r, inst)) return undefined;
          const checked = validateEvent(msg);
          if (!checked.ok) {
            if (checked.reason === 'unknown_type') stats.unknown += 1;
            else stats.invalid += 1;
            if (isObject(msg) && msg['type'] === 'game.snapshot') inst.lastId = eventIdOf(msg['id']) ?? null; // the server started over
            return undefined; // dropped: no page change, no refresh
          }
          const id = checked.event.id;
          const snapshot = checked.event.type === 'game.snapshot';
          if (!snapshot && id !== null && inst.lastId !== null && compareEventIds(id, inst.lastId) <= 0) {
            stats.duplicates += 1;
            return undefined;
          }
          if (snapshot) inst.lastId = id; // the server started over: the baseline is the snapshot's id, or none
          else if (id !== null) inst.lastId = id;
          else stats.withoutId += 1;
          stats.accepted += 1;
          r.refresher.request(refreshPlan(checked.event));
        } catch {
          /* never into tvStream.js */
        }
        return undefined; // never a resync: id gaps are normal
      },
      onStatus: (/** @type {StreamStatus} */ status) => {
        try {
          if (!isCurrent(r, inst) || status === 'stopped') return;
          safely(() => opts.onStatus?.(status));
          if (status === 'live') {
            if (inst.wasLive && inst.broken) {
              stats.recoveries += 1;
              r.refresher.request(REFRESH_KEYS); // back after a break: reload everything once (coalesced)
            }
            inst.wasLive = true;
            inst.broken = false;
          } else if (status === 'reconnecting' || status === 'connecting') {
            if (inst.wasLive) inst.broken = true;
          } else if (status === 'session_ended' || status === 'forbidden') {
            void refused(r, inst, status === 'forbidden');
          }
        } catch {
          /* never into tvStream.js */
        }
      },
    });
    stats.instances += 1;
    r.current = inst;
    inst.stream.start();
  };

  /** @param {Run} r @param {Instance} inst @param {boolean} forbidden */
  const refused = async (r, inst, forbidden) => {
    if (r.checking) return;
    r.checking = true;
    /** @type {'valid' | 'ended' | 'forbidden' | 'unknown'} */ let outcome = 'valid';
    try {
      await opts.checkSession();
    } catch (err) {
      outcome = checkOutcome(err);
    }
    r.checking = false;
    if (run !== r || r.current !== inst || !inst.alive) return; // stopped or replaced meanwhile
    if (outcome === 'ended' || !opts.session.isCurrent(r.epoch)) {
      api.stop(); // api.js already reported the expiry; the page returns to sign-in
      return;
    }
    if (outcome === 'forbidden') {
      api.stop();
      safely(() => opts.onNotAllowed?.());
      return;
    }
    if (forbidden) {
      stopRun(r);
      safely(() => opts.onNotice?.('error', NOTICE_STREAM_FORBIDDEN));
      return;
    }
    if (r.replacements >= maxReplacements) {
      stopRun(r);
      safely(() => opts.onNotice?.('error', NOTICE_STREAM_UNAVAILABLE));
      return;
    }
    r.replacements += 1;
    stats.replacements += 1;
    inst.alive = false;
    inst.stream.stop();
    r.current = null;
    openInstance(r); // a new instance: no resume point, so the server starts with a snapshot
  };

  const api = {
    /** Starts the stream for the current session. Nothing without a session; nothing new while the same session already runs. */
    start() {
      const snap = opts.session.snapshot();
      if (snap === null) return false;
      if (run !== null && run.epoch === snap.epoch) return false;
      if (run !== null) api.stop();
      const epoch = snap.epoch;
      /** @type {Record<string, () => unknown>} */ const guarded = {};
      for (const [k, h] of Object.entries(opts.refresh)) if (REFRESH_KEYS.includes(k) && typeof h === 'function') guarded[k] = () => (opts.session.isCurrent(epoch) ? h() : undefined);
      run = { epoch, refresher: createRefresher(guarded), current: null, replacements: 0, checking: false };
      openInstance(run);
      return true;
    },
    /** Stops the stream and every queued refresh. Idempotent. */
    stop() {
      const r = run;
      run = null;
      if (r !== null) stopRun(r);
    },
    get running() {
      return run !== null && run.current !== null;
    },
    /** The last event id accepted by the current instance (a canonical decimal string), or null. */
    get lastEventId() {
      return run?.current?.lastId ?? null;
    },
    /** What tvStream.js will send as Last-Event-ID (its own last id, as text), or null. Read only. */
    get resumeId() {
      const id = run?.current?.stream.lastId;
      return typeof id === 'number' ? String(id) : null;
    },
    stats: () => ({ ...stats }),
    refreshRuns: () => run?.refresher.runs() ?? {},
  };
  return api;
}
