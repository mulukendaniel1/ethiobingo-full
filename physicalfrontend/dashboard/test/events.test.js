// Stage S3c-1: live operator events (events.js). Valid events are made by the backend's own code (mapAuditRow, formatSseEvent,
// formatSnapshot, buildSnapshot) and read back through the frozen tvStream.js, so every schema rule is checked against the
// backend source, not against a copy. Then: invalid and unknown events, event ids as exact text, refresh mapping and bounded
// merging, the stream controller (401, 403, replacements, account changes, cleanup) against a fake stream, and the same paths
// against the real tvStream.js with a fake server.
import { afterEach, describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync, readdirSync } from 'node:fs';
import { createTvStream, parseSseBlock } from '../../tv/tvStream.js';
import {
  DEFAULT_MAX_REPLACEMENTS,
  NOTICE_STREAM_FORBIDDEN,
  NOTICE_STREAM_UNAVAILABLE,
  OPERATOR_EVENT_TYPES,
  REFRESH_KEYS,
  compareEventIds,
  createLiveUpdates,
  createRefresher,
  eventIdOf,
  refreshPlan,
  validateEvent,
} from '../events.js';

const BACKEND = new URL('../../../physicalbackend/src/', import.meta.url);
const { EVENT_TYPES, buildSnapshot, formatSseEvent, parseLastEventId } = await import(new URL('realtime/events.ts', BACKEND).href);
const { EVENT_AUDIT_ACTIONS, mapAuditRow } = await import(new URL('realtime/auditEvents.ts', BACKEND).href);
const { formatSnapshot } = await import(new URL('realtime/sseStream.ts', BACKEND).href);
const { DRAW_MODES, ballLabel } = await import(new URL('domain/draw.ts', BACKEND).href);
const { ROUND_STATES, OPERATOR_COMMANDS, nextState } = await import(new URL('domain/roundStateMachine.ts', BACKEND).href);

const AT = '2026-11-19T10:00:00.000Z';

// Cleanup. Every controller and every real tvStream instance made in this file is stopped after each test, also when an
// assertion failed halfway, so a failing test never leaves a timer, a token poll or an open stream behind.
const LIVE = new Set();
const REAL_STREAMS = new Set();
afterEach(() => {
  for (const l of LIVE) l.stop();
  for (const s of REAL_STREAMS) s.stop();
  LIVE.clear();
  REAL_STREAMS.clear();
});
const EVENTS_URL = 'http://localhost:4100/events';
const XSS = '<img src=x onerror=alert(1)>';

// ---- events as the backend writes them ---------------------------------------------------------------------------------

/** An audit record as the event reader returns it. */
const row = (action, payload, o = {}) => ({ seq: 10, at: AT, action, roundId: 'r_1', payload: JSON.stringify(payload), drawMode: 'manual-server', drawnCount: 0, soldCount: 1, ...o });
/** The backend's mapping, which must succeed. */
const backendEvent = (r) => {
  const m = mapAuditRow(r);
  assert.equal(m.ok, true, JSON.stringify(m));
  return m.event;
};
const wire = (r) => formatSseEvent(backendEvent(r));
/** What tvStream.js hands to onMessage for one SSE block (the same steps as its read loop). */
function fromWire(text) {
  const m = parseSseBlock(text.replace(/\n\n$/, ''));
  const body = JSON.parse(/** @type {string} */ (m.data));
  return { id: m.id, type: m.event, data: body.data };
}
const msg = (r) => fromWire(wire(r));
const transition = (action, from, to) => row(action, { command: action.slice(6), from, to, version: 2 });

const SAMPLES = {
  'game.snapshot': () => fromWire(formatSnapshot(42, AT, buildSnapshot({ round: { roundId: 'r_1', state: 'drawing', drawMode: 'auto' }, drawnNumbers: [5, 20, 75] }))),
  'round.created': () => msg(row('round.created', { state: 'selling' })),
  'round.started': () => msg(transition('round.started', 'selling', 'drawing')),
  'round.paused': () => msg(transition('round.paused', 'drawing', 'paused')),
  'round.resumed': () => msg(transition('round.resumed', 'paused', 'drawing')),
  'round.cancelled': () => msg(transition('round.cancelled', 'paused', 'cancelled')),
  'draw.number': () => msg(row('draw.number', { ball: 7, seq: 3, source: 'keyed' }, { drawnCount: 3 })),
  'sales.changed': () => msg(row('sale.created', {}, { soldCount: 4 })),
  'patterns.changed': () => msg(row('round.patterns.set', { roundId: 'r_1', revision: 2, patterns: ['row1', 'corners'] })),
  // W1e: the win and the claim events, as the backend writes them (the audit payload carries more than the event)
  'win.detected': () => msg(row('win.detected', { from: 'drawing', to: 'win_pending', seq: 5, ball: 9, cartelas: [3, 17], patterns: { 3: ['row1'] } }, { drawnCount: 5 })),
  'claim.checked': () => msg(row('claim.checked', { claimId: 'chk_1', cartelaNumber: 17, drawCount: 5, result: 'candidate', checkedBy: 'u1', clientRequestId: 'claim-req-0001' }, { drawnCount: 5 })),
  'claim.duplicate': () => msg(row('claim.duplicate', { claimId: 'chk_1', cartelaNumber: 17, drawCount: 5, clientRequestId: 'claim-req-0002' }, { drawnCount: 5 })),
  // W2: the main admin's decision, as the backend writes it (the payload carries the settlement or the reason; the event neither)
  'win.determined': () => msg(row('win.determined', { command: 'declare_win', from: 'win_pending', to: 'won', version: 9, cartelas: [3, 17], settlement: { poolSantim: 1000 } }, { drawnCount: 5 })),
  'win.rejected': () => msg(row('win.rejected', { command: 'reject_win', from: 'win_pending', to: 'cancelled', version: 9, reason: 'paper does not match' }, { drawnCount: 5 })),
  // P5-H: the close, as the backend writes it (its own round.closed record after the settle move's settlement.computed; owner
  // decision 2026-12-08), shown as round.closed
  'round.closed': () => msg(row('round.closed', { roundId: 'r-1', from: 'won', to: 'settled', version: 10 }, { drawnCount: 5 })),
};

const rejects = (m, why) => {
  const r = validateEvent(m);
  assert.equal(r.ok, false, `${why}: ${JSON.stringify(m)}`);
  return r;
};

// ---- helpers ---------------------------------------------------------------------------------------------------------

const tick = () => new Promise((r) => setImmediate(r));
const settle = async (n = 6) => {
  for (let i = 0; i < n; i++) await tick();
};
const pause = (ms) => new Promise((r) => setTimeout(r, ms));
async function waitFor(cond, what = 'condition', ms = 3000) {
  const end = Date.now() + ms;
  while (!cond()) {
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await pause(5);
  }
}
const deferred = () => {
  let resolve = () => {};
  let reject = (_e) => {};
  const promise = new Promise((a, b) => {
    resolve = a;
    reject = b;
  });
  return { promise, resolve, reject };
};

/** Like session.js: an epoch per sign-in, sign-out or expiry; isCurrent only while signed in. */
function fakeSession(token = 'tok-A') {
  let t = token;
  let e = 1;
  return {
    token: () => t,
    snapshot: () => (t === null ? null : { token: t, epoch: e }),
    isCurrent: (x) => x === e && t !== null,
    switchTo(next) {
      t = next;
      e += 1;
    },
    end() {
      t = null;
      e += 1;
    },
  };
}

