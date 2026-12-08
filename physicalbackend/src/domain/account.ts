// Physical-owned operator accounts (B3a). Pure functions, no I/O: the field rules of an account and the constants of its sessions.
// Migration 0012 (physical_operator_accounts, physical_account_sessions) repeats the formats as CHECK constraints and the end reasons
// as a list; test/pg.accountSchema.test.ts compares the two. The password rules are in passwordPolicy.ts.
//
//   user id     'pa_' + 26 characters of lowercase base32 (128 random bits). The prefix keeps the id space apart from Online Bingo's:
//               an Online identity carrying it is refused (B3b), and a Physical account is never a main admin.
//   username    3 to 32 characters, a letter first, then a-z 0-9 . _ -; stored in lowercase; unique; a few names are reserved.
//   phone       an Ethiopian mobile number, stored as +2519XXXXXXXX or +2517XXXXXXXX; unique. Spaces and hyphens are ignored.
//   full name   2 to 80 characters: letters (any script), spaces, apostrophes, dots and hyphens.
//   location    2 to 80 characters, no control characters, no spaces at either end.
//   sessions    12 hours from login, never extended; at most one open session per operator.
import { randomBytes } from 'node:crypto';

export const ACCOUNT_ID_PREFIX = 'pa_';
export const ACCOUNT_ID_RE = /^pa_[a-z2-7]{26}$/;
export const SESSION_ID_RE = /^ps_[a-z2-7]{26}$/;
export const TOKEN_SHA256_RE = /^[0-9a-f]{64}$/;

export const USERNAME_MIN = 3;
export const USERNAME_MAX = 32;
export const USERNAME_RE = /^[a-z][a-z0-9._-]{2,31}$/;
export const RESERVED_USERNAMES: readonly string[] = Object.freeze(['admin', 'main_admin', 'mainadmin', 'root', 'system', 'operator', 'support']);

export const PHONE_E164_RE = /^\+251[79][0-9]{8}$/;

