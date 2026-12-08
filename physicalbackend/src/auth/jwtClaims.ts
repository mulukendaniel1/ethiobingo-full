// Local, UNVERIFIED reading of a JWT header and payload.
// The signature is NOT checked here (only the admin API can do that), so nothing read here
// may EVER grant access. It is used for exactly two things, both of which can only make the
// service stricter: refusing a token early (expired or not a JWT we could accept) and
// shortening how long a successful check is cached.

const ALLOWED_ALGS = new Set(['HS256', 'HS384', 'HS512']); // the admin API signs with a shared secret

export type TokenInspection =
  | { readonly ok: true; readonly expiresAtMs: number | null } // null: the token carries no exp claim
  | { readonly ok: false };

function decodeSegment(segment: string): Record<string, unknown> | null {
  let text: string;
  try {
    text = new TextDecoder('utf-8', { fatal: true }).decode(Buffer.from(segment, 'base64url'));
  } catch {
    return null;
  }
  let data: unknown;
  try {
    data = JSON.parse(text);
  } catch {
    return null;
  }
  if (typeof data !== 'object' || data === null || Array.isArray(data)) return null;
  return data as Record<string, unknown>;
}

export function inspectToken(token: string): TokenInspection {
  const parts = token.split('.');
  if (parts.length !== 3) return { ok: false };
  const header = decodeSegment(parts[0] ?? '');
  const payload = decodeSegment(parts[1] ?? '');
  if (!header || !payload) return { ok: false };
  const alg = header['alg'];
  if (typeof alg !== 'string' || !ALLOWED_ALGS.has(alg)) return { ok: false };
  const exp = payload['exp'];
  if (exp === undefined) return { ok: true, expiresAtMs: null };
  // exp is in SECONDS. A value above 1e11 is almost certainly milliseconds, so it is refused.
  if (typeof exp !== 'number' || !Number.isFinite(exp) || exp <= 0 || exp > 1e11) return { ok: false };
  return { ok: true, expiresAtMs: exp * 1000 };
}
