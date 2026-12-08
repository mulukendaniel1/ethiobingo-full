// B3c without a database: the temporary password generator (src/domain/temporaryPassword.ts) and the input checks of
// AccountAdminService (src/services/accountAdminService.ts), which refuse before any hash is made or any transaction is opened.
import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { checkPasswordRules } from '../src/domain/passwordPolicy.ts';
import { generateTemporaryPassword, TEMPORARY_PASSWORD_ALPHABET, TEMPORARY_PASSWORD_LENGTH } from '../src/domain/temporaryPassword.ts';
import { AccountAdminError, AccountAdminService } from '../src/services/accountAdminService.ts';
import type { SqlQueryable } from '../src/db/pgTypes.ts';

const CTX = { username: 'abebe.k', phoneE164: '+251911223344' };

describe('B3c temporary passwords', () => {
  test('16 characters, every class present, only the readable alphabet, and the B3a policy passes for the account', () => {
    const all = Object.values(TEMPORARY_PASSWORD_ALPHABET).join('');
    assert.equal(TEMPORARY_PASSWORD_LENGTH, 16);
    for (const look of ['0', 'O', 'o', '1', 'l', 'I']) assert.ok(!all.includes(look), look);
    for (let i = 0; i < 500; i += 1) {
      const p = generateTemporaryPassword(CTX);
      assert.equal([...p].length, 16);
      assert.ok([...p].every((c) => all.includes(c)), p.length.toString());
      assert.match(p, /[a-z]/);
      assert.match(p, /[A-Z]/);
      assert.match(p, /[0-9]/);
      assert.match(p, /[-_.!@#%*?=+]/);
      assert.ok(checkPasswordRules(p, CTX).ok);
    }
  });

  test('every draw is different (crypto randomness)', () => {
    const seen = new Set<string>();
    for (let i = 0; i < 2000; i += 1) seen.add(generateTemporaryPassword(CTX));
    assert.equal(seen.size, 2000);
  });

  test('a candidate that breaks the policy is never returned: drawn again, and after 50 failures it throws', () => {
    // A rigged source that always yields the same characters: 'a', 'A', '2', '-' and twelve 'a's, so it contains the username 'aaa'.
    const rigged = () => 0;
    assert.throws(() => generateTemporaryPassword({ username: 'aaa', phoneE164: '+251911223344' }, rigged), /no temporary password passed the policy/);
    // The same source for an account whose username it does not contain: the policy passes and that candidate is returned.
    const p = generateTemporaryPassword({ username: 'kebede', phoneE164: '+251911223344' }, rigged);
    assert.ok(checkPasswordRules(p, { username: 'kebede', phoneE164: '+251911223344' }).ok);
  });
});

describe('B3c input checks (no transaction is opened)', () => {
  const noDb: SqlQueryable = { query: () => Promise.reject(new Error('the database must not be used')) };
  const svc = new AccountAdminService({
    uow: { run: () => Promise.reject(new Error('no transaction may start')) },
    db: noDb,
    hash: () => Promise.reject(new Error('nothing may be hashed')),
  });
  const ok = { actorId: 'localmainadmin0000000001', username: 'abebe.k', fullName: 'Abebe Kebede', phone: '0911223344', location: 'Bole, Addis Ababa' };
  const refused = async (p: Promise<unknown>, code: string, field?: string, reason?: string) => {
    await assert.rejects(p, (e: unknown) => {
      assert.ok(e instanceof AccountAdminError, String(e));
      assert.equal(e.code, code);
      if (field !== undefined) assert.equal(e.field, field);
      if (reason !== undefined) assert.equal(e.reason, reason);
      return true;
    });
  };

  test('each field follows the B3a rules: username, full name, phone and location; the first failure is named', async () => {
    for (const [over, fieldName, reason] of [
      [{ username: '' }, 'username', 'missing'], [{ username: 'ab' }, 'username', 'too_short'], [{ username: '1abc' }, 'username', 'format'],
      [{ username: 'Admin' }, 'username', 'reserved'], [{ username: `a${'b'.repeat(32)}` }, 'username', 'too_long'], [{ username: 42 }, 'username', 'missing'],
      [{ fullName: 'A' }, 'fullName', 'too_short'], [{ fullName: 'Abebe 2' }, 'fullName', 'format'], [{ fullName: undefined }, 'fullName', 'missing'],
      [{ phone: '0811223344' }, 'phone', 'format'], [{ phone: '+1 202 555 0100' }, 'phone', 'format'], [{ phone: '' }, 'phone', 'missing'],
      [{ location: 'x' }, 'location', 'too_short'], [{ location: 'Bole\u0007' }, 'location', 'format'], [{ location: 'L'.repeat(81) }, 'location', 'too_long'],
    ] as const) {
      await refused(svc.create({ ...ok, ...over }), 'invalid_input', fieldName, reason);
    }
  });

  test('a malformed actor or account id is refused before anything else', async () => {
    await refused(svc.create({ ...ok, actorId: 'bad actor!' }), 'invalid_actor');
    await refused(svc.resetPassword({ actorId: ok.actorId, userId: 'localop0001' }), 'invalid_input', 'userId', 'format');
    await refused(svc.resetPassword({ actorId: ok.actorId, userId: 'pa_tooshort' }), 'invalid_input', 'userId', 'format');
    await refused(svc.resetPassword({ actorId: '', userId: 'pa_aaaaaaaaaaaaaaaaaaaaaaaaaa' }), 'invalid_actor');
  });
});
