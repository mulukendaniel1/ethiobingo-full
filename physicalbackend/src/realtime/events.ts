// Real-time event structure for the operator dashboard and the TV display. Pure functions, no I/O, no framework. The SSE route
// (a later stage) only has to call these functions and write the strings they return.
//
// Two audiences:
//   operator stream  every event type below (every authorized dashboard session: operators and main admins alike)
//   TV stream        only TV_EVENT_TYPES, and only the fields TV_FIELDS allows. The TV is read-only and never sees sale counts,
//                    the draw source, operator data, or any ball that has not been drawn.
// Fields are copied one by one into a new object (never passed through), so a field added to an event later cannot reach the TV
// by accident.
import { CARTELA_MAX } from '../domain/cartela.ts';
import type { DrawMode, DrawSource } from '../domain/draw.ts';
import { ballLabel, isBall } from '../domain/draw.ts';
import { PATTERN_IDS, type PatternId } from '../domain/patterns.ts';
import type { RoundState } from '../domain/roundStateMachine.ts';

export const EVENT_TYPES = [
  'game.snapshot',
  'session.created',
  'round.created',
  'round.started',
  'round.paused',
  'round.resumed',
  'round.cancelled',
  'draw.number',
  'sales.changed',
  'patterns.changed', // P5-C: a main admin saved the winning patterns of a round; the dashboard reloads them
  'win.detected', // W1d: a draw completed sold cards; the round waits for the main admin. W1e: the TV gets the round only
  'claim.checked', // W1e: operator stream only. A claim was checked: which check, never who checked it or the request
  'claim.duplicate', // W1e: operator stream only. A repeat of a check (D3): the check it repeated, never the request
  'win.determined', // W2: the main admin confirmed the win; the round is won. The TV gets the round only (winner display is P5-I)
  'win.rejected', // W2: the main admin rejected the detected win; the round is cancelled and every sale refunded
  'round.closed', // P5-H: the main admin closed the won round once every payout was paid; the round is settled
] as const;
export type EventType = (typeof EVENT_TYPES)[number];

export const TV_EVENT_TYPES: readonly EventType[] = [
  'game.snapshot',
  'round.created',
  'round.started',
  'round.paused',
  'round.resumed',
  'round.cancelled',
  'draw.number',
  'win.detected', // W1e: the round (now win_pending) only, never the cartelas: the TV shows "Checking a possible BINGO"
  'win.determined', // W2: the round (now won). P5-I: and the confirmed winning cartela numbers (winners), never names or amounts
  'win.rejected', // W2: the round (now cancelled) only
  'round.closed', // P5-H: the round (now settled) only
];

export interface RoundPublic {
  readonly roundId: string;
  readonly state: RoundState;
  readonly drawMode: DrawMode;
  readonly drawnCount: number;
}

export interface SnapshotData {
  readonly round: RoundPublic | null;
  readonly drawnNumbers: readonly number[]; // in draw order, only balls that were drawn
  readonly lastNumber: number | null;
  // P5-I: only while the live round is won: its confirmed winning cartela numbers, ascending (physical_wins, written only by the
  // main admin's confirmation). Absent in every other state, so a pending or rejected claim is never a winner.
  readonly winners?: readonly number[];
  // Owner decision D1 (2026-12-08): each winner's winning patterns, in the order of winners. Only with winners; dropped when not valid.
  readonly winnerPatterns?: readonly (readonly PatternId[])[];
}

export interface DrawNumberData {
  readonly roundId: string;
  readonly number: number;
  readonly order: number; // 1 for the first ball
  readonly drawnCount: number;
  readonly label: string; // for example "B-7"
  readonly source?: DrawSource; // operator stream only. The TV copy leaves it out.
}

export interface EventDataMap {
  readonly 'game.snapshot': SnapshotData;
  readonly 'session.created': { readonly sessionId: string };
  readonly 'round.created': RoundPublic;
  readonly 'round.started': RoundPublic;
  readonly 'round.paused': RoundPublic;
  readonly 'round.resumed': RoundPublic;
  readonly 'round.cancelled': RoundPublic;
  readonly 'draw.number': DrawNumberData;
  readonly 'sales.changed': { readonly roundId: string; readonly soldCount: number }; // operator stream only
  // Operator stream only. Which revision is current, never the patterns themselves, who saved them or the request: the dashboard
  // reads the selection over GET /rounds/:roundId/patterns.
  readonly 'patterns.changed': { readonly roundId: string; readonly revision: number };
  // W1d. The round, now win_pending, and the cartela numbers the draw completed: never the patterns, the players or the actor.
  // W1e: the TV gets the round alone, state win_pending, never the cartelas (projectForTv).
  readonly 'win.detected': WinDetectedData;
  // W1e, operator stream only. Signals for the dashboard's claim board, which reads the checks over GET /rounds/:roundId/claims.
  // Never the checker, the clientRequestId, a player or a seller.
  readonly 'claim.checked': ClaimCheckedData;
  readonly 'claim.duplicate': ClaimDuplicateData;
  // W2. The round, now won, and the winning cartela numbers. Never a player, the fingerprints, the amounts or the actor: the
  // dashboard reads the decision over GET /rounds/:roundId/win. P5-I: the TV copy carries the same numbers as winners.
  readonly 'win.determined': WinDeterminedData;
  readonly 'win.rejected': RoundPublic; // W2: the round, now cancelled. Never the reason or the actor.
  readonly 'round.closed': RoundPublic; // P5-H: the round, now settled. Never the amounts or the actor.
}

