// Stage 4K-a: audit records -> live events. Only the allowlisted actions become events, the audit seq is the event id, and only
// the named payload fields are read: a cancel reason, an order commitment, a price, an actor or a player label never reach an event,
// even when the payload holds them.
import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { EVENT_AUDIT_ACTIONS, mapAuditRow, type AuditEventRow } from '../src/realtime/auditEvents.ts';
import { projectForTv } from '../src/realtime/events.ts';

const SECRETS = ['Abebe 0911223344', 'b'.repeat(64), 'op-secret-7', 'end of day', 'salt-xyz', '12345'];
const loaded = {
  reason: 'end of day', orderCommitment: 'b'.repeat(64), actorId: 'op-secret-7', playerLabel: 'Abebe 0911223344', orderSalt: 'salt-xyz',
  priceSantim: 12345, ballOrder: [1, 2, 3],
};
const row = (over: Partial<AuditEventRow>): AuditEventRow => ({
  seq: 10, at: '2026-11-18T08:00:00.000Z', action: 'round.started', roundId: 'r-1', payload: '{}', drawMode: 'auto', drawnCount: 0, soldCount: 0, ...over,
});
const keys = (o: object) => Object.keys(o).sort();

describe('mapAuditRow', () => {
  test('the allowlist is exactly the round, draw, sale and pattern actions', () => {
    assert.deepEqual([...EVENT_AUDIT_ACTIONS].sort(), [
      'draw.number', 'round.cancelled', 'round.created', 'round.patterns.set', 'round.paused', 'round.recovered', 'round.resumed', 'round.started', 'sale.created',
      'win.detected', // W1d
      'claim.checked', 'claim.duplicate', // W1e
      'win.determined', 'win.rejected', // W2
      'round.closed', // P5-H: the close's own record (owner decision, 2026-12-08)
    ].sort());
  });

  test('round transitions: the seq is the id, the state comes from `to`, drawMode and drawnCount from the snapshot', () => {
    for (const [action, type, to] of [
      ['round.started', 'round.started', 'drawing'], ['round.paused', 'round.paused', 'paused'], ['round.resumed', 'round.resumed', 'drawing'],
      ['round.cancelled', 'round.cancelled', 'cancelled'], ['round.recovered', 'round.paused', 'paused'],
    ] as const) {
      const m = mapAuditRow(row({ seq: 41, action, payload: JSON.stringify({ command: 'x', from: 'selling', to, version: 3, cause: 'crash', ...loaded }), drawnCount: 5 }));
      assert.ok(m.ok, action);
      assert.deepEqual(m.event, { id: 41, at: '2026-11-18T08:00:00.000Z', type, data: { roundId: 'r-1', state: to, drawMode: 'auto', drawnCount: 5 } }, action);
      for (const s of SECRETS) assert.ok(!JSON.stringify(m.event).includes(s), `${action} leaks ${s}`);
      assert.ok(!JSON.stringify(m.event).includes('crash'), 'the recovery cause stays out');
    }
  });

  test('round.created is a selling round whatever the payload says', () => {
    const m = mapAuditRow(row({ action: 'round.created', drawMode: 'manual-keyed', payload: JSON.stringify({ drawMode: 'auto', to: 'won', ...loaded }) }));
    assert.ok(m.ok);
    assert.deepEqual(m.event.data, { roundId: 'r-1', state: 'selling', drawMode: 'manual-keyed', drawnCount: 0 });
  });

  test('draw.number: number, order, drawnCount, label and source only', () => {
    const m = mapAuditRow(row({ action: 'draw.number', payload: JSON.stringify({ drawId: 'd-9', seq: 3, ball: 42, source: 'keyed', ...loaded }), drawnCount: 3 }));
    assert.ok(m.ok);
    assert.equal(m.event.type, 'draw.number');
    assert.deepEqual(m.event.data, { roundId: 'r-1', number: 42, order: 3, drawnCount: 3, label: 'N-42', source: 'keyed' });
    assert.ok(!JSON.stringify(m.event).includes('d-9'), 'the draw row id stays out');
  });

  test('sale.created becomes sales.changed with the count only', () => {
    const m = mapAuditRow(row({ action: 'sale.created', payload: JSON.stringify({ saleId: 's-1', cartelaNumber: 7, priceSantim: 12345, newPlayer: true, playerCount: 4 }), soldCount: 6 }));
    assert.ok(m.ok);
    assert.deepEqual(m.event, { id: 10, at: '2026-11-18T08:00:00.000Z', type: 'sales.changed', data: { roundId: 'r-1', soldCount: 6 } });
    assert.deepEqual(keys(m.event.data), ['roundId', 'soldCount']);
  });

  test('P5-C: round.patterns.set becomes patterns.changed with the round and revision only: never the patterns or who saved them', () => {
    const m = mapAuditRow(row({ seq: 12, action: 'round.patterns.set', payload: JSON.stringify({ roundId: 'r-1', revision: 3, patterns: ['row1', 'corners'], ...loaded }) }));
    assert.ok(m.ok);
    assert.deepEqual(m.event, { id: 12, at: '2026-11-18T08:00:00.000Z', type: 'patterns.changed', data: { roundId: 'r-1', revision: 3 } });
    assert.deepEqual(keys(m.event.data), ['revision', 'roundId']);
    for (const s of [...SECRETS, 'row1', 'corners']) assert.ok(!JSON.stringify(m.event).includes(s), `leaks ${s}`);
  });

  test('P5-C: a pattern record without a valid revision, or naming another round, is skipped', () => {
    for (const revision of [0, -1, 1.5, '2', null, undefined]) {
      assert.deepEqual(mapAuditRow(row({ action: 'round.patterns.set', payload: JSON.stringify({ roundId: 'r-1', revision }) })), { ok: false, why: 'patterns_payload' }, String(revision));
    }
    assert.deepEqual(mapAuditRow(row({ action: 'round.patterns.set', payload: JSON.stringify({ roundId: 'r-2', revision: 1 }) })), { ok: false, why: 'patterns_round' });
    assert.deepEqual(mapAuditRow(row({ action: 'round.patterns.set', roundId: null, payload: JSON.stringify({ roundId: 'r-1', revision: 1 }) })), { ok: false, why: 'round_id' });
  });

  test('every other action is skipped, whatever it holds', () => {
    for (const action of ['pin.set', 'pin.failed', 'operator.added', 'settings.changed', 'cartela.registered', 'payout.created', 'refund.created', 'payout.paid', 'refund.paid',
      'service.started', 'round.won', 'draw.numbers', '']) {
      assert.deepEqual(mapAuditRow(row({ action, payload: JSON.stringify(loaded) })), { ok: false, why: 'not_an_event' }, action);
    }
  });

  test('a record that does not hold what its event needs is skipped, never guessed', () => {
    const bad: Array<[Partial<AuditEventRow>, string]> = [
      [{ seq: 0 }, 'seq'],
      [{ seq: 1.5 }, 'seq'],
      [{ roundId: null }, 'round_id'],
      [{ roundId: 'r 1\n' }, 'round_id'],
      [{ payload: 'not json' }, 'payload'],
      [{ payload: '[1]' }, 'payload'],
      [{ payload: JSON.stringify({ to: 'flying' }) }, 'state'],
      [{ payload: JSON.stringify({ to: 'drawing' }), drawMode: 'turbo' }, 'draw_mode'],
      [{ payload: JSON.stringify({ to: 'drawing' }), drawnCount: -1 }, 'counts'],
      [{ action: 'draw.number', payload: JSON.stringify({ seq: 1, ball: 76, source: 'server' }), drawnCount: 1 }, 'draw_payload'],
      [{ action: 'draw.number', payload: JSON.stringify({ seq: 1, ball: 7, source: 'hand' }), drawnCount: 1 }, 'draw_payload'],
      [{ action: 'draw.number', payload: JSON.stringify({ seq: 2, ball: 7, source: 'server' }), drawnCount: 1 }, 'draw_count'],
      [{ action: 'sale.created', payload: '{}', soldCount: 0 }, 'sold_count'],
    ];
    for (const [over, why] of bad) assert.deepEqual(mapAuditRow(row(over)), { ok: false, why }, JSON.stringify(over));
  });
});

