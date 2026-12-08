// Stage 4K-a: the shared event hub over an in-memory audit log (the PostgreSQL side is test/pg.http.events.test.ts).
// Snapshot then live; a write committed while a stream starts arrives exactly once; replay from the ring and from the log below it;
// a resume point too new or too old gets a snapshot; the cursor never passes a missing seq; many streams see one sequence; the
// stream limit; shutdown; idle streams stop the polling; a failing read is retried and logs no detail.
import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import type { AuditEventRow } from '../src/realtime/auditEvents.ts';
import type { AfterResult, LiveSnapshotData } from '../src/db/eventReader.ts';
import { EventHub, type EventHubOptions, type EventReads } from '../src/realtime/hub.ts';
import { SseReader } from './helpers/sseRead.ts';

interface Rec { seq: number; action: string; roundId: string | null; payload: string }

// An append-only audit log. `hidden` seqs exist but are not visible yet (a transaction not committed): reads stop before them.
class FakeAudit {
  recs: Rec[] = [];
  hidden = new Set<number>();
  reads = 0;
  failNext = 0;
  onRead: (() => void) | null = null;
  round(id = 'r-1') {
    this.add('round.created', id, {});
    return id;
  }
  add(action: string, roundId: string | null, payload: object): number {
    const seq = this.recs.length + 1;
    this.recs.push({ seq, action, roundId, payload: JSON.stringify(payload) });
    return seq;
  }
  draw(roundId = 'r-1') {
    const n = this.recs.filter((r) => r.roundId === roundId && r.action === 'draw.number').length + 1;
    return this.add('draw.number', roundId, { drawId: `d-${n}`, seq: n, ball: n, source: 'server' });
  }
  sale(roundId = 'r-1') {
    return this.add('sale.created', roundId, { saleId: 's', cartelaNumber: 1, priceSantim: 1000 });
  }
  other() {
    return this.add('pin.failed', null, { reason: 'secret' });
  }
  // One consistent view, like a REPEATABLE READ snapshot.
  read: EventHubOptions['read'] = async (fn) => {
    this.reads += 1;
    this.onRead?.();
    if (this.failNext > 0) {
      this.failNext -= 1;
      throw Object.assign(new Error('connection terminated: password=hunter2'), { name: 'DbUnavailableError' });
    }
    const view = this.recs.filter((r) => !this.hidden.has(r.seq));
    const reads: EventReads = {
      highWater: async () => {
        let hw = 0;
        for (const r of view) if (r.seq === hw + 1) hw = r.seq;
        return hw;
      },
      after: async (cursor, limit): Promise<AfterResult> => {
        const seqs = view.filter((r) => r.seq > cursor).slice(0, limit).map((r) => r.seq);
        let upTo = cursor;
        for (const s of seqs) if (s === upTo + 1) upTo = s;
        const gapAfter = seqs.length > 0 && upTo < seqs[seqs.length - 1]! ? upTo : null;
        const rows: AuditEventRow[] = view.filter((r) => r.seq > cursor && r.seq <= upTo && r.action !== 'pin.failed').map((r) => ({
          seq: r.seq, at: '2026-11-18T08:00:00.000Z', action: r.action, roundId: r.roundId, payload: r.payload, drawMode: 'auto',
          drawnCount: view.filter((x) => x.roundId === r.roundId && x.action === 'draw.number' && x.seq <= r.seq).length,
          soldCount: view.filter((x) => x.roundId === r.roundId && x.action === 'sale.created' && x.seq <= r.seq).length,
        }));
        return { upTo, gapAfter, scanned: upTo - cursor, rows };
      },
      liveSnapshot: async (): Promise<LiveSnapshotData> => {
        const ids = view.filter((r) => r.action === 'round.created').map((r) => r.roundId!);
        const id = ids[ids.length - 1];
        if (id === undefined) return { round: null, drawnNumbers: [] };
        const balls = view.filter((r) => r.roundId === id && r.action === 'draw.number').map((r) => (JSON.parse(r.payload) as { ball: number }).ball);
        return { round: { roundId: id, state: 'drawing', drawMode: 'auto' }, drawnNumbers: balls };
      },
    };
    return fn(reads);
  };
}

const warns: string[] = [];
function hub(audit: FakeAudit, over: Partial<EventHubOptions> = {}) {
  return new EventHub({ read: audit.read, pollMs: 60_000, logger: { warn: (m, f) => void warns.push(JSON.stringify({ m, f })) }, ...over });
}
const ok = async (h: EventHub, lastEventId: number | null = null) => {
  const r = await h.connect({ lastEventId, authorize: async () => true });
  assert.ok(r.ok, JSON.stringify(r));
  return { start: r.start, s: new SseReader(r.stream) };
};
const ids = (s: SseReader) => s.events.map((m) => m.id);

