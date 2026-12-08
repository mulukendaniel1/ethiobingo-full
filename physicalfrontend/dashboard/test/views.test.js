// Stage S3b: the views and the bootstrap, on a small fake DOM (no browser). Text from the backend, the admin API and the operator
// is rendered as text nodes only, never parsed (the fake DOM throws on any innerHTML / outerHTML / insertAdjacentHTML); the
// sign-in form clears the password and handles busy and refused states; the overview shows the backend's figures; and the
// bootstrap signs in, refuses accounts off the allowlist, handles expiry and logout, and never shows a late answer. P5-E: an auto
// round is labelled as the server drawing it, and the note says how automatic drawing works (overviewView.js is unchanged).
import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { el, setChildren } from '../dom.js';
import { createLoginView } from '../loginView.js';
import { renderOverview, stateLabel } from '../overviewView.js';
import { connectionLabel, createShell } from '../shellView.js';
import { initialState } from '../store.js';
import { startDashboard } from '../dashboard.js';
import { validateConfig } from '../config.js';
import { readOperatorToken } from '../../tv/tvSession.js';

// ---- a minimal DOM -----------------------------------------------------------------------------------------------------------

class FakeNode {
  constructor(doc) { this.ownerDocument = doc; this.childNodes = []; this.parentNode = null; }
  get firstChild() { return this.childNodes[0] ?? null; }
  appendChild(n) { n.parentNode?.removeChild(n); n.parentNode = this; this.childNodes.push(n); return n; }
  removeChild(n) { const i = this.childNodes.indexOf(n); if (i < 0) throw new Error('not a child'); this.childNodes.splice(i, 1); n.parentNode = null; return n; }
  get textContent() { return this.childNodes.map((c) => c.textContent).join(''); }
  set textContent(v) { for (const c of this.childNodes) c.parentNode = null; this.childNodes = []; if (String(v) !== '') this.appendChild(new FakeText(this.ownerDocument, String(v))); }
}
class FakeText extends FakeNode {
  constructor(doc, data) { super(doc); this.nodeType = 3; this.data = data; }
  get textContent() { return this.data; }
}
const noMarkup = () => { throw new Error('markup API used'); };
class FakeElement extends FakeNode {
  constructor(doc, tag) { super(doc); this.nodeType = 1; this.tagName = tag.toUpperCase(); this.attributes = new Map(); this.listeners = {}; this.value = ''; this.disabled = false; }
  setAttribute(n, v) { if (/^on/i.test(n)) throw new Error('event attribute'); this.attributes.set(n, String(v)); }
  getAttribute(n) { return this.attributes.get(n) ?? null; }
  addEventListener(t, f) { (this.listeners[t] ??= []).push(f); }
  dispatch(type) { const e = { type, defaultPrevented: false, preventDefault() { this.defaultPrevented = true; } }; for (const f of this.listeners[type] ?? []) f(e); return e; }
  focus() { this.ownerDocument.activeElement = this; }
  set innerHTML(_v) { noMarkup(); }
  get innerHTML() { return noMarkup(); }
  set outerHTML(_v) { noMarkup(); }
  insertAdjacentHTML() { noMarkup(); }
}
function fakeDocument() {
  const doc = { listeners: {}, activeElement: null };
  doc.createElement = (t) => new FakeElement(doc, t);
  doc.createElementNS = (ns, t) => { // redesign UI-1: the icons (dom.js svgIcon)
    if (ns !== 'http://www.w3.org/2000/svg') throw new Error(`namespace ${ns} is not allowed`);
    return new FakeElement(doc, t);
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
const all = (root) => root.childNodes.flatMap((c) => (c.nodeType === 1 ? [c, ...all(c)] : []));
const texts = (root) => root.childNodes.flatMap((c) => (c.nodeType === 3 ? [c.data] : all(c).length >= 0 && c.nodeType === 1 ? texts(c) : []));
const byRole = (root, r) => all(root).find((e) => e.getAttribute('data-role') === r) ?? null;
const tags = (root) => new Set(all(root).map((e) => e.tagName));
const settle = async (n = 20) => { for (let i = 0; i < n; i += 1) await new Promise((r) => setImmediate(r)); };

const HOSTILE = '<img src=x onerror=alert(1)><script>alert(2)</script>';

// ---- fixtures ----------------------------------------------------------------------------------------------------------------

const RID = '7f0c2a4e-1b2c-4d5e-8f90-123456789abc';
const ROUND = { id: RID, roundNumber: 4, state: 'drawing', drawMode: 'manual-server', priceSantim: 1000, winnersBp: 8000, operatorBp: 2000, playerLimit: 20, orderCommitment: 'c', createdAt: 'a', createdBy: 'u1', startedAt: 'b', endedAt: null, cancelReason: null, version: 3 };
const OVERVIEW = (over = {}) => ({
  generatedAt: '2026-11-19T09:00:00.000Z',
  day: { date: '2026-11-19', timeZone: 'Africa/Addis_Ababa', from: 'f', to: 't' },
  cartelas: { registered: 12, max: 400 },
  liveRound: { round: ROUND, drawCount: 7, remaining: 68, lastDraw: { sequence: 7, ball: 61, source: 'server', drawnBy: 'u1', drawnAt: 'x' }, saleCount: 3, playerCount: 2, poolSantim: 3000 },
  today: { roundsCreated: 2, roundsStarted: 1, roundsCancelled: 1, saleCount: 5, salesSantim: 5000, cancelledSaleCount: 2, cancelledSalesSantim: 2000 },
  ...over,
});
const DRAWS = { roundId: RID, drawCount: 7, draws: [5, 18, 33, 47, 52, 70, 61].map((ball, i) => ({ sequence: i + 1, ball, source: 'server', drawnBy: 'u1', drawnAt: 'x' })) };
const SESSION_INFO = { userId: 'u1', isMainAdmin: false, role: 'operator', actions: ['dashboard.view', 'draw.history.view'], pinSet: true };
const TOKEN = 'eyJhbGciOiJIUzI1NiJ9.eyJ1c2VySWQiOiJ1MSJ9.c2ln';
const LOCAL = validateConfig({ apiBase: 'http://localhost:4100', adminLogin: 'http://127.0.0.1:4599/api/admin/login', csp: 'connect-src http://localhost:4100 http://127.0.0.1:4599', pageOrigin: 'http://localhost:5173' });

const json = (status, body) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });

