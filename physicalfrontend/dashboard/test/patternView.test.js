// P5-C: patternView.js on the fake DOM. Every role sees the saved selection as 5 x 5 pictures with the FREE centre; only the main
// admin of a selling round gets checkboxes, a PIN field and Save; an operator never sees an earlier round's patterns; a round
// without a selection says it cannot start; locked after the start; the earlier round pre-checked and labelled "not saved yet";
// a draft kept and marked when another admin saves; the PIN emptied on submit and by clear(); local checks send nothing; labels
// are text only; disabled while a save runs; a failed load shown on the card with its own Reload.
import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { LOCKED_TEXT, buildPatternCard } from '../patternView.js';
import { PATTERN_SAVE_BUSY } from '../patternActions.js';
import { NOT_SET_TEXT } from '../patternRules.js';
import { createStore, withBusy } from '../store.js';
import { all, byRole, fakeDocument, texts } from './fakeDom.js';

const BACKEND = new URL('../../../physicalbackend/src/', import.meta.url);
const { PATTERNS, numbersNeeded } = await import(new URL('domain/patterns.ts', BACKEND).href);

const PIN = '482915';
const XSS = '<img src=x onerror=alert(1)>';
const DEFS = PATTERNS.map((p) => ({ id: p.id, label: p.label, positions: [...p.positions], numbersNeeded: numbersNeeded(p.id) }));
const ADMIN = { userId: 'u_admin', isMainAdmin: true, role: 'main_admin', actions: ['dashboard.view', 'round.patterns.set'], pinSet: true };
const OPERATOR = { userId: 'u_op', isMainAdmin: false, role: 'operator', actions: ['dashboard.view'], pinSet: true };
const round = (o = {}) => ({ id: 'r_1', roundNumber: 7, state: 'selling', drawMode: 'auto', ...o });
const overviewOf = (r) => ({ overview: { generatedAt: 'x', day: { date: '2026-11-25', timeZone: 'Africa/Addis_Ababa', from: 'a', to: 'b' }, cartelas: { registered: 0, max: 400 }, liveRound: r === null ? null : { round: r, drawCount: 0, remaining: 75, lastDraw: null, saleCount: 3, playerCount: 3, poolSantim: 3000 }, today: {} }, lastFive: [] });
const sel = (o = {}) => ({ roundId: 'r_1', roundNumber: 7, revision: 0, patterns: [], setBy: null, setAt: null, locked: false, ...o });
const current = (o = {}) => ({ roundId: 'r_1', roundState: 'selling', selection: sel(), previous: null, intervalMs: undefined, ...o });

function setup(o = {}) {
  const { doc } = fakeDocument();
  const store = createStore();
  store.set({
    sessionStatus: 'signed_in', sessionInfo: o.info ?? ADMIN, overview: overviewOf(o.round === undefined ? round() : o.round),
    patterns: { defs: o.defs ?? DEFS, current: o.current === undefined ? current() : o.current, op: null, loadError: o.loadError ?? null },
  });
  const sends = [];
  let reloads = 0;
  let next = o.outcome ?? { kind: 'saved' };
  const card = buildPatternCard(doc, {
    onSave: async (roundId, roundNumber, picked, expectedRevision, pin) => {
      sends.push({ roundId, roundNumber, picked, expectedRevision, pin, pinFieldThen: byRole(card.element, 'pattern-pin')?.value });
      return next;
    },
    onReload: async () => { reloads += 1; },
  });
  store.subscribe(card.update);
  card.update(store.get());
  const role = (r) => byRole(card.element, r);
  const text = (r) => role(r)?.textContent ?? null;
  const boxes = () => all(card.element).filter((e) => e.getAttribute('data-role') === 'pattern-check');
  const items = () => all(card.element).filter((e) => e.getAttribute('data-role') === 'pattern-item');
  const pick = (id, on = true) => {
    const b = items().find((i) => i.getAttribute('data-kind') === id)?.childNodes[0];
    assert.ok(b && b.getAttribute('data-role') === 'pattern-check', `a checkbox for ${id}`);
    b.checked = on;
    b.dispatch('change');
  };
  const submit = (pin = PIN) => {
    role('pattern-pin').value = pin;
    role('pattern-form').dispatch('submit');
  };
  const setCurrent = (c) => store.update((s) => ({ ...s, patterns: { ...s.patterns, current: c } }));
  return { doc, store, card, sends, role, text, boxes, items, pick, submit, setCurrent, reloads: () => reloads, answer: (x) => { next = x; } };
}

