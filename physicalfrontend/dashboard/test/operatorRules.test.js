// Stage S3e-4: operatorRules.js against the backend's own code, imported read-only: the id rules (http/request.ts idParam, the
// backend's path and body check; auth/adminClient.ts parseMeBody, the id an account signs in with) and who may manage operators
// (domain/permissions.ts authorize and actionsFor).
import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { CANNOT_MANAGE, ID_PROBLEM, OPERATOR_ID, OWN_ACCOUNT, checkOperatorId, manageable, operatorChoice, removeQuestion, resetQuestion, toOperatorRows } from '../operatorRules.js';
import { initialState } from '../store.js';

const BACKEND = new URL('../../../physicalbackend/src/', import.meta.url);
const load = (p) => import(new URL(p, BACKEND).href);
const { idParam } = await load('http/request.ts');
const { parseMeBody } = await load('auth/adminClient.ts');
const { authorize, actionsFor } = await load('domain/permissions.ts');

const backendTakes = (id) => { try { idParam(id, 'userId'); return true; } catch { return false; } };
const signsIn = (id) => parseMeBody(JSON.stringify({ user: { id, isMainAdmin: false } })) !== null;
const NBSP = String.fromCodePoint(0xa0);
const ETHIOPIC = String.fromCodePoint(0x1230);

describe('the user id: only what an account signs in with', () => {
  test('the rule is the sign-in rule, and every id it takes the backend takes', () => {
    const ids = ['u1', 'u_admin', 'A-b_9', 'x'.repeat(64), 'x'.repeat(65), '', 'a.b', 'a:b', 'a b', 'a/b', 'a%2Fb', `a${ETHIOPIC}`, '..', '-', '_', 'UPPER', '0'];
    for (const id of ids) {
      assert.equal(OPERATOR_ID.test(id), signsIn(id), `sign-in rule: ${JSON.stringify(id)}`);
      if (OPERATOR_ID.test(id)) assert.equal(backendTakes(id), true, `backend takes ${id}`);
    }
  });

  test('stricter than the backend on . and : (an entry with them can never sign in)', () => {
    for (const id of ['a.b', 'a:b', 'svc:1', 'first.last']) {
      assert.equal(backendTakes(id), true);
      assert.equal(signsIn(id), false);
      assert.deepEqual(checkOperatorId(id), { ok: false, code: 'invalid' });
      assert.equal(manageable(id), false);
    }
  });

  test('surrounding whitespace is trimmed before the check; inner whitespace is refused', () => {
    assert.deepEqual(checkOperatorId('  u7  '), { ok: true, id: 'u7' });
    assert.deepEqual(checkOperatorId('\tu7\n'), { ok: true, id: 'u7' });
    assert.deepEqual(checkOperatorId(`${NBSP}u7${NBSP}`), { ok: true, id: 'u7' });
    assert.deepEqual(checkOperatorId('u 7'), { ok: false, code: 'invalid' });
    assert.deepEqual(checkOperatorId('   '), { ok: false, code: 'empty' });
    assert.deepEqual(checkOperatorId(''), { ok: false, code: 'empty' });
  });

  test('64 characters accepted, 65 refused; not a string is empty', () => {
    assert.deepEqual(checkOperatorId('a'.repeat(64)), { ok: true, id: 'a'.repeat(64) });
    assert.deepEqual(checkOperatorId(` ${'a'.repeat(64)} `), { ok: true, id: 'a'.repeat(64) });
    assert.deepEqual(checkOperatorId('a'.repeat(65)), { ok: false, code: 'invalid' });
    for (const v of [undefined, null, 7, {}, ['u1']]) assert.deepEqual(checkOperatorId(v), { ok: false, code: 'empty' });
  });

  test('many generated ids: accepted exactly when they sign in, and then the backend takes them', () => {
    const parts = ['a', 'Z', '0', '_', '-', '.', ':', ' ', '/', ETHIOPIC];
    let seed = 11;
    const next = () => { seed = (seed * 1103515245 + 12345) % 2147483648; return seed; };
    for (let i = 0; i < 400; i += 1) {
      const len = next() % 70;
      let id = '';
      for (let j = 0; j < len; j += 1) id += parts[next() % (i % 2 === 0 ? 5 : parts.length)];
      const c = checkOperatorId(id);
      assert.equal(c.ok, id.trim() !== '' && signsIn(id.trim()), JSON.stringify(id));
      if (c.ok) assert.equal(backendTakes(c.id), true);
    }
  });

  test('the problems are said in words', () => {
    assert.deepEqual(Object.keys(ID_PROBLEM).sort(), ['empty', 'invalid']);
    assert.match(ID_PROBLEM.invalid, /1 to 64 characters/);
    assert.match(CANNOT_MANAGE, /cannot be managed from the dashboard/);
    assert.match(OWN_ACCOUNT, /your own account/);
  });
});