/** A stand-in for createTvStream: the test drives its statuses and messages. stop() reports 'stopped' at once, as the real one. */
function fakeStreams() {
  const made = [];
  const create = (o) => {
    const s = {
      opts: o,
      started: 0,
      stopped: 0,
      lastId: null,
      start() {
        this.started += 1;
      },
      stop() {
        this.stopped += 1;
        o.onStatus('stopped');
      },
    };
    made.push(s);
    return s;
  };
  return { made, create };
}

/** createLiveUpdates with counting refresh handlers. `wait(key)` may return a promise that a load waits for. */
function setup(o = {}) {
  const session = o.session ?? fakeSession();
  const streams = fakeStreams();
  const statuses = [];
  const notices = [];
  const calls = Object.fromEntries(REFRESH_KEYS.map((k) => [k, 0]));
  const argCounts = [];
  const counts = { notAllowed: 0, checks: 0 };
  const refresh = Object.fromEntries(
    REFRESH_KEYS.map((k) => [
      k,
      (...args) => {
        calls[k] += 1;
        argCounts.push(args.length);
        return o.wait?.(k);
      },
    ]),
  );
  const live = createLiveUpdates({
    url: EVENTS_URL,
    session,
    checkSession: async () => {
      counts.checks += 1;
      return o.check ? o.check() : undefined;
    },
    refresh,
    onStatus: (s) => statuses.push(s),
    onNotice: (kind, text) => notices.push([kind, text]),
    onNotAllowed: () => {
      counts.notAllowed += 1;
    },
    createStream: o.createStream ?? streams.create,
    ...(o.streamOptions ? { streamOptions: o.streamOptions } : {}),
  });
  LIVE.add(live);
  return { session, streams, made: streams.made, statuses, notices, calls, argCounts, counts, live };
}

// =====================================================================================================================

describe('event schemas, checked against the backend source', () => {
  test('the accepted types are the backend EVENT_TYPES except session.created, which nothing in the backend sends', () => {
    assert.deepEqual([...OPERATOR_EVENT_TYPES], EVENT_TYPES.filter((t) => t !== 'session.created'));
    let senders = 0;
    for (const f of readdirSync(BACKEND, { recursive: true })) {
      if (typeof f !== 'string' || !f.endsWith('.ts')) continue;
      senders += (readFileSync(new URL(f.replaceAll('\\', '/'), BACKEND), 'utf8').match(/type: 'session\.created'/g) ?? []).length;
    }
    assert.equal(senders, 0);
    assert.equal(validateEvent({ id: 3, type: 'session.created', data: { sessionId: 's1' } }).ok, false);
    assert.deepEqual([...EVENT_AUDIT_ACTIONS], ['round.created', 'round.started', 'round.paused', 'round.resumed', 'round.cancelled', 'round.recovered', 'draw.number', 'sale.created', 'round.patterns.set', 'win.detected', 'claim.checked', 'claim.duplicate', 'win.determined', 'win.rejected', 'round.closed']); // W2; P5-H: the close (its own round.closed record)
  });

  test('one valid event of every type, as the backend writes it, is accepted; only id, type and round id come out', () => {
    for (const type of OPERATOR_EVENT_TYPES) {
      const m = SAMPLES[type]();
      assert.equal(m.type, type);
      const r = validateEvent(m);
      assert.equal(r.ok, true, `${type}: ${JSON.stringify(r)}`);
      assert.deepEqual(r.event, { id: type === 'game.snapshot' ? '42' : '10', type, roundId: 'r_1' });
    }
  });

  test('every round move the backend state machine allows is accepted, in every draw mode; the recovery pause too', () => {
    const ACTION = { start: 'round.started', pause: 'round.paused', resume: 'round.resumed', cancel: 'round.cancelled' };
    let moves = 0;
    for (const command of OPERATOR_COMMANDS) {
      for (const from of ROUND_STATES) {
        const t = nextState(from, command, { soldCount: 1 });
        if (!t.ok) continue;
        for (const drawMode of DRAW_MODES) {
          const m = msg({ ...transition(ACTION[command], from, t.to), drawMode });
          assert.equal(m.type, ACTION[command]);
          assert.equal(validateEvent(m).ok, true, `${command} from ${from} (${drawMode})`);
          moves += 1;
        }
      }
    }
    assert.equal(moves, 6 * DRAW_MODES.length); // start, pause, resume, cancel x3
    const recovered = msg(transition('round.recovered', 'drawing', 'paused'));
    assert.equal(recovered.type, 'round.paused');
    assert.equal(validateEvent(recovered).ok, true);
    for (const drawMode of DRAW_MODES) assert.equal(validateEvent(msg({ ...row('round.created', {}), drawMode })).ok, true, drawMode);
  });

  test('a round event whose state does not fit its type is refused', () => {
    const FITS = { 'round.created': 'selling', 'round.started': 'drawing', 'round.paused': 'paused', 'round.resumed': 'drawing', 'round.cancelled': 'cancelled' };
    for (const [type, fits] of Object.entries(FITS)) {
      for (const state of ROUND_STATES) {
        const m = { id: 11, type, data: { roundId: 'r_1', state, drawMode: 'auto', drawnCount: 0 } };
        assert.equal(validateEvent(m).ok, state === fits, `${type} with ${state}`);
      }
    }
  });

  test('draw.number: every ball 1 to 75 with the backend label, both sources, every order up to 75', () => {
    for (let ball = 1; ball <= 75; ball++) {
      for (const source of ['server', 'keyed']) {
        const m = msg(row('draw.number', { ball, seq: ball, source }, { drawnCount: ball }));
        assert.equal(m.data.label, ballLabel(ball));
        assert.equal(validateEvent(m).ok, true, `${ball} ${source}`);
      }
    }
  });

  test('game.snapshot: an empty log (no id line), no live round, and a round in every state and draw mode', () => {
    const empty = fromWire(formatSnapshot(0, AT, buildSnapshot({ round: null, drawnNumbers: [] })));
    assert.equal(empty.id, null);
    assert.deepEqual(validateEvent(empty), { ok: true, event: { id: null, type: 'game.snapshot', roundId: null } });
    for (const state of ROUND_STATES) {
      for (const drawMode of DRAW_MODES) {
        const m = fromWire(formatSnapshot(7, AT, buildSnapshot({ round: { roundId: 'r_2', state, drawMode }, drawnNumbers: [75, 1] })));
        assert.equal(validateEvent(m).ok, true, `${state} ${drawMode}`);
      }
    }
    const all = Array.from({ length: 75 }, (_, i) => 75 - i);
    assert.equal(validateEvent(fromWire(formatSnapshot(8, AT, buildSnapshot({ round: { roundId: 'r_3', state: 'won', drawMode: 'auto' }, drawnNumbers: all })))).ok, true);
  });

  test('sales.changed: the count the backend sends', () => {
    for (const soldCount of [1, 2, 500]) assert.equal(validateEvent(msg(row('sale.created', {}, { soldCount }))).ok, true);
  });

  test('patterns.changed (P5-C): exactly { roundId, revision } as the backend writes it; the patterns never reach the event', () => {
    for (const revision of [1, 2, 999, Number.MAX_SAFE_INTEGER]) {
      const m = msg(row('round.patterns.set', { roundId: 'r_1', revision, patterns: ['row1'] }));
      assert.deepEqual(Object.keys(m.data).sort(), ['revision', 'roundId']);
      assert.deepEqual(validateEvent(m), { ok: true, event: { id: '10', type: 'patterns.changed', roundId: 'r_1' } });
    }
    for (const revision of [0, -1, 1.5, '2', null, Number.MAX_SAFE_INTEGER + 1, Number.NaN]) {
      assert.equal(rejects({ id: 10, type: 'patterns.changed', data: { roundId: 'r_1', revision } }, String(revision)).reason, 'bad_revision');
    }
    assert.equal(rejects({ id: 10, type: 'patterns.changed', data: { roundId: '../x', revision: 1 } }, 'round id').reason, 'bad_round_id');
  });

  test('round ids: accepted exactly when the backend accepts them', () => {
    const ids = ['r_1', 'A.b:c-9', '__proto__', 'x'.repeat(64), 'x'.repeat(65), '', '../x', 'a b', 'r/1', 'r\n1', XSS, `r${String.fromCharCode(233)}`, `r${String.fromCharCode(0)}`];
    for (const roundId of ids) {
      const backend = mapAuditRow(row('sale.created', {}, { roundId })).ok;
      const ours = validateEvent({ id: 1, type: 'sales.changed', data: { roundId, soldCount: 1 } }).ok;
      assert.equal(ours, backend, JSON.stringify(roundId));
    }
  });
});

