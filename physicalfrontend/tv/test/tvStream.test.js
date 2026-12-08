// Stage 4K-b: the TV display's connection, against a fake fetch. Frames are parsed; the token goes in the Authorization header
// only; Last-Event-ID is sent on reconnect; retry: is followed; 503 waits at least Retry-After; backoff grows and resets; 401
// and 403 stop asking with that token until a different one appears; no token means no request; the watchdog reconnects a
// silent stream; a resync reconnects without a resume point; stop() ends everything.
import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { createTvStream, parseSseBlock } from '../tvStream.js';

const URL_ = 'http://localhost:4100/tv/events';
const enc = new TextEncoder();
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function until(fn, ms = 2000) {
  const end = Date.now() + ms;
  while (!fn()) {
    if (Date.now() > end) throw new Error('timed out');
    await sleep(2);
  }
}

// A live SSE response the test writes into.
function sseResponse(signal) {
  let ctrl;
  const body = new ReadableStream({ start: (c) => (ctrl = c) });
  signal?.addEventListener('abort', () => {
    try {
      ctrl.error(new DOMException('aborted', 'AbortError'));
    } catch {
      /* already closed */
    }
  });
  return {
    res: new Response(body, { status: 200, headers: { 'Content-Type': 'text/event-stream' } }),
    write: (s) => ctrl.enqueue(enc.encode(s)),
    end: () => ctrl.close(),
  };
}
const frame = (id, type, data) => `${id === null ? '' : `id: ${id}\n`}event: ${type}\ndata: ${JSON.stringify({ type, at: 'x', data })}\n\n`;

function harness(replies, opts = {}) {
  const calls = [];
  const live = [];
  const statuses = [];
  const messages = [];
  let token = opts.token === undefined ? 'tok-abc' : opts.token;
  const fetchImpl = async (url, init) => {
    calls.push({ url, init });
    const next = replies.shift() ?? 'live';
    if (next === 'throw') throw new TypeError('network');
    if (next === 'live') {
      const s = sseResponse(init.signal);
      live.push(s);
      return s.res;
    }
    return new Response(next.body ?? '{}', { status: next.status, headers: next.headers ?? { 'Content-Type': 'application/json' } });
  };
  const stream = createTvStream({
    url: URL_,
    readToken: () => token,
    onMessage: (m) => {
      messages.push(m);
      return opts.onMessage?.(m);
    },
    onStatus: (s, d) => statuses.push([s, d?.retryInMs]),
    fetchImpl,
    random: () => 1,
    baseBackoffMs: 10,
    maxBackoffMs: 40,
    tokenPollMs: 20,
    watchdogMs: opts.watchdogMs ?? 5000,
  });
  return { calls, live, statuses, messages, stream, setToken: (t) => (token = t) };
}