// A fake backend + admin API. routes: 'METHOD path' -> () => Response (or a Promise of one).
function backend(routes) {
  const calls = [];
  const fetchImpl = async (url, init) => {
    const u = new URL(url);
    const key = `${init.method} ${u.pathname}`;
    calls.push({ key, auth: init.headers?.Authorization ?? null, url });
    const h = routes[key];
    if (!h) return json(404, { error: 'no route', code: 'not_found' });
    return h();
  };
  return { calls, fetchImpl };
}
const STANDARD = (over = {}) => ({
  'POST /api/admin/login': () => json(200, { token: TOKEN, user: { id: 'u1' } }),
  'GET /session': () => json(200, SESSION_INFO),
  'GET /dashboard': () => json(200, OVERVIEW()),
  [`GET /rounds/${RID}/draws`]: () => json(200, DRAWS),
  'POST /logout': () => new Response(null, { status: 204 }),
  ...over,
});

function boot(routes) {
  const { doc, app } = fakeDocument();
  const be = backend(routes);
  const opens = [];
  const win = { listeners: {}, addEventListener(t, f) { (this.listeners[t] ??= []).push(f); }, open: (u, n, f) => { opens.push({ u, n, f }); return { closed: false, focus() {} }; } };
  const timers = [];
  const handle = startDashboard({ doc, win, config: LOCAL, fetchImpl: be.fetchImpl, setTimer: (fn, ms) => (timers.push({ fn, ms }), timers.length), clearTimer: () => undefined });
  return { doc, app, be, win, opens, handle, tvReads: () => readOperatorToken({ opener: win }) };
}
async function signIn(b, email = 'operator@physical-local.invalid', password = 'pw-123') {
  byRole(b.app, 'login-email').value = email;
  byRole(b.app, 'login-password').value = password;
  byRole(b.app, 'login-form').dispatch('submit');
  await settle();
}

