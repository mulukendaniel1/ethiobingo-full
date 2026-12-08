// The server composition (Stage 4G Checkpoint D + the dashboard access routes). src/index.ts only loads the config, creates the
// lifecycle, handles signals and calls startServer().
//
// Start-up, in order. Each step registers its stop step right after it started, so a failure later stops what already runs:
//   1. PostgreSQL (bootPostgres): instance lock, migrations, audit chain, history validation and recovery, service.started.
//      Nothing below runs, and no port is opened, before every interrupted round has been paused.
//      Instance lock lost: writes are refused at once. During start-up the start fails (no Redis, no HTTP) and index.ts shuts down
//      after bootPostgres has cleaned up; once running, lifecycle.shutdown('instance lock lost', 1).
//   2. Redis (temporary and real-time state only; the PIN attempt counts live here).
//   3. The online admin authenticator, then the services on the gated UnitOfWork: operators, PIN, settings, rounds, draws (Stage 4H),
//      cartelas and sales (Stage 4I), the read-only dashboard overview (Stage 4J).
//      PIN attempts: RedisPinAttemptLimiter in EVERY environment. The in-memory limiter is never used by a running server.
//   4. HTTP last: createApp() + the access routes plugin + the round and draw routes plugin (Stage 4H) + the cartela and sale
//      routes plugin (Stage 4I) + the dashboard overview plugin (Stage 4J) + the winning pattern routes plugin (P5-C).
// Shut-down runs the stop steps in reverse: HTTP, Redis, PostgreSQL (service.stopped, main pool, instance lock last). Budgets:
// HTTP_STOP_BUDGET_MS + REDIS_STOP_BUDGET_MS + PG_STOP_BUDGET_MS + LOCK_RELEASE_RESERVE_MS stay inside SHUTDOWN_LIMIT_MS.
//
// B3, server-side session revocation:
//   - the authenticator gets the revocation reader (RevocationRepository on the main pool): every authenticated request is looked
//     up before any cached identity is used;
//   - every service HTTP reaches writes through the HTTP UnitOfWork (requireSession: true, the same pool, secret and write gate as
//     pg.uow): each transaction is fenced on the token of the request it serves. Boot and recovery keep pg.uow, which refuses to run
//     inside a session context. Every non-GET route runs inside withSession; POST /logout revokes the caller's own session.
// Not here: the TV display routes and their token (a separate plugin with its own guard, stage B6), login forwarding.
// RoundService.recoverPause (internal to recovery), declareWin and settle (later winner and money workflows): no route reaches them
// (test/server.routes.test.ts).
//
// P5-E, automatic drawing (plan §2, §4.1, §4.6, §5.1). startServer creates the heartbeat store and the one scheduler, after the hub
// and before the routes; composeApp takes them as an option (without them nothing is ever armed). Two system units of work, no
// session:
//   - the scheduler's pauses (RoundService.pauseAuto) run on pg.uow, so the draw fence can never refuse a pause;
//   - its draws run on a separate fenced UnitOfWork (fencedDrawer): same pool and audit secret, writesAllowed = the write gate AND the
//     scheduler's fence. No HTTP service gets either.
// Stop step "automatic drawing" (scheduler.stop(), synchronous) is registered last, so it runs first: before the event streams, HTTP,
// Redis and PostgreSQL, on a normal shutdown and on instance-lock loss alike.
import { Redis } from 'ioredis';
import { createApp } from './app.ts';
import { createAdminAuthenticator, type AdminAuthenticator, type RevocationReader } from './auth/authenticator.ts';
import type { PhysicalConfig } from './config.ts';
import { snapshotEventReads } from './db/eventReader.ts';
import { LOCK_RELEASE_RESERVE_MS, PG_STOP_BUDGET_MS, StartupError, bootPostgres, type BootOptions, type PostgresBootConfig, type PostgresRuntime } from './db/bootPostgres.ts';
import { readSnapshot } from './db/readSnapshot.ts';
import { RevocationRepository } from './db/revocationRepository.ts';
import { UnitOfWork } from './db/unitOfWork.ts';
import { accessRoutes } from './http/accessRoutes.ts';
import { accountRoutes } from './http/accountRoutes.ts';
import { accountAdminRoutes } from './http/accountAdminRoutes.ts';
import { AccountAdminService } from './services/accountAdminService.ts';
import { combineAuthenticators, createLocalAuthenticator } from './auth/localSession.ts';
import { RedisLoginAttemptLimiter } from './lib/loginAttempts.ts';
import { AccountSessionService } from './services/accountSessionService.ts';
import { cartelaRoutes } from './http/cartelaRoutes.ts';
import { claimRoutes } from './http/claimRoutes.ts';
import { winRoutes } from './http/winRoutes.ts';
import { WinDecisionService } from './services/winDecisionService.ts';
import { paymentRoutes } from './http/paymentRoutes.ts';
import { historyRoutes } from './http/historyRoutes.ts';
import { HistoryService } from './services/historyService.ts';
import { PaymentService } from './services/paymentService.ts';
import { dashboardRoutes } from './http/dashboardRoutes.ts';
import { deckRoutes } from './http/deckRoutes.ts';
import { eventRoutes, wakeOnWrites } from './http/eventRoutes.ts';
import { logoutRoutes } from './http/logoutRoutes.ts';
import { patternRoutes } from './http/patternRoutes.ts';
import { subscriptionRoutes } from './http/subscriptionRoutes.ts';
import { tvRoutes } from './http/tvRoutes.ts';
import { roundRoutes } from './http/roundRoutes.ts';
import type { Lifecycle } from './lifecycle.ts';
import { createPhysicalRedisFrom } from './lib/bootRedis.ts';
import { log } from './lib/log.ts';
import { RedisPinAttemptLimiter } from './lib/pinAttempts.ts';
import type { PhysicalRedis } from './lib/redis.ts';
import { EventHub } from './realtime/hub.ts';
import type { AutoDrawRouteDeps } from './routes/rounds.ts';
import { AutoDrawHeartbeats } from './services/autoDrawHeartbeats.ts';
import { AutoDrawScheduler, fencedDrawer, type AutoDrawSchedulerOptions } from './services/autoDrawScheduler.ts';
import { CartelaService } from './services/cartelaService.ts';
import { DashboardService } from './services/dashboardService.ts';
import { DeckService } from './services/deckService.ts';
import { DrawService } from './services/drawService.ts';
import { OperatorService } from './services/operatorService.ts';
import { PatternService } from './services/patternService.ts';
import { ClaimService } from './services/claimService.ts';
import { PinService } from './services/pinService.ts';
import { RoundService } from './services/roundService.ts';
import { SaleService } from './services/saleService.ts';
import { SettingsService } from './services/settingsService.ts';
import { SubscriptionService } from './services/subscriptionService.ts';