describe('invalid and unknown events are dropped', () => {
  test('unknown event names', () => {
    for (const type of ['session.created', 'round.won', 'round.settled', 'round.recovered', 'sale.created', '__proto__', 'constructor', 'toString', 'hasOwnProperty', '', 'GAME.SNAPSHOT', ' draw.number', null, undefined, 7, {}, ['draw.number']]) {
      const r = rejects({ id: 5, type, data: SAMPLES['draw.number']().data }, String(type));
      assert.equal(r.reason, 'unknown_type');
    }
  });

  test('not a message, and data that is not an object', () => {
    for (const m of [null, undefined, 'draw.number', 5, [], true]) rejects(m, 'message');
    for (const type of OPERATOR_EVENT_TYPES) {
      for (const data of [null, undefined, [], 'x', 5, true, '{"roundId":"r_1"}']) assert.equal(rejects({ id: 5, type, data }, `${type} data`).reason, 'bad_data');
    }
  });

  test('a missing field, in every type (nested round fields too)', () => {
    for (const type of OPERATOR_EVENT_TYPES) {
      const base = SAMPLES[type]();
      for (const key of Object.keys(base.data)) {
        const data = structuredClone(base.data);
        delete data[key];
        rejects({ ...base, data }, `${type} without ${key}`);
      }
      if (type === 'game.snapshot') {
        for (const key of Object.keys(base.data.round)) {
          const data = structuredClone(base.data);
          delete data.round[key];
          rejects({ ...base, data }, `snapshot round without ${key}`);
        }
      }
    }
  });

  test('a field of the wrong type or an XSS string, in every field of every type', () => {
    const BAD = ['7', 1.5, -1, null, {}, [], true, Number.NaN, XSS]; // '7' is a valid round id, so it is skipped there
    for (const type of OPERATOR_EVENT_TYPES) {
      const base = SAMPLES[type]();
      for (const key of Object.keys(base.data)) {
        for (const bad of BAD) if (!((key === 'roundId' || key === 'claimId') && bad === '7')) rejects({ ...base, data: { ...base.data, [key]: bad } }, `${type}.${key} = ${String(bad)}`);
      }
      if (type === 'game.snapshot') {
        for (const key of Object.keys(base.data.round)) {
          for (const bad of BAD) if (!(key === 'roundId' && bad === '7')) rejects({ ...base, data: { ...base.data, round: { ...base.data.round, [key]: bad } } }, `snapshot round.${key} = ${String(bad)}`);
        }
      }
    }
  });

  test('invalid balls, orders, labels and snapshots', () => {
    const draw = SAMPLES['draw.number']();
    const d = (patch) => ({ ...draw, data: { ...draw.data, ...patch } });
    for (const number of [0, 76, 7.5, -7, '7', 2 ** 53]) rejects(d({ number, label: `B-${number}` }), `ball ${number}`);
    for (const [order, drawnCount] of [[0, 0], [76, 76], [3, 4], [4, 3], [1.5, 1.5]]) rejects(d({ order, drawnCount }), `order ${order}/${drawnCount}`);
    for (const label of ['I-7', 'b-7', 'B-07', 'B7', 'B-7 ', XSS, '']) rejects(d({ label }), `label ${label}`);
    for (const source of ['auto', 'SERVER', '', XSS]) rejects(d({ source }), `source ${source}`);

    const snap = SAMPLES['game.snapshot']();
    const s = (patch, round = {}) => ({ ...snap, data: { ...snap.data, ...patch, round: { ...snap.data.round, ...round } } });
    rejects(s({ drawnNumbers: [5, 5, 75], lastNumber: 75 }), 'a repeated ball');
    rejects(s({ drawnNumbers: [5, 20, 76], lastNumber: 76 }), 'ball 76');
    rejects(s({ lastNumber: 5 }), 'lastNumber is not the last ball');
    rejects(s({}, { drawnCount: 2 }), 'drawnCount does not match');
    rejects(s({}, { drawnCount: 4 }), 'drawnCount does not match');
    rejects({ ...snap, data: { round: null, drawnNumbers: [5], lastNumber: 5 } }, 'balls without a round');
    const all = Array.from({ length: 75 }, (_, i) => i + 1);
    rejects(s({ drawnNumbers: [...all, 1], lastNumber: 1 }, { drawnCount: 76 }), '76 balls');
    rejects({ id: 9, type: 'sales.changed', data: { roundId: 'r_1', soldCount: 0 } }, 'soldCount 0');
  });

  test('a message whose fields throw when read is dropped, never thrown', () => {
    const throwing = new Proxy({}, { get: () => { throw new Error('boom'); }, has: () => { throw new Error('boom'); }, ownKeys: () => { throw new Error('boom'); } });
    assert.equal(validateEvent(throwing).ok, false);
    const data = { roundId: 'r_1' };
    Object.defineProperty(data, 'soldCount', { enumerable: true, get: () => { throw new Error('boom'); } });
    assert.deepEqual(validateEvent({ id: 3, type: 'sales.changed', data }), { ok: false, reason: 'unreadable' });
  });
});

