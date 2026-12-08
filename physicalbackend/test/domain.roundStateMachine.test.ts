import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import {
  OPERATOR_COMMANDS,
  ROUND_COMMANDS,
  ROUND_STATES,
  allowedCommands,
  canDraw,
  canSell,
  isFinalState,
  nextState,
  parseRoundCommand,
  parseRoundState,
  type RoundCommand,
  type RoundState,
} from '../src/domain/roundStateMachine.ts';

// Written independently of the implementation: these are the 10 legal moves in docs/physical-bingo/RULES.md ("Round states", Phase 5
// approved 2026-11-24; W1 owner decisions D2 and D7): a detected win waits in win_pending, then is declared or rejected.
const LEGAL: ReadonlyArray<readonly [RoundState, RoundCommand, RoundState]> = [
  ['selling', 'start', 'drawing'],
  ['drawing', 'pause', 'paused'],
  ['paused', 'resume', 'drawing'],
  ['selling', 'cancel', 'cancelled'],
  ['drawing', 'cancel', 'cancelled'],
  ['paused', 'cancel', 'cancelled'],
  ['drawing', 'detect_win', 'win_pending'],
  ['win_pending', 'declare_win', 'won'],
  ['win_pending', 'reject_win', 'cancelled'],
  ['won', 'settle', 'settled'],
];
const WITH_SALES = { soldCount: 5 };

