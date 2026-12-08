// The live event hub (Stage 4K-a): one per process, shared by every stream. PostgreSQL stays the source of truth: the hub only
// follows physical_audit (src/realtime/auditEvents.ts explains why its seq is a safe, ordered, restart-proof event id).
//
// Tailing. One reader for all streams, never a query per stream. It runs when woken (server.ts wakes it after every successful
// write response) and every pollMs as the fallback (writes it is not told about, such as boot recovery). Tails never overlap: a wake
// during a tail runs one more tail after it. The cursor moves only over records it has read; it never moves past a missing seq.
// While nobody is connected the hub does not poll; the next connection starts it again from the current high-water mark.
//
// The ring. The last `capacity` events, in id order. Every event with an id above `floor` and up to the cursor is in it.
//
// Connecting, in this order, so that nothing is lost or sent twice:
//   1. the connection is subscribed and a copy of the ring taken in the same synchronous step: from then on every new event reaches
//      it (held back until its start is written), and every older one is in the copy or in PostgreSQL;
//   2. the start is read in ONE read snapshot: a game.snapshot with the audit high-water mark as its id, or a replay after the
//      client's Last-Event-ID (from PostgreSQL below the ring floor, then the ring copy);
//   3. the start is written, then the held-back events above it. SseConnection drops every id at or below the last one written.
// A Last-Event-ID above the high-water mark (another database, a tampered id) or too far back gets a snapshot instead.
//
// Audiences (Stage 4K-b). A connection may carry a filter (`project`): the TV display passes projectForTv. It is applied to the
// snapshot, to every replayed event and to every live event, so a filtered connection never receives what the filter drops. Ids
// are unchanged (the audit seq), so resuming and de-duplication work exactly as for the operator stream. Without a filter a
// connection gets every event, as before. TV connections count toward maxStreams and are also limited to maxTvStreams.
import { buildSnapshot, type AnyGameEvent, type SnapshotData } from './events.ts';
import { mapAuditRow } from './auditEvents.ts';
import { SseConnection, type CloseReason } from './sseStream.ts';
import type { AfterResult, LiveSnapshotData } from '../db/eventReader.ts';

export interface EventReads {
  highWater(): Promise<number>;
  after(cursor: number, limit: number): Promise<AfterResult>;
  liveSnapshot(): Promise<LiveSnapshotData>;
}

export interface HubLogger {
  warn(message: string, fields: Record<string, unknown>): void;
}

export interface EventHubOptions {
  // Runs fn on one read-only snapshot (production: readSnapshot(pool, (q) => fn(new PostgresEventReader(q)))).
  readonly read: <T>(fn: (r: EventReads) => Promise<T>) => Promise<T>;
  readonly logger?: HubLogger;
  readonly capacity?: number; // ring size, default 500
  readonly batch?: number; // audit records per tail read, default 200
  readonly maxReplayScan?: number; // audit records a replay may read from PostgreSQL, default 5000
  readonly pollMs?: number; // fallback poll, default 1000 (D2)
  readonly maxStreams?: number; // default 20, every audience together
  readonly maxTvStreams?: number; // default 4, TV connections (they count toward maxStreams too)
  readonly heartbeatMs?: number; // default 8000: under Bun's 10 s idle timeout
  readonly reauthMs?: number; // default 20000: with reauthTimeoutMs, access lost is noticed within 25 s
  readonly reauthTimeoutMs?: number; // default 5000
  readonly maxBacklog?: number; // unread live messages before a client is dropped, default 200
}

export type Audience = 'operator' | 'tv';

// A filter returns the event to send (possibly a copy holding fewer fields), or null to send nothing.
export type EventFilter = (event: AnyGameEvent) => AnyGameEvent | null;

export interface ConnectRequest {
  readonly lastEventId: number | null;
  readonly authorize: () => Promise<boolean>; // true while the caller may still read the stream
  readonly audience?: Audience; // default 'operator'
  readonly project?: EventFilter; // default: every event as it is
}

export type ConnectResult =
  | { readonly ok: true; readonly stream: ReadableStream<Uint8Array>; readonly start: 'snapshot' | 'replay' }
  | { readonly ok: false; readonly reason: 'stream_limit' | 'closed' };

const quiet: HubLogger = { warn() {} };

export class EventHub {
  readonly #read: EventHubOptions['read'];
  readonly #log: HubLogger;
  readonly #capacity: number;
  readonly #batch: number;
  readonly #maxReplayScan: number;
  readonly #pollMs: number;
  readonly #maxStreams: number;
  readonly #maxTvStreams: number;
  readonly #conn: { heartbeatMs: number; reauthMs: number; reauthTimeoutMs: number; maxBacklog: number };

