// Stage 4K-b: the TV audience of the shared event hub, over an in-memory audit log. projectForTv applies to the snapshot, the
// replay (from the ring and from the log) and live events; a dropped event never blocks later ones; ids and de-duplication are the
// operator stream's; a write committed while a TV stream starts arrives exactly once; TV streams count toward the total limit and
// are limited to 4; an operator stream on the same hub still gets everything.
import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import type { AfterResult, LiveSnapshotData } from '../src/db/eventReader.ts';
import type { AuditEventRow } from '../src/realtime/auditEvents.ts';
import { projectForTv } from '../src/realtime/events.ts';
import { EventHub, type EventHubOptions, type EventReads } from '../src/realtime/hub.ts';
import { SseReader } from './helpers/sseRead.ts';

interface Rec { seq: number; action: string; roundId: string; payload: string }

class FakeAudit {
  recs: Rec[] = [];
  onRead: (() => void) | null = null;
  add(action: string, payload: object, roundId = 'r-1'): number {
    const seq = this.recs.length + 1;
    this.recs.push({ seq, action, roundId, payload: JSON.stringify(payload) });
    return seq;
  }
  round(roundId = 'r-1') {
    return this.add('round.created', {}, roundId);
  }
  draw(roundId = 'r-1') {
    const n = this.recs.filter((r) => r.roundId === roundId && r.action === 'draw.number').length + 1;
    return this.add('draw.number', { seq: n, ball: n + 10, source: 'keyed' }, roundId);
  }
  sale(roundId = 'r-1') {
    return this.add('sale.created', { priceSantim: 1000 }, roundId);
  }
  read: EventHubOptions['read'] = async (fn) => {
    this.onRead?.();
    const view = [...this.recs];
    const reads: EventReads = {
      highWater: async () => view.length,
      after: async (cursor, limit): Promise<AfterResult> => {
        const upTo = Math.min(view.length, cursor + limit);
        const rows: AuditEventRow[] = view.filter((r) => r.seq > cursor && r.seq <= upTo).map((r) => ({
          seq: r.seq, at: '2026-11-18T08:00:00.000Z', action: r.action, roundId: r.roundId, payload: r.payload, drawMode: 'manual-keyed',
          drawnCount: view.filter((x) => x.roundId === r.roundId && x.action === 'draw.number' && x.seq <= r.seq).length,
          soldCount: view.filter((x) => x.roundId === r.roundId && x.action === 'sale.created' && x.seq <= r.seq).length,
        }));
        return { upTo, gapAfter: null, scanned: upTo - cursor, rows };
      },
      liveSnapshot: async (): Promise<LiveSnapshotData> => {
        const id = view.filter((r) => r.action === 'round.created').at(-1)?.roundId;
        if (id === undefined) return { round: null, drawnNumbers: [] };
        const balls = view.filter((r) => r.roundId === id && r.action === 'draw.number').map((r) => (JSON.parse(r.payload) as { ball: number }).ball);
        return { round: { roundId: id, state: 'drawing', drawMode: 'manual-keyed' }, drawnNumbers: balls };
      },
    };
    return fn(reads);
  };
}

const hub = (a: FakeAudit, over: Partial<EventHubOptions> = {}) => new EventHub({ read: a.read, pollMs: 3_600_000, ...over });
const allow = async () => true;
async function tv(h: EventHub, lastEventId: number | null = null) {
  const r = await h.connect({ lastEventId, authorize: allow, audience: 'tv', project: projectForTv });
  assert.ok(r.ok, JSON.stringify(r));
  return new SseReader(r.stream);
}
async function op(h: EventHub, lastEventId: number | null = null) {
  const r = await h.connect({ lastEventId, authorize: allow });
  assert.ok(r.ok, JSON.stringify(r));
  return new SseReader(r.stream);
}
const ids = (s: SseReader) => s.events.map((m) => m.id);
const types = (s: SseReader) => s.events.map((m) => m.event);
const data = (m: { data: unknown }) => (m.data as { data: Record<string, unknown> }).data;
const TV_DRAW_KEYS = ['drawnCount', 'label', 'number', 'order', 'roundId'];

