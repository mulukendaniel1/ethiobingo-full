// @ts-check
// The page frame (Stage S3b; redesign UI-1, UI-2): one compact header (brand; who is signed in: role badge and account id;
// live-update status; TV window status; Open TV; the notification bell, notificationView.js; Log out), the message area, the
// main slot the dashboard fills (sidebar and tab), and the TV setup help. Text only (dom.js); icons are decorative (icons.js).
// Messages (UI-2): each one a toast with its type's icon and a close button, in the same place as before (role status, polite);
// the store keeps the newest three. Toasts are kept by id, so an update that adds or closes one leaves the others in place.
// Live updates: the status comes from the operator event stream (S3c).
// TV: only the state of the browser window this page opened (tvControl.js): not opened, open, closed or blocked. It never claims
// the TV is connected; the full explanation is the chip's tooltip.

import { el, setChildren } from './dom.js';
import { icon } from './icons.js';
import { tvWindowLabel } from './tvControl.js';

/** @param {string} connection @param {boolean} signedIn */
export function connectionLabel(connection, signedIn) {
  if (!signedIn) return 'Live updates: not signed in';
  if (connection === 'live') return 'Live updates: connected';
  if (connection === 'connecting') return 'Live updates: connecting…';
  if (connection === 'reconnecting') return 'Live updates: reconnecting…';
  return 'Live updates: not connected. Use Refresh.';
}

/** @param {unknown} role */
export function roleLabel(role) {
  if (role === 'main_admin') return 'Main admin';
  if (role === 'operator') return 'Operator';
  return 'Unknown role';
}

/** The TV window state in a few words, for the header chip. @param {unknown} state */
export function tvWindowShort(state) {
  if (state === 'open') return 'TV window: open';
  if (state === 'closed') return 'TV window: closed';
  if (state === 'blocked') return 'TV window: blocked — allow pop-ups';
  return 'TV window: not opened';
}

export const TV_HELP = Object.freeze([
  'Connect the TV to this laptop with HDMI or VGA.',
  'Set the displays to Extend (Windows: press Win+P, then choose Extend). Do not use Duplicate.',
  'Press Open TV. A second browser window opens with the TV page.',
  'Drag that window onto the TV screen.',
  'Click once inside the TV window and press F (or the Full screen button). The click also allows the number sounds.',
  'The TV uses this dashboard sign-in. It has no login of its own and shows no player, PIN or money details.',
]);

/**
 * One notification (redesign UI-2): the type as an icon of its own shape, the message as text, and a close button named in words.
 * The button and icon hold no text, so the message area reads exactly the messages.
 * Redesign UI-3: the section it came from is named before the message, and a failed load offers Retry (the same load again).
 * @param {Document} doc @param {import('./store.js').Message} m @param {(id: number, button: HTMLElement) => void} onClose
 * @param {(id: number) => void} [onRetry]
 * @returns {{ node: HTMLElement, close: HTMLElement }}
 */
function toast(doc, m, onClose, onRetry) {
  const kind = m.kind === 'success' || m.kind === 'error' || m.kind === 'warning' ? m.kind : 'info';
  const close = el(doc, 'button', { attrs: { type: 'button', class: 'ghost icon-button toast-close', 'data-role': 'toast-close', 'aria-label': 'Dismiss notification' } }, icon(doc, 'close'));
  close.addEventListener('click', () => onClose(m.id, close));
  const node = el(doc, 'div', { attrs: { class: `message toast ${kind}`, 'data-kind': kind, 'data-role': 'toast' } },
    icon(doc, kind, 'icon toast-icon'),
    el(doc, 'div', { attrs: { class: 'toast-body' } },
      m.section && !m.text.startsWith(`${m.section}:`) ? el(doc, 'p', { attrs: { class: 'toast-section', 'data-role': 'toast-section' } }, m.section) : null, // named once
      el(doc, 'p', { attrs: { class: 'toast-text', 'data-role': 'toast-text' } }, m.text),
      m.retry === true && onRetry ? el(doc, 'button', {
        attrs: { type: 'button', class: 'secondary small toast-retry', 'data-role': 'toast-retry' },
        on: { click: () => onRetry(m.id) },
      }, icon(doc, 'retry'), 'Retry') : null),
    close);
  return { node, close };
}

/**
 * @param {Document} doc
 * @param {{
 *   onLogout: () => void,
 *   onOpenTv: () => void,
 *   onDismiss?: (id: number) => void,
 *   onRetry?: (id: number) => void,
 *   activity?: { element: HTMLElement, update: () => void, close: () => void, focusBell: () => void },
 * }} opts
 */
