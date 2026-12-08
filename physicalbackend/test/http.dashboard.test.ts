// Stage 4J without a database: the overview response object, that the whole overview is read through one read snapshot (and never
// through the pool directly), and the route through the full app for session failures and a database that cannot answer. The
// PostgreSQL side is test/pg.http.dashboard.test.ts.
import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import type { SqlPool, SqlQueryable } from '../src/db/pgTypes.ts';
import { assertSnapshotStatement } from '../src/db/readSnapshot.ts';
import { overviewDto } from '../src/routes/dashboard.ts';
import { DashboardService, type DashboardOverview } from '../src/services/dashboardService.ts';
import { DASHBOARD_ROUTES, buildAccessApp } from './helpers/httpAccess.ts';

const TOP = ['generatedAt', 'day', 'cartelas', 'liveRound', 'today'];
const LIVE = ['round', 'drawCount', 'remaining', 'lastDraw', 'saleCount', 'playerCount', 'poolSantim'];
const TODAY = ['roundsCreated', 'roundsStarted', 'roundsCancelled', 'saleCount', 'salesSantim', 'cancelledSaleCount', 'cancelledSalesSantim'];
const ROUND_FIELDS = ['id', 'roundNumber', 'state', 'drawMode', 'priceSantim', 'winnersBp', 'operatorBp', 'playerLimit', 'orderCommitment',
  'createdAt', 'createdBy', 'startedAt', 'endedAt', 'cancelReason', 'version', 'deckId']; // deckId: P5-B1
const DRAW_FIELDS = ['sequence', 'ball', 'source', 'drawnBy', 'drawnAt'];

function failingPool(err: () => unknown): SqlPool & { calls: number } {
  const p = {
    calls: 0,
    async query() {
      p.calls += 1;
      throw err();
    },
    async connect(): Promise<never> {
      p.calls += 1;
      throw err();
    },
    async end() {},
  };
  return p as SqlPool & { calls: number };
}
const unavailable = () => Object.assign(new Error('terminating connection due to administrator command'), {
  code: '57P01', severity: 'FATAL', detail: 'Key (player_label)=(Abebe 0911223344)', query: 'SELECT order_salt FROM physical_rounds',
});

const ROUND_ROW = {
  id: 'r-1', round_number: '3', state: 'drawing', draw_mode: 'auto', price_santim: 1000, winners_bp: 8500, operator_bp: 1500, player_limit: 20,
  order_commitment: 'a'.repeat(64), created_at: new Date('2026-11-18T08:00:00Z'), created_by: 'op-1', started_at: new Date('2026-11-18T08:05:00Z'),
  ended_at: null, cancel_reason: null, version: 2, deck_id: 1,
};
const DRAW_ROW = { id: 'd-1', round_id: 'r-1', seq: 1, ball: 42, source: 'server', drawn_by: 'op-2', drawn_at: new Date('2026-11-18T08:06:00Z') };

// A snapshot handle that answers every statement the overview sends, and records them.
function recordingSnapshot() {
  const sent: string[] = [];
  const q: SqlQueryable = {
    query: async (text: string) => {
      sent.push(text);
      assertSnapshotStatement(text);
      if (/FROM physical_active_deck/.test(text)) return { rows: [{ deck_id: 1 }] } as never; // P5-B1: the active deck, no lock
      if (/FROM physical_deck_cartelas WHERE deck_id = \$1/.test(text)) return { rows: [{ n: 12 }] } as never; // registered in it
      if (/FROM physical_rounds$/m.test(text) && /FILTER/.test(text)) return { rows: [{ created: 1, started: 1, cancelled: 0 }] } as never;
      if (/JOIN physical_rounds/.test(text)) return { rows: [{ sales: 2, santim: '2000', cancelled_sales: 0, cancelled_santim: '0' }] } as never;
      if (/FROM physical_rounds WHERE state/.test(text)) return { rows: [ROUND_ROW] } as never;
      if (/FROM physical_draws/.test(text)) return { rows: [DRAW_ROW] } as never;
      if (/count\(DISTINCT player_key\)/.test(text)) return { rows: [{ n: 1 }] } as never;
      if (/sum\(price_santim\)/.test(text)) return { rows: [{ n: '2000' }] } as never;
      if (/count\(\*\)::int AS n FROM physical_sales/.test(text)) return { rows: [{ n: 2 }] } as never;
      throw new Error(`unexpected statement: ${text}`);
    },
  } as SqlQueryable;
  let snapshots = 0;
  const snapshot = async <T>(_pool: SqlPool, fn: (q: SqlQueryable) => Promise<T>): Promise<T> => {
    snapshots += 1;
    return fn(q);
  };
  return { sent, snapshot, count: () => snapshots };
}

