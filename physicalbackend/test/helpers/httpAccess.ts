// Builds the real app (src/app.ts createApp + the access, round and draw, cartela and sale, dashboard, event and TV route plugins) for app.handle() tests,
// with a fake online admin API. Rounds use the real services; `sales` can replace the sold-cartela count a start needs (there are no
// sale routes yet), and `writesAllowed` closes the UnitOfWork write gate as a lost instance lock would. `hub` tunes the live event hub
// (Stage 4K-a), which reads the same pool; the write wake-up is mounted before the routes, as in src/server.ts.
// Tokens map to users; the fake /me answers 200 for a known live token, 401 "Duplicate session detected" for a replaced one, 403
// "Forbidden" for a revoked one, and
// 500 while `down` is set. Requests go to http://localhost (Elysia needs a host of that length or longer under Node).
// B3: the services the routes use write through an HTTP UnitOfWork (requireSession: true), as in src/server.ts, and POST /logout is
// mounted. `revocations` gives the authenticator a revocation reader (a RevocationRepository on the test pool for the logout tests);
// without it the authenticator behaves as in Phase 3, so tests built on a failing or scripted pool keep their own expectations.
// `forge(token)`: the fake /me answers 401 "Invalid token" for it, as the admin API does for a token it cannot verify (B3 O5).
// P5-B1: the card deck routes are mounted as in src/server.ts (DECK_ROUTES). A test that creates rounds or registers cartelas first
// gives the schema an active deck with test/helpers/gameFixture.ts, using cfg.auditSecret so the records join the app's chain.
// P5-C: the winning pattern routes are mounted as in src/server.ts (PATTERN_ROUTES). A round starts only with a pattern selection:
// a test that starts rounds selects them with test/helpers/patternFixture.ts, or passes `patterns` (a fake selection check).
// P5-E: `autoDraw` gives the round routes a heartbeat store and scheduler, as startServer does; without it nothing is ever armed.
// ROUND_ROUTES lists the heartbeat route; its access row is operator and main admin allowed, others 403, no token 401.
import { randomBytes } from 'node:crypto';
import { createApp } from '../../src/app.ts';
import { createAdminAuthenticator, type RevocationReader } from '../../src/auth/authenticator.ts';
import type { PhysicalConfig } from '../../src/config.ts';
import { UnitOfWork } from '../../src/db/unitOfWork.ts';
import type { SqlPool } from '../../src/db/pgTypes.ts';
import { PostgresAuditStore } from '../../src/db/postgresAuditStore.ts';
import { snapshotEventReads } from '../../src/db/eventReader.ts';
import { readSnapshot } from '../../src/db/readSnapshot.ts';
import { EventHub, type EventHubOptions } from '../../src/realtime/hub.ts';
import { AuditLog } from '../../src/lib/audit.ts';
import { MemoryPinAttemptLimiter, type PinAttemptLimiter } from '../../src/lib/pinAttempts.ts';
import { hashPin } from '../../src/lib/pinHash.ts';
import { PhysicalRedis } from '../../src/lib/redis.ts';
import { accessRoutes } from '../../src/http/accessRoutes.ts';
import { cartelaRoutes } from '../../src/http/cartelaRoutes.ts';
import { claimRoutes } from '../../src/http/claimRoutes.ts';
import { dashboardRoutes } from '../../src/http/dashboardRoutes.ts';
import { deckRoutes } from '../../src/http/deckRoutes.ts';
import { eventRoutes, wakeOnWrites } from '../../src/http/eventRoutes.ts';
import { logoutRoutes } from '../../src/http/logoutRoutes.ts';
import { patternRoutes } from '../../src/http/patternRoutes.ts';
import { subscriptionRoutes } from '../../src/http/subscriptionRoutes.ts';
import { tvRoutes } from '../../src/http/tvRoutes.ts';
import { roundRoutes } from '../../src/http/roundRoutes.ts';
import type { AutoDrawRouteDeps } from '../../src/routes/rounds.ts';
import { CartelaService } from '../../src/services/cartelaService.ts';
import { ClaimService } from '../../src/services/claimService.ts';
import { DashboardService } from '../../src/services/dashboardService.ts';
import { DeckService } from '../../src/services/deckService.ts';
import { DrawService } from '../../src/services/drawService.ts';
import { PatternService } from '../../src/services/patternService.ts';
import type { PatternSelectionCheck } from '../../src/db/patternRepository.ts';
import { RoundService, type ActiveSalesCounter } from '../../src/services/roundService.ts';
import { SaleService } from '../../src/services/saleService.ts';
import { OperatorService } from '../../src/services/operatorService.ts';
import { PinService } from '../../src/services/pinService.ts';
import { SettingsService } from '../../src/services/settingsService.ts';
import { SubscriptionService } from '../../src/services/subscriptionService.ts';
import { jsonResp, makeToken, makeUser, recordingFetch, type MeUser, type TokenOptions } from './authFixtures.ts';
import { MemoryRedis } from './memoryRedis.ts';