// ---------------------------------------------------------------- W1d
describe('mapAuditRow: win.detected (W1d)', () => {
  const win = { command: 'detect_win', from: 'drawing', to: 'win_pending', version: 4, drawId: 'd-5', seq: 5, ball: 12, cartelas: [3, 9] };

  test('becomes win.detected: state win_pending, the cartelas, drawMode and drawnCount from the snapshot; nothing else read', () => {
    const m = mapAuditRow(row({ seq: 77, action: 'win.detected', payload: JSON.stringify({ ...win, ...loaded }), drawMode: 'manual-keyed', drawnCount: 5 }));
    assert.ok(m.ok);
    assert.deepEqual(m.event, { id: 77, at: '2026-11-18T08:00:00.000Z', type: 'win.detected', data: { roundId: 'r-1', state: 'win_pending', drawMode: 'manual-keyed', drawnCount: 5, cartelas: [3, 9] } });
    for (const s of SECRETS) assert.ok(!JSON.stringify(m.event).includes(s), `leaks ${s}`);
    assert.ok(!JSON.stringify(m.event).includes('d-5'), 'the draw id stays out');
  });

  test('a record that does not hold a valid detection is skipped', () => {
    const bad: Array<[Partial<AuditEventRow>, string]> = [
      [{ payload: JSON.stringify({ ...win, to: 'paused' }), drawnCount: 5 }, 'win_payload'],
      [{ payload: JSON.stringify({ ...win, cartelas: [] }), drawnCount: 5 }, 'win_payload'],
      [{ payload: JSON.stringify({ ...win, cartelas: [9, 3] }), drawnCount: 5 }, 'win_payload'],
      [{ payload: JSON.stringify({ ...win, cartelas: [0] }), drawnCount: 5 }, 'win_payload'],
      [{ payload: JSON.stringify({ ...win, cartelas: [401] }), drawnCount: 5 }, 'win_payload'],
      [{ payload: JSON.stringify({ ...win, cartelas: ['3'] }), drawnCount: 5 }, 'win_payload'],
      [{ payload: JSON.stringify(win), drawnCount: 4 }, 'win_count'],
      [{ payload: JSON.stringify({ ...win, seq: '5' }), drawnCount: 5 }, 'win_count'],
      [{ payload: JSON.stringify(win), drawnCount: 5, drawMode: 'turbo' }, 'draw_mode'],
    ];
    for (const [over, why] of bad) assert.deepEqual(mapAuditRow(row({ action: 'win.detected', ...over })), { ok: false, why }, JSON.stringify(over));
  });

});