// ---- tests ---------------------------------------------------------------------------------------------------------------------

describe('safe DOM construction', () => {
  test('text children are text nodes: markup in a string is never parsed', () => {
    const { doc } = fakeDocument();
    const p = el(doc, 'p', {}, HOSTILE, 42, null, false, undefined, [' a', ' b']);
    assert.deepEqual(p.childNodes.map((c) => c.nodeType), [3, 3, 3, 3]);
    assert.equal(p.textContent, `${HOSTILE}42 a b`);
    assert.deepEqual([...tags(p)], [], 'no element came out of the text');
    setChildren(doc, p, HOSTILE);
    assert.equal(p.childNodes.length, 1);
    assert.equal(p.childNodes[0].nodeType, 3);
  });

  test('elements and attributes that could run or load anything are refused', () => {
    const { doc } = fakeDocument();
    for (const tag of ['script', 'iframe', 'object', 'embed', 'style', 'IMG', 'a b', '<p>']) assert.throws(() => el(doc, tag), RangeError, tag);
    for (const name of ['onclick', 'onerror', 'href', 'src', 'style', 'srcdoc', 'action', 'formaction', 'xlink:href']) assert.throws(() => el(doc, 'p', { attrs: { [name]: 'x' } }), RangeError, name);
    const b = el(doc, 'button', { attrs: { type: 'button', 'data-role': HOSTILE, required: true, title: false }, disabled: true });
    assert.equal(b.getAttribute('data-role'), HOSTILE, 'an attribute value is a value, not markup');
    assert.equal(b.getAttribute('required'), '');
    assert.equal(b.getAttribute('title'), null);
    assert.equal(b.disabled, true);
  });
});

describe('login view', () => {
  test('submits the typed values once, clears the password at once, disables the form while it runs', async () => {
    const { doc } = fakeDocument();
    const seen = [];
    let release;
    const view = createLoginView(doc, { onSubmit: (e, p) => { seen.push([e, p]); return new Promise((r) => { release = r; }); } });
    const f = view.element;
    byRole(f, 'login-email').value = 'a@b.c';
    byRole(f, 'login-password').value = 'pw';
    const ev = f.dispatch('submit');
    assert.equal(ev.defaultPrevented, true, 'the form never submits itself');
    assert.equal(byRole(f, 'login-password').value, '', 'password cleared before the answer');
    assert.equal(byRole(f, 'login-submit').disabled, true);
    assert.equal(byRole(f, 'login-email').disabled, true);
    assert.equal(byRole(f, 'login-submit').textContent, 'Signing in…');
    f.dispatch('submit');
    assert.equal(seen.length, 1, 'a second submit while busy is ignored');
    assert.deepEqual(seen[0], ['a@b.c', 'pw']);
    release({ ok: true });
    await settle();
    assert.equal(byRole(f, 'login-submit').disabled, false);
    assert.equal(byRole(f, 'login-error').textContent, '');
  });

  test('a refusal is shown as text; a throwing handler shows a generic message', async () => {
    const { doc } = fakeDocument();
    const view = createLoginView(doc, { onSubmit: async () => ({ ok: false, message: HOSTILE }) });
    view.element.dispatch('submit');
    await settle();
    const err = byRole(view.element, 'login-error');
    assert.equal(err.textContent, HOSTILE);
    assert.equal(tags(view.element).has('IMG') || tags(view.element).has('SCRIPT'), false);
    const v2 = createLoginView(doc, { onSubmit: async () => { throw new Error('boom'); } });
    v2.element.dispatch('submit');
    await settle();
    assert.equal(byRole(v2.element, 'login-error').textContent, 'Sign-in failed. Try again.');
    v2.clear();
    assert.equal(byRole(v2.element, 'login-error').textContent, '');
  });

  test('the fields are what a password manager expects, and nothing else is in the form', () => {
    const { doc } = fakeDocument();
    const f = createLoginView(doc, { onSubmit: async () => ({ ok: true }) }).element;
    assert.equal(byRole(f, 'login-email').getAttribute('autocomplete'), 'username');
    assert.equal(byRole(f, 'login-password').getAttribute('type'), 'password');
    assert.equal(byRole(f, 'login-password').getAttribute('autocomplete'), 'current-password');
    assert.equal(all(f).filter((e) => e.tagName === 'INPUT').length, 2);
  });
});