  readonly #subscribers = new Map<SseConnection, { readonly audience: Audience; readonly project: EventFilter | null }>();
  #ring: AnyGameEvent[] = [];
  #floor = 0;
  #cursor = 0;
  #live = false; // the cursor follows PostgreSQL (false while nobody is connected)
  #starting: Promise<void> | null = null;
  #tailing: Promise<void> | null = null;
  #again = false;
  #timer: ReturnType<typeof setInterval> | null = null;
  #closed = false;
  #gapLogged = false;

  constructor(opts: EventHubOptions) {
    this.#read = opts.read;
    this.#log = opts.logger ?? quiet;
    this.#capacity = opts.capacity ?? 500;
    this.#batch = opts.batch ?? 200;
    this.#maxReplayScan = opts.maxReplayScan ?? 5000;
    this.#pollMs = opts.pollMs ?? 1000;
    this.#maxStreams = opts.maxStreams ?? 20;
    this.#maxTvStreams = opts.maxTvStreams ?? 4;
    this.#conn = { heartbeatMs: opts.heartbeatMs ?? 8000, reauthMs: opts.reauthMs ?? 20_000, reauthTimeoutMs: opts.reauthTimeoutMs ?? 5000, maxBacklog: opts.maxBacklog ?? 200 };
  }

  get streams(): number {
    return this.#subscribers.size;
  }

