// P5-C test fixture: a winning pattern selection for a selling round, so the round can start (migration 0009 refuses a start
// without one, and RoundService.start answers patterns_not_set).
//
//   await useGameFixture(f, { auditSecret: SECRET });
//   const round = await rounds.create(...);
//   await selectPatterns(f, { auditSecret: SECRET, roundId: round.id });
//
// Service path: selectPatterns saves revision 1 through PatternService (actor admin-fixture), so its audit record is real and passes
// the 0009 commit check. It writes exactly PATTERN_FIXTURE_AUDIT_RECORDS record per call.
// SQL path: insertSelectionSql writes the same revision and audit record on a client that is already inside a transaction (tests that
// drive physical_rounds with direct SQL). The caller commits.
// Both work only through the test's own pt_<random> schema (f.pool, or a client of it).
// Tests written before P5-C that start rounds through a RoundService: selectingBeforeStart(svc, pool, secret) returns the same service
// whose start() first saves ['row1'] when the round is selling and has no selection (one more record, PATTERN_FIXTURE_AUDIT_RECORDS),
// and otherwise changes nothing, so a refused start (not found, wrong state, no sales) is refused exactly as before.
import { PostgresAuditStore } from '../../src/db/postgresAuditStore.ts';
import type { SqlPool, SqlQueryable } from '../../src/db/pgTypes.ts';
import { UnitOfWork } from '../../src/db/unitOfWork.ts';
import type { PatternId } from '../../src/domain/patterns.ts';
import { AuditLog } from '../../src/lib/audit.ts';
import { PatternService, PATTERNS_SET_ACTION } from '../../src/services/patternService.ts';
import { FIXTURE_ACTOR } from './gameFixture.ts';
import type { RoundService } from '../../src/services/roundService.ts';
import type { FreshSchema } from './pgTestDb.ts';

export const PATTERN_FIXTURE_PATTERNS: readonly PatternId[] = ['row1'];
// Audit records one selectPatterns or insertSelectionSql call writes: round.patterns.set.
export const PATTERN_FIXTURE_AUDIT_RECORDS = 1;

export interface PatternFixtureOptions {
  readonly auditSecret: string; // the test's own secret: the record joins the same audit chain
  readonly roundId: string;
  readonly patterns?: readonly PatternId[]; // default ['row1']
  readonly actorId?: string; // default admin-fixture
  readonly clientRequestId?: string; // default pfx-<roundId>, made safe
}

const requestIdFor = (roundId: string) => `pfx-${roundId.replace(/[^A-Za-z0-9_-]/g, '_')}`.padEnd(8, '_').slice(0, 64);

export async function selectPatterns(f: Pick<FreshSchema, 'pool'>, opts: PatternFixtureOptions): Promise<{ readonly revision: number }> {
  const uow = new UnitOfWork({ pool: f.pool, auditSecret: opts.auditSecret });
  const svc = new PatternService({ uow, db: f.pool });
  const current = await svc.get(opts.roundId, { withPrevious: false });
  const r = await svc.set({
    actorId: opts.actorId ?? FIXTURE_ACTOR,
    roundId: opts.roundId,
    patterns: opts.patterns ?? PATTERN_FIXTURE_PATTERNS,
    expectedRevision: current.selection.revision,
    clientRequestId: opts.clientRequestId ?? `${requestIdFor(opts.roundId)}-${current.selection.revision + 1}`.slice(0, 64),
  });
  return { revision: r.selection.revision };
}

// On a client inside an open transaction: the next revision and its round.patterns.set record, as PatternService writes them.
export async function insertSelectionSql(client: SqlQueryable, opts: PatternFixtureOptions): Promise<{ readonly revision: number }> {
  const patterns = [...(opts.patterns ?? PATTERN_FIXTURE_PATTERNS)];
  const actorId = opts.actorId ?? FIXTURE_ACTOR;
  const next = await client.query('SELECT COALESCE(max(revision), 0)::int + 1 AS n FROM physical_round_patterns WHERE round_id = $1', [opts.roundId]);
  const revision = Number(next.rows[0]?.['n']);
  const requestId = opts.clientRequestId ?? `${requestIdFor(opts.roundId)}-s${revision}`.slice(0, 64);
  await client.query(
    'INSERT INTO physical_round_patterns (round_id, revision, patterns, set_by, client_request_id) VALUES ($1, $2, $3::text[], $4, $5)',
    [opts.roundId, revision, patterns, actorId, requestId],
  );
  await new AuditLog(new PostgresAuditStore(client as never), opts.auditSecret).append({
    actorId, action: PATTERNS_SET_ACTION, roundId: opts.roundId, payload: { roundId: opts.roundId, revision, patterns },
  });
  return { revision };
}

// Saves the fixture selection when the round exists, is selling and has none. Returns whether it wrote one. A round that stops
// selling in between (a concurrent cancel or start) refuses the save with patterns_locked: then nothing is saved, and the start
// that follows reports its own refusal, exactly as before P5-C.
export async function ensurePatterns(pool: SqlPool, auditSecret: string, roundId: string): Promise<boolean> {
  const r = await pool.query(
    `SELECT r.state = 'selling' AND NOT EXISTS (SELECT 1 FROM physical_round_patterns p WHERE p.round_id = r.id) AS needed FROM physical_rounds r WHERE r.id = $1`,
    [roundId],
  );
  if (r.rows[0]?.['needed'] !== true) return false;
  try {
    await selectPatterns({ pool }, { auditSecret, roundId });
  } catch (err) {
    if ((err as { code?: unknown }).code === 'patterns_locked') return false;
    throw err;
  }
  return true;
}

export function selectingBeforeStart(svc: RoundService, pool: SqlPool, auditSecret: string): RoundService {
  return new Proxy(svc, {
    get(target, key) {
      if (key === 'start') {
        return async (cmd: Parameters<RoundService['start']>[0]) => {
          if (typeof cmd?.roundId === 'string') await ensurePatterns(pool, auditSecret, cmd.roundId);
          return target.start(cmd);
        };
      }
      const v = Reflect.get(target, key, target) as unknown;
      return typeof v === 'function' ? (v as (...a: unknown[]) => unknown).bind(target) : v;
    },
  });
}