describe('overview view', () => {
  const render = (overview, lastFive = [61, 70, 52, 47, 33], loading = false) => {
    const { doc } = fakeDocument();
    return renderOverview(doc, { data: overview === null ? null : { overview, lastFive }, loading, onRefresh: () => undefined });
  };

  test('shows the backend figures: round, current ball, last five newest first, cartelas, sales in ETB, today', () => {
    const v = render(OVERVIEW());
    assert.equal(byRole(v, 'round-state').textContent, 'Drawing');
    assert.equal(byRole(v, 'round-mode').textContent, 'Manual (server draws)');
    assert.equal(byRole(v, 'round-drawn').textContent, '7 of 75');
    assert.equal(byRole(v, 'round-remaining').textContent, '68');
    assert.equal(byRole(v, 'round-price').textContent, '10.00 ETB');
    assert.equal(byRole(v, 'current-ball').textContent, '61');
    assert.deepEqual(byRole(v, 'last-five').childNodes.map((li) => li.textContent), ['61', '70', '52', '47', '33']);
    assert.equal(byRole(v, 'cartelas-registered').textContent, '12 of 400');
    assert.equal(byRole(v, 'cartelas-sold').textContent, '3');
    assert.equal(byRole(v, 'players').textContent, '2 of 20');
    assert.equal(byRole(v, 'pool').textContent, '30.00 ETB');
    assert.equal(byRole(v, 'sales-today').textContent, '5 (50.00 ETB)');
    assert.equal(byRole(v, 'sales-cancelled').textContent, '2 (20.00 ETB)');
    assert.equal(byRole(v, 'rounds-today').textContent, '2 created, 1 started, 1 cancelled');
    assert.equal(byRole(v, 'overview-day').textContent, 'Business day 2026-11-19 (Africa/Addis_Ababa). Updated 19 Nov 2026, 12:00.');
  });

  test('states what is not available, with no button for it', () => {
    const v = render(OVERVIEW());
    const text = texts(v).join(' ');
    for (const s of ['In this version a round ends only by cancelling it.', 'Winner declaration is not available in this version.', 'Round settlement and payout are not available in this version.', 'Voiding a sale is not available in this version.']) assert.ok(text.includes(s), s);
    assert.deepEqual(all(v).filter((e) => e.tagName === 'BUTTON').map((b) => b.getAttribute('data-role')), ['overview-refresh'], 'Refresh is the only button');
    const auto = render(OVERVIEW({ liveRound: { ...OVERVIEW().liveRound, round: { ...ROUND, drawMode: 'auto' } } }));
    assert.equal(byRole(auto, 'round-mode').textContent, 'Automatic: the server draws while an operator dashboard is connected');
    assert.ok(texts(auto).join(' ').includes('Automatic drawing: the server draws while an operator dashboard is connected, and pauses 30 s after the last heartbeat.'));
    assert.equal(texts(auto).join(' ').includes('not available in this version. Every ball is drawn by hand'), false, 'the P5-D wording is gone');
  });

  test('no live round, no ball yet, loading and empty states', () => {
    const v = render(OVERVIEW({ liveRound: null }), []);
    assert.equal(byRole(v, 'round-none').textContent, 'No live round.');
    assert.equal(byRole(v, 'current-ball').textContent, '—');
    assert.equal(byRole(v, 'last-five-none').textContent, 'No ball drawn yet.');
    assert.equal(byRole(v, 'pool'), null);
    const loading = render(null, [], true);
    assert.equal(byRole(loading, 'overview-empty').textContent, 'Loading the overview…');
    assert.equal(byRole(loading, 'overview-refresh').disabled, true);
    assert.equal(stateLabel('exploded'), 'Unknown state');
  });

  test('hostile strings from the backend stay text', () => {
    const v = render(OVERVIEW({ day: { date: HOSTILE, timeZone: HOSTILE, from: 'f', to: 't' }, generatedAt: HOSTILE }));
    assert.equal(tags(v).has('IMG') || tags(v).has('SCRIPT'), false);
    assert.ok(byRole(v, 'overview-day').textContent.includes(HOSTILE));
  });
});

