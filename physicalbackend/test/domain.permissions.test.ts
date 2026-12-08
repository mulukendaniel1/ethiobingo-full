import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { ACTIONS, ROLES, actionsFor, authorize, parseAction, resolveRole, type Action, type Role } from '../src/domain/permissions.ts';
import { ROUND_STATES, type RoundState } from '../src/domain/roundStateMachine.ts';

const OPERATOR_OK: readonly Action[] = [
  'dashboard.view', 'cartela.view', 'cartela.register', 'cartela.sell', 'session.view', 'session.create',
  'round.create', 'round.start', 'round.pause', 'round.resume', 'draw.manual', 'draw.auto', 'draw.history.view', 'claim.check',
];
const MAIN_ADMIN_ONLY: readonly Action[] = ['audit.view', 'operator.manage', 'settings.change', 'card.deck.manage', 'round.patterns.set', 'subscription.manage', 'subscription.gate.change', 'win.declare', 'payment.record', 'round.close'];
const OPERATOR_ONLY: readonly Action[] = ['subscription.pay'];

describe('who is an operator and who is a main admin', () => {
  test('the role comes from two facts: the online main-admin flag and the physical allowlist', () => {
    assert.equal(resolveRole({ isMainAdmin: true, onAllowlist: false }), 'main_admin');
    assert.equal(resolveRole({ isMainAdmin: true, onAllowlist: true }), 'main_admin');
    assert.equal(resolveRole({ isMainAdmin: false, onAllowlist: true }), 'operator');
    assert.equal(resolveRole({ isMainAdmin: false, onAllowlist: false }), null);
  });

  test('every action is an operator action, a main-admin-only action, an operator-only action, or round.cancel (nothing is left undecided)', () => {
    const covered = new Set<Action>([...OPERATOR_OK, ...MAIN_ADMIN_ONLY, ...OPERATOR_ONLY, 'round.cancel']);
    assert.equal(covered.size, ACTIONS.length);
    for (const a of ACTIONS) assert.ok(covered.has(a), a);
  });
});

describe('what each role may do', () => {
  test('an operator may do every routine action, with no fresh check and no PIN', () => {
    for (const a of OPERATOR_OK) assert.deepEqual(authorize('operator', a), { allowed: true, fresh: false, pin: false }, a);
  });

  test('an operator is refused the main-admin actions with 403 and the reason main_admin_required', () => {
    for (const a of MAIN_ADMIN_ONLY) assert.deepEqual(authorize('operator', a), { allowed: false, reason: 'main_admin_required', status: 403 }, a);
  });

  test('subscription.pay (paying for their own subscription) is for operators only: fresh, no PIN; a main admin and anyone else are refused', () => {
    assert.deepEqual(authorize('operator', 'subscription.pay'), { allowed: true, fresh: true, pin: false });
    assert.deepEqual(authorize('main_admin', 'subscription.pay'), { allowed: false, reason: 'not_authorized', status: 403 });
    assert.deepEqual(authorize(null, 'subscription.pay'), { allowed: false, reason: 'not_authorized', status: 403 });
    assert.ok(actionsFor('operator').includes('subscription.pay'));
    assert.ok(!actionsFor('main_admin').includes('subscription.pay'));
    assert.ok(!actionsFor('operator').includes('subscription.manage'));
  });

  test('a main admin may do every routine action as well', () => {
    for (const a of OPERATOR_OK) assert.deepEqual(authorize('main_admin', a), { allowed: true, fresh: false, pin: false }, a);
  });

  test('main-admin actions always need a fresh check. Settings and operator management also need the PIN, audit reading does not', () => {
    assert.deepEqual(authorize('main_admin', 'audit.view'), { allowed: true, fresh: true, pin: false });
    assert.deepEqual(authorize('main_admin', 'operator.manage'), { allowed: true, fresh: true, pin: true });
    assert.deepEqual(authorize('main_admin', 'settings.change'), { allowed: true, fresh: true, pin: true });
    assert.deepEqual(authorize('main_admin', 'card.deck.manage'), { allowed: true, fresh: true, pin: true }); // P5-B1
    assert.deepEqual(authorize('main_admin', 'round.patterns.set'), { allowed: true, fresh: true, pin: true }); // P5-C
  });

  test('B2: subscription.gate.change (turning the subscription gate on or off) is its own main-admin action: fresh, with the PIN; never implied', () => {
    assert.ok(ACTIONS.includes('subscription.gate.change'));
    assert.equal(parseAction('subscription.gate.change'), 'subscription.gate.change');
    assert.deepEqual(authorize('main_admin', 'subscription.gate.change'), { allowed: true, fresh: true, pin: true });
    assert.deepEqual(authorize('operator', 'subscription.gate.change'), { allowed: false, reason: 'main_admin_required', status: 403 });
    assert.deepEqual(authorize(null, 'subscription.gate.change'), { allowed: false, reason: 'not_authorized', status: 403 });
    assert.ok(actionsFor('main_admin').includes('subscription.gate.change'));
    assert.ok(!actionsFor('operator').includes('subscription.gate.change'));
    assert.notEqual(parseAction('subscription.gate.change'), parseAction('subscription.manage'), 'a separate action, not subscription.manage');
  });

  test('P5-B1: card.deck.manage (create and activate decks) is main admin only, fresh, with the PIN', () => {
    assert.ok(ACTIONS.includes('card.deck.manage'));
    assert.equal(ACTIONS.length, 26); // 18 in P5-B1, P5-C's round.patterns.set, the Subscriptions tab's subscription.manage and subscription.pay, B2's subscription.gate.change, W1's claim.check, W2's win.declare, P5-H's payment.record and round.close
    assert.deepEqual(authorize('operator', 'card.deck.manage'), { allowed: false, reason: 'main_admin_required', status: 403 });
    assert.deepEqual(authorize(null, 'card.deck.manage'), { allowed: false, reason: 'not_authorized', status: 403 });
    assert.ok(actionsFor('main_admin').includes('card.deck.manage'));
    assert.ok(!actionsFor('operator').includes('card.deck.manage'));
    assert.equal(parseAction('card.deck.manage'), 'card.deck.manage');
  });

  test('P5-H: payment.record (payouts and refunds paid, the Money tab) and round.close are main admin only, fresh, with the PIN', () => {
    for (const a of ['payment.record', 'round.close'] as const) {
      assert.ok(ACTIONS.includes(a), a);
      assert.deepEqual(authorize('main_admin', a), { allowed: true, fresh: true, pin: true }, a);
      assert.deepEqual(authorize('operator', a), { allowed: false, reason: 'main_admin_required', status: 403 }, a);
      assert.deepEqual(authorize(null, a), { allowed: false, reason: 'not_authorized', status: 403 }, a);
      assert.ok(actionsFor('main_admin').includes(a) && !actionsFor('operator').includes(a), a);
    }
  });

  test('W2: win.declare (confirm or reject a detected win) is main admin only, fresh, with the PIN', () => {
    assert.ok(ACTIONS.includes('win.declare'));
    assert.deepEqual(authorize('main_admin', 'win.declare'), { allowed: true, fresh: true, pin: true });
    assert.deepEqual(authorize('operator', 'win.declare'), { allowed: false, reason: 'main_admin_required', status: 403 });
    assert.deepEqual(authorize(null, 'win.declare'), { allowed: false, reason: 'not_authorized', status: 403 });
  });

  test('P5-C: round.patterns.set (select the winning patterns) is main admin only, fresh, with the PIN, in every round state', () => {
    assert.ok(ACTIONS.includes('round.patterns.set'));
    for (const state of [undefined, ...ROUND_STATES]) {
      const ctx = state ? { roundState: state } : {};
      assert.deepEqual(authorize('main_admin', 'round.patterns.set', ctx), { allowed: true, fresh: true, pin: true }, String(state));
      assert.deepEqual(authorize('operator', 'round.patterns.set', ctx), { allowed: false, reason: 'main_admin_required', status: 403 }, String(state));
    }
    assert.ok(actionsFor('main_admin').includes('round.patterns.set'));
    assert.ok(!actionsFor('operator').includes('round.patterns.set'));
    assert.equal(parseAction('round.patterns.set'), 'round.patterns.set');
  });

  test('someone who is neither main admin nor on the allowlist is refused everything', () => {
    for (const a of ACTIONS) for (const state of [undefined, ...ROUND_STATES]) assert.deepEqual(authorize(null, a, state ? { roundState: state } : {}), { allowed: false, reason: 'not_authorized', status: 403 }, `${a} ${state}`);
  });
});

