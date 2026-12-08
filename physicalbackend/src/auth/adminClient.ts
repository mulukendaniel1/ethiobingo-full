// Server-to-server call to the existing admin API (GET <PHYSICAL_ADMIN_API_URL>/me).
// The token goes ONLY in the Authorization header and the URL is fixed from configuration,
// so no request input can change where the token is sent.
import type { AdminIdentity, UnavailableReason } from './types.ts';

export type RejectionCause = 'duplicate_session' | 'forbidden';

export type UpstreamOutcome =
  | { readonly kind: 'valid'; readonly identity: AdminIdentity }
  // A CONFIRMED rejection, matched on the exact error text the admin API sends.
  | { readonly kind: 'rejected'; readonly cause: RejectionCause }
  // 401 "Invalid token". The admin API uses this text for a bad signature, an expired token AND any
  // database failure, so it proves nothing by itself. The caller decides using the token's own expiry.
  | { readonly kind: 'invalid_token' }
  | { readonly kind: 'unavailable'; readonly reason: UnavailableReason; readonly status?: number };

export interface AdminClientOptions {
  readonly meUrl: string;
  readonly timeoutMs: number;
  readonly fetchImpl: typeof fetch;
}

// Exact texts sent by the admin API's auth middleware. Matching is case-sensitive and exact on purpose:
// if the admin API ever rewords one, the reply becomes "ambiguous" and fails closed (503), never open.
const ERR_DUPLICATE_SESSION = 'Duplicate session detected';
const ERR_INVALID_TOKEN = 'Invalid token';
const ERR_FORBIDDEN = 'Forbidden';

const MAX_BODY_BYTES = 16 * 1024;
const USER_ID_RE = /^[A-Za-z0-9_-]{1,64}$/;

// Keeps id and isMainAdmin and drops everything else (email, Telegram id, names...).
export function parseMeBody(text: string): AdminIdentity | null {
  let data: unknown;
  try {
    data = JSON.parse(text);
  } catch {
    return null;
  }
  if (typeof data !== 'object' || data === null || Array.isArray(data)) return null;
  const user = (data as Record<string, unknown>)['user'];
  if (typeof user !== 'object' || user === null || Array.isArray(user)) return null;
  const id = (user as Record<string, unknown>)['id'];
  const isMainAdmin = (user as Record<string, unknown>)['isMainAdmin'];
  if (typeof id !== 'string' || !USER_ID_RE.test(id)) return null;
  if (typeof isMainAdmin !== 'boolean') return null;
  return Object.freeze({ userId: id, isMainAdmin });
}

function errorTextOf(body: string | null): string | null {
  if (body === null) return null;
  try {
    const data: unknown = JSON.parse(body);
    if (typeof data === 'object' && data !== null && !Array.isArray(data)) {
      const text = (data as Record<string, unknown>)['error'];
      if (typeof text === 'string') return text;
    }
  } catch {
    // not JSON
  }
  return null;
}

// Rejects when the signal fires, even if the underlying fetch or stream ignores the signal.
function abortable<T>(signal: AbortSignal, p: Promise<T>): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    if (signal.aborted) {
      reject(new Error('aborted'));
      return;
    }
    const onAbort = () => reject(new Error('aborted'));
    signal.addEventListener('abort', onAbort, { once: true });
    p.then(
      (v) => {
        signal.removeEventListener('abort', onAbort);
        resolve(v);
      },
      (e: unknown) => {
        signal.removeEventListener('abort', onAbort);
        reject(e);
      },
    );
  });
}

async function readBodyLimited(response: Response, signal: AbortSignal): Promise<string | null> {
  if (!response.body) return '';
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await abortable(signal, reader.read());
      if (done) break;
      total += value.byteLength;
      if (total > MAX_BODY_BYTES) return null;
      chunks.push(value);
    }
  } finally {
    reader.cancel().catch(() => undefined); // best effort, also frees a stalled stream
  }
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks));
  } catch {
    return null;
  }
}

function discard(response: Response): void {
  response.body?.cancel().catch(() => undefined);
}

export async function validateWithAdminApi(token: string, opts: AdminClientOptions): Promise<UpstreamOutcome> {
  const controller = new AbortController();
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    controller.abort();
  }, opts.timeoutMs);
  try {
    let response: Response;
    try {
      response = await abortable(
        controller.signal,
        opts.fetchImpl(opts.meUrl, {
          method: 'GET',
          headers: { Authorization: `Bearer ${token}`, Accept: 'application/json' },
          redirect: 'manual', // a redirect must never carry the token somewhere else
          signal: controller.signal,
        }),
      );
    } catch {
      return { kind: 'unavailable', reason: timedOut ? 'timeout' : 'network' };
    }

    const status = response.status;
    if (status === 401 || status === 403) {
      let rejectionBody: string | null;
      try {
        rejectionBody = await readBodyLimited(response, controller.signal);
      } catch {
        return { kind: 'unavailable', reason: timedOut ? 'timeout' : 'network' };
      }
      const errorText = errorTextOf(rejectionBody);
      if (status === 401 && errorText === ERR_DUPLICATE_SESSION) return { kind: 'rejected', cause: 'duplicate_session' };
      if (status === 401 && errorText === ERR_INVALID_TOKEN) return { kind: 'invalid_token' };
      if (status === 403 && errorText === ERR_FORBIDDEN) return { kind: 'rejected', cause: 'forbidden' };
      // Anything else (a proxy page, a reworded message, "Not authenticated") is not proof of anything.
      return { kind: 'unavailable', reason: 'ambiguous_rejection', status };
    }
    if (status >= 300 && status < 400) {
      discard(response);
      return { kind: 'unavailable', reason: 'redirect', status };
    }
    if (status >= 500) {
      discard(response);
      return { kind: 'unavailable', reason: 'upstream_5xx', status };
    }
    if (status !== 200) {
      discard(response);
      return { kind: 'unavailable', reason: 'unexpected_status', status };
    }

    let text: string | null;
    try {
      text = await readBodyLimited(response, controller.signal);
    } catch {
      return { kind: 'unavailable', reason: timedOut ? 'timeout' : 'network' };
    }
    if (text === null) return { kind: 'unavailable', reason: 'malformed_response' };
    const identity = parseMeBody(text);
    if (!identity) return { kind: 'unavailable', reason: 'malformed_response' };
    return { kind: 'valid', identity };
  } finally {
    clearTimeout(timer);
  }
}