export function createShell(doc, opts) {
  const roleBadge = el(doc, 'span', { attrs: { class: 'badge role-badge', 'data-role': 'who-role' } });
  const userId = el(doc, 'span', { attrs: { class: 'who-id', 'data-role': 'who-id' } });
  const who = el(doc, 'span', { attrs: { class: 'who', 'data-role': 'who' } });
  const connection = el(doc, 'span', { attrs: { class: 'chip status', 'data-role': 'connection', 'aria-live': 'polite' } });
  const tvText = el(doc, 'span', { attrs: { class: 'chip-text' } });
  const tvStatus = el(doc, 'span', { attrs: { class: 'chip status tv-chip', 'data-role': 'tv-status', 'aria-live': 'polite' } }, icon(doc, 'tv', 'icon chip-icon'), tvText);
  const openTv = el(doc, 'button', { attrs: { type: 'button', class: 'secondary with-icon', 'data-role': 'open-tv' }, on: { click: () => opts.onOpenTv() } },
    icon(doc, 'tv'), el(doc, 'span', {}, 'Open TV'));
  const logout = el(doc, 'button', { attrs: { type: 'button', class: 'ghost with-icon', 'data-role': 'logout' }, on: { click: () => opts.onLogout() } },
    icon(doc, 'logout'), el(doc, 'span', {}, 'Log out'));
  const activitySlot = el(doc, 'span', { attrs: { class: 'activity-slot', 'data-role': 'activity-slot' } }, opts.activity?.element ?? null); // the bell (UI-2)
  const controls = el(doc, 'div', { attrs: { class: 'header-controls', 'data-role': 'header-controls' } },
    el(doc, 'div', { attrs: { class: 'header-status' } }, connection, tvStatus),
    el(doc, 'div', { attrs: { class: 'header-actions' } }, who, openTv, activitySlot, logout));
  const brand = el(doc, 'span', { attrs: { class: 'brand' } }, icon(doc, 'brand', 'icon brand-mark'), el(doc, 'span', { attrs: { class: 'brand-name' } }, 'Ethio Bingo Physical'));
  const header = el(doc, 'header', { attrs: { class: 'top' } }, brand, controls);
  const messages = el(doc, 'div', { attrs: { class: 'messages', role: 'status', 'aria-live': 'polite', 'data-role': 'messages' } });
  const main = el(doc, 'main', { attrs: { 'data-role': 'main' } });
  const help = el(doc, 'details', { attrs: { class: 'tv-help', 'data-role': 'tv-help' } },
    el(doc, 'summary', {}, 'TV setup (HDMI or VGA, extended display)'),
    el(doc, 'ol', {}, TV_HELP.map((t) => el(doc, 'li', {}, t))));
  const root = el(doc, 'div', { attrs: { class: 'shell' } }, header, messages, main, help);
  /** @type {string | null} */ let shownUser = null;
  /** @type {Map<number, { node: HTMLElement, close: HTMLElement }>} the toasts shown, by message id */ const toasts = new Map();

  /** Closed by hand: focus moves to the next close button, else to the bell, so the keyboard user is not dropped. @param {number} id @param {HTMLElement} button */
  const onClose = (id, button) => {
    const hadFocus = doc.activeElement === button;
    opts.onDismiss?.(id);
    if (!hadFocus) return;
    const next = [...toasts.values()].find((t) => t.close !== button);
    if (next) next.close.focus();
    else opts.activity?.focusBell();
  };
  /** Only what changed: a closed or pushed-out toast is removed and a new one appended, so a focused close button stays in place. @param {readonly import('./store.js').Message[]} list */
  const showToasts = (list) => {
    const ids = new Set(list.map((m) => m.id));
    for (const [id, t] of toasts) {
      if (!ids.has(id)) {
        if (t.node.parentNode === messages) messages.removeChild(t.node);
        toasts.delete(id);
      }
    }
    for (const m of list) {
      if (!toasts.has(m.id)) {
        const t = toast(doc, m, onClose, opts.onRetry);
        toasts.set(m.id, t);
        messages.appendChild(t.node);
      }
    }
  };

  return {
    element: root,
    main,
    /**
     * @param {import('./store.js').DashboardState} s
     */
    update(s) {
      const signedIn = s.sessionStatus === 'signed_in';
      controls.setAttribute('aria-hidden', signedIn ? 'false' : 'true');
      controls.setAttribute('data-state', signedIn ? 'signed-in' : 'signed-out');
      const info = signedIn ? s.sessionInfo : null;
      const key = info === null ? (signedIn ? 'signed-in' : '') : `${String(info.role)}\n${info.userId}`;
      if (key !== shownUser) {
        shownUser = key;
        if (info !== null) {
          roleBadge.textContent = roleLabel(info.role);
          roleBadge.setAttribute('data-kind', info.role === 'main_admin' ? 'main-admin' : 'operator');
          userId.textContent = info.userId;
          userId.setAttribute('title', info.userId); // the whole id, when the header has to shorten it
          setChildren(doc, who, roleBadge, ' ', userId);
        } else {
          setChildren(doc, who, signedIn ? 'Signed in' : '');
        }
      }
      connection.textContent = connectionLabel(s.connection, signedIn);
      connection.setAttribute('data-state', signedIn ? String(s.connection) : 'signed-out');
      tvText.textContent = tvWindowShort(s.tvWindow);
      tvStatus.setAttribute('title', tvWindowLabel(s.tvWindow));
      tvStatus.setAttribute('data-state', String(s.tvWindow));
      /** @type {HTMLButtonElement} */ (openTv).disabled = !signedIn;
      /** @type {HTMLButtonElement} */ (logout).disabled = !signedIn || s.busy['logout'] === true;
      help.setAttribute('aria-hidden', signedIn ? 'false' : 'true');
      showToasts(s.messages);
      opts.activity?.update();
    },
  };
}
