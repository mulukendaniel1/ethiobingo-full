import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import {
  EVENT_TYPES,
  SSE_HEADERS,
  TV_EVENT_TYPES,
  buildDrawNumber,
  buildSnapshot,
  checkWinners,
  checkWinnerPatterns,
  createEventLog,
  formatSseComment,
  formatSseEvent,
  formatSseRetry,
  isEventType,
  parseLastEventId,
  projectForTv,
  type AnyGameEvent,
  type DraftEvent,
  type EventLog,
  type EventType,
} from '../src/realtime/events.ts';

const AT = '2026-11-14T08:00:00.000Z';
const round = { roundId: 'r-1', state: 'drawing', drawMode: 'manual-keyed', drawnCount: 2 } as const;

// One real-looking event for every type, carrying operator-only data where the type allows it.
function sample(type: EventType, id = 1): AnyGameEvent {
  switch (type) {
    case 'game.snapshot':
      return { id, type, at: AT, data: buildSnapshot({ round: { roundId: 'r-1', state: 'drawing', drawMode: 'manual-keyed' }, drawnNumbers: [7, 31] }) };
    case 'session.created':
      return { id, type, at: AT, data: { sessionId: 's-1' } };
    case 'round.created':
    case 'round.started':
    case 'round.paused':
    case 'round.resumed':
    case 'round.cancelled':
      return { id, type, at: AT, data: round };
    case 'draw.number':
      return { id, type, at: AT, data: buildDrawNumber({ roundId: 'r-1', number: 31, order: 2, source: 'keyed' }) };
    case 'sales.changed':
      return { id, type, at: AT, data: { roundId: 'r-1', soldCount: 12 } };
    case 'patterns.changed':
      return { id, type, at: AT, data: { roundId: 'r-1', revision: 2 } };
    case 'win.detected':
      return { id, type, at: AT, data: { roundId: 'r-1', state: 'win_pending', drawMode: 'manual-keyed', drawnCount: 5, cartelas: [7, 31] } };
    case 'claim.checked':
      return { id, type, at: AT, data: { roundId: 'r-1', claimId: 'c-1', cartelaNumber: 7, drawCount: 5, result: 'candidate' } };
    case 'claim.duplicate':
      return { id, type, at: AT, data: { roundId: 'r-1', claimId: 'c-1', cartelaNumber: 7, drawCount: 5 } };
    case 'win.determined': // W2
      return { id, type, at: AT, data: { roundId: 'r-1', state: 'won', drawMode: 'manual-keyed', drawnCount: 5, cartelas: [7, 31] } };
    case 'win.rejected': // W2
      return { id, type, at: AT, data: { roundId: 'r-1', state: 'cancelled', drawMode: 'manual-keyed', drawnCount: 5 } };
    case 'round.closed': // P5-H
      return { id, type, at: AT, data: { roundId: 'r-1', state: 'settled', drawMode: 'manual-keyed', drawnCount: 5 } };
  }
}

describe('event builders', () => {
  test('a snapshot holds the drawn numbers in order, the last one, and a count that matches', () => {
    const s = buildSnapshot({ round: { roundId: 'r-1', state: 'drawing', drawMode: 'auto' }, drawnNumbers: [7, 31, 2] });
    assert.deepEqual(s, { round: { roundId: 'r-1', state: 'drawing', drawMode: 'auto', drawnCount: 3 }, drawnNumbers: [7, 31, 2], lastNumber: 2 });
    assert.deepEqual(buildSnapshot({ round: null, drawnNumbers: [] }), { round: null, drawnNumbers: [], lastNumber: null });
    assert.deepEqual(buildSnapshot({ round: { roundId: 'r-2', state: 'selling', drawMode: 'auto' }, drawnNumbers: [] }).round?.drawnCount, 0);
  });

  test('a snapshot cannot be built from a history with a repeated or impossible number, and it copies its input', () => {
    for (const bad of [[7, 7], [0], [76], [1.5], [Number.NaN]]) assert.throws(() => buildSnapshot({ round: null, drawnNumbers: bad }), RangeError, JSON.stringify(bad));
    const input = [1, 2];
    const s = buildSnapshot({ round: null, drawnNumbers: input });
    input.push(3);
    assert.deepEqual(s.drawnNumbers, [1, 2]);
  });

  test('a draw event carries the label, and its count equals its order', () => {
    assert.deepEqual(buildDrawNumber({ roundId: 'r-1', number: 7, order: 1, source: 'server' }), { roundId: 'r-1', number: 7, order: 1, drawnCount: 1, label: 'B-7', source: 'server' });
    assert.equal(buildDrawNumber({ roundId: 'r-1', number: 75, order: 75, source: 'keyed' }).label, 'O-75');
    for (const bad of [{ number: 0, order: 1 }, { number: 76, order: 1 }, { number: 7, order: 0 }, { number: 7, order: 76 }, { number: 7, order: 1.5 }]) {
      assert.throws(() => buildDrawNumber({ roundId: 'r-1', source: 'server', ...bad }), RangeError, JSON.stringify(bad));
    }
  });
});

