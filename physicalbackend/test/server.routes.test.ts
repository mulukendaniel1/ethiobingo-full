// Stage 4G Checkpoint D: what the composed server exposes. The routes are the approved base (health, identity), dashboard access
// routes, (Stage 4H) round and draw routes, (Stage 4I) cartela and sale routes, (Stage 4J) the read-only dashboard overview and
// (Stage 4K-a) the read-only operator event stream and (Stage 4K-b) the read-only TV display stream only. RoundService.recoverPause (crash recovery),
// declareWin and settle are not reachable over HTTP, nothing reveals the ball order or salt, there are no void, refund or payout routes
// and no player key leaves the server, and the only TV route is GET /tv/events (no pairing, device, token or display management
// routes: the TV is an extended screen of the operator's laptop). Source rules: only
// src/server.ts composes the routes, and a running server never uses the in-memory PIN attempt limiter.
// P5-E: the one added route is POST /rounds/:roundId/auto/heartbeat; no route reaches RoundService.pauseAuto, and pg.uow is used
// only by the scheduler's own RoundService (its pauses).
// B2 (subscriptions): the one added route is PATCH /subscriptions/gate (subscription.gate.change).
// B3: the one added route is POST /logout. Source rules: withSession wraps exactly the non-GET routes and is the only caller of
// sessionContext.run; every HTTP service writes through the HTTP unit of work and boot and recovery never do; only the logout handler
// maps the revoked reason and asks for the exclusive fence; the revocation lookup is wired into the production authenticator and
// runs before the cache and the merge.
// B3b: the added routes are POST /auth/login, GET /auth/session and POST /auth/password. POST /auth/login is the one non-GET route
// outside withSession (it has no token yet and writes through its own unit of work); withSession tells the two token kinds apart;
// the account service is the second user of the exclusive fence, the account routes the fifth caller of guardRequest, and the
// combined authenticator (src/auth/localSession.ts) the third caller of authenticate.
import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { PostgresRuntime } from '../src/db/bootPostgres.ts';
import type { SqlPool } from '../src/db/pgTypes.ts';
import { UnitOfWork } from '../src/db/unitOfWork.ts';
import { AuditLog } from '../src/lib/audit.ts';
import { PhysicalRedis } from '../src/lib/redis.ts';
import { composeApp } from '../src/server.ts';
import { ACCESS_ROUTES, ACCOUNT_ADMIN_ROUTES, ACCOUNT_ROUTES, CARTELA_ROUTES, CLAIM_ROUTES, DASHBOARD_ROUTES, DECK_ROUTES, EVENT_ROUTES, LOGOUT_ROUTES, MY_SUBSCRIPTION_ROUTES, PATTERN_ROUTES, ROUND_ROUTES, SUBSCRIPTION_ROUTES, TV_ROUTES, testConfig } from './helpers/httpAccess.ts';
import { MemoryRedis } from './helpers/memoryRedis.ts';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const SRC = join(ROOT, 'src');

const touched: string[] = [];
const pool: SqlPool = {
  query: async (t) => (touched.push(t), Promise.reject(new Error('no database in this test'))),
  connect: async () => (touched.push('connect'), Promise.reject(new Error('no database in this test'))),
  end: async () => {},
};

function app() {
  const secret = 'x'.repeat(48);
  const pg = {
    pool,
    audit: new AuditLog({ readFrom: async () => [], head: async () => null, append: async () => undefined } as never, secret),
    uow: new UnitOfWork({ pool, auditSecret: secret }),
  } as unknown as PostgresRuntime;
  const auth = { authenticate: async () => ({ ok: false as const, kind: 'unauthenticated' as const, reason: 'missing_token' as never }) };
  return composeApp(testConfig(), pg, auth, new PhysicalRedis(new MemoryRedis()));
}

