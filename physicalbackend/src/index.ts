// The entry point: load the config, create the lifecycle, handle signals, start the server (src/server.ts). Nothing else.
// Boot only. Nothing starts a game loop and nothing here imports online-game code.
// PostgreSQL is the primary database. There is no MongoDB connection and no fallback to one.
import { describeConfig, loadConfig } from './config.ts';
import { createLifecycle } from './lifecycle.ts';
import { log } from './lib/log.ts';
import { SHUTDOWN_LIMIT_MS, startServer } from './server.ts';

const lifecycle = createLifecycle({ exit: (code) => process.exit(code), timeoutMs: SHUTDOWN_LIMIT_MS });
process.on('SIGINT', () => void lifecycle.shutdown('SIGINT'));
process.on('SIGTERM', () => void lifecycle.shutdown('SIGTERM'));

try {
  const cfg = loadConfig();
  log.info('physicalbackend starting', describeConfig(cfg));
  await startServer(cfg, lifecycle);
} catch (err) {
  log.error('startup failed', { error: err instanceof Error ? err.message : 'unknown error' });
  await lifecycle.shutdown('startup failed', 1); // stops whatever had already started, then exits with code 1
}