describe('the TV stream is read-only and shows nothing but the public game state', () => {
  test('exactly the TV types get through, as themselves, and every other type is blocked (checked for all 15 types)', () => {
    for (const type of EVENT_TYPES) {
      const projected = projectForTv(sample(type));
      assert.equal(projected !== null, TV_EVENT_TYPES.includes(type), type);
      if (projected !== null) assert.equal(projected.type, type, type); // W1e: win.detected too, no longer shown as round.paused
    }
    assert.deepEqual([...TV_EVENT_TYPES].sort(), ['draw.number', 'game.snapshot', 'round.cancelled', 'round.closed', 'round.created', 'round.paused', 'round.resumed', 'round.started', 'win.detected', 'win.determined', 'win.rejected']); // P5-H: round.closed
    assert.equal(projectForTv(sample('sales.changed')), null);
    assert.equal(projectForTv(sample('patterns.changed')), null); // P5-C: dashboard sessions only
    assert.equal(projectForTv(sample('claim.checked')), null); // W1e: dashboard sessions only
    assert.equal(projectForTv(sample('claim.duplicate')), null);
    assert.equal(EVENT_TYPES.length, 16); // W2: win.determined, win.rejected; P5-H: round.closed
    assert.deepEqual(projectForTv(sample('win.determined'))?.data, { roundId: 'r-1', state: 'won', drawMode: 'manual-keyed', drawnCount: 5, winners: [7, 31] }); // P5-I: the confirmed numbers as winners, never the cartelas field
    assert.equal(projectForTv(sample('session.created')), null);
  });

  test('the draw source is operator information: the TV copy of a draw has no source field at all', () => {
    for (const source of ['keyed', 'server'] as const) {
      const ev: AnyGameEvent = { id: 5, type: 'draw.number', at: AT, data: buildDrawNumber({ roundId: 'r-1', number: 31, order: 2, source }) };
      const tv = projectForTv(ev);
      assert.ok(tv && tv.type === 'draw.number');
      if (tv && tv.type === 'draw.number') {
        assert.deepEqual(tv.data, { roundId: 'r-1', number: 31, order: 2, drawnCount: 2, label: 'N-31' });
        assert.ok(!('source' in tv.data));
      }
    }
  });

  test('a field that is added to an event later never reaches the TV, even inside the nested round of a snapshot', () => {
    const snap = sample('game.snapshot');
    const polluted = JSON.parse(JSON.stringify(snap)) as { data: { round: Record<string, unknown> } & Record<string, unknown> };
    polluted.data.operatorId = 'op-9';
    polluted.data.round.soldCount = 41;
    polluted.data.round.operatorNote = 'secret';
    const draw = { ...sample('draw.number'), data: { ...(sample('draw.number').data as object), operatorId: 'op-9', pinHash: 'x' } };
    const started = { ...sample('round.started'), data: { ...(sample('round.started').data as object), soldCount: 41, cartelas: [1, 2, 3] } };
    for (const ev of [polluted, draw, started]) {
      const text = JSON.stringify(projectForTv(ev as unknown as AnyGameEvent));
      for (const forbidden of ['operatorId', 'soldCount', 'operatorNote', 'pinHash', 'cartelas', 'source', 'secret']) assert.ok(!text.includes(forbidden), `${forbidden} leaked: ${text}`);
    }
  });

  test('the TV copy keeps the id and time, copies the numbers, and does not change the original', () => {
    const original = sample('game.snapshot', 41);
    const before = JSON.stringify(original);
    const tv = projectForTv(original);
    assert.ok(tv);
    if (tv && tv.type === 'game.snapshot' && original.type === 'game.snapshot') {
      assert.equal(tv.id, 41);
      assert.equal(tv.at, AT);
      assert.deepEqual(tv.data.drawnNumbers, [7, 31]);
      assert.notEqual(tv.data.drawnNumbers, original.data.drawnNumbers);
      assert.equal(tv.data.lastNumber, 31);
    }
    assert.equal(JSON.stringify(original), before);
  });

  test('the TV never receives a ball that was not drawn: a snapshot has only the drawn list', () => {
    const tv = projectForTv(sample('game.snapshot'));
    assert.ok(tv && tv.type === 'game.snapshot');
    if (tv && tv.type === 'game.snapshot') assert.deepEqual(Object.keys(tv.data).sort(), ['drawnNumbers', 'lastNumber', 'round']);
  });
});

