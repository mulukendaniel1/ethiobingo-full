// Stage 4G Checkpoint A: the pure round history validator (src/domain/roundHistory.ts).
// Every valid shape of history passes; every damage code is produced by exactly one change to a valid history; no result or message
// carries a ball, the order, the salt or the commitment. Duplicate draw sequence numbers and duplicate balls are tested here only:
// the database's unique constraints make them impossible to store, and the damage tests never drop a constraint (D9).
import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { inspect } from 'node:util';
import {
  COMMAND_AUDIT_ACTIONS,
  DAMAGE_CODES,
  describeDamage,
  validateRoundHistory,
  type DamageAt,
  type DamageCode,
  type HistoryAudit,
  type HistoryCheck,
  type HistoryDraw,
  type HistoryRound,
  type HistoryTransition,
  type RoundHistory,
  type SealedOrder,
} from '../src/domain/roundHistory.ts';
import { commitBallOrder, createBallOrder, newCommitmentSalt, nextBallFromOrder, verifyReveal, type DrawMode } from '../src/domain/draw.ts';
import { ROUND_AUDIT_ACTION } from '../src/services/roundService.ts';

type Mutable<T> = { -readonly [K in keyof T]: T[K] };
interface Built {
  round: Mutable<HistoryRound>;
  transitions: Array<Mutable<HistoryTransition>>;
  draws: Array<Mutable<HistoryDraw>>;
  audits: Array<Mutable<HistoryAudit> & { payload: Record<string, unknown> }>;
  order: SealedOrder | null | 'malformed';
  secret: { order: number[]; salt: string; commitment: string };
}

