// Operator PIN rules (docs/physical-bingo/AUTH_AND_SECURITY.md, D12). Pure: no I/O. Hashing is in src/lib/pinHash.ts, storage in
// src/db/pinRepository.ts, the decisions in src/services/pinService.ts. A PIN is never stored, logged, echoed or put in an error.
export const PIN_LENGTH = 6;

export type PinFormatFailure = 'not_a_string' | 'wrong_length' | 'not_digits' | 'too_simple';

// Exactly six ASCII digits. Six identical digits and the two straight runs are refused as too simple. The message never repeats the
// value.
export function checkPinFormat(value: unknown): { readonly ok: true; readonly pin: string } | { readonly ok: false; readonly reason: PinFormatFailure } {
  if (typeof value !== 'string') return { ok: false, reason: 'not_a_string' };
  if (value.length !== PIN_LENGTH) return { ok: false, reason: 'wrong_length' };
  if (!/^[0-9]{6}$/.test(value)) return { ok: false, reason: 'not_digits' };
  if (/^(\d)\1{5}$/.test(value) || value === '123456' || value === '654321') return { ok: false, reason: 'too_simple' };
  return { ok: true, pin: value };
}

export const PIN_FORMAT_MESSAGES: Readonly<Record<PinFormatFailure, string>> = {
  not_a_string: 'the PIN must be text',
  wrong_length: `the PIN must be exactly ${PIN_LENGTH} digits`,
  not_digits: `the PIN must be exactly ${PIN_LENGTH} digits`,
  too_simple: 'the PIN is too simple: avoid repeated digits and straight runs',
};
