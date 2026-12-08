// Cartela rules. Pure functions, no I/O. RULES.md: the cartela number range is 1 to 400 and a cartela is sold at most once per round.
// This module adds three things the dashboard needs: a printable code with a check digit, list parsing for bulk registration,
// and the available / sold / used status.
import type { RoundState } from './roundStateMachine.ts';

export const CARTELA_MIN = 1;
export const CARTELA_MAX = 400;

// Damm algorithm. It detects every single-digit mistake and every swap of two neighbouring digits, so a mistyped code is refused
// before it reaches the database. The table is the standard weakly totally anti-symmetric quasigroup of order 10.
const DAMM: readonly (readonly number[])[] = [
  [0, 3, 1, 7, 5, 9, 8, 6, 4, 2],
  [7, 0, 9, 2, 1, 5, 4, 8, 6, 3],
  [4, 2, 0, 6, 8, 7, 1, 3, 5, 9],
  [1, 7, 5, 0, 9, 8, 3, 4, 2, 6],
  [6, 1, 2, 3, 0, 4, 5, 9, 7, 8],
  [3, 6, 7, 4, 2, 0, 9, 5, 8, 1],
  [5, 8, 6, 9, 7, 2, 0, 1, 3, 4],
  [8, 9, 4, 5, 3, 6, 2, 0, 1, 7],
  [9, 4, 3, 8, 6, 1, 7, 2, 0, 5],
  [2, 5, 8, 1, 4, 3, 6, 7, 9, 0],
];

// The check digit that makes the whole digit string valid. Throws for anything that is not a string of digits.
export function dammCheckDigit(digits: string): number {
  if (!/^[0-9]+$/.test(digits)) throw new RangeError('digits only');
  let interim = 0;
  for (const ch of digits) interim = DAMM[interim]?.[Number(ch)] ?? 0;
  return interim;
}

export function isValidDammString(digitsWithCheck: string): boolean {
  return /^[0-9]{2,}$/.test(digitsWithCheck) && dammCheckDigit(digitsWithCheck) === 0;
}

export function isValidCartelaNumber(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value >= CARTELA_MIN && value <= CARTELA_MAX;
}

// Printed form: PB-<number on 3 digits>-<check digit>. Example: cartela 7 -> PB-007-?.
export function formatCartelaCode(cartelaNumber: number): string {
  if (!isValidCartelaNumber(cartelaNumber)) throw new RangeError(`cartela number must be an integer from ${CARTELA_MIN} to ${CARTELA_MAX}`);
  const body = String(cartelaNumber).padStart(3, '0');
  return `PB-${body}-${dammCheckDigit(body)}`;
}

export type CartelaInputFailure = 'empty' | 'format' | 'range' | 'check';
export type CartelaInputResult =
  | { readonly ok: true; readonly number: number; readonly code: string }
  | { readonly ok: false; readonly reason: CartelaInputFailure };

// Accepts a printed code (PB-007-3, any case, surrounding spaces ignored) and validates its check digit.
export function parseCartelaCode(input: unknown): CartelaInputResult {
  if (typeof input !== 'string' || input.trim() === '') return { ok: false, reason: 'empty' };
  const m = /^PB-([0-9]{3})-([0-9])$/.exec(input.trim().toUpperCase());
  if (!m) return { ok: false, reason: 'format' };
  const body = m[1] ?? '';
  const n = Number(body);
  if (!isValidCartelaNumber(n)) return { ok: false, reason: 'range' };
  if (!isValidDammString(body + (m[2] ?? ''))) return { ok: false, reason: 'check' };
  return { ok: true, number: n, code: formatCartelaCode(n) };
}

// Accepts what an operator can give the dashboard: a whole number 1 to 400 (as a number or digits) or a printed code.
// A bare number has no check digit, so only the range is verified.
export function resolveCartela(input: unknown): CartelaInputResult {
  if (typeof input === 'number') {
    return isValidCartelaNumber(input) ? { ok: true, number: input, code: formatCartelaCode(input) } : { ok: false, reason: Number.isInteger(input) ? 'range' : 'format' };
  }
  if (typeof input !== 'string' || input.trim() === '') return { ok: false, reason: 'empty' };
  const s = input.trim();
  if (/^[0-9]{1,4}$/.test(s)) {
    const n = Number(s);
    return isValidCartelaNumber(n) ? { ok: true, number: n, code: formatCartelaCode(n) } : { ok: false, reason: 'range' };
  }
  return parseCartelaCode(s);
}

export interface NumberListResult {
  readonly numbers: readonly number[]; // unique, ascending
  readonly rejected: readonly string[]; // the pieces that were not valid, in the order given
}

// "1-50, 61 70-75" -> numbers. Pieces are separated by commas or spaces. A range is a-b with a <= b. Numbers outside 1 to 400,
// reversed ranges and anything else that is not a number or range go to `rejected`. Nothing is silently dropped.
export function parseNumberList(input: unknown): NumberListResult {
  if (typeof input !== 'string') return { numbers: [], rejected: [] };
  const found = new Set<number>();
  const rejected: string[] = [];
  for (const piece of input.split(/[\s,]+/).filter((p) => p !== '')) {
    const range = /^([0-9]{1,4})-([0-9]{1,4})$/.exec(piece);
    if (range) {
      const a = Number(range[1]);
      const b = Number(range[2]);
      if (!isValidCartelaNumber(a) || !isValidCartelaNumber(b) || a > b) {
        rejected.push(piece);
        continue;
      }
      for (let n = a; n <= b; n += 1) found.add(n);
      continue;
    }
    if (/^[0-9]{1,4}$/.test(piece) && isValidCartelaNumber(Number(piece))) found.add(Number(piece));
    else rejected.push(piece);
  }
  return { numbers: [...found].sort((x, y) => x - y), rejected };
}

export type CartelaRoundStatus = 'unregistered' | 'available' | 'sold' | 'used';

// Status of one cartela in one round.
//   unregistered  the cartela number is not in the venue's registered set
//   available     registered and not sold in this round (a sale in a cancelled round was refunded, so it counts as available)
//   sold          sold in this round while the round is still selling (it can still be voided)
//   used          sold in a round that has started drawing: the cartela is in play and the sale is final
export function cartelaRoundStatus(input: { readonly registered: boolean; readonly soldInRound: boolean; readonly roundState: RoundState | null }): CartelaRoundStatus {
  if (!input.registered) return 'unregistered';
  if (!input.soldInRound || input.roundState === null || input.roundState === 'cancelled') return 'available';
  return input.roundState === 'selling' ? 'sold' : 'used';
}

export type SaleRefusal = 'not_registered' | 'already_sold' | 'round_not_selling';

// Rules for selling one cartela. The database enforces the same two rules with unique indexes. This check gives a clear answer first.
export function checkSale(input: { readonly registered: boolean; readonly soldInRound: boolean; readonly roundState: RoundState }): { readonly ok: true } | { readonly ok: false; readonly code: SaleRefusal } {
  if (input.roundState !== 'selling') return { ok: false, code: 'round_not_selling' };
  if (!input.registered) return { ok: false, code: 'not_registered' };
  if (input.soldInRound) return { ok: false, code: 'already_sold' };
  return { ok: true };
}

export function checkRegistration(alreadyRegistered: boolean): { readonly ok: true } | { readonly ok: false; readonly code: 'already_registered' } {
  return alreadyRegistered ? { ok: false, code: 'already_registered' } : { ok: true };
}