describe('EventHub', () => {
  test('first connection: a snapshot at the high-water mark (drawn balls only), then live events with the audit seq as id', async () => {
    const a = new FakeAudit();
    a.round();
    a.sale();
    a.draw();
    const h = hub(a);
    const { start, s } = await ok(h);
    assert.equal(start, 'snapshot');
    assert.ok(await s.read((x) => x.events.length === 1));
    assert.deepEqual([s.events[0]?.id, s.events[0]?.event], [3, 'game.snapshot']);
    assert.deepEqual((s.events[0]?.data as { data: unknown }).data, { round: { roundId: 'r-1', state: 'drawing', drawMode: 'auto', drawnCount: 1 }, drawnNumbers: [1], lastNumber: 1 });
    a.other();
    a.draw();
    a.sale();
    await h.flush();
    assert.ok(await s.read((x) => x.events.length === 3));
    assert.deepEqual(ids(s), [3, 5, 6], 'seq 4 (a PIN record) is never an event; ids keep growing with a gap');
    assert.deepEqual(s.events.map((m) => m.event), ['game.snapshot', 'draw.number', 'sales.changed']);
    await h.close();
  });

  test('connect race: a write committed while the start is read arrives exactly once, whichever side sees it', async () => {
    for (const when of ['before-start-read', 'after-start-read'] as const) {
      const a = new FakeAudit();
      a.round();
      const h = hub(a);
      const warm = await ok(h); // the hub is live
      await warm.s.read((x) => x.events.length === 1);
      let fired = false;
      a.onRead = () => {
        if (fired) return;
        fired = true;
        if (when === 'before-start-read') {
          a.draw(); // in the snapshot the start reads
          void h.flush(); // and tailed concurrently
        } else {
          queueMicrotask(() => {
            a.draw();
            void h.flush();
          });
        }
      };
      const { s } = await ok(h);
      a.onRead = null;
      a.draw();
      await h.flush();
      await h.flush();
      assert.ok(await s.read((x) => x.events.length >= 2 && x.events[x.events.length - 1]?.id === 3), when);
      const seen = ids(s);
      assert.equal(new Set(seen).size, seen.length, `${when}: no duplicate ${seen}`);
      assert.deepEqual(seen, [...seen].sort((p, q) => p! - q!), `${when}: in order`);
      const balls = s.events.flatMap((m) => (m.event === 'game.snapshot' ? (m.data as { data: { drawnNumbers: number[] } }).data.drawnNumbers : m.event === 'draw.number' ? [(m.data as { data: { number: number } }).data.number] : []));
      assert.deepEqual(balls, [1, 2], `${when}: every ball exactly once`);
      await h.close();
    }
  });

  test('reconnect inside the ring: exactly the events after Last-Event-ID, then live', async () => {
    const a = new FakeAudit();
    a.round();
    const h = hub(a);
    const first = await ok(h);
    for (let i = 0; i < 5; i += 1) a.draw();
    await h.flush();
    assert.ok(await first.s.read((x) => x.events.length === 6));
    const { start, s } = await ok(h, 3);
    assert.equal(start, 'replay');
    assert.ok(await s.read((x) => x.events.length === 3));
    assert.deepEqual(ids(s), [4, 5, 6]);
    a.sale();
    await h.flush();
    assert.ok(await s.read((x) => x.events.length === 4));
    assert.deepEqual(ids(s), [4, 5, 6, 7]);
    await h.close();
  });

  test('reconnect below the ring floor: read from the log, then the ring, with no gap or repeat', async () => {
    const a = new FakeAudit();
    a.round();
    const h = hub(a, { capacity: 3, batch: 2 });
    const first = await ok(h);
    for (let i = 0; i < 9; i += 1) (i % 3 === 0 ? a.other() : a.draw());
    await h.flush();
    await first.s.read((x) => x.events.length === 7);
    const { start, s } = await ok(h, 2);
    assert.equal(start, 'replay');
    assert.ok(await s.read((x) => x.events.length === 6));
    assert.deepEqual(ids(s), [3, 4, 6, 7, 9, 10], 'every draw after 2, none of the PIN records 2.. (seq 5 and 8)');
    await h.close();
  });

  test('a resume point newer than the log, or too far back, gets a snapshot; a malformed one is the first connection', async () => {
    const a = new FakeAudit();
    a.round();
    for (let i = 0; i < 6; i += 1) a.draw();
    const h = hub(a, { capacity: 2, maxReplayScan: 3 });
    for (const last of [99, 1]) {
      const { start, s } = await ok(h, last);
      assert.equal(start, 'snapshot', String(last));
      assert.ok(await s.read((x) => x.events.length === 1));
      assert.deepEqual([s.events[0]?.event, s.events[0]?.id], ['game.snapshot', 7]);
    }
    await h.close();
  });

  test('the cursor never passes a seq that is not visible yet; when it commits, the order is kept', async () => {
    const a = new FakeAudit();
    a.round();
    const h = hub(a);
    const { s } = await ok(h);
    await s.read((x) => x.events.length === 1);
    const two = a.draw();
    a.draw();
    a.hidden.add(two); // 3 is visible, 2 is not (never expected with the audit lock: proven here anyway)
    await h.flush();
    assert.equal(h.cursor, 1);
    await s.read(() => false, 50);
    assert.deepEqual(ids(s), [1]);
    assert.ok(warns.some((w) => w.includes('audit seq gap')));
    a.hidden.clear();
    await h.flush();
    assert.ok(await s.read((x) => x.events.length === 3));
    assert.deepEqual(ids(s), [1, 2, 3]);
    await h.close();
  });

  test('30 concurrent streams receive the identical sequence while writes commit', async () => {
    const a = new FakeAudit();
    a.round();
    const h = hub(a, { maxStreams: 30 });
    const streams = await Promise.all(Array.from({ length: 30 }, () => ok(h)));
    for (let i = 0; i < 20; i += 1) {
      if (i % 2 === 0) a.draw();
      else a.sale();
      if (i % 3 === 0) void h.flush();
    }
    await h.flush();
    await h.flush();
    for (const { s } of streams) assert.ok(await s.read((x) => x.events.length === 21));
    const expected = ids(streams[0]!.s);
    assert.deepEqual(expected, Array.from({ length: 21 }, (_, i) => i + 1));
    for (const { s } of streams) assert.deepEqual(ids(s), expected);
    await h.close();
  });

  test('the stream limit counts concurrent connects; a closed stream frees its place', async () => {
    const a = new FakeAudit();
    const h = hub(a, { maxStreams: 2 });
    const results = await Promise.all([1, 2, 3].map(() => h.connect({ lastEventId: null, authorize: async () => true })));
    assert.deepEqual(results.map((r) => (r.ok ? 'ok' : r.reason)).sort(), ['ok', 'ok', 'stream_limit']);
    const first = results.find((r) => r.ok);
    assert.ok(first?.ok);
    await new SseReader(first.stream).cancel();
    assert.equal(h.streams, 1);
    await ok(h);
    await h.close();
  });

  test('shutdown ends every stream and refuses new ones', async () => {
    const a = new FakeAudit();
    const h = hub(a);
    const streams = await Promise.all([ok(h), ok(h), ok(h)]);
    await h.close();
    for (const { s } of streams) assert.ok(await s.read((x) => x.done));
    assert.equal(h.streams, 0);
    assert.deepEqual(await h.connect({ lastEventId: null, authorize: async () => true }), { ok: false, reason: 'closed' });
    await h.close();
  });

  test('without streams the hub does not read; the next stream starts again from the current high-water mark', async () => {
    const a = new FakeAudit();
    a.round();
    const h = hub(a, { pollMs: 5 });
    const { s } = await ok(h);
    await s.cancel();
    assert.equal(h.streams, 0);
    const before = a.reads;
    await new Promise((r) => setTimeout(r, 40));
    h.wake();
    assert.equal(a.reads, before, 'no poll and no wake-up read while nobody is connected');
    a.draw();
    const again = await ok(h, 1);
    assert.ok(await again.s.read((x) => x.events.length === 1));
    assert.deepEqual([again.s.events[0]?.id, again.s.events[0]?.event], [2, 'draw.number'], 'the resume point is replayed from the log');
    await h.close();
  });

  test('a failing tail read keeps the cursor, logs the error name only, and the next tail delivers', async () => {
    warns.length = 0;
    const a = new FakeAudit();
    a.round();
    const h = hub(a);
    const { s } = await ok(h);
    a.draw();
    a.failNext = 1;
    await h.flush();
    assert.equal(h.cursor, 1);
    assert.ok(warns.some((w) => w.includes('DbUnavailableError')));
    assert.ok(!warns.some((w) => w.includes('hunter2') || w.includes('connection terminated')), 'no error message or detail in the log');
    await h.flush();
    assert.ok(await s.read((x) => x.events.length === 2));
    assert.deepEqual(ids(s), [1, 2]);
    await h.close();
  });

  test('the fallback poll delivers without a wake-up', async () => {
    const a = new FakeAudit();
    a.round();
    const h = hub(a, { pollMs: 10 });
    const { s } = await ok(h);
    a.draw();
    assert.ok(await s.read((x) => x.events.length === 2, 1000));
    await h.close();
  });
});
