// Minimal protected endpoint that proves the guard works end to end.
// It returns only what the service knows about the caller: user id and main-admin flag.
import { guardRequest, jsonResponse, type GuardOptions } from '../auth/guard.ts';
import type { AdminAuthenticator } from '../auth/authenticator.ts';

export function createIdentityHandler(auth: AdminAuthenticator, opts: GuardOptions = {}): (request: Request) => Promise<Response> {
  return async (request) => {
    const guarded = await guardRequest(auth, request, opts);
    if (!guarded.ok) return guarded.response;
    return jsonResponse(200, { userId: guarded.identity.userId, isMainAdmin: guarded.identity.isMainAdmin });
  };
}