describe('every role reads the saved selection', () => {
  test('an operator: the saved patterns as pictures, no checkbox, no PIN field, no Save', () => {
    const t = setup({ info: OPERATOR, current: current({ selection: sel({ revision: 1, patterns: ['row1', 'corners'], setBy: 'u_admin', setAt: '2026-11-25T09:00:00.000Z' }) }) });
    assert.deepEqual(t.items().map((i) => i.getAttribute('data-kind')), ['row1', 'corners']);
    assert.equal(t.boxes().length, 0);
    assert.equal(t.role('pattern-pin'), null);
    assert.equal(t.role('pattern-form'), null);
    assert.match(t.text('pattern-status'), /^Revision 1, saved 25 Nov 2026, 12:00 by u_admin\.$/);
  });

  test('X5: an operator never sees an earlier round, even if one were in the store', () => {
    const t = setup({ info: OPERATOR, current: current({ previous: { roundNumber: 6, patterns: ['colB'] } }) });
    assert.equal(t.text('pattern-status'), NOT_SET_TEXT);
    assert.equal(t.role('pattern-prefill'), null);
    assert.equal(t.items().length, 0, 'nothing saved: no picture is marked');
    assert.equal(texts(t.card.element).join(' ').includes('round 6'), false);
  });

  test('each picture: 25 cells row by row, the centre FREE; the label as text', () => {
    const t = setup();
    assert.equal(t.items().length, 13);
    for (const item of t.items()) {
      const cells = all(item).filter((e) => (e.getAttribute('class') ?? '').startsWith('pattern-cell'));
      assert.equal(cells.length, 25);
      assert.equal(cells[12].getAttribute('data-state'), 'free');
      const def = DEFS.find((d) => d.id === item.getAttribute('data-kind'));
      assert.deepEqual(cells.flatMap((c, i) => (c.getAttribute('data-state') === 'on' ? [i] : [])), def.positions.filter((p) => p !== 12));
    }
  });

  test('a hostile label stays text', () => {
    const t = setup({ defs: [{ ...DEFS[0], label: XSS }, ...DEFS.slice(1)] });
    assert.ok(texts(t.card.element).includes(XSS));
    assert.equal(all(t.card.element).some((e) => e.tagName === 'IMG'), false);
  });

  test('after the start: locked, read only for the main admin too; the interval fixed at start', () => {
    const t = setup({ round: round({ state: 'drawing' }), current: current({ roundState: 'drawing', selection: sel({ revision: 2, patterns: ['row3'], setBy: 'u_admin', setAt: '2026-11-25T09:00:00.000Z', locked: true }), intervalMs: 4000 }) });
    assert.equal(t.text('pattern-locked'), LOCKED_TEXT);
    assert.equal(t.text('pattern-interval'), 'Automatic draw every 4.0 s, fixed at start.');
    assert.equal(t.boxes().length, 0);
    assert.equal(t.role('pattern-form'), null);
    assert.match(t.text('pattern-status'), /by you\.$/);
  });

  test('the interval could not be read: the saved patterns are still shown, the interval said to be unknown; no load error', () => {
    const t = setup({ info: OPERATOR, round: round({ state: 'drawing' }), current: current({ roundState: 'drawing', selection: sel({ revision: 1, patterns: ['row2', 'colG'], setBy: 'u_admin', setAt: '2026-11-25T09:00:00.000Z', locked: true }), intervalMs: 'unknown' }) });
    assert.deepEqual(t.items().map((i) => i.getAttribute('data-kind')), ['row2', 'colG']);
    assert.equal(t.text('pattern-interval'), 'Automatic draw interval: unknown (it could not be read). It was fixed at start and does not change.');
    assert.equal(t.role('pattern-load-error'), null);
    assert.equal(t.text('pattern-locked'), LOCKED_TEXT);
  });

  test('not loaded yet, or loaded for another round: a status only; a failed load shows why in the section, with Retry', async () => {
    const t = setup({ current: null });
    assert.equal(t.text('pattern-status'), 'The winning patterns are not loaded yet.');
    const f = setup({ current: null, loadError: 'Server problem' });
    // redesign UI-3: the shared section error: its section, the words, Retry (the same read, on a click only)
    assert.equal(f.role('pattern-load-error').getAttribute('role'), 'alert');
    assert.equal(f.text('pattern-load-error-text'), 'The winning patterns could not be loaded: Server problem');
    assert.equal(f.reloads(), 0, 'nothing runs by itself');
    f.role('pattern-load-error-retry').dispatch('click');
    assert.equal(f.reloads(), 1);
    const g = setup({ current: current({ roundId: 'r_0' }) });
    assert.equal(g.boxes().length, 0);
  });

  test('no live round or signed out: nothing', () => {
    assert.equal(setup({ round: null }).card.element.childNodes.length, 0);
    const t = setup();
    t.store.set({ sessionStatus: 'signed_out' });
    assert.equal(t.card.element.childNodes.length, 0);
  });
});

