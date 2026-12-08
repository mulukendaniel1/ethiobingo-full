// @ts-check
// The dashboard icons (redesign UI-1; notification types and close in UI-2; copy, retry and empty in UI-3): line drawings on a 24 x 24 grid, as SVG path data only, fixed here. dom.js svgIcon builds
// them; each is decorative and sits next to words that say the same. No icon is loaded from anywhere (the page CSP allows none).

import { svgIcon } from './dom.js';

/** A circle as path data. @param {number} cx @param {number} cy @param {number} r */
const ring = (cx, cy, r) => `M${cx - r} ${cy}a${r} ${r} 0 1 0 ${2 * r} 0a${r} ${r} 0 1 0 ${-2 * r} 0`;

export const ICONS = Object.freeze({
  brand: Object.freeze([ring(12, 12, 9), ring(12, 12, 4.5), 'M12 7.5v9']),
  overview: Object.freeze(['M4 4h7v7H4z', 'M13 4h7v4h-7z', 'M13 10h7v10h-7z', 'M4 13h7v7H4z']),
  round: Object.freeze([ring(12, 12, 9), 'M10 8.5v7l6-3.5z']),
  cartelas: Object.freeze(['M5 3h14v18H5z', 'M9.7 3v18', 'M14.3 3v18', 'M5 9h14', 'M5 15h14']),
  sales: Object.freeze(['M6 3h12v18l-3-2-3 2-3-2-3 2z', 'M9 8h6', 'M9 12h6', 'M9 16h3']),
  settings: Object.freeze(['M4 6h16', 'M4 12h16', 'M4 18h16', ring(9, 6, 2), ring(15, 12, 2), ring(7, 18, 2)]),
  subscriptions: Object.freeze(['M4 6h16v14H4z', 'M4 10h16', 'M8 3v5', 'M16 3v5', 'M9 15l2 2 4-4']),
  money: Object.freeze(['M3 6h18v12H3z', ring(12, 12, 3), 'M6 9v6', 'M18 9v6']), // P5-H
  account: Object.freeze([ring(12, 8, 4), 'M4 20c1.5-4 4.5-6 8-6s6.5 2 8 6']),
  tv: Object.freeze(['M3 5h18v12H3z', 'M8 21h8', 'M12 17v4']),
  bell: Object.freeze(['M6 16v-5a6 6 0 0 1 12 0v5l2 2H4z', 'M10 21h4']),
  logout: Object.freeze(['M14 4h5v16h-5', 'M10 8l-4 4 4 4', 'M6 12h10']),
  // redesign UI-2: one shape per notification type, so the type never rests on colour alone, and the close cross
  success: Object.freeze([ring(12, 12, 9), 'M8 12.5l2.6 2.6L16 9.5']),
  error: Object.freeze([ring(12, 12, 9), 'M9 9l6 6', 'M15 9l-6 6']),
  warning: Object.freeze(['M12 3.5L21.5 20h-19z', 'M12 10v4.5', 'M12 17.2v.3']),
  info: Object.freeze([ring(12, 12, 9), 'M12 11v6', 'M12 7.7v.3']),
  close: Object.freeze(['M6 6l12 12', 'M18 6L6 18']),
  // redesign UI-3: copy an id, retry a load, an empty list
  copy: Object.freeze(['M9 9h10v11H9z', 'M5 15V4h10']),
  retry: Object.freeze(['M4 12a8 8 0 1 0 2.3-5.6', 'M4 4v5h5']),
  empty: Object.freeze(['M3 13l3-8h12l3 8', 'M3 13v6h18v-6', 'M3 13h5l1.5 2h5L16 13h5']),
});

/** @typedef {keyof typeof ICONS} IconName */

/** @param {Document} doc @param {IconName} name @param {string} [cls] */
export function icon(doc, name, cls = 'icon') {
  return svgIcon(doc, ICONS[name], cls);
}
