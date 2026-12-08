// Stage S3a: the dashboard's display rules, cross-checked against the backend. The backend domain files are only imported (Node
// strips their types) and read; nothing is written. Every state, command and role must give the same answer as the backend, so
// a hint can never drift from the rules it mirrors. No timer appears anywhere in the rules. P5-E: automatic drawing is offered
// (the server draws), labelled with its interval when it is known, and an auto round is never drawn by hand.
import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import * as rules from '../rules.js';

const DOMAIN = new URL('../../../physicalbackend/src/domain/', import.meta.url);
const sm = await import(new URL('roundStateMachine.ts', DOMAIN).href);
const perms = await import(new URL('permissions.ts', DOMAIN).href);
const drawDomain = await import(new URL('draw.ts', DOMAIN).href);

describe('dashboard rules', () => {
  test('the states and operator commands are the backend lists', () => {
    assert.deepEqual([...rules.ROUND_STATES], [...sm.ROUND_STATES]);
    assert.deepEqual([...rules.OPERATOR_COMMANDS], [...sm.OPERATOR_COMMANDS]);
  });

  test('commandAllowed equals nextState(...).ok for every state, operator command and sale count', () => {
    for (const state of sm.ROUND_STATES) {
      for (const command of sm.OPERATOR_COMMANDS) {
        for (const soldCount of [0, 1, 5]) {
          assert.equal(rules.commandAllowed(state, command, { soldCount }), sm.nextState(state, command, { soldCount }).ok, `${command} ${state} sold ${soldCount}`);
        }
      }
    }
    assert.equal(rules.commandAllowed('selling', 'declare_win', { soldCount: 1 }), false, 'never offered');
    assert.equal(rules.commandAllowed('won', 'settle', { soldCount: 1 }), false, 'never offered');
    assert.equal(rules.commandAllowed('nonsense', 'start', { soldCount: 1 }), false);
  });

  test('cancelPermitted equals the backend round.cancel decision for every role and state', () => {
    for (const role of [...perms.ROLES, null]) {
      for (const state of sm.ROUND_STATES) {
        assert.equal(rules.cancelPermitted(role, state), perms.authorize(role, 'round.cancel', { roundState: state }).allowed, `${role} ${state}`);
      }
    }
  });

  test('canSell and canDraw equal the backend, and the action names used are backend actions', () => {
    for (const state of sm.ROUND_STATES) {
      assert.equal(rules.canSell(state), sm.canSell(state), state);
      assert.equal(rules.canDraw(state), sm.canDraw(state), state);
    }
    const used = [...readFileSync(new URL('../rules.js', import.meta.url), 'utf8').matchAll(/has\('([a-z.]+)'\)/g)].map((m) => m[1]);
    assert.ok(used.length >= 7);
    for (const a of used) assert.ok(perms.ACTIONS.includes(a), a);
  });

  test('roundButtons with the backend action lists: operator and main admin, every state', () => {
    for (const role of perms.ROLES) {
      const actions = [...perms.actionsFor(role)];
      for (const state of sm.ROUND_STATES) {
        for (const soldCount of [0, 1]) {
          const b = rules.roundButtons({ state, drawMode: 'manual-server' }, { soldCount, role, actions });
          for (const c of sm.OPERATOR_COMMANDS) {
            const backend = sm.nextState(state, c, { soldCount }).ok && perms.authorize(role, `round.${c}`, { roundState: state }).allowed;
            assert.equal(b[c], backend, `${role} ${c} ${state} ${soldCount}`);
          }
          assert.equal(b.sell, sm.canSell(state) && perms.authorize(role, 'cartela.sell').allowed);
          assert.equal(b.draw, sm.canDraw(state) && perms.authorize(role, 'draw.manual').allowed);
          assert.equal(b.create, false, 'a live round exists');
        }
      }
      assert.equal(rules.roundButtons(null, { soldCount: 0, role, actions }).create, true);
    }
    const none = rules.roundButtons({ state: 'selling' }, { soldCount: 1, role: 'operator', actions: [] });
    assert.deepEqual(Object.values(none).filter(Boolean), [], 'no action from the server: no button');
  });

  test('P5-E: automatic drawing is offered and labelled; an auto round takes no draw request; no timer in the rules', () => {
    assert.deepEqual([...rules.OFFERED_DRAW_MODES], ['manual-server', 'manual-keyed', 'auto']);
    assert.deepEqual([...rules.OFFERED_DRAW_MODES].sort(), [...drawDomain.DRAW_MODES].sort(), 'every backend draw mode, nothing else');
    const AUTO = 'Automatic: the server draws while an operator dashboard is connected';
    assert.equal(rules.drawModeLabel('auto'), AUTO, 'no interval: history, the overview and the create button');
    assert.equal(rules.drawModeLabel('auto', 4000), 'Automatic: the server draws every 4 s while an operator dashboard is connected');
    assert.equal(rules.drawModeLabel('auto', 2500), 'Automatic: the server draws every 2.5 s while an operator dashboard is connected');
    for (const bad of [0, -1, 1.5, '4000', null, undefined, NaN]) assert.equal(rules.drawModeLabel('auto', bad), AUTO, String(bad));
    assert.equal(rules.drawModeLabel('manual-server', 4000), 'Manual (server draws)', 'a manual label never names an interval');
    assert.equal(rules.drawModeLabel('x'), 'Unknown draw mode');
    for (const m of drawDomain.DRAW_MODES) assert.equal(rules.drawKind(m), m === 'auto' ? 'auto' : drawDomain.hasServerBallOrder(m) ? 'next' : 'keyed', m);
    for (const m of [...drawDomain.DRAW_MODES, 'AUTO', 'auto ', null]) assert.equal(rules.isAutoMode(m), m === 'auto', String(m));
    assert.equal(rules.formatSeconds(4000), '4');
    assert.equal(rules.formatSeconds(1000), '1');
    assert.equal(rules.formatSeconds(60000), '60');
    for (const bad of [-1, 1.5, '4000', null]) assert.equal(rules.formatSeconds(bad), '—');
    const ctx = { soldCount: 1, role: 'operator', actions: [...perms.actionsFor('operator')] };
    const b = rules.roundButtons({ state: 'drawing', drawMode: 'auto' }, ctx);
    assert.equal(b.draw, false, 'an auto round is never drawn by hand');
    assert.equal(b.pause, true, 'pause works as for any round');
    assert.equal(rules.roundButtons({ state: 'paused', drawMode: 'auto' }, ctx).resume, true);
    assert.match(rules.NOT_AVAILABLE.autoDraw, /30 s after the last heartbeat/, 'the overview note states how it works');
    const code = readFileSync(new URL('../rules.js', import.meta.url), 'utf8').replace(/\/\*[\s\S]*?\*\/|\/\/[^\n]*/g, '');
    assert.doesNotMatch(code, /setTimeout|setInterval|requestAnimationFrame|auto_draw_interval/);
    assert.equal((code.match(/'auto'/g) ?? []).length, 3, 'the mode is named in three places: offered, isAutoMode and the drawKind answer');
  });

  test('draw requests carry the drawn count seen; client request ids match the backend rule and differ each time', () => {
    assert.deepEqual(rules.drawRequest(0), { expectedDrawCount: 0 });
    assert.deepEqual(rules.drawRequest(12), { expectedDrawCount: 12 });
    for (const bad of [-1, 1.5, '3', null]) assert.throws(() => rules.drawRequest(bad), RangeError);
    const src = readFileSync(new URL('../../../physicalbackend/src/db/salesRepository.ts', import.meta.url), 'utf8');
    const re = new RegExp(/CLIENT_REQUEST_ID_RE = \/(.+)\/;/.exec(src)[1]);
    const ids = new Set(Array.from({ length: 50 }, () => rules.newClientRequestId()));
    assert.equal(ids.size, 50);
    for (const id of ids) assert.match(id, re);
    assert.equal(rules.newClientRequestId(() => new Uint8Array(16).fill(255)), 'f'.repeat(32));
  });

  test('ETB formatting from santim', () => {
    assert.equal(rules.formatEtb(1000), '10.00 ETB');
    assert.equal(rules.formatEtb(0), '0.00 ETB');
    assert.equal(rules.formatEtb(5), '0.05 ETB');
    assert.equal(rules.formatEtb(123456), '1,234.56 ETB');
    assert.equal(rules.formatEtb(100000000), '1,000,000.00 ETB');
    assert.equal(rules.formatEtb(-250), '-2.50 ETB');
    for (const bad of [1.5, '1000', null, NaN, Number.MAX_SAFE_INTEGER + 1]) assert.equal(rules.formatEtb(bad), '—');
  });

  test('what this version cannot do is stated, and the rules hold no function for it', () => {
    assert.deepEqual(Object.keys(rules.NOT_AVAILABLE).sort(), ['autoDraw', 'ending', 'settlement', 'voids', 'winner']);
    assert.equal(Object.keys(rules).some((k) => /win|settle|void|payout|prize/i.test(k)), false);
  });
});
