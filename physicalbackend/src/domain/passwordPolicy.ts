// The password policy of Physical-owned operator accounts (B3a, owner-approved stricter policy of 2026-12-06). Pure functions, no I/O.
// The server checks every rule; the dashboard repeats them only as hints. A refusal names the broken rule and never repeats the password.
//
//   P1  10 to 128 Unicode code points, counted after NFC normalisation (the normalised form is what is hashed)
//   P2  at least one lowercase ASCII letter (a-z), one uppercase ASCII letter (A-Z), one digit (0-9) and one special character
//       (any Unicode punctuation or symbol, such as ! @ # $ % - _ . ? *); other letters (Ethiopic, accented) are allowed but count
//       towards none of these
//   P3  no whitespace of any kind (spaces anywhere, tabs, line breaks, no-break and ideographic spaces), no control characters and no
//       invisible format characters (zero-width spaces and joiners, byte order marks)
//   P4  must not contain the username, ignoring case; nor the username without its punctuation (abebe.k -> abebek), also when the
//       password's own punctuation is ignored ('Abebe_K-1!' contains abebek)
//   P5  must not contain the phone's 9 national digits, also when other characters separate them ('9-1122-3344')
//   P6  not one of the 197 built-in common passwords (commonPasswords.ts), ignoring case
//   P7  the confirmation must match exactly
//   P8  a new password must differ from the current one: checked here when the current password is known in plain text (a change
//       by the operator); on a main-admin reset the service compares the new password with the stored hash (passwordHash.ts)
//   P9  a password set at creation or by a reset is temporary: the account is marked must_change_password (accountRepository.ts)
// No password history: only the current password is compared. No rule about the full name or about how many different characters.
import { COMMON_PASSWORDS } from './commonPasswords.ts';
import { phoneNationalDigits } from './account.ts';

export const PASSWORD_MIN = 10;
export const PASSWORD_MAX = 128;
// A username shorter than this once its punctuation is removed is not searched for in that form (it would refuse too much).
export const USERNAME_COMPACT_MIN = 3;

export const PASSWORD_RULES = [
  'not_text', 'control', 'whitespace', 'too_short', 'too_long', 'common', 'username', 'phone',
  'lowercase', 'uppercase', 'digit', 'special', 'confirm', 'same_as_current',
] as const;
export type PasswordRule = (typeof PASSWORD_RULES)[number];

export const PASSWORD_RULE_TEXT: Readonly<Record<PasswordRule, string>> = Object.freeze({
  not_text: 'Password is required',
  control: 'Password must not contain control or invisible characters',
  whitespace: 'Password must not contain spaces or other whitespace',
  too_short: `Password must be at least ${PASSWORD_MIN} characters`,
  too_long: `Password must be at most ${PASSWORD_MAX} characters`,
  common: 'Password is too common: choose another one',
  username: 'Password must not contain your username',
  phone: 'Password must not contain your phone number',
  lowercase: 'Password must contain at least one lowercase letter (a-z)',
  uppercase: 'Password must contain at least one uppercase letter (A-Z)',
  digit: 'Password must contain at least one digit (0-9)',
  special: 'Password must contain at least one special character, such as ! @ # $ % - _ . ? *',
  confirm: 'Passwords do not match',
  same_as_current: 'New password must be different from the current password',
});

const COMMON = new Set(COMMON_PASSWORDS);
const CONTROL_RE = /[\p{Cc}\p{Cf}]/u;
const WHITESPACE_RE = /[\s\p{Z}\u0085]/u;
const LOWER_RE = /[a-z]/;
const UPPER_RE = /[A-Z]/;
const DIGIT_RE = /[0-9]/;
const SPECIAL_RE = /[\p{P}\p{S}]/u;
const NOT_ALNUM_RE = /[^\p{L}\p{N}]+/gu;
const NOT_DIGIT_RE = /[^0-9]+/g;

export interface PasswordContext {
  readonly username: string; // the stored (lowercase) username
  readonly phoneE164: string; // the stored phone, +251XXXXXXXXX
}

export type PasswordCheck = { readonly ok: true; readonly password: string } | { readonly ok: false; readonly rule: PasswordRule; readonly message: string };

const refuse = (rule: PasswordRule): PasswordCheck => ({ ok: false, rule, message: PASSWORD_RULE_TEXT[rule] });

// The form that is hashed and compared: NFC. A non-string is never a password.
export function normalizePassword(value: unknown): string | null {
  return typeof value === 'string' ? value.normalize('NFC') : null;
}

// The username without its punctuation (. _ -): abebe.k -> abebek.
export function compactUsername(username: string): string {
  return username.toLowerCase().replace(NOT_ALNUM_RE, '');
}

// P1-P6 for one candidate password. Returns the normalised password when every rule passes. The order decides which rule a refusal
// names: what the password is made of first, then what it must not contain, then what it must contain.
export function checkPasswordRules(value: unknown, ctx: PasswordContext): PasswordCheck {
  const p = normalizePassword(value);
  if (p === null || p === '') return refuse('not_text');
  if (WHITESPACE_RE.test(p)) return refuse('whitespace');
  if (CONTROL_RE.test(p)) return refuse('control');
  const chars = [...p];
  if (chars.length < PASSWORD_MIN) return refuse('too_short');
  if (chars.length > PASSWORD_MAX) return refuse('too_long');
  const lower = p.toLowerCase();
  if (COMMON.has(lower)) return refuse('common');
  const username = ctx.username.toLowerCase();
  const compact = compactUsername(username);
  if (username !== '' && lower.includes(username)) return refuse('username');
  if (compact.length >= USERNAME_COMPACT_MIN && (lower.includes(compact) || lower.replace(NOT_ALNUM_RE, '').includes(compact))) return refuse('username');
  const phone = phoneNationalDigits(ctx.phoneE164);
  if (phone.length === 9 && p.replace(NOT_DIGIT_RE, '').includes(phone)) return refuse('phone');
  if (!LOWER_RE.test(p)) return refuse('lowercase');
  if (!UPPER_RE.test(p)) return refuse('uppercase');
  if (!DIGIT_RE.test(p)) return refuse('digit');
  if (!SPECIAL_RE.test(p)) return refuse('special');
  return { ok: true, password: p };
}

// A new password with its confirmation (P1-P7), and, when the current password is given in plain text, P8.
export function checkNewPassword(input: { readonly password: unknown; readonly confirm: unknown; readonly current?: unknown }, ctx: PasswordContext): PasswordCheck {
  const r = checkPasswordRules(input.password, ctx);
  if (!r.ok) return r;
  const confirm = normalizePassword(input.confirm);
  if (confirm === null || confirm !== r.password) return refuse('confirm');
  if (input.current !== undefined && normalizePassword(input.current) === r.password) return refuse('same_as_current');
  return r;
}
