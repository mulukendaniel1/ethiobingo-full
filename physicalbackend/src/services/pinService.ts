// Operator PINs (AUTH_AND_SECURITY.md, D12; operator dashboard B1). Each admin sets their own PIN on first use; changing it needs the
// current PIN; a main admin may reset it (the route checks authorize(role, 'operator.manage')). The PIN guards the actions
// permissions.ts marks with pin: true (cancel, settings, operator management).
//
// Order of work, so the expensive scrypt never runs inside a transaction:
//   set     check the format, hash, then one transaction: insert + pin.set audit.
//   change  verify the current PIN as above, hash the new one, then one transaction: replace (only if the version is
//           still the one verified) + pin.changed audit.
//   verify  read the hash, reserve an attempt (limiter.begin, atomic), compare, then one transaction for the pin.verified or
//           pin.failed audit record. Every check is audited, success or failure. No PIN set never spends an attempt.
//   reset   one transaction: delete + pin.reset audit, then the attempt count is cleared.
// A PIN or a hash never appears in an error, a payload or a return value. Audit payloads name only the userId.
import { PostgresPinRepository } from '../db/pinRepository.ts';
import type { SqlQueryable } from '../db/pgTypes.ts';
import { checkPinFormat, PIN_FORMAT_MESSAGES, type PinFormatFailure } from '../domain/pin.ts';
import type { PinAttemptLimiter } from '../lib/pinAttempts.ts';
import { hashPin, verifyPin } from '../lib/pinHash.ts';
import type { TxRunner } from './cartelaService.ts';

export const PIN_SET_ACTION = 'pin.set';
export const PIN_CHANGED_ACTION = 'pin.changed';
export const PIN_RESET_ACTION = 'pin.reset';
export const PIN_VERIFIED_ACTION = 'pin.verified';
export const PIN_FAILED_ACTION = 'pin.failed';
const ID_RE = /^[A-Za-z0-9_.:-]{1,64}$/;

export type PinServiceErrorCode = 'invalid_actor' | 'invalid_pin' | 'pin_not_set' | 'pin_already_set' | 'pin_rejected' | 'pin_locked' | 'pin_changed_concurrently';

export class PinServiceError extends Error {
  readonly code: PinServiceErrorCode;
  constructor(code: PinServiceErrorCode, message: string) {
    super(message);
    this.name = 'PinServiceError';
    this.code = code;
  }
}

export class PinFormatError extends PinServiceError {
  readonly reason: PinFormatFailure;
  readonly field: 'pin' | 'newPin';
  constructor(field: 'pin' | 'newPin', reason: PinFormatFailure) {
    super('invalid_pin', PIN_FORMAT_MESSAGES[reason]);
    this.name = 'PinFormatError';
    this.field = field;
    this.reason = reason;
  }
}

export class PinLockedError extends PinServiceError {
  readonly retryAfterMs: number;
  constructor(retryAfterMs: number) {
    super('pin_locked', 'too many wrong PINs: try again later');
    this.name = 'PinLockedError';
    this.retryAfterMs = Math.max(0, Math.ceil(retryAfterMs));
  }
}

export interface PinServiceOptions {
  readonly uow: TxRunner;
  readonly db: SqlQueryable;
  readonly attempts: PinAttemptLimiter;
  readonly hash?: (pin: string) => Promise<string>; // tests may pass cheaper parameters
}

function assertActor(value: unknown, what = 'actor id'): asserts value is string {
  if (typeof value !== 'string' || !ID_RE.test(value)) throw new PinServiceError('invalid_actor', `${what} must be 1 to 64 characters: letters, digits, _ . : -`);
}

function pinOf(value: unknown, field: 'pin' | 'newPin'): string {
  const f = checkPinFormat(value);
  if (!f.ok) throw new PinFormatError(field, f.reason);
  return f.pin;
}

export class PinService {
  readonly #uow: TxRunner;
  readonly #db: SqlQueryable;
  readonly #attempts: PinAttemptLimiter;
  readonly #hash: (pin: string) => Promise<string>;

