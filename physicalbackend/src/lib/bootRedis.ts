// UNVERIFIED in Phase 2: composes the adapter with the prefix wrapper.
import type { Redis } from 'ioredis';
import { ioredisBackend } from './redisAdapter.ts';
import { PhysicalRedis } from './redis.ts';

export function createPhysicalRedisFrom(client: Redis): PhysicalRedis {
  return new PhysicalRedis(ioredisBackend(client));
}