const routeList = () => app().routes.map((r) => `${r.method} ${r.path}`).sort();
// The one approved TV route (Stage 4K-b). Every other path naming the TV or a display stays banned.
const TV_ROUTE = 'GET /tv/events';
const WIN_ROUTES: readonly string[] = ['GET /rounds/:roundId/win', 'POST /rounds/:roundId/win/confirm', 'POST /rounds/:roundId/win/reject']; // W2
// P5-H: the money routes (main admin only): payouts and refunds paid, the close, the round's payments and the Money tab.
const PAYMENT_ROUTES: readonly string[] = ['GET /money', 'GET /rounds/:roundId/payments', 'POST /payouts/:payoutId/paid', 'POST /refunds/:refundId/paid', 'POST /rounds/:roundId/close'];
// P5-J (owner decision D4): the ended-round ball-order reveal and the integrity checks. Both are reads.
const HISTORY_ROUTES: readonly string[] = ['GET /rounds/:roundId/reveal', 'GET /integrity'];
const WIN_CHECK_ROUTE = 'GET /rounds/:roundId/win-check'; // WIN CHECK (owner approval 2026-12-09)

function sourceFiles(dir: string): string[] {
  return readdirSync(dir).flatMap((n) => {
    const p = join(dir, n);
    return statSync(p).isDirectory() ? sourceFiles(p) : p.endsWith('.ts') ? [p] : [];
  });
}
const rel = (p: string) => relative(ROOT, p).split(sep).join('/');
// Code only: line comments and block comments removed, so a comment that names a function is not counted as a use.
const code = (p: string) => readFileSync(p, 'utf8').replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:])\/\/.*$/gm, '$1');