describe('round state machine', () => {
  test('all 56 state and command pairs: exactly the 10 legal moves succeed, the other 46 are refused', () => {
    let legal = 0;
    for (const from of ROUND_STATES) {
      for (const command of ROUND_COMMANDS) {
        const expected = LEGAL.find(([f, c]) => f === from && c === command);
        const result = nextState(from, command, WITH_SALES);
        if (expected) {
          legal += 1;
          assert.equal(result.ok, true, `${command} from ${from} should work`);
          if (result.ok) assert.equal(result.to, expected[2]);
        } else {
          assert.equal(result.ok, false, `${command} from ${from} must be refused`);
        }
      }
    }
    assert.equal(legal, 10);
    assert.equal(ROUND_STATES.length * ROUND_COMMANDS.length, 56);
  });

  test('settled and cancelled are final: every command is refused with final_state', () => {
    for (const from of ['settled', 'cancelled'] as const) {
      assert.equal(isFinalState(from), true);
      for (const command of ROUND_COMMANDS) {
        const r = nextState(from, command, WITH_SALES);
        assert.deepEqual(r.ok ? null : r.code, 'final_state', `${command} from ${from}`);
      }
    }
    for (const s of ['selling', 'drawing', 'paused', 'win_pending', 'won'] as const) assert.equal(isFinalState(s), false);
  });

  test('a non-final refusal says invalid_transition and names both the state and the command', () => {
    const r = nextState('selling', 'pause', WITH_SALES);
    assert.equal(r.ok, false);
    if (!r.ok) {
      assert.equal(r.code, 'invalid_transition');
      assert.match(r.message, /pause/);
      assert.match(r.message, /selling/);
    }
  });

  test('start needs at least one sale, and only a whole number of sales counts', () => {
    for (const soldCount of [0, -1, 0.5, 1.5, Number.NaN, Number.POSITIVE_INFINITY]) {
      const r = nextState('selling', 'start', { soldCount });
      assert.equal(r.ok, false, `soldCount ${soldCount}`);
      if (!r.ok) assert.equal(r.code, 'no_sales');
    }
    const ok = nextState('selling', 'start', { soldCount: 1 });
    assert.equal(ok.ok, true);
    if (ok.ok) assert.equal(ok.closesSelling, true);
  });

  test('the sales rule applies to start only. Other moves never look at sales and never close selling', () => {
    for (const [from, command, to] of LEGAL.filter(([, c]) => c !== 'start')) {
      const r = nextState(from, command, { soldCount: 0 });
      assert.equal(r.ok, true, `${command} from ${from} with zero sales`);
      if (r.ok) {
        assert.equal(r.to, to);
        assert.equal(r.closesSelling, false);
      }
    }
  });

  test('a round can never go back to selling, from any state by any command', () => {
    for (const from of ROUND_STATES) {
      for (const command of ROUND_COMMANDS) {
        const r = nextState(from, command, WITH_SALES);
        if (r.ok) assert.notEqual(r.to, 'selling');
      }
    }
  });

  test('a full legal round: selling, drawing, paused, drawing, win_pending, won, settled', () => {
    let state: RoundState = 'selling';
    for (const command of ['start', 'pause', 'resume', 'detect_win', 'declare_win', 'settle'] as const) {
      const r = nextState(state, command, WITH_SALES);
      assert.equal(r.ok, true, `${command} from ${state}`);
      if (r.ok) state = r.to;
    }
    assert.equal(state, 'settled');
  });

  test('allowedCommands feeds the dashboard buttons: operator commands only, rules applied', () => {
    assert.deepEqual(allowedCommands('selling', { soldCount: 0 }, OPERATOR_COMMANDS), ['cancel']);
    assert.deepEqual(allowedCommands('selling', { soldCount: 3 }, OPERATOR_COMMANDS), ['start', 'cancel']);
    assert.deepEqual(allowedCommands('drawing', WITH_SALES, OPERATOR_COMMANDS), ['pause', 'cancel']);
    assert.deepEqual(allowedCommands('paused', WITH_SALES, OPERATOR_COMMANDS), ['resume', 'cancel']);
    assert.deepEqual(allowedCommands('win_pending', WITH_SALES, OPERATOR_COMMANDS), []);
    assert.deepEqual(allowedCommands('won', WITH_SALES, OPERATOR_COMMANDS), []);
    assert.deepEqual(allowedCommands('settled', WITH_SALES, OPERATOR_COMMANDS), []);
    assert.deepEqual(allowedCommands('cancelled', WITH_SALES, OPERATOR_COMMANDS), []);
    // the money-phase commands are never offered to the operator
    assert.ok(!OPERATOR_COMMANDS.includes('declare_win') && !OPERATOR_COMMANDS.includes('settle'));
    // W1: neither the detection (made by the draw) nor the main admin's rejection (W2) is an operator command
    assert.ok(!OPERATOR_COMMANDS.includes('detect_win') && !OPERATOR_COMMANDS.includes('reject_win'));
  });

  test('W1: a detected win only waits for the main admin. No draw, pause, resume or ordinary cancel; declare or reject only', () => {
    assert.deepEqual(allowedCommands('win_pending', WITH_SALES), ['declare_win', 'reject_win']);
    for (const command of ['start', 'pause', 'resume', 'cancel', 'detect_win', 'settle'] as const) {
      const r = nextState('win_pending', command, WITH_SALES);
      assert.deepEqual(r.ok ? null : r.code, 'invalid_transition', command);
    }
    assert.equal(canDraw('win_pending'), false);
    assert.equal(canSell('win_pending'), false);
    // a win is detected only while drawing: never from a paused round (no ball is drawn there) or a second time
    for (const from of ['selling', 'paused', 'win_pending', 'won'] as const) assert.equal(nextState(from, 'detect_win', WITH_SALES).ok, false, from);
    // declare_win no longer skips the detection: a drawing round cannot be declared won directly
    assert.equal(nextState('drawing', 'declare_win', WITH_SALES).ok, false);
  });

  test('selling is allowed only while selling, drawing only while drawing (not paused, not won)', () => {
    for (const s of ROUND_STATES) {
      assert.equal(canSell(s), s === 'selling', `canSell ${s}`);
      assert.equal(canDraw(s), s === 'drawing', `canDraw ${s}`);
    }
  });

  test('parsers accept only known names and reject everything else', () => {
    for (const s of ROUND_STATES) assert.equal(parseRoundState(s), s);
    for (const c of ROUND_COMMANDS) assert.equal(parseRoundCommand(c), c);
    for (const bad of [null, undefined, 3, {}, [], '', 'Selling', 'DRAWING', 'ended', 'end', ' start', '__proto__', 'constructor']) {
      assert.equal(parseRoundState(bad), null, `state ${String(bad)}`);
      assert.equal(parseRoundCommand(bad), null, `command ${String(bad)}`);
    }
  });
});
