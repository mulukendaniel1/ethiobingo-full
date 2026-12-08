import { createAdminAuthenticator } from '../../src/auth/authenticator.ts';
import { PhysicalRedis } from '../../src/lib/redis.ts';
import { MemoryRedis } from './memoryRedis.ts';
import { FaultyRedis } from './faultyRedis.ts';
import { captureLogger, recordingFetch, type RecordedCall } from './authFixtures.ts';

export const T0 = 1_000_000; // a fake clock, in ms, shared by the authenticator and the in-memory Redis

export function setup(handler: (call: RecordedCall, i: number) => Response | Promise<Response>, over: Record<string, unknown> = {}) {
  const clock = { t: T0 };
  const mem = new MemoryRedis(() => clock.t);
  const faulty = new FaultyRedis(mem);
  const redis = new PhysicalRedis(faulty);
  const { fetchImpl, calls } = recordingFetch(handler);
  const cap = captureLogger();
  const auth = createAdminAuthenticator({ adminApiUrl: 'http://admin.test/api/admin', redis, fetchImpl, logger: cap.logger, now: () => clock.t, timeoutMs: 100, ...over });
  return { auth, calls, mem, faulty, clock, cap, redis };
}

export const req = (token: string, url = 'http://physical.test/auth/me') => new Request(url, { headers: { Authorization: `Bearer ${token}` } });

// keys of the dump grouped by kind: positive, negative, tombstone
export function kinds(dump: Record<string, unknown>): string[] {
  return Object.keys(dump).map((k) => k.split(':')[1]!).sort();
}