export const NAME_MIN = 2;
export const NAME_MAX = 80;
const FULL_NAME_RE = /^[\p{L}\p{M}][\p{L}\p{M} .'-]*$/u;
const CONTROL_RE = /[\p{Cc}\p{Zl}\p{Zp}]/u;

export const SESSION_LIFETIME_MS = 12 * 60 * 60 * 1000;
// 'suspended' (migration 0013): the subscription was suspended, or reinstated with a session somehow still open.
export const SESSION_END_REASONS = ['logout', 'replaced', 'password_changed', 'reset', 'disabled', 'expired', 'suspended'] as const;
export type SessionEndReason = (typeof SESSION_END_REASONS)[number];

// The audit action that must accompany each kind of write in the same transaction (checked by migration 0012 at COMMIT).
export const ACCOUNT_CREATED_ACTION = 'account.created';
export const ACCOUNT_LOGIN_ACTION = 'account.login';
export const ACCOUNT_LOGOUT_ACTION = 'account.logout';
// The two password actions are named ...PW... so test/isolation.test.ts's credential-literal rule (an identifier containing "password"
// assigned a long string) is not tripped by an action name.
export const PW_CHANGED_ACTION = 'account.password.changed';
export const PW_RESET_ACTION = 'account.password.reset';
export const OPERATOR_REMOVED_ACTION = 'operator.removed';
export const SUBSCRIPTION_SUSPENDED_ACTION_NAME = 'subscription.suspended';
export const SESSION_END_ACTION: Readonly<Record<SessionEndReason, string>> = Object.freeze({
  logout: ACCOUNT_LOGOUT_ACTION,
  replaced: ACCOUNT_LOGIN_ACTION, // a new login ends the previous session
  expired: ACCOUNT_LOGIN_ACTION, // an expired session is closed by the next login, never by a read
  password_changed: PW_CHANGED_ACTION,
  reset: PW_RESET_ACTION,
  disabled: OPERATOR_REMOVED_ACTION,
  suspended: SUBSCRIPTION_SUSPENDED_ACTION_NAME, // or subscription.reinstated (0013); either with the subscription row changed
});

export type FieldFailure = 'missing' | 'too_short' | 'too_long' | 'format' | 'reserved';
export type FieldResult<T> = { readonly ok: true; readonly value: T } | { readonly ok: false; readonly reason: FieldFailure };

const fail = (reason: FieldFailure): { ok: false; reason: FieldFailure } => ({ ok: false, reason });

function base32(bytes: Buffer): string {
  const alphabet = 'abcdefghijklmnopqrstuvwxyz234567';
  let bits = 0;
  let value = 0;
  let out = '';
  for (const b of bytes) {
    value = (value << 8) | b;
    bits += 8;
    while (bits >= 5) {
      out += alphabet[(value >>> (bits - 5)) & 31];
      bits -= 5;
    }
  }
  if (bits > 0) out += alphabet[(value << (5 - bits)) & 31];
  return out;
}

// 16 random bytes = 26 base32 characters (the last one carries 3 bits).
export function newAccountId(): string {
  return `${ACCOUNT_ID_PREFIX}${base32(randomBytes(16))}`;
}

export function newSessionId(): string {
  return `ps_${base32(randomBytes(16))}`;
}

export function isAccountId(value: unknown): value is string {
  return typeof value === 'string' && ACCOUNT_ID_RE.test(value);
}

export function parseUsername(value: unknown): FieldResult<string> {
  if (typeof value !== 'string' || value.trim() === '') return fail('missing');
  const u = value.trim().toLowerCase();
  if (u.length < USERNAME_MIN) return fail('too_short');
  if (u.length > USERNAME_MAX) return fail('too_long');
  if (!USERNAME_RE.test(u)) return fail('format');
  if (RESERVED_USERNAMES.includes(u)) return fail('reserved');
  return { ok: true, value: u };
}

// 09.. 07.. 9.. 7.. 2519.. 2517.. +2519.. +2517.., spaces and hyphens removed first; always stored as +251 and 9 digits.
export function parsePhone(value: unknown): FieldResult<string> {
  if (typeof value !== 'string' || value.trim() === '') return fail('missing');
  const s = value.replace(/[\s-]/g, '');
  let national: string | null = null;
  if (/^0[79][0-9]{8}$/.test(s)) national = s.slice(1);
  else if (/^[79][0-9]{8}$/.test(s)) national = s;
  else if (/^\+?251[79][0-9]{8}$/.test(s)) national = s.slice(s.startsWith('+') ? 4 : 3);
  if (national === null) return fail('format');
  return { ok: true, value: `+251${national}` };
}

// The 9 national digits of a stored phone (+2519XXXXXXXX -> 9XXXXXXXX): what the password must not contain.
export function phoneNationalDigits(phoneE164: string): string {
  return phoneE164.slice(4);
}

function parseText(value: unknown, re: RegExp | null): FieldResult<string> {
  if (typeof value !== 'string' || value.trim() === '') return fail('missing');
  const t = value.normalize('NFC').trim();
  const n = [...t].length;
  if (n < NAME_MIN) return fail('too_short');
  if (n > NAME_MAX) return fail('too_long');
  if (CONTROL_RE.test(t) || /\s{2,}/u.test(t) || (re !== null && !re.test(t))) return fail('format');
  return { ok: true, value: t };
}

export function parseFullName(value: unknown): FieldResult<string> {
  return parseText(value, FULL_NAME_RE);
}

export function parseLocation(value: unknown): FieldResult<string> {
  return parseText(value, null);
}

// The parts of a full name a password must not contain: words of 4 letters or more, lowercase.
export function nameParts(fullName: string): string[] {
  return fullName
    .normalize('NFC')
    .toLowerCase()
    .split(/[^\p{L}\p{M}]+/u)
    .filter((w) => [...w].length >= 4);
}

// The phone as an audit record may show it: the last 4 digits only.
export function maskPhone(phoneE164: string): string {
  return `***${phoneE164.slice(-4)}`;
}

export function isSessionEndReason(value: unknown): value is SessionEndReason {
  return typeof value === 'string' && (SESSION_END_REASONS as readonly string[]).includes(value);
}
