// @ts-check
// The dashboard tabs (Stage S3d-1; Cartelas added in S3d-2a, Sales in S3d-2b, Account in S3e-1, Settings in S3e-2, Subscriptions
// for the main admin's operator subscriptions; Money in P5-H for payouts, refunds and closing won rounds). Redesign UI-1: a sidebar of buttons, each with its icon and label; the current
// one carries aria-current="page" (and the gold marker in dashboard.css), stays focusable, and a click on it does nothing. The
// current tab lives in memory only: never in the URL or browser storage. Text only.

import { el } from './dom.js';
import { icon } from './icons.js';

export const TABS = Object.freeze([
  Object.freeze({ id: 'overview', label: 'Overview' }),
  Object.freeze({ id: 'round', label: 'Round' }),
  Object.freeze({ id: 'cartelas', label: 'Cartelas' }),
  Object.freeze({ id: 'sales', label: 'Sales' }),
  Object.freeze({ id: 'settings', label: 'Settings' }),
  Object.freeze({ id: 'money', label: 'Money' }), // P5-H
  Object.freeze({ id: 'subscriptions', label: 'Subscriptions' }),
  Object.freeze({ id: 'account', label: 'Account' }),
]);
/** @type {readonly string[]} */
export const TAB_IDS = Object.freeze(TABS.map((t) => t.id));

/**
 * @param {Document} doc
 * @param {(id: string) => void} onSelect
 * @returns {{ element: HTMLElement, update: (current: string) => void }}
 */
export function buildNav(doc, onSelect) {
  const tabs = TABS.map((t) => {
    const button = /** @type {HTMLButtonElement} */ (el(doc, 'button', {
      attrs: { type: 'button', class: 'nav-item', 'aria-current': 'false', 'data-role': `tab-${t.id}` },
    }, icon(doc, /** @type {import('./icons.js').IconName} */ (t.id), 'icon nav-icon'), el(doc, 'span', { attrs: { class: 'nav-label' } }, t.label)));
    button.addEventListener('click', () => {
      if (button.getAttribute('aria-current') !== 'page') onSelect(t.id);
    });
    return { t, button };
  });
  const element = el(doc, 'nav', { attrs: { class: 'sidebar', 'aria-label': 'Dashboard sections', 'data-role': 'tabs' } }, tabs.map((x) => x.button));
  return {
    element,
    update(current) {
      for (const { t, button } of tabs) button.setAttribute('aria-current', t.id === current ? 'page' : 'false');
    },
  };
}
