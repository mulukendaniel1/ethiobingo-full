// Applies pending SQL migrations to PHYSICAL_DATABASE_URL. Run with: bun run db:migrate
// It connects to PostgreSQL only. It never touches MongoDB or Redis.
import { loadConfig } from '../config.ts';
import { log } from '../lib/log.ts';
import { loadMigrations, runMigrations } from './migrate.ts';
import { createPhysicalPool, validateConnection } from './postgres.ts';

async function main(): Promise<number> {
  const cfg = loadConfig();
  if (!cfg.databaseUrl) {
    log.error('PHYSICAL_DATABASE_URL is not set. Nothing to migrate.');
    return 2;
  }
  const url = new URL(cfg.databaseUrl);
  const database = decodeURIComponent(url.pathname.replace(/^\//, ''));
  const pool = createPhysicalPool({ url: cfg.databaseUrl, max: 2, applicationName: 'physicalbackend_migrate' });
  try {
    const info = await validateConnection(pool, { database });
    log.info('connected for migration', { database: info.database, serverVersionNum: info.serverVersionNum });
    const known = loadMigrations().map((m) => m.id);
    const result = await runMigrations(pool);
    log.info('migrations done', { known, applied: result.applied, alreadyApplied: result.alreadyApplied });
    return 0;
  } catch (err) {
    log.error('migration failed', { error: err instanceof Error ? err.message : 'unknown error' });
    return 1;
  } finally {
    await pool.end();
  }
}

process.exit(await main());
