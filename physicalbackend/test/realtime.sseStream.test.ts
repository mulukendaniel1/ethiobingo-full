// Stage 4K-a: one SSE connection. The retry line first, events held back until the start, no id written twice or out of order,
// the heartbeat, the periodic access check (refused or failing: the stream ends), the backlog limit, and an idempotent close.
import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import type { AnyGameEvent } from '../src/realtime/events.ts';
import { SseConnection, type CloseReason, type SseConnectionOptions } from '../src/realtime/sseStream.ts';
import { SseReader } from './helpers/sseRead.ts';

const ev = (id: number): AnyGameEvent => ({ id, type: 'sales.changed', at: '2026-11-18T08:00:00.000Z', data: { roundId: 'r-1', soldCount: id } });
const snap = { round: null, drawnNumbers: [], lastNumber: null };

function open(over: Partial<SseConnectionOptions> = {}) {
  const closes: CloseReason[] = [];
  const c = new SseConnection({ heartbeatMs: 60_000, reauthMs: 60_000, maxBacklog: 50, authorize: async () => true, onClose: (r) => void closes.push(r), ...over });
  return { c, closes, r: new SseReader(c.stream) };
}

describe('SseConnection', () => {
  test('retry line, then the snapshot with its id, then live events', async () => {
    const { c, r } = open();
    c.startWithSnapshot(7, snap);
    c.push(ev(8));
    assert.ok(await r.read((x) => x.events.length === 2));
    assert.equal(r.messages[0]?.retry, 3000);
    assert.deepEqual(r.events.map((m) => [m.id, m.event]), [[7, 'game.snapshot'], [8, 'sales.changed']]);
    c.close('shutdown');
  });

  test('a snapshot of an empty audit log carries no id, so the next connection snapshots again', async () => {
    const { c, r } = open();
    c.startWithSnapshot(0, snap);
    assert.ok(await r.read((x) => x.events.length === 1));
    assert.equal(r.events[0]?.id, null);
    assert.doesNotMatch(r.raw, /^id: 0$/m);
    c.close('shutdown');
  });

  test('events pushed before the start are held, and those already in the start are dropped: each id exactly once, in order', async () => {
    const { c, r } = open();
    for (const id of [5, 6, 7, 8]) c.push(ev(id)); // committed while the start was being read
    c.startWithSnapshot(6, snap); // the snapshot already holds 5 and 6
    c.push(ev(8)); // a duplicate delivery
    c.push(ev(7)); // going back
    c.push(ev(9));
    assert.ok(await r.read((x) => x.events.length === 4));
    assert.deepEqual(r.events.map((m) => m.id), [6, 7, 8, 9]);
    c.close('shutdown');
  });

  test('a replay writes only ids above the resume point, then continues live without repeats', async () => {
    const { c, r } = open();
    c.push(ev(12));
    c.startWithReplay(9, [ev(8), ev(10), ev(11), ev(12)]);
    c.push(ev(12));
    c.push(ev(13));
    assert.ok(await r.read((x) => x.events.length === 4));
    assert.deepEqual(r.events.map((m) => m.id), [10, 11, 12, 13]);
    assert.equal(c.lastId, 13);
    c.close('shutdown');
  });

  test('heartbeat comments keep the connection open', async () => {
    const { c, r } = open({ heartbeatMs: 10 });
    c.startWithReplay(1, []);
    assert.ok(await r.read((x) => x.messages.some((m) => m.comment === 'ping')));
    c.close('shutdown');
  });

  test('access is checked again on its interval: refused, or the check throws, ends the stream', async () => {
    for (const authorize of [async () => false, async () => Promise.reject(new Error('admin api down'))]) {
      let checks = 0;
      const { c, r, closes } = open({ reauthMs: 10, authorize: () => (checks += 1, authorize()) });
      c.startWithReplay(1, []);
      assert.ok(await r.read((x) => x.done));
      assert.ok(checks >= 1);
      assert.deepEqual(closes, ['unauthorized']);
      assert.ok(c.closed);
    }
  });

  test('while access holds the stream stays open', async () => {
    let checks = 0;
    const { c, r } = open({ reauthMs: 5, authorize: async () => (checks += 1, true) });
    c.startWithReplay(1, []);
    await r.read(() => checks >= 3, 1000);
    assert.ok(checks >= 3);
    assert.equal(c.closed, false);
    c.close('shutdown');
  });

  test('a check that does not answer within reauthTimeoutMs fails closed', async () => {
    const { c, r, closes } = open({ reauthMs: 10, reauthTimeoutMs: 30, authorize: () => new Promise<boolean>(() => {}) });
    const t0 = Date.now();
    c.startWithReplay(1, []);
    assert.ok(await r.read((x) => x.done, 1000));
    assert.deepEqual(closes, ['unauthorized']);
    assert.ok(Date.now() - t0 < 500);
  });

  test('every wait before a check is between 0.75 and 1 times reauthMs, and checks never overlap', async () => {
    for (const random of [() => 0, () => 0.999999, () => 5, () => -5]) {
      let active = 0;
      let overlap = false;
      const at: number[] = [];
      const t0 = Date.now();
      const { c } = open({
        reauthMs: 40, random,
        authorize: async () => {
          active += 1;
          overlap ||= active > 1;
          at.push(Date.now() - t0);
          await new Promise((res) => setTimeout(res, 60)); // slower than reauthMs
          active -= 1;
          return true;
        },
      });
      c.startWithReplay(1, []);
      await new Promise((res) => setTimeout(res, 400));
      c.close('shutdown');
      assert.ok(at.length >= 2, `${at.length} checks`);
      assert.ok(at[0]! >= 25 && at[0]! < 40 + 25, `first check at ${at[0]} ms`);
      assert.equal(overlap, false);
    }
  });

  test('backpressure: a client that does not read is dropped once the backlog is full', async () => {
    const closes: CloseReason[] = [];
    const c = new SseConnection({ heartbeatMs: 60_000, reauthMs: 60_000, maxBacklog: 5, authorize: async () => true, onClose: (x) => void closes.push(x) });
    c.startWithReplay(0, [ev(1), ev(2), ev(3), ev(4), ev(5), ev(6), ev(7), ev(8)]); // the start is one message: never counted as backlog
    assert.equal(c.closed, false);
    for (let id = 9; id < 30 && !c.closed; id += 1) c.push(ev(id));
    assert.deepEqual(closes, ['slow']);
  });

  test('close is idempotent; a client cancel is reported once', async () => {
    const { c, r, closes } = open();
    c.startWithReplay(1, []);
    await r.cancel();
    c.close('shutdown');
    c.close('error');
    c.push(ev(5));
    assert.deepEqual(closes, ['client']);
  });
});
