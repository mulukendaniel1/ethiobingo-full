// B1: readers for the new-business check (src/db/entitlementRepository.ts EntitlementReader) in tests that construct RoundService or
// SaleService directly to test something else (sales, draws, decks, history...). The services enforce by default with the PostgreSQL
// reader, so those tests opt out explicitly with ENTITLED. The check itself is tested in test/domain.newBusiness.unit.test.ts,
// test/service.newBusiness.unit.test.ts and test/pg.newBusiness.test.ts, and the HTTP helper (httpAccess.ts) keeps the real reader.
import type { EntitlementFacts, EntitlementReader } from '../../src/db/entitlementRepository.ts';

// An allowlisted operator, gate off, never suspended: every check passes.
export const ENTITLED: EntitlementReader = async () => ({ onAllowlist: true, gateEnabled: false, subscription: null, now: new Date() });

// A reader that answers fixed facts and records every call.
export function fixedEntitlement(facts: Partial<EntitlementFacts>): EntitlementReader & { readonly calls: string[] } {
  const calls: string[] = [];
  const read = async (_db: unknown, userId: string): Promise<EntitlementFacts> => {
    calls.push(userId);
    return { onAllowlist: true, gateEnabled: false, subscription: null, now: new Date(), ...facts };
  };
  return Object.assign(read, { calls });
}
