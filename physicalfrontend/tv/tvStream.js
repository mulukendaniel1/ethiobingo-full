// @ts-check
// The TV display's live connection (Stage 4K-b): GET /tv/events read with fetch(), so the operator token goes in the
// Authorization header, never in the URL or a cookie (EventSource cannot send headers).
//   - resumes with the Last-Event-ID header (kept in memory only); the server answers with an exact replay or a fresh snapshot;
//   - follows the server's `retry:`; reconnects when no byte arrived for watchdogMs (the server sends a heartbeat every 8 s);
//   - 503, 429, a network error or an unexpected answer: retries with backoff and jitter (1 s doubling to 30 s), never sooner than
//     Retry-After;
//   - 401 (session ended) and 403 (no access): stops asking the server with that token. It never logs anyone out and never writes
//     or clears any storage; it only looks for a different token every tokenPollMs (the operator signed in again);
//   - no token yet: makes no request at all.
// Nothing is logged: not the token, not an event.

/** @typedef {{ readonly id: number | null, readonly type: string, readonly data: unknown }} StreamMessage */
/** @typedef {'no_session' | 'connecting' | 'live' | 'reconnecting' | 'session_ended' | 'forbidden' | 'stopped'} StreamStatus */
/**
 * @typedef {object} TvStreamOptions
 * @property {string} url
 * @property {() => string | null} readToken
 * @property {(msg: StreamMessage) => { resync?: boolean } | void} onMessage  return { resync: true } to restart from a snapshot
 * @property {(status: StreamStatus, detail?: { retryInMs?: number }) => void} onStatus
 * @property {typeof fetch} [fetchImpl]
 * @property {() => number} [random]
 * @property {number} [watchdogMs]      default 20000
 * @property {number} [baseBackoffMs]   default 1000
 * @property {number} [maxBackoffMs]    default 30000
 * @property {number} [tokenPollMs]     default 5000
 */

/** One SSE message from its lines. @param {string} block @returns {{ id: number | null, event: string | null, data: string | null, retry: number | null }} */
export function parseSseBlock(block) {
  /** @type {number | null} */ let id = null;
  /** @type {string | null} */ let event = null;
  /** @type {string[]} */ const data = [];
  /** @type {number | null} */ let retry = null;
  for (const raw of block.split('\n')) {
    const line = raw.endsWith('\r') ? raw.slice(0, -1) : raw;
    if (line === '' || line.startsWith(':')) continue;
    const colon = line.indexOf(':');
    const field = colon === -1 ? line : line.slice(0, colon);
    let value = colon === -1 ? '' : line.slice(colon + 1);
    if (value.startsWith(' ')) value = value.slice(1);
    if (field === 'id' && /^[0-9]{1,15}$/.test(value)) id = Number(value);
    else if (field === 'event') event = value;
    else if (field === 'data') data.push(value);
    else if (field === 'retry' && /^[0-9]{1,7}$/.test(value)) retry = Number(value);
  }
  return { id, event, data: data.length === 0 ? null : data.join('\n'), retry };
}

/** @param {string | null} header @returns {number} */
function retryAfterMs(header) {
  if (header === null || !/^[0-9]{1,5}$/.test(header.trim())) return 0;
  return Number(header.trim()) * 1000;
}

