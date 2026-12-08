// Stage S3e-4: operatorView.js on the fake DOM. The section only for the main admin (an operator gets nothing, its fields
// emptied); the list with when and by whom ("You" for the current admin); no buttons on the own entry or an id the page cannot
// send, with the reason; the confirm form bound to the entry it was opened for, closed with its PIN emptied when that entry
// leaves the list; the PINs password fields, emptied on submit (valid or not) and by clear(); local checks send nothing; the
// typed id trimmed, kept for review after a refusal and emptied once added; disabled while a change runs, each control checking
// it again; rows built again only when the list changes.
import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { buildOperatorSection } from '../operatorView.js';
import { OPERATORS_BUSY, OPERATOR_BUSY } from '../operatorActions.js';
import { CANNOT_MANAGE, ID_PROBLEM, OWN_ACCOUNT } from '../operatorRules.js';
import { createStore, withBusy } from '../store.js';
import { all, byRole, fakeDocument, settle, texts } from './fakeDom.js';

const PIN = '482915';
const ADMIN = { userId: 'u_admin', isMainAdmin: true, role: 'main_admin', actions: ['dashboard.view', 'operator.manage', 'settings.change'], pinSet: true };
const OPERATOR = { userId: 'u_op', isMainAdmin: false, role: 'operator', actions: ['dashboard.view'], pinSet: true };
const ENTRY = (userId, addedBy = 'u_admin', addedAt = '2026-11-20T08:00:00.000Z') => ({ userId, addedBy, addedAt });
const LIST = [ENTRY('u1'), ENTRY('u2', 'u_other_admin', '2026-11-20T08:30:00.000Z'), ENTRY('u_admin', 'u_other_admin'), ENTRY('svc.x')];

function setup(o = {}) {
  const { doc } = fakeDocument();
  const made = [];
  const create = doc.createElement.bind(doc);
  doc.createElement = (tag) => { const e = create(tag); made.push(e); return e; };
  const store = createStore();
  store.set({ sessionStatus: 'signed_in', sessionInfo: o.info ?? ADMIN, overview: { overview: { day: { timeZone: 'Africa/Addis_Ababa' } } } });
  if (o.list !== null) store.update((s) => ({ ...s, operators: { list: o.list ?? LIST } }));
  const sends = [];
  let next = o.outcome ?? { kind: 'changed_ok' };
  let reloads = 0;
  const field = (r) => made.find((e) => e.getAttribute('data-role') === r);
  const sec = buildOperatorSection(doc, {
    onReload: async () => { reloads += 1; },
    onAdd: async (typed, pin) => { sends.push({ op: 'add', typed, pin, pinFieldThen: field('operator-add-pin').value }); return next; },
    onRemove: async (userId, pin) => { sends.push({ op: 'remove', userId, pin, pinFieldThen: field('operator-confirm-pin').value }); return next; },
    onReset: async (userId, pin) => { sends.push({ op: 'reset', userId, pin, pinFieldThen: field('operator-confirm-pin').value }); return next; },
  });
  store.subscribe(sec.update);
  sec.update(store.get());
  const role = (r) => byRole(sec.element, r);
  const text = (r) => role(r)?.textContent ?? null;
  const rowButton = (what, userId) => all(sec.element).find((e) => e.getAttribute('data-role') === `operator-${what}` && e.getAttribute('aria-label') === `${what === 'remove' ? 'Remove' : 'Reset the PIN of'} ${userId}`) ?? null;
  const add = (typed, pin = PIN) => {
    field('operator-add-id').value = typed;
    field('operator-add-pin').value = pin;
    role('operator-add-form').dispatch('submit');
  };
  const confirm = (pin = PIN) => {
    field('operator-confirm-pin').value = pin;
    role('operator-confirm-form').dispatch('submit');
  };
  return { doc, store, sec, sends, field, role, text, rowButton, add, confirm, answer: (x) => { next = x; }, reloads: () => reloads };
}