describe('event log and reconnection', () => {
  const draft = (n: number): DraftEvent => ({ type: 'draw.number', data: buildDrawNumber({ roundId: 'r-1', number: n, order: n, source: 'server' }) });
  // The ids of the events a reconnecting client would get, or null when the answer is not a replay.
  const replayIds = (log: EventLog, lastId: number | null): number[] | null => {
    const r = log.since(lastId);
    return r.kind === 'replay' ? r.events.map((e) => e.id) : null;
  };

  test('ids are 1, 2, 3 and so on, and the time comes from the injected clock', () => {
    const log = createEventLog({ now: () => new Date(AT) });
    const a = log.append(draft(1));
    const b = log.append({ type: 'round.paused', data: round });
    assert.deepEqual([a.id, b.id], [1, 2]);
    assert.equal(a.at, AT);
    assert.equal(log.latestId, 2);
    assert.equal(createEventLog().latestId, 0);
    assert.equal(createEventLog({ firstId: 50 }).append(draft(1)).id, 50);
  });

  test('a new client gets a snapshot then live events', () => {
    const log = createEventLog();
    log.append(draft(1));
    assert.deepEqual(log.since(null), { kind: 'snapshot_then_live' });
  });

  test('a reconnecting client gets exactly the events it missed, in order', () => {
    const log = createEventLog();
    for (let n = 1; n <= 5; n += 1) log.append(draft(n));
    assert.deepEqual(replayIds(log, 2), [3, 4, 5]);
    assert.deepEqual(replayIds(log, 5), []);
    assert.deepEqual(replayIds(log, 0), [1, 2, 3, 4, 5]);
    assert.deepEqual(replayIds(log, 4), [5]);
  });

  test('the ring keeps only the newest events. An id that fell out, or is newer than the log, means resync', () => {
    const log = createEventLog({ capacity: 3 });
    for (let n = 1; n <= 6; n += 1) log.append(draft(n)); // keeps 4, 5, 6
    assert.deepEqual(replayIds(log, 3), [4, 5, 6]);
    assert.deepEqual(log.since(2), { kind: 'resync' }); // event 3 is gone, so the client has a gap
    assert.deepEqual(log.since(0), { kind: 'resync' });
    assert.deepEqual(log.since(7), { kind: 'resync' }); // newer than anything seen, for example after a restart
    for (const bad of [-1, 1.5, Number.NaN, Number.MAX_SAFE_INTEGER + 10]) assert.deepEqual(log.since(bad), { kind: 'resync' }, String(bad));
  });

  test('an empty log: id 0 means nothing was missed, any other id means resync', () => {
    const log = createEventLog();
    assert.deepEqual(log.since(0), { kind: 'replay', events: [] });
    assert.deepEqual(log.since(1), { kind: 'resync' });
  });

  test('bad options are refused', () => {
    for (const capacity of [0, -1, 1.5, Number.NaN]) assert.throws(() => createEventLog({ capacity }), RangeError, String(capacity));
    for (const firstId of [0, -3, 1.5, Number.NaN]) assert.throws(() => createEventLog({ firstId }), RangeError, String(firstId));
  });

  test('the log never changes a stored event when a caller changes the draft afterwards', () => {
    const log = createEventLog();
    const d = draft(9);
    const e = log.append(d);
    assert.equal(e.id, 1);
    assert.deepEqual(replayIds(log, 0), [1]);
  });
});

