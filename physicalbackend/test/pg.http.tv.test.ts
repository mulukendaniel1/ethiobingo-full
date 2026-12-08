// Stage 4K-b against a real PostgreSQL test database: GET /tv/events through the real app, with the real services writing.
//   - the TV stream is the audit log filtered to the TV types (rounds and draws), with the TV fields only, next to an operator
//     stream that still gets the sale counts and the draw source;
//   - no TV stream byte holds a sale count, the draw source, a player label, the ball order, the salt, the commitment, a price, a
//     cancel reason, an operator id or an audit hash; the snapshot holds the drawn balls only;
//   - Last-Event-ID resumes exactly; too new gets a snapshot; a query is refused after authentication;
//   - forced with barriers: a draw committed while a TV connection is held in its start arrives exactly once;
//   - the same operator session: a replaced session ends the TV stream within 30 s, allowlist removal ends it;
//   - at most 4 TV streams, counted in the total; the closed write gate keeps it reading; shutdown ends it.
import { describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { snapshotEventReads } from '../src/db/eventReader.ts';
import type { SqlPool } from '../src/db/pgTypes.ts';
import { EVENT_AUDIT_ACTIONS } from '../src/realtime/auditEvents.ts';
import { projectForTv } from '../src/realtime/events.ts';
import { EventHub, type EventHubOptions, type EventReads } from '../src/realtime/hub.ts';
import { TestDb, pgConfigured, pgTest, type FreshSchema } from './helpers/pgTestDb.ts';
import { useGameFixture } from './helpers/gameFixture.ts';
import { selectPatterns } from './helpers/patternFixture.ts';
import { buildAccessApp, type Account } from './helpers/httpAccess.ts';
import { SseReader } from './helpers/sseRead.ts';

let db: TestDb;
const PIN = '482916';
const LABELS = ['Abebe Kebede', 'Almaz 0911223344', 'ሰላም ደስታ'];
const CANCEL_REASON = 'power cut at the hall';
const TV_ACTIONS = ['round.created', 'round.started', 'round.paused', 'round.resumed', 'round.cancelled', 'round.recovered', 'draw.number'];
const TYPE_OF: Record<string, string> = { 'round.recovered': 'round.paused' };
const rid = (n: number | string) => `req-${String(n).padStart(8, '0')}`;
const range = (a: number, b: number) => Array.from({ length: b - a + 1 }, (_, i) => a + i);
const tvAudit = async (p: SqlPool) =>
  (await p.query('SELECT seq::int AS seq, action FROM physical_audit WHERE action = ANY ($1::text[]) ORDER BY seq', [TV_ACTIONS])).rows.map((r) => [Number(r['seq']), String(r['action'])] as const);
const maxSeq = async (p: SqlPool) => Number((await p.query('SELECT coalesce(max(seq), 0)::int AS n FROM physical_audit')).rows[0]?.['n']);
const ids = (s: SseReader) => s.events.map((m) => m.id);
const payload = (m: { data: unknown }) => (m.data as { data: Record<string, unknown> }).data;
const balls = (s: SseReader) => s.events.flatMap((m) =>
  m.event === 'game.snapshot' ? (payload(m)['drawnNumbers'] as number[]) : m.event === 'draw.number' ? [payload(m)['number'] as number] : []);

describe('Stage 4K-b TV display stream against a real PostgreSQL test database', () => {
  before(async () => {
    if (pgConfigured) db = await TestDb.open();
  });
  after(async () => {
    await db?.close();
  });

  async function world(f: FreshSchema, opts: { writes?: { open: boolean }; hub?: Omit<EventHubOptions, 'read'> } = {}) {
    const t = buildAccessApp(f.pool, { ...(opts.writes ? { writesAllowed: () => opts.writes!.open } : {}), ...(opts.hub ? { hub: opts.hub } : {}) });
    await useGameFixture(f, { auditSecret: t.cfg.auditSecret }); // P5-B1: an active deck, written into this app's audit chain
    const boss = t.account({ isMainAdmin: true });
    const op = t.account({ isMainAdmin: false });
    assert.equal((await t.send('POST', '/pin', boss, { newPin: PIN })).status, 201);
    assert.equal((await t.send('POST', '/operators', boss, { userId: op.user.id, pin: PIN })).status, 201);
    assert.equal((await t.send('PATCH', '/settings/operator_commission_bp', boss, { value: 1500, expectedVersion: 0, pin: PIN })).status, 200);
    assert.equal((await t.send('POST', '/cartelas', op, { cartelas: range(1, 20) })).status, 201);
    const round = async () => {
      const r = await t.send('POST', '/rounds', op, { drawMode: 'manual-server' }); // P5-E (E-1): POST /draws refuses auto rounds; manual draws use manual-server
      assert.equal(r.status, 201, r.text);
      await selectPatterns(f, { auditSecret: t.cfg.auditSecret, roundId: (r.json['round'] as { id: string }).id }); // P5-C: so it can start
      return (r.json['round'] as { id: string }).id;
    };
    const sell = (roundId: string, cartela: number) =>
      t.send('POST', `/rounds/${roundId}/sales`, op, { cartela, playerLabel: LABELS[cartela % LABELS.length], clientRequestId: rid(`${roundId.slice(-4)}${cartela}`) });
    const draw = (roundId: string, expectedDrawCount: number) => t.send('POST', `/rounds/${roundId}/draws`, op, { expectedDrawCount });
    const open = (who: Account | null, path = '/tv/events', lastEventId?: string) => {
      const headers: Record<string, string> = {};
      if (who) headers['Authorization'] = `Bearer ${who.token}`;
      if (lastEventId !== undefined) headers['Last-Event-ID'] = lastEventId;
      return t.app.handle(new Request(`http://localhost${path}`, { headers }));
    };
    const stream = async (who: Account = op, path = '/tv/events', lastEventId?: string) => {
      const res = await open(who, path, lastEventId);
      assert.equal(res.status, 200, res.status === 200 ? '' : await res.text());
      assert.match(res.headers.get('content-type') ?? '', /^text\/event-stream/);
      return new SseReader(res.body!);
    };
    return { t, boss, op, round, sell, draw, open, stream };
  }

  pgTest('a full round: the TV stream is the audit log filtered to rounds and draws, TV fields only; the operator stream still has everything', async () => {
    const f = await db.fresh();
    const w = await world(f);
    const tv = await w.stream();
    const ops = await w.stream(w.op, '/events');
    assert.ok(await tv.read((x) => x.events.length === 1));
    const startId = tv.events[0]!.id!;

    const a = await w.round();
    for (const c of [1, 2, 3]) assert.equal((await w.sell(a, c)).status, 201);
    assert.equal((await w.t.send('POST', `/rounds/${a}/start`, w.op)).status, 200);
    for (let i = 0; i < 4; i += 1) assert.equal((await w.draw(a, i)).status, 201);
    assert.equal((await w.t.send('POST', `/rounds/${a}/pause`, w.op)).status, 200);
    assert.equal((await w.t.send('POST', `/rounds/${a}/resume`, w.op)).status, 200);
    assert.equal((await w.draw(a, 4)).status, 201);

    // A snapshot taken mid-round holds the drawn balls only, in draw order.
    const mid = await w.stream();
    assert.ok(await mid.read((x) => x.events.length === 1));
    const stored = (await f.pool.query('SELECT ball FROM physical_draws WHERE round_id = $1 ORDER BY seq', [a])).rows.map((r) => Number(r['ball']));
    assert.deepEqual(payload(mid.events[0]!), { round: { roundId: a, state: 'drawing', drawMode: 'manual-server', drawnCount: 5 }, drawnNumbers: stored, lastNumber: stored.at(-1) });
    await mid.cancel();

    assert.equal((await w.t.send('POST', `/rounds/${a}/cancel`, w.boss, { reason: CANCEL_REASON, pin: PIN })).status, 200);
    const expected = (await tvAudit(f.pool)).filter(([seq]) => seq > startId);
    assert.equal(expected.length, 1 + 1 + 4 + 2 + 1 + 1);
    assert.ok(await tv.read((x) => x.events.length === 1 + expected.length));
    // W2: the cancel also writes refund.created records after round.cancelled; they are not events, so the operator stream ends at
    // the newest record that is one.
    const last = Number((await f.pool.query('SELECT max(seq)::int AS n FROM physical_audit WHERE action = ANY($1::text[])', [EVENT_AUDIT_ACTIONS])).rows[0]?.['n']);
    assert.ok(await ops.read((x) => x.events.at(-1)?.id === last));
    await tv.read(() => false, 100); // nothing more arrives on the TV
    const live = tv.events.slice(1);
    assert.deepEqual(live.map((m) => m.id), expected.map(([seq]) => seq), 'TV ids are the audit seqs of the TV records, in order');
    assert.deepEqual(live.map((m) => m.event), expected.map(([, action]) => TYPE_OF[action] ?? action));
    for (const m of live) {
      const keys = Object.keys(payload(m)).sort();
      assert.deepEqual(keys, m.event === 'draw.number' ? ['drawnCount', 'label', 'number', 'order', 'roundId'] : ['drawMode', 'drawnCount', 'roundId', 'state'], String(m.event));
    }
    assert.deepEqual(balls(tv).slice(-5), stored);
    assert.ok(ops.events.some((m) => m.event === 'sales.changed'), 'the operator stream still has the sale counts');
    assert.ok(ops.events.some((m) => m.event === 'patterns.changed'), 'and the pattern selection signal (P5-C)');
    assert.ok(ops.events.some((m) => m.event === 'draw.number' && payload(m)['source'] === 'server'), 'and the draw source');

    // Privacy scan of every byte the TV received.
    const row = (await f.pool.query('SELECT ball_order::text AS o, order_salt AS s, order_commitment AS c FROM physical_rounds WHERE id = $1', [a])).rows[0]!;
    const forbidden = [...LABELS, CANCEL_REASON, String(row['s']), String(row['c']), String(row['o']), w.op.user.id, w.boss.user.id,
      'sales.changed', 'patterns.changed', 'revision', 'patterns', 'soldCount', '"source"', 'priceSantim', 'price', 'player', 'cartela', 'salt', 'commitment', 'ballOrder', 'reason', 'actor', 'hash', 'drawnBy', 'saleId'];
    for (const x of forbidden) assert.ok(!tv.raw.includes(x), `the TV stream holds ${x.slice(0, 12)}`);
    assert.ok(!w.t.logs.some((l) => LABELS.some((x) => l.includes(x))));
    await tv.cancel();
    await ops.cancel();
    await w.t.hub.close();
  });

  pgTest('resume with Last-Event-ID: exact TV continuation; too new gets a snapshot; a query is refused after authentication', async () => {
    const f = await db.fresh();
    const w = await world(f, { hub: { capacity: 3 } });
    const a = await w.round();
    for (const c of [1, 2]) assert.equal((await w.sell(a, c)).status, 201);
    assert.equal((await w.t.send('POST', `/rounds/${a}/start`, w.op)).status, 200);
    const keep = await w.stream();
    for (let i = 0; i < 6; i += 1) assert.equal((await w.draw(a, i)).status, 201);
    const tvSeqs = (await tvAudit(f.pool)).map(([seq]) => seq);
    assert.ok(await keep.read((x) => x.events.at(-1)?.id === tvSeqs.at(-1)));
    for (const from of [tvSeqs.at(-2)!, tvSeqs[1]!, 1]) { // inside the ring, below it, before everything
      const s = await w.stream(w.op, '/tv/events', String(from));
      assert.ok(await s.read((x) => x.events.at(-1)?.id === tvSeqs.at(-1)), `from ${from}`);
      assert.deepEqual(ids(s), tvSeqs.filter((x) => x > from), `from ${from}`);
      assert.doesNotMatch(s.raw, /sales\.changed|"source"/);
      await s.cancel();
    }
    const top = await maxSeq(f.pool);
    const newer = await w.stream(w.op, '/tv/events', String(top + 50));
    assert.ok(await newer.read((x) => x.events.length === 1));
    assert.deepEqual([newer.events[0]?.event, newer.events[0]?.id], ['game.snapshot', top]);
    await newer.cancel();
    assert.equal((await w.open(null, '/tv/events?x=1')).status, 401, 'no session: 401 before anything else');
    const q = await w.open(w.op, '/tv/events?lastEventId=3');
    assert.equal(q.status, 400);
    assert.equal(((await q.json()) as { code: string }).code, 'invalid_parameter');
    await keep.cancel();
    await w.t.hub.close();
  });

  pgTest('connect race, forced with barriers: a draw committed while a TV connection is held in its start arrives exactly once', async () => {
    const f = await db.fresh({ poolMax: 6 });
    const w = await world(f);
    const a = await w.round();
    for (const c of [1, 2]) assert.equal((await w.sell(a, c)).status, 201);
    assert.equal((await w.t.send('POST', `/rounds/${a}/start`, w.op)).status, 200);
    assert.equal((await w.draw(a, 0)).status, 201);

    const base = snapshotEventReads(f.pool);
    let gate: { entered: () => void; released: Promise<void> } | null = null;
    const hub = new EventHub({
      pollMs: 3_600_000,
      read: (fn) => base(async (r) => {
        const g = gate;
        gate = null;
        if (g === null) return fn(r);
        const held: EventReads = {
          highWater: async () => {
            const hw = await r.highWater(); // the snapshot is fixed from here
            g.entered();
            await g.released;
            return hw;
          },
          after: (c, l) => r.after(c, l),
          liveSnapshot: () => r.liveSnapshot(),
        };
        return fn(held);
      }),
    });
    const allow = { lastEventId: null, authorize: async () => true, audience: 'tv' as const, project: projectForTv };
    let release: () => void = () => undefined;
    try {
      const warm = await hub.connect(allow);
      assert.ok(warm.ok);
      await new SseReader(warm.stream).read((x) => x.events.length === 1);

      let entered!: () => void;
      const held = new Promise<void>((res) => (entered = res));
      gate = { entered, released: new Promise<void>((res) => (release = res)) };
      const pending = hub.connect(allow);
      await held;
      assert.equal(hub.streamsOf('tv'), 2);
      assert.equal((await w.draw(a, 1)).status, 201);
      const raced = (await tvAudit(f.pool)).at(-1)![0];
      await hub.flush();
      assert.equal(hub.cursor, await maxSeq(f.pool), 'the hub had both records before the connection resumed');
      release();
      const opened = await pending;
      assert.ok(opened.ok);
      const s = new SseReader(opened.stream);
      assert.equal((await w.draw(a, 2)).status, 201);
      await hub.flush();
      const last = (await tvAudit(f.pool)).at(-1)![0];
      assert.ok(await s.read((x) => x.events.at(-1)?.id === last));
      const snapId = s.events[0]!.id!;
      assert.ok(snapId < raced, 'the snapshot was fixed before the commit');
      assert.equal(s.events.filter((m) => m.id === raced && m.event === 'draw.number').length, 1, 'the raced draw: once, live');
      const stored = (await f.pool.query('SELECT ball FROM physical_draws WHERE round_id = $1 ORDER BY seq', [a])).rows.map((r) => Number(r['ball']));
      assert.deepEqual(balls(s), stored, 'every ball exactly once, in draw order');
      assert.deepEqual(ids(s).slice(1), (await tvAudit(f.pool)).map(([seq]) => seq).filter((x) => x > snapId), 'no TV record missing');
      assert.doesNotMatch(s.raw, /sales\.changed|"source"/);
    } finally {
      release(); // never leave a read transaction held, whatever failed
      await hub.close();
      await w.t.hub.close();
    }
  });

  pgTest('the same operator session: a replaced session ends the TV stream within 30 s (production timings)', async () => {
    const f = await db.fresh();
    const w = await world(f); // recheck at least every 20 s, each answered within 5 s
    const tv = await w.stream(w.op);
    const t0 = Date.now();
    w.t.replaceSession(w.op);
    assert.ok(await tv.read((x) => x.done, 30_000), 'the TV stream ends within 30 s');
    assert.ok(Date.now() - t0 <= 30_000);
    assert.equal((await w.open(w.op)).status, 401, 'the TV reconnect is refused');
    await w.t.hub.close();
  });

  pgTest('allowlist removal ends the TV stream; at most 4 TV streams, counted in the total; write gate closed; shutdown', async () => {
    const f = await db.fresh();
    const writes = { open: true };
    const w = await world(f, { writes, hub: { reauthMs: 50, reauthTimeoutMs: 2000, maxStreams: 6 } });
    const op2 = w.t.account({ isMainAdmin: false });
    assert.equal((await w.t.send('POST', '/operators', w.boss, { userId: op2.user.id, pin: PIN })).status, 201);
    const removed = await w.stream(op2);
    assert.equal((await w.t.send('POST', `/operators/${op2.user.id}/remove`, w.boss, { pin: PIN })).status, 200);
    assert.ok(await removed.read((x) => x.done, 3000), 'removed from the allowlist: the TV stream ends');
    assert.equal((await w.open(op2)).status, 403);

    const tvs = await Promise.all([1, 2, 3, 4].map(() => w.stream()));
    const fifth = await w.open(w.op);
    assert.equal(fifth.status, 503);
    assert.equal(fifth.headers.get('retry-after'), '5');
    assert.equal(((await fifth.json()) as { code: string }).code, 'stream_limit');
    const o1 = await w.stream(w.op, '/events');
    const o2 = await w.stream(w.boss, '/events');
    const full = await w.open(w.op, '/events');
    assert.equal(full.status, 503, 'the total of 6 includes the 4 TV streams');
    await full.body?.cancel();

    writes.open = false; // a lost instance lock: writes stop, the TV keeps reading
    await tvs[0]!.cancel();
    const again = await w.stream();
    assert.ok(await again.read((x) => x.events.length === 1));
    assert.equal((await w.t.send('POST', '/rounds', w.op, { drawMode: 'auto' })).status, 503);

    await w.t.hub.close();
    for (const s of [...tvs.slice(1), again, o1, o2]) assert.ok(await s.read((x) => x.done));
    const stopped = await w.open(w.op);
    assert.equal(stopped.status, 503);
    assert.equal(((await stopped.json()) as { code: string }).code, 'stopping');
  });
});
