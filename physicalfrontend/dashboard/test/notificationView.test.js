// Redesign UI-2: the bell and its history panel (notificationView.js) on the fake DOM. The bell is named by its unread count and
// says with aria-expanded whether the panel is open; the badge is hidden at zero. The panel: an empty state; records newest first,
// each with its type in words, its own icon shape and the Addis Ababa time; Clear all; Close. Keyboard: Escape on the bell or in
// the panel closes it and focus returns to the bell; Clear all leaves focus inside the panel. Messages are text, never markup.
// The bell names the panel by aria-controls; a click outside both closes it without moving focus (owner decision 4).
import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { createNotificationCenter } from '../notifications.js';
import { PANEL_ID, TYPE_LABEL, bellLabel, buildNotificationBell } from '../notificationView.js';
import { all, byRole, fakeDocument } from './fakeDom.js';

const T0 = Date.UTC(2026, 11, 3, 7, 59, 30); // 03 Dec 2026, 10:59 in Addis Ababa

function setup() {
  const { doc } = fakeDocument();
  const center = createNotificationCenter({ now: () => T0 });
  const view = buildNotificationBell(doc, { center });
  center.subscribe(() => view.update()); // as dashboard.js wires it
  doc.body.appendChild(view.element);
  const role = (r) => byRole(view.element, r);
  return { doc, center, view, role, bell: role('notice-bell'), panel: role('notice-panel') };
}