describe('who sees the section', () => {
  test('the main admin: the card, the list, the add form', () => {
    const t = setup();
    assert.ok(t.role('operators-card'));
    assert.ok(t.role('operator-add-form'));
    assert.equal(all(t.role('operators-list')).filter((e) => e.getAttribute('data-role') === 'operator-row').length, 4);
  });

  test('an operator: nothing at all, no field, no button', () => {
    const t = setup({ info: OPERATOR });
    assert.equal(t.sec.element.childNodes.length, 0, 'the section shows nothing');
  });

  test('losing the right while something is typed: the section goes and every field is emptied', () => {
    const t = setup();
    t.field('operator-add-id').value = 'u7';
    t.field('operator-add-pin').value = PIN;
    t.rowButton('remove', 'u1').dispatch('click');
    t.field('operator-confirm-pin').value = PIN;
    t.store.set({ sessionInfo: { ...ADMIN, role: 'operator', actions: ['dashboard.view'] } });
    assert.equal(t.sec.element.childNodes.length, 0, 'the section shows nothing');
    assert.deepEqual([t.field('operator-add-id').value, t.field('operator-add-pin').value, t.field('operator-confirm-pin').value], ['', '', '']);
  });

  test('losing the right by the status alone, the same session object: every field is emptied; signed in again, nothing typed comes back', () => {
    const t = setup();
    const info = t.store.get().sessionInfo;
    t.field('operator-add-id').value = 'u7';
    t.field('operator-add-pin').value = PIN;
    t.rowButton('remove', 'u1').dispatch('click');
    t.field('operator-confirm-pin').value = PIN;
    t.store.set({ sessionStatus: 'signing_in' });
    assert.equal(t.store.get().sessionInfo === info, true, 'the same session object');
    assert.equal(t.sec.element.childNodes.length, 0, 'the section goes');
    assert.deepEqual([t.field('operator-add-id').value, t.field('operator-add-pin').value, t.field('operator-confirm-pin').value], ['', '', '']);
    t.store.set({ sessionStatus: 'signed_in' });
    assert.equal(t.store.get().sessionInfo === info, true, 'still the same session object');
    assert.equal(t.role('operator-add-form') !== null, true, 'the section is back');
    assert.equal(t.role('operator-confirm-form') === null, true, 'the confirm form does not come back');
    assert.deepEqual([t.field('operator-add-id').value, t.field('operator-add-pin').value, t.field('operator-confirm-pin').value], ['', '', '']);
  });
});

describe('the list', () => {
  test('each entry: its id, when (local time), by whom ("You" for the current admin)', () => {
    const t = setup();
    const rows = all(t.role('operators-list')).filter((e) => e.getAttribute('data-role') === 'operator-row').map((r) => texts(r).join(''));
    assert.equal(rows[0], `u1Added 20 Nov 2026, 11:00. Added by You.Remove…Reset PIN…`);
    // redesign UI-3: an id over 12 characters is shortened on the page; its full id is the tooltip and is what Copy takes
    const long = all(t.role('operators-list')).find((e) => e.getAttribute('title') === 'u_other_admin');
    assert.equal(long?.textContent, 'u_othe…dmin');
    assert.equal(long?.getAttribute('aria-label'), 'u_other_admin');
    assert.equal(rows[1], `u2Added 20 Nov 2026, 11:30. Added by u_othe…dmin.Remove…Reset PIN…`);
  });

  test('the own entry: no Remove, no Reset PIN, the reason; an id with . : no buttons, the reason', () => {
    const t = setup();
    assert.equal(t.rowButton('remove', 'u_admin') === null, true, 'the own account shows no Remove');
    assert.equal(t.rowButton('reset', 'u_admin') === null, true, 'the own account shows no Reset PIN');
    assert.equal(t.rowButton('remove', 'svc.x') === null, true, 'an unmanageable id shows no Remove');
    assert.equal(t.rowButton('reset', 'svc.x') === null, true, 'an unmanageable id shows no Reset PIN');
    const notes = all(t.role('operators-list')).filter((e) => e.getAttribute('data-role') === 'operator-note').map((e) => e.textContent);
    assert.deepEqual(notes, [OWN_ACCOUNT, CANNOT_MANAGE]);
  });

  test('empty list: "No operators yet."; not loaded: says so; loading: says so and Reload is disabled', () => {
    assert.equal(setup({ list: [] }).text('operators-empty'), 'No operators yet.');
    const t = setup({ list: null });
    assert.equal(t.text('operators-load'), 'The operator list is not loaded. Use Reload operators.');
    t.store.update((s) => withBusy(s, OPERATORS_BUSY, true));
    assert.equal(t.text('operators-load'), 'Loading operators…');
    assert.equal(t.role('operators-reload').disabled, true);
    t.role('operators-reload').dispatch('click');
    assert.equal(t.reloads(), 0, 'a disabled button does nothing');
    t.store.update((s) => withBusy(s, OPERATORS_BUSY, false));
    t.role('operators-reload').dispatch('click');
    assert.equal(t.reloads(), 1);
  });

  test('rows are built again only when the list changes: an unchanged update keeps the same row elements', () => {
    const t = setup();
    const before = t.rowButton('remove', 'u1');
    t.store.update((s) => withBusy(s, 'overview', true));
    assert.equal(t.rowButton('remove', 'u1') === before, true, 'an unchanged update keeps the same row element');
    t.store.update((s) => ({ ...s, operators: { list: [ENTRY('u9')] } }));
    assert.equal(t.rowButton('remove', 'u1') === null, true, 'an entry that left the list shows no Remove');
    assert.ok(t.rowButton('remove', 'u9'));
  });
});

