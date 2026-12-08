// @ts-check
// The notification bell and its history panel (redesign UI-2), in the header's activity place (shellView.js). Built once.
//   bell     a button named by its unread count ("Notifications, 2 unread"); aria-expanded says whether the panel is open. The
//            visible count is a small badge, hidden at zero.
//   panel    a disclosure right after the bell, so Tab reaches it next: a heading, Clear all, Close, then the history newest first
//            (notifications.js), each record with its type in words and an icon, the message and the time in Addis Ababa. An empty
//            history says so. Escape, Close or the bell close it and focus returns to the bell. Opening it reads everything.
//            The bell names the panel with aria-controls; a click anywhere outside the bell and the panel closes it too, without
//            moving focus (owner decision 4).
// Text only (dom.js): a message is always a text node. Nothing here sends a request or stores anything.

import { el, setChildren } from './dom.js';
import { emptyState } from './components.js';
import { icon } from './icons.js';
import { HISTORY_LIMIT, formatNoticeTime } from './notifications.js';

export const PANEL_ID = 'notice-panel';

/** @type {Readonly<Record<string, string>>} */
export const TYPE_LABEL = Object.freeze({ success: 'Success', error: 'Error', warning: 'Warning', info: 'Information' });

/** @param {number} n */
export function bellLabel(n) {
  return n === 0 ? 'Notifications, none unread' : `Notifications, ${n} unread`;
}

/** @param {number} n */
const badgeText = (n) => (n === 0 ? '' : n > 9 ? '9+' : String(n));

/** @param {string} type */
const iconName = (type) => /** @type {'success' | 'error' | 'warning' | 'info'} */ (type in TYPE_LABEL ? type : 'info');

/**
 * @param {Document} doc
 * @param {{ center: import('./notifications.js').NotificationCenter }} opts
 */
export function buildNotificationBell(doc, opts) {
  const { center } = opts;
  const badge = el(doc, 'span', { attrs: { class: 'bell-badge', 'data-role': 'notice-unread', 'aria-hidden': 'true' } });
  const bell = el(doc, 'button', {
    attrs: { type: 'button', class: 'ghost icon-button bell', 'data-role': 'notice-bell', 'aria-controls': PANEL_ID, 'aria-expanded': 'false', 'aria-label': bellLabel(0) },
    on: { click: () => setOpen(!center.isOpen()), keydown: (e) => escape(e) },
  }, icon(doc, 'bell'), badge);
  const count = el(doc, 'p', { attrs: { class: 'notice-count muted', 'data-role': 'notice-count' } });
  const clearAll = el(doc, 'button', { attrs: { type: 'button', class: 'secondary small', 'data-role': 'notice-clear' }, on: { click: () => clear() } }, 'Clear all');
  const close = el(doc, 'button', {
    attrs: { type: 'button', class: 'ghost icon-button', 'data-role': 'notice-close', 'aria-label': 'Close notifications' },
    on: { click: () => setOpen(false, true) },
  }, icon(doc, 'close'));
  const list = el(doc, 'div', { attrs: { class: 'notice-list', 'data-role': 'notice-list' } });
  const panel = el(doc, 'section', {
    attrs: { id: PANEL_ID, class: 'notice-panel', 'data-role': 'notice-panel', 'aria-label': 'Notification history' },
    on: { keydown: (e) => escape(e) },
  },
  el(doc, 'div', { attrs: { class: 'notice-panel-head' } }, el(doc, 'h2', { attrs: { class: 'notice-title' } }, 'Notifications'), clearAll, close),
  count,
  list);
  panel.hidden = true;
  const element = el(doc, 'div', { attrs: { class: 'notice-center', 'data-role': 'notice-center' } }, bell, panel);
  /** @type {readonly import('./notifications.js').NoticeRecord[] | null} */ let shown = null;

  /** @param {boolean} on @param {boolean} [refocus] */
  function setOpen(on, refocus = false) {
    center.setOpen(on); // the center tells its subscribers; the dashboard renders, which calls update()
    update();
    if (!on && refocus) bell.focus();
  }
  function clear() {
    center.clear();
    update();
    close.focus(); // Clear all is now unavailable: focus stays in the panel
  }
  /** A click outside the bell and the panel closes it; focus stays where the click put it. @param {Event} e */
  function outside(e) {
    if (!center.isOpen()) return;
    for (let n = /** @type {Node | null} */ (e.target ?? null); n !== null; n = n.parentNode) if (n === element) return;
    setOpen(false);
  }
  doc.addEventListener('click', outside);
  /** @param {Event} e */
  function escape(e) {
    if (/** @type {KeyboardEvent} */ (e).key !== 'Escape' || !center.isOpen()) return;
    e.preventDefault();
    setOpen(false, true);
  }

  function update() {
    const n = center.unread();
    const open = center.isOpen();
    bell.setAttribute('aria-label', bellLabel(n));
    bell.setAttribute('aria-expanded', open ? 'true' : 'false');
    badge.textContent = badgeText(n);
    panel.hidden = !open;
    const items = center.list();
    /** @type {HTMLButtonElement} */ (clearAll).disabled = items.length === 0;
    if (items === shown) return; // the same history: the list is left as it is
    shown = items;
    count.textContent = items.length === 0 ? '' : `${items.length} of the last ${HISTORY_LIMIT} in this browser tab, newest first.`;
    if (items.length === 0) {
      setChildren(doc, list, emptyState(doc, 'notice-empty', 'No notifications yet. They appear here as the dashboard reports what happens.')); // redesign UI-3
      return;
    }
    setChildren(doc, list, el(doc, 'ul', { attrs: { class: 'notice-items' } }, items.map((r) => el(doc, 'li', { attrs: { class: 'notice-item', 'data-kind': r.type, 'data-role': 'notice-item' } },
      icon(doc, iconName(r.type), 'icon notice-icon'),
      el(doc, 'div', { attrs: { class: 'notice-body' } },
        el(doc, 'p', { attrs: { class: 'notice-meta' } }, el(doc, 'span', { attrs: { class: 'notice-type' } }, TYPE_LABEL[r.type] ?? 'Information'), ' — ', el(doc, 'span', { attrs: { class: 'notice-time' } }, formatNoticeTime(r.time))),
        el(doc, 'p', { attrs: { class: 'notice-text' } }, r.message))))));
  }

  update();
  return {
    element,
    update,
    /** Closes the panel without moving focus (a sign-out). */
    close: () => {
      if (center.isOpen()) setOpen(false);
    },
    focusBell: () => bell.focus(),
  };
}