  streamsOf(audience: Audience): number {
    let n = 0;
    for (const s of this.#subscribers.values()) if (s.audience === audience) n += 1;
    return n;
  }

  get cursor(): number {
    return this.#cursor;
  }

  async connect(req: ConnectRequest): Promise<ConnectResult> {
    if (this.#closed) return { ok: false, reason: 'closed' };
    const audience = req.audience ?? 'operator';
    if (this.#subscribers.size >= this.#maxStreams) return { ok: false, reason: 'stream_limit' };
    if (audience === 'tv' && this.streamsOf('tv') >= this.#maxTvStreams) return { ok: false, reason: 'stream_limit' };
    const project = req.project ?? null;
    const conn = new SseConnection({ ...this.#conn, authorize: req.authorize, onClose: (r) => this.#onClose(conn, r) });
    this.#subscribers.set(conn, { audience, project }); // counted at once, so concurrent connects cannot pass the limit
    try {
      await this.#ensureLive();
      if (conn.closed) return { ok: false, reason: 'closed' };
      // Step 1: from here every new event is pushed to conn; everything older is in this copy or in PostgreSQL.
      const ring = [...this.#ring];
      const start = await this.#readStart(req.lastEventId, ring, this.#floor);
      if (start.kind === 'snapshot') conn.startWithSnapshot(start.id, filterSnapshot(project, start.id, start.data));
      else conn.startWithReplay(start.from, filterAll(project, start.events));
      if (conn.closed) return { ok: false, reason: 'closed' };
      return { ok: true, stream: conn.stream, start: start.kind };
    } catch (err) {
      conn.close('error');
      throw err;
    }
  }

  // Run a tail now (after a write). Cheap when nothing is connected.
  wake(): void {
    if (!this.#live || this.#closed) return;
    void this.#tail();
  }

  // Shutdown: every stream ends, new connections are refused. Idempotent.
  async close(): Promise<void> {
    this.#closed = true;
    this.#stopPolling();
    for (const c of [...this.#subscribers.keys()]) c.close('shutdown');
    await this.#tailing?.catch(() => undefined);
  }

  // Runs a tail and waits for it (tests use this instead of timers).
  async flush(): Promise<void> {
    if (!this.#live) return;
    await this.#tail();
  }

  async #readStart(lastId: number | null, ring: readonly AnyGameEvent[], floor: number) {
    type Start =
      | { kind: 'snapshot'; id: number; data: ReturnType<typeof buildSnapshot> }
      | { kind: 'replay'; from: number; events: AnyGameEvent[] };
    return this.#read(async (r): Promise<Start> => {
      const hw = await r.highWater();
      const snapshot = async (): Promise<Start> => ({ kind: 'snapshot', id: hw, data: buildSnapshot(await r.liveSnapshot()) });
      if (lastId === null || lastId > hw) return snapshot();
      if (lastId >= floor) return { kind: 'replay', from: lastId, events: ring.filter((e) => e.id > lastId) };
      if (floor - lastId > this.#maxReplayScan) return snapshot();
      // Below the ring: read (lastId, floor] from PostgreSQL in this snapshot, then the ring copy continues at floor.
      const events: AnyGameEvent[] = [];
      let at = lastId;
      while (at < floor) {
        const page = await r.after(at, Math.min(this.#batch, floor - at));
        if (page.upTo === at) return snapshot(); // a hole below the floor: never expected, a snapshot is always right
        for (const row of page.rows) {
          const m = mapAuditRow(row);
          if (m.ok) events.push(m.event);
        }
        at = page.upTo;
      }
      return { kind: 'replay', from: lastId, events: [...events, ...ring] };
    });
  }

  // Start following PostgreSQL from the current high-water mark (first connection, or the first after an idle time).
  #ensureLive(): Promise<void> {
    if (this.#live) return Promise.resolve();
    this.#starting ??= (async () => {
      try {
        const hw = await this.#read((r) => r.highWater());
        if (this.#closed) return;
        this.#ring = [];
        this.#floor = hw;
        this.#cursor = hw;
        this.#live = true;
        this.#gapLogged = false;
        this.#timer = setInterval(() => void this.#tail(), this.#pollMs);
        (this.#timer as { unref?: () => void }).unref?.();
      } finally {
        this.#starting = null;
      }
    })();
    return this.#starting;
  }

  #tail(): Promise<void> {
    if (this.#tailing) {
      this.#again = true;
      return this.#tailing;
    }
    this.#tailing = (async () => {
      try {
        do {
          this.#again = false;
          let more = true;
          while (more && this.#live && !this.#closed) more = await this.#tailOnce();
        } while (this.#again && this.#live && !this.#closed);
      } catch (err) {
        // PostgreSQL busy or down: the cursor stays, the next wake or poll retries. Streams keep their heartbeat.
        this.#log.warn('event hub: tail failed', { error: err instanceof Error ? err.name : 'unknown' });
      } finally {
        this.#tailing = null;
      }
    })();
    return this.#tailing;
  }

  // One batch. True when there may be more right away.
  async #tailOnce(): Promise<boolean> {
    const from = this.#cursor;
    const page = await this.#read((r) => r.after(from, this.#batch));
    if (!this.#live || this.#closed || this.#cursor !== from) return false;
    if (page.gapAfter !== null && !this.#gapLogged) {
      this.#gapLogged = true;
      this.#log.warn('event hub: audit seq gap, waiting', { after: page.gapAfter });
    }
    if (page.upTo === from) return false;
    this.#gapLogged = false;
    // Synchronous from here: the ring, the cursor and every subscriber move together.
    for (const row of page.rows) {
      const m = mapAuditRow(row);
      if (!m.ok) {
        this.#log.warn('event hub: audit record skipped', { seq: row.seq, why: m.why });
        continue;
      }
      this.#ring.push(m.event);
      if (this.#ring.length > this.#capacity) this.#floor = this.#ring.shift()!.id;
      for (const [c, sub] of this.#subscribers) {
        const e = sub.project === null ? m.event : sub.project(m.event);
        if (e !== null) c.push(e);
      }
    }
    this.#cursor = page.upTo;
    return page.scanned >= this.#batch;
  }

  #onClose(conn: SseConnection, _reason: CloseReason): void {
    this.#subscribers.delete(conn);
    if (this.#subscribers.size === 0) {
      // Nobody is reading: stop polling. The next connection starts from the then current high-water mark.
      this.#stopPolling();
      this.#live = false;
      this.#ring = [];
    }
  }

  #stopPolling(): void {
    if (this.#timer) clearInterval(this.#timer);
    this.#timer = null;
  }
}

function filterAll(project: EventFilter | null, events: readonly AnyGameEvent[]): AnyGameEvent[] {
  if (project === null) return [...events];
  const out: AnyGameEvent[] = [];
  for (const e of events) {
    const f = project(e);
    if (f !== null) out.push(f);
  }
  return out;
}

// The snapshot goes through the same filter as every other event. A filter that drops the snapshot is a programming error.
function filterSnapshot(project: EventFilter | null, id: number, data: SnapshotData): SnapshotData {
  if (project === null) return data;
  const f = project({ id: Math.max(1, id), type: 'game.snapshot', at: new Date(0).toISOString(), data });
  if (f === null || f.type !== 'game.snapshot') throw new Error('the stream filter dropped the snapshot');
  return f.data;
}
