// The session of the HTTP write being handled (B3), carried through async calls with AsyncLocalStorage so the HTTP unit of work can
// fence its transaction on the token without every service passing the token along (decision F1).
//
//   run(fp, fn)   runs fn inside the session of the token with fingerprint fp (src/auth/bearer.ts tokenFingerprint). Used only by
//                 withSession in src/http/, around the handler call of a non-GET route.
//                   - nested, same fingerprint: the existing context is reused;
//                   - nested, a different fingerprint: SessionContextConflictError, fn never runs (G5). One request is one token.
//   current()     the session of the running code, or undefined outside any.
//
// Only the fingerprint is held, never the token. The context ends with fn: AsyncLocalStorage.run gives it to fn and to everything fn
// starts (awaits, timers, promises created inside), and to nothing that started before or after. Boot, recovery, the hub and every
// timer started at boot or by a GET stream therefore run without one, and the boot unit of work refuses to run inside one (G6).
import { AsyncLocalStorage } from 'node:async_hooks';

export interface SessionContext {
  readonly fp: string;
  // B3b: present (true) only for a Physical session token: the HTTP unit of work then also checks that the session may still act.
  readonly local?: true;
  // B3b: POST /logout of a Physical token: the unit of work checks only that the session is still open (LOGOUT_FENCE_SQL).
  readonly logoutOnly?: true;
}

const FINGERPRINT_RE = /^[0-9a-f]{64}$/;
const storage = new AsyncLocalStorage<SessionContext>();

export class SessionContextError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'SessionContextError';
  }
}

// A nested run with another token's fingerprint: refused, nothing runs. HTTP 500.
export class SessionContextConflictError extends SessionContextError {
  readonly code = 'session_context_conflict';
  constructor() {
    super('a session context is already active for another token');
    this.name = 'SessionContextConflictError';
  }
}

export function run<T>(fp: string, fn: () => T, opts: { readonly local?: boolean; readonly logoutOnly?: boolean } = {}): T {
  if (typeof fp !== 'string' || !FINGERPRINT_RE.test(fp)) throw new SessionContextError('not a token fingerprint');
  const active = storage.getStore();
  if (active !== undefined) {
    if (active.fp !== fp) throw new SessionContextConflictError();
    return fn(); // same token: reuse the context
  }
  const ctx: SessionContext = opts.local !== true ? { fp } : opts.logoutOnly === true ? { fp, local: true, logoutOnly: true } : { fp, local: true };
  return storage.run(Object.freeze(ctx), fn);
}

export function current(): SessionContext | undefined {
  return storage.getStore();
}