export const SHUTDOWN_LIMIT_MS = 10_000; // the lifecycle's forced exit
export const HTTP_STOP_BUDGET_MS = 1_000;
export const REDIS_STOP_BUDGET_MS = 1_000;
export const EVENTS_STOP_BUDGET_MS = 250; // ending the live streams: synchronous, plus one tail read in flight
export const SHUTDOWN_STEPS_MS = EVENTS_STOP_BUDGET_MS + HTTP_STOP_BUDGET_MS + REDIS_STOP_BUDGET_MS + PG_STOP_BUDGET_MS + LOCK_RELEASE_RESERVE_MS; // 9.75 s

export type ServerApp = ReturnType<typeof composeApp>;

export interface OpenedRedis {
  readonly redis: PhysicalRedis;
  close(): Promise<void>;
}

export interface Listening {
  stop(): Promise<void>;
}

// Everything outside this process. Production uses the defaults; tests replace them.
export interface ServerFactories {
  readonly bootPostgres?: (cfg: PostgresBootConfig, opts: BootOptions) => Promise<PostgresRuntime>;
  readonly bootOptions?: Omit<BootOptions, 'onInstanceLockLost'>;
  readonly openRedis?: (url: string) => OpenedRedis;
  readonly createAuthenticator?: (cfg: PhysicalConfig, redis: PhysicalRedis, revocations: RevocationReader) => AdminAuthenticator;
  readonly listen?: (app: ServerApp, port: number) => Listening;
  // The scheduler's clocks, timers and log (tests drive them); production uses performance.now(), setTimeout and src/lib/log.ts.
  readonly autoDraw?: Pick<AutoDrawSchedulerOptions, 'monotonic' | 'wall' | 'timers' | 'log'>;
}

