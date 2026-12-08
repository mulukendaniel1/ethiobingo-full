// P5-C: patternRules.js against the backend's own rules (physicalbackend/src/domain/patterns.ts): the selection check step for
// step, the canonical order, the pictures with the FREE centre; who gets the editor; the interval and saved-selection wording.
import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import {
  FREE_POSITION, INTERVAL_UNKNOWN, NOT_SET_TEXT, SELECTION_PROBLEM, checkSelection, intervalText, patternCells, patternChoice, prefillText, samePatterns, savedText,
} from '../patternRules.js';

const BACKEND = new URL('../../../physicalbackend/src/', import.meta.url);
const { PATTERNS, numbersNeeded, validateSelection } = await import(new URL('domain/patterns.ts', BACKEND).href);
const { FREE_POSITION: BACKEND_FREE } = await import(new URL('domain/cardDeck.ts', BACKEND).href);
const { actionsFor } = await import(new URL('domain/permissions.ts', BACKEND).href);

/** The patterns as GET /patterns lists them (routes/patterns.ts, PatternService.list). */
const DEFS = PATTERNS.map((p) => ({ id: p.id, label: p.label, positions: [...p.positions], numbersNeeded: numbersNeeded(p.id) }));
const IDS = DEFS.map((d) => d.id);
const TZ = 'Africa/Addis_Ababa';
const live = (o = {}) => ({ round: { id: 'r_1', roundNumber: 7, state: 'selling', drawMode: 'auto', ...o } });
const state = (role, o = {}) => ({
  sessionStatus: 'signed_in',
  sessionInfo: { userId: `u_${role}`, isMainAdmin: role === 'main_admin', role, actions: [...actionsFor(role)], pinSet: true },
  ...o,
});

describe('the selection check is the backend one', () => {
  test('the same verdict as validateSelection for lists of every kind; accepted lists come out in the canonical order', () => {
    const lists = [
      [], ['row1'], ['corners', 'row1'], [...IDS], [...IDS].reverse(), [...IDS, 'row1'], ['row1', 'row1'], ['row9'], ['ROW1'], [''], ['__proto__'],
      ['colN', 'diag2', 'row3'], IDS.slice(5, 9), ['corners', 'diag1', 'diag2'],
    ];
    for (const l of lists) {
      const ours = checkSelection(l, DEFS);
      const backend = validateSelection(l);
      assert.equal(ours.ok, backend.ok, JSON.stringify(l));
      if (ours.ok && backend.ok) assert.deepEqual(ours.patterns, [...backend.patterns], JSON.stringify(l));
    }
  });

  test('the failure codes and their words', () => {
    assert.deepEqual(checkSelection([], DEFS), { ok: false, code: 'empty' });
    assert.deepEqual(checkSelection([...IDS, 'row1'], DEFS), { ok: false, code: 'too_many' });
    assert.deepEqual(checkSelection(['row9'], DEFS), { ok: false, code: 'unknown' });
    assert.deepEqual(checkSelection([7], DEFS), { ok: false, code: 'unknown' });
    assert.deepEqual(checkSelection(['row1', 'row1'], DEFS), { ok: false, code: 'duplicate' });
    assert.equal(SELECTION_PROBLEM.empty, 'Select at least one winning pattern.');
    for (const k of ['empty', 'too_many', 'unknown', 'duplicate']) assert.equal(typeof SELECTION_PROBLEM[k], 'string');
  });

  test('samePatterns ignores order only', () => {
    assert.equal(samePatterns(['row1', 'corners'], ['corners', 'row1']), true);
    assert.equal(samePatterns(['row1'], ['row1', 'corners']), false);
    assert.equal(samePatterns(['row1', 'row2'], ['row1', 'row3']), false);
  });
});

describe('the pictures', () => {
  test('25 cells per pattern, row by row; the centre is FREE in every picture; the others are the backend positions', () => {
    assert.equal(FREE_POSITION, BACKEND_FREE);
    for (const d of DEFS) {
      const cells = patternCells(d.positions);
      assert.equal(cells.length, 25);
      assert.equal(cells[12], 'free', d.id);
      const on = cells.flatMap((c, i) => (c === 'on' ? [i] : []));
      assert.deepEqual(on, d.positions.filter((p) => p !== 12).sort((a, b) => a - b), d.id);
      assert.equal(on.length, d.numbersNeeded, `${d.id}: the numbers a card needs`);
    }
    assert.deepEqual(patternCells([0, 4, 20, 24]).flatMap((c, i) => (c === 'on' ? [i] : [])), [0, 4, 20, 24]);
  });
});