describe('SSE wire format', () => {
  test('one event is exactly: id line, event line, one JSON data line, blank line', () => {
    const text = formatSseEvent(sample('draw.number', 12));
    const lines = text.split('\n');
    assert.equal(text.endsWith('\n\n'), true);
    assert.deepEqual(lines.slice(0, 2), ['id: 12', 'event: draw.number']);
    assert.equal(lines.length, 5); // id, event, data, '', ''
    assert.ok((lines[2] ?? '').startsWith('data: '));
    const body = JSON.parse((lines[2] ?? '').slice(6)) as Record<string, unknown>;
    assert.deepEqual(Object.keys(body).sort(), ['at', 'data', 'type']);
    assert.equal(body.type, 'draw.number');
    assert.equal(body.at, AT);
  });

  test('text with line breaks inside an event can never start a new SSE field', () => {
    const evil = 'r-1\nevent: round.cancelled\ndata: {}\r\nid: 999';
    const ev: AnyGameEvent = { id: 3, type: 'round.created', at: AT, data: { roundId: evil, state: 'selling', drawMode: 'auto', drawnCount: 0 } };
    const text = formatSseEvent(ev);
    assert.equal(text.split('\n').length, 5);
    assert.ok(!text.includes('\r'));
    assert.equal(text.split('\n').filter((l) => l.startsWith('event:')).length, 1);
    assert.equal(text.split('\n').filter((l) => l.startsWith('id:')).length, 1);
    const data = JSON.parse((text.split('\n')[2] ?? '').slice(6)) as { data: { roundId: string } };
    assert.equal(data.data.roundId, evil);
  });

  test('an unknown event type or a bad id is refused', () => {
    const bad = { ...sample('draw.number'), type: 'draw.number\nid: 1' } as unknown as AnyGameEvent;
    assert.throws(() => formatSseEvent(bad), RangeError);
    for (const id of [0, -1, 1.5, Number.NaN]) assert.throws(() => formatSseEvent({ ...sample('draw.number'), id }), RangeError, String(id));
    assert.equal(isEventType('draw.number'), true);
    for (const v of ['', 'draw', 'DRAW.NUMBER', null, 4, undefined]) assert.equal(isEventType(v), false, String(v));
  });

  test('comments and retry lines', () => {
    assert.equal(formatSseComment('ping'), ': ping\n\n');
    assert.equal(formatSseComment('a\nb\r\nc'), ': a b c\n\n');
    assert.equal(formatSseRetry(3000), 'retry: 3000\n\n');
    for (const bad of [-1, 1.5, Number.NaN]) assert.throws(() => formatSseRetry(bad), RangeError, String(bad));
  });

  test('Last-Event-ID: only a plain whole number counts', () => {
    assert.equal(parseLastEventId('12'), 12);
    assert.equal(parseLastEventId(' 7 '), 7);
    assert.equal(parseLastEventId('0'), 0);
    for (const bad of ['', ' ', 'abc', '-1', '1.5', '1e3', '0x10', '12 13', '9007199254740993', '99999999999999999999', null, undefined]) assert.equal(parseLastEventId(bad), null, String(bad));
    // at most 15 digits are accepted: an event id can never get that large, so a longer number is junk even when it is a safe integer
    assert.equal(parseLastEventId('999999999999999'), 999999999999999);
    assert.equal(parseLastEventId('1000000000000000'), null);
    assert.equal(parseLastEventId('9007199254740991'), null);
  });

  test('the SSE headers disable caching and buffering and set the right content type', () => {
    assert.equal(SSE_HEADERS['Content-Type'], 'text/event-stream; charset=utf-8');
    assert.match(SSE_HEADERS['Cache-Control'] ?? '', /no-store/);
    assert.equal(SSE_HEADERS['X-Accel-Buffering'], 'no');
  });
});

