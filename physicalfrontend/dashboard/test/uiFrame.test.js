// Redesign UI-1: the page frame on the fake DOM. Icons (dom.js svgIcon, icons.js): an <svg> of <path> elements only, fixed
// attributes, hidden from assistive technology; anything else is refused. The header (shellView.js): the brand, a role badge and
// the account id (the whole id in a tooltip), the live-update chip and the TV window chip, which names the window state only and
// never says the TV is connected; the activity slot stays empty until the notification stage.
import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { svgIcon } from '../dom.js';
import { ICONS, icon } from '../icons.js';
import { createShell, tvWindowShort } from '../shellView.js';
import { tvWindowLabel } from '../tvControl.js';
import { initialState } from '../store.js';
import { all, byRole, fakeDocument } from './fakeDom.js';

const SIGNED_IN = (o = {}) => ({ ...initialState(), sessionStatus: 'signed_in', sessionInfo: { userId: 'localmainadmin0000000001', isMainAdmin: true, role: 'main_admin', actions: [], pinSet: true }, ...o });

describe('icons', () => {
  test('every icon: one svg of paths, the fixed attributes, decorative', () => {
    const { doc } = fakeDocument();
    assert.deepEqual(Object.keys(ICONS).sort(), ['account', 'bell', 'brand', 'cartelas', 'close', 'copy', 'empty', 'error', 'info', 'logout', 'money', 'overview', 'retry', 'round', 'sales', 'settings', 'subscriptions', 'success', 'tv', 'warning'] /* UI-2: the notification types and close; UI-3: copy, empty, retry; P5-H: money */);
    for (const name of Object.keys(ICONS)) {
      const svg = icon(doc, name, 'icon x-y');
      assert.equal(svg.tagName, 'SVG', name);
      assert.deepEqual(['viewBox', 'fill', 'stroke', 'aria-hidden', 'focusable', 'class'].map((a) => svg.getAttribute(a)), ['0 0 24 24', 'none', 'currentColor', 'true', 'false', 'icon x-y'], name);
      assert.equal(svg.childNodes.length, ICONS[name].length, name);
      assert.ok(svg.childNodes.every((p) => p.tagName === 'PATH' && p.attributes.size === 1 && p.getAttribute('d') !== null), `${name}: paths with d only`);
      assert.equal(svg.textContent, '', `${name}: no text`);
    }
  });

  test('anything but path commands and numbers, an odd class, or no path is refused', () => {
    const { doc } = fakeDocument();
    for (const d of ['M0 0 url(x)', 'M0 0"/><script>', 'javascript:1', '', 'M0 0 <', 'M'.repeat(601)]) {
      assert.throws(() => svgIcon(doc, [d]), RangeError, JSON.stringify(d.slice(0, 20)));
    }
    for (const cls of ['', 'Icon', 'a"b', 'a;b', 'x'.repeat(62)]) assert.throws(() => svgIcon(doc, ['M0 0h1'], cls), RangeError, cls);
    assert.throws(() => svgIcon(doc, []), RangeError);
    assert.throws(() => svgIcon(doc, Array(13).fill('M0 0h1')), RangeError);
  });
});

describe('the header', () => {
  test('the brand; signed in: a role badge and the account id with the whole id as its tooltip; the words read "Main admin <id>"', () => {
    const { doc } = fakeDocument();
    const shell = createShell(doc, { onLogout() {}, onOpenTv() {} });
    shell.update(initialState());
    assert.match(shell.element.textContent, /^Ethio Bingo Physical/);
    assert.equal(byRole(shell.element, 'who').textContent, '');
    assert.equal(byRole(shell.element, 'header-controls').getAttribute('data-state'), 'signed-out');
    shell.update(SIGNED_IN());
    assert.equal(byRole(shell.element, 'who').textContent, 'Main admin localmainadmin0000000001');
    assert.equal(byRole(shell.element, 'who-role').getAttribute('data-kind'), 'main-admin');
    assert.equal(byRole(shell.element, 'who-id').getAttribute('title'), 'localmainadmin0000000001');
    shell.update(SIGNED_IN({ sessionInfo: { userId: 'u_op', isMainAdmin: false, role: 'operator', actions: [], pinSet: true } }));
    assert.equal(byRole(shell.element, 'who').textContent, 'Operator u_op');
    assert.equal(byRole(shell.element, 'who-role').getAttribute('data-kind'), 'operator');
    shell.update(SIGNED_IN({ sessionInfo: null }));
    assert.equal(byRole(shell.element, 'who').textContent, 'Signed in');
    assert.equal(byRole(shell.element, 'activity-slot').childNodes.length, 0, 'the bell comes with the notification stage');
    assert.equal(all(shell.element).some((e) => e.getAttribute('type') === 'password'), false);
  });

  test('the TV window chip: not opened, open, closed or blocked, with the full words as its tooltip; never "connected"', () => {
    const { doc } = fakeDocument();
    const shell = createShell(doc, { onLogout() {}, onOpenTv() {} });
    const seen = {};
    for (const state of ['not_opened', 'open', 'closed', 'blocked']) {
      shell.update(SIGNED_IN({ tvWindow: state }));
      const chip = byRole(shell.element, 'tv-status');
      seen[state] = chip.textContent;
      assert.equal(chip.textContent, tvWindowShort(state));
      assert.equal(chip.getAttribute('title'), tvWindowLabel(state));
      assert.equal(chip.getAttribute('data-state'), state);
      assert.doesNotMatch(chip.textContent, /connected/i, state);
    }
    assert.deepEqual(seen, { not_opened: 'TV window: not opened', open: 'TV window: open', closed: 'TV window: closed', blocked: 'TV window: blocked — allow pop-ups' });
  });

  test('the live-update chip says its state in words and carries it as data-state; Open TV and Log out keep their words', () => {
    const { doc } = fakeDocument();
    const opened = [];
    const shell = createShell(doc, { onLogout() {}, onOpenTv: () => opened.push(1) });
    shell.update(SIGNED_IN({ connection: 'live' }));
    assert.deepEqual([byRole(shell.element, 'connection').textContent, byRole(shell.element, 'connection').getAttribute('data-state')], ['Live updates: connected', 'live']);
    shell.update(SIGNED_IN({ connection: 'reconnecting' }));
    assert.equal(byRole(shell.element, 'connection').getAttribute('data-state'), 'reconnecting');
    shell.update(initialState());
    assert.equal(byRole(shell.element, 'connection').getAttribute('data-state'), 'signed-out');
    shell.update(SIGNED_IN());
    assert.deepEqual([byRole(shell.element, 'open-tv').textContent, byRole(shell.element, 'logout').textContent], ['Open TV', 'Log out']);
    byRole(shell.element, 'open-tv').dispatch('click');
    assert.deepEqual(opened, [1]);
  });
});