export const ORIGIN = 'http://localhost:5199';

export function testConfig(): PhysicalConfig {
  return {
    nodeEnv: 'test', port: 4510, mongodbUri: 'mongodb://unused.invalid/x', dbName: 'physical_test', redisUrl: 'redis://unused.invalid', databaseUrl: null,
    databasePoolMax: 2, adminApiUrl: 'http://admin.test/api/admin', authTimeoutMs: 100, authCacheTtlMs: 30_000, authNegativeCacheTtlMs: 0,
    authRedisTimeoutMs: 100, auditSecret: randomBytes(36).toString('base64url'), displaySecret: randomBytes(36).toString('base64url'),
    allowedOrigins: [ORIGIN], backupDir: null,
  };
}

export interface Account {
  readonly user: MeUser;
  token: string;
}

export function buildAccessApp(pool: SqlPool, opts: { now?: () => number; attempts?: PinAttemptLimiter; sales?: ActiveSalesCounter; writesAllowed?: () => boolean; dashboardNow?: () => number; hub?: Omit<EventHubOptions, 'read'>; revocations?: RevocationReader; patterns?: PatternSelectionCheck; autoDraw?: AutoDrawRouteDeps } = {}) {
  const cfg = testConfig();
  const tokens = new Map<string, MeUser>();
  const replaced = new Set<string>();
  const revoked = new Set<string>();
  const forged = new Set<string>();
  const state = { down: false };
  const { fetchImpl, calls } = recordingFetch((call) => {
    if (state.down) return jsonResp(500, { error: 'boom' });
    const token = (call.headers['authorization'] ?? '').replace(/^Bearer /, '');
    if (replaced.has(token)) return jsonResp(401, { error: 'Duplicate session detected' });
    if (revoked.has(token)) return jsonResp(403, { error: 'Forbidden' });
    if (forged.has(token)) return jsonResp(401, { error: 'Invalid token' });
    const user = tokens.get(token);
    return user ? jsonResp(200, { user }) : jsonResp(401, { error: 'Duplicate session detected' });
  });
  const auth = createAdminAuthenticator({
    adminApiUrl: cfg.adminApiUrl, redis: new PhysicalRedis(new MemoryRedis()), fetchImpl, timeoutMs: 100, logger: { warn() {} },
    ...(opts.revocations ? { revocations: opts.revocations } : {}),
  });
  const uow = new UnitOfWork({ pool, auditSecret: cfg.auditSecret, requireSession: true, ...(opts.writesAllowed ? { writesAllowed: opts.writesAllowed } : {}) });
  const logs: string[] = [];
  const logger = { error: (m: string, f: Record<string, unknown>) => void logs.push(JSON.stringify({ m, f })) };
  const attempts = opts.attempts ?? new MemoryPinAttemptLimiter(opts.now ? { now: opts.now } : {});
  const operators = new OperatorService({ uow, db: pool });
  const pins = new PinService({ uow, db: pool, attempts, hash: (p) => hashPin(p, { N: 1024, r: 8, p: 1 }) });
  const settings = new SettingsService({ uow, db: pool });
  const rounds = new RoundService({ uow, db: pool, commission: settings.commissionSource(), ...(opts.sales ? { sales: opts.sales } : {}), ...(opts.patterns ? { patterns: opts.patterns } : {}) });
  const draws = new DrawService({ uow, db: pool });
  const cartelas = new CartelaService({ uow, db: pool });
  const saleService = new SaleService({ uow, db: pool });
  const decks = new DeckService({ uow, db: pool });
  const patterns = new PatternService({ uow, db: pool });
  const claims = new ClaimService({ uow, db: pool, read: (fn) => readSnapshot(pool, fn) }); // W1d; W1e: the board on one read snapshot, as server.ts
  const subscriptions = new SubscriptionService({ uow, pool });
  const dashboard = new DashboardService({ pool, ...(opts.dashboardNow ? { now: opts.dashboardNow } : {}) });
  const hub = new EventHub({ read: snapshotEventReads(pool), ...opts.hub });
  const app = createApp(cfg, { auth, audit: new AuditLog(new PostgresAuditStore(pool), cfg.auditSecret) })
    .use(wakeOnWrites(hub))
    .use(accessRoutes({ auth, operators, pins, settings, logger }))
    .use(roundRoutes({ auth, operators, pins, rounds, draws, logger, ...(opts.autoDraw ? { autoDraw: opts.autoDraw } : {}) }))
    .use(cartelaRoutes({ auth, operators, pins, cartelas, sales: saleService, rounds, logger }))
    .use(deckRoutes({ auth, operators, pins, decks, logger }))
    .use(patternRoutes({ auth, operators, pins, patterns, logger }))
    .use(claimRoutes({ auth, operators, pins, claims, logger }))
    .use(dashboardRoutes({ auth, operators, pins, dashboard, logger }))
    .use(subscriptionRoutes({ auth, operators, pins, subscriptions, logger }))
    .use(eventRoutes({ auth, operators, pins, hub, logger }))
    .use(tvRoutes({ auth, operators, pins, hub, logger }))
    .use(logoutRoutes({ auth, uow, logger }));

  const account = (over: Partial<MeUser> = {}, tokenOpts: TokenOptions = {}): Account => {
    const user = makeUser(over);
    const token = makeToken(tokenOpts);
    tokens.set(token, user);
    return { user, token };
  };
  // The online system now says something else about this person (e.g. no longer a main admin).
  const changeUser = (a: Account, over: Partial<MeUser>) => tokens.set(a.token, { ...a.user, ...over });
  const replaceSession = (a: Account) => replaced.add(a.token);
  const revokeSession = (a: Account) => revoked.add(a.token);
  const forge = (token: string) => forged.add(token);
  const responses: string[] = [];
  const send = async (method: string, path: string, who: Account | string | null, body?: unknown, headers: Record<string, string> = {}) => {
    const h: Record<string, string> = { ...headers };
    const token = typeof who === 'string' ? who : who?.token;
    if (token !== undefined) h['Authorization'] = `Bearer ${token}`;
    let payload: string | undefined;
    if (body !== undefined) {
      payload = typeof body === 'string' ? body : JSON.stringify(body);
      h['Content-Type'] ??= 'application/json';
    }
    const res = await app.handle(new Request(`http://localhost${path}`, { method, headers: h, ...(payload === undefined ? {} : { body: payload }) }));
    const text = await res.text();
    responses.push(text);
    let json: Record<string, unknown> = {};
    try {
      json = JSON.parse(text);
    } catch {
      /* not JSON: kept as text */
    }
    return { status: res.status, json, text, headers: res.headers };
  };
  return { app, cfg, calls, state, account, changeUser, replaceSession, revokeSession, forge, send, logs, responses, operators, pins, settings, rounds, draws, cartelas, sales: saleService, decks, patterns, claims, dashboard, subscriptions, hub, auth, uow };
}