describe('event ids: exact decimal text, never rounded, gaps are normal', () => {
  test('eventIdOf: 1 to 15 digits, as a tvStream number or canonical text; everything else is invalid', () => {
    assert.equal(eventIdOf(null), null);
    assert.equal(eventIdOf(1), '1');
    assert.equal(eventIdOf(999999999999999), '999999999999999');
    assert.equal(eventIdOf('999999999999999'), '999999999999999');
    assert.equal(eventIdOf('1'), '1');
    const tooLong = [1e15, 2 ** 53 - 1, 2 ** 53, '1000000000000000', '9007199254740993', '9'.repeat(64)];
    for (const bad of [...tooLong, 0, -1, 1.5, Number.NaN, Infinity, '0', '007', '', ' 7', '7 ', '1e3', '-1', '0x10', undefined, {}, [], true]) {
      assert.equal(eventIdOf(bad), undefined, JSON.stringify(bad) ?? String(bad));
      assert.equal(validateEvent({ ...SAMPLES['sales.changed'](), id: bad }).ok, false);
    }
  });

  test('compareEventIds compares as text: ids that one JavaScript number cannot tell apart stay different', () => {
    assert.equal(Number('9007199254740993'), Number('9007199254740992')); // why ids are never compared as numbers
    assert.equal(compareEventIds('9007199254740993', '9007199254740992'), 1);
    assert.equal(compareEventIds('9007199254740992', '9007199254740993'), -1);
    assert.equal(compareEventIds('10', '9'), 1);
    assert.equal(compareEventIds('9', '10'), -1);
    assert.equal(compareEventIds('123', '123'), 0);
    assert.equal(compareEventIds(`1${'0'.repeat(40)}`, '9'.repeat(40)), 1);
  });

  test('what tvStream.js hands over: up to 15 digits as an exact number, a longer id as null; the backend agrees on 15 digits', () => {
    for (const text of ['1', '123', '999999999999999']) {
      const n = parseSseBlock(`id: ${text}\nevent: x\ndata: {}`).id;
      assert.equal(eventIdOf(n), text, 'every id tvStream.js can hand over is valid here');
      assert.equal(parseLastEventId(String(n)), n, 'and the backend accepts it back as Last-Event-ID');
    }
    assert.equal(parseSseBlock('id: 123\nevent: x\ndata: {}').id, 123);
    assert.equal(parseSseBlock('id: 999999999999999\nevent: x\ndata: {}').id, 999999999999999);
    assert.equal(parseSseBlock('id: 1234567890123456\nevent: x\ndata: {}').id, null);
    assert.equal(parseSseBlock('id: abc\nevent: x\ndata: {}').id, null);
    assert.equal(parseLastEventId('999999999999999'), 999999999999999);
    assert.equal(parseLastEventId('1234567890123456'), null);
    assert.throws(() => formatSseEvent({ id: 2 ** 53, type: 'sales.changed', at: AT, data: { roundId: 'r_1', soldCount: 1 } }));
  });

  test('a duplicate or older id is ignored; gaps between ids are accepted and are never treated as missed events', async () => {
    const t = setup();
    t.live.start();
    const s = t.made[0];
    s.opts.onStatus('live');
    const sale = (id) => ({ ...SAMPLES['sales.changed'](), id });
    for (const id of [5, 12, 400]) s.opts.onMessage(sale(id)); // gaps: other audit records took 6..11 and 13..399
    await settle();
    assert.equal(t.live.stats().accepted, 3);
    assert.equal(t.live.lastEventId, '400');
    const before = { ...t.calls };
    for (const id of [400, 12, 1]) s.opts.onMessage(sale(id));
    await settle();
    assert.equal(t.live.stats().duplicates, 3);
    assert.deepEqual(t.calls, before, 'a duplicate refreshes nothing');
    assert.equal(t.live.stats().recoveries, 0);
    assert.equal(t.counts.checks, 0, 'a gap never makes the dashboard ask anything');
    t.live.stop();
  });

  test('a snapshot is never a duplicate and resets the baseline (the server starts over, e.g. after a database reset)', async () => {
    const t = setup();
    t.live.start();
    const s = t.made[0];
    const sale = (id) => ({ ...SAMPLES['sales.changed'](), id });
    const snap = (id) => ({ ...SAMPLES['game.snapshot'](), id });
    s.opts.onMessage(sale(400));
    s.opts.onMessage(snap(50)); // a lower high-water mark than the last id seen
    assert.equal(t.live.lastEventId, '50');
    s.opts.onMessage(sale(51));
    assert.equal(t.live.lastEventId, '51');
    s.opts.onMessage(snap(51)); // the same id again: still a snapshot, still accepted
    s.opts.onMessage(snap(null)); // an empty log: no baseline
    assert.equal(t.live.lastEventId, null);
    s.opts.onMessage(sale(2));
    await settle();
    assert.equal(t.live.stats().accepted, 6);
    assert.equal(t.live.stats().duplicates, 0);
    assert.equal(t.live.stats().withoutId, 0, 'a snapshot without an id is normal, not a lost id');
    t.live.stop();
  });

  test('a snapshot that fails the check still resets the baseline, and reloads nothing', async () => {
    const t = setup();
    t.live.start();
    const s = t.made[0];
    const sale = (id) => ({ ...SAMPLES['sales.changed'](), id });
    const good = SAMPLES['game.snapshot']();
    const badSnap = (id) => ({ ...good, id, data: { ...good.data, lastNumber: 5 } }); // lastNumber is not the last ball
    assert.equal(validateEvent(badSnap(100)).ok, false);
    s.opts.onMessage(sale(900));
    await settle();
    const before = { ...t.calls };
    s.opts.onMessage(badSnap(100));
    await settle();
    assert.deepEqual(t.calls, before, 'the invalid snapshot reloads nothing');
    assert.equal(t.live.lastEventId, '100');
    for (const id of [101, 102, 103]) s.opts.onMessage(sale(id));
    await settle();
    assert.equal(t.live.lastEventId, '103');
    assert.deepEqual({ accepted: t.live.stats().accepted, invalid: t.live.stats().invalid, duplicates: t.live.stats().duplicates }, { accepted: 4, invalid: 1, duplicates: 0 });
    assert.ok(t.calls.sales > before.sales, 'the events after it reload their parts');
    for (const id of [null, 'x', '007', 1e15]) {
      s.opts.onMessage(sale(400));
      s.opts.onMessage(badSnap(id)); // no usable id: no baseline at all
      assert.equal(t.live.lastEventId, null, String(id));
      s.opts.onMessage(sale(2));
      assert.equal(t.live.lastEventId, '2', String(id));
    }
    assert.equal(t.live.stats().duplicates, 0);
    t.live.stop();
  });

  test('an event without a readable id is still checked and refreshes, and is never called a duplicate', async () => {
    const t = setup();
    t.live.start();
    const s = t.made[0];
    s.opts.onMessage({ ...SAMPLES['sales.changed'](), id: 50 });
    s.opts.onMessage({ ...SAMPLES['sales.changed'](), id: null });
    s.opts.onMessage({ ...SAMPLES['sales.changed'](), id: null, data: { roundId: XSS, soldCount: 1 } });
    await settle();
    assert.equal(t.live.stats().accepted, 2);
    assert.equal(t.live.stats().withoutId, 1);
    assert.equal(t.live.stats().invalid, 1);
    assert.equal(t.live.lastEventId, '50', 'no id is invented');
    t.live.stop();
  });

  test('the callback never asks tvStream.js to resync (that would drop Last-Event-ID) and never throws', async () => {
    const t = setup({ wait: () => { throw new Error('refresh failed'); } });
    t.live.start();
    const s = t.made[0];
    const inputs = [SAMPLES['draw.number'](), SAMPLES['draw.number'](), { id: 99, type: 'nope', data: {} }, null, { id: 'x' }, new Proxy({}, { get: () => { throw new Error('boom'); } })];
    for (const m of inputs) assert.equal(s.opts.onMessage(m), undefined);
    for (const st of ['connecting', 'live', 'reconnecting', 'no_session', 'stopped']) assert.doesNotThrow(() => s.opts.onStatus(st));
    await settle();
    t.live.stop();
  });
});

