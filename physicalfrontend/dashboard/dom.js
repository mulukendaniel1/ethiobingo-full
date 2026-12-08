// @ts-check
// Safe DOM construction for the dashboard views (Stage S3b). The one way the views build elements.
// Text is always a text node (document.createTextNode): a string from the backend, the admin API or the operator is never parsed
// as markup. No innerHTML, outerHTML, insertAdjacentHTML or document.write anywhere in the dashboard (test/dashboardPage.static).
// Attributes come from a fixed list that can neither run code nor load anything: no on* handlers, href, src, style, srcdoc,
// action or formaction. Events are attached with addEventListener only.

const ATTRIBUTES = new Set([
  'id', 'class', 'type', 'name', 'autocomplete', 'inputmode', 'placeholder', 'for', 'role', 'title', 'lang',
  'aria-live', 'aria-label', 'aria-busy', 'aria-hidden', 'aria-describedby', 'aria-invalid', 'data-role', 'data-state', 'data-kind',
  'required', 'spellcheck', 'maxlength', 'novalidate',
  'aria-current', 'aria-expanded', // redesign UI-1: the current tab, and a control that opens a panel
  'aria-controls', // redesign UI-2: the panel the notification bell opens (by its id)
]);

// Icons (redesign UI-1): a decorative <svg> made of <path> elements only, built here with createElementNS. The attributes are the
// fixed ones below; the path data may hold only SVG path commands and numbers, so an icon can neither run code nor load anything.
const SVG_NS = 'http://www.w3.org/2000/svg'; // the SVG namespace: a name, not an address (nothing is loaded from it)
const PATH_DATA = /^[MmLlHhVvCcSsQqTtAaZz0-9 .,-]{1,600}$/;
/** @type {readonly (readonly [string, string])[]} */
const SVG_ATTRIBUTES = Object.freeze([
  ['viewBox', '0 0 24 24'], ['width', '20'], ['height', '20'], ['fill', 'none'], ['stroke', 'currentColor'], ['stroke-width', '1.8'],
  ['stroke-linecap', 'round'], ['stroke-linejoin', 'round'], ['aria-hidden', 'true'], ['focusable', 'false'],
]);

/**
 * A decorative 24 x 24 icon in the current text colour, hidden from assistive technology: the words next to it say the same.
 * @param {Document} doc @param {readonly string[]} paths SVG path data @param {string} [cls] class names
 * @returns {Element}
 */
export function svgIcon(doc, paths, cls = 'icon') {
  if (!/^[a-z][a-z0-9 -]{0,60}$/.test(cls)) throw new RangeError('icon class is not allowed');
  if (paths.length === 0 || paths.length > 12) throw new RangeError('icon needs 1 to 12 paths');
  const svg = doc.createElementNS(SVG_NS, 'svg');
  for (const [name, v] of SVG_ATTRIBUTES) svg.setAttribute(name, v);
  svg.setAttribute('class', cls);
  for (const d of paths) {
    if (!PATH_DATA.test(d)) throw new RangeError('icon path data is not allowed');
    const path = doc.createElementNS(SVG_NS, 'path');
    path.setAttribute('d', d);
    svg.appendChild(path);
  }
  return svg;
}

/** @typedef {Node | string | number | null | undefined | false} Child */
/**
 * @typedef {object} Props
 * @property {Readonly<Record<string, string | boolean>>} [attrs]  only names on the list above; false leaves it out
 * @property {Readonly<Record<string, (event: Event) => void>>} [on]
 * @property {boolean} [disabled]
 * @property {string} [value]
 */

/**
 * @param {Document} doc
 * @param {string} tag
 * @param {Props} [props]
 * @param {...(Child | readonly Child[])} children
 * @returns {HTMLElement}
 */
export function el(doc, tag, props = {}, ...children) {
  if (!/^[a-z][a-z0-9]*$/.test(tag) || tag === 'script' || tag === 'iframe' || tag === 'object' || tag === 'embed' || tag === 'style') {
    throw new RangeError(`element <${tag}> is not allowed`);
  }
  const node = doc.createElement(tag);
  for (const [name, v] of Object.entries(props.attrs ?? {})) {
    if (!ATTRIBUTES.has(name)) throw new RangeError(`attribute ${name} is not allowed`);
    if (v === false) continue;
    node.setAttribute(name, v === true ? '' : String(v));
  }
  for (const [type, fn] of Object.entries(props.on ?? {})) node.addEventListener(type, fn);
  if (props.disabled !== undefined) /** @type {HTMLButtonElement} */ (node).disabled = props.disabled;
  if (props.value !== undefined) /** @type {HTMLInputElement} */ (node).value = props.value;
  append(doc, node, children);
  return node;
}

/** @param {Document} doc @param {Node} parent @param {readonly (Child | readonly Child[])[]} children */
function append(doc, parent, children) {
  for (const c of children) {
    if (Array.isArray(c)) append(doc, parent, c);
    else if (c === null || c === undefined || c === false) continue;
    else if (typeof c === 'string' || typeof c === 'number') parent.appendChild(doc.createTextNode(String(c)));
    else parent.appendChild(/** @type {Node} */ (c));
  }
}

/** Replaces the children of parent with the given ones. @param {Document} doc @param {Element} parent @param {...(Child | readonly Child[])} children */
export function setChildren(doc, parent, ...children) {
  while (parent.firstChild) parent.removeChild(parent.firstChild);
  append(doc, parent, children);
}