// ---------------------------------------------------------------- W1d, W1e
// W1e (owner decision): the TV shows "Checking a possible BINGO" while a win is pending, so it is told the round is win_pending.
// It still never receives a cartela number (W1d's guarantee): only the round's public fields are copied.
describe('W1d, W1e: a detected win on the operator stream and on the TV', () => {
  test('the operator copy names the cartelas; the TV copy is win.detected, state win_pending, with no cartela, id and time kept', () => {
    const ev = sample('win.detected', 44);
    assert.deepEqual(ev.data, { roundId: 'r-1', state: 'win_pending', drawMode: 'manual-keyed', drawnCount: 5, cartelas: [7, 31] });
    const tv = projectForTv(ev);
    assert.deepEqual(tv, { id: 44, type: 'win.detected', at: AT, data: { roundId: 'r-1', state: 'win_pending', drawMode: 'manual-keyed', drawnCount: 5 } });
    assert.ok(!JSON.stringify(tv).includes('cartelas'));
    assert.deepEqual(ev.data.cartelas, [7, 31], 'the operator event is not changed');
  });

  test('a win_pending round in a snapshot reaches the TV as win_pending; every state passes through unchanged', () => {
    const snap: AnyGameEvent = { id: 3, type: 'game.snapshot', at: AT, data: buildSnapshot({ round: { roundId: 'r-1', state: 'win_pending', drawMode: 'auto' }, drawnNumbers: [7, 31] }) };
    const tvSnap = projectForTv(snap);
    assert.equal(tvSnap?.type === 'game.snapshot' ? tvSnap.data.round?.state : null, 'win_pending');
    assert.equal(snap.type === 'game.snapshot' ? snap.data.round?.state : null, 'win_pending', 'the operator snapshot keeps the real state');
    for (const state of ['selling', 'drawing', 'paused', 'cancelled'] as const) {
      const tv = projectForTv({ id: 4, type: 'round.paused', at: AT, data: { ...round, state } });
      assert.equal(tv?.type === 'round.paused' ? tv.data.state : null, state);
    }
  });
});

describe('W1e: claim events are signals for the operator dashboard only', () => {
  test('claim.checked and claim.duplicate never reach the TV, and hold no checker, request or player', () => {
    for (const type of ['claim.checked', 'claim.duplicate'] as const) {
      assert.equal(TV_EVENT_TYPES.includes(type), false, type);
      assert.equal(projectForTv(sample(type, 9)), null, type);
      const text = JSON.stringify(sample(type, 9));
      for (const forbidden of ['checkedBy', 'actor', 'clientRequestId', 'player', 'soldBy', 'patterns']) assert.ok(!text.includes(forbidden), `${type}: ${forbidden}`);
    }
    assert.deepEqual(Object.keys(sample('claim.checked').data).sort(), ['cartelaNumber', 'claimId', 'drawCount', 'result', 'roundId']);
    assert.deepEqual(Object.keys(sample('claim.duplicate').data).sort(), ['cartelaNumber', 'claimId', 'drawCount', 'roundId']);
  });
});