describe('notification bell', () => {
  test('named by its unread count; aria-expanded false; a badge only when something is unread; 9+ past nine', () => {
    const { center, bell, role, panel } = setup();
    assert.equal(bell.tagName, 'BUTTON');
    assert.equal(bell.getAttribute('type'), 'button');
    assert.equal(bell.getAttribute('aria-label'), 'Notifications, none unread');
    assert.equal(bell.getAttribute('aria-expanded'), 'false');
    assert.equal(role('notice-unread').textContent, '');
    assert.equal(role('notice-unread').getAttribute('aria-hidden'), 'true', 'the label says the count; the badge is visual');
    assert.equal(panel.hidden, true);
    center.record('error', 'Overview: boom');
    center.record('success', 'Sold.');
    assert.equal(bell.getAttribute('aria-label'), 'Notifications, 2 unread');
    assert.equal(role('notice-unread').textContent, '2');
    for (let i = 0; i < 10; i += 1) center.record('info', `m${i}`);
    assert.equal(role('notice-unread').textContent, '9+');
    assert.equal(bellLabel(12), 'Notifications, 12 unread');
  });

  test('the bell opens and closes the panel; opening reads everything', () => {
    const { center, bell, panel, role } = setup();
    center.record('warning', 'Careful.');
    bell.dispatch('click');
    assert.equal(panel.hidden, false);
    assert.equal(bell.getAttribute('aria-expanded'), 'true');
    assert.equal(center.unread(), 0);
    assert.equal(bell.getAttribute('aria-label'), 'Notifications, none unread');
    assert.equal(role('notice-unread').textContent, '');
    bell.dispatch('click');
    assert.equal(panel.hidden, true);
    assert.equal(bell.getAttribute('aria-expanded'), 'false');
  });

  test('empty history: a short empty state and Clear all unavailable', () => {
    const { bell, role } = setup();
    bell.dispatch('click');
    assert.match(role('notice-empty').textContent, /^No notifications yet\./);
    assert.equal(role('notice-clear').disabled, true);
    assert.equal(role('notice-count').textContent, '');
  });

  test('records newest first: the type in words, an icon of its own shape, the message, the time in Addis Ababa', () => {
    const { center, bell, role } = setup();
    center.record('success', 'Sold cartela 7.');
    center.record('error', 'Overview: boom');
    center.record('warning', 'Careful.');
    center.record('info', 'Signed out.');
    bell.dispatch('click');
    const items = all(role('notice-list')).filter((e) => e.getAttribute('data-role') === 'notice-item');
    assert.deepEqual(items.map((e) => e.getAttribute('data-kind')), ['info', 'warning', 'error', 'success']);
    assert.deepEqual(items.map((e) => e.textContent), [
      'Information — 03 Dec 2026, 10:59Signed out.',
      'Warning — 03 Dec 2026, 10:59Careful.',
      'Error — 03 Dec 2026, 10:59Overview: boom',
      'Success — 03 Dec 2026, 10:59Sold cartela 7.',
    ]);
    const shapes = items.map((e) => all(e).filter((n) => n.tagName === 'PATH').map((p) => p.getAttribute('d')).join('|'));
    assert.equal(new Set(shapes).size, 4, 'each type has its own icon shape: colour is never the only sign');
    for (const e of items) assert.equal(all(e).find((n) => n.tagName === 'SVG').getAttribute('aria-hidden'), 'true');
    assert.equal(role('notice-count').textContent, '4 of the last 50 in this browser tab, newest first.');
    assert.deepEqual(Object.keys(TYPE_LABEL).sort(), ['error', 'info', 'success', 'warning']);
  });

  test('Clear all empties the history; focus stays in the panel, on Close', () => {
    const { doc, center, bell, role } = setup();
    center.record('info', 'a');
    bell.dispatch('click');
    role('notice-clear').focus();
    role('notice-clear').dispatch('click');
    assert.equal(center.list().length, 0);
    assert.ok(role('notice-empty'));
    assert.equal(doc.activeElement, role('notice-close'));
  });

  test('keyboard: Escape on the bell or inside the panel closes it and returns focus to the bell; Close does the same', () => {
    const { doc, bell, panel, role } = setup();
    bell.focus();
    bell.dispatch('click');
    const e1 = bell.dispatch('keydown', { key: 'Escape' });
    assert.equal(panel.hidden, true);
    assert.equal(e1.defaultPrevented, true);
    assert.equal(doc.activeElement, bell);
    bell.dispatch('click');
    role('notice-clear').focus();
    panel.dispatch('keydown', { key: 'Escape' });
    assert.equal(panel.hidden, true);
    assert.equal(doc.activeElement, bell);
    bell.dispatch('click');
    role('notice-close').focus();
    role('notice-close').dispatch('click');
    assert.equal(panel.hidden, true);
    assert.equal(doc.activeElement, bell);
    const other = panel.dispatch('keydown', { key: 'Enter' });
    assert.equal(other.defaultPrevented, false, 'other keys are left alone');
    const closed = bell.dispatch('keydown', { key: 'Escape' });
    assert.equal(closed.defaultPrevented, false, 'Escape on a closed panel does nothing');
  });

  test('every control is a real button with words for screen readers; the panel is labelled; the order is bell, then the panel', () => {
    const { view, role } = setup();
    for (const r of ['notice-bell', 'notice-close']) assert.ok(role(r).getAttribute('aria-label'), r);
    assert.equal(role('notice-clear').textContent, 'Clear all');
    for (const b of all(view.element).filter((e) => e.tagName === 'BUTTON')) assert.equal(b.getAttribute('type'), 'button');
    assert.equal(role('notice-panel').getAttribute('aria-label'), 'Notification history');
    assert.deepEqual(view.element.childNodes.map((n) => n.getAttribute('data-role')), ['notice-bell', 'notice-panel']);
  });

  test('aria-controls: the bell names the panel by its id', () => {
    const { doc, bell, panel } = setup();
    assert.equal(bell.getAttribute('aria-controls'), PANEL_ID);
    assert.equal(panel.getAttribute('id'), PANEL_ID);
    assert.equal(doc.getElementById(bell.getAttribute('aria-controls')), panel);
  });

  test('a click outside the bell and the panel closes it, focus untouched; a click inside or on the bell does not', () => {
    const { doc, center, bell, panel, role } = setup();
    const elsewhere = doc.body.appendChild(doc.createElement('button'));
    const click = (target) => { for (const f of doc.listeners.click ?? []) f({ type: 'click', target }); };
    center.record('info', 'a');
    bell.dispatch('click');
    click(bell); // the same click reaches the document after the bell opened the panel
    assert.equal(panel.hidden, false);
    click(role('notice-count'));
    click(byRole(panel, 'notice-item'));
    assert.equal(panel.hidden, false, 'inside the panel');
    elsewhere.focus();
    click(elsewhere);
    assert.equal(panel.hidden, true);
    assert.equal(bell.getAttribute('aria-expanded'), 'false');
    assert.equal(doc.activeElement, elsewhere, 'focus stays where the click put it');
    click(elsewhere);
    assert.equal(panel.hidden, true, 'nothing happens while closed');
    click(null);
    bell.focus();
    bell.dispatch('click');
    bell.dispatch('keydown', { key: 'Escape' });
    assert.equal(panel.hidden, true, 'Escape still closes');
    assert.equal(doc.activeElement, bell);
  });

  test('a message is text, never markup', () => {
    const { center, bell, role } = setup();
    const HOSTILE = '<img src=x onerror=alert(1)><script>x</script>';
    center.record('error', HOSTILE);
    bell.dispatch('click');
    const item = byRole(role('notice-list'), 'notice-item');
    assert.ok(item.textContent.endsWith(HOSTILE));
    assert.equal(all(item).some((e) => e.tagName === 'IMG' || e.tagName === 'SCRIPT'), false);
  });

  test('close() shuts the panel without moving focus (a sign-out)', () => {
    const { doc, view, bell, panel } = setup();
    bell.dispatch('click');
    doc.activeElement = null;
    view.close();
    assert.equal(panel.hidden, true);
    assert.equal(doc.activeElement, null);
  });
});