// ---------------------------------------------------------------- W1e
// W1e: claim records become operator-stream signals (W1d kept them out). Only claimId, cartelaNumber, drawCount and (checked)
// result are read: never the checker, the patterns, the state or the clientRequestId. The TV never gets them (events.ts).
describe('mapAuditRow: claim.checked and claim.duplicate (W1e)', () => {
  const checked = { claimId: 'c-1', cartelaNumber: 3, drawCount: 5, state: 'win_pending', result: 'candidate', patterns: ['row1'] };
  const duplicate = { claimId: 'c-1', cartelaNumber: 3, drawCount: 5, clientRequestId: 'claim-req-secret' };

  test('claim.checked: the check, its cartela, draw count and result; nothing else read', () => {
    const m = mapAuditRow(row({ seq: 81, action: 'claim.checked', payload: JSON.stringify({ ...checked, ...loaded }), drawnCount: 5 }));
    assert.ok(m.ok);
    assert.deepEqual(m.event, { id: 81, at: '2026-11-18T08:00:00.000Z', type: 'claim.checked', data: { roundId: 'r-1', claimId: 'c-1', cartelaNumber: 3, drawCount: 5, result: 'candidate' } });
    for (const s of SECRETS) assert.ok(!JSON.stringify(m.event).includes(s), `leaks ${s}`);
    for (const r of ['not_registered', 'not_sold', 'not_won']) {
      const x = mapAuditRow(row({ action: 'claim.checked', payload: JSON.stringify({ ...checked, result: r, patterns: [] }), drawnCount: 5 }));
      assert.ok(x.ok && x.event.type === 'claim.checked' && x.event.data.result === r, r);
    }
  });

  test('claim.duplicate: the original check, never the clientRequestId', () => {
    const m = mapAuditRow(row({ seq: 82, action: 'claim.duplicate', payload: JSON.stringify(duplicate), drawnCount: 5 }));
    assert.ok(m.ok);
    assert.deepEqual(m.event, { id: 82, at: '2026-11-18T08:00:00.000Z', type: 'claim.duplicate', data: { roundId: 'r-1', claimId: 'c-1', cartelaNumber: 3, drawCount: 5 } });
    assert.ok(!JSON.stringify(m.event).includes('claim-req-secret'));
  });

  test('W2: win.determined shows the won round and its cartelas; win.rejected the cancelled round, never the reason', () => {
    const d = mapAuditRow(row({ seq: 60, action: 'win.determined', payload: JSON.stringify({ command: 'declare_win', from: 'win_pending', to: 'won', version: 9, cartelas: [7, 31], settlement: {} }), drawnCount: 12 }));
    assert.ok(d.ok && d.event.type === 'win.determined');
    if (d.ok) assert.deepEqual(d.event.data, { roundId: 'r-1', state: 'won', drawMode: 'auto', drawnCount: 12, cartelas: [7, 31] });
    assert.deepEqual(mapAuditRow(row({ action: 'win.determined', payload: JSON.stringify({ to: 'won', cartelas: [] }) })), { ok: false, why: 'win_payload' });
    const r = mapAuditRow(row({ seq: 61, action: 'win.rejected', payload: JSON.stringify({ command: 'reject_win', from: 'win_pending', to: 'cancelled', version: 9, reason: 'paper does not match' }), drawnCount: 12 }));
    assert.ok(r.ok && r.event.type === 'win.rejected');
    if (r.ok) assert.deepEqual(r.event.data, { roundId: 'r-1', state: 'cancelled', drawMode: 'auto', drawnCount: 12 });
  });

  test('plan v4: win.determined carries patternCells from the record and playerLabels from the wins read; the TV copy neither', () => {
    const payload = JSON.stringify({ command: 'declare_win', from: 'win_pending', to: 'won', version: 9, cartelas: [7, 31], settlement: {}, patternCells: [[0, 1, 2, 3, 4], [0, 4, 20, 24]] });
    const wins = [{ cartela: 7, patterns: ['row1'], playerLabel: 'Abebe' }, { cartela: 31, patterns: ['corners'], playerLabel: 'Kebede' }];
    const m = mapAuditRow({ ...row({ seq: 60, action: 'win.determined', payload, drawnCount: 12 }), wins } as never);
    assert.ok(m.ok);
    if (!m.ok) return;
    assert.deepEqual(m.event.data, { roundId: 'r-1', state: 'won', drawMode: 'auto', drawnCount: 12, cartelas: [7, 31], winnerPatterns: [['row1'], ['corners']],
      patternCells: [[0, 1, 2, 3, 4], [0, 4, 20, 24]], playerLabels: ['Abebe', 'Kebede'] });
    const tv = projectForTv(m.event);
    assert.deepEqual(tv?.data, { roundId: 'r-1', state: 'won', drawMode: 'auto', drawnCount: 12, winners: [7, 31], winnerPatterns: [['row1'], ['corners']] });
    assert.doesNotMatch(JSON.stringify(tv), /Abebe|Kebede|playerLabels|patternCells/);
  });

  test('plan v4: cells that do not fit are left out; labels only when every win was read and matches the cartelas; a record before 0020 has no cells', () => {
    const at = (cells: unknown, wins: unknown) => {
      const payload = JSON.stringify({ command: 'declare_win', from: 'win_pending', to: 'won', version: 9, cartelas: [7, 31], settlement: {}, ...(cells === undefined ? {} : { patternCells: cells }) });
      const m = mapAuditRow({ ...row({ seq: 60, action: 'win.determined', payload, drawnCount: 12 }), wins } as never);
      assert.ok(m.ok);
      return m.ok ? (m.event.data as unknown as Record<string, unknown>) : {};
    };
    const wins = [{ cartela: 7, patterns: ['row1'], playerLabel: 'A' }, { cartela: 31, patterns: ['row1'], playerLabel: 'B' }];
    assert.ok(!('patternCells' in at(undefined, wins)), 'before 0020: none');
    for (const bad of [[[0, 1, 2, 3, 4]], [[0, 1, 2, 3, 25], [0, 4, 20, 24]], [[3, 2, 1, 0], [0, 4, 20, 24]], 'x']) assert.ok(!('patternCells' in at(bad, wins)), JSON.stringify(bad));
    assert.ok(!('playerLabels' in at(undefined, [wins[0]])), 'a win missing: no labels');
    assert.ok(!('playerLabels' in at(undefined, [{ ...wins[0], playerLabel: undefined }, wins[1]])), 'a label missing: none');
    assert.ok(!('playerLabels' in at(undefined, [wins[0], { ...wins[1], cartela: 30 }])), 'another cartela: none');
    assert.deepEqual(at(undefined, wins)['playerLabels'], ['A', 'B']);
  });

  test('D1: win.determined carries each cartela\'s winning patterns only when the wins read are exactly its cartelas', () => {
    const payload = JSON.stringify({ command: 'declare_win', from: 'win_pending', to: 'won', version: 9, cartelas: [7, 31], settlement: {} });
    const at = (wins: unknown) => mapAuditRow({ ...row({ seq: 60, action: 'win.determined', payload, drawnCount: 12 }), wins } as never);
    const ok = at([{ cartela: 7, patterns: ['row1'] }, { cartela: 31, patterns: ['row1', 'diag2'] }]);
    assert.ok(ok.ok);
    if (ok.ok) assert.deepEqual(ok.event.data, { roundId: 'r-1', state: 'won', drawMode: 'auto', drawnCount: 12, cartelas: [7, 31], winnerPatterns: [['row1'], ['row1', 'diag2']] });
    for (const bad of [undefined, [], [{ cartela: 7, patterns: ['row1'] }], [{ cartela: 7, patterns: ['row1'] }, { cartela: 30, patterns: ['row1'] }],
      [{ cartela: 7, patterns: [] }, { cartela: 31, patterns: ['row1'] }], [{ cartela: 7, patterns: ['nope'] }, { cartela: 31, patterns: ['row1'] }],
      [{ cartela: 7, patterns: ['row1', 'row1'] }, { cartela: 31, patterns: ['row1'] }]]) {
      const m = at(bad);
      assert.ok(m.ok, JSON.stringify(bad));
      if (m.ok) assert.deepEqual(m.event.data, { roundId: 'r-1', state: 'won', drawMode: 'auto', drawnCount: 12, cartelas: [7, 31] }, `${JSON.stringify(bad)}: the winners stay, the patterns go`);
    }
  });

  test('P5-H: round.closed (the close) shows the settled round as round.closed, never an amount or the actor', () => {
    const c = mapAuditRow(row({ seq: 70, action: 'round.closed', payload: JSON.stringify({ roundId: 'r-1', from: 'won', to: 'settled', version: 10, ...loaded }), drawnCount: 12 }));
    assert.ok(c.ok && c.event.type === 'round.closed');
    if (c.ok) assert.deepEqual(c.event.data, { roundId: 'r-1', state: 'settled', drawMode: 'auto', drawnCount: 12 });
    assert.deepEqual(mapAuditRow(row({ action: 'round.closed', payload: JSON.stringify({ to: 'nowhere' }) })), { ok: false, why: 'state' });
    // settlement.computed stays in the audit trail but is no longer an event: one close, one round.closed event.
    assert.deepEqual(mapAuditRow(row({ action: 'settlement.computed', payload: JSON.stringify({ command: 'settle', from: 'won', to: 'settled', version: 10 }) })), { ok: false, why: 'not_an_event' });
  });

  test('a claim record that does not hold a valid check is skipped', () => {
    const bad: Array<[string, object, number, string]> = [
      ['claim.checked', { ...checked, claimId: '' }, 5, 'claim_payload'],
      ['claim.checked', { ...checked, claimId: 'a b' }, 5, 'claim_payload'],
      ['claim.checked', { ...checked, claimId: 7 }, 5, 'claim_payload'],
      ['claim.checked', { ...checked, cartelaNumber: 0 }, 5, 'claim_payload'],
      ['claim.checked', { ...checked, cartelaNumber: 401 }, 5, 'claim_payload'],
      ['claim.checked', { ...checked, cartelaNumber: '3' }, 5, 'claim_payload'],
      ['claim.checked', { ...checked, result: 'won' }, 5, 'claim_payload'],
      ['claim.checked', checked, 4, 'claim_count'],
      ['claim.checked', { ...checked, drawCount: '5' }, 5, 'claim_count'],
      ['claim.duplicate', { ...duplicate, claimId: undefined }, 5, 'claim_payload'],
      ['claim.duplicate', duplicate, 6, 'claim_count'],
    ];
    for (const [action, payload, drawnCount, why] of bad) assert.deepEqual(mapAuditRow(row({ action, payload: JSON.stringify(payload), drawnCount })), { ok: false, why }, `${action} ${JSON.stringify(payload)}`);
  });
});