describe('cancelling a round (RULES.md, "Cancelled rounds")', () => {
  const expected: Readonly<Record<RoundState, Readonly<Record<Role, 'ok' | 'main_admin_required' | 'not_authorized'>>>> = {
    selling: { operator: 'ok', main_admin: 'ok' },
    drawing: { operator: 'main_admin_required', main_admin: 'ok' },
    paused: { operator: 'main_admin_required', main_admin: 'ok' },
    win_pending: { operator: 'not_authorized', main_admin: 'not_authorized' }, // RULES.md: only by rejecting the detected win (W2)
    won: { operator: 'not_authorized', main_admin: 'not_authorized' },
    settled: { operator: 'not_authorized', main_admin: 'not_authorized' },
    cancelled: { operator: 'not_authorized', main_admin: 'not_authorized' },
  };

  test('all 14 combinations of role and round state', () => {
    for (const state of ROUND_STATES) {
      for (const role of ROLES) {
        const d = authorize(role, 'round.cancel', { roundState: state });
        const want = expected[state][role];
        if (want === 'ok') assert.deepEqual(d, { allowed: true, fresh: true, pin: true }, `${role} ${state}`);
        else assert.deepEqual(d, { allowed: false, reason: want, status: 403 }, `${role} ${state}`);
      }
    }
  });

  test('without a known round state nobody can cancel, because the rule cannot be applied', () => {
    for (const role of ROLES) assert.deepEqual(authorize(role, 'round.cancel'), { allowed: false, reason: 'round_state_unknown', status: 403 });
  });
});

describe('refusals are always 403', () => {
  test('across every role, action and round state, a refusal is HTTP 403 and never 401', () => {
    let refusals = 0;
    for (const role of [...ROLES, null] as const) {
      for (const action of ACTIONS) {
        for (const state of [undefined, ...ROUND_STATES]) {
          const d = authorize(role, action, state ? { roundState: state } : {});
          if (!d.allowed) {
            refusals += 1;
            assert.equal(d.status, 403);
          }
        }
      }
    }
    assert.ok(refusals > 50);
  });

  test('actionsFor lists what a role can ever do', () => {
    assert.deepEqual([...actionsFor('operator')].sort(), [...OPERATOR_OK, ...OPERATOR_ONLY, 'round.cancel'].sort());
    assert.deepEqual([...actionsFor('main_admin')].sort(), ACTIONS.filter((a) => !OPERATOR_ONLY.includes(a)).sort());
    assert.ok(!actionsFor('operator').includes('settings.change'));
  });

  test('parseAction accepts only the known names', () => {
    for (const a of ACTIONS) assert.equal(parseAction(a), a);
    for (const bad of ['', 'round', 'Round.Start', 'cartela.delete', null, 3, undefined, '__proto__']) assert.equal(parseAction(bad), null, String(bad));
  });
});