  constructor(opts: PinServiceOptions) {
    this.#uow = opts.uow;
    this.#db = opts.db;
    this.#attempts = opts.attempts;
    this.#hash = opts.hash ?? ((pin) => hashPin(pin));
  }

  isSet(userId: string): Promise<boolean> {
    if (!ID_RE.test(userId)) return Promise.resolve(false);
    return new PostgresPinRepository(this.#db).isSet(userId);
  }

  // The actor's own first PIN.
  async set(cmd: { readonly actorId: string; readonly pin: unknown }): Promise<void> {
    assertActor(cmd.actorId);
    const hash = await this.#hash(pinOf(cmd.pin, 'pin'));
    const actorId = cmd.actorId;
    await this.#uow.run(async (tx) => {
      if (!(await new PostgresPinRepository(tx).insert(actorId, hash, actorId))) throw new PinServiceError('pin_already_set', 'a PIN is already set: change it with the current PIN');
      await tx.audit.append({ actorId, action: PIN_SET_ACTION, payload: { userId: actorId } });
    });
  }

  // The actor's own PIN, replaced after the current one is verified (that check counts as an attempt and is audited).
  async change(cmd: { readonly actorId: string; readonly currentPin: unknown; readonly newPin: unknown }): Promise<void> {
    assertActor(cmd.actorId);
    const next = pinOf(cmd.newPin, 'newPin');
    const actorId = cmd.actorId;
    const version = await this.#check(actorId, cmd.currentPin);
    const hash = await this.#hash(next);
    await this.#uow.run(async (tx) => {
      if (!(await new PostgresPinRepository(tx).replace(actorId, hash, actorId, version))) {
        throw new PinServiceError('pin_changed_concurrently', 'the PIN was changed or reset meanwhile: nothing was changed');
      }
      await tx.audit.append({ actorId, action: PIN_CHANGED_ACTION, payload: { userId: actorId } });
    });
  }

  // Checks the actor's PIN before a protected action. Resolves when it is correct; throws PinServiceError otherwise.
  async verify(cmd: { readonly actorId: string; readonly pin: unknown }): Promise<void> {
    assertActor(cmd.actorId);
    await this.#check(cmd.actorId, cmd.pin);
  }

  // A main admin clears someone's PIN; that person sets a new one on next use.
  async reset(cmd: { readonly actorId: string; readonly userId: string }): Promise<void> {
    assertActor(cmd.actorId);
    assertActor(cmd.userId, 'user id');
    const { actorId, userId } = cmd;
    await this.#uow.run(async (tx) => {
      if (!(await new PostgresPinRepository(tx).delete(userId))) throw new PinServiceError('pin_not_set', `${userId} has no PIN to reset`);
      await tx.audit.append({ actorId, action: PIN_RESET_ACTION, payload: { userId } });
    });
    await this.#attempts.clear(userId);
  }

  // The stored hash, then one reserved attempt, then the comparison; the outcome is audited. Returns the verified version.
  // An attempt that is reserved but never resolved (the audit write fails) stays counted: failing closed.
  async #check(actorId: string, given: unknown): Promise<number> {
    const stored = await new PostgresPinRepository(this.#db).readHash(actorId);
    if (stored === null) throw new PinServiceError('pin_not_set', 'no PIN is set: set one first');
    const before = await this.#attempts.begin(actorId);
    if (!before.allowed) throw new PinLockedError(before.retryAfterMs);
    const format = checkPinFormat(given);
    const ok = format.ok && (await verifyPin(format.pin, stored.hash));
    await this.#uow.run(async (tx) => {
      await tx.audit.append({ actorId, action: ok ? PIN_VERIFIED_ACTION : PIN_FAILED_ACTION, payload: { userId: actorId } });
    });
    if (ok) {
      await this.#attempts.succeeded(actorId);
      return stored.version;
    }
    const after = await this.#attempts.failed(actorId);
    if (!after.allowed) throw new PinLockedError(after.retryAfterMs);
    throw new PinServiceError('pin_rejected', 'wrong PIN');
  }
}