export interface WinDetectedData extends RoundPublic {
  readonly cartelas?: readonly number[]; // ascending. Operator stream only: the TV copy leaves it out (W1e)
}

// P5-I: the operator copy names the confirmed cartelas as before; the TV copy carries them as winners, and nothing else of them.
export interface WinDeterminedData extends WinDetectedData {
  readonly winners?: readonly number[]; // ascending. TV copy only
  // Owner decision D1: the winning patterns of each confirmed cartela, in the order of cartelas (winners on the TV). Read from
  // physical_wins in the same snapshot as the audit record (src/db/eventReader.ts); left out when not valid.
  readonly winnerPatterns?: readonly (readonly PatternId[])[];
  // Plan v4 (owner approval 2026-12-09). Operator stream only: projectForTv never copies them, so the TV gets no name.
  //   patternCells  per cartela, the card positions (0 to 24) its winning patterns cover, from the win.determined record (0020).
  //   playerLabels  per cartela, the label the seller typed for its sale, read with the confirmed wins; never in the audit trail.
  readonly patternCells?: readonly (readonly number[])[];
  readonly playerLabels?: readonly string[];
}

export interface ClaimCheckedData {
  readonly roundId: string;
  readonly claimId: string;
  readonly cartelaNumber: number;
  readonly drawCount: number;
  readonly result: 'not_registered' | 'not_sold' | 'not_won' | 'candidate' | 'winner'; // W2: 'winner' in a won round
}

export interface ClaimDuplicateData {
  readonly roundId: string;
  readonly claimId: string; // the original check
  readonly cartelaNumber: number;
  readonly drawCount: number;
}

export type GameEvent<T extends EventType = EventType> = {
  readonly id: number; // grows by 1 for every event in the log. The SSE `id:` line.
  readonly type: T;
  readonly at: string; // ISO 8601, UTC
  readonly data: EventDataMap[T];
};
export type AnyGameEvent = { [K in EventType]: GameEvent<K> }[EventType];
export type DraftEvent = { [K in EventType]: { readonly type: K; readonly data: EventDataMap[K] } }[EventType];

export function isEventType(value: unknown): value is EventType {
  return typeof value === 'string' && (EVENT_TYPES as readonly string[]).includes(value);
}

// ---- builders ---------------------------------------------------------------------------------------------------------

// The first message of every stream. It holds only drawn balls, in draw order. It cannot hold an undrawn ball because the
// caller passes in the draw history and nothing else.
export function buildSnapshot(input: { readonly round: { readonly roundId: string; readonly state: RoundState; readonly drawMode: DrawMode } | null; readonly drawnNumbers: readonly number[]; readonly winners?: readonly number[]; readonly winnerPatterns?: readonly (readonly string[])[] }): SnapshotData {
  const seen = new Set<number>();
  for (const n of input.drawnNumbers) {
    if (!isBall(n) || seen.has(n)) throw new RangeError('the draw history holds a number that is not a ball or is repeated');
    seen.add(n);
  }
  const drawnNumbers = [...input.drawnNumbers];
  // P5-I: the winners only for a won round; given for any other state they are dropped.
  const winners = input.round?.state === 'won' && input.winners !== undefined ? checkWinners(input.winners) : null;
  const winnerPatterns = winners === null ? null : checkWinnerPatterns(winners, input.winnerPatterns); // D1
  return {
    round: input.round === null ? null : { roundId: input.round.roundId, state: input.round.state, drawMode: input.round.drawMode, drawnCount: drawnNumbers.length },
    drawnNumbers,
    lastNumber: drawnNumbers[drawnNumbers.length - 1] ?? null,
    ...(winners === null ? {} : { winners }),
    ...(winnerPatterns === null ? {} : { winnerPatterns }),
  };
}

