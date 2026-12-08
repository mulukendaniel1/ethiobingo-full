// Stage S2: where the TV finds the operator session, against fake windows. The token is read on every call from the getter the
// dashboard defines on the window that opened the TV; no opener, a closed or foreign opener, no getter, a throwing getter or anything
// but a bearer token means no session; nothing is ever written to the opener and nothing is kept between calls; the stream client
// asks with exactly the token the dashboard holds, and makes no request while it holds none.
import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { TOKEN_MAX_LENGTH, readOperatorToken } from '../tvSession.js';
import { createTvStream } from '../tvStream.js';

const TOKEN = 'eyJhbGciOiJIUzI1NiJ9.eyJ1c2VySWQiOiJ4In0.c2lnbmF0dXJl';
const dashboard = (token) => ({ closed: false, physicalTvSession: Object.freeze({ token: () => token }) });
const tvOpenedBy = (opener) => ({ opener });

// An opener that records every access and refuses every change.
function recordingOpener(target) {
  const reads = [];
  const writes = [];
  const proxy = new Proxy(target, {
    get: (t, k) => (reads.push(String(k)), Reflect.get(t, k)),
    set: (t, k) => (writes.push(`set ${String(k)}`), true),
    defineProperty: (t, k) => (writes.push(`define ${String(k)}`), true),
    deleteProperty: (t, k) => (writes.push(`delete ${String(k)}`), true),
  });
  return { proxy, reads, writes };
}