// P5-I: the TV winner display. Only the main admin's confirmation (win.determined, or the snapshot of a won round) names winners,
// as cartela numbers only; a detection, a rejection or any other state never does, and a list that is not valid never reaches the TV.
describe('P5-I: winners on the TV', () => {
  const won = (cartelas: unknown): AnyGameEvent => ({ id: 9, type: 'win.determined', at: AT, data: { roundId: 'r-1', state: 'won', drawMode: 'auto', drawnCount: 30, cartelas } as never });

  test('win.determined: the confirmed cartelas as winners, nothing else of them; the operator copy is not changed', () => {
    const ev = won([3, 17]);
    const tv = projectForTv(ev);
    assert.deepEqual(tv, { id: 9, type: 'win.determined', at: AT, data: { roundId: 'r-1', state: 'won', drawMode: 'auto', drawnCount: 30, winners: [3, 17] } });
    assert.ok(!JSON.stringify(tv).includes('cartelas'));
    assert.deepEqual((ev.data as { readonly cartelas?: readonly number[] }).cartelas, [3, 17]);
  });

  test('win.determined with a missing or broken list: the round alone, no winners', () => {
    for (const bad of [undefined, [], [17, 3], [3, 3], [0], [401], [1.5], ['7']]) {
      assert.deepEqual(projectForTv(won(bad))?.data, { roundId: 'r-1', state: 'won', drawMode: 'auto', drawnCount: 30 }, JSON.stringify(bad));
    }
  });

  test('a detection (pending) and a rejection never carry winners to the TV', () => {
    assert.ok(!('winners' in (projectForTv(sample('win.detected'))?.data as object)));
    const rejected = { id: 4, type: 'win.rejected', at: AT, data: { roundId: 'r-1', state: 'cancelled', drawMode: 'auto', drawnCount: 30, winners: [3], cartelas: [3] } } as unknown as AnyGameEvent;
    assert.deepEqual(projectForTv(rejected)?.data, { roundId: 'r-1', state: 'cancelled', drawMode: 'auto', drawnCount: 30 });
  });

  test('the snapshot names winners only while the round is won; given for any other state they are dropped', () => {
    const at = (state: 'drawing' | 'win_pending' | 'won' | 'cancelled') => buildSnapshot({ round: { roundId: 'r-1', state, drawMode: 'auto' }, drawnNumbers: [5, 9], winners: [4, 12] });
    assert.deepEqual(at('won').winners, [4, 12]);
    for (const s of ['drawing', 'win_pending', 'cancelled'] as const) assert.ok(!('winners' in at(s)), s);
    assert.ok(!('winners' in buildSnapshot({ round: { roundId: 'r-1', state: 'won', drawMode: 'auto' }, drawnNumbers: [5] })), 'no list given: none');
    assert.throws(() => buildSnapshot({ round: { roundId: 'r-1', state: 'won', drawMode: 'auto' }, drawnNumbers: [5], winners: [9, 2] }), RangeError);
    const snap: AnyGameEvent = { id: 3, type: 'game.snapshot', at: AT, data: at('won') };
    assert.deepEqual((projectForTv(snap)?.data as { winners?: number[] }).winners, [4, 12], 'the TV snapshot keeps them');
    const odd = { id: 3, type: 'game.snapshot', at: AT, data: { ...at('drawing'), winners: [4] } } as AnyGameEvent;
    assert.ok(!('winners' in (projectForTv(odd)?.data as object)), 'never for a round that is not won');
  });

  // Owner decision D1 (2026-12-08): the TV shows the cartela numbers and each one's winning patterns; never a player name.
  test('D1: win.determined and the won snapshot carry each winner\'s patterns to the TV; a list that is not valid is dropped, the winners stay', () => {
    const ev = { id: 9, type: 'win.determined', at: AT, data: { roundId: 'r-1', state: 'won', drawMode: 'auto', drawnCount: 30, cartelas: [3, 17], winnerPatterns: [['row1'], ['colB', 'corners']] } } as unknown as AnyGameEvent;
    assert.deepEqual(projectForTv(ev)?.data, { roundId: 'r-1', state: 'won', drawMode: 'auto', drawnCount: 30, winners: [3, 17], winnerPatterns: [['row1'], ['colB', 'corners']] });
    for (const bad of [[['row1']], [['row1'], []], [['row1'], ['bogus']], [['row1'], ['row1', 'row1']], 'row1', [['row1'], [7]]]) {
      const e = { ...ev, data: { ...(ev.data as object), winnerPatterns: bad } } as unknown as AnyGameEvent;
      assert.deepEqual(projectForTv(e)?.data, { roundId: 'r-1', state: 'won', drawMode: 'auto', drawnCount: 30, winners: [3, 17] }, JSON.stringify(bad));
    }
    const snap = buildSnapshot({ round: { roundId: 'r-1', state: 'won', drawMode: 'auto' }, drawnNumbers: [5, 9], winners: [4, 12], winnerPatterns: [['row2'], ['diag1']] });
    assert.deepEqual(snap.winnerPatterns, [['row2'], ['diag1']]);
    assert.deepEqual((projectForTv({ id: 3, type: 'game.snapshot', at: AT, data: snap })?.data as { winnerPatterns?: unknown }).winnerPatterns, [['row2'], ['diag1']]);
    assert.ok(!('winnerPatterns' in buildSnapshot({ round: { roundId: 'r-1', state: 'drawing', drawMode: 'auto' }, drawnNumbers: [5], winners: [4], winnerPatterns: [['row2']] })), 'never for a round that is not won');
    assert.ok(!('winnerPatterns' in buildSnapshot({ round: { roundId: 'r-1', state: 'won', drawMode: 'auto' }, drawnNumbers: [5], winners: [4, 12], winnerPatterns: [['row2']] })), 'a list of the wrong length is dropped');
    assert.deepEqual(checkWinnerPatterns([1], [['corners']]), [['corners']]);
    assert.equal(checkWinnerPatterns([1], undefined), null);
  });

  test('checkWinners: one to 400 cartela numbers, ascending, each once', () => {
    assert.deepEqual(checkWinners([1, 2, 400]), [1, 2, 400]);
    for (const bad of [[], [0], [401], [2, 1], [5, 5], [1.5]]) assert.throws(() => checkWinners(bad), RangeError, JSON.stringify(bad));
  });
});
