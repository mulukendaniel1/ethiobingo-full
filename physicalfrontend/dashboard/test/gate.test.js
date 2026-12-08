// B2: the subscription gate on the dashboard, and B1's refusal codes in words.
//   rules    gateChoice: 'change' only for the main admin whose session offers subscription.gate.change (its own action; the
//            backend's actionsFor gives it to the main admin only); newBusinessText for account_disabled, subscription_suspended
//            and subscription_inactive; the gate history line says on or off.
//   actions  setGate through the real api.js: PATCH /subscriptions/gate { enabled, expectedVersion, pin }, the backend's own
//            refusals (errors.ts); every answer loads the tab again, so the status shown is the backend's; an operator, or a main
//            admin without the action, sends nothing; no PIN kept or said.
//   view     the Subscription enforcement card: On or Off from the loaded data; the control only for 'change'; the form says
//            what will happen, asks for the PIN (a password field, emptied at once), closes on Keep and when the gate changes;
//            an operator gets no card at all.
//   B1       a refused new round or sale says why in the operator's words.
import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { createApi } from '../api.js';
import { createStore } from '../store.js';
import { makeSubscriptionActions } from '../subscriptionActions.js';
import { buildSubscriptionPanel } from '../subscriptionView.js';
import { GATE_TEXT, gateChoice, gateQuestion, historyLine, newBusinessText } from '../subscriptionRules.js';
import { actionMessage } from '../roundActions.js';
import { refusalMessage } from '../saleActions.js';
import { all, byRole, fakeDocument } from './fakeDom.js';

const BACKEND = new URL('../../../physicalbackend/src/', import.meta.url);
const { errorResponse } = await import(new URL('http/errors.ts', BACKEND).href);
const { SubscriptionServiceError } = await import(new URL('services/subscriptionService.ts', BACKEND).href);
const { PinServiceError } = await import(new URL('services/pinService.ts', BACKEND).href);
const { NewBusinessRefusedError } = await import(new URL('services/newBusiness.ts', BACKEND).href);
const { overviewDto, gateDto } = await import(new URL('routes/subscriptions.ts', BACKEND).href);
const { actionsFor } = await import(new URL('domain/permissions.ts', BACKEND).href);

const QUIET_LOG = { error() {} };
const refuse = (e) => errorResponse(e, QUIET_LOG);
const json = (status, body) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
const PIN = '482915';
const T = '2026-12-05T09:00:00.000Z';
const ADMIN = { userId: 'u_admin', isMainAdmin: true, role: 'main_admin', actions: [...actionsFor('main_admin')], pinSet: true };
const ADMIN_NO_GATE = { ...ADMIN, actions: ADMIN.actions.filter((a) => a !== 'subscription.gate.change') };
const OPERATOR = { userId: 'u_op', isMainAdmin: false, role: 'operator', actions: [...actionsFor('operator')], pinSet: true };
const GATE = (enabled, version) => ({ enabled, version, updatedBy: version === 1 ? 'system:migration' : 'u_admin', updatedAt: T });
const OVERVIEW = (enabled = false, version = 1) => overviewDto({ now: T, gate: GATE(enabled, version), plans: [], operators: [], payments: [] });
const signedIn = (info) => ({ sessionStatus: 'signed_in', sessionInfo: info, busy: {} });

