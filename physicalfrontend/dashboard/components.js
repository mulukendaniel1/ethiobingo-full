// @ts-check
// Shared pieces of the dashboard's lists (redesign UI-3). Text only, through dom.js; nothing here sends a request or stores anything.
//   cells     a row's value is a Cell: plain text, an id (idRef), a status (badgeCell) or a list of these. The rules modules build
//             cells; renderCell draws them and cellText reads them back as plain text (the full ids), for tests and summaries.
//   ids       idChip: a long id is shortened ("pay_3f…9c2d"), its full form in the tooltip (title) and the accessible name; a copy
//             button (an icon, named "Copy ID …") hands the full id to onCopy. The id stays text: never a link.
//   copy      copyToClipboard: the browser's clipboard, write only, and only on the click of a copy button. The one place that
//             touches the clipboard; a browser that refuses says so (false).
//   status    statusBadge: the words, an icon and a colour; the words alone say the status, so colour is never the only sign.
//   empty     emptyState: one form for every empty list and activity section; setStatusLine gives an existing status line the
//             same design when it says there is nothing to show (its role and its words stay as they are).
//   errors    sectionError: a section's failed load in words, with Retry (the section's own reload, a read only request).

import { el, setChildren } from './dom.js';
import { icon } from './icons.js';

/** Ids up to this length are shown whole. */
export const SHORT_ID_MAX = 12;

/** @typedef {'ok' | 'warn' | 'bad' | 'info' | 'muted'} Tone */
/** @typedef {{ readonly kind: 'id', readonly id: string }} IdCell */
/** @typedef {{ readonly kind: 'badge', readonly tone: Tone, readonly text: string }} BadgeCell */
/** @typedef {string | IdCell | BadgeCell | CellList} Cell */
/** @typedef {ReadonlyArray<string | IdCell | BadgeCell | ReadonlyArray<string | IdCell | BadgeCell>>} CellList a cell made of parts */
/** @typedef {(id: string) => void} CopyHandler */

/** @type {Readonly<Record<Tone, 'success' | 'warning' | 'error' | 'info' | null>>} */
const TONE_ICON = Object.freeze({ ok: 'success', warn: 'warning', bad: 'error', info: 'info', muted: null });

/** "pay_3f…9c2d" for a long id; a short one whole. @param {unknown} id */
export function shortId(id) {
  const s = String(id);
  return s.length <= SHORT_ID_MAX ? s : `${s.slice(0, 6)}…${s.slice(-4)}`;
}

/** @param {unknown} id @returns {IdCell} */
export const idRef = (id) => Object.freeze({ kind: 'id', id: String(id) });
/** @param {Tone} tone @param {string} text @returns {BadgeCell} */
export const badgeCell = (tone, text) => Object.freeze({ kind: 'badge', tone, text: String(text) });

/** A cell as plain text, ids in full. @param {Cell} c @returns {string} */
export function cellText(c) {
  if (typeof c === 'string') return c;
  if (Array.isArray(c)) return c.map(cellText).join('');
  const x = /** @type {IdCell | BadgeCell} */ (c);
  return x.kind === 'id' ? x.id : x.text;
}

/**
 * An id: shortened when long (the full id in the tooltip and the accessible name) and a copy button when onCopy is given.
 * @param {Document} doc @param {unknown} id @param {CopyHandler | undefined} onCopy @param {string} [role] data-role of the id text
 */
export function idChip(doc, id, onCopy, role) {
  const full = String(id);
  const short = shortId(full);
  /** @type {Record<string, string>} */
  const attrs = { class: 'id-short', title: full };
  if (short !== full) attrs['aria-label'] = full;
  if (role !== undefined) attrs['data-role'] = role;
  const text = el(doc, 'code', { attrs }, short);
  const copy = onCopy === undefined ? null : el(doc, 'button', {
    attrs: { type: 'button', class: 'ghost icon-button id-copy', 'data-role': 'id-copy', 'aria-label': `Copy ID ${full}`, title: 'Copy ID' },
    on: { click: () => onCopy(full) },
  }, icon(doc, 'copy'));
  return el(doc, 'span', { attrs: { class: 'id-chip' } }, text, copy);
}

