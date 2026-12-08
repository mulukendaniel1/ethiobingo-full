// Runs as a SEPARATE OS PROCESS from test/pg.instanceLock.test.ts. It takes the instance lock with the key from the environment,
// prints one JSON line {"locked":true,"pid":...,"backendPid":...} and then holds the lock until it is killed. Killing it is a crash:
// the lock must come free without any release() call.
import { loadTestDatabaseUrl } from '../../src/config.ts';
import { acquireInstanceLock } from '../../src/db/instanceLock.ts';
import { createPhysicalPool } from '../../src/db/postgres.ts';

const env = process.env;
const target = loadTestDatabaseUrl(env); // the same guards as every other test: port 5434, loopback, *_test
const key = [Number(env['PT_INSTANCE_LOCK_A']), Number(env['PT_INSTANCE_LOCK_B'])] as const;
if (!target || !Number.isInteger(key[0]) || !Number.isInteger(key[1])) throw new Error('holdChild: bad environment');

const lock = await acquireInstanceLock({ url: target.url, createPool: createPhysicalPool, key, heartbeatMs: 1000, onLost: () => process.exit(3) });
console.log(JSON.stringify({ locked: true, pid: process.pid, backendPid: lock.backendPid })); // eslint-disable-line no-console
setInterval(() => {}, 60_000); // hold until killed