describe('gate rules', () => {
  test('gateChoice: change only for the main admin with subscription.gate.change; the backend gives it to the main admin only', () => {
    assert.ok(ADMIN.actions.includes('subscription.gate.change'));
    assert.ok(!OPERATOR.actions.includes('subscription.gate.change'));
    assert.equal(gateChoice(/** @type {any} */ (signedIn(ADMIN))), 'change');
    assert.equal(gateChoice(/** @type {any} */ (signedIn(ADMIN_NO_GATE))), 'read', 'subscription.manage alone never implies it');
    assert.equal(gateChoice(/** @type {any} */ (signedIn(OPERATOR))), 'read');
    assert.equal(gateChoice(/** @type {any} */ (signedIn({ ...OPERATOR, actions: [...OPERATOR.actions, 'subscription.gate.change'] }))), 'read', 'an operator never, whatever the list says');
    assert.equal(gateChoice(/** @type {any} */ ({ sessionStatus: 'signed_out', sessionInfo: null, busy: {} })), 'read');
  });

  test('the B1 refusal codes in words; anything else is not theirs', () => {
    assert.match(String(newBusinessText('account_disabled')), /account is disabled/);
    assert.match(String(newBusinessText('subscription_suspended')), /suspended.*reinstates/);
    assert.match(String(newBusinessText('subscription_inactive')), /not active.*payment request on the Subscriptions tab/);
    for (const c of ['subscription_suspended', 'subscription_inactive']) assert.match(String(newBusinessText(c)), /a round already running can still be finished/i);
    assert.equal(newBusinessText('round_already_live'), null);
  });

  test('the confirmation says what will happen; the history line says on or off', () => {
    assert.match(gateQuestion(true), /^Turn subscription enforcement on\?.*Rounds already running are not affected/);
    assert.match(gateQuestion(false), /^Turn subscription enforcement off\?.*Suspended subscriptions still block/);
    const line = (enabled) => JSON.stringify(historyLine({ seq: 3, at: T, actorId: 'u_admin', action: 'subscription.gate.changed', payload: { enabled, previous: !enabled, version: 2 } }, 'UTC'));
    assert.match(line(true), /Subscription gate changed.*turned on/);
    assert.match(line(false), /turned off/);
  });
});

function actionsSetup(info = ADMIN) {
  const pending = [];
  const sent = [];
  const fetchImpl = (url, init) => new Promise((resolve, reject) => {
    const u = new URL(url);
    const call = { method: init.method, path: u.pathname, body: init.body === undefined ? undefined : JSON.parse(init.body), resolve, reject };
    sent.push(call);
    pending.push(call);
    init.signal.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError')), { once: true });
  });
  const ctrl = new AbortController();
  const session = { snapshot: () => ({ token: 'tok', epoch: 1, signal: ctrl.signal }), isCurrent: (e) => e === 1, expired() {} };
  const api = createApi({ baseUrl: 'http://localhost:4100', session, fetchImpl });
  const store = createStore();
  store.set({ sessionStatus: 'signed_in', sessionInfo: info, overview: { overview: { day: { timeZone: 'UTC' } } } });
  const said = [];
  const actions = makeSubscriptionActions({ api, store, say: (kind, text) => said.push({ kind, text }), notAllowed() {}, now: () => Date.parse(T) });
  const take = (method, path) => {
    const i = pending.findIndex((p) => p.method === method && p.path === path);
    assert.ok(i >= 0, `a pending ${method} ${path}; pending: ${pending.map((p) => `${p.method} ${p.path}`).join(', ')}`);
    return pending.splice(i, 1)[0];
  };
  const answerLoad = (enabled, version) => {
    take('GET', '/subscriptions').resolve(json(200, OVERVIEW(enabled, version)));
    take('GET', '/subscriptions/history').resolve(json(200, { records: [] }));
  };
  const settle = async () => { for (let i = 0; i < 10; i += 1) await new Promise((r) => setImmediate(r)); };
  const noPin = () => assert.equal((JSON.stringify(store.get()) + JSON.stringify(said)).includes(PIN), false, 'the PIN is kept or shown');
  return { store, actions, said, sent, take, answerLoad, settle, noPin };
}