describe('shell view', () => {
  test('signed out: no controls, no TV help; signed in: role and user, live-update and TV window status as text', () => {
    const { doc } = fakeDocument();
    const shell = createShell(doc, { onLogout: () => undefined, onOpenTv: () => undefined });
    shell.update(initialState());
    assert.equal(byRole(shell.element, 'open-tv').disabled, true);
    assert.equal(byRole(shell.element, 'logout').disabled, true);
    assert.equal(byRole(shell.element, 'tv-help').getAttribute('aria-hidden'), 'true');
    shell.update({ ...initialState(), sessionStatus: 'signed_in', sessionInfo: { ...SESSION_INFO, userId: HOSTILE }, tvWindow: 'open', messages: [{ kind: 'error', text: HOSTILE }] });
    assert.equal(byRole(shell.element, 'who').textContent, `Operator ${HOSTILE}`);
    assert.equal(byRole(shell.element, 'connection').textContent, 'Live updates: not connected. Use Refresh.');
    assert.equal(byRole(shell.element, 'tv-status').textContent, 'TV window: open');
    assert.equal(byRole(shell.element, 'tv-status').getAttribute('title'), 'TV window: open in this browser (the TV page shows its own connection)', 'the full window state, never "TV connected"');
    assert.equal(byRole(shell.element, 'messages').textContent, HOSTILE);
    assert.equal(tags(shell.element).has('IMG') || tags(shell.element).has('SCRIPT'), false);
    assert.equal(byRole(shell.element, 'open-tv').disabled, false);
    assert.equal(connectionLabel('live', true), 'Live updates: connected');
    assert.equal(connectionLabel('live', false), 'Live updates: not signed in');
  });
});

