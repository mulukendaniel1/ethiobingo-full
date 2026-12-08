// @ts-check
// The Account tab's PIN rules (Stage S3e-1), pure functions only. Copied from the backend, and compared with it by
// test/pinRules.test.js:
//   checkPinFormat     physicalbackend/src/domain/pin.ts (exactly six ASCII digits; six identical digits, 123456 and 654321 are
//                      refused as too simple)
//   the attempt limits physicalbackend/src/lib/pinAttempts.ts (PIN_MAX_ATTEMPTS wrong PINs within PIN_WINDOW_MS lock PIN use for
//                      PIN_LOCK_MS); the backend does not say how many attempts are left, so nothing here does either
// The backend decides everything again and is the authority. One rule is the dashboard's own: a new PIN must differ from the
// current one (the backend allows the same PIN). No function here returns, repeats or keeps a PIN in a message.

export const PIN_LENGTH = 6;
export const PIN_MAX_ATTEMPTS = 5;
export const PIN_LOCK_MINUTES = 15;
export const PIN_WINDOW_MINUTES = 15;

/** @typedef {'not_a_string' | 'wrong_length' | 'not_digits' | 'too_simple'} PinFormatFailure */

/** The backend's format rule. @param {unknown} value @returns {{ ok: true, pin: string } | { ok: false, reason: PinFormatFailure }} */
export function checkPinFormat(value) {
  if (typeof value !== 'string') return { ok: false, reason: 'not_a_string' };
  if (value.length !== PIN_LENGTH) return { ok: false, reason: 'wrong_length' };
  if (!/^[0-9]{6}$/.test(value)) return { ok: false, reason: 'not_digits' };
  if (/^(\d)\1{5}$/.test(value) || value === '123456' || value === '654321') return { ok: false, reason: 'too_simple' };
  return { ok: true, pin: value };
}

/** @type {Readonly<Record<PinFormatFailure, string>>} */
export const PIN_PROBLEM = Object.freeze({
  not_a_string: `must be exactly ${PIN_LENGTH} digits`,
  wrong_length: `must be exactly ${PIN_LENGTH} digits`,
  not_digits: `must be exactly ${PIN_LENGTH} digits`,
  too_simple: 'is too simple: avoid six identical digits, 123456 and 654321',
});

/** @param {string} what @param {unknown} value @returns {string | null} */
const problem = (what, value) => {
  const f = checkPinFormat(value);
  return f.ok ? null : `${what} ${PIN_PROBLEM[f.reason]}.`;
};

/**
 * The Set your PIN form. The PIN itself is returned only on success, to be sent at once.
 * @param {unknown} newPin @param {unknown} repeat
 * @returns {{ ok: true, newPin: string } | { ok: false, message: string }}
 */
export function checkSetInput(newPin, repeat) {
  const bad = problem('The new PIN', newPin);
  if (bad !== null) return { ok: false, message: bad };
  if (repeat !== newPin) return { ok: false, message: 'The two new PINs do not match.' };
  return { ok: true, newPin: /** @type {string} */ (newPin) };
}

/**
 * The Change your PIN form. The current PIN is checked for its format first, so a mistyped one never spends an attempt.
 * @param {unknown} currentPin @param {unknown} newPin @param {unknown} repeat
 * @returns {{ ok: true, currentPin: string, newPin: string } | { ok: false, message: string }}
 */
export function checkChangeInput(currentPin, newPin, repeat) {
  const cur = checkPinFormat(currentPin);
  if (!cur.ok) {
    // every stored PIN passed this rule, so one that fails it cannot be right: it is not sent and spends no attempt
    return { ok: false, message: cur.reason === 'too_simple' ? 'The current PIN cannot be right: a PIN this simple is never accepted.' : `The current PIN must be exactly ${PIN_LENGTH} digits.` };
  }
  const bad = problem('The new PIN', newPin);
  if (bad !== null) return { ok: false, message: bad };
  if (repeat !== newPin) return { ok: false, message: 'The two new PINs do not match.' };
  if (newPin === currentPin) return { ok: false, message: 'The new PIN must differ from the current PIN.' };
  return { ok: true, currentPin: cur.pin, newPin: /** @type {string} */ (newPin) };
}

/** The attempt rules, in words. */
export const LIMIT_TEXT = `After ${PIN_MAX_ATTEMPTS} wrong PINs within ${PIN_WINDOW_MINUTES} minutes, PIN use is locked for ${PIN_LOCK_MINUTES} minutes. The number of attempts left is not shown.`;

/**
 * How long PIN use stays locked, from the backend's Retry-After (in whole seconds, so rounded up). The end is shown in the
 * business time zone of GET /dashboard (day.timeZone); without a usable zone, in UTC.
 * @param {unknown} retryAfterMs @param {number} nowMs @param {unknown} timeZone
 */
export function lockText(retryAfterMs, nowMs, timeZone) {
  if (typeof retryAfterMs !== 'number' || !Number.isFinite(retryAfterMs) || retryAfterMs <= 0) return 'PIN use is locked for a while. Try again later.';
  const minutes = Math.max(1, Math.ceil(retryAfterMs / 60000));
  const end = new Date(nowMs + retryAfterMs);
  let at = `${String(end.getUTCHours()).padStart(2, '0')}:${String(end.getUTCMinutes()).padStart(2, '0')} UTC`;
  if (typeof timeZone === 'string' && timeZone !== '') {
    try {
      at = new Intl.DateTimeFormat('en-GB', { timeZone, hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).format(end);
    } catch {
      /* an unknown zone: UTC above */
    }
  }
  return `PIN use is locked for about ${minutes} minute${minutes === 1 ? '' : 's'} (until ${at}).`;
}