describe('gate actions', () => {
  test('turning it on: PATCH /subscriptions/gate { enabled, expectedVersion, pin }; success said; the tab loaded again from the backend', async () => {
    const t = actionsSetup();
    const p = t.actions.setGate(true, 1, PIN);
    await t.settle();
    const c = t.take('PATCH', '/subscriptions/gate');
    assert.deepEqual(c.body, { enabled: true, expectedVersion: 1, pin: PIN });
    c.resolve(json(200, { gate: gateDto(GATE(true, 2)) }));
    assert.deepEqual(await p, { kind: 'done' });
    assert.deepEqual(t.said, [{ kind: 'success', text: 'Subscription enforcement is now on.' }]);
    await t.settle();
    t.answerLoad(true, 2);
    await t.settle();
    assert.equal(/** @type {any} */ (t.store.get().subscriptions).overview.gate.enabled, true, 'the status shown is the backend\'s');
    t.noPin();
  });

  test('refusals: wrong PIN, locked, not the main admin, changed meanwhile, already set; each said, nothing changed here, the tab loaded again', async () => {
    const cases = [
      [new PinServiceError('pin_rejected', 'wrong'), /Subscription enforcement not changed: the PIN is wrong/],
      [new PinServiceError('pin_locked', 'locked'), /not changed: too many wrong PINs/],
      [null, /only the main admin may turn subscription enforcement on or off/],
      [new SubscriptionServiceError('version_conflict', 'the subscription gate was changed meanwhile'), /it was changed meanwhile/],
      [new SubscriptionServiceError('invalid_input', 'already on', { field: 'enabled', reason: 'unchanged' }), /it already has that setting/],
    ];
    for (const [err, words] of cases) {
      const t = actionsSetup();
      const p = t.actions.setGate(true, 1, PIN);
      await t.settle();
      t.take('PATCH', '/subscriptions/gate').resolve(err === null ? json(403, { error: 'Only a main admin may do this', code: 'main_admin_required' }) : refuse(err));
      assert.deepEqual(await p, { kind: 'refused' });
      assert.equal(t.said.length, 1);
      assert.equal(t.said[0].kind, 'error');
      assert.match(t.said[0].text, words);
      await t.settle();
      t.answerLoad(false, 1); // loaded again: what the tab shows is the backend's
      await t.settle();
      t.noPin();
    }
  });

  test('an operator, or a main admin whose session does not offer subscription.gate.change, sends nothing; a non-boolean is never sent', async () => {
    for (const info of [OPERATOR, ADMIN_NO_GATE]) {
      const t = actionsSetup(info);
      assert.deepEqual(await t.actions.setGate(true, 1, PIN), { kind: 'stale' });
      assert.deepEqual(t.sent, []);
    }
    const t = actionsSetup();
    assert.deepEqual(await t.actions.setGate(/** @type {any} */ ('true'), 1, PIN), { kind: 'invalid' });
    assert.deepEqual(t.sent, []);
  });
});

function viewSetup(info, enabled = false, version = 1, onGate = undefined) {
  const { doc } = fakeDocument();
  const store = createStore();
  store.set({ sessionStatus: 'signed_in', sessionInfo: info, overview: { overview: { day: { timeZone: 'UTC' } } } });
  store.update((s) => ({ ...s, subscriptions: { overview: { now: T, gate: GATE(enabled, version), plans: [], operators: [], payments: [] }, history: [], error: null } }));
  const sends = [];
  const field = (r) => all(panel.element).find((e) => e.getAttribute('data-role') === r) ?? null;
  const panel = buildSubscriptionPanel(doc, {
    onReload: async () => {},
    onPlan: async () => ({ kind: 'done' }),
    onDecide: async () => ({ kind: 'done' }),
    onSuspension: async () => ({ kind: 'done' }),
    onGate: onGate ?? (async (en, ver, pin) => { sends.push({ en, ver, pin, pinFieldThen: field('gate-pin')?.value }); return { kind: 'done' }; }),
  });
  store.subscribe(panel.update);
  panel.update(store.get());
  const role = (r) => byRole(panel.element, r);
  return { store, panel, sends, role, field };
}
const settle = async () => { for (let i = 0; i < 5; i += 1) await new Promise((r) => setImmediate(r)); };