/** @param {TvStreamOptions} opts */
export function createTvStream(opts) {
  const fetchImpl = opts.fetchImpl ?? fetch;
  const random = opts.random ?? Math.random;
  const watchdogMs = opts.watchdogMs ?? 20_000;
  const baseBackoffMs = opts.baseBackoffMs ?? 1000;
  const maxBackoffMs = opts.maxBackoffMs ?? 30_000;
  const tokenPollMs = opts.tokenPollMs ?? 5000;

  /** @type {number | null} */ let lastId = null;
  let retryMs = 3000;
  let attempt = 0;
  let stopped = true;
  /** @type {string | null} */ let refusedToken = null;
  /** @type {ReturnType<typeof setTimeout> | null} */ let timer = null;
  /** @type {AbortController | null} */ let current = null;

  /** @param {() => void} fn @param {number} ms */
  const later = (fn, ms) => {
    if (timer !== null) clearTimeout(timer);
    timer = setTimeout(() => {
      timer = null;
      if (!stopped) fn();
    }, ms);
  };

  /** @param {number} floorMs */
  const backoff = (floorMs) => {
    const delay = Math.max(floorMs, Math.round(Math.min(maxBackoffMs, baseBackoffMs * 2 ** attempt) * (0.5 + 0.5 * random())));
    attempt += 1;
    opts.onStatus('reconnecting', { retryInMs: delay });
    later(() => void connect(), delay);
  };

  async function connect() {
    if (stopped) return;
    const token = opts.readToken();
    if (token === null || token === '') {
      opts.onStatus('no_session');
      later(() => void connect(), tokenPollMs);
      return;
    }
    if (token === refusedToken) {
      later(() => void connect(), tokenPollMs); // still the refused session: do not ask the server again
      return;
    }
    refusedToken = null;
    opts.onStatus('connecting');
    const ctrl = new AbortController();
    current = ctrl;
    /** @type {Record<string, string>} */
    const headers = { Authorization: `Bearer ${token}`, Accept: 'text/event-stream' };
    if (lastId !== null) headers['Last-Event-ID'] = String(lastId);
    /** @type {Response} */ let res;
    try {
      res = await fetchImpl(opts.url, { method: 'GET', headers, cache: 'no-store', credentials: 'omit', signal: ctrl.signal });
    } catch {
      if (!stopped) backoff(0);
      return;
    }
    if (stopped) {
      await res.body?.cancel().catch(() => undefined);
      return;
    }
    if (res.status === 401 || res.status === 403) {
      await res.body?.cancel().catch(() => undefined);
      refusedToken = token;
      opts.onStatus(res.status === 401 ? 'session_ended' : 'forbidden');
      later(() => void connect(), tokenPollMs);
      return;
    }
    const type = res.headers.get('content-type') ?? '';
    if (res.status !== 200 || res.body === null || !type.startsWith('text/event-stream')) {
      const floor = retryAfterMs(res.headers.get('retry-after'));
      await res.body?.cancel().catch(() => undefined);
      backoff(floor);
      return;
    }

    attempt = 0;
    opts.onStatus('live');
    const reader = res.body.getReader();
    const decoder = new TextDecoder();
    let buf = '';
    let restartNow = false;
    /** @type {ReturnType<typeof setTimeout> | null} */ let watchdog = null;
    const feed = () => {
      if (watchdog !== null) clearTimeout(watchdog);
      watchdog = setTimeout(() => {
        restartNow = true; // silent for too long: the connection is gone even if the socket says otherwise
        ctrl.abort();
      }, watchdogMs);
    };
    feed();
    try {
      for (;;) {
        const { value, done } = await reader.read();
        if (done) break;
        feed();
        buf += decoder.decode(value, { stream: true }).replace(/\r\n/g, '\n');
        let cut;
        while ((cut = buf.indexOf('\n\n')) !== -1) {
          const m = parseSseBlock(buf.slice(0, cut));
          buf = buf.slice(cut + 2);
          if (m.retry !== null) retryMs = m.retry;
          if (m.event === null || m.data === null) continue;
          /** @type {unknown} */ let body;
          try {
            body = JSON.parse(m.data);
          } catch {
            continue;
          }
          const inner = typeof body === 'object' && body !== null ? /** @type {Record<string, unknown>} */ (body)['data'] : undefined;
          if (m.id !== null) lastId = m.id;
          const out = opts.onMessage({ id: m.id, type: m.event, data: inner });
          if (out && out.resync === true) {
            lastId = null; // reconnect without a resume point: the server sends a fresh snapshot
            restartNow = true;
            ctrl.abort();
          }
        }
      }
    } catch {
      /* aborted (watchdog, resync, stop) or the connection broke */
    } finally {
      if (watchdog !== null) clearTimeout(watchdog);
      current = null;
    }
    if (stopped) return;
    if (restartNow) {
      later(() => void connect(), 0);
      return;
    }
    opts.onStatus('reconnecting', { retryInMs: retryMs });
    later(() => void connect(), retryMs);
  }

  return {
    start() {
      if (!stopped) return;
      stopped = false;
      void connect();
    },
    stop() {
      stopped = true;
      if (timer !== null) clearTimeout(timer);
      timer = null;
      current?.abort();
      opts.onStatus('stopped');
    },
    get lastId() {
      return lastId;
    },
  };
}