describe('TV session: the token of the dashboard that opened this window', () => {
  test('the dashboard holds a token: it is returned as is', () => {
    assert.equal(readOperatorToken(tvOpenedBy(dashboard(TOKEN))), TOKEN);
  });

  test('no session: no window (Node), no opener, a closed opener, no getter, a getter that is not a function', () => {
    assert.equal(readOperatorToken(), null, 'no window at all');
    assert.equal(readOperatorToken(undefined), null);
    assert.equal(readOperatorToken({}), null, 'opened directly: no opener');
    assert.equal(readOperatorToken(tvOpenedBy(null)), null);
    assert.equal(readOperatorToken(tvOpenedBy({ ...dashboard(TOKEN), closed: true })), null, 'the dashboard window was closed');
    assert.equal(readOperatorToken(tvOpenedBy({ closed: false })), null, 'an opener without the getter');
    assert.equal(readOperatorToken(tvOpenedBy({ closed: false, physicalTvSession: null })), null);
    assert.equal(readOperatorToken(tvOpenedBy({ closed: false, physicalTvSession: { token: TOKEN } })), null, 'a value, not a getter');
    assert.equal(readOperatorToken(tvOpenedBy('opener')), null);
  });

  test('an opener of another origin (reading it throws) and a getter that throws: no session, no exception', () => {
    const foreign = new Proxy({ closed: false }, { get: (t, k) => { if (k === 'closed') return false; throw new DOMException('Blocked a frame', 'SecurityError'); } });
    assert.equal(readOperatorToken(tvOpenedBy(foreign)), null);
    const throwing = { closed: false, physicalTvSession: { token: () => { throw new Error('boom'); } } };
    assert.equal(readOperatorToken(tvOpenedBy(throwing)), null);
    const win = new Proxy({}, { get: () => { throw new DOMException('Blocked', 'SecurityError'); } });
    assert.equal(readOperatorToken(win), null, 'even reading opener throws');
  });

  test('anything but a bearer token is no session: signed out, empty, not a string, spaces, line breaks, too long', () => {
    for (const bad of [null, undefined, '', 42, {}, ['x'], 'two words', 'a\r\nX-Other: 1', 'tab\there', ' lead', 'trail ', 'é', 'a'.repeat(TOKEN_MAX_LENGTH + 1)]) {
      assert.equal(readOperatorToken(tvOpenedBy(dashboard(bad))), null, JSON.stringify(bad)?.slice(0, 40));
    }
    assert.equal(readOperatorToken(tvOpenedBy(dashboard('a'.repeat(TOKEN_MAX_LENGTH)))), 'a'.repeat(TOKEN_MAX_LENGTH));
    assert.equal(readOperatorToken(tvOpenedBy(dashboard('abc~+/._-=='))), 'abc~+/._-==');
  });

  test('read on every call, kept nowhere: sign-in, another account and sign-out on the dashboard are seen at once', () => {
    let current = null;
    const win = tvOpenedBy({ closed: false, physicalTvSession: Object.freeze({ token: () => current }) });
    assert.equal(readOperatorToken(win), null);
    current = TOKEN;
    assert.equal(readOperatorToken(win), TOKEN);
    current = 'other.account.token';
    assert.equal(readOperatorToken(win), 'other.account.token');
    current = null;
    assert.equal(readOperatorToken(win), null);
  });

  test('read only: the opener is never written, and only closed and physicalTvSession are read', () => {
    const r = recordingOpener(dashboard(TOKEN));
    assert.equal(readOperatorToken(tvOpenedBy(r.proxy)), TOKEN);
    assert.equal(readOperatorToken(tvOpenedBy(r.proxy)), TOKEN);
    assert.deepEqual(r.writes, []);
    assert.deepEqual([...new Set(r.reads)].sort(), ['closed', 'physicalTvSession']);
    const s = recordingOpener({ token: () => TOKEN });
    assert.equal(readOperatorToken(tvOpenedBy({ closed: false, physicalTvSession: s.proxy })), TOKEN);
    assert.deepEqual(s.writes, []);
    assert.deepEqual(s.reads, ['token'], 'read once, checked to be a function, then called');
  });

  test('the getter is read once: what was checked is what is called, even if the property changes in between', () => {
    let reads = 0;
    const swapping = {
      get token() {
        reads += 1;
        return reads === 1 ? () => TOKEN : 'not a function any more';
      },
    };
    assert.equal(readOperatorToken(tvOpenedBy({ closed: false, physicalTvSession: swapping })), TOKEN);
    assert.equal(reads, 1);
    let readsBad = 0;
    const badFirst = {
      get token() {
        readsBad += 1;
        return readsBad === 1 ? 'a value' : () => TOKEN;
      },
    };
    assert.equal(readOperatorToken(tvOpenedBy({ closed: false, physicalTvSession: badFirst })), null, 'a value first: no session');
    assert.equal(readsBad, 1);
  });

  test('the getter is called on its own, without the session object as this', () => {
    let seenThis = 'not called';
    const session = { token: function () { seenThis = this; return TOKEN; } };
    assert.equal(readOperatorToken(tvOpenedBy({ closed: false, physicalTvSession: session })), TOKEN);
    assert.equal(seenThis, undefined);
  });

  test('with the stream client: no request while the dashboard holds no token; then exactly its token in the header', async () => {
    let current = null;
    const win = tvOpenedBy({ closed: false, physicalTvSession: Object.freeze({ token: () => current }) });
    const calls = [];
    const statuses = [];
    const stream = createTvStream({
      url: 'http://localhost:4100/tv/events',
      readToken: () => readOperatorToken(win),
      onMessage: () => undefined,
      onStatus: (s) => statuses.push(s),
      fetchImpl: async (url, init) => {
        calls.push({ url, auth: init.headers.Authorization, credentials: init.credentials });
        return new Response('', { status: 503 });
      },
      tokenPollMs: 10,
      baseBackoffMs: 10_000,
      random: () => 0,
    });
    stream.start();
    await new Promise((r) => setTimeout(r, 40));
    assert.equal(calls.length, 0, 'signed out: no request');
    assert.ok(statuses.includes('no_session'));
    current = TOKEN;
    const end = Date.now() + 2000;
    while (calls.length === 0 && Date.now() < end) await new Promise((r) => setTimeout(r, 5));
    stream.stop();
    assert.deepEqual(calls[0], { url: 'http://localhost:4100/tv/events', auth: `Bearer ${TOKEN}`, credentials: 'omit' });
    assert.equal(calls[0].url.includes(TOKEN), false, 'never in the URL');
  });
});
