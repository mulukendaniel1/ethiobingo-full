// Redaction helpers shared by the logger and the audit chain.
// Goal: secrets never reach logs, audit records or test output.

export const REDACTED = '[redacted]';

const SENSITIVE_WORDS = new Set([
  'secret',
  'token',
  'password',
  'passwd',
  'pin',
  'authorization',
  'cookie',
  'signature',
  'hmac',
  'seed',
  'salt',
  'sequence',
  'key',
  'credential',
  'credentials',
]);

function keyWords(key: string): string[] {
  return key
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter(Boolean);
}

// Words whose hash is still a secret: a password or PIN hash can be attacked
// offline, so passwordHash and password_hash are masked like the password.
const SECRET_HASH_WORDS = new Set(['password', 'passwd', 'pin', 'secret', 'credential', 'credentials']);

// A key is sensitive when any of its words is in the list, unless the key ends
// in "hash" or "digest" (a commitment such as seedHash is safe and useful) and
// names no password, PIN, secret or credential.
export function isSensitiveKey(key: string): boolean {
  const words = keyWords(key);
  if (words.length === 0) return false;
  const last = words[words.length - 1];
  if (last === 'hash' || last === 'digest') return words.some((w) => SECRET_HASH_WORDS.has(w));
  return words.some((w) => SENSITIVE_WORDS.has(w));
}

const BEARER_RE = /Bearer\s+[A-Za-z0-9._~+/=-]+/gi;
const JWT_RE = /eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]*/g;
const URI_USERINFO_RE = /\b([a-z][a-z0-9+.-]*:\/\/)[^\s/@]+@/gi;
// Encoded password and PIN hashes, wherever they appear in a string:
// Argon2 PHC strings ($argon2id$v=19$m=..,t=..,p=..$salt$hash, also argon2i
// and argon2d) and the scrypt$N$r$p$salt$hash format of the PIN hashes.
const ARGON2_HASH_RE = /\$argon2(?:id|i|d)\$[A-Za-z0-9=,$+/._-]+/g;
const SCRYPT_HASH_RE = /\bscrypt\$[0-9]+\$[0-9]+\$[0-9]+\$[A-Za-z0-9+/=_-]+\$[A-Za-z0-9+/=_-]+/g;

export function scrubString(input: string): string {
  return input
    .replace(BEARER_RE, `Bearer ${REDACTED}`)
    .replace(JWT_RE, REDACTED)
    .replace(URI_USERINFO_RE, `$1${REDACTED}@`)
    .replace(ARGON2_HASH_RE, REDACTED)
    .replace(SCRYPT_HASH_RE, REDACTED);
}

const MAX_DEPTH = 8;

export function redactDeep(value: unknown, depth = 0): unknown {
  if (depth > MAX_DEPTH) return '[truncated]';
  if (value === null || typeof value === 'boolean') return value;
  if (value === undefined) return undefined;
  if (typeof value === 'number') return Number.isFinite(value) ? value : String(value);
  if (typeof value === 'bigint') return value.toString();
  if (typeof value === 'string') return scrubString(value);
  if (Array.isArray(value)) return value.map((v) => redactDeep(v, depth + 1));
  if (value instanceof Error) return { name: value.name, message: scrubString(value.message) };
  if (typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      out[k] = isSensitiveKey(k) ? REDACTED : redactDeep(v, depth + 1);
    }
    return out;
  }
  return `[${typeof value}]`;
}