describe('the Subscription enforcement card', () => {
  test('the main admin with the action: Off, what it means, the version and last change, and Turn enforcement on…', () => {
    const v = viewSetup(ADMIN);
    assert.match(v.role('gate-status').textContent, /Off/);
    assert.match(v.role('subscriptions-gate').textContent, new RegExp(`^Subscription gate: off\\. ${GATE_TEXT.off.replace(/[.?]/g, '\\$&')}`));
    assert.equal(v.role('gate-always').textContent, GATE_TEXT.always);
    assert.match(v.role('gate-changed').textContent, /^Version 1; last changed .* by system:migration\.$/);
    assert.equal(v.role('gate-open').textContent, 'Turn enforcement on…');
    assert.equal(v.role('gate-form'), null, 'no form until asked');
    const on = viewSetup(ADMIN, true, 2);
    assert.match(on.role('gate-status').textContent, /On/);
    assert.equal(on.role('gate-open').textContent, 'Turn enforcement off…');
  });

  test('confirming: the question, the PIN (a password field, emptied at once), then onGate with the target and the version shown', async () => {
    const v = viewSetup(ADMIN);
    v.role('gate-open').dispatch('click');
    assert.equal(v.role('gate-question').textContent, gateQuestion(true));
    assert.equal(v.role('gate-submit').textContent, 'Turn enforcement on');
    assert.equal(v.field('gate-pin').getAttribute('type'), 'password');
    v.role('gate-form').dispatch('submit');
    assert.match(v.role('gate-error').textContent, /Enter your PIN to turn subscription enforcement on\./);
    assert.deepEqual(v.sends, [], 'no PIN: nothing sent');
    v.field('gate-pin').value = PIN;
    v.role('gate-form').dispatch('submit');
    await settle();
    assert.deepEqual(v.sends, [{ en: true, ver: 1, pin: PIN, pinFieldThen: '' }], 'the PIN field was emptied before onGate ran');
    assert.equal(v.role('gate-form'), null, 'closed after the answer');
  });

  test('Keep closes and sends nothing; the gate changed meanwhile closes the form and empties its PIN', () => {
    const v = viewSetup(ADMIN);
    v.role('gate-open').dispatch('click');
    v.field('gate-pin').value = PIN;
    v.role('gate-keep').dispatch('click');
    assert.equal(v.role('gate-form'), null);
    assert.equal(v.field('gate-pin')?.value ?? '', '');
    v.role('gate-open').dispatch('click');
    v.field('gate-pin').value = PIN;
    v.store.update((s) => ({ ...s, subscriptions: { overview: { now: T, gate: GATE(true, 2), plans: [], operators: [], payments: [] }, history: [], error: null } }));
    assert.equal(v.role('gate-form'), null, 'the version moved: the form closes');
    assert.match(v.role('gate-status').textContent, /On/, 'the backend\'s new status is shown');
    assert.deepEqual(v.sends, []);
  });

  test('a main admin without the action sees the status read only; an operator gets no card at all', () => {
    const ro = viewSetup(ADMIN_NO_GATE);
    assert.match(ro.role('gate-status').textContent, /Off/);
    assert.equal(ro.role('gate-open'), null);
    assert.equal(ro.role('gate-read-only').textContent, GATE_TEXT.readOnly);
    const op = viewSetup(OPERATOR);
    assert.equal(op.role('subscription-gate-card'), null);
    assert.equal(op.role('gate-open'), null);
    assert.equal(op.panel.element.childNodes.length, 0);
  });

  test('every gate control is disabled while a subscription change runs', () => {
    const v = viewSetup(ADMIN);
    v.store.update((s) => ({ ...s, busy: { ...s.busy, 'subscription-change': true } }));
    assert.equal(v.role('gate-open').disabled, true);
    v.role('gate-open').dispatch('click');
    assert.equal(v.role('gate-form'), null, 'not opened while busy');
  });
});

describe('B1 refusals in the operator\'s words', () => {
  test('a new round and a new sale say why, from the backend\'s own 403 answers', async () => {
    const A = { cartelaNumber: 5, cartelaCode: 'C005', roundNumber: 4 };
    for (const code of ['account_disabled', 'subscription_suspended', 'subscription_inactive']) {
      const body = await refuse(new NewBusinessRefusedError(code)).json();
      assert.equal(body.code, code);
      const err = { code: body.code, status: 403, message: body.error, details: {} };
      assert.equal(actionMessage(err, 'create'), `Round not created: ${newBusinessText(code)}`);
      assert.equal(refusalMessage(err, A), `Not sold: ${newBusinessText(code)}`);
    }
  });
});