// Every route of the plugin, with a body that would be valid for it.
export const ACCESS_ROUTES: ReadonlyArray<readonly [string, string, unknown?]> = [
  ['GET', '/session'],
  ['GET', '/pin'],
  ['POST', '/pin', { newPin: '482916' }],
  ['POST', '/pin/change', { currentPin: '482916', newPin: '590341' }],
  ['GET', '/operators'],
  ['POST', '/operators', { userId: 'op-1', pin: '482916' }],
  ['POST', '/operators/op-1/remove', { pin: '482916' }],
  ['POST', '/operators/op-1/pin-reset', { pin: '482916' }],
  ['GET', '/settings'],
  ['PATCH', '/settings/auto_draw_interval_ms', { value: 5000, expectedVersion: 0, pin: '482916' }],
];

// Every round and draw route (Stage 4H), with a body that would be valid for it. r-1 stands for any round id.
export const ROUND_ROUTES: ReadonlyArray<readonly [string, string, unknown?]> = [
  ['GET', '/rounds'],
  ['GET', '/rounds/live'],
  ['GET', '/rounds/r-1'],
  ['POST', '/rounds', { drawMode: 'auto' }],
  ['POST', '/rounds/r-1/start'],
  ['POST', '/rounds/r-1/pause'],
  ['POST', '/rounds/r-1/resume'],
  ['POST', '/rounds/r-1/cancel', { reason: 'test', pin: '482916' }],
  ['GET', '/rounds/r-1/draws'],
  ['POST', '/rounds/r-1/draws', { expectedDrawCount: 0 }],
  ['POST', '/rounds/r-1/draws/keyed', { expectedDrawCount: 0, ball: 7, ballConfirm: 7 }],
  ['POST', '/rounds/r-1/auto/heartbeat'], // P5-E: empty body
];

// Every cartela and sale route (Stage 4I), with a body that would be valid for it. r-1 stands for any round id.
export const CARTELA_ROUTES: ReadonlyArray<readonly [string, string, unknown?]> = [
  ['GET', '/cartelas'],
  ['GET', '/cartelas/7'],
  ['POST', '/cartelas', { cartelas: [7] }],
  ['GET', '/rounds/r-1/sales'],
  ['POST', '/rounds/r-1/sales', { cartela: 7, playerLabel: 'Abebe', clientRequestId: 'req-00000001' }],
];

