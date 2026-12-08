// Stage S3c-2: the minimal fake DOM of views.test.js (S3b, frozen, which does not export it), copied as it is for live.test.js.
// Text is text nodes only; any markup API (innerHTML, outerHTML, insertAdjacentHTML, document.write) throws; an on* attribute
// throws. Plus a fake window that records its listeners and the windows it opened.

export class FakeNode {
  constructor(doc) { this.ownerDocument = doc; this.childNodes = []; this.parentNode = null; }
  get firstChild() { return this.childNodes[0] ?? null; }
  appendChild(n) { n.parentNode?.removeChild(n); n.parentNode = this; this.childNodes.push(n); return n; }
  removeChild(n) { const i = this.childNodes.indexOf(n); if (i < 0) throw new Error('not a child'); this.childNodes.splice(i, 1); n.parentNode = null; return n; }
  get textContent() { return this.childNodes.map((c) => c.textContent).join(''); }
  set textContent(v) { for (const c of this.childNodes) c.parentNode = null; this.childNodes = []; if (String(v) !== '') this.appendChild(new FakeText(this.ownerDocument, String(v))); }
}
export class FakeText extends FakeNode {
  constructor(doc, data) { super(doc); this.nodeType = 3; this.data = data; }
  get textContent() { return this.data; }
}
const noMarkup = () => { throw new Error('markup API used'); };
export class FakeElement extends FakeNode {
  constructor(doc, tag) { super(doc); this.nodeType = 1; this.tagName = tag.toUpperCase(); this.attributes = new Map(); this.listeners = {}; this.value = ''; this.disabled = false; }
  setAttribute(n, v) { if (/^on/i.test(n)) throw new Error('event attribute'); this.attributes.set(n, String(v)); }
  getAttribute(n) { return this.attributes.get(n) ?? null; }
  addEventListener(t, f) { (this.listeners[t] ??= []).push(f); }
  dispatch(type, init = {}) { const e = { ...init, type, defaultPrevented: false, preventDefault() { this.defaultPrevented = true; } }; for (const f of this.listeners[type] ?? []) f(e); return e; } // init: e.g. { key: 'Escape' } (UI-2)
  focus() { this.ownerDocument.activeElement = this; }
  set innerHTML(_v) { noMarkup(); }
  get innerHTML() { return noMarkup(); }
  set outerHTML(_v) { noMarkup(); }
  insertAdjacentHTML() { noMarkup(); }
}
export function fakeDocument() {
  const doc = { listeners: {}, activeElement: null };
  doc.createElement = (t) => new FakeElement(doc, t);
  // redesign UI-1: the icons (dom.js svgIcon); only the SVG namespace is accepted
  doc.createElementNS = (ns, t) => {
    if (ns !== 'http://www.w3.org/2000/svg') throw new Error(`namespace ${ns} is not allowed`);
    const e = new FakeElement(doc, t);
    e.namespaceURI = ns;
    return e;
  };
  doc.createTextNode = (d) => new FakeText(doc, d);
  doc.addEventListener = (t, f) => { (doc.listeners[t] ??= []).push(f); };
  doc.write = noMarkup;
  doc.body = new FakeElement(doc, 'body');
  const app = doc.body.appendChild(new FakeElement(doc, 'div'));
  app.setAttribute('id', 'app');
  doc.getElementById = (id) => all(doc.body).find((e) => e.getAttribute('id') === id) ?? null;
  return { doc, app };
}
export const all = (root) => root.childNodes.flatMap((c) => (c.nodeType === 1 ? [c, ...all(c)] : []));
export const texts = (root) => root.childNodes.flatMap((c) => (c.nodeType === 3 ? [c.data] : all(c).length >= 0 && c.nodeType === 1 ? texts(c) : []));
export const byRole = (root, r) => all(root).find((e) => e.getAttribute('data-role') === r) ?? null;
export const tags = (root) => new Set(all(root).map((e) => e.tagName));
export const settle = async (n = 20) => { for (let i = 0; i < n; i += 1) await new Promise((r) => setImmediate(r)); };

/** A window with listeners the test can fire, and no storage of any kind. */
export function fakeWindow() {
  const opens = [];
  const win = {
    listeners: {},
    opens,
    addEventListener(t, f) { (this.listeners[t] ??= []).push(f); },
    fire(t, e = {}) { for (const f of this.listeners[t] ?? []) f({ type: t, ...e }); },
    open: (u, n, f) => { const w = { closed: false, focus() {} }; opens.push({ u, n, f, w }); return w; },
  };
  return win;
}