describe('adding', () => {
  test('the typed id (trimmed) and the PIN are handed on; the PIN field is empty before the handler runs; the id emptied once added', async () => {
    const t = setup();
    t.add('  u7  ');
    assert.deepEqual(t.sends, [{ op: 'add', typed: 'u7', pin: PIN, pinFieldThen: '' }]);
    await settle();
    assert.equal(t.field('operator-add-id').value, '');
  });

  test('local mistakes send nothing; the PIN field is emptied anyway; the id stays', () => {
    const t = setup();
    t.add('');
    assert.equal(t.text('operator-add-error'), ID_PROBLEM.empty);
    t.add('a.b');
    assert.equal(t.text('operator-add-error'), ID_PROBLEM.invalid);
    t.add('u7', '');
    assert.equal(t.text('operator-add-error'), 'Enter your PIN to add an operator.');
    t.add('u7', '12ab56');
    assert.equal(t.text('operator-add-error'), 'The PIN must be exactly 6 digits.');
    assert.deepEqual(t.sends, []);
    assert.equal(t.field('operator-add-pin').value, '');
    assert.equal(t.field('operator-add-id').value, 'u7');
  });

  test('a refusal keeps the typed id for review; an unconfirmed outcome keeps it and says so', async () => {
    const t = setup({ outcome: { kind: 'refused' } });
    t.add('u7');
    await settle();
    assert.equal(t.field('operator-add-id').value, 'u7');
    t.answer({ kind: 'uncertain' });
    t.add('u7');
    await settle();
    assert.equal(t.field('operator-add-id').value, 'u7');
    assert.equal(t.text('operators-notice'), 'The last change could not be confirmed. Nothing is sent again by itself: use Reload operators to check.');
    t.answer({ kind: 'matches' });
    t.add('u7');
    await settle();
    assert.equal(t.field('operator-add-id').value, '');
  });

  test('no maxlength on the id field: a pasted id with spaces around it is trimmed, not cut', () => {
    const t = setup();
    assert.equal(t.field('operator-add-id').getAttribute('maxlength'), null);
    assert.equal(t.field('operator-add-pin').getAttribute('type'), 'password');
  });
});

describe('remove and reset: one confirm form, for one entry', () => {
  test('Remove… asks, names the entry; the PIN is handed on with that id; the field empty before the handler runs; closed after', async () => {
    const t = setup();
    t.rowButton('remove', 'u1').dispatch('click');
    assert.equal(t.text('operator-confirm-question'), 'Remove u1? They can no longer use the physical bingo dashboard. Rounds and sales they made stay recorded.');
    assert.equal(t.text('operator-confirm-submit'), 'Remove u1');
    t.confirm();
    assert.deepEqual(t.sends, [{ op: 'remove', userId: 'u1', pin: PIN, pinFieldThen: '' }]);
    await settle();
    assert.equal(t.role('operator-confirm-form') === null, true, 'the confirm form is closed');
  });

  test('Reset PIN… asks; a refusal keeps the form open with its PIN emptied; Keep closes it', async () => {
    const t = setup({ outcome: { kind: 'refused' } });
    t.rowButton('reset', 'u2').dispatch('click');
    assert.equal(t.text('operator-confirm-question'), 'Reset the PIN of u2? They must set a new PIN before their next protected action.');
    assert.equal(t.text('operator-confirm-submit'), 'Reset the PIN of u2');
    t.confirm();
    await settle();
    assert.deepEqual(t.sends.map((s) => [s.op, s.userId]), [['reset', 'u2']]);
    assert.ok(t.role('operator-confirm-form'));
    assert.equal(t.field('operator-confirm-pin').value, '');
    t.role('operator-confirm-keep').dispatch('click');
    assert.equal(t.role('operator-confirm-form') === null, true, 'the confirm form is closed');
  });

  test('an unconfirmed reset closes the form; its notice says not to reset blindly and does not point to Reload operators', async () => {
    const t = setup({ outcome: { kind: 'uncertain' } });
    t.rowButton('reset', 'u1').dispatch('click');
    t.confirm();
    await settle();
    assert.equal(t.role('operator-confirm-form') === null, true, 'the confirm form is closed');
    assert.equal(t.text('operators-notice'), 'The PIN reset of u1 could not be confirmed: it may or may not have been made. Nothing is sent again by itself. Do not send another reset blindly: Reload operators cannot confirm it, as the list shows no PIN status. Check with u1 first: if they have already set a new PIN, another reset would remove it.');
    assert.doesNotMatch(t.text('operators-notice'), /use Reload operators to check/);
    assert.equal(t.reloads(), 0);
  });

  test('an unconfirmed remove closes the form and points to Reload operators', async () => {
    const t = setup({ outcome: { kind: 'uncertain' } });
    t.rowButton('remove', 'u2').dispatch('click');
    t.confirm();
    await settle();
    assert.equal(t.role('operator-confirm-form') === null, true, 'the confirm form is closed');
    assert.equal(t.text('operators-notice'), 'The last change could not be confirmed. Nothing is sent again by itself: use Reload operators to check.');
  });

  test('an empty or malformed PIN sends nothing; the field is emptied anyway', () => {
    const t = setup();
    t.rowButton('remove', 'u1').dispatch('click');
    t.confirm('');
    assert.equal(t.text('operator-confirm-error'), 'Enter your PIN to remove an operator.');
    t.confirm('123');
    assert.equal(t.text('operator-confirm-error'), 'The PIN must be exactly 6 digits.');
    assert.deepEqual(t.sends, []);
    assert.equal(t.field('operator-confirm-pin').value, '');
  });

  test('the entry leaves the list while the form is open: the form closes and its PIN is emptied', () => {
    const t = setup();
    t.rowButton('remove', 'u1').dispatch('click');
    t.field('operator-confirm-pin').value = PIN;
    t.store.update((s) => ({ ...s, operators: { list: [ENTRY('u2')] } }));
    assert.equal(t.role('operator-confirm-form') === null, true, 'the confirm form is closed');
    assert.equal(t.field('operator-confirm-pin').value, '');
  });

  test('opening another entry rebinds the one form and empties its PIN', () => {
    const t = setup();
    t.rowButton('remove', 'u1').dispatch('click');
    t.field('operator-confirm-pin').value = PIN;
    t.rowButton('reset', 'u2').dispatch('click');
    assert.equal(t.field('operator-confirm-pin').value, '');
    t.confirm();
    assert.deepEqual(t.sends.map((s) => [s.op, s.userId]), [['reset', 'u2']]);
  });
});