// Owner decision D1: one list per winner, each 1 to 13 distinct known pattern ids. Anything else (or nothing given): null, and the
// winners are shown without patterns rather than not at all.
export function checkWinnerPatterns(winners: readonly number[], lists: readonly (readonly unknown[])[] | undefined): PatternId[][] | null {
  if (lists === undefined || !Array.isArray(lists) || lists.length !== winners.length) return null;
  const out: PatternId[][] = [];
  for (const l of lists) {
    if (!Array.isArray(l) || l.length < 1 || l.length > PATTERN_IDS.length || new Set(l).size !== l.length) return null;
    if (!l.every((p) => typeof p === 'string' && (PATTERN_IDS as readonly string[]).includes(p))) return null;
    out.push([...l] as PatternId[]);
  }
  return out;
}

// P5-I: one to CARTELA_MAX cartela numbers, ascending, each once. Anything else is a broken read, never shown.
export function checkWinners(list: readonly number[]): number[] {
  if (list.length === 0) throw new RangeError('a won round has at least one winner');
  for (let i = 0; i < list.length; i += 1) {
    const n = list[i]!;
    if (!Number.isInteger(n) || n < 1 || n > CARTELA_MAX) throw new RangeError('a winner is not a cartela number');
    if (i > 0 && n <= list[i - 1]!) throw new RangeError('the winners are not ascending and distinct');
  }
  return [...list];
}

export function buildDrawNumber(input: { readonly roundId: string; readonly number: number; readonly order: number; readonly source: DrawSource }): DrawNumberData {
  if (!isBall(input.number)) throw new RangeError('not a ball');
  if (!Number.isInteger(input.order) || input.order < 1 || input.order > 75) throw new RangeError('order must be from 1 to 75');
  return { roundId: input.roundId, number: input.number, order: input.order, drawnCount: input.order, label: ballLabel(input.number), source: input.source };
}

// ---- TV projection ----------------------------------------------------------------------------------------------------

// W1e (owner decision): the TV is told a round is win_pending and shows "Checking a possible BINGO", with no name, no card number
// and no sound. Only the round's public fields are copied, so a candidate's cartela is never on the TV.
// P5-I: after the main admin's confirmation (win.determined, or the snapshot of a won round) the TV gets the confirmed winning
// cartela numbers as winners: numbers only, never a name, a seller or an amount. Owner decision D1 (2026-12-08): and each winner's
// winning patterns (winnerPatterns, in the order of winners), never a player name.
const pickRound = (r: RoundPublic): RoundPublic => ({ roundId: r.roundId, state: r.state, drawMode: r.drawMode, drawnCount: r.drawnCount });

/** @returns the winners field of the TV copy of win.determined, or nothing when the list is missing or not valid. */
const tvWinners = (cartelas: readonly number[] | undefined, patterns?: readonly (readonly unknown[])[]): { winners?: readonly number[]; winnerPatterns?: readonly (readonly PatternId[])[] } => {
  if (cartelas === undefined) return {};
  try {
    const winners = checkWinners(cartelas);
    const winnerPatterns = checkWinnerPatterns(winners, patterns);
    return winnerPatterns === null ? { winners } : { winners, winnerPatterns };
  } catch {
    return {};
  }
};

// Returns a copy that is safe for the TV, or null when the TV must not see this event type at all.
export function projectForTv(event: AnyGameEvent): AnyGameEvent | null {
  switch (event.type) {
    case 'game.snapshot':
      return {
        id: event.id,
        type: 'game.snapshot',
        at: event.at,
        data: {
          round: event.data.round === null ? null : pickRound(event.data.round),
          drawnNumbers: [...event.data.drawnNumbers],
          lastNumber: event.data.lastNumber,
          ...(event.data.round?.state === 'won' && event.data.winners !== undefined ? tvWinners(event.data.winners, event.data.winnerPatterns) : {}), // P5-I; D1
        },
      };
    case 'round.created':
    case 'round.started':
    case 'round.paused':
    case 'round.resumed':
    case 'round.cancelled':
    case 'round.closed':
      return { id: event.id, type: event.type, at: event.at, data: pickRound(event.data) };
    case 'draw.number':
      return {
        id: event.id,
        type: 'draw.number',
        at: event.at,
        data: { roundId: event.data.roundId, number: event.data.number, order: event.data.order, drawnCount: event.data.drawnCount, label: event.data.label },
      };
    case 'win.detected': // W1e: the round alone, never the cartelas
      return { id: event.id, type: 'win.detected', at: event.at, data: pickRound(event.data) };
    case 'win.determined': // P5-I: the round and the confirmed cartela numbers as winners; a list that is not valid is left out
      return { id: event.id, type: 'win.determined', at: event.at, data: { ...pickRound(event.data), ...tvWinners(event.data.cartelas, event.data.winnerPatterns) } };
    case 'win.rejected': // W2: the round alone (now cancelled): a rejected claim is never a winner
      return { id: event.id, type: 'win.rejected', at: event.at, data: pickRound(event.data) };
    default:
      return null; // session.created, sales.changed, patterns.changed, claim.checked and claim.duplicate are operator-only
  }
}