describe('dashboard overview: one snapshot, named fields only', () => {
  test('every read of one overview goes through ONE read snapshot; the pool itself is never queried; every statement is a snapshot SELECT', async () => {
    const pool = failingPool(() => new Error('the pool must not be used directly'));
    const rec = recordingSnapshot();
    const svc = new DashboardService({ pool, now: () => Date.parse('2026-11-18T09:00:00Z'), snapshot: rec.snapshot });
    const o = await svc.overview();
    assert.equal(rec.count(), 1);
    assert.equal(pool.calls, 0);
    assert.ok(rec.sent.length >= 7, rec.sent.join('\n'));
    for (const s of rec.sent) assert.doesNotMatch(s, /FOR UPDATE|FOR SHARE|INSERT|UPDATE |DELETE|ball_order|order_salt|player_label/i, s);
    assert.equal(o.day.date, '2026-11-18');
    assert.equal(o.liveRound?.remaining, 74);
    assert.equal(o.liveRound?.poolSantim, 2000);
    assert.equal(o.today.salesSantim, 2000);
  });

  test('overviewDto: exact field lists at every level; hidden fields on the views are never copied', async () => {
    const rec = recordingSnapshot();
    const o = await new DashboardService({ pool: failingPool(() => new Error('x')), now: () => Date.parse('2026-11-18T09:00:00Z'), snapshot: rec.snapshot }).overview();
    const leaky: DashboardOverview = {
      ...o,
      liveRound: { ...o.liveRound!, round: { ...o.liveRound!.round, ballOrder: [17, 4], orderSalt: 'c2VjcmV0' } as never, playerLabels: ['Abebe'] } as never,
      today: { ...o.today, players: ['Abebe 0911223344'] } as never,
    };
    const dto = overviewDto(leaky);
    assert.deepEqual(Object.keys(dto), TOP);
    assert.deepEqual(Object.keys(dto.day), ['date', 'timeZone', 'from', 'to']);
    assert.deepEqual(Object.keys(dto.cartelas), ['registered', 'max']);
    assert.deepEqual(Object.keys(dto.liveRound!), LIVE);
    assert.deepEqual(Object.keys(dto.liveRound!.round), ROUND_FIELDS);
    assert.deepEqual(Object.keys(dto.liveRound!.lastDraw!), DRAW_FIELDS);
    assert.deepEqual(Object.keys(dto.today), TODAY);
    assert.doesNotMatch(JSON.stringify(dto), /ballOrder|orderSalt|c2VjcmV0|Abebe|0911223344|playerLabel|playerKey/);
    assert.equal(overviewDto({ ...o, liveRound: null }).liveRound, null);
  });
});

describe('dashboard route through the full app, no database', () => {
  test('without a session: 401, and the database is never touched', async () => {
    const pool = failingPool(unavailable);
    const t = buildAccessApp(pool);
    for (const [m, p] of DASHBOARD_ROUTES) {
      assert.equal((await t.send(m, p, null)).status, 401);
      assert.equal((await t.send(m, p, 'not-a-jwt')).status, 401);
      assert.equal((await t.send(m, `${p}?date=2026-11-01`, null)).status, 401, 'parameters are not looked at before authentication');
    }
    assert.equal(pool.calls, 0);
  });

  test('database down: 503 database_unavailable with a constant body; nothing hidden leaks', async () => {
    const pool = failingPool(unavailable);
    const t = buildAccessApp(pool);
    const op = t.account({ isMainAdmin: false });
    const r = await t.send('GET', '/dashboard', op);
    assert.equal(r.status, 503);
    assert.deepEqual(r.json, { error: 'Database unavailable', code: 'database_unavailable' });
    assert.equal(r.headers.get('retry-after'), '5');
    for (const text of [...t.responses, ...t.logs]) assert.doesNotMatch(text, /Abebe|0911223344|salt|player_label|SELECT/, text);
  });

  test('no other dashboard paths or methods: 404, database never touched', async () => {
    const pool = failingPool(unavailable);
    const t = buildAccessApp(pool);
    const boss = t.account({ isMainAdmin: true });
    for (const [m, p] of [['POST', '/dashboard'], ['GET', '/dashboard/2026-11-01'], ['GET', '/dashboard/today'], ['GET', '/dashboard/players'], ['DELETE', '/dashboard']] as const) {
      assert.equal((await t.send(m, p, boss)).status, 404, `${m} ${p}`);
    }
    assert.equal(pool.calls, 0);
  });
});