describe('who may do what', () => {
  test('the main admin edits a selling round; every other state, and every operator, reads only', () => {
    assert.deepEqual(patternChoice(state('main_admin'), live()), { kind: 'edit', roundId: 'r_1' });
    for (const s of ['drawing', 'paused', 'won', 'settled', 'cancelled']) assert.deepEqual(patternChoice(state('main_admin'), live({ state: s })), { kind: 'view', roundId: 'r_1' }, s);
    for (const s of ['selling', 'drawing']) assert.deepEqual(patternChoice(state('operator'), live({ state: s })), { kind: 'view', roundId: 'r_1' }, s);
    assert.equal(actionsFor('operator').includes('round.patterns.set'), false, 'permissions.ts gives the save to the main admin only');
  });

  test('a main admin role without the action, or the action without the role, gets no editor', () => {
    const noAction = state('main_admin');
    noAction.sessionInfo.actions = noAction.sessionInfo.actions.filter((a) => a !== 'round.patterns.set');
    assert.equal(patternChoice(noAction, live()).kind, 'view');
    const opWithAction = state('operator');
    opWithAction.sessionInfo.actions.push('round.patterns.set');
    assert.equal(patternChoice(opWithAction, live()).kind, 'view');
  });

  test('not signed in, or no live round: nothing', () => {
    assert.deepEqual(patternChoice({ ...state('main_admin'), sessionStatus: 'signed_out' }, live()), { kind: 'none' });
    assert.deepEqual(patternChoice(state('main_admin'), null), { kind: 'none' });
  });
});

describe('the wording', () => {
  test('the interval: before the start the setting, after it the round value; manual rounds have none', () => {
    assert.equal(intervalText({ drawMode: 'auto', state: 'selling' }, undefined), 'Automatic draw: the approved interval setting is fixed when the round starts.');
    assert.equal(intervalText({ drawMode: 'auto', state: 'drawing' }, 4000), 'Automatic draw every 4.0 s, fixed at start.');
    assert.equal(intervalText({ drawMode: 'auto', state: 'paused' }, 2500), 'Automatic draw every 2.5 s, fixed at start.');
    assert.equal(intervalText({ drawMode: 'auto', state: 'drawing' }, null), 'Automatic draw: the interval was fixed at start.');
    for (const m of ['manual-server', 'manual-keyed']) assert.equal(intervalText({ drawMode: m, state: 'drawing' }, 4000), null);
    for (const s of ['drawing', 'paused', 'won']) assert.equal(intervalText({ drawMode: 'auto', state: s }, INTERVAL_UNKNOWN), 'Automatic draw interval: unknown (it could not be read). It was fixed at start and does not change.', `a failed read, ${s}`);
    assert.equal(intervalText({ drawMode: 'manual-server', state: 'drawing' }, INTERVAL_UNKNOWN), null, 'a manual round has no interval line');
  });

  test('the saved selection: none yet (selling or locked), or the revision, time and who ("you" for this account)', () => {
    assert.equal(savedText({ revision: 0, setBy: null, setAt: null, locked: false }, 'u_a', TZ), NOT_SET_TEXT);
    assert.equal(NOT_SET_TEXT, 'The main admin must select the winning patterns before the round can start.');
    assert.equal(savedText({ revision: 0, setBy: null, setAt: null, locked: true }, 'u_a', TZ), 'No winning patterns were saved for this round.');
    const mine = savedText({ revision: 2, setBy: 'u_a', setAt: '2026-11-25T09:00:00.000Z', locked: false }, 'u_a', TZ);
    assert.match(mine, /^Revision 2, saved .+ by you\.$/);
    assert.match(mine, /12:00/, 'in the venue time zone');
    assert.match(savedText({ revision: 1, setBy: 'u_b', setAt: '2026-11-25T09:00:00.000Z', locked: true }, 'u_a', TZ), / by u_b\.$/);
    assert.match(savedText({ revision: 1, setBy: 'u_b', setAt: 'not a time', locked: true }, 'u_a', TZ), /saved — by/);
  });

  test('the prefill note says the patterns are not saved', () => {
    assert.equal(prefillText(6), 'From round 6: not saved yet. Check them and save with your PIN.');
  });
});
