// Operator heartbeats for automatic drawing (P5-E, plan §1.2 to §1.4). In memory only: no database, no audit, no event.
//
// A dashboard with an authorized session sends a heartbeat every HEARTBEAT_EVERY_MS while the live round is an auto round in drawing.
// The round stays healthy while its newest accepted heartbeat is less than HEARTBEAT_GRACE_MS old; at exactly HEARTBEAT_GRACE_MS it
// has expired and the scheduler (autoDrawScheduler.ts) pauses it.
//
// State:
//   rounds    per armed round, the last accepted heartbeat of each session
//   limiter   per session (any round), its last accepted heartbeat: one heartbeat per HEARTBEAT_MIN_GAP_MS
// A session is its token fingerprint (src/auth/bearer.ts tokenFingerprint), computed by the server from the verified token. No token
// is ever stored here, and a client cannot choose the key.
//
// Times. Every time is a MONOTONIC time (performance.now() at the moment the server accepts the heartbeat) passed in by the caller.
// This file reads no clock at all, so a wall-clock change can never expire a healthy round or extend the grace (decision B-2).
//
// Each operation is synchronous, with no await inside: two requests can never interleave a check and a write. record() re-checks
// "armed" and the session's rate limit at the moment it runs, so a heartbeat handled after a disarm is never recorded.
//
// The scheduler opens a round when it arms it and clears it on every disarm, before any pause transaction. A round that is not open
// is not armed: record() refuses it and changes nothing.
export const HEARTBEAT_EVERY_MS = 5_000; // the dashboard's tick (heartbeatWorker.js)
export const HEARTBEAT_GRACE_MS = 30_000; // healthy below, expired at or above
export const HEARTBEAT_MIN_GAP_MS = 1_000; // per session, from its last ACCEPTED heartbeat

export type RecordResult = 'accepted' | 'limited' | 'not_armed';

const FINGERPRINT_RE = /^[0-9a-f]{64}$/;

function assertKey(roundId: unknown, fp: unknown): void {
  if (typeof roundId !== 'string' || roundId === '') throw new TypeError('a heartbeat needs a round id');
  if (typeof fp !== 'string' || !FINGERPRINT_RE.test(fp)) throw new TypeError('a heartbeat is keyed by a token fingerprint');
}

function assertTime(now: unknown): asserts now is number {
  if (typeof now !== 'number' || !Number.isFinite(now)) throw new TypeError('a heartbeat time is a finite monotonic time');
}

export class AutoDrawHeartbeats {
  readonly #rounds = new Map<string, Map<string, number>>();
  readonly #limiter = new Map<string, number>();

  // The scheduler armed the round: heartbeats for it are recorded from now on. Keeps what is already recorded.
  open(roundId: string): void {
    if (typeof roundId !== 'string' || roundId === '') throw new TypeError('a heartbeat needs a round id');
    if (!this.#rounds.has(roundId)) this.#rounds.set(roundId, new Map());
  }

  isArmed(roundId: string): boolean {
    return this.#rounds.has(roundId);
  }

  // A heartbeat from the route. Not armed: refused, nothing changes. The session's last accepted heartbeat less than
  // HEARTBEAT_MIN_GAP_MS ago: 'limited', nothing changes (a refused heartbeat never moves the window).
  record(roundId: string, fp: string, now: number): RecordResult {
    assertKey(roundId, fp);
    assertTime(now);
    const sessions = this.#rounds.get(roundId);
    if (sessions === undefined) return 'not_armed';
    const last = this.#limiter.get(fp);
    if (last !== undefined && now - last < HEARTBEAT_MIN_GAP_MS) return 'limited';
    this.#limiter.set(fp, now);
    sessions.set(fp, now);
    return 'accepted';
  }

  // A committed start or resume of an armed round: always counts as a heartbeat, even within HEARTBEAT_MIN_GAP_MS of the session's
  // last one. Returns false, recording nothing, when the round is not armed.
  touch(roundId: string, fp: string, now: number): boolean {
    assertKey(roundId, fp);
    assertTime(now);
    const sessions = this.#rounds.get(roundId);
    if (sessions === undefined) return false;
    this.#limiter.set(fp, now);
    sessions.set(fp, now);
    return true;
  }

  // The newest accepted heartbeat of the round over all its sessions; undefined when there is none, which counts as expired.
  newest(roundId: string): number | undefined {
    const sessions = this.#rounds.get(roundId);
    if (sessions === undefined || sessions.size === 0) return undefined;
    let max = Number.NEGATIVE_INFINITY;
    for (const at of sessions.values()) if (at > max) max = at;
    return max;
  }

  // Drops round entries aged HEARTBEAT_GRACE_MS or more (already expired, so never the newest of a healthy round) and limiter
  // entries aged HEARTBEAT_MIN_GAP_MS or more (they no longer limit anything). Open rounds stay open.
  prune(now: number): void {
    assertTime(now);
    for (const sessions of this.#rounds.values()) {
      for (const [fp, at] of sessions) if (now - at >= HEARTBEAT_GRACE_MS) sessions.delete(fp);
    }
    for (const [fp, at] of this.#limiter) if (now - at >= HEARTBEAT_MIN_GAP_MS) this.#limiter.delete(fp);
  }

  // Every disarm: the round is no longer armed and forgets its heartbeats. The limiter is kept: it is per session, not per round.
  clear(roundId: string): void {
    this.#rounds.delete(roundId);
  }

  // Entry counts, for the memory bound (plan §1.4): one per session per armed round, plus one limiter entry per session.
  size(): { readonly rounds: number; readonly sessions: number; readonly limiter: number } {
    let sessions = 0;
    for (const s of this.#rounds.values()) sessions += s.size;
    return { rounds: this.#rounds.size, sessions, limiter: this.#limiter.size };
  }
}