// The card deck routes (P5-B1), with a body that would be valid for each. 1 stands for any deck id.
export const DECK_ROUTES: ReadonlyArray<readonly [string, string, unknown?]> = [
  ['GET', '/decks'],
  ['GET', '/decks/1/cards'],
  ['POST', '/decks', { clientRequestId: 'deck-req-0001', pin: '482916' }],
  ['POST', '/decks/1/activate', { clientRequestId: 'deck-act-0001', pin: '482916' }],
];

// The claim routes (W1d check, W1e board), with a body that would be valid for each. r-1 stands for any round.
export const CLAIM_ROUTES: ReadonlyArray<readonly [string, string, unknown?]> = [
  ['GET', '/rounds/r-1/claims'],
  ['POST', '/rounds/r-1/claims', { cartela: 7, clientRequestId: 'claim-req-0001' }],
  ['GET', '/rounds/r-1/win-check'], // WIN CHECK: a read
];

// The winning pattern routes (P5-C), with a body that would be valid for each. r-1 stands for any round.
export const PATTERN_ROUTES: ReadonlyArray<readonly [string, string, unknown?]> = [
  ['GET', '/patterns'],
  ['GET', '/rounds/r-1/patterns'],
  ['POST', '/rounds/r-1/patterns', { patterns: ['row1'], expectedRevision: 0, clientRequestId: 'pat-req-0001', pin: '482916' }],
];

// The operator subscription routes (the Subscriptions tab), with a body that would be valid for each. pay-1 and op-1 stand for any id.
export const SUBSCRIPTION_ROUTES: ReadonlyArray<readonly [string, string, unknown?]> = [
  ['GET', '/subscriptions'],
  ['GET', '/subscriptions/history'],
  ['PATCH', '/subscriptions/plans/7d', { priceSantim: 10000, active: true, expectedVersion: 1, pin: '482916' }],
  ['PATCH', '/subscriptions/gate', { enabled: true, expectedVersion: 1, pin: '482916' }], // B2: subscription.gate.change
  ['POST', '/subscriptions/payments/pay-1/approve', { reason: 'paid in cash', expectedVersion: 1, pin: '482916' }],
  ['POST', '/subscriptions/payments/pay-1/reject', { reason: 'not received', expectedVersion: 1, pin: '482916' }],
  ['POST', '/subscriptions/operators/op-1/suspend', { reason: 'late', expectedVersion: 1, pin: '482916' }],
  ['POST', '/subscriptions/operators/op-1/reinstate', { reason: 'settled', expectedVersion: 1, pin: '482916' }],
];

// The operator's own subscription routes (subscription.pay: operators only).
export const MY_SUBSCRIPTION_ROUTES: ReadonlyArray<readonly [string, string, unknown?]> = [
  ['GET', '/subscriptions/mine'],
  ['POST', '/subscriptions/payments', { plan: '7d', provider: 'cash', priceSantim: 10000 }],
];

// The dashboard route (Stage 4J).
export const DASHBOARD_ROUTES: ReadonlyArray<readonly [string, string, unknown?]> = [['GET', '/dashboard']];

// The operator live event stream (Stage 4K-a).
export const EVENT_ROUTES: ReadonlyArray<readonly [string, string, unknown?]> = [['GET', '/events']];

// The TV display stream (Stage 4K-b).
export const TV_ROUTES: ReadonlyArray<readonly [string, string, unknown?]> = [['GET', '/tv/events']];

// Server-side logout (B3).
export const LOGOUT_ROUTES: ReadonlyArray<readonly [string, string, unknown?]> = [['POST', '/logout']];

// Physical account sign-in and sessions (B3b).
export const ACCOUNT_ROUTES: ReadonlyArray<readonly [string, string, unknown?]> = [
  ['POST', '/auth/login', { username: 'abebe', password: 'x' }],
  ['GET', '/auth/session'],
  ['POST', '/auth/password', { currentPassword: 'x', newPassword: 'y', confirmPassword: 'y' }],
];

// B3c: the main admin's account routes (src/http/accountAdminRoutes.ts); B3d added the list.
export const ACCOUNT_ADMIN_ROUTES: ReadonlyArray<readonly [string, string, unknown?]> = [
  ['GET', '/operators/accounts'],
  ['POST', '/operators/accounts', { username: 'abebe', fullName: 'Abebe Kebede', phone: '0911223344', location: 'Bole', pin: '482916' }],
  ['POST', '/operators/pa_aaaaaaaaaaaaaaaaaaaaaaaaaa/password-reset', { pin: '482916' }],
];