describe('refresh mapping and bounded merging', () => {
  test('which parts each event reloads', () => {
    const ROUND = ['overview', 'liveRound', 'rounds'];
    const expected = {
      'game.snapshot': REFRESH_KEYS,
      'round.created': ROUND,
      'round.started': ROUND,
      'round.paused': ROUND,
      'round.resumed': ROUND,
      'round.cancelled': [...ROUND, 'money'], // P5-H: its refunds
      'draw.number': ['overview', 'draws'],
      'sales.changed': ['overview', 'sales'],
      'patterns.changed': ['patterns'],
      'win.detected': [...ROUND, 'claims'],
      'claim.checked': ['claims'],
      'claim.duplicate': ['claims'],
      'win.determined': [...ROUND, 'claims', 'money'], // W2; P5-H
      'win.rejected': [...ROUND, 'claims', 'money'], // W2; P5-H
      'round.closed': [...ROUND, 'money'], // P5-H
    };
    for (const type of OPERATOR_EVENT_TYPES) {
      const r = validateEvent(SAMPLES[type]());
      assert.equal(r.ok, true);
      if (r.ok) assert.deepEqual([...refreshPlan(r.event)], [...expected[type]], type);
    }
    assert.deepEqual([...REFRESH_KEYS], ['overview', 'liveRound', 'rounds', 'draws', 'sales', 'patterns', 'claims', 'money']); // W1e: claims; P5-H: money
    assert.deepEqual([...refreshPlan({ id: '1', type: 'session.created', roundId: null })], []);
  });

  test('a burst of 200 requests while a load runs costs exactly two loads; after that it is idle', async () => {
    const gates = [];
    let calls = 0;
    const r = createRefresher({
      overview: () => {
        calls += 1;
        const g = deferred();
        gates.push(g);
        return g.promise;
      },
    });
    for (let i = 0; i < 200; i++) r.request(['overview', 'overview']);
    await settle();
    assert.equal(calls, 1);
    gates[0].resolve();
    await settle();
    assert.equal(calls, 2, 'one more, for everything that came in meanwhile');
    gates[1].resolve();
    await settle();
    assert.equal(calls, 2, 'nothing left');
    r.request(['overview']);
    await settle();
    assert.equal(calls, 3);
    gates[2].resolve();
    await settle();
    assert.deepEqual(r.runs(), { overview: 3 });
  });

  test('a load that throws or rejects does not stop later loads, and nothing is thrown to the caller', async () => {
    let calls = 0;
    const r = createRefresher({
      overview: () => {
        calls += 1;
        if (calls === 1) throw new Error('sync');
        return Promise.reject(new Error('async'));
      },
    });
    assert.doesNotThrow(() => r.request(['overview']));
    await settle();
    r.request(['overview']);
    await settle();
    r.request(['overview']);
    await settle();
    assert.equal(calls, 3);
  });

  test('unknown keys, keys without a handler and inherited names are ignored', async () => {
    let calls = 0;
    const r = createRefresher({ overview: () => void (calls += 1) });
    r.request(['__proto__', 'constructor', 'toString', 'hasOwnProperty', 'sales', 'nope', '']);
    await settle();
    assert.equal(calls, 0);
    assert.deepEqual(r.runs(), {});
  });

  test('after stop, the queued load and new requests never run', async () => {
    let calls = 0;
    const g = deferred();
    const r = createRefresher({
      overview: () => {
        calls += 1;
        return g.promise;
      },
    });
    r.request(['overview']);
    r.request(['overview']);
    await settle();
    r.stop();
    g.resolve();
    await settle();
    r.request(['overview']);
    await settle();
    assert.equal(calls, 1);
  });
});