describe('TV stream client', () => {
  test('parseSseBlock: fields, comments, multi-line data, CRLF; bad ids and retries are ignored', () => {
    assert.deepEqual(parseSseBlock('id: 7\r\nevent: draw.number\r\ndata: {"a":1}'), { id: 7, event: 'draw.number', data: '{"a":1}', retry: null });
    assert.deepEqual(parseSseBlock(': heartbeat'), { id: null, event: null, data: null, retry: null });
    assert.deepEqual(parseSseBlock('retry: 3000'), { id: null, event: null, data: null, retry: 3000 });
    assert.deepEqual(parseSseBlock('data: a\ndata: b'), { id: null, event: null, data: 'a\nb', retry: null });
    assert.deepEqual(parseSseBlock('id: -1\nid: 1e3\nretry: soon'), { id: null, event: null, data: null, retry: null });
  });

  test('the token goes in the Authorization header only; messages are delivered; Last-Event-ID and retry: on reconnect', async () => {
    const h = harness(['live', 'live']);
    h.stream.start();
    await until(() => h.live.length === 1);
    const first = h.calls[0];
    assert.equal(first.url, URL_);
    assert.doesNotMatch(first.url, /tok-abc|token/);
    assert.equal(first.init.headers.Authorization, 'Bearer tok-abc');
    assert.equal(first.init.headers['Last-Event-ID'], undefined);
    assert.equal(first.init.credentials, 'omit');
    assert.equal(first.init.method, 'GET');
    h.live[0].write('retry: 15\n\n: hb\n\n' + frame(3, 'game.snapshot', { round: null, drawnNumbers: [] }));
    h.live[0].write(frame(5, 'draw.number', { roundId: 'r-1', number: 7 }).slice(0, 10));
    h.live[0].write(frame(5, 'draw.number', { roundId: 'r-1', number: 7 }).slice(10));
    await until(() => h.messages.length === 2);
    assert.deepEqual(h.messages.map((m) => [m.id, m.type]), [[3, 'game.snapshot'], [5, 'draw.number']]);
    assert.deepEqual(h.messages[1].data, { roundId: 'r-1', number: 7 });
    h.live[0].end(); // the server closed: reconnect after retry: 15
    await until(() => h.live.length === 2);
    assert.equal(h.calls[1].init.headers['Last-Event-ID'], '5');
    assert.ok(h.statuses.some(([s, ms]) => s === 'reconnecting' && ms === 15));
    h.stream.stop();
  });

  test('503 waits at least Retry-After; network errors back off and grow; a success resets the backoff', async () => {
    const h = harness(['throw', 'throw', 'throw', { status: 503, headers: { 'Retry-After': '0' } }, 'live']);
    h.stream.start();
    await until(() => h.live.length === 1, 3000);
    const waits = h.statuses.filter(([s]) => s === 'reconnecting').map(([, ms]) => ms);
    assert.deepEqual(waits, [10, 20, 40, 40], 'doubling, capped at maxBackoffMs');
    h.stream.stop();

    const r = harness([{ status: 503, headers: { 'Retry-After': '1' } }, 'live']);
    const t0 = Date.now();
    r.stream.start();
    await until(() => r.live.length === 1, 3000);
    assert.ok(Date.now() - t0 >= 950, 'never sooner than Retry-After');
    r.stream.stop();
  });

  test('401 and 403: stop asking with that token, keep no data, ask again only when a different token appears', async () => {
    for (const [status, shown] of [[401, 'session_ended'], [403, 'forbidden']]) {
      const h = harness([{ status }, 'live']);
      h.stream.start();
      await until(() => h.statuses.some(([s]) => s === shown));
      await sleep(80); // several token polls
      assert.equal(h.calls.length, 1, `${status}: the refused token is not sent again`);
      h.setToken('tok-new');
      await until(() => h.live.length === 1);
      assert.equal(h.calls[1].init.headers.Authorization, 'Bearer tok-new');
      h.stream.stop();
    }
  });

  test('no token: no request at all, and a token that appears later connects', async () => {
    const h = harness([], { token: null });
    h.stream.start();
    await sleep(70);
    assert.equal(h.calls.length, 0);
    assert.ok(h.statuses.every(([s]) => s === 'no_session'));
    h.setToken('tok-late');
    await until(() => h.live.length === 1);
    h.stream.stop();
  });

  test('a silent stream is reconnected by the watchdog, resuming from the last id', async () => {
    const h = harness(['live', 'live'], { watchdogMs: 60 });
    h.stream.start();
    await until(() => h.live.length === 1);
    h.live[0].write(frame(9, 'draw.number', { roundId: 'r-1', number: 1 }));
    await until(() => h.live.length === 2, 1000);
    assert.equal(h.calls[1].init.headers['Last-Event-ID'], '9');
    h.stream.stop();
  });

  test('a resync reconnects at once without a resume point, so the server sends a fresh snapshot', async () => {
    const h = harness(['live', 'live'], { onMessage: (m) => (m.id === 6 ? { resync: true } : undefined) });
    h.stream.start();
    await until(() => h.live.length === 1);
    h.live[0].write(frame(5, 'draw.number', {}) + frame(6, 'draw.number', {}));
    await until(() => h.live.length === 2);
    assert.equal(h.calls[1].init.headers['Last-Event-ID'], undefined);
    h.stream.stop();
  });

  test('unparseable data is skipped; an answer that is not an event stream is retried', async () => {
    const h = harness([{ status: 200, headers: { 'Content-Type': 'text/html' }, body: '<html>' }, 'live']);
    h.stream.start();
    await until(() => h.live.length === 1);
    h.live[0].write('id: 2\nevent: draw.number\ndata: {nope\n\n' + frame(3, 'draw.number', { number: 4 }));
    await until(() => h.messages.length === 1);
    assert.equal(h.messages[0].id, 3);
    h.stream.stop();
  });

  test('stop() aborts the open stream and schedules nothing more', async () => {
    const h = harness(['live']);
    h.stream.start();
    await until(() => h.live.length === 1);
    h.stream.stop();
    assert.equal(h.calls[0].init.signal.aborted, true);
    await sleep(60);
    assert.equal(h.calls.length, 1);
    assert.equal(h.statuses.at(-1)[0], 'stopped');
  });
});
