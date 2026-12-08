// Argon2id hashing for the passwords of Physical-owned operator accounts (B3a, owner-approved 2026-12-06). node:crypto only, no
// dependency: crypto.argon2 exists in Node 24.7+ and in Bun (the production runtime, `bun src/index.ts`), with identical output.
// Stored in the standard PHC string format (the format of the reference argon2 tools):
//   $argon2id$v=19$m=<memory KiB>,t=<passes>,p=<parallelism>$<salt>$<hash>     today: $argon2id$v=19$m=19456,t=2,p=1$<salt>$<hash>
// salt and hash in standard base64 without padding: 16-byte random salt (22 characters), 32-byte hash (43 characters).
// The parameters travel with the hash, so they can be raised later without breaking old hashes; verification accepts only values
// between the approved minimum and a bound that caps memory, so a tampered row cannot make a check weaker or exhaust memory.
// Each hash needs about 19 MiB, and at most MAX_CONCURRENT hashes run at once; the others wait in line, so a burst of logins cannot
// exhaust memory. verifyPassword compares in constant time and answers false for any malformed or unsupported stored value: it never
// throws a message that could contain the hash. verifyDummy costs one full hash for an unknown username, so the response time does
// not tell which usernames exist. The password passed in is the NFC form from passwordPolicy.normalizePassword.
import * as nodeCrypto from 'node:crypto';
import { randomBytes, timingSafeEqual } from 'node:crypto';

export interface PasswordArgon2Params {
  readonly memory: number; // KiB
  readonly passes: number; // iterations (t)
  readonly parallelism: number; // lanes (p)
}

export const PASSWORD_ALGORITHM = 'argon2id';
export const PASSWORD_ARGON2: PasswordArgon2Params = Object.freeze({ memory: 19456, passes: 2, parallelism: 1 });
export const PASSWORD_ARGON2_VERSION = 19; // 0x13, Argon2 version 1.3
export const PASSWORD_SALT_BYTES = 16;
export const PASSWORD_KEY_BYTES = 32;
export const MAX_CONCURRENT = 4;
export const PASSWORD_HASH_RE = /^\$argon2id\$v=19\$m=([0-9]{1,7}),t=([0-9]{1,3}),p=([0-9]{1,3})\$([A-Za-z0-9+/]{22,86})\$([A-Za-z0-9+/]{43})$/;
// Bounds a stored value may name: never below the approved parameters, never above what one verification may cost.
const MEMORY_MIN = PASSWORD_ARGON2.memory;
const MEMORY_MAX = 65536; // KiB: 64 MiB per hash
const PASSES_MIN = PASSWORD_ARGON2.passes;
const PASSES_MAX = 10;
const PARALLELISM_MAX = 4;
const SALT_MAX_BYTES = 64;

// crypto.argon2 is newer than the @types/node in use (22.x): its shape, as Node 24 and Bun document it.
interface Argon2Parameters {
  readonly message: string | Buffer;
  readonly nonce: Buffer;
  readonly parallelism: number;
  readonly tagLength: number;
  readonly memory: number;
  readonly passes: number;
}
type Argon2Fn = (algorithm: 'argon2id', parameters: Argon2Parameters, callback: (err: Error | null, key: Buffer) => void) => void;
const argon2 = (nodeCrypto as unknown as { readonly argon2?: Argon2Fn }).argon2;

// For startup checks and tests: whether this runtime can hash passwords at all.
export function argon2Available(): boolean {
  return typeof argon2 === 'function';
}

// ---- at most MAX_CONCURRENT derivations at a time, first come first served
let running = 0;
const waiting: (() => void)[] = [];
async function slot<T>(work: () => Promise<T>): Promise<T> {
  if (running >= MAX_CONCURRENT) await new Promise<void>((resolve) => waiting.push(resolve));
  running += 1;
  try {
    return await work();
  } finally {
    running -= 1;
    waiting.shift()?.();
  }
}

// For tests: how many derivations run now and how many wait.
export function hashingLoad(): { readonly running: number; readonly waiting: number } {
  return { running, waiting: waiting.length };
}

function derive(password: string, salt: Buffer, params: PasswordArgon2Params): Promise<Buffer> {
  const fn = argon2;
  if (fn === undefined) return Promise.reject(new Error('password hashing needs Argon2id (Node 24.7 or later, or Bun)'));
  const parameters: Argon2Parameters = { message: password, nonce: salt, parallelism: params.parallelism, tagLength: PASSWORD_KEY_BYTES, memory: params.memory, passes: params.passes };
  return slot(() => new Promise((resolve, reject) => fn(PASSWORD_ALGORITHM, parameters, (err, key) => (err ? reject(new Error('password hashing failed')) : resolve(key)))));
}

const b64 = (b: Buffer): string => b.toString('base64').replace(/=+$/, '');

export async function hashPassword(password: string, params: PasswordArgon2Params = PASSWORD_ARGON2): Promise<string> {
  if (typeof password !== 'string' || password === '') throw new TypeError('a password to hash is required');
  const salt = randomBytes(PASSWORD_SALT_BYTES);
  const hash = await derive(password, salt, params);
  return `$argon2id$v=${PASSWORD_ARGON2_VERSION}$m=${params.memory},t=${params.passes},p=${params.parallelism}$${b64(salt)}$${b64(hash)}`;
}

export function isPasswordHash(value: unknown): value is string {
  return typeof value === 'string' && PASSWORD_HASH_RE.test(value);
}

export async function verifyPassword(password: string, stored: string): Promise<boolean> {
  if (typeof password !== 'string' || typeof stored !== 'string') return false;
  const m = PASSWORD_HASH_RE.exec(stored);
  if (m === null) return false;
  const params = { memory: Number(m[1]), passes: Number(m[2]), parallelism: Number(m[3]) };
  if (params.memory < MEMORY_MIN || params.memory > MEMORY_MAX || params.passes < PASSES_MIN || params.passes > PASSES_MAX
    || params.parallelism < 1 || params.parallelism > PARALLELISM_MAX || params.memory < 8 * params.parallelism) return false;
  const salt = Buffer.from(m[4]!, 'base64');
  const expected = Buffer.from(m[5]!, 'base64');
  if (salt.length < PASSWORD_SALT_BYTES || salt.length > SALT_MAX_BYTES || expected.length !== PASSWORD_KEY_BYTES) return false;
  // Only the canonical encoding: base64 ignores the low bits of a last character, so another spelling of the same bytes is refused.
  if (b64(salt) !== m[4] || b64(expected) !== m[5]) return false;
  let actual: Buffer;
  try {
    actual = await derive(password, salt, params);
  } catch {
    return false;
  }
  return actual.length === expected.length && timingSafeEqual(actual, expected);
}

// One full derivation against a fixed salt, result discarded: the cost of a login for a username that does not exist.
const DUMMY_SALT = Buffer.alloc(PASSWORD_SALT_BYTES, 0x5a);
export async function verifyDummy(password: string): Promise<false> {
  try {
    await derive(typeof password === 'string' ? password : '', DUMMY_SALT, PASSWORD_ARGON2);
  } catch {
    // the answer is false either way
  }
  return false;
}