describe('the stream controller (fake stream)', () => {
  test('starts only with a session, once per session; the stream gets the configured url and a token getter, never a token', () => {
    const session = fakeSession(null);
    const t = setup({ session });
    assert.equal(t.live.start(), false);
    assert.equal(t.made.length, 0);
    session.switchTo('tok-A');
    assert.equal(t.live.start(), true);
    assert.equal(t.live.start(), false, 'the same session: no second stream');
    assert.equal(t.made.length, 1);
    assert.equal(t.made[0].started, 1);
    const o = t.made[0].opts;
    assert.equal(o.url, EVENTS_URL);
    assert.equal(o.readToken(), 'tok-A');
    assert.equal(JSON.stringify(o).includes('tok-A'), false, 'no token in the options');
    assert.equal(Object.hasOwn(o, 'headers'), false);
    t.live.stop();
  });

  test('statuses reach the page; "stopped" and statuses of a stopped instance do not; a failing listener does not reach tvStream.js', () => {
    const t = setup();
    t.live.start();
    const s = t.made[0];
    for (const st of ['connecting', 'live', 'reconnecting', 'connecting', 'live']) s.opts.onStatus(st);
    assert.deepEqual(t.statuses, ['connecting', 'live', 'reconnecting', 'connecting', 'live']);
    t.live.stop();
    assert.equal(s.stopped, 1);
    s.opts.onStatus('live');
    s.opts.onMessage(SAMPLES['draw.number']());
    assert.deepEqual(t.statuses, ['connecting', 'live', 'reconnecting', 'connecting', 'live'], 'nothing after stop');
    const bad = createLiveUpdates({ url: EVENTS_URL, session: fakeSession(), checkSession: async () => {}, refresh: {}, onStatus: () => { throw new Error('listener'); }, createStream: fakeStreams().create });
    LIVE.add(bad);
    bad.start();
    assert.equal(bad.running, true);
    bad.stop();
  });

  test('back to live after a break (reconnect or a silent connection) reloads every part once; the first live does not', async () => {
    const t = setup();
    t.live.start();
    const s = t.made[0];
    s.opts.onStatus('connecting');
    s.opts.onStatus('live');
    await settle();
    assert.equal(t.live.stats().recoveries, 0);
    s.opts.onStatus('reconnecting');
    s.opts.onStatus('connecting');
    s.opts.onStatus('live');
    await settle();
    assert.equal(t.live.stats().recoveries, 1);
    assert.deepEqual(t.calls, { overview: 1, liveRound: 1, rounds: 1, draws: 1, sales: 1, patterns: 1, claims: 1, money: 1 });
    s.opts.onStatus('connecting'); // the watchdog path: no 'reconnecting' in between
    s.opts.onStatus('live');
    await settle();
    assert.equal(t.live.stats().recoveries, 2);
    assert.deepEqual(t.argCounts.filter((n) => n !== 0), [], 'refresh handlers never get event data');
    t.live.stop();
  });

  test('an invalid or unknown event changes nothing and reloads nothing', async () => {
    const t = setup();
    t.live.start();
    const s = t.made[0];
    s.opts.onStatus('live');
    for (const m of [{ id: 3, type: 'round.won', data: {} }, { id: 4, type: 'draw.number', data: { roundId: XSS } }, { id: '007', type: 'sales.changed', data: { roundId: 'r_1', soldCount: 1 } }]) s.opts.onMessage(m);
    await settle();
    assert.deepEqual(t.calls, { overview: 0, liveRound: 0, rounds: 0, draws: 0, sales: 0, patterns: 0, claims: 0, money: 0 });
    assert.deepEqual(t.live.stats(), { accepted: 0, withoutId: 0, invalid: 2, unknown: 1, duplicates: 0, instances: 1, replacements: 0, recoveries: 0 });
    assert.equal(t.live.lastEventId, null);
    assert.deepEqual(t.statuses, ['live']);
    assert.deepEqual(t.notices, []);
    t.live.stop();
  });

  test('a valid event reloads its parts; 200 rapid events cost at most two loads of each part', async () => {
    const gates = { overview: deferred(), draws: deferred() };
    const t = setup({ wait: (k) => gates[k]?.promise });
    t.live.start();
    const s = t.made[0];
    const base = SAMPLES['draw.number']();
    for (let i = 0; i < 200; i++) s.opts.onMessage({ ...base, id: 100 + i });
    await settle();
    assert.deepEqual(t.calls, { overview: 1, liveRound: 0, rounds: 0, draws: 1, sales: 0, patterns: 0, claims: 0, money: 0 });
    gates.overview.resolve();
    gates.draws.resolve();
    await settle();
    assert.deepEqual(t.calls, { overview: 2, liveRound: 0, rounds: 0, draws: 2, sales: 0, patterns: 0, claims: 0, money: 0 });
    assert.equal(t.live.stats().accepted, 200);
    t.live.stop();
  });

  test('session expiry during a REST refresh: the queued reload does not run, later events are dropped', async () => {
    const gate = deferred();
    const t = setup({ wait: (k) => (k === 'overview' ? gate.promise : undefined) });
    t.live.start();
    const s = t.made[0];
    s.opts.onMessage({ ...SAMPLES['sales.changed'](), id: 1 });
    s.opts.onMessage({ ...SAMPLES['sales.changed'](), id: 2 });
    await settle();
    assert.equal(t.calls.overview, 1);
    t.session.end();
    gate.resolve();
    await settle();
    assert.equal(t.calls.overview, 1, 'the queued reload saw that the session ended');
    assert.equal(s.opts.readToken(), null, 'the old instance can no longer read a token');
    s.opts.onMessage({ ...SAMPLES['sales.changed'](), id: 3 });
    await settle();
    assert.equal(t.live.stats().accepted, 2);
    t.live.stop();
  });

  test('account change while requests are pending: the old instance stops and reads no token; the new one starts fresh', async () => {
    const gate = deferred();
    const t = setup({ wait: () => gate.promise });
    t.live.start();
    const old = t.made[0];
    old.opts.onMessage({ ...SAMPLES['sales.changed'](), id: 70 });
    old.opts.onMessage({ ...SAMPLES['sales.changed'](), id: 71 });
    await settle();
    t.session.switchTo('tok-B');
    assert.equal(old.opts.readToken(), null, 'never the new account token');
    assert.equal(t.live.start(), true);
    assert.equal(old.stopped, 1);
    assert.equal(t.made.length, 2);
    assert.equal(t.made[1].opts.readToken(), 'tok-B');
    assert.equal(t.live.lastEventId, null, 'no resume point carried over to another account');
    const before = t.calls.overview;
    gate.resolve();
    await settle();
    assert.equal(t.calls.overview, before, "the old session's queued reload does not run");
    old.opts.onStatus('live');
    old.opts.onMessage({ ...SAMPLES['sales.changed'](), id: 72 });
    await settle();
    assert.equal(t.live.stats().accepted, 2);
    t.live.stop();
    assert.equal(t.made[1].stopped, 1);
  });

  test('401 with a session that is still valid (or cannot be checked): at most two replacement instances, then the stream stays off', async () => {
    let n = 0;
    const t = setup({ check: () => (++n === 2 ? Promise.reject({ code: 'unavailable', status: 503 }) : undefined) });
    t.live.start();
    for (let i = 0; i < DEFAULT_MAX_REPLACEMENTS; i++) {
      t.made[i].opts.onStatus('session_ended');
      await settle();
      assert.equal(t.made[i].stopped, 1);
      assert.equal(t.made.length, i + 2, `replacement ${i + 1}`);
      assert.equal(t.made[i + 1].started, 1);
    }
    t.made[2].opts.onStatus('session_ended');
    await settle();
    assert.equal(t.made.length, 3, 'no third replacement');
    assert.equal(t.made[2].stopped, 1);
    assert.equal(t.live.running, false);
    assert.deepEqual(t.notices, [['error', NOTICE_STREAM_UNAVAILABLE]]);
    assert.equal(t.counts.checks, 3);
    assert.equal(t.live.stats().replacements, 2);
  });

  test('401 when the session has ended: the stream stops; the sign-in flow is left to api.js', async () => {
    for (const code of ['session_ended', 'stale_session', 'no_session']) {
      const t = setup({ check: () => Promise.reject({ code }) });
      t.live.start();
      t.made[0].opts.onStatus('session_ended');
      await settle();
      assert.equal(t.made.length, 1, code);
      assert.equal(t.made[0].stopped, 1, code);
      assert.equal(t.live.running, false, code);
      assert.deepEqual(t.notices, [], code);
      assert.equal(t.counts.notAllowed, 0, code);
    }
  });

  test('401 or 403 when the account is no longer allowed: sign out through onNotAllowed', async () => {
    for (const status of ['session_ended', 'forbidden']) {
      const t = setup({ check: () => Promise.reject({ code: 'forbidden', status: 403 }) });
      t.live.start();
      t.made[0].opts.onStatus(status);
      await settle();
      assert.equal(t.counts.notAllowed, 1, status);
      assert.equal(t.live.running, false, status);
      assert.equal(t.made.length, 1, status);
    }
  });

  test('403 on the stream with a valid session: a message, the stream stays off, never retried', async () => {
    const t = setup();
    t.live.start();
    t.made[0].opts.onStatus('forbidden');
    await settle();
    assert.equal(t.made.length, 1);
    assert.equal(t.made[0].stopped, 1);
    assert.equal(t.live.running, false);
    assert.deepEqual(t.notices, [['error', NOTICE_STREAM_FORBIDDEN]]);
    assert.deepEqual(t.statuses, ['forbidden']);
    t.made[0].opts.onStatus('forbidden');
    await settle();
    assert.equal(t.counts.checks, 1);
  });

  test('the session ends, the stream is stopped, or the account changes while the session is checked: nothing more happens', async () => {
    for (const during of ['end', 'stop', 'switch']) {
      const gate = deferred();
      const t = setup({ check: () => gate.promise });
      t.live.start();
      t.made[0].opts.onStatus('session_ended');
      t.made[0].opts.onStatus('session_ended'); // one check at a time
      await settle();
      if (during === 'end') t.session.end();
      if (during === 'stop') t.live.stop();
      if (during === 'switch') {
        t.session.switchTo('tok-B');
        t.live.start();
      }
      gate.resolve();
      await settle();
      assert.equal(t.counts.checks, 1, during);
      assert.equal(t.made.length, during === 'switch' ? 2 : 1, `${during}: no replacement`);
      assert.deepEqual(t.notices, [], during);
      if (during !== 'switch') assert.equal(t.live.running, false, during);
      t.live.stop();
    }
  });

  test('a session object that throws never reaches tvStream.js: no throw, no token', () => {
    const session = fakeSession();
    const t = setup({ session });
    t.live.start();
    const s = t.made[0];
    session.isCurrent = () => {
      throw new Error('session');
    };
    assert.equal(s.opts.onMessage(SAMPLES['draw.number']()), undefined);
    assert.doesNotThrow(() => s.opts.onStatus('live'));
    assert.doesNotThrow(() => s.opts.onStatus('session_ended'));
    assert.equal(s.opts.readToken(), null);
    t.live.stop();
  });

  test('stop is idempotent and stops the instance and every queued reload', async () => {
    const gate = deferred();
    const t = setup({ wait: () => gate.promise });
    t.live.start();
    t.made[0].opts.onMessage(SAMPLES['draw.number']());
    t.made[0].opts.onMessage({ ...SAMPLES['draw.number'](), id: 11 });
    await settle();
    t.live.stop();
    t.live.stop();
    assert.equal(t.made[0].stopped, 1);
    gate.resolve();
    await settle();
    assert.deepEqual(t.calls, { overview: 1, liveRound: 0, rounds: 0, draws: 1, sales: 0, patterns: 0, claims: 0, money: 0 });
    assert.equal(t.live.running, false);
    assert.deepEqual(t.live.refreshRuns(), {});
  });
});

// ---- the real tvStream.js against a fake server ------------------------------------------------------------------------