export interface AutoDrawRuntime {
  readonly heartbeats: AutoDrawHeartbeats;
  readonly scheduler: AutoDrawScheduler;
}

export interface RunningServer {
  readonly app: ServerApp;
  readonly pg: PostgresRuntime;
  readonly autoDraw: AutoDrawRuntime;
}

// Resolves when p settles or after ms. Never rejects. true = settled in time.
function within(p: Promise<unknown>, ms: number): Promise<boolean> {
  let t: ReturnType<typeof setTimeout> | undefined;
  return Promise.race([
    p.then(() => true, () => true),
    new Promise<boolean>((r) => {
      t = setTimeout(() => r(false), ms);
      t.unref?.();
    }),
  ]).finally(() => clearTimeout(t));
}

function defaultOpenRedis(url: string): OpenedRedis {
  const client = new Redis(url, { maxRetriesPerRequest: 3 });
  return {
    redis: createPhysicalRedisFrom(client), // the only way code reaches Redis: prefix enforced
    async close() {
      if (!(await within(client.quit(), REDIS_STOP_BUDGET_MS - 200))) client.disconnect(); // not answered in time: drop the socket
    },
  };
}

function defaultAuthenticator(cfg: PhysicalConfig, redis: PhysicalRedis, revocations: RevocationReader): AdminAuthenticator {
  return createAdminAuthenticator({
    adminApiUrl: cfg.adminApiUrl,
    redis,
    revocations,
    timeoutMs: cfg.authTimeoutMs,
    cacheTtlMs: cfg.authCacheTtlMs,
    negativeCacheTtlMs: cfg.authNegativeCacheTtlMs,
    redisTimeoutMs: cfg.authRedisTimeoutMs,
  });
}

function defaultListen(app: ServerApp, port: number): Listening {
  const server = app.listen(port);
  return {
    async stop() {
      await server.stop();
    },
  };
}

// The live event hub: one per process, following physical_audit through read snapshots (src/realtime/hub.ts).
export function createEventHub(pg: PostgresRuntime): EventHub {
  return new EventHub({ read: snapshotEventReads(pg.pool), logger: { warn: (m, f) => log.warn(m, f) } });
}