describe('the composed server: routes', () => {
  test('exactly the base routes, the approved access routes, the Stage 4H round, Stage 4I cartela, Stage 4J dashboard, Stage 4K-a event, Stage 4K-b TV and B3 logout routes, nothing else', () => {
    // OPTIONS / and OPTIONS /* are the CORS preflight handlers of src/app.ts.
    const expected = ['GET /health', 'GET /auth/me', 'OPTIONS /', 'OPTIONS /*', ...ACCESS_ROUTES.map(([m, p]) => `${m} ${p.replace('/op-1/', '/:userId/').replace('/auto_draw_interval_ms', '/:key')}`)];
    const rounds = [
      'GET /rounds', 'GET /rounds/live', 'GET /rounds/:roundId', 'POST /rounds', 'POST /rounds/:roundId/start', 'POST /rounds/:roundId/pause',
      'POST /rounds/:roundId/resume', 'POST /rounds/:roundId/cancel', 'GET /rounds/:roundId/draws', 'POST /rounds/:roundId/draws',
      'POST /rounds/:roundId/draws/keyed', 'POST /rounds/:roundId/auto/heartbeat', // P5-E
    ];
    assert.deepEqual(ROUND_ROUTES.map(([m, p]) => `${m} ${p.replace('/r-1', '/:roundId')}`).sort(), [...rounds].sort(), 'the test helper lists the same 12 round routes');
    const cartelas = ['GET /cartelas', 'GET /cartelas/:cartela', 'POST /cartelas', 'GET /rounds/:roundId/sales', 'POST /rounds/:roundId/sales'];
    assert.deepEqual(CARTELA_ROUTES.map(([m, p]) => `${m} ${p.replace('/r-1', '/:roundId').replace('/cartelas/7', '/cartelas/:cartela')}`).sort(), [...cartelas].sort(),
      'the test helper lists the same 5 cartela routes');
    const decks = ['GET /decks', 'GET /decks/:deckId/cards', 'POST /decks', 'POST /decks/:deckId/activate']; // P5-B1
    assert.deepEqual(DECK_ROUTES.map(([m, p]) => `${m} ${p.replace('/decks/1/', '/decks/:deckId/')}`).sort(), [...decks].sort(), 'the test helper lists the same 4 deck routes');
    const patterns = ['GET /patterns', 'GET /rounds/:roundId/patterns', 'POST /rounds/:roundId/patterns']; // P5-C
    assert.deepEqual(PATTERN_ROUTES.map(([m, p]) => `${m} ${p.replace('/r-1/', '/:roundId/')}`).sort(), [...patterns].sort(), 'the test helper lists the same 3 pattern routes');
    const subscriptions = [
      'GET /subscriptions', 'GET /subscriptions/history', 'PATCH /subscriptions/plans/:planCode', 'PATCH /subscriptions/gate', 'POST /subscriptions/payments/:paymentId/approve',
      'POST /subscriptions/payments/:paymentId/reject', 'POST /subscriptions/operators/:userId/suspend', 'POST /subscriptions/operators/:userId/reinstate',
    ];
    assert.deepEqual(SUBSCRIPTION_ROUTES.map(([m, p]) => `${m} ${p.replace('/plans/7d', '/plans/:planCode').replace('/pay-1/', '/:paymentId/').replace('/op-1/', '/:userId/')}`).sort(), [...subscriptions].sort(),
      'the test helper lists the same 7 subscription routes');
    const mySubscription = ['GET /subscriptions/mine', 'POST /subscriptions/payments']; // the operator's own (subscription.pay)
    assert.deepEqual(MY_SUBSCRIPTION_ROUTES.map(([m, p]) => `${m} ${p}`).sort(), [...mySubscription].sort(), 'the test helper lists the same 2 operator subscription routes');
    const claims = ['GET /rounds/:roundId/claims', 'POST /rounds/:roundId/claims', 'GET /rounds/:roundId/win-check']; // W1d check, W1e board, WIN CHECK
    assert.deepEqual(CLAIM_ROUTES.map(([m, p]) => `${m} ${p.replace('/r-1/', '/:roundId/')}`), claims, 'the test helper lists the same claim routes');
    const dashboard = ['GET /dashboard'];
    assert.deepEqual(DASHBOARD_ROUTES.map(([m, p]) => `${m} ${p}`), dashboard, 'the test helper lists the same dashboard route');
    const events = ['GET /events'];
    assert.deepEqual(EVENT_ROUTES.map(([m, p]) => `${m} ${p}`), events, 'the test helper lists the same event route');
    const tv = [TV_ROUTE];
    assert.deepEqual(TV_ROUTES.map(([m, p]) => `${m} ${p}`), tv, 'the test helper lists the same TV route');
    const logout = ['POST /logout'];
    assert.deepEqual(LOGOUT_ROUTES.map(([m, p]) => `${m} ${p}`), logout, 'the test helper lists the same logout route');
    const accounts = ['POST /auth/login', 'GET /auth/session', 'POST /auth/password'];
    assert.deepEqual(ACCOUNT_ROUTES.map(([m, p]) => `${m} ${p}`), accounts, 'the test helper lists the same 3 account routes');
    const accountAdmin = ['GET /operators/accounts', 'POST /operators/accounts', 'POST /operators/:userId/password-reset']; // B3c, B3d (the list)
    assert.deepEqual(ACCOUNT_ADMIN_ROUTES.map(([m, p]) => `${m} ${p.replace('/pa_aaaaaaaaaaaaaaaaaaaaaaaaaa/', '/:userId/')}`), accountAdmin, 'the test helper lists the same 3 account admin routes');
    assert.deepEqual(routeList(), [...new Set([...expected, ...rounds, ...cartelas, ...decks, ...patterns, ...claims, ...WIN_ROUTES, ...PAYMENT_ROUTES, ...HISTORY_ROUTES, ...subscriptions, ...mySubscription, ...dashboard, ...events, ...tv, ...logout, ...accounts, ...accountAdmin])].sort());
  });

  test('no route for recovery, settlement, the TV display, the ball order, salt or transitions, or voids, refunds or payouts; W2 adds only the win decision', () => {
    const banned = /recover|win|settle|display|tv\b|reveal|order|salt|transition|ball|void|refund|payout|player/i;
    for (const r of routeList()) {
      if (r === TV_ROUTE) continue; // the approved exception, checked below
      if (WIN_ROUTES.includes(r)) continue; // W2: the main admin's confirm and reject, and the decision view
      if (PAYMENT_ROUTES.includes(r)) continue; // P5-H: checked below
      if (HISTORY_ROUTES.includes(r)) continue; // P5-J: checked below
      if (r === WIN_CHECK_ROUTE) continue; // WIN CHECK (owner approval 2026-12-09): checked below
      assert.doesNotMatch(r, banned, r);
    }
    assert.deepEqual(routeList().filter((r) => /win/i.test(r)), [...WIN_ROUTES, WIN_CHECK_ROUTE].sort()); // nothing else names a win
    // WIN CHECK: a GET (a read under claim.check), and apart from /win-check it names nothing banned.
    assert.match(WIN_CHECK_ROUTE, /^GET /);
    assert.doesNotMatch(WIN_CHECK_ROUTE.replace('/win-check', ''), banned);
    for (const r of WIN_ROUTES) assert.doesNotMatch(r.replace('/win', ''), banned, r);
    // P5-H: only these name a payout or a refund, and none names settle, a void or a transition.
    assert.deepEqual(routeList().filter((r) => /payout|refund/i.test(r)), ['POST /payouts/:payoutId/paid', 'POST /refunds/:refundId/paid']);
    for (const r of PAYMENT_ROUTES) assert.doesNotMatch(r.replace(/(payouts\/:payoutId|refunds\/:refundId)/, 'x/:id'), banned, r);
    // P5-J: only the reveal names the ball order, it is a GET, and apart from /reveal it names nothing banned.
    assert.deepEqual(routeList().filter((r) => /reveal|order|salt|ball/i.test(r)), ['GET /rounds/:roundId/reveal']);
    for (const r of HISTORY_ROUTES) assert.doesNotMatch(r.replace('/reveal', ''), banned, r);
    // The TV route: GET only, and apart from its approved /tv prefix it names nothing banned either.
    assert.deepEqual(routeList().filter((r) => /\btv\b/i.test(r)), [TV_ROUTE]);
    assert.doesNotMatch(TV_ROUTE.replace(/^GET \/tv\//, 'GET /'), banned);
  });

  test('requests to recovery, winner, settlement, reveal, order, salt, transition and display paths are not found, and never reach the database', async () => {
    const a = app();
    for (const [m, p] of [
      ['POST', '/rounds/r-1/recover'], ['POST', '/recover'], ['POST', '/rounds/r-1/recover-pause'], ['POST', '/rounds/r-1/recoverPause'],
      ['POST', '/admin/recovery'], ['POST', '/rounds/r-1/declare-win'], ['POST', '/rounds/r-1/declare_win'], ['POST', '/rounds/r-1/declareWin'],
      ['POST', '/rounds/r-1/win/settle'], ['POST', '/rounds/r-1/settle'], ['POST', '/rounds/r-1/settlement'], ['POST', '/rounds/r-1/reveal'], // P5-J: only GET /rounds/:id/reveal exists
      ['GET', '/rounds/r-1/order'], ['GET', '/rounds/r-1/ball-order'], ['GET', '/rounds/r-1/salt'], ['GET', '/rounds/r-1/commitment/private'],
      ['GET', '/rounds/r-1/transitions'], ['GET', '/rounds/r-1/history'], ['DELETE', '/rounds/r-1'], ['PATCH', '/rounds/r-1'],
      ['PUT', '/rounds/r-1/draws'], ['DELETE', '/rounds/r-1/draws'], ['GET', '/display/r-1'], ['GET', '/tv'], ['GET', '/tv/r-1'],
      ['POST', '/rounds/r-1/sales/s-1/void'], ['DELETE', '/rounds/r-1/sales/s-1'], ['POST', '/rounds/r-1/refunds'], ['POST', '/rounds/r-1/payouts'],
      ['DELETE', '/cartelas/7'], ['GET', '/rounds/r-1/players'],
      // Stage 4K-b: the TV display is read only and has no pairing, token or display management of its own.
      ['POST', '/tv/events'], ['PATCH', '/tv/events'], ['PUT', '/tv/events'], ['DELETE', '/tv/events'], ['GET', '/tv/'], ['GET', '/tv/events/1'],
      ['POST', '/tv/pairings'], ['POST', '/tv/pairings/approve'], ['POST', '/tv/token'], ['GET', '/tv/displays'], ['POST', '/tv/displays/t-1/revoke'],
      ['POST', '/tv/displays/revoke-all'], ['GET', '/tv/snapshot'], ['GET', '/display'],
    ] as const) {
      const res = await a.handle(new Request(`http://localhost${p}`, m === 'GET' ? {} : { method: m, headers: { 'content-type': 'application/json' }, body: '{}' }));
      assert.equal(res.status, 404, `${m} ${p}`);
    }
    assert.deepEqual(touched, []);
  });
});

describe('the composed server: source rules', () => {
  const files = sourceFiles(SRC);

  test('recoverPause is called only by the recovery service (and defined in the round service)', () => {
    const users = files.filter((f) => /\brecoverPause\b/.test(code(f))).map(rel).sort();
    assert.deepEqual(users, ['src/services/recoveryService.ts', 'src/services/roundService.ts']);
  });

  test('no HTTP module imports the recovery service', () => {
    for (const f of files.filter((p) => rel(p).startsWith('src/http/') || rel(p).startsWith('src/routes/') || rel(p) === 'src/app.ts' || rel(p) === 'src/server.ts')) {
      assert.doesNotMatch(code(f), /recoveryService/, rel(f));
    }
  });

  test('no HTTP module calls recoverPause, declareWin or settle (Stage 4H routes only start, pause, resume and cancel)', () => {
    for (const f of files.filter((p) => rel(p).startsWith('src/http/') || rel(p).startsWith('src/routes/') || rel(p) === 'src/app.ts' || rel(p) === 'src/server.ts')) {
      assert.doesNotMatch(code(f), /\brecoverPause\b|\bdeclareWin\b|\bsettle\b|declare_win/, rel(f));
    }
  });

  test('P5-E: no route reaches pauseAuto; only the scheduler calls it, and the round routes reach the scheduler only by arm, disarm and status', () => {
    assert.deepEqual(files.filter((f) => /\bpauseAuto\b/.test(code(f))).map(rel).sort(), ['src/services/autoDrawScheduler.ts', 'src/services/roundService.ts']);
    for (const f of files.filter((p) => rel(p).startsWith('src/http/') || rel(p).startsWith('src/routes/') || rel(p) === 'src/app.ts')) {
      assert.doesNotMatch(code(f), /\bpauseAuto\b|fencedDrawer|new AutoDrawScheduler|scheduler\.stop/, rel(f));
    }
    const rounds = code(join(SRC, 'routes', 'rounds.ts'));
    assert.deepEqual([...new Set([...rounds.matchAll(/scheduler\.(\w+)\(/g)].map((m) => m[1]))].sort(), ['arm', 'disarm', 'status']);
    assert.deepEqual([...new Set([...rounds.matchAll(/heartbeats\.(\w+)\(/g)].map((m) => m[1]))].sort(), ['record', 'touch']);
    assert.deepEqual(files.filter((f) => /new AutoDrawScheduler\(/.test(code(f))).map(rel), ['src/server.ts']);
  });

  test('only src/server.ts mounts the access routes and the round routes, and src/index.ts only starts the server', () => {
    const mounting = files.filter((f) => /\baccessRoutes\(/.test(code(f))).map(rel);
    assert.deepEqual(mounting.filter((f) => f !== 'src/http/accessRoutes.ts'), ['src/server.ts']);
    const mountingRounds = files.filter((f) => /\broundRoutes\(/.test(code(f))).map(rel);
    assert.deepEqual(mountingRounds.filter((f) => f !== 'src/http/roundRoutes.ts'), ['src/server.ts']);
    const mountingCartelas = files.filter((f) => /\bcartelaRoutes\(/.test(code(f))).map(rel);
    assert.deepEqual(mountingCartelas.filter((f) => f !== 'src/http/cartelaRoutes.ts'), ['src/server.ts']);
    const mountingDashboard = files.filter((f) => /\bdashboardRoutes\(/.test(code(f))).map(rel);
    assert.deepEqual(mountingDashboard.filter((f) => f !== 'src/http/dashboardRoutes.ts'), ['src/server.ts']);
    for (const name of ['eventRoutes', 'wakeOnWrites', 'tvRoutes']) {
      const mountingEvents = files.filter((f) => new RegExp(`\\b${name}\\(`).test(code(f))).map(rel);
      assert.deepEqual(mountingEvents.filter((f) => f !== 'src/http/eventRoutes.ts' && f !== 'src/http/tvRoutes.ts'), ['src/server.ts'], name);
    }
    const index = code(join(SRC, 'index.ts'));
    assert.match(index, /startServer\(/);
    assert.doesNotMatch(index, /bootPostgres|new Redis|createApp|accessRoutes|roundRoutes|cartelaRoutes|dashboardRoutes|eventRoutes|tvRoutes|EventHub|listen\(/);
  });

  test('the dashboard overview is read only (Stage 4J): it reads through readSnapshot and never takes a UnitOfWork or a row lock', () => {
    const svc = code(join(SRC, 'services', 'dashboardService.ts'));
    assert.match(svc, /\breadSnapshot\b/);
    for (const f of ['services/dashboardService.ts', 'db/dashboardReader.ts', 'routes/dashboard.ts', 'http/dashboardRoutes.ts']) {
      const c = code(join(SRC, f));
      assert.doesNotMatch(c, /UnitOfWork|\buow\b|\.run\(|lockById|FOR UPDATE|FOR SHARE|INSERT|UPDATE\s|DELETE|audit\.append/, f);
      assert.doesNotMatch(c, /ball_order|order_salt|player_label|player_key|playerLabel|playerKey/, f);
    }
  });

  test('the live events are read only (Stage 4K-a): read snapshots, no UnitOfWork, no write SQL, no private column', () => {
    assert.match(code(join(SRC, 'db', 'eventReader.ts')), /\breadSnapshot\b/);
    const all = ['realtime/auditEvents.ts', 'realtime/hub.ts', 'realtime/sseStream.ts', 'db/eventReader.ts', 'routes/events.ts', 'http/eventRoutes.ts',
      'routes/tv.ts', 'http/tvRoutes.ts'];
    // Plan v4 (owner decision 2026-12-09): the operator stream's win.determined names each winning sale's label (playerLabels). Only
    // eventReader.ts reads it (one SQL column, with the confirmed wins) and only auditEvents.ts passes it on; the TV files never do.
    const reader = code(join(SRC, 'db', 'eventReader.ts'));
    assert.equal((reader.match(/player_label/g) ?? []).length, 1, 'one read of the sale label');
    assert.match(reader, /s\.player_label AS label FROM physical_wins w JOIN physical_sales s ON s\.id = w\.sale_id/);
    const approved = (f: string, c: string) => (f === 'db/eventReader.ts' ? c.replace('s.player_label AS label', '').replace(/\bplayerLabel\b/g, '')
      : f === 'realtime/auditEvents.ts' ? c.replace(/\bplayerLabels?\b/g, '') : c);
    for (const f of all) {
      const c = approved(f, code(join(SRC, f)));
      assert.doesNotMatch(c, /UnitOfWork|\buow\b|\.run\(|lockById|FOR UPDATE|FOR SHARE|audit\.append|pool\.connect|BEGIN/, f);
      assert.doesNotMatch(c, /ball_order|order_salt|order_commitment|orderCommitment|ballOrder|player_label|player_key|playerLabel|playerKey|price|actor_?[iI]d|prev_?[hH]ash|\bhash\b/, f);
    }
    // SQL writes. The wake-up in src/http/eventRoutes.ts names HTTP methods (POST, DELETE), not SQL, so it is checked above only.
    for (const f of all.filter((x) => x !== 'http/eventRoutes.ts')) assert.doesNotMatch(code(join(SRC, f)), /INSERT|UPDATE\s|DELETE|TRUNCATE/, f);
  });

  test('the TV stream (Stage 4K-b): operator stream access, the TV audience and projectForTv; no TV credential of its own', () => {
    const route = code(join(SRC, 'routes', 'tv.ts'));
    assert.match(route, /\bstreamAccess\(deps, request\)/);
    assert.match(route, /audience: 'tv', project: projectForTv/);
    for (const f of ['routes/tv.ts', 'http/tvRoutes.ts']) {
      const c = code(join(SRC, f));
      assert.doesNotMatch(c, /\.post\(|\.patch\(|\.put\(|\.delete\(|PhysicalRedis|redis|pairing|deviceCode|userCode|tv_|createHash|randomBytes/i, f);
    }
    assert.match(code(join(SRC, 'http', 'tvRoutes.ts')), /\.get\('\/tv\/events'/);
  });

  test('no HTTP module reads the player key (Stage 4I): it never leaves the services and repositories', () => {
    for (const f of files.filter((p) => rel(p).startsWith('src/http/') || rel(p).startsWith('src/routes/') || rel(p) === 'src/app.ts' || rel(p) === 'src/server.ts')) {
      assert.doesNotMatch(code(f), /playerKey|player_key/, rel(f));
    }
  });

  test('B3 L7: withSession wraps every non-GET route of src/http/ and no GET route; only withSession calls sessionContext.run', () => {
    const httpRoutes = files.filter((f) => /^src\/http\/\w+Routes\.ts$/.test(rel(f)));
    let wrapped = 0;
    for (const f of httpRoutes) {
      for (const line of code(f).split('\n')) {
        if (/\.(post|patch|put|delete)\('/.test(line) && !/\.post\('\/auth\/login'/.test(line)) {
          assert.match(line, /=> withSession\(request, \(\) => /, `${rel(f)}: ${line.trim()}`);
          wrapped++;
        }
        if (/\.get\('/.test(line)) assert.doesNotMatch(line, /withSession/, `${rel(f)}: ${line.trim()}`);
      }
    }
    assert.equal(wrapped, 36, '6 access, 8 round and draw (the P5-E heartbeat included), 2 cartela and sale, 2 deck routes, 1 pattern route (P5-C), 1 claim route (W1d), 2 win decision routes (W2), 3 money routes (P5-H), 7 subscription routes (6 of the main admin with the B2 gate, the payment request of an operator), POST /logout, (B3b) POST /auth/password and (B3c) the account creation and password reset of the main admin');
    const loginLine = code(join(SRC, 'http', 'accountRoutes.ts')).split('\n').find((l) => /\.post\('\/auth\/login'/.test(l));
    assert.ok(loginLine !== undefined && !/withSession/.test(loginLine), 'B3b: sign-in has no token: no session context');
    const users = files.filter((f) => /\bwithSession\(/.test(code(f))).map(rel).sort();
    assert.deepEqual(users, ['src/http/accessRoutes.ts', 'src/http/accountAdminRoutes.ts', 'src/http/accountRoutes.ts', 'src/http/cartelaRoutes.ts', 'src/http/claimRoutes.ts', 'src/http/deckRoutes.ts', 'src/http/logoutRoutes.ts', 'src/http/patternRoutes.ts', 'src/http/paymentRoutes.ts', 'src/http/roundRoutes.ts', 'src/http/subscriptionRoutes.ts', 'src/http/winRoutes.ts']);
    assert.deepEqual(files.filter((f) => /sessionContext\.run\(/.test(code(f))).map(rel), ['src/http/logoutRoutes.ts']);
    for (const f of files) assert.doesNotMatch(code(f), /import\s*\{[^}]*\brun\b[^}]*\}\s*from\s*'[^']*sessionContext\.ts'/, rel(f));
    assert.match(code(join(SRC, 'http', 'logoutRoutes.ts')), /export function withSession<T>\(request: Request, fn: \(\) => T, opts: \{ readonly logout\?: boolean \} = \{\}\): T \{\s*const parsed = parseAnyBearerHeader\(request\.headers\.get\('authorization'\)\);/);
    // B3b corrections: only POST /logout runs in the logout-only context (the session must be open, nothing else is checked).
    assert.deepEqual(files.filter((f) => /\{ logout: true \}/.test(code(f))).map(rel), ['src/http/logoutRoutes.ts']);
  });

  test('B3 L7: every HTTP service writes through the HTTP unit of work (requireSession); boot and recovery keep their own', () => {
    const server = code(join(SRC, 'server.ts'));
    assert.match(server, /const uow = new UnitOfWork\(\{ pool: pg\.pool, auditSecret: cfg\.auditSecret, writesAllowed: pg\.writesAllowed, requireSession: true \}\);/);
    // P5-E: pg.uow appears only in the scheduler's own RoundService (pauseAuto) and the commission source it needs; no HTTP service.
    assert.deepEqual([...server.matchAll(/^.*\bpg\.uow\b.*$/gm)].map((m) => m[0].trim()), [
      'const systemSettings = new SettingsService({ uow: pg.uow, db: pg.pool });',
      'const systemRounds = new RoundService({ uow: pg.uow, db: pg.pool, commission: systemSettings.commissionSource() });',
    ]);
    assert.match(server, /rounds: systemRounds,/, 'the scheduler pauses on pg.uow');
    const compose = server.slice(server.indexOf('export function composeApp'), server.indexOf('export async function startServer'));
    assert.doesNotMatch(compose, /systemRounds|systemSettings|pg\.uow/, 'no HTTP service gets the boot unit of work');
    assert.match(server, /drawer: fencedDrawer\(\{ pool: pg\.pool, auditSecret: cfg\.auditSecret, db: pg\.pool \}\),/, 'the draws run on their own fenced unit of work');
    const services = [...server.matchAll(/new (\w+Service)\(\{ ([^}]*)\}\)/g)].filter(([, , args]) => !/^uow: pg\.uow, /.test(args!));
    assert.ok(services.length >= 8, `${services.length} services`);
    for (const [, name, args] of services) {
      if (name === 'DashboardService') assert.doesNotMatch(args!, /uow/, name);
      else assert.match(args!, /^uow, /, name);
    }
    assert.match(server, /\.use\(logoutRoutes\(\{ auth, uow, accounts \}\)\)/);
    assert.match(server, /const loginUow = new UnitOfWork\(\{ pool: pg\.pool, auditSecret: cfg\.auditSecret, writesAllowed: pg\.writesAllowed \}\);/, 'B3b: sign-in only');
    assert.equal([...server.matchAll(/\bloginUow\b/g)].length, 2, 'B3b: the login unit of work is given to the account service only');
    for (const f of ['db/bootPostgres.ts', 'services/recoveryService.ts']) assert.doesNotMatch(code(join(SRC, f)), /requireSession|sessionContext|withSession/, f);
    assert.deepEqual(files.filter((f) => /requireSession: true/.test(code(f))).map(rel), ['src/server.ts']);
  });

  test('B3 O8: only the logout handler maps the revoked reason and asks for the exclusive fence; the authenticate callers are exact', () => {
    const scanned = files.filter((f) => /^src\/(http|routes|auth)\//.test(rel(f)) && !['src/auth/types.ts', 'src/auth/authenticator.ts'].includes(rel(f)));
    assert.deepEqual(scanned.filter((f) => /'revoked'/.test(code(f))).map(rel).sort(), ['src/auth/localSession.ts', 'src/http/errors.ts', 'src/routes/logout.ts'], 'errors.ts only builds the guard 401 for it; localSession.ts names an ended Physical session');
    assert.match(code(join(SRC, 'http', 'errors.ts')), /failureResponse\(\{ ok: false, kind: 'unauthenticated', reason: 'revoked' \}\)/);
    assert.deepEqual(files.filter((f) => /\.runExclusive\(/.test(code(f))).map(rel).sort(), ['src/routes/logout.ts', 'src/services/accountSessionService.ts']);
    assert.deepEqual(files.filter((f) => /\bguardRequest\(/.test(code(f))).map(rel).sort(), ['src/auth/guard.ts', 'src/http/access.ts', 'src/routes/accounts.ts', 'src/routes/events.ts', 'src/routes/identity.ts']);
    assert.deepEqual(files.filter((f) => /\.authenticate\(/.test(code(f))).map(rel).sort(), ['src/auth/guard.ts', 'src/auth/localSession.ts', 'src/routes/logout.ts']);
    assert.doesNotMatch(code(join(SRC, 'routes', 'logout.ts')), /requireAccess|confirmPin|permissions/, 'logout needs authentication only');
  });

  test('B3 E5: the production authenticator gets the revocation reader, and the lookup comes before the cache and the merge', () => {
    const server = code(join(SRC, 'server.ts'));
    assert.match(server, /\(f\.createAuthenticator \?\? defaultAuthenticator\)\(cfg, opened\.redis, new RevocationRepository\(pg\.pool\)\)/);
    assert.match(server, /function defaultAuthenticator\(cfg: PhysicalConfig, redis: PhysicalRedis, revocations: RevocationReader\)[\s\S]*?revocations,/);
    const a = code(join(SRC, 'auth', 'authenticator.ts')).replace(/\r\n/g, '\n');
    const body = a.slice(a.indexOf('async authenticate(request, opts = {})'));
    const order = ['inspectToken(parsed.token)', 'expiresAtMs <= now()', 'revocationCheck(options.revocations, fingerprint)', 'return authenticateToken('].map((s) => body.indexOf(s));
    assert.ok(order.every((i, k) => i > 0 && (k === 0 || i > order[k - 1]!)), `order ${order.join(',')}`);
    const flow = a.slice(a.indexOf('async function authenticateToken('));
    const at = (s: string) => flow.indexOf(s);
    assert.ok(at('if (fresh) return lookup(') > 0 && at('if (fresh) return lookup(') < at('cache.read(fingerprint)'));
    assert.ok(at('cache.read(fingerprint)') < at('inflight.get(fingerprint)'));
  });

  test('the running server uses RedisPinAttemptLimiter; the in-memory limiter exists only in src/lib/pinAttempts.ts', () => {
    assert.match(code(join(SRC, 'server.ts')), /new RedisPinAttemptLimiter\(/);
    assert.doesNotMatch(code(join(SRC, 'server.ts')), /MemoryPinAttemptLimiter|pinAttemptLimiterFor/);
    assert.deepEqual(files.filter((f) => /MemoryPinAttemptLimiter/.test(code(f))).map(rel), ['src/lib/pinAttempts.ts']);
  });
});
