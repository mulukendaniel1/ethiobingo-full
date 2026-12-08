// Barriers for the B3 revocation tests: hold a transaction at a chosen point, see from outside when another one is waiting for a
// session fence lock, and run the approved write and logout shapes through the real UnitOfWork.
import { fence, revoke, type RevokeInput } from '../../src/db/revocationRepository.ts';
import type { SqlPool } from '../../src/db/pgTypes.ts';
import { UnitOfWork } from '../../src/db/unitOfWork.ts';

export const SECRET = 'test-audit-secret-0123456789abcdef-b3rev';
export const USER = 'u-1001';
export const uow = (pool: SqlPool) => new UnitOfWork({ pool, auditSecret: SECRET });

export interface Gate {
  readonly open: () => void;
  readonly wait: () => Promise<void>;
}
export function gate(): Gate {
  let open!: () => void;
  const p = new Promise<void>((r) => (open = r));
  return { open, wait: () => p };
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

// Session fence locks are the only single-bigint advisory locks (objsubid 1) the application takes.
export async function fenceLocks(pool: SqlPool, granted: boolean): Promise<number> {
  const r = await pool.query(`SELECT count(*)::int AS n FROM pg_locks WHERE locktype = 'advisory' AND objsubid = 1 AND granted = $1`, [granted]);
  return Number(r.rows[0]?.['n']);
}

export async function untilWaiting(pool: SqlPool, n = 1, timeoutMs = 4000): Promise<void> {
  const end = Date.now() + timeoutMs;
  while ((await fenceLocks(pool, false)) < n) {
    if (Date.now() > end) throw new Error(`no transaction waited for a fence lock within ${timeoutMs} ms`);
    await sleep(5);
  }
}

export async function untilNoFenceLocks(pool: SqlPool, timeoutMs = 4000): Promise<void> {
  const end = Date.now() + timeoutMs;
  while ((await fenceLocks(pool, true)) + (await fenceLocks(pool, false)) > 0) {
    if (Date.now() > end) throw new Error('fence locks still held');
    await sleep(5);
  }
}

export class WriteRefused extends Error {
  constructor() {
    super('refused: the session is revoked');
    this.name = 'WriteRefused';
  }
}

// The approved HTTP write shape: shared fence first, then the business change (here only its audit record). Returns the audit seq.
export function write(pool: SqlPool, fp: string, opts: { held?: () => Promise<void>; actor?: string } = {}): Promise<number> {
  return uow(pool).run(async (tx) => {
    if ((await fence(tx, fp, 'shared')) === 'revoked') throw new WriteRefused();
    await opts.held?.();
    return (await tx.audit.append({ actorId: opts.actor ?? USER, action: 'b3.test.write', payload: {} })).seq;
  });
}

// The approved logout shape. `held` runs after the revocation and its audit record, before COMMIT. Returns the audit seq.
export function logout(pool: SqlPool, input: Partial<RevokeInput> & { fp: string }, opts: { held?: () => Promise<void> } = {}): Promise<number> {
  return uow(pool).run(async (tx) => {
    await revoke(tx, { userId: USER, expiresAt: new Date(Date.now() + 86_400_000), ...input });
    await opts.held?.();
    const r = await tx.query(`SELECT max(seq)::int AS n FROM physical_audit WHERE action = 'session.revoked' AND xmin = pg_current_xact_id()::xid`);
    return Number(r.rows[0]?.['n']);
  });
}
