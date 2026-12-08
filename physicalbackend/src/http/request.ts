// Request body and parameter validation (operator dashboard B2). Routes never read a body any other way.
//   - JSON only (Content-Type application/json), at most MAX_BODY_BYTES, strict UTF-8, a plain object.
//   - Only the fields a route names are accepted. Anything else (role, isMainAdmin, permissions, actorId, __proto__ ...) is refused
//     with 400, so the client can never supply who it is or what it may do: that comes from the guard alone.
//   - Error messages never quote the body: a JSON parse error's own text can contain the input, so it is dropped.
export const MAX_BODY_BYTES = 8 * 1024;
const ID_RE = /^[A-Za-z0-9_.:-]{1,64}$/;
const FIELD_NAME_RE = /^[A-Za-z][A-Za-z0-9_]{0,39}$/;

export type RequestInputCode = 'unsupported_media_type' | 'body_too_large' | 'invalid_json' | 'invalid_body' | 'unknown_field' | 'invalid_parameter';

export class RequestInputError extends Error {
  readonly status: 400 | 413 | 415;
  readonly code: RequestInputCode;
  readonly field: string | null;
  constructor(status: 400 | 413 | 415, code: RequestInputCode, message: string, field: string | null = null) {
    super(message);
    this.name = 'RequestInputError';
    this.status = status;
    this.code = code;
    this.field = field !== null && FIELD_NAME_RE.test(field) ? field : null;
  }
}

async function readLimited(request: Request, max: number): Promise<Uint8Array> {
  const declared = request.headers.get('content-length');
  if (declared !== null && /^[0-9]+$/.test(declared) && Number(declared) > max) throw new RequestInputError(413, 'body_too_large', `the body must be at most ${max} bytes`);
  if (request.body === null) return new Uint8Array(0);
  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > max) {
      await reader.cancel().catch(() => {});
      throw new RequestInputError(413, 'body_too_large', `the body must be at most ${max} bytes`);
    }
    chunks.push(value);
  }
  const out = new Uint8Array(size);
  let at = 0;
  for (const c of chunks) {
    out.set(c, at);
    at += c.byteLength;
  }
  return out;
}

// The body as a plain object holding only `allowed` fields (each may be absent; the service checks values).
export async function readJsonObject(request: Request, allowed: readonly string[]): Promise<Record<string, unknown>> {
  const type = (request.headers.get('content-type') ?? '').split(';')[0]!.trim().toLowerCase();
  if (type !== 'application/json') throw new RequestInputError(415, 'unsupported_media_type', 'the body must be JSON (Content-Type: application/json)');
  const bytes = await readLimited(request, MAX_BODY_BYTES);
  let text: string;
  try {
    text = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  } catch {
    throw new RequestInputError(400, 'invalid_json', 'the body is not valid UTF-8');
  }
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    throw new RequestInputError(400, 'invalid_json', 'the body is not valid JSON');
  }
  if (typeof value !== 'object' || value === null || Array.isArray(value)) throw new RequestInputError(400, 'invalid_body', 'the body must be a JSON object');
  const out: Record<string, unknown> = Object.create(null);
  for (const k of Object.keys(value)) {
    if (!allowed.includes(k)) throw new RequestInputError(400, 'unknown_field', 'the body has a field this request does not accept', k);
    out[k] = (value as Record<string, unknown>)[k];
  }
  return out;
}

// A path parameter that names a user, a round or a setting: the same character rules as the database ids.
export function idParam(value: unknown, name: string): string {
  if (typeof value !== 'string' || !ID_RE.test(value)) throw new RequestInputError(400, 'invalid_parameter', `${name} must be 1 to 64 characters: letters, digits, _ . : -`, name);
  return value;
}

// The optional ?limit= of a list request (Stage 4H): null when absent, otherwise a plain decimal whole number. The service checks the
// range. Other query parameters are ignored: nothing in the query takes part in who the caller is or what they may do.
export function limitParam(request: Request): number | null {
  const raw = new URL(request.url).searchParams.get('limit');
  if (raw === null) return null;
  if (!/^[0-9]{1,4}$/.test(raw)) throw new RequestInputError(400, 'invalid_parameter', 'limit must be a whole number', 'limit');
  return Number(raw);
}