describe('EventHub: the TV audience', () => {
  test('snapshot then live, TV types and fields only; an operator stream on the same hub still gets everything', async () => {
    const a = new FakeAudit();
    a.round();
    a.sale();
    a.draw();
    const h = hub(a);
    const t = await tv(h);
    const o = await op(h);
    assert.ok(await t.read((x) => x.events.length === 1));
    assert.deepEqual([t.events[0]?.event, t.events[0]?.id], ['game.snapshot', 3]);
    assert.deepEqual(data(t.events[0]!), { round: { roundId: 'r-1', state: 'drawing', drawMode: 'manual-keyed', drawnCount: 1 }, drawnNumbers: [11], lastNumber: 11 });

    a.sale();
    a.draw();
    a.sale();
    await h.flush();
    assert.ok(await o.read((x) => x.events.length === 4));
    assert.deepEqual(types(o), ['game.snapshot', 'sales.changed', 'draw.number', 'sales.changed']);
    assert.equal(data(o.events[2]!)['source'], 'keyed', 'the operator copy keeps the source');
    assert.ok(await t.read((x) => x.events.length === 2));
    await t.read(() => false, 30);
    assert.deepEqual(types(t), ['game.snapshot', 'draw.number'], 'no sales.changed on the TV');
    assert.deepEqual(ids(t), [3, 5]);
    assert.deepEqual(Object.keys(data(t.events[1]!)).sort(), TV_DRAW_KEYS, 'no source on the TV');
    assert.doesNotMatch(t.raw, /"source"|"soldCount"|sales\.changed|:"keyed"|priceSantim/); // drawMode "manual-keyed" is public
    await h.close();
  });

  test('a dropped event never blocks the ones after it, and a TV id is never written twice', async () => {
    const a = new FakeAudit();
    a.round();
    const h = hub(a);
    const t = await tv(h);
    for (let i = 0; i < 6; i += 1) a.sale();
    a.draw();
    for (let i = 0; i < 3; i += 1) a.sale();
    a.draw();
    await h.flush();
    assert.ok(await t.read((x) => x.events.length === 3));
    assert.deepEqual(ids(t), [1, 8, 12]);
    await h.close();
  });

  test('replay to a TV, from the ring and from the log below it: only TV events, filtered the same way', async () => {
    const a = new FakeAudit();
    a.round();
    const h = hub(a, { capacity: 3, batch: 2 });
    const keep = await op(h); // keeps the hub following the log
    for (let i = 0; i < 8; i += 1) (i % 2 === 0 ? a.sale() : a.draw());
    await h.flush();
    await keep.read((x) => x.events.length === 9);
    for (const from of [7, 1]) { // inside the ring (ids 7..9), below it
      const t = await tv(h, from);
      const expected = a.recs.filter((r) => r.seq > from && r.action === 'draw.number').map((r) => r.seq);
      assert.ok(await t.read((x) => x.events.length === expected.length), `from ${from}`);
      assert.deepEqual(ids(t), expected, `from ${from}`);
      assert.ok(t.events.every((m) => m.event === 'draw.number' && Object.keys(data(m)).sort().join() === TV_DRAW_KEYS.join()));
      await t.cancel();
    }
    await h.close();
  });

  test('connect race on a TV stream: a draw committed while the start is read arrives exactly once', async () => {
    for (const when of ['inside-the-start', 'after-the-start-read'] as const) {
      const a = new FakeAudit();
      a.round();
      a.draw();
      const h = hub(a);
      const warm = await op(h);
      await warm.read((x) => x.events.length === 1);
      let fired = false;
      a.onRead = () => {
        if (fired) return;
        fired = true;
        if (when === 'inside-the-start') {
          a.draw();
          void h.flush();
        } else {
          queueMicrotask(() => {
            a.draw();
            void h.flush();
          });
        }
      };
      const t = await tv(h);
      a.onRead = null;
      a.draw();
      await h.flush();
      await h.flush();
      assert.ok(await t.read((x) => x.events.at(-1)?.id === 4), when);
      const balls = t.events.flatMap((m) => (m.event === 'game.snapshot' ? (data(m)['drawnNumbers'] as number[]) : [data(m)['number'] as number]));
      assert.deepEqual(balls, [11, 12, 13], `${when}: every ball exactly once`);
      await h.close();
    }
  });

  test('at most 4 TV streams, and they count toward the total limit', async () => {
    const a = new FakeAudit();
    const h = hub(a, { maxStreams: 6 });
    const tvs = await Promise.all([1, 2, 3, 4].map(() => tv(h)));
    const fifth = await h.connect({ lastEventId: null, authorize: allow, audience: 'tv', project: projectForTv });
    assert.deepEqual(fifth, { ok: false, reason: 'stream_limit' });
    assert.equal(h.streamsOf('tv'), 4);
    await op(h);
    await op(h);
    assert.equal(h.streams, 6);
    assert.deepEqual(await h.connect({ lastEventId: null, authorize: allow }), { ok: false, reason: 'stream_limit' }, 'the total includes the TV streams');
    await tvs[0]!.cancel();
    assert.equal(h.streamsOf('tv'), 3);
    await op(h); // the freed place
    assert.deepEqual(await h.connect({ lastEventId: null, authorize: allow, audience: 'tv', project: projectForTv }), { ok: false, reason: 'stream_limit' }, 'and the total is full again');
    await h.close();
    assert.equal(h.streams, 0);
  });

  test('concurrent TV connects cannot pass the limit of 4', async () => {
    const a = new FakeAudit();
    const h = hub(a);
    const results = await Promise.all(Array.from({ length: 8 }, () => h.connect({ lastEventId: null, authorize: allow, audience: 'tv', project: projectForTv })));
    assert.equal(results.filter((r) => r.ok).length, 4);
    assert.equal(h.streamsOf('tv'), 4);
    await h.close();
  });

  test('a filter that drops the snapshot is refused, and the stream is not left counted', async () => {
    const a = new FakeAudit();
    a.round();
    const h = hub(a);
    await assert.rejects(h.connect({ lastEventId: null, authorize: allow, audience: 'tv', project: () => null }), /dropped the snapshot/);
    assert.equal(h.streams, 0);
    await h.close();
  });

  test('shutdown ends TV streams too', async () => {
    const a = new FakeAudit();
    const h = hub(a);
    const t = await tv(h);
    await h.close();
    assert.ok(await t.read((x) => x.done));
    assert.deepEqual(await h.connect({ lastEventId: null, authorize: allow, audience: 'tv', project: projectForTv }), { ok: false, reason: 'closed' });
  });
});