/** A fake GET /events. Each request takes the next planned answer, or an open event stream the test writes to. */
function fakeServer() {
  const requests = [];
  const plans = [];
  const streams = [];
  const enc = new TextEncoder();
  const openStream = (signal) => {
    /** @type {ReadableStreamDefaultController<Uint8Array>} */ let ctrl;
    const body = new ReadableStream({
      start(c) {
        ctrl = c;
      },
    });
    const s = {
      aborted: false,
      push: (text) => {
        try {
          ctrl.enqueue(enc.encode(text));
        } catch {
          /* closed */
        }
      },
      end: () => {
        try {
          ctrl.close();
        } catch {
          /* closed */
        }
      },
    };
    signal?.addEventListener(
      'abort',
      () => {
        s.aborted = true;
        try {
          ctrl.error(new Error('aborted'));
        } catch {
          /* closed */
        }
      },
      { once: true },
    );
    streams.push(s);
    return new Response(body, { status: 200, headers: { 'content-type': 'text/event-stream' } });
  };
  const fetchImpl = (url, init) => {
    const req = { url: String(url), init, headers: { ...init.headers } };
    requests.push(req);
    const plan = plans.shift();
    if (plan) return Promise.resolve().then(() => plan(req));
    return Promise.resolve(openStream(init.signal));
  };
  return { requests, plans, streams, fetchImpl };
}
const STREAM_OPTS = (server) => ({ fetchImpl: server.fetchImpl, watchdogMs: 5000, baseBackoffMs: 5, maxBackoffMs: 20, tokenPollMs: 20, random: () => 0 });
const realSetup = (server, o = {}) => {
  const seen = [];
  const t = setup({ ...o, streamOptions: STREAM_OPTS(server), createStream: (opts) => {
      seen.push(opts);
      const s = createTvStream(opts);
      REAL_STREAMS.add(s);
      return s;
    },
  });
  return { ...t, seen };
};
const pending = (req) => new Promise((_, reject) => req.init.signal.addEventListener('abort', () => reject(new Error('aborted')), { once: true }));

describe('with the real tvStream.js', () => {
  test('backend events in, malformed JSON never reaches the dashboard, gaps accepted, Last-Event-ID kept across a reconnect, missed state reloaded', async () => {
    const server = fakeServer();
    const t = realSetup(server);
    t.live.start();
    await waitFor(() => server.streams.length === 1, 'first stream');
    const s1 = server.streams[0];
    s1.push('retry: 10\n\n');
    s1.push(formatSnapshot(4, AT, buildSnapshot({ round: { roundId: 'r_1', state: 'drawing', drawMode: 'manual-server' }, drawnNumbers: [7] })));
    s1.push(wire(row('draw.number', { ball: 20, seq: 2, source: 'server' }, { seq: 5, drawnCount: 2 })));
    s1.push('id: 6\nevent: draw.number\ndata: {not json\n\n');
    s1.push('id: 7\nevent: sales.changed\ndata: "just a string"\n\n');
    s1.push(wire(row('sale.created', {}, { seq: 12, soldCount: 3 })));
    await waitFor(() => t.live.lastEventId === '12', 'id 12');
    assert.deepEqual(t.live.stats(), { accepted: 3, withoutId: 0, invalid: 1, unknown: 0, duplicates: 0, instances: 1, replacements: 0, recoveries: 0 });
    assert.equal(t.live.resumeId, '12');
    s1.end();
    await waitFor(() => server.streams.length === 2 && t.statuses.filter((x) => x === 'live').length === 2, 'reconnect');
    assert.equal(server.requests[0].headers['Last-Event-ID'], undefined, 'a new instance has no resume point');
    assert.equal(server.requests[1].headers['Last-Event-ID'], '12', 'tvStream.js resumes from the last id, untouched');
    await waitFor(() => t.live.stats().recoveries === 1, 'recovery reload');
    assert.deepEqual(t.statuses, ['connecting', 'live', 'reconnecting', 'connecting', 'live']);
    assert.equal(t.counts.checks, 0);
    t.live.stop();
    assert.equal(server.streams[1].aborted, true);
  });

  test('an id longer than 15 digits reaches the dashboard as null: still checked and reloaded, the resume point unchanged', async () => {
    const server = fakeServer();
    const t = realSetup(server);
    t.live.start();
    await waitFor(() => server.streams.length === 1, 'stream');
    const s1 = server.streams[0];
    s1.push(wire(row('sale.created', {}, { seq: 30 })));
    s1.push(wire(row('sale.created', {}, { seq: 31 })).replace('id: 31', 'id: 1234567890123456'));
    await waitFor(() => t.live.stats().accepted === 2, 'two events');
    assert.equal(t.live.stats().withoutId, 1);
    assert.equal(t.live.lastEventId, '30');
    assert.equal(t.live.resumeId, '30');
    t.live.stop();
  });

  test('the token is sent only in the Authorization header: not in the url, not in the dashboard state', async () => {
    const server = fakeServer();
    const t = realSetup(server);
    t.live.start();
    await waitFor(() => server.requests.length === 1, 'request');
    const req = server.requests[0];
    assert.equal(req.url, EVENTS_URL);
    assert.equal(req.url.includes('tok-A'), false);
    assert.equal(req.headers.Authorization, 'Bearer tok-A');
    assert.equal(req.init.credentials, 'omit');
    assert.equal(req.init.body, undefined);
    assert.equal(JSON.stringify([t.live.stats(), t.live.lastEventId, t.live.resumeId, t.statuses, t.notices]).includes('tok-A'), false);
    assert.equal(t.live.start(), false);
    await pause(30);
    assert.equal(server.requests.length, 1, 'no second stream for the same session');
    t.live.stop();
  });

  test('503, a 503 with Retry-After and a network error: the frozen tvStream.js backoff only, no session check, no new instance', async () => {
    const server = fakeServer();
    server.plans.push(
      () => {
        throw new TypeError('network down');
      },
      () => new Response(JSON.stringify({ code: 'stream_limit' }), { status: 503, headers: { 'retry-after': '0', 'content-type': 'application/json' } }),
      () => new Response('', { status: 503 }),
    );
    const t = realSetup(server);
    t.live.start();
    await waitFor(() => t.statuses.includes('live'), 'live after the failures');
    assert.equal(server.requests.length, 4);
    assert.deepEqual(t.statuses, ['connecting', 'reconnecting', 'connecting', 'reconnecting', 'connecting', 'reconnecting', 'connecting', 'live']);
    assert.equal(t.counts.checks, 0);
    assert.equal(t.live.stats().instances, 1);
    t.live.stop();
  });

  test('401 with a valid session: replacement instances without a resume point, at most two, then no more requests', async () => {
    const server = fakeServer();
    for (let i = 0; i < 3; i++) server.plans.push(() => new Response('', { status: 401 }));
    const t = realSetup(server);
    t.live.start();
    await waitFor(() => t.notices.length === 1, 'the stream gives up');
    assert.deepEqual(t.notices, [['error', NOTICE_STREAM_UNAVAILABLE]]);
    assert.equal(server.requests.length, 3);
    for (const r of server.requests) {
      assert.equal(r.headers.Authorization, 'Bearer tok-A');
      assert.equal(r.headers['Last-Event-ID'], undefined);
    }
    await pause(120); // six token polls of 20 ms
    assert.equal(server.requests.length, 3, 'no retry loop');
    assert.equal(t.live.running, false);
  });

  test('403: one request, a message, then silence', async () => {
    const server = fakeServer();
    server.plans.push(() => new Response('', { status: 403 }));
    const t = realSetup(server);
    t.live.start();
    await waitFor(() => t.notices.length === 1, 'the message');
    assert.deepEqual(t.notices, [['error', NOTICE_STREAM_FORBIDDEN]]);
    await pause(120);
    assert.equal(server.requests.length, 1);
    assert.equal(t.counts.checks, 1);
    assert.equal(t.live.running, false);
  });

  test('logout during an active stream: the request is aborted, then no requests, statuses or reloads', async () => {
    const server = fakeServer();
    const t = realSetup(server);
    t.live.start();
    await waitFor(() => t.statuses.includes('live'), 'live');
    const s1 = server.streams[0];
    t.session.end();
    t.live.stop();
    assert.equal(s1.aborted, true);
    const statuses = t.statuses.length;
    s1.push(wire(row('sale.created', {}, { seq: 40 })));
    await pause(60);
    assert.equal(server.requests.length, 1);
    assert.equal(t.statuses.length, statuses);
    assert.equal(t.live.stats().accepted, 0);
    assert.equal(t.seen[0].readToken(), null);
  });

  test('account change while the stream request is pending: aborted, and the new request carries only the new token', async () => {
    const server = fakeServer();
    server.plans.push(pending);
    const t = realSetup(server);
    t.live.start();
    await waitFor(() => server.requests.length === 1, 'pending request');
    t.session.switchTo('tok-B');
    t.live.start();
    await waitFor(() => server.requests.length === 2 && t.statuses.includes('live'), 'new stream');
    assert.equal(server.requests[0].init.signal.aborted, true);
    assert.equal(server.requests[1].headers.Authorization, 'Bearer tok-B');
    assert.equal(server.requests[1].headers['Last-Event-ID'], undefined);
    assert.equal(t.seen[0].readToken(), null);
    await pause(60);
    assert.equal(server.requests.length, 2, 'never two streams');
    t.live.stop();
  });

  test('a burst of 200 replayed events costs at most two loads of each part; replaying them again costs nothing', async () => {
    const server = fakeServer();
    const gates = { overview: deferred(), draws: deferred() };
    const t = realSetup(server, { wait: (k) => gates[k]?.promise });
    t.live.start();
    await waitFor(() => server.streams.length === 1, 'stream');
    let chunk = '';
    for (let i = 0; i < 200; i++) chunk += wire(row('draw.number', { ball: (i % 75) + 1, seq: (i % 75) + 1, source: 'server' }, { seq: 100 + i, drawnCount: (i % 75) + 1 }));
    server.streams[0].push(chunk);
    await waitFor(() => t.live.stats().accepted === 200, '200 events');
    gates.overview.resolve();
    gates.draws.resolve();
    await settle();
    assert.deepEqual(t.calls, { overview: 2, liveRound: 0, rounds: 0, draws: 2, sales: 0, patterns: 0, claims: 0, money: 0 });
    server.streams[0].push(chunk);
    await waitFor(() => t.live.stats().duplicates === 200, 'duplicates');
    await settle();
    assert.deepEqual(t.calls, { overview: 2, liveRound: 0, rounds: 0, draws: 2, sales: 0, patterns: 0, claims: 0, money: 0 });
    t.live.stop();
  });
});