describe('dashboard bootstrap', () => {
  test('an invalid configuration starts nothing: a message only, no getter, no request', () => {
    const { doc, app } = fakeDocument();
    const win = { addEventListener() {}, open() {} };
    let fetched = 0;
    const r = startDashboard({ doc, win, config: { ok: false, problem: HOSTILE }, fetchImpl: async () => { fetched += 1; return json(200, {}); } });
    assert.equal(r, null);
    assert.equal(byRole(app, 'config-error').textContent.includes(HOSTILE), true);
    assert.equal(tags(app).has('IMG'), false);
    assert.equal('physicalTvSession' in win, false);
    assert.equal(fetched, 0);
  });

  test('sign-in: login, then /session, /dashboard and the draws; the overview and the operator are shown; the TV reads the token', async () => {
    const b = boot(STANDARD());
    assert.ok(byRole(b.app, 'login-form'), 'signed out: the sign-in form');
    assert.equal(b.tvReads(), null);
    await signIn(b);
    assert.deepEqual(b.be.calls.map((c) => c.key), ['POST /api/admin/login', 'GET /session', 'GET /dashboard', `GET /rounds/${RID}/draws`]);
    assert.equal(b.be.calls[0].auth, null, 'the login call carries no token');
    for (const c of b.be.calls.slice(1)) assert.equal(c.auth, `Bearer ${TOKEN}`);
    for (const c of b.be.calls) assert.equal(c.url.includes(TOKEN), false);
    assert.equal(byRole(b.app, 'login-form'), null);
    assert.equal(byRole(b.app, 'who').textContent, 'Operator u1');
    assert.equal(byRole(b.app, 'current-ball').textContent, '61');
    assert.deepEqual(byRole(b.app, 'last-five').childNodes.map((li) => li.textContent), ['61', '70', '52', '47', '33']);
    assert.equal(b.tvReads(), TOKEN, 'the TV window reads the same token through its opener');
    assert.equal(JSON.stringify(b.handle.store.get()).includes(TOKEN), false, 'the token is not in the page state');
  });

  test('a refused sign-in shows the admin API message as text and leaves no session', async () => {
    const b = boot(STANDARD({ 'POST /api/admin/login': () => json(401, { error: HOSTILE }) }));
    await signIn(b);
    assert.equal(byRole(b.app, 'login-error').textContent, HOSTILE);
    assert.equal(tags(b.app).has('IMG') || tags(b.app).has('SCRIPT'), false);
    assert.equal(b.tvReads(), null);
    assert.equal(b.handle.store.get().sessionStatus, 'signed_out');
    assert.equal(byRole(b.app, 'login-password').value, '');
  });

  test('an account that is not on the allowlist (403 on /session) is signed out again and told why', async () => {
    const b = boot(STANDARD({ 'GET /session': () => json(403, { error: 'Forbidden' }) }));
    await signIn(b);
    assert.deepEqual(b.be.calls.map((c) => c.key), ['POST /api/admin/login', 'GET /session', 'POST /logout']);
    assert.equal(b.be.calls[2].auth, `Bearer ${TOKEN}`, 'the token is revoked on the server (B3)');
    assert.equal(b.tvReads(), null);
    assert.ok(byRole(b.app, 'login-form'));
    assert.match(byRole(b.app, 'messages').textContent, /not on the operator allowlist/);
  });

  test('expiry: a 401 resets the page, shows the server reason, and the TV loses the session', async () => {
    const b = boot(STANDARD({ 'GET /dashboard': () => json(401, { error: 'Session expired' }) }));
    await signIn(b);
    assert.equal(b.tvReads(), null);
    assert.ok(byRole(b.app, 'login-form'));
    assert.equal(byRole(b.app, 'toast-text').textContent, 'Signed out: Session expired'); // redesign UI-3: the toast also names its section
    assert.equal(b.handle.store.get().overview, null);
  });

  test('logout: POST /logout with the token, then signed out; a failing logout still drops the token and says so', async () => {
    const b = boot(STANDARD());
    await signIn(b);
    byRole(b.app, 'logout').dispatch('click');
    byRole(b.app, 'logout').dispatch('click');
    await settle();
    assert.equal(b.be.calls.filter((c) => c.key === 'POST /logout').length, 1, 'a double click sends one logout');
    assert.equal(b.tvReads(), null);
    assert.equal(byRole(b.app, 'toast-text').textContent, 'Signed out.');
    assert.equal(byRole(b.app, 'toast-section').textContent, 'Session'); // redesign UI-3
    assert.ok(byRole(b.app, 'login-form'));

    const f = boot(STANDARD({ 'POST /logout': () => { throw new TypeError('Failed to fetch'); } }));
    await signIn(f);
    byRole(f.app, 'logout').dispatch('click');
    await settle();
    assert.equal(f.tvReads(), null);
    assert.match(byRole(f.app, 'toast-text').textContent, /^Signed out on this computer\. The server could not be reached/);
  });

  test('one logout action sends exactly one POST /logout; busy is set while it runs and cleared after success and failure', async () => {
    for (const outcome of ['success', 'http error', 'network error']) {
      let release;
      const answer = { success: () => new Response(null, { status: 204 }), 'http error': () => json(503, { error: 'busy', code: 'database_busy' }), 'network error': () => { throw new TypeError('Failed to fetch'); } }[outcome];
      const b = boot(STANDARD({ 'POST /logout': () => new Promise((r) => { release = r; }).then(answer) }));
      await signIn(b);
      const before = b.be.calls.length;
      byRole(b.app, 'logout').dispatch('click');
      await settle();
      assert.equal(b.handle.store.get().busy['logout'], true, `${outcome}: busy while the request runs`);
      assert.equal(byRole(b.app, 'logout').disabled, true, `${outcome}: the button is disabled meanwhile`);
      byRole(b.app, 'logout').dispatch('click'); // a second click while busy
      release();
      await settle();
      const logouts = b.be.calls.slice(before).filter((c) => c.key === 'POST /logout');
      assert.equal(logouts.length, 1, `${outcome}: exactly one POST /logout`);
      assert.equal(logouts[0].auth, `Bearer ${TOKEN}`);
      assert.equal(b.be.calls.length, before + 1, `${outcome}: no other request`);
      assert.equal(b.handle.store.get().busy['logout'], undefined, `${outcome}: busy cleared`);
      assert.equal(b.tvReads(), null, `${outcome}: token dropped`);
      assert.equal(b.handle.store.get().sessionStatus, 'signed_out');
      assert.match(byRole(b.app, 'toast-text').textContent, outcome === 'success' ? /^Signed out\.$/ : /^Signed out on this computer\./);
    }
  });

  test('a late answer after logout is never shown', async () => {
    let release;
    const b = boot(STANDARD({ 'GET /dashboard': () => new Promise((r) => { release = r; }) }));
    await signIn(b);
    byRole(b.app, 'logout').dispatch('click');
    await settle();
    release(json(200, OVERVIEW()));
    await settle();
    assert.equal(b.handle.store.get().overview, null);
    assert.equal(byRole(b.app, 'current-ball'), null);
    assert.ok(byRole(b.app, 'login-form'));
  });

  test('Open TV opens the TV page by name; the status is the window state only', async () => {
    const b = boot(STANDARD());
    await signIn(b);
    byRole(b.app, 'open-tv').dispatch('click');
    assert.deepEqual(b.opens, [{ u: '/tv/index.html', n: 'physical-tv', f: 'popup=yes,width=1280,height=720' }]);
    assert.equal(byRole(b.app, 'tv-status').textContent, 'TV window: open');
    assert.equal(byRole(b.app, 'tv-status').getAttribute('title'), 'TV window: open in this browser (the TV page shows its own connection)');
    assert.equal(b.win.listeners.focus.length, 1, 'the window state is re-read when the dashboard gets focus');
  });

  test('Refresh reloads the overview; an error is shown as text and the old figures stay', async () => {
    let fail = false;
    const b = boot(STANDARD({ 'GET /dashboard': () => (fail ? json(503, { error: HOSTILE, code: 'database_busy' }) : json(200, OVERVIEW())) }));
    await signIn(b);
    fail = true;
    byRole(b.app, 'overview-refresh').dispatch('click');
    await settle();
    assert.equal(byRole(b.app, 'toast-text').textContent, `Overview: ${HOSTILE}`);
    assert.equal(byRole(b.app, 'toast-section'), null, 'the section is named once: the message starts with it');
    assert.equal(byRole(b.app, 'toast-retry')?.textContent, 'Retry', 'a failed load offers Retry (redesign UI-3)');
    assert.equal(byRole(b.app, 'current-ball').textContent, '61');
    assert.equal(tags(b.app).has('IMG') || tags(b.app).has('SCRIPT'), false);
  });
});