/** A status in words, with an icon and a colour. @param {Document} doc @param {Tone} tone @param {string} text */
export function statusBadge(doc, tone, text) {
  const name = TONE_ICON[tone] ?? null;
  return el(doc, 'span', { attrs: { class: 'badge', 'data-state': tone, 'data-role': 'status-badge' } }, name === null ? null : icon(doc, name, 'icon badge-icon'), text);
}

/** A cell drawn: text as text, ids as chips, statuses as badges. @param {Document} doc @param {Cell} c @param {CopyHandler} [onCopy] @returns {(Node | string)[]} */
export function renderCell(doc, c, onCopy) {
  if (typeof c === 'string') return [c];
  if (Array.isArray(c)) return c.flatMap((x) => renderCell(doc, x, onCopy));
  const x = /** @type {IdCell | BadgeCell} */ (c);
  return [x.kind === 'id' ? idChip(doc, x.id, onCopy) : statusBadge(doc, x.tone, x.text)];
}

/** An empty list or activity section. @param {Document} doc @param {string} role @param {string} text */
export function emptyState(doc, role, text) {
  return el(doc, 'div', { attrs: { class: 'empty-state', 'data-role': role } }, icon(doc, 'empty', 'icon empty-icon'), el(doc, 'p', {}, text));
}

/**
 * A status line: its words, in the empty-state design (data-state "empty", the empty icon) when empty is true, else plain.
 * Unchanged words and state leave the line as it is, so a polite live region is not announced again.
 * @param {Document} doc @param {Element} line @param {string} text @param {boolean} empty
 */
export function setStatusLine(doc, line, text, empty) {
  const state = empty ? 'empty' : 'text';
  if (line.getAttribute('data-state') === state && line.textContent === text) return;
  line.setAttribute('data-state', state);
  setChildren(doc, line, empty ? [icon(doc, 'empty', 'icon empty-icon'), text] : [text]);
}

/** Changes the words of an empty state. @param {Element} e from emptyState @param {string} text */
export function setEmptyText(e, text) {
  const p = e.childNodes[e.childNodes.length - 1];
  if (p !== undefined) p.textContent = text;
}

/**
 * A section's failed load: the words and Retry. show('') hides it.
 * @param {Document} doc @param {string} role @param {string} section the section's name, said first @param {() => void} onRetry
 */
export function sectionError(doc, role, section, onRetry) {
  const text = el(doc, 'p', { attrs: { class: 'section-error-text', 'data-role': `${role}-text` } });
  const retry = /** @type {HTMLButtonElement} */ (el(doc, 'button', {
    attrs: { type: 'button', class: 'secondary small', 'data-role': `${role}-retry` },
    on: { click: () => { if (!retry.disabled) onRetry(); } },
  }, icon(doc, 'retry'), 'Retry'));
  const element = el(doc, 'div', { attrs: { class: 'section-error', role: 'alert', 'data-role': role } },
    icon(doc, 'error', 'icon section-error-icon'), el(doc, 'p', { attrs: { class: 'section-error-section' } }, section), text, retry);
  element.hidden = true;
  return {
    element,
    /** @param {string} message '' hides it @param {boolean} [busy] Retry unavailable while the section loads */
    show(message, busy = false) {
      text.textContent = message;
      element.hidden = message === '';
      retry.disabled = busy;
    },
  };
}

/**
 * Writes text to the clipboard on a click. True when the browser took it.
 * @param {unknown} win @param {string} text @returns {Promise<boolean>}
 */
export async function copyToClipboard(win, text) {
  try {
    const nav = /** @type {{ navigator?: { clipboard?: { writeText?: (t: string) => Promise<void> } } } | null | undefined} */ (win)?.navigator;
    const write = nav?.clipboard?.writeText;
    if (typeof write !== 'function') return false;
    await write.call(nav?.clipboard, String(text));
    return true;
  } catch {
    return false;
  }
}