// ---- event log with replay ---------------------------------------------------------------------------------------------

export type ReplayDecision =
  // First connection (no Last-Event-ID): send a fresh snapshot, then live events.
  | { readonly kind: 'snapshot_then_live' }
  // Reconnection inside the buffer: send these events (possibly none), then live events.
  | { readonly kind: 'replay'; readonly events: readonly AnyGameEvent[] }
  // The id is too old, or newer than anything this log has seen (for example after a restart): send a fresh snapshot.
  | { readonly kind: 'resync' };

export interface EventLog {
  append(draft: DraftEvent): AnyGameEvent;
  since(lastEventId: number | null): ReplayDecision;
  readonly latestId: number;
}

// In-memory ring of the most recent events. Ids start at `firstId` and grow by 1. After a restart the ids start again, and a
// client holding a larger id gets `resync`. A client holding a smaller id from before the restart cannot be told apart from a
// current one, so the persistent, database-backed id comes with the SSE stage (it seeds `firstId` from the stored sequence).
export function createEventLog(options: { readonly capacity?: number; readonly firstId?: number; readonly now?: () => Date } = {}): EventLog {
  const capacity = options.capacity ?? 500;
  if (!Number.isInteger(capacity) || capacity < 1) throw new RangeError('capacity must be a whole number from 1');
  const now = options.now ?? (() => new Date());
  let nextId = options.firstId ?? 1;
  if (!Number.isSafeInteger(nextId) || nextId < 1) throw new RangeError('firstId must be a whole number from 1');
  const ring: AnyGameEvent[] = [];
  return {
    append(draft) {
      const event: AnyGameEvent = { ...draft, id: nextId, at: now().toISOString() };
      nextId += 1;
      ring.push(event);
      if (ring.length > capacity) ring.shift();
      return event;
    },
    since(lastEventId) {
      if (lastEventId === null) return { kind: 'snapshot_then_live' };
      const latest = nextId - 1;
      const oldest = ring[0]?.id ?? nextId; // when the ring is empty, only "nothing missed" is possible
      if (!Number.isSafeInteger(lastEventId) || lastEventId < oldest - 1 || lastEventId > latest) return { kind: 'resync' };
      return { kind: 'replay', events: ring.filter((e) => e.id > lastEventId) };
    },
    get latestId() {
      return nextId - 1;
    },
  };
}

// ---- SSE wire format ---------------------------------------------------------------------------------------------------

export const SSE_HEARTBEAT_MS = 15000;
export const SSE_RETRY_MS = 3000;

export const SSE_HEADERS: Readonly<Record<string, string>> = {
  'Content-Type': 'text/event-stream; charset=utf-8',
  'Cache-Control': 'no-store, no-transform',
  'X-Accel-Buffering': 'no',
  'X-Content-Type-Options': 'nosniff',
};

// One SSE message. The event type is checked against the allow-list, so it can never carry a line break or a second field.
// The data is one JSON line: JSON.stringify never writes a raw line break.
export function formatSseEvent(event: AnyGameEvent): string {
  if (!isEventType(event.type)) throw new RangeError('unknown event type');
  if (!Number.isSafeInteger(event.id) || event.id < 1) throw new RangeError('event id must be a whole number from 1');
  return `id: ${event.id}\nevent: ${event.type}\ndata: ${JSON.stringify({ type: event.type, at: event.at, data: event.data })}\n\n`;
}

// A comment line. Browsers ignore it, proxies see traffic, so idle connections stay open.
export function formatSseComment(text: string): string {
  return `: ${text.replace(/[\r\n]+/g, ' ')}\n\n`;
}

export function formatSseRetry(ms: number): string {
  if (!Number.isInteger(ms) || ms < 0) throw new RangeError('retry must be a whole number of milliseconds');
  return `retry: ${ms}\n\n`;
}

// The Last-Event-ID request header. Only a plain whole number counts. Anything else is treated as "no id".
export function parseLastEventId(header: string | null | undefined): number | null {
  if (typeof header !== 'string' || !/^[0-9]{1,15}$/.test(header.trim())) return null;
  const n = Number(header.trim());
  return Number.isSafeInteger(n) ? n : null;
}
