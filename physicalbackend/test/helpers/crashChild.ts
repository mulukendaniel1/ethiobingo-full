// Runs as a SEPARATE OS PROCESS from test/pg.bootRecovery.test.ts. It boots the PostgreSQL layer like src/server.ts does, creates and
// starts a round, draws PT_DRAWS balls, prints one JSON line and then CRASHES: it exits without stop(), so no service.stopped is
// written, the round is left drawing and PostgreSQL drops the instance lock with the dead sessions.
// P5-B1: the parent (crash() in test/pg.bootRecovery.test.ts) migrates PT_SCHEMA and activates a deck there first. The round created
// here reads that deck (RoundService's default ActiveDeckLock); this process writes no deck.
// P5-C: before the start it saves the fixture pattern selection (test/helpers/patternFixture.ts: one round.patterns.set record).
import { ENTITLED } from './entitlement.ts';
import { loadTestDatabaseUrl } from '../../src/config.ts';
import { bootPostgres } from '../../src/db/bootPostgres.ts';
import { createPhysicalPool } from '../../src/db/postgres.ts';
import { DrawService } from '../../src/services/drawService.ts';
import { RoundService } from '../../src/services/roundService.ts';
import { selectPatterns } from './patternFixture.ts';

const env = process.env;
const target = loadTestDatabaseUrl(env); // same guards as every other test: port 5434, loopback, *_test
const schema = env['PT_SCHEMA'] ?? '';
const secret = env['PT_AUDIT_SECRET'] ?? '';
const n = Number(env['PT_DRAWS'] ?? '0');
const lockKey = [Number(env['PT_LOCK_A']), Number(env['PT_LOCK_B'])] as const;
const instanceLockKey = [Number(env['PT_INSTANCE_LOCK_A']), Number(env['PT_INSTANCE_LOCK_B'])] as const;
if (!target || !/^pt_[0-9a-f]{12}$/.test(schema) || !instanceLockKey.every(Number.isInteger) || !Number.isInteger(n)) {
  throw new Error('crashChild: bad environment');
}

const pg = await bootPostgres(
  { databaseUrl: target.url, databasePoolMax: 2, auditSecret: secret, nodeEnv: 'test' },
  { createPool: (o) => createPhysicalPool({ ...o, searchPath: schema }), lockKey, instanceLockKey },
);
const rounds = new RoundService({ entitlement: ENTITLED, uow: pg.uow, db: pg.pool, sales: { countActiveSales: async () => 1 }, commission: { approvedOperatorBp: async () => 1500 } });
const draws = new DrawService({ uow: pg.uow, db: pg.pool });
const id = (await rounds.create({ actorId: 'op-1', drawMode: 'auto' })).id;
await selectPatterns({ pool: pg.pool }, { auditSecret: secret, roundId: id });
await rounds.start({ roundId: id, actorId: 'op-1' });
for (let i = 0; i < n; i += 1) await draws.drawNext({ roundId: id, actorId: 'op-2', expectedDrawCount: i });
console.log(JSON.stringify({ pid: process.pid, roundId: id, recoveredAtBoot: pg.recovery.recovered })); // eslint-disable-line no-console
process.exit(0); // the crash: no stop(), no service.stopped
