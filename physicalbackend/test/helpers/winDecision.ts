// W2 test helper. Test schemas only: it works through f.pool, whose search_path is the test's own pt_<random> schema.
//
// From migration 0016 a round leaves win_pending for won only through the main admin's confirmation (WinDecisionService.confirm):
// the wins, the settlement, the pending payouts and the exact win.determined record, in one transaction. RoundService.declareWin
// with an empty payload is refused by the database. confirmWinForTest confirms every candidate of the round with the fingerprints
// stored for its cards, as the main admin would after comparing the paper cards. Schemas migrated up to 0015 or earlier keep using
// RoundService.declareWin.
import { PostgresMoneyRepository } from '../../src/db/moneyRepository.ts';
import type { RoundView } from '../../src/db/roundRepository.ts';
import { UnitOfWork } from '../../src/db/unitOfWork.ts';
import { WinDecisionService } from '../../src/services/winDecisionService.ts';
import type { FreshSchema } from './pgTestDb.ts';

export async function confirmWinForTest(
  f: Pick<FreshSchema, 'pool'>,
  opts: { readonly auditSecret: string; readonly roundId: string; readonly actorId?: string },
): Promise<RoundView> {
  const candidates = await new PostgresMoneyRepository(f.pool).decisionCandidates(opts.roundId);
  const wins = new WinDecisionService({ uow: new UnitOfWork({ pool: f.pool, auditSecret: opts.auditSecret }), db: f.pool });
  const d = await wins.confirm({
    actorId: opts.actorId ?? 'admin-1',
    roundId: opts.roundId,
    cards: candidates.map((c) => ({ cartela: c.cartelaNumber, fingerprint: c.fingerprint })),
  });
  return d.round;
}
