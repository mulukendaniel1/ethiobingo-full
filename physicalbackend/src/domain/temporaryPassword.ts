// Temporary passwords for Physical-owned operator accounts (B3c): issued by the main admin at creation and at a password reset, and
// shown to the main admin ONCE in that answer (owner decision 2026-12-06). Never stored, logged or audited: only its Argon2id hash is
// kept, and the account is marked must_change_password (passwordPolicy.ts P9), so the operator replaces it at the first sign-in.
//
//   16 characters from crypto.randomInt (no Math.random), at least one of each class: lowercase, uppercase, digit and special, the
//   rest from all four classes together, then shuffled. Look-alike characters are left out (0 O o 1 l I) so it can be read aloud
//   or copied from a screen. About 94 bits of randomness.
//   Every candidate is checked against the approved policy for that account (passwordPolicy.ts P1-P6: never the username, never
//   the phone digits, never a common password); a candidate that fails is drawn again.
import { randomInt } from 'node:crypto';
import { checkPasswordRules, type PasswordContext } from './passwordPolicy.ts';

export const TEMPORARY_PASSWORD_LENGTH = 16;
const LOWER = 'abcdefghijkmnpqrstuvwxyz';
const UPPER = 'ABCDEFGHJKLMNPQRSTUVWXYZ';
const DIGITS = '23456789';
const SPECIAL = '-_.!@#%*?=+';
const ALL = LOWER + UPPER + DIGITS + SPECIAL;
const MAX_DRAWS = 50;

export type RandomInt = (maxExclusive: number) => number;
const cryptoInt: RandomInt = (max) => randomInt(max);

function draw(rand: RandomInt): string {
  const chars = [LOWER, UPPER, DIGITS, SPECIAL].map((set) => set[rand(set.length)]!);
  while (chars.length < TEMPORARY_PASSWORD_LENGTH) chars.push(ALL[rand(ALL.length)]!);
  for (let i = chars.length - 1; i > 0; i -= 1) {
    const j = rand(i + 1);
    [chars[i], chars[j]] = [chars[j]!, chars[i]!];
  }
  return chars.join('');
}

// A new temporary password that passes the policy for this account. `rand` is for tests only.
export function generateTemporaryPassword(ctx: PasswordContext, rand: RandomInt = cryptoInt): string {
  for (let i = 0; i < MAX_DRAWS; i += 1) {
    const candidate = draw(rand);
    if (checkPasswordRules(candidate, ctx).ok) return candidate;
  }
  throw new Error('no temporary password passed the policy'); // practically impossible with crypto.randomInt
}

export const TEMPORARY_PASSWORD_ALPHABET = Object.freeze({ LOWER, UPPER, DIGITS, SPECIAL });