// A sealed order like CommittedOrder: private fields, nothing to print.
class Sealed implements SealedOrder {
  readonly #order: readonly number[];
  readonly #salt: string;
  readonly commitment: string;
  constructor(order: readonly number[], salt: string, commitment: string) {
    this.#order = [...order];
    this.#salt = salt;
    this.commitment = commitment;
  }
  matches(published: string | null): boolean {
    return published !== null && published === this.commitment && verifyReveal(this.commitment, this.#order, this.#salt);
  }
  ballAfter(n: number): number | null {
    return nextBallFromOrder(this.#order, n);
  }
  toJSON() {
    return { commitment: this.commitment };
  }
  [inspect.custom]() {
    return 'Sealed [hidden]';
  }
}

type Step = 'start' | 'pause' | 'resume' | 'cancel' | 'detect' | 'win' | 'reject' | 'settle' | 'recover' | 'sale' | { draw: number } | { auto: string };
const iso = (n: number) => `2026-11-16T10:00:00.${String(n).padStart(6, '0')}Z`;

// A valid history built the way RoundService, DrawService and the recovery pause write one.
function build(mode: DrawMode, steps: readonly Step[]): Built {
  const server = mode !== 'manual-keyed';
  const order = [...createBallOrder()];
  const keyed = [...createBallOrder()];
  const salt = newCommitmentSalt();
  const commitment = commitBallOrder(order, salt);
  const round: Mutable<HistoryRound> = {
    id: 'r-1', state: 'selling', drawMode: mode, version: 1, priceSantim: 1000, winnersBp: 8500, operatorBp: 1500, playerLimit: 20,
    orderCommitment: null, createdAt: iso(0), startedAt: null, endedAt: null, cancelReason: null,
  };
  const transitions: Built['transitions'] = [{ version: 1, fromState: null, toState: 'selling', command: 'create', actorId: 'op-1', at: iso(0), reason: null }];
  let seq = 10;
  const audits: Built['audits'] = [{ seq, action: 'round.created', actorId: 'op-1', payload: { drawMode: mode, priceSantim: 1000, winnersBp: 8500, operatorBp: 1500, playerLimit: 20 } }];
  const draws: Built['draws'] = [];
  let clock = 1;
  const move = (command: string, to: string, action: string, extra: Record<string, unknown> = {}, actor = 'op-1', reason: string | null = null) => {
    const from = round.state;
    const at = iso(clock++);
    round.version += 1;
    round.state = to;
    transitions.push({ version: round.version, fromState: from, toState: to, command, actorId: actor, at, reason });
    audits.push({ seq: (seq += 3), action, actorId: actor, payload: { command, from, to, version: round.version, ...extra } });
    return at;
  };
  for (const s of steps) {
    if (s === 'start') {
      round.startedAt = move('start', 'drawing', 'round.started', server ? { orderCommitment: commitment } : {});
      if (server) round.orderCommitment = commitment;
    } else if (s === 'pause') move('pause', 'paused', 'round.paused');
    else if (s === 'resume') move('resume', 'drawing', 'round.resumed');
    else if (s === 'cancel') {
      round.endedAt = move('cancel', 'cancelled', 'round.cancelled', { reason: 'test' }, 'admin-1', 'test');
      round.cancelReason = 'test';
    } else if (s === 'detect') { // W1: the draw that completed the cards moves the round, in its own transaction, by the draw's actor
      const d = draws[draws.length - 1]!;
      move('detect_win', 'win_pending', 'win.detected', { drawId: d.id, seq: d.seq, ball: d.ball, cartelas: [7, 212] }, d.drawnBy);
    } else if (s === 'win') { // W2: the main admin confirms both candidates; the settlement of 0 sales (the pool is not cross-checked here)
      const settlement = { poolSantim: 0, operatorBp: 1500, operatorBaseSantim: 0, winnersPoolSantim: 0, winnerCount: 2, perWinnerSantim: 0, leftoverSantim: 0, operatorFinalSantim: 0 };
      round.endedAt = move('declare_win', 'won', 'win.determined', { cartelas: [7, 212], settlement }, 'admin-1');
    } else if (s === 'reject') { // W2: the main admin rejects the detected win with a reason
      round.endedAt = move('reject_win', 'cancelled', 'win.rejected', { reason: 'paper does not match' }, 'admin-1', 'paper does not match');
      round.cancelReason = 'paper does not match';
    }
    else if (s === 'settle') move('settle', 'settled', 'settlement.computed', {}, 'system');
    else if (s === 'recover') move('pause', 'paused', 'round.recovered', { cause: 'restart', drawCount: draws.length }, 'system', 'recovered after a server restart');
    else if (s === 'sale') audits.push({ seq: (seq += 3), action: 'sale.created', actorId: 'op-1', payload: { cartela: 1 } });
    else if ('auto' in s) move('pause', 'paused', 'round.paused', { cause: s.auto }, 'system:autodraw', s.auto); // P5-E pauseAuto
    else {
      for (let k = 0; k < s.draw; k += 1) {
        const i = draws.length;
        const d = { id: `d-${i + 1}`, seq: i + 1, ball: server ? order[i]! : keyed[i]!, source: server ? 'server' : 'keyed', drawnBy: 'op-2' };
        draws.push(d);
        audits.push({ seq: (seq += 3), action: 'draw.number', actorId: 'op-2', payload: { drawId: d.id, seq: d.seq, ball: d.ball, source: d.source } });
      }
    }
  }
  const started = transitions.some((t) => t.command === 'start');
  return { round, transitions, draws, audits, order: server && started ? new Sealed(order, salt, commitment) : null, secret: { order, salt, commitment } };
}

const asHistory = (b: Built): RoundHistory => ({ round: b.round, transitions: b.transitions, draws: b.draws, audits: b.audits, order: b.order });
const check = (b: Built) => validateRoundHistory(asHistory(b));
const sortAudits = (b: Built) => b.audits.sort((x, y) => x.seq - y.seq);
const auditOf = (b: Built, action: string, nth = 0) => b.audits.filter((a) => a.action === action)[nth]!;

const MODES: readonly DrawMode[] = ['auto', 'manual-server', 'manual-keyed'];
const SHAPES: ReadonlyArray<[string, Step[]]> = [
  ['selling', ['sale']],
  ['drawing', ['sale', 'start', { draw: 5 }]],
  ['paused', ['start', { draw: 3 }, 'pause']],
  ['win pending', ['start', { draw: 6 }, 'detect']],
  ['win pending after a pause and resume', ['start', { draw: 2 }, 'pause', 'resume', { draw: 3 }, 'detect']],
  ['won', ['start', { draw: 10 }, 'detect', 'win']],
  ['settled with all 75 balls', ['start', { draw: 75 }, 'detect', 'win', 'settle']],
  ['win rejected', ['start', { draw: 10 }, 'detect', 'reject']], // W2
  ['cancelled before the start', ['sale', 'cancel']],
  ['cancelled while drawing', ['start', { draw: 4 }, 'cancel']],
  ['cancelled while paused', ['start', { draw: 4 }, 'pause', 'cancel']],
  ['pause and resume cycles', ['start', { draw: 2 }, 'pause', 'resume', { draw: 2 }, 'pause', 'resume', { draw: 1 }, 'cancel']],
  ['recovered after a restart, resumed', ['start', { draw: 3 }, 'recover', 'resume', { draw: 1 }]],
  ['recovered before any draw', ['start', 'recover']],
];

describe('round history validator: valid histories', () => {
  for (const mode of MODES) {
    for (const [name, steps] of SHAPES) {
      test(`${mode}: ${name}`, () => {
        assert.deepEqual(check(build(mode, steps)), { ok: true });
      });
    }
  }

  test('the audit actions per command equal the ones RoundService writes (the recovery pause adds round.recovered)', () => {
    for (const [command, action] of Object.entries(ROUND_AUDIT_ACTION)) {
      assert.equal(COMMAND_AUDIT_ACTIONS[command as keyof typeof COMMAND_AUDIT_ACTIONS][0], action, command);
    }
    assert.deepEqual(COMMAND_AUDIT_ACTIONS.pause, ['round.paused', 'round.recovered']);
    assert.deepEqual(Object.keys(COMMAND_AUDIT_ACTIONS).sort(), Object.keys(ROUND_AUDIT_ACTION).sort());
  });

  test('audit records of other actions (sales) between the moves are ignored', () => {
    const b = build('auto', ['sale', 'sale', 'start', 'sale', { draw: 2 }, 'cancel']);
    assert.equal(b.audits.filter((a) => a.action === 'sale.created').length, 3);
    assert.deepEqual(check(b), { ok: true });
  });
});

// One change to a valid history, and the code, place and position it must produce.
const BASE: Step[] = ['start', { draw: 5 }, 'pause', 'resume', { draw: 2 }, 'cancel']; // transitions 1 create .. 5 cancel
type Case = [name: string, code: DamageCode, at: DamageAt, index: number | null, mode: DrawMode, steps: Step[], change: (b: Built) => void];
const damage: Case[] = [
  // A. transitions
  ['no transitions at all', 'transition_chain_broken', 'transition', 1, 'auto', BASE, (b) => { b.transitions = []; }],
  ['a version is skipped', 'version_mismatch', 'transition', 3, 'auto', BASE, (b) => { b.transitions[2]!.version = 4; b.transitions[3]!.version = 5; b.transitions.pop(); }],
  ['a transition is removed (versions 1, 2, 4, ...)', 'version_mismatch', 'transition', 3, 'auto', BASE, (b) => { b.transitions.splice(2, 1); }],
  ['two transitions swap their versions (reordered)', 'transition_chain_broken', 'transition', 3, 'auto', BASE, (b) => {
    const [p, r] = [b.transitions[2]!, b.transitions[3]!];
    [p.version, r.version] = [r.version, p.version];
    b.transitions.sort((x, y) => x.version - y.version);
  }],
  ['the first transition is not create', 'transition_chain_broken', 'transition', 1, 'auto', BASE, (b) => { b.transitions[0]!.command = 'start'; }],
  ['a from_state does not follow', 'transition_chain_broken', 'transition', 3, 'auto', BASE, (b) => { b.transitions[2]!.fromState = 'selling'; }],
  ['a move the state machine forbids', 'transition_chain_broken', 'transition', 2, 'auto', ['start'], (b) => { b.transitions[1]!.toState = 'won'; }],
  ['a second create', 'transition_chain_broken', 'transition', 3, 'auto', BASE, (b) => { b.transitions[2]!.command = 'create'; }],
  ['an unknown command', 'transition_chain_broken', 'transition', 2, 'auto', BASE, (b) => { b.transitions[1]!.command = 'restart'; }],
  ['the round version is edited', 'version_mismatch', 'round', null, 'auto', BASE, (b) => { b.round.version += 1; }],
  ['the round state is edited', 'state_mismatch', 'round', null, 'auto', BASE, (b) => { b.round.state = 'settled'; }],
  ['the round state is not a state', 'state_mismatch', 'round', null, 'auto', BASE, (b) => { b.round.state = 'lost'; }],
  ['the creation time differs', 'timestamps_mismatch', 'transition', 1, 'auto', BASE, (b) => { b.round.createdAt = iso(999); }],
  ['the start time differs', 'timestamps_mismatch', 'transition', 2, 'auto', BASE, (b) => { b.round.startedAt = iso(999); }],
  ['a start time without a start', 'timestamps_mismatch', 'round', null, 'auto', ['sale'], (b) => { b.round.startedAt = iso(5); }],
  ['the end time differs', 'timestamps_mismatch', 'transition', 5, 'auto', BASE, (b) => { b.round.endedAt = iso(999); }],
  ['no end time on a cancelled round', 'timestamps_mismatch', 'transition', 5, 'auto', BASE, (b) => { b.round.endedAt = null; }],
  ['the cancel reason differs', 'cancel_reason_mismatch', 'transition', 5, 'auto', BASE, (b) => { b.round.cancelReason = 'other'; }],
  ['a reason on a start', 'cancel_reason_mismatch', 'transition', 2, 'auto', BASE, (b) => { b.transitions[1]!.reason = 'why'; }],
  // B. transition audits
  ['audit records out of seq order', 'audit_order', 'audit', 2, 'auto', BASE, (b) => { b.audits[1]!.seq = 1; }],
  ['a transition audit is removed', 'audit_missing', 'transition', 5, 'auto', BASE, (b) => { b.audits.splice(b.audits.indexOf(auditOf(b, 'round.paused')), 1); }],
  ['an extra transition audit', 'audit_extra', 'audit', 6, 'auto', BASE, (b) => { b.audits.push({ seq: 9999, action: 'round.paused', actorId: 'op-1', payload: {} }); }],
  ['round.created is not the first record', 'audit_order', 'transition', 1, 'auto', BASE, (b) => {
    [auditOf(b, 'round.created').seq, auditOf(b, 'round.started').seq] = [auditOf(b, 'round.started').seq, auditOf(b, 'round.created').seq];
    sortAudits(b);
  }],
  ['pause and resume records swapped', 'audit_order', 'transition', 4, 'auto', BASE, (b) => {
    const [p, r] = [auditOf(b, 'round.paused'), auditOf(b, 'round.resumed')];
    [p.seq, r.seq] = [r.seq, p.seq];
    sortAudits(b);
  }],
  ['the wrong action for a pause', 'audit_mismatch', 'transition', 3, 'auto', BASE, (b) => { auditOf(b, 'round.paused').action = 'round.cancelled'; }],
  ['another actor in the audit record', 'audit_mismatch', 'transition', 2, 'auto', BASE, (b) => { auditOf(b, 'round.started').actorId = 'op-9'; }],
  ['an extra payload field', 'audit_mismatch', 'transition', 3, 'auto', BASE, (b) => { auditOf(b, 'round.paused').payload['order'] = 'x'; }],
  ['a missing payload field', 'audit_mismatch', 'transition', 3, 'auto', BASE, (b) => { delete auditOf(b, 'round.paused').payload['from']; }],
  ['a payload version as text', 'audit_mismatch', 'transition', 3, 'auto', BASE, (b) => { auditOf(b, 'round.paused').payload['version'] = '3'; }],
  ['a payload version of another transition', 'audit_order', 'transition', 4, 'auto', BASE, (b) => { auditOf(b, 'round.paused').payload['version'] = 9; }],
  ['another cancel reason in the record', 'audit_mismatch', 'transition', 5, 'auto', BASE, (b) => { auditOf(b, 'round.cancelled').payload['reason'] = 'x'; }],
  ['another commission in round.created', 'audit_mismatch', 'transition', 1, 'auto', BASE, (b) => { auditOf(b, 'round.created').payload['operatorBp'] = 2000; }],
  ['a payload that is not an object', 'audit_mismatch', 'transition', 3, 'auto', BASE, (b) => { (auditOf(b, 'round.paused') as { payload: unknown }).payload = 'text'; }],
  ['round.recovered by another actor', 'recovered_actor', 'transition', 3, 'auto', ['start', { draw: 1 }, 'recover'], (b) => {
    auditOf(b, 'round.recovered').actorId = 'op-1';
    b.transitions[2]!.actorId = 'op-1';
  }],
  ['round.recovered with another draw count', 'audit_mismatch', 'transition', 3, 'auto', ['start', { draw: 2 }, 'recover'], (b) => { auditOf(b, 'round.recovered').payload['drawCount'] = 1; }],
  ['round.recovered with another cause', 'audit_mismatch', 'transition', 3, 'auto', ['start', 'recover'], (b) => { auditOf(b, 'round.recovered').payload['cause'] = 'manual'; }],
  ['a recovery pause without its reason', 'audit_mismatch', 'transition', 3, 'auto', ['start', 'recover'], (b) => { b.transitions[2]!.reason = null; }],
  ['an ordinary pause with a reason', 'audit_mismatch', 'transition', 3, 'auto', BASE, (b) => { b.transitions[2]!.reason = 'why'; }],
  // C. draws
  ['76 draws', 'draw_count', 'round', null, 'manual-keyed', ['start', { draw: 75 }], (b) => { b.draws.push({ ...b.draws[0]!, seq: 76 }); }],
  ['a draw sequence gap', 'draw_sequence', 'draw', 3, 'auto', BASE, (b) => { b.draws.splice(2, 1); }],
  ['a duplicated sequence number', 'draw_sequence', 'draw', 4, 'auto', BASE, (b) => { b.draws[3]!.seq = 3; }],
  ['a duplicated ball', 'draw_duplicate', 'draw', 4, 'manual-keyed', BASE, (b) => { b.draws[3]!.ball = b.draws[1]!.ball; }],
  ['ball 0', 'draw_out_of_range', 'draw', 2, 'manual-keyed', BASE, (b) => { b.draws[1]!.ball = 0; }],
  ['ball 76', 'draw_out_of_range', 'draw', 2, 'manual-keyed', BASE, (b) => { b.draws[1]!.ball = 76; }],
  ['ball 7.5', 'draw_out_of_range', 'draw', 2, 'manual-keyed', BASE, (b) => { b.draws[1]!.ball = 7.5; }],
  ['a keyed source on a server round', 'draw_source', 'draw', 1, 'auto', BASE, (b) => { b.draws[0]!.source = 'keyed'; }],
  ['a server source on a keyed round', 'draw_source', 'draw', 1, 'manual-keyed', BASE, (b) => { b.draws[0]!.source = 'server'; }],
  ['draws without a start', 'draws_without_start', 'round', null, 'manual-keyed', ['sale'], (b) => { b.draws.push({ id: 'd-1', seq: 1, ball: 5, source: 'keyed', drawnBy: 'op-2' }); }],
  // E. order and commitment
  ['no stored order on a started server round', 'order_missing', 'round', null, 'auto', BASE, (b) => { b.order = null; }],
  ['no published commitment on a started server round', 'order_missing', 'round', null, 'auto', BASE, (b) => { b.round.orderCommitment = null; }],
  ['a malformed stored order', 'order_mismatch', 'round', null, 'auto', BASE, (b) => { b.order = 'malformed'; }],
  ['an order on a manual-keyed round', 'order_unexpected', 'round', null, 'manual-keyed', BASE, (b) => { b.order = new Sealed(b.secret.order, b.secret.salt, b.secret.commitment); }],
  ['a commitment on a manual-keyed round', 'order_unexpected', 'round', null, 'manual-keyed', BASE, (b) => { b.round.orderCommitment = b.secret.commitment; }],
  ['an order on a server round that never started', 'order_unexpected', 'round', null, 'manual-server', ['sale', 'cancel'], (b) => { b.order = new Sealed(b.secret.order, b.secret.salt, b.secret.commitment); }],
  ['another salt (the commitment no longer verifies)', 'commitment_mismatch', 'round', null, 'auto', BASE, (b) => { b.order = new Sealed(b.secret.order, newCommitmentSalt(), b.secret.commitment); }],
  ['another order (the commitment no longer verifies)', 'commitment_mismatch', 'round', null, 'manual-server', BASE, (b) => { b.order = new Sealed([...b.secret.order].reverse(), b.secret.salt, b.secret.commitment); }],
  ['a self-consistent other order: drawn balls differ', 'order_mismatch', 'draw', 1, 'auto', BASE, (b) => {
    const other = [...b.secret.order.slice(1), b.secret.order[0]!];
    const c = commitBallOrder(other, b.secret.salt);
    b.order = new Sealed(other, b.secret.salt, c);
    b.round.orderCommitment = c;
  }],
  ['a drawn ball changed off the order', 'order_mismatch', 'draw', 3, 'auto', BASE, (b) => {
    b.draws[2]!.ball = b.secret.order[40]!;
    auditOf(b, 'draw.number', 2).payload['ball'] = b.secret.order[40]!;
  }],
  ['a self-consistent other salt: round.started published another commitment', 'start_commitment_mismatch', 'transition', 2, 'auto', BASE, (b) => {
    const salt = newCommitmentSalt();
    const c = commitBallOrder(b.secret.order, salt);
    b.order = new Sealed(b.secret.order, salt, c);
    b.round.orderCommitment = c;
  }],
  ['round.started payload commitment changed', 'start_commitment_mismatch', 'transition', 2, 'manual-server', BASE, (b) => { auditOf(b, 'round.started').payload['orderCommitment'] = 'f'.repeat(64); }],
  // C2. draw audits
  ['a draw audit is removed', 'audit_missing', 'draw', 7, 'auto', BASE, (b) => { b.audits.splice(b.audits.indexOf(auditOf(b, 'draw.number', 6)), 1); }],
  ['an extra draw audit', 'audit_extra', 'audit', null, 'auto', BASE, (b) => { b.audits.push({ seq: 9999, action: 'draw.number', actorId: 'op-2', payload: {} }); }],
  ['a draw audit with another ball', 'audit_mismatch', 'draw', 2, 'manual-keyed', BASE, (b) => { auditOf(b, 'draw.number', 1).payload['ball'] = 99; }],
  ['a draw audit with seq as text', 'audit_mismatch', 'draw', 2, 'auto', BASE, (b) => { auditOf(b, 'draw.number', 1).payload['seq'] = '2'; }],
  ['a draw audit with the redacted key sequence', 'audit_mismatch', 'draw', 2, 'auto', BASE, (b) => {
    const p = auditOf(b, 'draw.number', 1).payload;
    p['sequence'] = '[redacted]';
    delete p['seq'];
  }],
  ['a draw audit with an extra field', 'audit_mismatch', 'draw', 2, 'auto', BASE, (b) => { auditOf(b, 'draw.number', 1).payload['next'] = 3; }],
  ['a draw audit by another actor', 'audit_mismatch', 'draw', 2, 'auto', BASE, (b) => { auditOf(b, 'draw.number', 1).actorId = 'op-9'; }],
  // D. replay
  ['a draw audit moved after round.paused', 'draw_outside_drawing', 'draw', 5, 'auto', BASE, (b) => {
    const [d, p] = [auditOf(b, 'draw.number', 4), auditOf(b, 'round.paused')];
    [d.seq, p.seq] = [p.seq, d.seq];
    sortAudits(b);
  }],
  ['a draw audit before round.started', 'draw_outside_drawing', 'draw', 1, 'manual-keyed', BASE, (b) => { auditOf(b, 'draw.number', 0).seq = 11; sortAudits(b); }],
  ['a draw audit after the cancellation', 'draw_outside_drawing', 'draw', 7, 'auto', BASE, (b) => {
    const [d, c] = [auditOf(b, 'draw.number', 6), auditOf(b, 'round.cancelled')];
    [d.seq, c.seq] = [c.seq, d.seq];
    sortAudits(b);
  }],
];

describe('round history validator: damage', () => {
  const produced = new Set<DamageCode>();
  for (const [name, code, at, index, mode, steps, change] of damage) {
    test(`${code}: ${name}`, () => {
      const b = build(mode, steps);
      assert.deepEqual(check(b), { ok: true }, 'the history is valid before the change');
      change(b);
      const r = check(b);
      assert.deepEqual(r, { ok: false, code, at, index });
      produced.add(code);
      assertNoSecret(b, r);
    });
  }

  test('every damage code is produced by at least one case', () => {
    assert.deepEqual([...DAMAGE_CODES].filter((c) => !produced.has(c)), []);
  });
});

function assertNoSecret(b: Built, r: HistoryCheck): void {
  const surfaces = [JSON.stringify(r), inspect(r, { depth: 5, showHidden: true }), describeDamage(b.round.id, r), JSON.stringify(b.order), inspect(b.order)];
  for (const s of surfaces) {
    assert.ok(!s.includes(b.secret.salt), 'salt');
    assert.ok(!s.includes(b.secret.order.join(',')) && !s.includes(b.secret.order.join(', ')), 'order');
    assert.ok(!s.includes(b.secret.order.slice(0, 3).join(',')), 'the first balls of the order');
  }
  for (const s of [JSON.stringify(r), describeDamage(b.round.id, r)]) assert.ok(!s.includes(b.secret.commitment), 'commitment');
}

// P5-E: the automatic pause (plan §4.4). The actor and the causes are written out, not imported, so this block also loads against
// the P5-D validator (negative-test proof: H1 fails there).
const AUTO_ACTOR = 'system:autodraw';
const AUTO_CAUSES = ['auto_heartbeat_lost', 'auto_late_tick', 'auto_slow_draw', 'auto_draw_failed'] as const;
const AUTO: Step[] = ['start', { draw: 3 }, { auto: 'auto_heartbeat_lost' }, 'resume', { draw: 1 }]; // transition 3 is the automatic pause
const MANUAL: Step[] = ['start', { draw: 3 }, 'pause']; // transition 3 is an operator pause

describe('round history validator: the automatic pause (P5-E)', () => {
  AUTO_CAUSES.forEach((cause, i) => {
    test(`H${i + 1}: an automatic pause with cause ${cause} is accepted`, () => {
      const b = build('auto', ['start', { draw: 3 }, { auto: cause }, 'resume', { draw: 1 }]);
      assert.deepEqual([b.transitions[2]!.actorId, b.transitions[2]!.reason], [AUTO_ACTOR, cause]);
      assert.deepEqual(auditOf(b, 'round.paused'), { seq: auditOf(b, 'round.paused').seq, action: 'round.paused', actorId: AUTO_ACTOR, payload: { command: 'pause', from: 'drawing', to: 'paused', version: 3, cause } });
      assert.deepEqual(check(b), { ok: true });
    });
  });

  test('H5: a manual pause (no reason) is accepted, unchanged', () => {
    const b = build('auto', [...MANUAL, 'resume', { draw: 1 }]);
    assert.equal(b.transitions[2]!.reason, null);
    assert.deepEqual(auditOf(b, 'round.paused').payload, { command: 'pause', from: 'drawing', to: 'paused', version: 3 });
    assert.deepEqual(check(b), { ok: true });
  });

  test('H6: the recovery pause is accepted, unchanged', () => {
    assert.deepEqual(check(build('auto', ['start', { draw: 3 }, 'recover', 'resume', { draw: 1 }])), { ok: true });
  });

  const refused = (name: string, steps: Step[], change: (b: Built) => void) => {
    test(name, () => {
      const b = build('auto', steps);
      assert.deepEqual(check(b), { ok: true }, 'the history is valid before the change');
      change(b);
      assert.deepEqual(check(b), { ok: false, code: 'audit_mismatch', at: 'transition', index: 3 });
    });
  };
  refused('H7: an operator pause with a reason (and a matching payload cause) is refused', MANUAL, (b) => {
    b.transitions[2]!.reason = 'auto_heartbeat_lost';
    auditOf(b, 'round.paused').payload['cause'] = 'auto_heartbeat_lost';
  });
  refused('H8: a pause by system:autodraw with no reason is refused', AUTO, (b) => {
    b.transitions[2]!.reason = null;
    delete auditOf(b, 'round.paused').payload['cause'];
  });
  refused('H9: an unknown cause is refused', AUTO, (b) => {
    b.transitions[2]!.reason = 'auto_other';
    auditOf(b, 'round.paused').payload['cause'] = 'auto_other';
  });
  refused('H10: a payload cause other than the transition reason is refused', AUTO, (b) => { auditOf(b, 'round.paused').payload['cause'] = 'auto_late_tick'; });
  refused('H11: a cause on a manual pause is refused', MANUAL, (b) => { auditOf(b, 'round.paused').payload['cause'] = 'auto_heartbeat_lost'; });
  refused('H12: an extra payload key on an automatic pause is refused', AUTO, (b) => { auditOf(b, 'round.paused').payload['drawCount'] = 3; });
  refused('H13: a transition actor other than the audit actor is refused', AUTO, (b) => { auditOf(b, 'round.paused').actorId = 'op-1'; });
});

describe('round history validator: messages', () => {
  test('a message names the round, the code and the position only', () => {
    assert.equal(describeDamage('r-7', { ok: false, code: 'order_mismatch', at: 'draw', index: 3 }), 'draw history of round r-7 is damaged: order_mismatch at draw 3');
    assert.equal(describeDamage('r-7', { ok: false, code: 'state_mismatch', at: 'round', index: null }), 'draw history of round r-7 is damaged: state_mismatch');
    assert.equal(describeDamage('r-7', { ok: true }), 'the history of round r-7 is intact');
  });

  test('a result has exactly ok, code, at and index', () => {
    const b = build('auto', BASE);
    b.round.version += 1;
    assert.deepEqual(Object.keys(check(b)).sort(), ['at', 'code', 'index', 'ok']);
  });
});

describe('round history validator: the win detection (W1)', () => {
  const PENDING: Step[] = ['start', { draw: 4 }, 'detect']; // transition 3 is detect_win, right after draw 4
  const detected = (b: Built) => auditOf(b, 'win.detected');

  test('the detection names the draw just before it, by the draw actor, with the cartela numbers only', () => {
    for (const mode of MODES) {
      const b = build(mode, PENDING);
      assert.deepEqual(check(b), { ok: true }, mode);
      assert.deepEqual(Object.keys(detected(b).payload).sort(), ['ball', 'cartelas', 'command', 'drawId', 'from', 'seq', 'to', 'version']);
      assert.equal(detected(b).actorId, b.draws[3]!.drawnBy);
    }
  });

  const bad: ReadonlyArray<[string, (b: Built) => void]> = [
    ['an earlier draw', (b) => Object.assign(detected(b).payload, { drawId: b.draws[2]!.id, seq: 3, ball: b.draws[2]!.ball })],
    ['another ball', (b) => { detected(b).payload['ball'] = b.draws[2]!.ball; }],
    ['no cartela', (b) => { detected(b).payload['cartelas'] = []; }],
    ['cartelas out of order', (b) => { detected(b).payload['cartelas'] = [212, 7]; }],
    ['a repeated cartela', (b) => { detected(b).payload['cartelas'] = [7, 7]; }],
    ['a cartela out of range', (b) => { detected(b).payload['cartelas'] = [7, 401]; }],
    ['an extra field (a player name)', (b) => { detected(b).payload['playerLabel'] = 'Abebe'; }],
    ['a missing field', (b) => { delete detected(b).payload['drawId']; }],
    ['another actor than the transition', (b) => { detected(b).actorId = 'op-9'; }],
  ];
  for (const [name, change] of bad) {
    test(`refused: a detection payload with ${name}`, () => {
      const b = build('manual-server', PENDING);
      change(b);
      const r = check(b);
      assert.equal(r.ok, false);
      if (!r.ok) assert.deepEqual([r.code, r.at, r.index], ['audit_mismatch', 'transition', 3]);
    });
  }

  test('refused: a draw after the detection (a win_pending round takes no ball)', () => {
    const r = check(build('manual-keyed', [...PENDING, { draw: 1 }]));
    assert.equal(r.ok, false);
    if (!r.ok) assert.deepEqual([r.code, r.at, r.index], ['draw_outside_drawing', 'draw', 5]);
  });

  test('refused: a declaration without a detection (drawing -> won is no longer a move)', () => {
    const r = check(build('auto', ['start', { draw: 4 }, 'win']));
    assert.equal(r.ok, false);
    if (!r.ok) assert.deepEqual([r.code, r.at, r.index], ['transition_chain_broken', 'transition', 3]);
  });
});

describe('round history validator: the main admin decision (W2)', () => {
  const won = () => build('manual-keyed', ['start', { draw: 10 }, 'detect', 'win']);
  const declared = (b: Built) => auditOf(b, 'win.determined');
  const mismatch = (b: Built) => {
    const r = check(b);
    assert.equal(r.ok, false);
    if (!r.ok) assert.equal(r.code, 'audit_mismatch');
  };

  test('a declaration made before 0016 (no cartelas, no settlement) stays valid; the W2 form is valid', () => {
    const legacy = won();
    delete declared(legacy).payload['cartelas'];
    delete declared(legacy).payload['settlement'];
    assert.deepEqual(check(legacy), { ok: true });
    assert.deepEqual(check(won()), { ok: true });
  });

  test('refused: one of cartelas and settlement without the other, a bad cartela list, figures that do not add up', () => {
    for (const damage of [
      (b: Built) => { delete declared(b).payload['settlement']; },
      (b: Built) => { delete declared(b).payload['cartelas']; },
      (b: Built) => { declared(b).payload['cartelas'] = [212, 7]; },
      (b: Built) => { declared(b).payload['settlement'] = { ...(declared(b).payload['settlement'] as object), operatorFinalSantim: 1 }; },
      (b: Built) => { declared(b).payload['settlement'] = { ...(declared(b).payload['settlement'] as object), extra: 0 }; },
    ]) {
      const b = won();
      damage(b);
      mismatch(b);
    }
  });

  test('a rejection is valid only with the transition reason in its record', () => {
    const b = build('auto', ['start', { draw: 6 }, 'detect', 'reject']);
    assert.deepEqual(check(b), { ok: true });
    auditOf(b, 'win.rejected').payload['reason'] = 'another reason';
    mismatch(b);
  });
});

// Plan v4 (migration 0020, owner approval 2026-12-09): a confirmation also records patternCells, one ascending list of card
// positions per cartela. One made under 0016 to 0019 has none and stays valid; a list that does not fit is an audit mismatch.
describe('round history validator: win.determined patternCells (0020)', () => {
  const won = () => build('manual-keyed', ['start', { draw: 10 }, 'detect', 'win']);
  const declared = (b: Built) => auditOf(b, 'win.determined');
  const withCells = (cells: unknown) => {
    const b = won();
    declared(b).payload['patternCells'] = cells;
    return check(b);
  };

  test('without patternCells (0016 to 0019) and with a valid list (0020): valid', () => {
    assert.deepEqual(check(won()), { ok: true });
    assert.deepEqual(withCells([[0, 1, 2, 3, 4], [0, 4, 20, 24]]), { ok: true });
  });

  test('a list that does not fit the cartelas is an audit mismatch', () => {
    for (const bad of [[[0, 1, 2, 3, 4]], [[0, 1, 2, 3, 4], [0, 4, 20]], [[0, 1, 2, 3, 25], [0, 4, 20, 24]], [[4, 3, 2, 1, 0], [0, 4, 20, 24]],
      [[0, 0, 1, 2, 3], [0, 4, 20, 24]], 'row1', null, [['0', 1, 2, 3], [0, 4, 20, 24]]]) {
      const r = withCells(bad);
      assert.equal(r.ok, false, JSON.stringify(bad));
      if (!r.ok) assert.equal(r.code, 'audit_mismatch');
    }
  });

  test('a name in the record is an audit mismatch: the audit trail keeps no player label', () => {
    const b = won();
    declared(b).payload['playerLabels'] = ['Abebe', 'Kebede'];
    const r = check(b);
    assert.equal(r.ok, false);
    if (!r.ok) assert.equal(r.code, 'audit_mismatch');
  });
});
