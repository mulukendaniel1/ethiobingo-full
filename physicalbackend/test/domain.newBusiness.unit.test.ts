// B1: the new-business decision (src/domain/subscription.ts): creating a round and selling a cartela. Three separate checks in a fixed
// order (account, suspension, subscription); the main admin passes all three; the gate decides only the subscription check.
import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { accountCheck, newBusinessDecision, subscriptionGate, suspensionCheck, type SubscriptionState } from '../src/domain/subscription.ts';

const NOW = new Date('2026-12-04T09:00:00.000Z');
const at = (ms: number) => new Date(NOW.getTime() + ms);
const DAY = 86_400_000;
const ACTIVE: SubscriptionState = { endsAt: at(7 * DAY), suspended: false };
const EXPIRED: SubscriptionState = { endsAt: at(-DAY), suspended: false };
const SUSPENDED_ACTIVE: SubscriptionState = { endsAt: at(7 * DAY), suspended: true };
const SUSPENDED_EXPIRED: SubscriptionState = { endsAt: at(-DAY), suspended: true };
const SUBS: ReadonlyArray<readonly [string, SubscriptionState | null]> = [
  ['none', null], ['active', ACTIVE], ['expired', EXPIRED], ['suspended+active', SUSPENDED_ACTIVE], ['suspended+expired', SUSPENDED_EXPIRED],
];
const decide = (o: { role?: 'operator' | 'main_admin'; onAllowlist?: boolean; gateEnabled: boolean; subscription: SubscriptionState | null; now?: Date }) =>
  newBusinessDecision({ role: o.role ?? 'operator', onAllowlist: o.onAllowlist ?? true, gateEnabled: o.gateEnabled, subscription: o.subscription, now: o.now ?? NOW });
const code = (d: ReturnType<typeof decide>) => (d.allowed ? 'allowed' : d.code);

describe('newBusinessDecision: the full matrix', () => {
  test('an allowlisted operator: gate off refuses only a suspension; gate on also needs an active subscription', () => {
    const expected: Record<string, [string, string]> = {
      none: ['allowed', 'subscription_inactive'],
      active: ['allowed', 'allowed'],
      expired: ['allowed', 'subscription_inactive'],
      'suspended+active': ['subscription_suspended', 'subscription_suspended'],
      'suspended+expired': ['subscription_suspended', 'subscription_suspended'],
    };
    for (const [name, sub] of SUBS) {
      assert.deepEqual([code(decide({ gateEnabled: false, subscription: sub })), code(decide({ gateEnabled: true, subscription: sub }))], expected[name], name);
    }
  });

  test('an operator no longer on the allowlist (a disabled account): account_disabled, whatever the subscription and the gate', () => {
    for (const [name, sub] of SUBS) {
      for (const gateEnabled of [false, true]) {
        assert.equal(code(decide({ onAllowlist: false, gateEnabled, subscription: sub })), 'account_disabled', `${name} gate ${gateEnabled}`);
      }
    }
  });

  test('the main admin passes every combination: not on the allowlist, suspended, expired, none, gate on or off', () => {
    for (const [name, sub] of SUBS) {
      for (const gateEnabled of [false, true]) {
        for (const onAllowlist of [false, true]) {
          assert.equal(code(decide({ role: 'main_admin', onAllowlist, gateEnabled, subscription: sub })), 'allowed', `${name} gate ${gateEnabled} list ${onAllowlist}`);
        }
      }
    }
  });

  test('order: account before suspension before subscription', () => {
    assert.equal(code(decide({ onAllowlist: false, gateEnabled: true, subscription: SUSPENDED_EXPIRED })), 'account_disabled');
    assert.equal(code(decide({ gateEnabled: true, subscription: SUSPENDED_EXPIRED })), 'subscription_suspended');
  });

  test('expiry boundary (grace 0): active up to 1 ms before endsAt, refused at endsAt and after, with the gate on', () => {
    const sub: SubscriptionState = { endsAt: NOW, suspended: false };
    assert.equal(code(decide({ gateEnabled: true, subscription: sub, now: at(-1) })), 'allowed');
    assert.equal(code(decide({ gateEnabled: true, subscription: sub, now: NOW })), 'subscription_inactive');
    assert.equal(code(decide({ gateEnabled: true, subscription: sub, now: at(1) })), 'subscription_inactive');
  });
});

describe('the three checks stay separate', () => {
  test('accountCheck looks at the allowlist only', () => {
    assert.deepEqual(accountCheck({ role: 'operator', onAllowlist: true }), { allowed: true });
    assert.deepEqual(accountCheck({ role: 'operator', onAllowlist: false }), { allowed: false, code: 'account_disabled' });
    assert.deepEqual(accountCheck({ role: 'main_admin', onAllowlist: false }), { allowed: true });
  });

  test('suspensionCheck looks at the suspension only: not the end date, not the gate', () => {
    assert.deepEqual(suspensionCheck({ role: 'operator', subscription: null }), { allowed: true });
    assert.deepEqual(suspensionCheck({ role: 'operator', subscription: EXPIRED }), { allowed: true });
    assert.deepEqual(suspensionCheck({ role: 'operator', subscription: SUSPENDED_ACTIVE }), { allowed: false, code: 'subscription_suspended' });
    assert.deepEqual(suspensionCheck({ role: 'main_admin', subscription: SUSPENDED_ACTIVE }), { allowed: true });
  });

  test('subscriptionGate is unchanged: gate off allows everything, the suspension rule lives in suspensionCheck', () => {
    assert.deepEqual(subscriptionGate({ gateEnabled: false, role: 'operator', subscription: SUSPENDED_ACTIVE, now: NOW }), { allowed: true });
    assert.deepEqual(subscriptionGate({ gateEnabled: true, role: 'operator', subscription: null, now: NOW }), { allowed: false, code: 'subscription_inactive' });
  });
});
