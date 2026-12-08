// Stage S3d-1: the dashboard tabs (navView.js) on the fake DOM. Cartelas added in S3d-2a, Sales in S3d-2b, Account in S3e-1,
// Settings in S3e-2, Subscriptions with the operator subscriptions. Redesign UI-1: a sidebar; the current tab carries
// aria-current="page" (no "(current tab)" text), stays focusable, and each tab shows a decorative icon next to its label.
import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { TABS, TAB_IDS, buildNav } from '../navView.js';
import { all, byRole, fakeDocument } from './fakeDom.js';

describe('dashboard tabs', () => {
  test('Overview, Round, Cartelas, Sales, Settings, Money (P5-H), Subscriptions and Account; the current one carries aria-current="page", the others "false"; none is disabled', () => {
    const { doc } = fakeDocument();
    const nav = buildNav(doc, () => undefined);
    assert.deepEqual([...TAB_IDS], ['overview', 'round', 'cartelas', 'sales', 'settings', 'money', 'subscriptions', 'account']);
    assert.deepEqual(TABS.map((t) => t.label), ['Overview', 'Round', 'Cartelas', 'Sales', 'Settings', 'Money', 'Subscriptions', 'Account']);
    assert.equal(nav.element.tagName, 'NAV');
    assert.equal(nav.element.getAttribute('aria-label'), 'Dashboard sections');
    for (const current of TAB_IDS) {
      nav.update(current);
      for (const t of TABS) {
        const b = byRole(nav.element, `tab-${t.id}`);
        assert.equal(b.textContent, t.label, 'the label only: no "(current tab)"');
        assert.equal(b.getAttribute('aria-current'), t.id === current ? 'page' : 'false', `${current}: ${t.id}`);
        assert.equal(b.disabled, false, 'the current tab stays focusable');
      }
    }
  });

  test('each tab has one decorative icon: an svg hidden from assistive technology, made of paths only', () => {
    const { doc } = fakeDocument();
    const nav = buildNav(doc, () => undefined);
    for (const t of TABS) {
      const b = byRole(nav.element, `tab-${t.id}`);
      const svgs = all(b).filter((e) => e.tagName === 'SVG');
      assert.equal(svgs.length, 1, t.id);
      assert.equal(svgs[0].getAttribute('aria-hidden'), 'true');
      assert.equal(svgs[0].getAttribute('focusable'), 'false');
      assert.ok(all(svgs[0]).length > 0 && all(svgs[0]).every((e) => e.tagName === 'PATH'), `${t.id}: paths only`);
    }
  });

  test('a click selects another tab; a click on the current tab does nothing', () => {
    const { doc } = fakeDocument();
    const picked = [];
    const nav = buildNav(doc, (id) => picked.push(id));
    nav.update('overview');
    byRole(nav.element, 'tab-overview').dispatch('click');
    byRole(nav.element, 'tab-round').dispatch('click');
    assert.deepEqual(picked, ['round']);
    nav.update('round');
    byRole(nav.element, 'tab-round').dispatch('click');
    byRole(nav.element, 'tab-overview').dispatch('click');
    assert.deepEqual(picked, ['round', 'overview']);
    byRole(nav.element, 'tab-cartelas').dispatch('click');
    assert.deepEqual(picked, ['round', 'overview', 'cartelas']);
    byRole(nav.element, 'tab-sales').dispatch('click');
    assert.deepEqual(picked, ['round', 'overview', 'cartelas', 'sales']);
    byRole(nav.element, 'tab-settings').dispatch('click');
    assert.deepEqual(picked, ['round', 'overview', 'cartelas', 'sales', 'settings']);
    byRole(nav.element, 'tab-subscriptions').dispatch('click');
    assert.deepEqual(picked, ['round', 'overview', 'cartelas', 'sales', 'settings', 'subscriptions']);
    byRole(nav.element, 'tab-account').dispatch('click');
    assert.deepEqual(picked, ['round', 'overview', 'cartelas', 'sales', 'settings', 'subscriptions', 'account']);
  });
});