describe('who sees the Operators section: the backend permission', () => {
  const at = (role, actions = actionsFor(role), status = 'signed_in') => ({
    ...initialState(),
    sessionStatus: status,
    sessionInfo: { userId: 'u_admin', isMainAdmin: role === 'main_admin', role, actions: [...actions], pinSet: true },
  });

  test('manage exactly when authorize allows operator.manage', () => {
    for (const role of ['operator', 'main_admin']) assert.equal(operatorChoice(at(role)) === 'manage', authorize(role, 'operator.manage', {}).allowed, role);
    assert.equal(operatorChoice(at('main_admin')), 'manage');
    assert.equal(operatorChoice(at('operator')), 'none');
  });

  test('nothing without a session, without the action, or for an unknown role', () => {
    assert.equal(operatorChoice(initialState()), 'none');
    assert.equal(operatorChoice(at('main_admin', actionsFor('main_admin'), 'signing_in')), 'none');
    assert.equal(operatorChoice(at('main_admin', ['dashboard.view', 'settings.change'])), 'none');
    assert.equal(operatorChoice(at('operator', ['operator.manage'])), 'none');
    assert.equal(operatorChoice(at('someone', ['operator.manage'])), 'none');
  });
});

describe('the rows', () => {
  const list = [
    { userId: 'u1', addedBy: 'u_admin', addedAt: '2026-11-20T08:00:01.000Z' },
    { userId: 'u2', addedBy: 'u_other_admin', addedAt: '2026-11-20T08:30:00.000Z' },
    { userId: 'u_admin', addedBy: 'u_other_admin', addedAt: '2026-11-20T09:00:00.000Z' },
    { userId: 'svc.x', addedBy: 'u_admin', addedAt: 'not a time' },
  ];

  test('"You" for the current admin, else the adder; the own entry and an unmanageable id get no buttons', () => {
    assert.deepEqual(toOperatorRows(list, 'u_admin', 'Africa/Addis_Ababa'), [
      { userId: 'u1', addedText: 'Added 20 Nov 2026, 11:00', byText: 'Added by You', by: ['Added by ', 'You'], action: 'manage' },
      { userId: 'u2', addedText: 'Added 20 Nov 2026, 11:30', byText: 'Added by u_other_admin', by: ['Added by ', { kind: 'id', id: 'u_other_admin' }], action: 'manage' },
      { userId: 'u_admin', addedText: 'Added 20 Nov 2026, 12:00', byText: 'Added by u_other_admin', by: ['Added by ', { kind: 'id', id: 'u_other_admin' }], action: 'self' },
      { userId: 'svc.x', addedText: 'Added —', byText: 'Added by You', by: ['Added by ', 'You'], action: 'unmanageable' },
    ]);
  });

  test('without a time zone the time is UTC; without a session nobody is "You"', () => {
    const r = toOperatorRows(list.slice(0, 1), null, undefined);
    assert.deepEqual(r, [{ userId: 'u1', addedText: 'Added 20 Nov 2026, 11:00', byText: 'Added by u_admin', by: ['Added by ', { kind: 'id', id: 'u_admin' }], action: 'manage' }]);
  });

  test('the questions name the account and what the change does', () => {
    assert.equal(removeQuestion('u7'), 'Remove u7? They can no longer use the physical bingo dashboard. Rounds and sales they made stay recorded.');
    assert.equal(resetQuestion('u7'), 'Reset the PIN of u7? They must set a new PIN before their next protected action.');
  });
});
