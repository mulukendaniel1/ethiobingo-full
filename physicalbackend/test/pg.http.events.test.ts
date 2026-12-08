// Stage 4K-a against a real PostgreSQL test database: GET /events through the real app, with the real services writing.
//   - the stream is the audit log, filtered: same seqs, same order, gap free (seq is head + 1 under the audit lock: rolled back
//     writes leave no hole), and it survives a restart (a new hub over the same database);
//   - concurrent writers commit in seq order; 30 concurrent streams see one identical sequence; a stream opened while writes commit
//     gets every ball exactly once; and, forced with barriers, a write committed while a connection is held between subscribing
//     and finishing its start (snapshot or replay) arrives exactly once;
//   - Last-Event-ID resumes exactly; too new or too old gets a snapshot;
//   - stream access never trusts the identity cache: a replaced or revoked session ends the stream within 30 s with the production
//     timings and is refused at connect; allowlist removal, an expired token and an unreachable admin API end it too;
//   - the stream limit, the closed write gate (reading goes on) and shutdown;
//   - no stream byte holds a player label, the ball order, the salt, the commitment, a price, a cancel reason, an operator id or
//     an audit hash.
import { describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import type { SqlPool } from '../src/db/pgTypes.ts';
import { snapshotEventReads } from '../src/db/eventReader.ts';
import { EventHub, type EventHubOptions, type EventReads } from '../src/realtime/hub.ts';
import { TestDb, pgConfigured, pgTest, type FreshSchema } from './helpers/pgTestDb.ts';
import { useGameFixture } from './helpers/gameFixture.ts';
import { selectPatterns } from './helpers/patternFixture.ts';
import { buildAccessApp, ORIGIN, type Account } from './helpers/httpAccess.ts';
import { SseReader } from './helpers/sseRead.ts';

let db: TestDb;
const PIN = '482916';
const LABELS = ['Abebe Kebede', 'Almaz 0911223344', 'ሰላም ደስታ'];
const CANCEL_REASON = 'power cut at the hall';
const range = (a: number, b: number) => Array.from({ length: b - a + 1 }, (_, i) => a + i);
const rid = (n: number | string) => `req-${String(n).padStart(8, '0')}`;
const EVENT_ACTIONS = ['round.created', 'round.started', 'round.paused', 'round.resumed', 'round.cancelled', 'round.recovered', 'draw.number', 'sale.created', 'round.patterns.set'];
const auditEvents = async (p: SqlPool) =>
  (await p.query('SELECT seq::int AS seq, action FROM physical_audit WHERE action = ANY ($1::text[]) ORDER BY seq', [EVENT_ACTIONS])).rows.map((r) => [Number(r['seq']), String(r['action'])] as const);
const allSeqs = async (p: SqlPool) => (await p.query('SELECT seq::int AS seq FROM physical_audit ORDER BY seq')).rows.map((r) => Number(r['seq']));
const TYPE_OF: Record<string, string> = { 'round.recovered': 'round.paused', 'sale.created': 'sales.changed', 'round.patterns.set': 'patterns.changed' };

describe('Stage 4K-a live events against a real PostgreSQL test database', () => {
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
    assert.equal((await t.send('POST', '/cartelas', op, { cartelas: range(1, 40) })).status, 201);
    const round = async () => {
      const r = await t.send('POST', '/rounds', op, { drawMode: 'manual-server' }); // P5-E (E-1): POST /draws refuses auto rounds; manual draws use manual-server
      assert.equal(r.status, 201, r.text);
      await selectPatterns(f, { auditSecret: t.cfg.auditSecret, roundId: (r.json['round'] as { id: string }).id }); // P5-C: so it can start
      return (r.json['round'] as { id: string }).id;
    };
    const sell = (roundId: string, cartela: number, i: number, who: Account = op) =>
      t.send('POST', `/rounds/${roundId}/sales`, who, { cartela, playerLabel: LABELS[i % LABELS.length], clientRequestId: rid(`${roundId.slice(-4)}${cartela}`) });
    const draw = (roundId: string, expectedDrawCount: number) => t.send('POST', `/rounds/${roundId}/draws`, op, { expectedDrawCount });
    const open = async (who: Account | string | null = op, lastEventId?: string, path = '/events') => {
      const headers: Record<string, string> = {};
      const token = typeof who === 'string' ? who : who?.token;
      if (token !== undefined) headers['Authorization'] = `Bearer ${token}`;
      if (lastEventId !== undefined) headers['Last-Event-ID'] = lastEventId;
      return t.app.handle(new Request(`http://localhost${path}`, { headers }));
    };
    const stream = async (who: Account = op, lastEventId?: string) => {
      const res = await open(who, lastEventId);
      assert.equal(res.status, 200, res.status === 200 ? '' : await res.text());
      assert.match(res.headers.get('content-type') ?? '', /^text\/event-stream/);
      assert.equal(res.headers.get('cache-control'), 'no-store, no-transform');
      return new SseReader(res.body!);
    };
    return { t, boss, op, round, sell, draw, open, stream };
  }

  const ids = (s: SseReader) => s.events.map((m) => m.id);
  const payload = <T>(m: { data: unknown }) => (m.data as { data: T }).data;
  const balls = (s: SseReader) => s.events.flatMap((m) =>
    m.event === 'game.snapshot' ? payload<{ drawnNumbers: number[] }>(m).drawnNumbers : m.event === 'draw.number' ? [payload<{ number: number }>(m).number] : []);

  pgTest('a full round: the stream is the audit log filtered to events, same seqs and order, with public fields only', async () => {
    const f = await db.fresh();
    const w = await world(f);
    const s = await w.stream();
    assert.ok(await s.read((x) => x.events.length === 1));
    assert.equal(s.events[0]?.event, 'game.snapshot');
    const startId = s.events[0]!.id!;

    const a = await w.round();
    for (const c of [1, 2, 3]) assert.equal((await w.sell(a, c, c)).status, 201);
    assert.equal((await w.t.send('POST', `/rounds/${a}/start`, w.op)).status, 200);
    for (let i = 0; i < 4; i += 1) assert.equal((await w.draw(a, i)).status, 201);
    assert.equal((await w.t.send('POST', `/rounds/${a}/pause`, w.op)).status, 200);
    assert.equal((await w.t.send('POST', `/rounds/${a}/resume`, w.op)).status, 200);
    assert.equal((await w.draw(a, 4)).status, 201);
    assert.equal((await w.t.send('POST', `/rounds/${a}/cancel`, w.boss, { reason: CANCEL_REASON, pin: PIN })).status, 200);

    const expected = (await auditEvents(f.pool)).filter(([seq]) => seq > startId);
    assert.equal(expected.length, 1 + 1 + 3 + 1 + 4 + 2 + 1 + 1); // P5-C: the selection saved before the start (patterns.changed)
    assert.ok(await s.read((x) => x.events.length === 1 + expected.length));
    const live = s.events.slice(1);
    assert.deepEqual(live.map((m) => m.id), expected.map(([seq]) => seq), 'event ids are the audit seqs, in order');
    assert.deepEqual(live.map((m) => m.event), expected.map(([, action]) => TYPE_OF[action] ?? action));
    assert.deepEqual(live.filter((m) => m.event === 'sales.changed').map((m) => payload<{ soldCount: number }>(m).soldCount), [1, 2, 3]);
    const draws = live.filter((m) => m.event === 'draw.number').map((m) => payload<Record<string, unknown>>(m));
    assert.deepEqual(draws.map((d) => [d['order'], d['drawnCount'], d['source']]), [[1, 1, 'server'], [2, 2, 'server'], [3, 3, 'server'], [4, 4, 'server'], [5, 5, 'server']]);
    const stored = (await f.pool.query('SELECT ball FROM physical_draws WHERE round_id = $1 ORDER BY seq', [a])).rows.map((r) => Number(r['ball']));
    assert.deepEqual(draws.map((d) => d['number']), stored);
    const states = live.filter((m) => (m.event ?? '').startsWith('round.')).map((m) => [m.event, payload<{ state: string; drawnCount: number }>(m).state, payload<{ drawnCount: number }>(m).drawnCount]);
    assert.deepEqual(states, [['round.created', 'selling', 0], ['round.started', 'drawing', 0], ['round.paused', 'paused', 4], ['round.resumed', 'drawing', 4], ['round.cancelled', 'cancelled', 5]]);
    for (const m of live) {
      const d = payload<Record<string, unknown>>(m);
      const allowed = m.event === 'draw.number' ? ['drawnCount', 'label', 'number', 'order', 'roundId', 'source'] : m.event === 'sales.changed' ? ['roundId', 'soldCount']
        : m.event === 'patterns.changed' ? ['revision', 'roundId'] : ['drawMode', 'drawnCount', 'roundId', 'state'];
      assert.deepEqual(Object.keys(d).sort(), allowed, String(m.event));
      assert.deepEqual(Object.keys(m.data as object).sort(), ['at', 'data', 'type'], String(m.event));
    }

    // Privacy scan of every byte the stream sent.
    const row = (await f.pool.query('SELECT ball_order::text AS o, order_salt AS s, order_commitment AS c FROM physical_rounds WHERE id = $1', [a])).rows[0]!;
    const forbidden = [...LABELS, CANCEL_REASON, String(row['s']), String(row['c']), String(row['o']), w.op.user.id, w.boss.user.id,
      'playerLabel', 'playerKey', 'player_key', 'priceSantim', 'price', 'orderCommitment', 'salt', 'ballOrder', 'reason', 'actor', 'hash', 'prevHash', 'drawnBy', 'saleId', 'cartela'];
    for (const x of forbidden) assert.ok(!s.raw.includes(x), `the stream holds ${x.slice(0, 12)}`);
    assert.ok(!w.t.logs.some((l) => LABELS.some((x) => l.includes(x))));
    await s.cancel();
    await w.t.hub.close();
  });

  pgTest('E3/E3b (P5-C, C-4): a saved selection reaches every dashboard session as patterns.changed { roundId, revision }; replayed after Last-Event-ID; nothing private on the wire', async () => {
    const f = await db.fresh();
    const w = await world(f);
    const boss2 = w.t.account({ isMainAdmin: true }); // a second main admin, who saves nothing
    const created = await w.t.send('POST', '/rounds', w.op, { drawMode: 'auto' });
    assert.equal(created.status, 201, created.text);
    const a = (created.json['round'] as { id: string }).id;
    const streams = [await w.stream(w.op), await w.stream(w.boss), await w.stream(boss2)]; // the saving admin's own stream too
    for (const s of streams) assert.ok(await s.read((x) => x.events.length === 1));
    const before = streams[0]!.events[0]!.id!;
    const REQ = 'pat-e3-request-0001';
    const PATTERNS = ['row1', 'corners'];
    const saved = await w.t.send('POST', `/rounds/${a}/patterns`, w.boss, { patterns: PATTERNS, expectedRevision: 0, clientRequestId: REQ, pin: PIN });
    assert.equal(saved.status, 201, saved.text);
    const again = await w.t.send('POST', `/rounds/${a}/patterns`, w.boss, { patterns: PATTERNS, expectedRevision: 0, clientRequestId: REQ, pin: PIN });
    assert.deepEqual([again.status, again.json['replayed']], [200, true], 'a repeat writes nothing, so it sends no second event');
    const seq = Number((await f.pool.query(`SELECT seq::int AS seq FROM physical_audit WHERE action = 'round.patterns.set' AND round_id = $1`, [a])).rows[0]?.['seq']);
    const got = [];
    for (const s of streams) {
      assert.ok(await s.read((x) => x.events.some((m) => m.event === 'patterns.changed')));
      await s.read(() => false, 100); // nothing more arrives
      const p = s.events.filter((m) => m.event === 'patterns.changed');
      assert.equal(p.length, 1);
      got.push([p[0]!.id, payload(p[0]!)]);
    }
    for (const g of got) assert.deepEqual(g, [seq, { roundId: a, revision: 1 }], 'the same event, id = the audit seq, data exactly { roundId, revision }');
    const replay = await w.stream(boss2, String(before));
    assert.ok(await replay.read((x) => x.events.some((m) => m.event === 'patterns.changed')));
    assert.deepEqual(replay.events.filter((m) => m.event === 'patterns.changed').map((m) => [m.id, payload(m)]), [[seq, { roundId: a, revision: 1 }]]);
    // Nothing private on the wire: no PIN, account id, request id or pattern id.
    const forbidden = [PIN, w.boss.user.id, boss2.user.id, w.op.user.id, REQ, ...PATTERNS, 'setBy', 'set_by', 'clientRequestId', '"patterns"', 'actor'];
    for (const s of [...streams, replay]) for (const x of forbidden) assert.ok(!s.raw.includes(x), `the stream holds ${x.slice(0, 12)}`);
    for (const s of [...streams, replay]) await s.cancel();
    await w.t.hub.close();
  });

  pgTest('commit order: concurrent writers and refused writes leave a gap free seq; the stream sees them strictly increasing', async () => {
    const f = await db.fresh();
    const w = await world(f);
    const a = await w.round();
    const s = await w.stream();
    assert.ok(await s.read((x) => x.events.length === 1));
    const results = await Promise.all([...range(1, 12).map((c) => w.sell(a, c, c)), w.draw(a, 0) /* not started: refused, rolled back */]);
    assert.deepEqual(results.map((r) => r.status), [...range(1, 12).map(() => 201), 409]);
    // Refused after the audit head was read (rolled back transactions): a sold cartela, and the same request again (a replay).
    assert.equal((await w.t.send('POST', `/rounds/${a}/sales`, w.op, { cartela: 1, playerLabel: 'X', clientRequestId: rid('dup1') })).status, 409);
    assert.ok([200, 201].includes((await w.sell(a, 1, 1)).status));
    const seqs = await allSeqs(f.pool);
    assert.deepEqual(seqs, range(1, seqs.length), 'no gap after rolled back transactions');
    const expected = (await auditEvents(f.pool)).filter(([seq]) => seq > s.events[0]!.id!).map(([seq]) => seq);
    assert.equal(expected.length, 12);
    assert.ok(await s.read((x) => x.events.length === 13));
    const got = ids(s).slice(1);
    assert.deepEqual(got, expected);
    for (let i = 1; i < got.length; i += 1) assert.ok(got[i]! > got[i - 1]!);
    assert.deepEqual(s.events.slice(1).map((m) => payload<{ soldCount: number }>(m).soldCount), range(1, 12), 'counts follow the commit order');
    await s.cancel();
    await w.t.hub.close();
  });

  pgTest('30 concurrent streams opened while sales and draws commit: one identical sequence, every ball exactly once', async () => {
    const f = await db.fresh();
    const w = await world(f, { hub: { maxStreams: 30 } });
    const a = await w.round();
    for (const c of [1, 2]) assert.equal((await w.sell(a, c, c)).status, 201);
    assert.equal((await w.t.send('POST', `/rounds/${a}/start`, w.op)).status, 200);
    const writer = (async () => {
      for (let i = 0; i < 10; i += 1) assert.equal((await w.draw(a, i)).status, 201);
    })();
    const streams: SseReader[] = [];
    for (let i = 0; i < 30; i += 1) streams.push(await w.stream()); // opened one by one, while the draws commit
    await writer;
    const stored = (await f.pool.query('SELECT ball FROM physical_draws WHERE round_id = $1 ORDER BY seq', [a])).rows.map((r) => Number(r['ball']));
    assert.equal(stored.length, 10);
    const lastSeq = Math.max(...(await allSeqs(f.pool)));
    for (const s of streams) {
      assert.ok(await s.read((x) => x.events.at(-1)?.id === lastSeq, 5000), 'every stream reaches the last record');
      assert.deepEqual(balls(s), stored, 'snapshot balls then live balls: each exactly once, in draw order');
      const got = ids(s);
      assert.equal(new Set(got).size, got.length);
    }
    // After the snapshot, the streams that started at the same point hold identical events.
    const tail = (s: SseReader) => s.events.slice(1).map((m) => m.raw).join('\n\n');
    const byStart = new Map<number, string>();
    for (const s of streams) {
      const k = s.events[0]!.id!;
      if (!byStart.has(k)) byStart.set(k, tail(s));
      assert.equal(tail(s), byStart.get(k));
    }
    const lateStart = Math.max(...byStart.keys());
    for (const s of streams) {
      assert.equal(s.events.filter((m) => m.id! > lateStart).map((m) => m.raw).join('\n\n'), streams.find((x) => x.events[0]!.id === lateStart)!.events.slice(1).map((m) => m.raw).join('\n\n'));
    }
    await Promise.all(streams.map((s) => s.cancel()));
    assert.equal(w.t.hub.streams, 0);
    await w.t.hub.close();
  });

  // A hub on the test pool whose next read can be held: before the snapshot's first query, or right after it read the high-water
  // mark (the snapshot is fixed from then on). `held` resolves once the read is waiting; release() lets it go on.
  function gatedHub(pool: SqlPool) {
    const base = snapshotEventReads(pool);
    let armed: { point: 'before-snapshot' | 'after-high-water'; entered: () => void; released: Promise<void> } | null = null;
    const hub = new EventHub({
      pollMs: 3_600_000, // no poll: every tail below is explicit
      read: (fn) => base(async (r) => {
        const a = armed;
        armed = null;
        if (a === null) return fn(r);
        if (a.point === 'before-snapshot') {
          a.entered();
          await a.released;
          return fn(r);
        }
        const held: EventReads = {
          highWater: async () => {
            const hw = await r.highWater();
            a.entered();
            await a.released;
            return hw;
          },
          after: (c, l) => r.after(c, l),
          liveSnapshot: () => r.liveSnapshot(),
        };
        return fn(held);
      }),
    });
    const arm = (point: 'before-snapshot' | 'after-high-water') => {
      let entered!: () => void;
      let release!: () => void;
      const held = new Promise<void>((res) => (entered = res));
      const released = new Promise<void>((res) => (release = res));
      armed = { point, entered, released };
      return { held, release };
    };
    return { hub, arm };
  }

  pgTest('connect race, forced with barriers: a draw committed while a connection is held between subscribing and its start arrives exactly once', async () => {
    for (const [point, lastEventId] of [['after-high-water', null], ['before-snapshot', null], ['after-high-water', 'warm']] as const) {
      const f = await db.fresh({ poolMax: 6 });
      const w = await world(f);
      const a = await w.round();
      for (const c of [1, 2]) assert.equal((await w.sell(a, c, c)).status, 201);
      assert.equal((await w.t.send('POST', `/rounds/${a}/start`, w.op)).status, 200);
      assert.equal((await w.draw(a, 0)).status, 201);
      const { hub, arm } = gatedHub(f.pool);
      const allow = { lastEventId: null, authorize: async () => true };

      const warmed = await hub.connect(allow); // the hub follows PostgreSQL now: the next read is the held connection's start
      assert.ok(warmed.ok);
      const warm = new SseReader(warmed.stream);
      assert.ok(await warm.read((x) => x.events.length === 1));
      const warmId = warm.events[0]!.id!;

      const gate = arm(point);
      const resume = lastEventId === 'warm' ? warmId : null;
      const pending = hub.connect({ ...allow, lastEventId: resume });
      await gate.held; // subscribed (counted), start not read or not finished
      assert.equal(hub.streams, 2);

      assert.equal((await w.draw(a, 1)).status, 201); // committed during the interval
      const raced = Math.max(...(await allSeqs(f.pool)));
      await hub.flush(); // tailed during the interval: pushed to the held connection before its start is written
      assert.equal(hub.cursor, raced, `${point}: the hub had the raced record before the connection resumed`);

      gate.release();
      const opened = await pending;
      assert.ok(opened.ok);
      assert.equal(opened.start, resume === null ? 'snapshot' : 'replay');
      const s = new SseReader(opened.stream);
      assert.equal((await w.draw(a, 2)).status, 201); // and one after
      await hub.flush();
      const last = Math.max(...(await allSeqs(f.pool)));
      assert.ok(await s.read((x) => x.events.at(-1)?.id === last), point);

      const label = `${point}${resume === null ? '' : ' with Last-Event-ID'}`;
      const got = ids(s);
      assert.equal(new Set(got).size, got.length, `${label}: no id twice ${got}`);
      for (let i = 1; i < got.length; i += 1) assert.ok(got[i]! > got[i - 1]!, `${label}: ascending ${got}`);
      assert.equal(s.events.filter((m) => m.id === raced && m.event === 'draw.number').length + (s.events[0]?.event === 'game.snapshot' && s.events[0].id! >= raced ? 1 : 0), 1,
        `${label}: the raced draw arrives exactly once (as an event, or inside the snapshot)`);
      const stored = (await f.pool.query('SELECT ball FROM physical_draws WHERE round_id = $1 ORDER BY seq', [a])).rows.map((r) => Number(r['ball']));
      assert.equal(stored.length, 3);
      if (resume === null) {
        assert.deepEqual(balls(s), stored, `${label}: every ball exactly once, in draw order`);
        const snapId = s.events[0]!.id!;
        if (point === 'after-high-water') {
          assert.ok(snapId < raced, `${label}: the snapshot was fixed before the commit`);
          assert.equal(s.events.filter((m) => m.id === raced && m.event === 'draw.number').length, 1, `${label}: delivered live from the held events`);
        }
        const expected = (await auditEvents(f.pool)).map(([seq]) => seq).filter((x) => x > snapId);
        assert.deepEqual(got.slice(1), expected, `${label}: nothing after the snapshot is missing`);
      } else {
        const expected = (await auditEvents(f.pool)).map(([seq]) => seq).filter((x) => x > resume);
        assert.deepEqual(got, expected, `${label}: exactly the records after the resume point`);
        assert.deepEqual(balls(s), stored.slice(1), `${label}: the two balls after the resume point, once each`);
      }
      // The warm stream saw the same records once each as well.
      assert.ok(await warm.read((x) => x.events.at(-1)?.id === last));
      assert.deepEqual(balls(warm), stored);
      await hub.close();
      await w.t.hub.close();
    }
  });

  pgTest('reconnect with Last-Event-ID: exact continuation; after a restart (a new hub) too; too new or too old: a snapshot', async () => {
    const f = await db.fresh();
    const w = await world(f, { hub: { capacity: 4, maxReplayScan: 50 } });
    const a = await w.round();
    const s = await w.stream();
    for (const c of range(1, 8)) assert.equal((await w.sell(a, c, c)).status, 201);
    const all = (await auditEvents(f.pool)).map(([seq]) => seq);
    assert.ok(await s.read((x) => x.events.at(-1)?.id === all.at(-1)));
    const mid = all[2]!;
    for (const from of [all.at(-2)!, mid]) { // inside the ring (capacity 4), below it (read from PostgreSQL)
      const again = await w.stream(w.op, String(from));
      assert.ok(await again.read((x) => x.events.at(-1)?.id === all.at(-1)));
      assert.deepEqual(ids(again), all.filter((x) => x > from), `from ${from}`);
      await again.cancel();
    }

    const restarted = buildAccessApp(f.pool); // same database, a new process: the ids continue
    const res = await restarted.app.handle(new Request('http://localhost/events', { headers: { Authorization: `Bearer ${w.op.token}`, 'Last-Event-ID': String(mid) } }));
    assert.equal(res.status, 401, 'a new app does not know the old session');
    const op2 = restarted.account({ ...w.op.user });
    const res2 = await restarted.app.handle(new Request('http://localhost/events', { headers: { Authorization: `Bearer ${op2.token}`, 'Last-Event-ID': String(mid) } }));
    assert.equal(res2.status, 200);
    const r2 = new SseReader(res2.body!);
    assert.ok(await r2.read((x) => x.events.at(-1)?.id === all.at(-1)));
    assert.deepEqual(ids(r2), all.filter((x) => x > mid));
    await r2.cancel();
    await restarted.hub.close();

    const hw = Math.max(...(await allSeqs(f.pool)));
    for (const from of [String(hw + 100), 'garbage']) { // newer than the log (another database, a tampered id), malformed
      const again = await w.stream(w.op, from);
      assert.ok(await again.read((x) => x.events.length >= 1));
      assert.deepEqual([again.events[0]?.event, again.events[0]?.id], ['game.snapshot', hw], from);
      await again.cancel();
    }
    const tight = buildAccessApp(f.pool, { hub: { maxReplayScan: 2 } }); // too far back for this hub: a snapshot, not a long replay
    const op3 = tight.account({ ...w.op.user });
    const res3 = await tight.app.handle(new Request('http://localhost/events', { headers: { Authorization: `Bearer ${op3.token}`, 'Last-Event-ID': String(mid) } }));
    const r3 = new SseReader(res3.body!);
    assert.ok(await r3.read((x) => x.events.length >= 1));
    assert.deepEqual([r3.events[0]?.event, r3.events[0]?.id], ['game.snapshot', hw]);
    await r3.cancel();
    await tight.hub.close();
    await s.cancel();
    await w.t.hub.close();
  });

  pgTest('production timings: a replaced or a revoked session ends the stream within 30 s, while ordinary requests keep the cache', async () => {
    const f = await db.fresh();
    const w = await world(f); // the hub's defaults: recheck at least every 20 s, each answered within 5 s
    const op2 = w.t.account({ isMainAdmin: false });
    assert.equal((await w.t.send('POST', '/operators', w.boss, { userId: op2.user.id, pin: PIN })).status, 201);
    for (const o of [w.op, op2]) assert.equal((await w.t.send('GET', '/session', o)).status, 200); // both identities are cached now

    const before = w.t.calls.length;
    const sOp = await w.stream(w.op);
    const s2 = await w.stream(op2);
    const sBoss = await w.stream(w.boss);
    assert.equal(w.t.calls.length - before, 3, 'opening a stream asks the admin API even with a cached identity');

    const t0 = Date.now();
    w.t.replaceSession(w.op); // the admin API now answers 401 "Duplicate session detected"
    w.t.revokeSession(op2); // the admin API now answers 403 "Forbidden"
    const calls = w.t.calls.length;
    assert.equal((await w.t.send('GET', '/session', w.op)).status, 200, 'an ordinary request is still served from the identity cache');
    assert.equal(w.t.calls.length, calls, 'unchanged: no admin API call for an ordinary cached request');

    assert.ok(await sOp.read((x) => x.done, 30_000), 'a replaced session: the stream ends within 30 s');
    assert.ok(await s2.read((x) => x.done, Math.max(1, 30_000 - (Date.now() - t0))), 'a revoked session: the stream ends within 30 s');
    const elapsed = Date.now() - t0;
    assert.ok(elapsed <= 30_000, `both streams ended ${elapsed} ms after the sessions were lost`);
    for (const o of [w.op, op2]) {
      assert.equal((await w.open(o)).status, 401, 'the reconnect is refused');
      assert.equal((await w.t.send('GET', '/session', o)).status, 401, 'the confirmed rejection also cleared the cached success');
    }
    assert.equal(sBoss.done, false, 'the main admin still has access');
    await sBoss.cancel();
    await w.t.hub.close();
  });

  pgTest('a replaced or revoked session is refused at connect even while its identity is cached', async () => {
    const f = await db.fresh();
    const w = await world(f);
    const op2 = w.t.account({ isMainAdmin: false });
    assert.equal((await w.t.send('POST', '/operators', w.boss, { userId: op2.user.id, pin: PIN })).status, 201);
    for (const o of [w.op, op2]) assert.equal((await w.t.send('GET', '/session', o)).status, 200);
    w.t.replaceSession(w.op);
    w.t.revokeSession(op2);
    for (const o of [w.op, op2]) {
      assert.equal((await w.t.send('GET', '/dashboard', o)).status, 200, 'ordinary requests: the cached identity, as before');
      assert.equal((await w.open(o)).status, 401, 'a stream: refused at once');
    }
    assert.equal(w.t.hub.streams, 0);
    await w.t.hub.close();
  });

  pgTest('fast rechecks: allowlist removal and an expired token end the stream; an unreachable admin API fails closed', async () => {
    const f = await db.fresh();
    const w = await world(f, { hub: { reauthMs: 50, reauthTimeoutMs: 2000 } }); // an unanswered check: test/realtime.sseStream.test.ts
    const op2 = w.t.account({ isMainAdmin: false });
    const expMs = Date.now() + 1500;
    const op3 = w.t.account({ isMainAdmin: false }, { expMs });
    for (const o of [op2, op3]) assert.equal((await w.t.send('POST', '/operators', w.boss, { userId: o.user.id, pin: PIN })).status, 201);
    const s2 = await w.stream(op2);
    const s3 = await w.stream(op3);
    const sBoss = await w.stream(w.boss);
    const sOp = await w.stream(w.op);

    assert.equal((await w.t.send('POST', `/operators/${op2.user.id}/remove`, w.boss, { pin: PIN })).status, 200);
    assert.ok(await s2.read((x) => x.done, 3000), 'removed from the allowlist: the stream ends');
    assert.equal((await w.open(op2)).status, 403);

    assert.ok(await s3.read((x) => x.done, 4000), 'an expired token: the stream ends');
    assert.ok(Date.now() >= expMs, 'it ended because the token expired, not earlier');
    assert.equal((await w.open(op3)).status, 401);

    await sBoss.read(() => false, 200);
    assert.equal(sBoss.done, false, 'the main admin still has access');

    w.t.state.down = true; // the admin API cannot confirm anyone: every stream ends (fail closed), reconnects get 503
    assert.ok(await sBoss.read((x) => x.done, 3000));
    assert.ok(await sOp.read((x) => x.done, 3000));
    assert.equal((await w.open(w.boss)).status, 503);
    await w.t.hub.close();
  });

  pgTest('a cross-origin stream from the dashboard origin with Authorization and Last-Event-ID resumes exactly; another origin gets no CORS grant', async () => {
    const f = await db.fresh();
    const w = await world(f);
    const a = await w.round();
    for (const c of [1, 2, 3, 4]) assert.equal((await w.sell(a, c, c)).status, 201);
    const all = (await auditEvents(f.pool)).map(([seq]) => seq);
    const from = all[1]!;
    const cross = (origin: string) => w.t.app.handle(new Request('http://localhost/events', {
      headers: { Origin: origin, Authorization: `Bearer ${w.op.token}`, 'Last-Event-ID': String(from) },
    }));

    const res = await cross(ORIGIN);
    assert.equal(res.status, 200);
    assert.equal(res.headers.get('access-control-allow-origin'), ORIGIN);
    assert.match(res.headers.get('content-type') ?? '', /^text\/event-stream/);
    const s = new SseReader(res.body!);
    assert.ok(await s.read((x) => x.events.at(-1)?.id === all.at(-1)));
    assert.deepEqual(ids(s), all.filter((x) => x > from), 'the Last-Event-ID header was honoured');
    await s.cancel();

    // CORS is enforced by the browser: the server still authenticates and answers, but without a grant no browser page on that
    // origin may read the stream.
    const evil = await cross('http://evil.example');
    assert.equal(evil.headers.get('access-control-allow-origin'), null);
    await evil.body?.cancel();
    await w.t.hub.close();
  });

  pgTest('authentication first, then no query or body; the stream limit; the closed write gate; shutdown', async () => {
    const f = await db.fresh();
    const writes = { open: true };
    const w = await world(f, { writes, hub: { maxStreams: 2 } });
    assert.equal((await w.open(null, undefined, '/events?token=x')).status, 401, 'no session: 401 before anything else');
    const q = await w.open(w.op, undefined, '/events?lastEventId=3');
    assert.equal(q.status, 400);
    assert.equal(((await q.json()) as { code: string }).code, 'invalid_parameter');

    const s1 = await w.stream();
    writes.open = false; // a lost instance lock: writes stop, reading goes on
    const s2 = await w.stream();
    assert.ok(await s2.read((x) => x.events.length === 1));
    const limited = await w.open();
    assert.equal(limited.status, 503);
    assert.equal(limited.headers.get('retry-after'), '5');
    assert.equal(((await limited.json()) as { code: string }).code, 'stream_limit');
    assert.equal((await w.t.send('POST', '/rounds', w.op, { drawMode: 'auto' })).status, 503);

    await w.t.hub.close();
    assert.ok(await s1.read((x) => x.done));
    assert.ok(await s2.read((x) => x.done));
    const stopped = await w.open();
    assert.equal(stopped.status, 503);
    assert.equal(((await stopped.json()) as { code: string }).code, 'stopping');
  });
});