// The HTTP application: the base app (health, identity), the access routes and the round and draw routes, on services that write
// through the gated UnitOfWork. Round creation snapshots the commission a main admin approved (SettingsService.commissionSource).
// The write wake-up is mounted before the route plugins (it applies to routes registered after it); the event streams read only:
// the operator stream and the TV display stream (the same operator session, TV-projected) share the one hub.
// autoDraw (P5-E): the heartbeat store and scheduler created by startServer; without them the round routes never arm a round.
export function composeApp(cfg: PhysicalConfig, pg: PostgresRuntime, onlineAuth: AdminAuthenticator, redis: PhysicalRedis, hub: EventHub = createEventHub(pg), autoDraw?: AutoDrawRouteDeps) {
  // B3b: Physical account sessions (pbs_ tokens) are checked here against PostgreSQL on every request; every other token goes to the
  // Online Bingo authenticator unchanged. Every route gets the combined one.
  const auth = combineAuthenticators(onlineAuth, createLocalAuthenticator({ db: pg.pool }));
  // B3: the HTTP unit of work. pg.uow (boot, recovery) is never given to an HTTP service.
  const uow = new UnitOfWork({ pool: pg.pool, auditSecret: cfg.auditSecret, writesAllowed: pg.writesAllowed, requireSession: true });
  const operators = new OperatorService({ uow, db: pg.pool });
  const pins = new PinService({ uow, db: pg.pool, attempts: new RedisPinAttemptLimiter(redis) });
  const settings = new SettingsService({ uow, db: pg.pool });
  const rounds = new RoundService({ uow, db: pg.pool, commission: settings.commissionSource() });
  const draws = new DrawService({ uow, db: pg.pool });
  const cartelas = new CartelaService({ uow, db: pg.pool });
  const sales = new SaleService({ uow, db: pg.pool });
  const decks = new DeckService({ uow, db: pg.pool });
  const patterns = new PatternService({ uow, db: pg.pool });
  const claims = new ClaimService({ uow, db: pg.pool, read: (fn) => readSnapshot(pg.pool, fn) }); // W1d: the claim check; W1e: the board, on one read snapshot
  const wins = new WinDecisionService({ uow, db: pg.pool }); // W2: the main admin confirms or rejects a detected win
  const payments = new PaymentService({ uow, db: pg.pool }); // P5-H: payouts and refunds paid, the close, the Money tab
  // P5-J: the ended-round reveal and the integrity checks. Reads only; the AuditLog keeps the audit secret, this service never sees it.
  // The boot report is absent only in route tests that compose the app around a stand-in runtime.
  const boot = pg.chain && pg.recovery ? { auditRecords: pg.chain.count, lastSeq: pg.chain.head === null ? null : pg.chain.head.seq, roundsValidated: pg.recovery.roundsValidated, recovered: pg.recovery.recovered } : undefined;
  const history = new HistoryService({ db: pg.pool, audit: pg.audit, ...(boot ? { boot } : {}) });
  const dashboard = new DashboardService({ pool: pg.pool }); // read snapshots only: never writes, so it needs no UnitOfWork
  const subscriptions = new SubscriptionService({ uow, pool: pg.pool }); // the Subscriptions tab: main admin only
  // B3b: sign-in has no token yet, so it writes through its own unit of work without a session context (same pool, secret and gate).
  const loginUow = new UnitOfWork({ pool: pg.pool, auditSecret: cfg.auditSecret, writesAllowed: pg.writesAllowed });
  const accounts = new AccountSessionService({ uow, loginUow, db: pg.pool, attempts: new RedisLoginAttemptLimiter(redis) });
  const accountAdmin = new AccountAdminService({ uow, db: pg.pool }); // B3c: main admin creates accounts and resets passwords
  return createApp(cfg, { auth, audit: pg.audit })
    .use(wakeOnWrites(hub))
    .use(accessRoutes({ auth, operators, pins, settings }))
    .use(roundRoutes({ auth, operators, pins, rounds, draws, ...(autoDraw ? { autoDraw } : {}) }))
    .use(cartelaRoutes({ auth, operators, pins, cartelas, sales, rounds }))
    .use(deckRoutes({ auth, operators, pins, decks }))
    .use(patternRoutes({ auth, operators, pins, patterns }))
    .use(claimRoutes({ auth, operators, pins, claims }))
    .use(winRoutes({ auth, operators, pins, wins, ...(autoDraw ? { disarm: (id: string) => autoDraw.scheduler.disarm(id) } : {}) }))
    .use(paymentRoutes({ auth, operators, pins, payments }))
    .use(historyRoutes({ auth, operators, pins, history }))
    .use(dashboardRoutes({ auth, operators, pins, dashboard }))
    .use(subscriptionRoutes({ auth, operators, pins, subscriptions }))
    .use(eventRoutes({ auth, operators, pins, hub }))
    .use(tvRoutes({ auth, operators, pins, hub }))
    .use(accountRoutes({ auth, accounts, ...(cfg.trustedProxies ? { trustedProxies: cfg.trustedProxies } : {}) }))
    .use(accountAdminRoutes({ auth, operators, pins, accountAdmin }))
    .use(logoutRoutes({ auth, uow, accounts }));
}

