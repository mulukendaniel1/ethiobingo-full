// Reads an SSE byte stream in tests: collects whole messages (split at the blank line) as they arrive.
export interface SseMessage {
  readonly id: number | null;
  readonly event: string | null;
  readonly data: unknown;
  readonly comment: string | null;
  readonly retry: number | null;
  readonly raw: string;
}

export function parseSse(raw: string): SseMessage {
  let id: number | null = null;
  let event: string | null = null;
  let data: unknown = null;
  let comment: string | null = null;
  let retry: number | null = null;
  for (const line of raw.split('\n')) {
    if (line.startsWith(': ')) comment = line.slice(2);
    else if (line.startsWith('id: ')) id = Number(line.slice(4));
    else if (line.startsWith('event: ')) event = line.slice(7);
    else if (line.startsWith('data: ')) data = JSON.parse(line.slice(6));
    else if (line.startsWith('retry: ')) retry = Number(line.slice(7));
  }
  return { id, event, data, comment, retry, raw };
}

export class SseReader {
  readonly messages: SseMessage[] = [];
  raw = '';
  done = false;
  #buf = '';
  readonly #reader: ReadableStreamDefaultReader<Uint8Array>;
  readonly #decoder = new TextDecoder();
  #pump: Promise<void> | null = null;

  constructor(stream: ReadableStream<Uint8Array>) {
    this.#reader = stream.getReader();
  }

  // Events only (no retry line, no heartbeat).
  get events(): SseMessage[] {
    return this.messages.filter((m) => m.event !== null);
  }

  // Reads until `until` holds, the stream ends, or `ms` passes. Returns whether `until` held.
  async read(until: (r: SseReader) => boolean, ms = 2000): Promise<boolean> {
    const deadline = Date.now() + ms;
    while (!until(this) && !this.done && Date.now() < deadline) {
      this.#pump ??= this.#next();
      const pending = this.#pump;
      const timer = new Promise<'t'>((r) => setTimeout(() => r('t'), Math.max(1, deadline - Date.now())));
      if ((await Promise.race([pending.then(() => 'p' as const), timer])) === 'p') this.#pump = null;
    }
    return until(this);
  }

  async #next(): Promise<void> {
    const { value, done } = await this.#reader.read();
    if (done) {
      this.done = true;
      return;
    }
    const text = this.#decoder.decode(value, { stream: true });
    this.raw += text;
    this.#buf += text;
    let i: number;
    while ((i = this.#buf.indexOf('\n\n')) !== -1) {
      this.messages.push(parseSse(this.#buf.slice(0, i)));
      this.#buf = this.#buf.slice(i + 2);
    }
  }

  async cancel(): Promise<void> {
    await this.#reader.cancel().catch(() => undefined);
  }
}