describe('events.js source rules', () => {
  const src = readFileSync(new URL('../events.js', import.meta.url), 'utf8');
  const code = src.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:'"`\\])\/\/[^\n]*/g, '$1');

  test('one import, the frozen tvStream.js; no request, timer, header or token handling of its own', () => {
    assert.deepEqual(code.match(/^import .*$/gm), ["import { createTvStream } from '../tv/tvStream.js';"]);
    assert.doesNotMatch(code, /\bfetch\(|XMLHttpRequest|EventSource|WebSocket|sendBeacon/);
    assert.doesNotMatch(code, /setTimeout|setInterval|requestAnimationFrame|queueMicrotask/);
    assert.doesNotMatch(code, /Authorization|Bearer|Last-Event-ID|headers/i);
    assert.doesNotMatch(code, /resync/, 'never asks tvStream.js to drop its resume point');
    assert.doesNotMatch(code, /https?:\/\//);
  });

  test('no DOM, markup, storage, cookies, messages, logging, sound or game action', () => {
    assert.doesNotMatch(code, /document|window|innerHTML|outerHTML|insertAdjacentHTML|textContent|createElement|DOMParser/);
    assert.doesNotMatch(code, /\beval\(|new Function/);
    assert.doesNotMatch(code, /localStorage|sessionStorage|indexedDB|cookie|postMessage|BroadcastChannel|console\.|debugger/);
    assert.doesNotMatch(code, /Audio|\.play\(|sound/i);
    assert.doesNotMatch(code, /drawNext|drawKeyed|createRound|startRound|declareWin|settle\(|payout|voidSale|sell\(/);
    assert.equal(src.includes('\r'), false);
    assert.match(src, /^\/\/ @ts-check\n/);
  });

  test('tvStream.js is the frozen file', () => {
    const sha = createHash('sha256').update(readFileSync(new URL('../../tv/tvStream.js', import.meta.url))).digest('hex');
    assert.equal(sha, '8167f896335c775f344a31d1e0e5511e02d5eb38cf8953cd5bac9f89336036b0');
  });
});

// W1e: the win and the claim events beyond the shape checks above: what the backend never sends is refused.
describe('the win and claim events (W1e)', () => {
  test('win.detected: cartelas ascending 1..400, at least one; state win_pending; a draw before it', () => {
    const base = SAMPLES['win.detected']();
    assert.deepEqual(base.data.cartelas, [3, 17]);
    for (const cartelas of [[], [17, 3], [3, 3], [0], [401], [3.5], ['3'], [3, XSS]]) assert.equal(rejects({ ...base, data: { ...base.data, cartelas } }, JSON.stringify(cartelas)).reason, 'bad_cartelas');
    for (const state of ROUND_STATES.filter((s) => s !== 'win_pending')) assert.equal(rejects({ ...base, data: { ...base.data, state } }, state).reason, 'state_does_not_fit_type');
    assert.equal(rejects({ ...base, data: { ...base.data, drawnCount: 0 } }, 'no draw').reason, 'bad_round');
    assert.equal(validateEvent({ ...base, data: { ...base.data, cartelas: [1, 400] } }).ok, true);
  });

  test('claim.checked has one of the four results; claim.duplicate has none; neither carries the checker or the request', () => {
    const checked = SAMPLES['claim.checked']();
    const dup = SAMPLES['claim.duplicate']();
    assert.deepEqual(Object.keys(checked.data).sort(), ['cartelaNumber', 'claimId', 'drawCount', 'result', 'roundId']);
    assert.deepEqual(Object.keys(dup.data).sort(), ['cartelaNumber', 'claimId', 'drawCount', 'roundId']);
    for (const result of ['not_registered', 'not_sold', 'not_won', 'candidate', 'winner']) assert.equal(validateEvent({ ...checked, data: { ...checked.data, result } }).ok, true, result); // W2: winner
    for (const result of ['won', 'pending', 'verified', '']) assert.equal(rejects({ ...checked, data: { ...checked.data, result } }, result).reason, 'bad_result');
    assert.equal(rejects({ ...dup, data: { ...dup.data, result: 'candidate' } }, 'a duplicate with a result').reason, 'bad_result');
    for (const n of [0, 401]) assert.equal(rejects({ ...checked, data: { ...checked.data, cartelaNumber: n } }, String(n)).reason, 'bad_claim');
    assert.equal(rejects({ ...dup, data: { ...dup.data, claimId: 'x'.repeat(65) } }, 'long id').reason, 'bad_claim');
    assert.equal(rejects({ ...dup, data: { ...dup.data, drawCount: 76 } }, '76').reason, 'bad_draw_count');
    assert.doesNotMatch(JSON.stringify([checked, dup]), /u1|claim-req|checkedBy/);
  });
});