export async function startServer(cfg: PhysicalConfig, lifecycle: Lifecycle, f: ServerFactories = {}): Promise<RunningServer> {
  // A stop step registered while a shutdown already runs (the lock was lost during start-up) cannot join it: stop it here instead.
  const register = async (name: string, stop: () => Promise<void>) => {
    try {
      lifecycle.add(name, stop);
    } catch (err) {
      await stop().catch(() => undefined);
      throw err;
    }
  };

  // 1. PostgreSQL, recovery included.
  // A loss while bootPostgres still runs must NOT start the shutdown: no stop step is registered yet, so the lifecycle would exit at
  // once, before bootPostgres closes its pools and releases the lock. The loss is only recorded then: the write gate is already
  // closed, bootPostgres refuses service.started and cleans up itself, and the start-up fails below. index.ts then shuts down.
  let booted = false;
  let lostDuringBoot = false;
  const pg = await (f.bootPostgres ?? bootPostgres)(cfg, {
    ...f.bootOptions,
    onInstanceLockLost: (reason) => {
      if (!booted) {
        lostDuringBoot = true;
        log.error('the instance lock was lost during start-up', { reason });
        return;
      }
      log.error('stopping: the instance lock was lost', { reason });
      void lifecycle.shutdown('instance lock lost', 1);
    },
  });
  await register('postgres', () => pg.stop());
  booted = true;
  // Lost after bootPostgres' own last check: its stop step is registered now, so stopping is safe. Nothing else starts.
  if (lostDuringBoot || !pg.writesAllowed()) throw new StartupError('the instance lock was lost during start-up');
  log.info('postgres ready', {
    database: pg.connection.database,
    serverVersionNum: pg.connection.serverVersionNum,
    migrationsApplied: pg.migrations.applied,
    auditRecordsVerified: pg.chain.count,
    roundsValidated: pg.recovery.roundsValidated,
    roundsRecovered: pg.recovery.recovered.length,
  });

  // 2. Redis.
  const opened = (f.openRedis ?? defaultOpenRedis)(cfg.redisUrl);
  await register('redis', async () => {
    if (!(await within(opened.close(), REDIS_STOP_BUDGET_MS))) log.warn('redis did not close in time', { budgetMs: REDIS_STOP_BUDGET_MS });
  });

  // 3. Authentication and services.
  const auth = (f.createAuthenticator ?? defaultAuthenticator)(cfg, opened.redis, new RevocationRepository(pg.pool));
  const hub = createEventHub(pg);
  // Automatic drawing (P5-E): its pauses on pg.uow, its draws on a fenced system unit of work of their own (§5.1). Nothing is armed
  // until an operator starts or resumes an auto round: boot recovery has already paused every drawing round.
  const heartbeats = new AutoDrawHeartbeats();
  const systemSettings = new SettingsService({ uow: pg.uow, db: pg.pool });
  const systemRounds = new RoundService({ uow: pg.uow, db: pg.pool, commission: systemSettings.commissionSource() });
  const scheduler = new AutoDrawScheduler({
    ...f.autoDraw,
    heartbeats,
    drawer: fencedDrawer({ pool: pg.pool, auditSecret: cfg.auditSecret, db: pg.pool }),
    rounds: systemRounds,
    writesAllowed: pg.writesAllowed,
    hub,
  });
  const app = composeApp(cfg, pg, auth, opened.redis, hub, { heartbeats, scheduler, ...(f.autoDraw?.monotonic ? { monotonic: f.autoDraw.monotonic } : {}) });

  // 4. HTTP last. Never open a port for a server that no longer holds the instance lock.
  if (!pg.writesAllowed()) throw new StartupError('the instance lock was lost during start-up');
  const listening = (f.listen ?? defaultListen)(app, cfg.port);
  await register('http server', async () => {
    if (!(await within(listening.stop(), HTTP_STOP_BUDGET_MS))) log.warn('http server did not stop in time', { budgetMs: HTTP_STOP_BUDGET_MS });
  });
  // Registered after the port, so it runs first: open streams end before the HTTP server waits for its requests (shutdown and a
  // lost instance lock alike), and no new stream is accepted.
  await register('event streams', async () => {
    if (!(await within(hub.close(), EVENTS_STOP_BUDGET_MS))) log.warn('event streams did not close in time', { budgetMs: EVENTS_STOP_BUDGET_MS });
  });
  // Registered last, so it runs first (P5-E, §4.6): no timer fires and no draw is authorized once shutting down. Synchronous, so it
  // needs no budget of its own. The round stays drawing; the next start's recovery pauses it.
  await register('automatic drawing', async () => scheduler.stop());
  log.info('physicalbackend listening', { port: cfg.port });
  return { app, pg, autoDraw: { heartbeats, scheduler } };
}