describe('the main admin editor of a selling round', () => {
  test('13 checkboxes, none checked, the round cannot start yet; the PIN a password field', () => {
    const t = setup();
    assert.equal(t.boxes().length, 13);
    assert.equal(t.boxes().some((b) => b.checked), false);
    assert.equal(t.text('pattern-status'), NOT_SET_TEXT);
    assert.equal(t.role('pattern-pin').getAttribute('type'), 'password');
    assert.equal(t.text('pattern-interval'), 'Automatic draw: the approved interval setting is fixed when the round starts.');
  });

  test('C-2: an earlier round pre-checked and labelled "not saved yet"; Save sends them as picked, from revision 0', async () => {
    const t = setup({ current: current({ previous: { roundNumber: 6, patterns: ['colB', 'diag2'] } }) });
    assert.deepEqual(t.boxes().filter((b) => b.checked).length, 2);
    assert.equal(t.text('pattern-prefill'), 'From round 6: not saved yet. Check them and save with your PIN.');
    assert.equal(t.text('pattern-status'), NOT_SET_TEXT, 'still not saved');
    t.submit();
    assert.deepEqual(t.sends.map((x) => [x.roundId, x.roundNumber, x.picked, x.expectedRevision, x.pin, x.pinFieldThen]), [['r_1', 7, ['colB', 'diag2'], 0, PIN, '']]);
  });

  test('a saved selection is shown checked; no prefill once something is saved', () => {
    const t = setup({ current: current({ selection: sel({ revision: 1, patterns: ['row1'] }), previous: { roundNumber: 6, patterns: ['colB'] } }) });
    assert.deepEqual(t.items().filter((i) => i.getAttribute('data-state') === 'picked').map((i) => i.getAttribute('data-kind')), ['row1']);
    assert.equal(t.role('pattern-prefill'), null);
  });

  test('Save: the PIN read and emptied at once; the picked patterns in canonical order and the revision shown', () => {
    const t = setup({ current: current({ selection: sel({ revision: 3, patterns: ['row1'] }) }) });
    t.pick('corners');
    t.pick('colG');
    t.submit();
    assert.deepEqual(t.sends.map((x) => [x.picked, x.expectedRevision, x.pinFieldThen]), [[['row1', 'colG', 'corners'], 3, '']]);
    assert.equal(t.role('pattern-pin').value, '');
  });

  test('local mistakes send nothing and empty the PIN: no pattern, no PIN, a bad PIN', () => {
    const t = setup();
    t.submit();
    assert.equal(t.text('pattern-form-error'), 'Select at least one winning pattern.');
    assert.equal(t.role('pattern-pin').value, '');
    t.pick('row1');
    t.submit('');
    assert.equal(t.text('pattern-form-error'), 'Enter your PIN to save the winning patterns.');
    t.submit('111111');
    assert.match(t.text('pattern-form-error'), /^The PIN is too simple/);
    t.submit('12');
    assert.equal(t.text('pattern-form-error'), 'The PIN must be exactly 6 digits.');
    assert.equal(t.sends.length, 0);
    assert.equal(t.role('pattern-pin').value, '');
  });

  test('E6: another admin saves meanwhile: the draft is kept and marked; its save goes from the old revision; a conflict drops it', async () => {
    const t = setup({ outcome: { kind: 'conflict' } });
    t.pick('row2');
    t.setCurrent(current({ selection: sel({ revision: 1, patterns: ['corners'], setBy: 'u_admin_2' }) })); // the event reloaded it
    assert.equal(t.boxes().find((b) => b.checked) !== undefined, true);
    assert.deepEqual(t.items().filter((i) => i.getAttribute('data-state') === 'picked').map((i) => i.getAttribute('data-kind')), ['row2'], 'the draft');
    assert.match(t.text('pattern-changed'), /changed to revision 1 after you started\. Your unsaved choice is kept/);
    t.submit();
    assert.deepEqual(t.sends.map((x) => [x.picked, x.expectedRevision]), [[['row2'], 0]]);
    await new Promise((r) => setImmediate(r));
    assert.deepEqual(t.items().filter((i) => i.getAttribute('data-state') === 'picked').map((i) => i.getAttribute('data-kind')), ['corners'], 'the saved selection again');
    assert.equal(t.role('pattern-changed'), null);
  });

  test('Discard my changes drops the draft; clear() drops it and empties the PIN', () => {
    const t = setup({ current: current({ selection: sel({ revision: 1, patterns: ['row1'] }) }) });
    assert.equal(t.role('pattern-discard').disabled, true, 'nothing to discard');
    t.pick('row5');
    assert.equal(t.role('pattern-discard').disabled, false);
    t.role('pattern-discard').dispatch('click');
    assert.equal(t.boxes().filter((b) => b.checked).length, 1);
    t.pick('row5');
    t.role('pattern-pin').value = PIN;
    t.card.clear();
    t.card.update(t.store.get());
    assert.equal(t.role('pattern-pin').value, '');
    assert.equal(t.boxes().filter((b) => b.checked).length, 1);
  });

  test('a refusal keeps the draft for another try; an unknown outcome too; a save drops it', async () => {
    const t = setup({ outcome: { kind: 'refused' } });
    t.pick('row4');
    t.submit();
    await new Promise((r) => setImmediate(r));
    assert.equal(t.boxes().filter((b) => b.checked).length, 1);
    t.answer({ kind: 'unknown' });
    t.submit();
    await new Promise((r) => setImmediate(r));
    assert.equal(t.boxes().filter((b) => b.checked).length, 1);
    t.answer({ kind: 'saved' });
    t.submit();
    await new Promise((r) => setImmediate(r));
    assert.equal(t.boxes().filter((b) => b.checked).length, 0, 'the saved selection (still revision 0 here) is shown');
  });

  test('a new session drops the draft', () => {
    const t = setup();
    t.pick('row1');
    t.store.set({ sessionInfo: { ...ADMIN } });
    assert.equal(t.boxes().filter((b) => b.checked).length, 0);
  });

  test('while a save runs every control is disabled and Save checks it again', () => {
    const t = setup();
    t.pick('row1');
    t.store.update((s) => withBusy(s, PATTERN_SAVE_BUSY, true));
    assert.equal(t.role('pattern-save').disabled, true);
    assert.equal(t.role('pattern-save').textContent, 'Saving…');
    assert.equal(t.role('pattern-pin').disabled, true);
    assert.ok(t.boxes().every((b) => b.disabled));
    t.submit();
    assert.equal(t.sends.length, 0);
  });
});
