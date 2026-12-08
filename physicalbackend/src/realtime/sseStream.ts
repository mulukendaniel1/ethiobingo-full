// One SSE connection (Stage 4K-a): the byte stream a client reads, and the rules for what may be written to it.
//   - The first bytes are the retry line. Then the start (a snapshot, or a replay), then live events.
//   - Until the start is written, live events are held back; after it, held-back events at or below the start id are dropped.
//   - An event is written only when its id is above the last id written: no duplicates, no going back, ever.
//   - A heartbeat comment keeps the connection open. Bun closes a request that is idle for 10 s by default, so the default heartbeat
//     is 8 s, below that (the 15 s of events.ts would be cut).
//   - The caller's access is checked again at least every reauthMs (each wait is reauthMs scaled by a random 0.75 to 1, so streams
//     opened together do not check together). Refused, failing, or not answered within reauthTimeoutMs: the stream ends, and the
//     client's reconnect gets the normal 401 / 403. So access lost is noticed within reauthMs + reauthTimeoutMs.
//   - Backpressure: a client that has not read maxBacklog live messages is disconnected. Its reconnect resumes from Last-Event-ID.
//     The start goes out as ONE message, so a long replay never counts against the backlog.
//   - close() is idempotent and always clears the timers.
import { formatSseComment, formatSseEvent, formatSseRetry, SSE_RETRY_MS, type AnyGameEvent, type SnapshotData } from './events.ts';

export type CloseReason = 'client' | 'slow' | 'unauthorized' | 'shutdown' | 'error';

export interface SseConnectionOptions {
  readonly heartbeatMs: number;
  readonly reauthMs: number;
  readonly maxBacklog: number;
  readonly reauthTimeoutMs?: number; // default 5000
  readonly authorize: () => Promise<boolean>;
  readonly onClose: (reason: CloseReason) => void;
  readonly now?: () => Date;
  readonly random?: () => number; // [0, 1), for the check spread
}

const encoder = new TextEncoder();

// game.snapshot carries the audit high-water mark as its id. With no audit record at all (id 0) the snapshot is sent without an
// id line, so the client keeps no Last-Event-ID and the next connection gets a snapshot again.
export function formatSnapshot(id: number, at: string, data: SnapshotData): string {
  if (id >= 1) return formatSseEvent({ id, type: 'game.snapshot', at, data });
  return `event: game.snapshot\ndata: ${JSON.stringify({ type: 'game.snapshot', at, data })}\n\n`;
}

export class SseConnection {
  readonly stream: ReadableStream<Uint8Array>;
  #controller: ReadableStreamDefaultController<Uint8Array> | null = null;
  #closed = false;
  #started = false;
  #held: AnyGameEvent[] = [];
  #lastId = 0;
  #heartbeat: ReturnType<typeof setInterval> | null = null;
  #reauth: ReturnType<typeof setTimeout> | null = null;
  readonly #opts: SseConnectionOptions;

  constructor(opts: SseConnectionOptions) {
    this.#opts = opts;
    this.stream = new ReadableStream<Uint8Array>(
      {
        start: (c) => {
          this.#controller = c;
        },
        cancel: () => this.close('client'),
      },
      new CountQueuingStrategy({ highWaterMark: Math.max(1, opts.maxBacklog) }),
    );
    this.#write(formatSseRetry(SSE_RETRY_MS), false);
  }

  get closed(): boolean {
    return this.#closed;
  }

  get lastId(): number {
    return this.#lastId;
  }

  // Start with a snapshot taken at audit seq `id`.
  startWithSnapshot(id: number, data: SnapshotData): void {
    this.#start(formatSnapshot(id, (this.#opts.now?.() ?? new Date()).toISOString(), data), id);
  }

  // Start by replaying `events` (ascending, all above `fromId`) after the client's Last-Event-ID `fromId`.
  startWithReplay(fromId: number, events: readonly AnyGameEvent[]): void {
    let text = '';
    let last = fromId;
    for (const e of events) {
      if (e.id <= last) continue;
      text += formatSseEvent(e);
      last = e.id;
    }
    this.#start(text, last);
  }

  // A live event. Held back until the start is written.
  push(event: AnyGameEvent): void {
    if (this.#closed) return;
    if (!this.#started) {
      this.#held.push(event);
      return;
    }
    this.#send(event);
  }

  close(reason: CloseReason): void {
    if (this.#closed) return;
    this.#closed = true;
    if (this.#heartbeat) clearInterval(this.#heartbeat);
    if (this.#reauth) clearTimeout(this.#reauth);
    this.#held = [];
    try {
      this.#controller?.close();
    } catch {
      /* already closed or cancelled by the client */
    }
    this.#opts.onClose(reason);
  }

  #start(text: string, lastId: number): void {
    if (this.#closed || this.#started) return;
    this.#started = true;
    this.#lastId = lastId;
    if (text !== '') this.#write(text, false);
    const held = this.#held;
    this.#held = [];
    for (const e of held) this.#send(e);
    this.#heartbeat = setInterval(() => this.#write(formatSseComment('ping'), true), this.#opts.heartbeatMs);
    (this.#heartbeat as { unref?: () => void }).unref?.();
    this.#scheduleRecheck();
  }

  // One check at a time: the next wait starts when a check has finished.
  #scheduleRecheck(): void {
    if (this.#closed) return;
    const spread = 0.75 + 0.25 * Math.min(1, Math.max(0, (this.#opts.random ?? Math.random)()));
    this.#reauth = setTimeout(() => void this.#recheck(), Math.floor(this.#opts.reauthMs * spread));
    (this.#reauth as { unref?: () => void }).unref?.();
  }

  #send(event: AnyGameEvent): void {
    if (event.id <= this.#lastId) return; // already in the snapshot or the replay, or already sent
    this.#lastId = event.id;
    this.#write(formatSseEvent(event), true);
  }

  // `counted` writes are live traffic and subject to the backlog limit.
  #write(text: string, counted: boolean): void {
    if (this.#closed || this.#controller === null) return;
    if (counted && this.#controller.desiredSize !== null && this.#controller.desiredSize <= 0) {
      this.close('slow');
      return;
    }
    try {
      this.#controller.enqueue(encoder.encode(text));
    } catch {
      this.close('error');
    }
  }

  async #recheck(): Promise<void> {
    if (this.#closed) return;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const late = new Promise<'late'>((r) => {
      timer = setTimeout(() => r('late'), this.#opts.reauthTimeoutMs ?? 5000);
    });
    try {
      const answer = await Promise.race([this.#opts.authorize(), late]);
      if (answer !== true) this.close('unauthorized'); // refused, or no answer in time: fail closed
    } catch {
      this.close('unauthorized'); // could not confirm access: fail closed
    } finally {
      clearTimeout(timer);
    }
    this.#scheduleRecheck();
  }
}
