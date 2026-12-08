// scrypt hashing for operator PINs (node:crypto only, no dependency). Format stored in physical_operator_pins.pin_hash:
//   scrypt$<N>$<r>$<p>$<salt, base64url>$<hash, base64url>
// Hashing is asynchronous so the event loop keeps serving while it runs. verifyPin compares in constant time and returns false for
// any malformed or unsupported stored value: it never throws a message that could contain the hash.
// A six-digit PIN has only a million values, so the hash alone does not protect it: the attempt limit (5, then a 15 minute lock) is the
// real control, and the hash keeps a database copy from revealing PINs directly.
import { randomBytes, scrypt as scryptCb, timingSafeEqual, type ScryptOptions } from 'node:crypto';

export interface ScryptParams {
  readonly N: number;
  readonly r: number;
  readonly p: number;
}

// 2^15 x 8 x 1: 32 MiB per hash, tens of milliseconds on a laptop.
export const PIN_SCRYPT: ScryptParams = { N: 32768, r: 8, p: 1 };
const SALT_BYTES = 16;
const HASH_BYTES = 32;
const FORMAT_RE = /^scrypt\$([0-9]{1,8})\$([0-9]{1,3})\$([0-9]{1,3})\$([A-Za-z0-9_-]{22,88})\$([A-Za-z0-9_-]{43,88})$/;
// Bounds a stored value may name, so a tampered row cannot make verification allocate gigabytes.
const N_MAX = 1 << 17;
const R_MAX = 16;
const P_MAX = 4;

function derive(secret: string, salt: Buffer, length: number, params: ScryptParams): Promise<Buffer> {
  const opts: ScryptOptions = { N: params.N, r: params.r, p: params.p, maxmem: 256 * params.N * params.r + 1024 * 1024 };
  return new Promise((resolve, reject) => scryptCb(secret, salt, length, opts, (err, key) => (err ? reject(new Error('PIN hashing failed')) : resolve(key))));
}

export async function hashPin(pin: string, params: ScryptParams = PIN_SCRYPT): Promise<string> {
  const salt = randomBytes(SALT_BYTES);
  const hash = await derive(pin, salt, HASH_BYTES, params);
  return `scrypt$${params.N}$${params.r}$${params.p}$${salt.toString('base64url')}$${hash.toString('base64url')}`;
}

export async function verifyPin(pin: string, stored: string): Promise<boolean> {
  const m = FORMAT_RE.exec(stored);
  if (m === null) return false;
  const params = { N: Number(m[1]), r: Number(m[2]), p: Number(m[3]) };
  if (params.N < 2 || params.N > N_MAX || (params.N & (params.N - 1)) !== 0 || params.r < 1 || params.r > R_MAX || params.p < 1 || params.p > P_MAX) return false;
  const salt = Buffer.from(m[4]!, 'base64url');
  const expected = Buffer.from(m[5]!, 'base64url');
  if (salt.length < SALT_BYTES || expected.length < HASH_BYTES) return false;
  let actual: Buffer;
  try {
    actual = await derive(pin, salt, expected.length, params);
  } catch {
    return false;
  }
  return timingSafeEqual(actual, expected);
}