describe('while a change runs, and clear()', () => {
  test('every change control is disabled and checks it again; nothing is handed on', () => {
    const t = setup();
    t.rowButton('remove', 'u1').dispatch('click');
    t.store.update((s) => withBusy(s, OPERATOR_BUSY, true));
    for (const r of ['operator-add-id', 'operator-add-pin', 'operator-add-submit', 'operator-confirm-pin', 'operator-confirm-submit', 'operator-confirm-keep']) assert.equal(t.field(r).disabled, true, r);
    assert.equal(t.rowButton('remove', 'u2').disabled, true);
    assert.equal(t.text('operator-add-submit'), 'Working…');
    t.add('u7');
    t.confirm();
    t.rowButton('reset', 'u2').dispatch('click');
    t.role('operator-confirm-keep').dispatch('click');
    assert.deepEqual(t.sends, []);
    assert.equal(t.text('operator-confirm-question'), 'Remove u1? They can no longer use the physical bingo dashboard. Rounds and sales they made stay recorded.', 'still the form for u1');
  });

  test('clear() closes the form and empties every field and the notice; another session does the same on its next update', async () => {
    const t = setup({ outcome: { kind: 'uncertain' } });
    t.add('u7');
    await settle();
    t.field('operator-add-id').value = 'u8';
    t.field('operator-add-pin').value = PIN;
    t.rowButton('remove', 'u1').dispatch('click');
    t.field('operator-confirm-pin').value = PIN;
    t.sec.clear();
    t.sec.update(t.store.get());
    assert.deepEqual([t.field('operator-add-id').value, t.field('operator-add-pin').value, t.field('operator-confirm-pin').value, t.text('operators-notice')], ['', '', '', '']);
    assert.equal(t.role('operator-confirm-form') === null, true, 'the confirm form is closed');
    t.field('operator-add-id').value = 'u9';
    t.field('operator-add-pin').value = PIN;
    t.store.set({ sessionInfo: { ...ADMIN } });
    assert.deepEqual([t.field('operator-add-id').value, t.field('operator-add-pin').value], ['', '']);
  });

  test('nothing typed is shown as text, and no PIN anywhere in the page', () => {
    const t = setup();
    t.field('operator-add-pin').value = PIN;
    t.rowButton('remove', 'u1').dispatch('click');
    t.field('operator-confirm-pin').value = PIN;
    assert.equal(texts(t.sec.element).join(' ').includes(PIN), false);
    assert.equal(all(t.sec.element).filter((e) => e.getAttribute('type') === 'password').length, 2);
  });
});
