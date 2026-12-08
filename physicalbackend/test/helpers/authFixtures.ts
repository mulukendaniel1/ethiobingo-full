import { randomBytes } from 'node:crypto';
import assert from 'node:assert/strict';

const b64 = (v: unknown) => Buffer.from(typeof v === 'string' ? v : JSON.stringify(v)).toString('base64url');

// Everything here is generated at run time. No token-shaped literal lives in the repo.
export interface TokenOptions {
  // Expiry in epoch milliseconds. Default: one hour from the real clock. null means NO exp claim at all.
  expMs?: number | null;
  alg?: string;
  payload?: Record<string, unknown>;
}

export function makeToken(opts: TokenOptions = {}): string {
  const expMs = opts.expMs === undefined ? Date.now() + 3_600_000 : opts.expMs;
  const payload = { id: randomBytes(6).toString('hex'), ...(expMs === null ? {} : { exp: expMs / 1000 }), ...(opts.payload ?? {}) };
  return `${b64({ alg: opts.alg ?? 'HS256', typ: 'JWT' })}.${b64(payload)}.${randomBytes(24).toString('base64url')}`;
}

// A token with an arbitrary header and payload, to test how malformed tokens are treated.
export function makeRawToken(header: unknown, payload: unknown): string {
  return `${b64(header)}.${b64(payload)}.${randomBytes(24).toString('base64url')}`;
}

export function makeUserId(): string {
  return randomBytes(12).toString('hex');
}

export interface MeUser {
  id: string;
  isMainAdmin: boolean;
  email: string;
  telegramId: number;
  firstName: string;
  username: string;
}

// What the real admin API returns: more than we keep. Tests prove the extras are dropped.
export function makeUser(over: Partial<MeUser> = {}): MeUser {
  const tag = randomBytes(5).toString('hex');
  return {
    id: makeUserId(),
    isMainAdmin: false,
    email: `person-${tag}@example.invalid`,
    telegramId: 1_000_000_000 + Math.floor(Math.random() * 1_000_000),
    firstName: `First${tag}`,
    username: `user_${tag}`,
    ...over,
  };
}

export function jsonResp(status: number, body: unknown): Response {
  return new Response(typeof body === 'string' ? body : JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
}

export interface RecordedCall {
  url: string;
  method: string;
  headers: Record<string, string>;
  redirect: string | undefined;
  hasSignal: boolean;
}

export function recordingFetch(handler: (call: RecordedCall, index: number) => Response | Promise<Response>) {
  const calls: RecordedCall[] = [];
  const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
    const raw = init?.headers;
    const headers: Record<string, string> = {};
    if (raw instanceof Headers) raw.forEach((v, k) => (headers[k.toLowerCase()] = v));
    else if (raw && !Array.isArray(raw)) for (const [k, v] of Object.entries(raw)) headers[k.toLowerCase()] = String(v);
    const call: RecordedCall = { url: String(input), method: init?.method ?? 'GET', headers, redirect: init?.redirect, hasSignal: init?.signal instanceof AbortSignal };
    calls.push(call);
    return handler(call, calls.length - 1);
  }) as typeof fetch;
  return { fetchImpl, calls };
}

// A fetch that never answers. It rejects only if the caller's signal aborts (when honorSignal is true).
export function hangingFetch(honorSignal = true) {
  return (async (_input: string | URL | Request, init?: RequestInit) =>
    new Promise<Response>((_resolve, reject) => {
      if (honorSignal) init?.signal?.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError')), { once: true });
    })) as typeof fetch;
}

export function captureLogger() {
  const lines: string[] = [];
  return {
    lines,
    logger: { warn: (message: string, fields?: Record<string, unknown>) => void lines.push(JSON.stringify({ message, fields: fields ?? {} })) },
  };
}

export function assertNoneOf(haystack: string, needles: Array<string | number>, what: string): void {
  for (const n of needles) assert.ok(!haystack.includes(String(n)), `${what} contains a value it must never contain`);
}
