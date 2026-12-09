// Stages S3b and S3c: source rules of the operator dashboard, read from the files. The page CSP and the local profile; one module
// script and one stylesheet, nothing inline and nothing external; text-only rendering; requests only from api.js and session.js
// (the event stream through the frozen tvStream.js, imported by events.js alone); window.open only in tvControl.js; the S2 getter
// only in session.js; no storage, cookies, messages or logging; no timers except the TV window watch; no automatic drawing,
// winner, settlement, payout or void; the frozen S3a, S3b, S3c-1, S2 and tvStream.js files unchanged. S3d-1: round and draw
// calls only in roundActions.js; the new views build through dom.js, import no api.js and say nothing about the TV screen;
// only the manual draw modes can be created; the S3c-2 and S3d-0 tests (live.test.js, fakeDom.js) are frozen too. S3d-2a:
// cartela registration only in cartelaActions.js, which alone reads the sales list; nothing sells, unregisters, deletes, voids
// or refunds; no account id or player label is kept or shown by the cartela files; the S3d-1 round files are frozen. S3d-2b:
// selling only in saleActions.js (one call, one lock), which with cartelaActions.js alone reads the sales list and alone sees a
// seller's account (soldBy, compared and dropped); no player label in a message; the views send nothing; no tenant code; the
// S3d-2a cartela files are frozen. S3e-1: the PIN calls only in pinActions.js, behind one lock; no PIN in the store, a message
// or the page; every PIN field a password field, emptied on submit, session change, tab exit and pagehide; sessionInfo is
// never replaced; the S3d-2b sale files are frozen. S3e-2: the settings calls only in settingsActions.js, the save behind one
// lock, never sent again; the automatic draw interval read only (its key only in settingsRules.js); no PIN or account id in the
// store, a message or the page; one password field, emptied on submit, session change, tab exit and pagehide; the S3e-1 files
// are frozen. S3e-3: the cancel call only in cancelActions.js, once, behind the round lock (its own ticket), never sent again;
// the reason checked as the backend checks it (code points); the page reloaded only while the stream is not live; no PIN or
// typed reason in a message; one password field, emptied on submit, session change, tab exit and pagehide; the S3e-2 files are
// frozen. S3e-4: the operator calls only in operatorActions.js, each once, behind one lock, never sent again; 403 and 409 told
// apart; a reset never claimed after an answer that may follow its commit; only ids an account signs in with are added; no PIN
// in the store, a message or the page; password fields emptied on submit, session change, tab exit and pagehide; the S3e-3 files
// are frozen. S3e-5: the round history reads only (GET /rounds?limit=50 and GET /rounds/:id/draws, only in historyActions.js,
// each once, one list load at a time, never sent again); the history files call no change, keep no version and no drawer, have
// no PIN or password field and no form; the section is on the Round tab below the cancel card; the S3e-4 files are frozen.
// P5-C: the winning pattern calls only in patternActions.js (the list, the round's selection, the save), the save behind one
// lock and never sent again; the view makes no request, has one password field emptied at once on submit, and builds through
// dom.js; the card sits on the Round tab right below the round panel and is emptied on session change, tab exit and pagehide;
// api.js, events.js and their tests re-pinned; dashboard.css keeps its frozen S4-UI-1 bytes and only appends .pattern-* rules.
// P5-D: the keyed ball is entered twice: keyedEntry.js (pure: no import, DOM, request or storage) holds the rules; the Round tab
// keeps the first entry in its closure, refuses paste and drop in the second field, and roundActions.js sends both in one
// drawKeyed call without comparing them; api.js, roundActions.js, roundView.js, the fake backend and their tests re-pinned.
// P5-D fix: the held entry and both fields are also dropped when the Round tab is left and on pagehide (roundPanel.clear());
// roundView.js and its test re-pinned.
// P5-E: automatic drawing. One heartbeat worker (heartbeatWorker.js: the only other timer, one 5 s interval; posts only 'beat',
// accepts only 'stop'; no import, request or token), made only by autoDraw.js, which alone sends the heartbeat and reads the
// round status (the api handed in); the 'auto' literal only in rules.js and api.js; dashboard.js stops the controller first on
// a session change, before every sign-out request and on pagehide; the T4 files re-pinned and the new ones pinned.
// Subscriptions: the main admin's operator subscriptions on their own tab. The subscription calls only in subscriptionActions.js,
// each in one place, every change behind one lock and never sent again; the view makes no request, has two password fields
// emptied at once on submit, and is emptied on session change, tab exit and pagehide; no automatic payment check; api.js,
// store.js, navView.js and their tests re-pinned; dashboard.css unchanged.
// Operator payments: an operator's own payment requests on the same tab. GET /subscriptions/mine and POST /subscriptions/payments
// only in myPaymentActions.js, each once, behind one lock and never sent again; no operator id and no PIN sent, no password field;
// the price shown sent; emptied with the tab (one subscriptionPanel.clear()); api.js, store.js and api.test.js re-pinned.
// B2 (backend phase): the subscription gate. PATCH /subscriptions/gate (setSubscriptionGate) only in subscriptionActions.js, once,
// only when gateChoice says 'change' (subscription.gate.change, its own action); a third PIN field (the gate form), emptied at
// once; nothing in the operator's payment files touches the gate. B1's refusal codes in words (subscriptionRules.js
// newBusinessText, used by roundActions.js and saleActions.js); the fake sales backend hands SaleService an entitled reader.
// api.js, roundActions.js, saleActions.js, test/api.test.js and test/fakeSalesBackend.js re-pinned.
// Redesign UI-1 (approved 1A, 4A, 5A, 6A): the design system and frame. dashboard.css rewritten (its new base pinned below, the
// P5-C pattern block still appended unchanged); icons.js holds fixed SVG path data that dom.js svgIcon alone builds with
// createElementNS (paths only, fixed attributes); dom.js allows aria-current and aria-expanded; the sidebar marks the current
// tab with aria-current="page"; the header shows the TV window state only. dom.js, navView.js, shellView.js, fakeDom.js and the
// tests that read the tab or TV words re-pinned; the SVG namespace in dom.js is the one address-like name allowed in code.
// Redesign UI-2 (approved 2A, 3A): one notification system. dashboard.js notify (say is the same function) records each
// notification in notifications.js and shows it as a toast (store.js keeps the newest three, each with an id); a success closes
// after five seconds by the one timer in notifications.js; the history (newest 50: type, message, time) is kept in the tab's
// session storage under one key, by notifications.js only; notificationView.js is the bell and its panel. store.js,
// shellView.js, fakeDom.js, account.flow.test.js and dashboard.css re-pinned. Owner decisions: the history keeps a safe version
// (cartela codes and the operator id operatorActions.js names are masked; the toast keeps the original); the bell names its
// panel with aria-controls (dom.js allows it) and a click outside closes it. dom.js and operatorActions.js re-pinned.
// B3d: Physical operator accounts. Two sign-ins on one screen (loginView.js): Operator, the physicalbackend's POST /auth/login
// through session.js loginOperator, and Main Admin, the admin login unchanged. The forced and the normal password change
// (passwordView.js, passwordActions.js: POST /auth/password once, the new token through session.replaceToken in the same epoch;
// a temporary password allows nothing else). The main admin's Operator accounts section on the Settings tab (accountAdminView.js,
// accountAdminActions.js, accountAdminRules.js: the list, create and reset, each once behind one lock); a temporary password only
// in that section, never in the store, a message or the notification history. Every password and PIN field emptied on submit,
// session change, tab exit and pagehide (B3d's own second pagehide listener). 403 account_disabled, account_suspended and
// password_change_required end the session (api.js). dashboard.css appends .auth-* rules; the UI-3 pending accounts placeholder
// is removed from operatorView.js. api.js, session.js, store.js, loginView.js, operatorView.js and test/api.test.js re-pinned.
// W1e: claims and the detected win (claimRules.js, claimActions.js, claimView.js and their tests). The claim calls (GET and POST
// /rounds/:id/claims) only in claimActions.js, the check behind one lock and never sent again by itself; the card on the Round tab
// below the winning patterns card shows the candidate cartela numbers, codes, patterns and the completing ball (D9: never a player,
// a seller or a request id) and Confirm and Reject disabled, with no handler (the main admin's decision is W2). win.detected,
// claim.checked and claim.duplicate reload the board ('claims'); a reconnect reloads it with every other part. The cartela field is
// emptied on a session change, tab exit and pagehide. The backend's W1 state win_pending in api.js, rules.js, events.js and
// overviewView.js (its label). api.js, rules.js, events.js, overviewView.js, test/api.test.js and test/events.test.js re-pinned.
import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync, readdirSync } from 'node:fs';
import { validateConfig } from '../config.js';

const DIR = new URL('../', import.meta.url);
const read = (f) => readFileSync(new URL(f, DIR), 'utf8');
const sha = (url) => createHash('sha256').update(readFileSync(url)).digest('hex');
const code = (f) => read(f).replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:'"`\\])\/\/[^\n]*/g, '$1'); // comments out (not :// in strings)
const JS = readdirSync(DIR).filter((f) => f.endsWith('.js')).sort();
const HTML = read('index.html');
const CSP = "default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self'; connect-src http://localhost:4100 http://127.0.0.1:4599; base-uri 'none'; form-action 'none'";
const meta = (name) => new RegExp(`<meta name="${name}" content="([^"]*)">`).exec(HTML)?.[1];
const FROZEN_CSS_BYTES = 34291; // dashboard.css after redesign UI-4 (UI-3 final 31261 bytes, 78754c08; UI-3 completion pass 31144, eaaf3750; UI-3 first pass 30780, 85cd36e1; UI-2 27095, ce417613; UI-1 22806, ca328a8d; S4-UI-1 15721, 8e50ac33)
const FROZEN_CSS_SHA = '23772bd36c4cf11dd4ccdf31fa8230914462ca86fcd94d44b4c1b8ad33e9a559';
/**
 * P5-C (C-5): true when every rule of `css` styles only .pattern-* classes (B3d: or .auth-* classes): each selector a list of
 * compounds made of .pattern-* or .auth-* classes (an optional :hover, :focus, :focus-visible, :active, :checked or :disabled), joined by spaces or >, + or
 * ~; declarations with no nested block or at-rule; and no at-rule but one level of @media (min|max-width: Npx) around such
 * rules. Comments are dropped first; an unclosed comment or block is refused.
 * @param {string} text
 */
function patternOnlyCss(text) {
  const css = text.replace(/\/\*[\s\S]*?\*\//g, ' ');
  if (css.includes('/*') || css.includes('*/')) return false;
  const COMPOUND = /^(\.(pattern|auth)-[a-z0-9][a-z0-9-]*)+(:(hover|focus|focus-visible|active|checked|disabled))?$/; // B3d: .auth-*
  const MEDIA = /^@media\s*\((min|max)-width:\s*\d+px\)$/;
  const selectorOk = (s) => s.split(',').every((one) => one.trim() !== '' && one.trim().split(/\s*[>+~]\s*|\s+/).every((p) => COMPOUND.test(p)));
  let i = 0;
  /** @param {boolean} inMedia @returns {boolean} */
  const rules = (inMedia) => {
    for (;;) {
      while (i < css.length && /\s/.test(css[i])) i += 1;
      if (i >= css.length) return !inMedia;
      if (css[i] === '}') {
        i += 1;
        return inMedia;
      }
      const open = css.indexOf('{', i);
      if (open < 0) return false;
      const prelude = css.slice(i, open).trim();
      i = open + 1;
      if (prelude.startsWith('@')) {
        if (inMedia || !MEDIA.test(prelude) || !rules(true)) return false;
        continue;
      }
      if (prelude.includes('}') || !selectorOk(prelude)) return false;
      const close = css.indexOf('}', i);
      if (close < 0 || /[{@]/.test(css.slice(i, close))) return false;
      i = close + 1;
    }
  };
  return rules(false);
}

describe('dashboard page source rules', () => {
  test('the dashboard files are exactly the approved S3a, S3b, S3c, S3d-1, S3d-2a, S3d-2b, S3e-1, S3e-2, S3e-3, S3e-4, S3e-5, P5-C, P5-D, P5-E, Subscriptions, operator payment and B3d modules and tests', () => {
    assert.deepEqual(JS, ['accountAdminActions.js', 'accountAdminRules.js', 'accountAdminView.js', 'accountView.js', 'api.js', 'autoDraw.js', 'autoDrawRules.js', 'cancelActions.js', 'cancelRules.js', 'cancelView.js', 'cartelaActions.js', 'cartelaRules.js', 'cartelaView.js', 'claimActions.js', 'claimRules.js', 'claimView.js', 'components.js', 'config.js', 'dashboard.js', 'dom.js', 'events.js', 'heartbeatWorker.js', 'historyActions.js', 'historyRules.js', 'historyView.js', 'icons.js', 'keyedEntry.js', 'loginView.js', 'moneyActions.js', 'moneyRules.js', 'moneyView.js', 'myPaymentActions.js', 'myPaymentRules.js', 'myPaymentView.js', 'navView.js', 'notificationView.js', 'notifications.js', 'operatorActions.js', 'operatorRules.js', 'operatorView.js', 'overviewView.js', 'passwordActions.js', 'passwordView.js', 'patternActions.js', 'patternRules.js', 'patternView.js', 'pinActions.js', 'pinRules.js', 'recordActions.js', 'recordRules.js', 'recordView.js', 'roundActions.js', 'roundView.js', 'rules.js', 'saleActions.js', 'saleRules.js', 'saleView.js', 'session.js', 'settingsActions.js', 'settingsRules.js', 'settingsView.js', 'shellView.js', 'store.js', 'subscriptionActions.js', 'subscriptionRules.js', 'subscriptionView.js', 'timeFormat.js', 'tvControl.js', 'winCheck.js']);
    assert.deepEqual(readdirSync(DIR).filter((f) => !f.endsWith('.js')).sort(), ['dashboard.css', 'index.html', 'test', 'tsconfig.json']);
    assert.deepEqual(readdirSync(new URL('test/', DIR)).sort(), [
      'account.flow.test.js', 'accountAdminActions.test.js', 'accountAdminRules.test.js', 'accountAdminView.test.js', 'accountView.test.js', 'api.test.js', 'auth.flow.test.js', 'auto.flow.test.js', 'autoDraw.test.js', 'autoDrawRules.test.js', 'cancel.flow.test.js', 'cancelActions.test.js', 'cancelRules.test.js', 'cancelView.test.js', 'cartelaActions.test.js', 'cartelaRules.test.js', 'cartelaView.test.js', 'cartelas.flow.test.js', 'claimActions.test.js', 'claimRules.test.js', 'claimView.test.js', 'claims.flow.test.js', 'components.test.js', 'config.test.js', 'dashboardPage.static.test.js', 'events.test.js', 'fakeAccessBackend.js', 'fakeAuthBackend.js', 'fakeBackend.js', 'fakeCancelBackend.js', 'fakeCartelaBackend.js', 'fakeDom.js', 'fakeHistoryBackend.js', 'fakeOperatorBackend.js', 'fakePatternBackend.js', 'fakeSalesBackend.js', 'fakeSettingsBackend.js', 'fakeWorker.js', 'gate.test.js', 'heartbeatWorker.test.js', 'history.flow.test.js', 'historyActions.test.js', 'historyRules.test.js', 'historyView.test.js', 'keyed.flow.test.js', 'keyedEntry.test.js', 'live.test.js', 'moneyActions.test.js', 'moneyRules.test.js', 'moneyView.test.js', 'myPaymentActions.test.js', 'myPaymentRules.test.js', 'myPaymentView.test.js', 'navView.test.js', 'notificationView.test.js', 'notifications.flow.test.js', 'notifications.test.js', 'operatorActions.test.js', 'operatorRules.test.js', 'operatorSession.test.js', 'operatorView.test.js', 'operators.flow.test.js', 'patternActions.test.js', 'patternRules.test.js', 'patternView.test.js', 'patterns.flow.test.js', 'pinActions.test.js', 'pinRules.test.js', 'recordActions.test.js', 'recordRules.test.js', 'recordView.test.js', 'round.flow.test.js', 'roundActions.test.js', 'roundView.test.js', 'rules.test.js', 'saleActions.test.js', 'saleRules.test.js', 'saleView.test.js', 'sales.flow.test.js', 'session.test.js', 'settings.flow.test.js', 'settingsActions.test.js', 'settingsInterval.test.js', 'settingsRules.test.js', 'settingsView.test.js', 'store.test.js', 'subscriptionActions.test.js', 'subscriptionRules.test.js', 'subscriptionView.test.js', 'timeFormat.test.js', 'tvControl.test.js', 'ui3.flow.test.js', 'ui4.test.js', 'uiFrame.test.js', 'views.test.js', 'winCheck.test.js',
    ]);
    for (const f of JS) {
      assert.match(read(f), /^\/\/ @ts-check\n/, `${f} is type-checked`);
      assert.equal(read(f).includes('\r'), false, `${f}: LF only`);
    }
  });

  test('no unexpected characters in any dashboard file: no control, invisible or bidirectional characters; only … and — outside ASCII', () => {
    const files = [...JS, 'index.html', 'dashboard.css', 'tsconfig.json', ...readdirSync(new URL('test/', DIR)).map((t) => `test/${t}`)];
    const allowed = new Set([0x2026, 0x2014]); // … and — in operator-facing text
    for (const f of files) {
      for (const [i, ch] of [...read(f)].entries()) {
        const cp = /** @type {number} */ (ch.codePointAt(0));
        if (cp === 0x0a || (cp >= 0x20 && cp <= 0x7e)) continue;
        assert.ok(allowed.has(cp), `${f}: unexpected character U+${cp.toString(16).toUpperCase().padStart(4, '0')} at index ${i}`);
      }
    }
  });

  test('the CSP, the referrer policy and the local profile, which config.js accepts', () => {
    const csp = /<meta http-equiv="Content-Security-Policy" content="([^"]*)">/.exec(HTML)?.[1];
    assert.equal(csp, CSP);
    assert.match(HTML, /<meta name="referrer" content="no-referrer">/);
    assert.equal(meta('physical-api-base'), 'http://localhost:4100');
    assert.equal(meta('physical-admin-login'), 'http://127.0.0.1:4599/api/admin/login');
    assert.equal((HTML.match(/http-equiv=/g) ?? []).length, 1);
    const r = validateConfig({ apiBase: meta('physical-api-base'), adminLogin: meta('physical-admin-login'), csp, pageOrigin: 'http://localhost:5173' });
    assert.equal(r.ok, true, JSON.stringify(r));
    assert.doesNotMatch(HTML, /https:\/\//, 'no production value in the project copy (deployment stage)');
  });

  test('one module script and one stylesheet, nothing inline, nothing external', () => {
    assert.deepEqual(HTML.match(/<script\b[^>]*>/g), ['<script type="module" src="dashboard.js">']);
    assert.match(HTML, /<script type="module" src="dashboard.js"><\/script>/);
    assert.deepEqual(HTML.match(/<link\b[^>]*>/g), ['<link rel="stylesheet" href="dashboard.css">']);
    assert.doesNotMatch(HTML, /<style|\sstyle=|\son[a-z]+=|javascript:|<iframe|<object|<embed|<img|<form/i);
    const css = read('dashboard.css');
    assert.doesNotMatch(css, /url\(|@import|expression\(|behavior:|-moz-binding/i);
    // redesign UI-1: the SVG namespace in dom.js is a name, not an address; it is the one such string allowed, once, in dom.js only
    assert.equal((read('dom.js').match(/http:\/\/www\.w3\.org\/2000\/svg/g) ?? []).length, 1, 'dom.js names the SVG namespace once');
    for (const f of JS) assert.doesNotMatch(f === 'dom.js' ? code(f).replace("'http://www.w3.org/2000/svg';", "'';") : code(f), /https?:\/\//, `${f}: no server address in code (config.js reads them from the page)`);
  });

  test('text-only rendering: no markup APIs, no event attributes, no dynamic code', () => {
    for (const f of JS) {
      const c = code(f);
      assert.doesNotMatch(c, /innerHTML|outerHTML|insertAdjacentHTML|document\.write|createContextualFragment|DOMParser|srcdoc/, f);
      assert.doesNotMatch(c, /\beval\(|new Function|setAttribute\(\s*['"`]on|\.on[a-z]+\s*=(?!=)/, f);
      assert.doesNotMatch(c, /setAttribute\(\s*['"`](href|src|style|action|formaction)['"`]/, f);
    }
    for (const f of ['notificationView.js', 'notifications.js', 'loginView.js', 'overviewView.js', 'shellView.js', 'dashboard.js', 'events.js', 'navView.js', 'roundView.js', 'roundActions.js', 'cartelaRules.js', 'cartelaActions.js', 'cartelaView.js', 'saleRules.js', 'saleActions.js', 'saleView.js', 'pinRules.js', 'pinActions.js', 'accountView.js', 'settingsRules.js', 'settingsActions.js', 'settingsView.js', 'cancelRules.js', 'cancelActions.js', 'cancelView.js', 'operatorRules.js', 'operatorActions.js', 'operatorView.js', 'patternRules.js', 'patternActions.js', 'patternView.js', 'autoDraw.js', 'autoDrawRules.js', 'heartbeatWorker.js', 'components.js', 'timeFormat.js', 'claimRules.js', 'claimActions.js', 'claimView.js']) assert.doesNotMatch(code(f), /createElement\(|createTextNode\(/, `${f} builds elements through dom.js only`);
  });

  test('no storage, cookies, cross-window messages, logging or URL state', () => {
    // UI-2: the tab's session storage is read in notifications.js only, in one place (storageOf), and nowhere else
    assert.equal((code('notifications.js').match(/sessionStorage/g) ?? []).length, 1, 'notifications.js names session storage once');
    for (const f of JS) {
      const c = f === 'notifications.js' ? code(f).replace('.sessionStorage;', '.SESSION_STORE;') : code(f);
      assert.doesNotMatch(c, /localStorage|sessionStorage|indexedDB|caches\.|document\.cookie|cookieStore/, f);
      assert.doesNotMatch(c, /BroadcastChannel|MessageChannel|onmessage|SharedWorker|serviceWorker/, f);
      if (f !== 'heartbeatWorker.js') assert.doesNotMatch(c, /postMessage/, `${f}: only the heartbeat worker posts a message (P5-E)`);
      if (f !== 'heartbeatWorker.js' && f !== 'autoDraw.js') assert.doesNotMatch(c, /addEventListener\(\s*'message'|\bWorker\b/, `${f}: worker messages only in autoDraw.js and heartbeatWorker.js`);
      assert.doesNotMatch(c, /console\.|debugger/, f);
      assert.doesNotMatch(c, /location\.(search|hash|href|assign|replace)|history\.(push|replace)State|URLSearchParams/, f);
    }
  });

  test('who may do what: requests only in api.js and session.js, window.open only in tvControl.js, the getter only in session.js', () => {
    for (const f of JS) {
      const c = code(f);
      if (!['api.js', 'session.js'].includes(f)) assert.doesNotMatch(c, /\bfetch\(|XMLHttpRequest|EventSource|WebSocket|sendBeacon/, `${f} sends no request`);
      if (f !== 'tvControl.js') assert.doesNotMatch(c, /\b(window|win|self|top|parent)\.open\(|\bopen\(\s*['"`]/, `${f} opens no window`);
      if (f !== 'session.js') assert.doesNotMatch(c, /physicalTvSession|defineProperty/, `${f} does not touch the TV getter`);
      assert.doesNotMatch(c, /\bopener\b|noopener/, `${f}: the TV reads the opener, the dashboard never does`);
      if (f !== 'events.js') assert.doesNotMatch(c, /from '\.\.\/tv\/|import\(\s*['"`]\.\.\/tv\//, `${f}: no TV module imported (events.js is the only one)`);
    }
    assert.deepEqual(code('events.js').match(/from '\.\.\/tv\/[^']*'|import\(\s*['"`]\.\.\/tv\/[^'"`]*['"`]/g), ["from '../tv/tvStream.js'"], 'events.js imports the frozen tvStream.js and no other TV module');
    assert.equal((code('dashboard.js').match(/createLiveUpdates\(/g) ?? []).length, 1, 'one live-update controller');
    assert.match(code('dashboard.js'), /url: `\$\{cfg\.apiBase\}\/events`,/, 'the stream address comes from the configured API base');
    assert.doesNotMatch(code('dashboard.js'), /createTvStream\(|tvStream/, 'dashboard.js reaches the stream only through events.js');
    assert.match(code('dashboard.js'), /startDashboard\(\{ doc: document, win: window, config: readConfig\(document, location\.origin\), live: \{\} \}\);/, 'the page turns the live stream on');
    assert.match(code('tvControl.js'), /opts\.win\.open\(TV_URL, TV_WINDOW_NAME, TV_FEATURES\)/);
    assert.match(code('tvControl.js'), /TV_URL = '\/tv\/index\.html'/);
    assert.equal((code('dashboard.js').match(/exposeToTv\(/g) ?? []).length, 1);
    for (const f of JS) {
      const c = code(f);
      if (f !== 'tvControl.js' && f !== 'heartbeatWorker.js' && f !== 'autoDraw.js' && f !== 'notifications.js') assert.doesNotMatch(c, /setInterval|setTimeout|requestAnimationFrame/, `${f}: no timer`);
    }
    assert.equal((code('tvControl.js').match(/setInterval\(/g) ?? []).length, 1, 'one timer: the TV window watch');
    assert.equal((code('heartbeatWorker.js').match(/setInterval\(/g) ?? []).length, 1, 'P5-E: one timer, the heartbeat worker');
    assert.doesNotMatch(code('heartbeatWorker.js'), /setTimeout|requestAnimationFrame/);
    assert.equal((code('autoDraw.js').match(/setTimeout\(/g) ?? []).length, 1, 'T5.1: one timer, the retry of a failed status read');
    assert.equal((code('autoDraw.js').match(/clearTimeout\(/g) ?? []).length, 1);
    assert.doesNotMatch(code('autoDraw.js'), /setInterval|requestAnimationFrame/);
    assert.equal((code('notifications.js').match(/setTimeout\(/g) ?? []).length, 1, 'UI-2: one timer, the success toast');
    assert.equal((code('notifications.js').match(/clearTimeout\(/g) ?? []).length, 1);
    assert.doesNotMatch(code('notifications.js'), /setInterval|requestAnimationFrame/);
  });

  test('no automatic drawing, winner declaration, settlement, payout or sale voiding', () => {
    for (const f of JS) {
      const c = code(f);
      assert.doesNotMatch(c, /declareWin|declare_win|\bsettle\(|settlement\(|voidSale|\bvoid[A-Z]\w*\(|payout\(|autoDraw\(/, f);
      if (f !== 'settingsRules.js') assert.doesNotMatch(c, /auto_draw_interval/, `${f}: the interval key is named only in settingsRules.js`);
      const w2 = f === 'api.js' ? c.replace(/\/win\/(confirm|reject)\b/g, '').replace(/'GET \/rounds\/:roundId\/win'|\/win`, winView, o\)/g, '').replace(/'GET \/rounds\/:roundId\/win-check'|\/win-check`, winCheckView, o\)/g, '').replace(/\/(payouts|refunds)\/(:payoutId|:refundId|\$\{idSegment\(id, '(payoutId|refundId)'\)\})\/paid\b/g, '') : c; // W2: the main admin's decision; P5-H: recording a payout or refund paid; in api.js only
      assert.doesNotMatch(w2, /\/win\b|\/settle\b|\/void\b|\/payout\b|\/refund/, f);
    }
    for (const f of ['dashboard.js', 'loginView.js', 'overviewView.js', 'shellView.js', 'tvControl.js', 'dom.js', 'events.js', 'navView.js', 'roundView.js', 'cartelaRules.js', 'cartelaActions.js', 'cartelaView.js', 'saleRules.js', 'saleView.js', 'pinRules.js', 'pinActions.js', 'accountView.js', 'settingsRules.js', 'settingsActions.js', 'settingsView.js', 'cancelRules.js', 'cancelView.js', 'operatorRules.js', 'operatorActions.js', 'operatorView.js', 'historyRules.js', 'historyActions.js', 'historyView.js', 'patternRules.js', 'patternActions.js', 'patternView.js', 'keyedEntry.js', 'claimRules.js', 'claimActions.js', 'claimView.js']) assert.doesNotMatch(code(f), /drawNext|drawKeyed|createRound|startRound|sell\(/, `${f}: no game action in S3b, S3c or a view`);
    for (const f of JS) assert.doesNotMatch(code(f), /new Audio\(|\.play\(|AudioContext/, `${f}: the dashboard plays no sound`);
  });

  test('S3d-1: round and draw calls only in roundActions.js; the offered modes only; the views send nothing and say nothing about the TV', () => {
    const CALLS = /\b(createRound|startRound|pauseRound|resumeRound|drawNext|drawKeyed)\(/g;
    for (const f of JS) if (f !== 'roundActions.js') assert.doesNotMatch(code(f), CALLS, `${f}: no round or draw call`);
    assert.deepEqual([...new Set(code('roundActions.js').match(CALLS))].sort(), ['createRound(', 'drawKeyed(', 'drawNext(', 'pauseRound(', 'resumeRound(', 'startRound('], 'each call in one place');
    for (const f of ['navView.js', 'roundView.js', 'roundActions.js']) {
      assert.doesNotMatch(code(f), /from '\.\/api\.js'|from '\.\/session\.js'|from '\.\/tvControl\.js'/, `${f}: the api is handed in, never imported`);
      assert.doesNotMatch(code(f), /'auto'|"auto"|`auto`/, `${f}: no automatic draw mode`);
      assert.doesNotMatch(code(f), /\bTV\b|television/i, `${f}: nothing about the TV screen`);
    }
    assert.match(code('roundActions.js'), /!OFFERED_DRAW_MODES\.includes\(mode\)\) return Promise\.resolve\(false\);/, 'create sends only an offered mode');
    assert.match(code('roundView.js'), /OFFERED_DRAW_MODES\.map\(/, 'the create buttons are the offered modes');
    assert.match(code('roundActions.js'), /if \(store\.isLatest\(t\)\) store\.update\(\(s\) => withBusy\(s, ROUND_BUSY, false\)\);/, 'the lock is released only by the latest ticket');
    assert.equal((code('roundActions.js').match(/withBusy\(s, ROUND_BUSY,/g) ?? []).length, 2, 'one lock: set once, released once');
  });

  test('S3d-2a: registration only in cartelaActions.js; the sales list only there and in saleActions.js; nothing unregisters, deletes, voids or refunds', () => {
    for (const f of JS) {
      const c = code(f);
      if (!['api.js', 'cartelaActions.js'].includes(f)) assert.doesNotMatch(c, /registerCartelas\(/, `${f}: registers no cartela`);
      if (!['api.js', 'cartelaActions.js', 'saleActions.js'].includes(f)) assert.doesNotMatch(c, /\bapi\.sales\(/, `${f}: reads no sales list`);
      if (!['api.js', 'saleActions.js'].includes(f)) assert.doesNotMatch(c, /\.sell\(/, `${f}: sells nothing`);
      const paid = f === 'moneyActions.js' ? c.replace(/\bapi\.payRefund\(/g, '') : c; // P5-H: recording a refund paid, never issuing one
      assert.doesNotMatch(paid, /unregister\w*\(|deleteCartela|removeCartela|refund\w*\(|method: 'DELETE'/i, `${f}: no unregister, delete or refund`);
    }
    assert.equal((code('cartelaActions.js').match(/api\.registerCartelas\(/g) ?? []).length, 1, 'one registration call');
    for (const f of ['cartelaRules.js', 'cartelaActions.js', 'cartelaView.js']) {
      assert.doesNotMatch(code(f), /registeredBy|soldBy|playerLabel|clientRequestId|createdBy/, `${f}: no account id or player label is kept or shown`);
      assert.doesNotMatch(code(f), /from '\.\/api\.js'|from '\.\/session\.js'|from '\.\/tvControl\.js'/, `${f}: the api is handed in, never imported`);
      assert.doesNotMatch(code(f), /\bTV\b|television/i, `${f}: nothing about the TV screen`);
    }
    assert.doesNotMatch(code('cartelaView.js'), /\bapi\b/, 'the view makes no request');
    assert.match(code('cartelaActions.js'), /patch\(\{ sold: \{ roundId: r\.roundId, numbers: r\.sales\.map\(\(x\) => x\.cartelaNumber\) \} \}\);/, 'only the sold numbers are kept');
    assert.match(code('cartelaActions.js'), /if \(store\.isLatest\(t\)\) store\.update\(\(s\) => withBusy\(s, REGISTER_BUSY, false\)\);/, 'the lock is released only by the latest ticket');
    assert.equal((code('cartelaActions.js').match(/withBusy\(s, REGISTER_BUSY,/g) ?? []).length, 4, 'one lock: set and released in send and in checkAgain');
  });

  test('S3d-2b: one sale call, in saleActions.js, behind one lock; sellers compared and dropped there; no label in a message; views send nothing', () => {
    assert.equal((code('saleActions.js').match(/\.sell\(/g) ?? []).length, 1, 'one sale call');
    assert.match(code('saleActions.js'), /const r = await api\.sell\(a\.roundId, a\.body, \{\}\);/, "the attempt's own round and frozen body");
    assert.match(code('saleActions.js'), /body: Object\.freeze\(\{ cartela: c\.cartelaNumber, playerLabel: c\.playerLabel, clientRequestId: id \}\)/, 'the exact body, frozen');
    assert.equal((code('saleActions.js').match(/newRequestId\(\)/g) ?? []).length, 1, 'a request id is made in one place: a new attempt');
    assert.match(code('saleActions.js'), /if \(store\.isLatest\(t\)\) store\.update\(\(s\) => withBusy\(s, SALE_BUSY, false\)\);/, 'the lock is released only by the latest ticket');
    assert.equal((code('saleActions.js').match(/withBusy\(s, SALE_BUSY,/g) ?? []).length, 4, 'one lock: set and released in send and in check');
    assert.equal((code('saleActions.js').match(/store\.begin\(\x60sale-check:\$\{\(checks \+= 1\)\}\x60\)/g) ?? []).length, 2, 'every check has its own ticket: only a reset makes it stale');
    assert.match(code('saleActions.js'), /patch\(\{ attempt: null, discarded: \[\.\.\.saleStateOf\(store\.get\(\)\)\.discarded, entry\] \}\);[\s\S]*?return shownRoundId\(store\.get\(\)\) === a\.roundId \? loadSales\(\) : checkRound\(a\.roundId, false\);/, 'set aside: kept first, then loaded');
    for (const f of JS) if (!['api.js', 'saleActions.js'].includes(f)) assert.doesNotMatch(code(f), /soldBy/, `${f}: sees no seller account`);
    assert.equal((code('saleActions.js').match(/soldBy/g) ?? []).length, 1, 'soldBy is read once, to compare it');
    for (const f of ['saleRules.js', 'saleActions.js', 'saleView.js']) {
      assert.doesNotMatch(code(f), /\$\{[^}]*playerLabel/, `${f}: no player label in a message`);
      assert.doesNotMatch(code(f), /from '\.\/api\.js'|from '\.\/session\.js'|from '\.\/tvControl\.js'/, `${f}: the api is handed in, never imported`);
      assert.doesNotMatch(code(f), /\bTV\b|television/i, `${f}: nothing about the TV screen`);
      assert.doesNotMatch(code(f), /tenant|organi[sz]ation|venueId/i, `${f}: no tenant code`);
    }
    assert.doesNotMatch(code('saleView.js'), /\bapi\b/, 'the view makes no request');
    assert.match(code('dashboard.js'), /saleActions\.checkDiscarded\(view === 'sales'\), /, 'every sales refresh checks the sales set aside, on every tab');
    assert.match(code('dashboard.js'), /onSubmitSale: \(cartela, playerLabel\) => saleActions\.submit\(cartela, playerLabel\),/);
  });

  test('S3e-1: the PIN calls only in pinActions.js, behind one lock; no PIN kept, shown or said; password fields emptied every time', () => {
    const PIN_CALLS = /\bapi\.(pinStatus|setPin|changePin)\(/g;
    for (const f of JS) if (f !== 'pinActions.js') assert.doesNotMatch(code(f), PIN_CALLS, `${f}: no PIN request`);
    assert.deepEqual(code('pinActions.js').match(PIN_CALLS), ['api.pinStatus(', 'api.setPin(', 'api.changePin('], 'each PIN call once');
    assert.match(code('pinActions.js'), /\(\) => api\.setPin\(newPin, \{\}\)/, 'the new PIN goes straight to api.js');
    assert.match(code('pinActions.js'), /\(\) => api\.changePin\(currentPin, newPin, \{\}\)/, 'both PINs go straight to api.js');
    assert.match(code('pinActions.js'), /if \(store\.isLatest\(t\)\) store\.update\(\(s\) => withBusy\(s, PIN_BUSY, false\)\);/, 'the lock is released only by the latest ticket');
    assert.equal((code('pinActions.js').match(/withBusy\(s, PIN_BUSY,/g) ?? []).length, 2, 'one lock: set once, released once');
    assert.equal((code('pinActions.js').match(/store\.begin\(PIN_BUSY\)/g) ?? []).length, 1, 'one ticket for every PIN request');
    for (const f of ['pinRules.js', 'pinActions.js', 'accountView.js']) {
      const c = code(f);
      assert.doesNotMatch(c, /\$\{[^}]*(newPin|currentPin|repeat|\.value)/, `${f}: no PIN in a message or text`);
      assert.doesNotMatch(c, /(store\.(set|update|commit)|withMessage|say|textContent =)[^;]*\b(newPin|currentPin)\b/, `${f}: no PIN in the store, a message or the page`);
      assert.doesNotMatch(c, /sessionInfo:|pinSet:/, `${f}: sessionInfo is never replaced`);
      assert.doesNotMatch(c, /attemptsLeft|remainingAttempts|attempts\[/, `${f}: no attempt count (the backend gives none)`);
      assert.doesNotMatch(c, /from '\.\/api\.js'|from '\.\/session\.js'|from '\.\/tvControl\.js'/, `${f}: the api is handed in, never imported`);
      assert.doesNotMatch(c, /\bTV\b|television/i, `${f}: nothing about the TV screen`);
      assert.doesNotMatch(c, /tenant|organi[sz]ation|venueId/i, `${f}: no tenant code`);
    }
    assert.doesNotMatch(code('accountView.js'), /\bapi\b/, 'the view makes no request');
    assert.equal((code('accountView.js').match(/el\(doc, 'input'/g) ?? []).length, 1, 'one way to make an input: pinField');
    assert.match(code('accountView.js'), /attrs: \{ id, name: id, type: 'password', inputmode: 'numeric', autocomplete, spellcheck: 'false', maxlength: String\(PIN_LENGTH\), 'data-role': id \},/, 'a PIN field is a password field');
    assert.equal((code('accountView.js').match(/= pinField\(doc, /g) ?? []).length, 5, 'five PIN fields');
    assert.equal((code('accountView.js').match(/clear\(\);\s*\n\s*const c = check(Set|Change)Input\(/g) ?? []).length, 2, 'both forms empty every field at once');
    assert.equal((code('dashboard.js').match(/sessionInfo:/g) ?? []).length, 1, 'sessionInfo is set at sign-in only');
    assert.match(code('dashboard.js'), /live\?\.stop\(\);[^\n]*\n\s*accountPanel\.clear\(\);[^\n]*\n(\s*settingsPanel\.clear\(\);[^\n]*\n)?(\s*cancelCard\.clear\(\);[^\n]*\n)?(\s*patternCard\.clear\(\);[^\n]*\n)?(\s*operatorSection\.clear\(\);[^\n]*\n)?(\s*subscriptionPanel\.clear\(\);[^\n]*\n)?\s*view = 'overview';[^\n]*\n\s*store\.reset\(\);/, 'session change: emptied before the reset');
    assert.match(code('dashboard.js'), /if \(view === 'account'\) accountPanel\.clear\(\);[^\n]*\n(\s*if \(view === 'settings'\) settingsPanel\.clear\(\);[^\n]*\n)?(\s*if \(view === 'subscriptions'\) subscriptionPanel\.clear\(\);[^\n]*\n)?(\s*if \(view === 'money'\) moneyPanel\.clear\(\);[^\n]*\n)?\s*view = id;/, 'leaving the tab: emptied');
    assert.match(code('dashboard.js'), /addEventListener\('pagehide', \(\) => \{\n\s*accountPanel\.clear\(\);/, 'pagehide: emptied');
    assert.equal((code('dashboard.js').match(/accountPanel\.clear\(\)/g) ?? []).length, 3);
  });

  test('S3e-2: settings calls only in settingsActions.js, the save behind one lock and never sent again; the interval main admin only (2026-12-09); no PIN or account id kept, shown or said; emptied every time', () => {
    const CALLS = /\bapi\.(settings|changeSetting)\(/g;
    for (const f of JS) if (f !== 'settingsActions.js') assert.doesNotMatch(code(f), CALLS, `${f}: no settings request`);
    assert.deepEqual(code('settingsActions.js').match(CALLS), ['api.settings(', 'api.changeSetting('], 'each settings call once: a save is never sent again');
    assert.match(code('settingsActions.js'), /await api\.changeSetting\(key, value, expectedVersion, pin, \{\}\)/, 'the PIN goes straight to api.js');
    assert.match(code('settingsActions.js'), /if \(store\.isLatest\(t\)\) store\.update\(\(s\) => withBusy\(s, SETTING_SAVE_BUSY, false\)\);/, 'the lock is released only by the latest ticket');
    assert.equal((code('settingsActions.js').match(/withBusy\(s, SETTING_SAVE_BUSY,/g) ?? []).length, 2, 'one lock: set once, released once');
    assert.equal((code('settingsActions.js').match(/store\.begin\(SETTING_SAVE_BUSY\)/g) ?? []).length, 1, 'one ticket for every save');
    assert.doesNotMatch(code('settingsActions.js'), /\bwhile\s*\(|\bfor\s*\(/, 'no loop: nothing is tried again');
    for (const f of ['settingsRules.js', 'settingsActions.js', 'settingsView.js']) {
      const c = code(f);
      assert.doesNotMatch(c, /\$\{[^}]*(\bpin\b|pinField)/, `${f}: no PIN in a message or text`);
      assert.doesNotMatch(c, /(store\.(set|update|commit)|withMessage|say\(|textContent =)[^;]*\bpin\b/, `${f}: no PIN in the store, a message or the page`);
      assert.doesNotMatch(c, /updatedBy/, `${f}: who changed a setting (an account id) is never kept or shown`);
      assert.doesNotMatch(c, /sessionInfo:|pinSet:/, `${f}: sessionInfo is never replaced`);
      assert.doesNotMatch(c, /from '\.\/api\.js'|from '\.\/session\.js'|from '\.\/tvControl\.js'/, `${f}: the api is handed in, never imported`);
      assert.doesNotMatch(c, /\bTV\b|television/i, `${f}: nothing about the TV screen`);
      assert.doesNotMatch(c, /tenant|organi[sz]ation|venueId/i, `${f}: no tenant code`);
      assert.doesNotMatch(c, /parseFloat|toFixed|Math\.round|Number\.parseFloat/, `${f}: no floating-point percentage`);
    }
    assert.equal((code('settingsRules.js').match(/auto_draw_interval/g) ?? []).length, 1, 'the interval key is named once');
    assert.doesNotMatch(code('settingsView.js'), /\bapi\b/, 'the view makes no request');
    // Owner approval 2026-12-09: the main admin may also change the automatic draw interval. Two saves, each of its own setting with
    // the version shown (a change made meanwhile is refused, never overwritten); two PIN fields, each a password field emptied at once.
    assert.equal((code('settingsView.js').match(/h\.onSave\(/g) ?? []).length, 2, 'two saves: the commission and the interval');
    assert.match(code('settingsView.js'), /h\.onSave\(COMMISSION_KEY, c\.bp, row\.version, f\.pin\)/, 'the commission is saved with the version shown');
    assert.match(code('settingsView.js'), /h\.onSave\(INTERVAL_KEY, c\.ms, row\.version, f\.pin\)/, 'the interval is saved in ms with the version shown');
    assert.equal((code('settingsView.js').match(/type: 'password'/g) ?? []).length, 2, 'two PIN fields, both password fields');
    assert.match(code('settingsView.js'), /const pin = pinField\.value;\n\s*pinField\.value = '';/, 'the commission PIN field is emptied at once on submit');
    assert.match(code('settingsView.js'), /const pin = intervalPinField\.value;\n\s*intervalPinField\.value = '';/, 'the interval PIN field is emptied at once on submit');
    assert.equal((code('settingsView.js').match(/includes\('settings\.change'\)/g) ?? []).length, 1, 'one permission check decides both forms');
    assert.match(code('settingsView.js'), /includes\('settings\.change'\)/, 'the change form only for an account allowed to change settings');
    assert.match(code('dashboard.js'), /accountPanel\.clear\(\);[^\n]*\n\s*settingsPanel\.clear\(\);[^\n]*\n(\s*cancelCard\.clear\(\);[^\n]*\n)?(\s*patternCard\.clear\(\);[^\n]*\n)?(\s*operatorSection\.clear\(\);[^\n]*\n)?(\s*subscriptionPanel\.clear\(\);[^\n]*\n)?\s*view = 'overview';[^\n]*\n\s*store\.reset\(\);/, 'session change: emptied before the reset');
    assert.match(code('dashboard.js'), /if \(view === 'settings'\) settingsPanel\.clear\(\);[^\n]*\n(\s*if \(view === 'subscriptions'\) subscriptionPanel\.clear\(\);[^\n]*\n)?(\s*if \(view === 'money'\) moneyPanel\.clear\(\);[^\n]*\n)?\s*view = id;/, 'leaving the tab: emptied');
    assert.match(code('dashboard.js'), /addEventListener\('pagehide', \(\) => \{\n\s*accountPanel\.clear\(\);[^\n]*\n\s*settingsPanel\.clear\(\);/, 'pagehide: emptied');
    assert.equal((code('dashboard.js').match(/settingsPanel\.clear\(\)/g) ?? []).length, 3);
  });

  test('S3e-3: the cancel call only in cancelActions.js, once, behind the round lock and never sent again; the reason checked as the backend checks it; one reload source; no PIN or typed reason kept, shown or said; emptied every time', () => {
    for (const f of JS) if (!['api.js', 'cancelActions.js'].includes(f)) assert.doesNotMatch(code(f), /\bcancelRound\(/, `${f}: no cancel request`);
    assert.equal((code('cancelActions.js').match(/\bapi\.cancelRound\(/g) ?? []).length, 1, 'one cancel call: a cancel is never sent again');
    assert.match(code('cancelActions.js'), /await api\.cancelRound\(roundId, r\.reason, pin, \{\}\)/, 'the checked, trimmed reason; the PIN goes straight to api.js');
    assert.equal((code('cancelActions.js').match(/\bapi\.round\(/g) ?? []).length, 1, 'one read of the round, after an answer that never arrived');
    assert.match(code('cancelActions.js'), /if \(store\.get\(\)\.busy\[ROUND_BUSY\] === true\) return outcome\('busy'\);/, 'no cancel while a round action or a cancel runs');
    assert.match(code('cancelActions.js'), /if \(store\.isLatest\(t\)\) store\.update\(\(s\) => withBusy\(s, ROUND_BUSY, false\)\);/, 'the lock is released only by the latest ticket');
    assert.equal((code('cancelActions.js').match(/withBusy\(s, ROUND_BUSY,/g) ?? []).length, 2, 'the round lock: set once, released once');
    assert.equal((code('cancelActions.js').match(/store\.begin\(/g) ?? []).length, 1, 'one ticket for every cancel');
    assert.match(code('cancelActions.js'), /const t = store\.begin\(CANCEL_BUSY\);/, "its own ticket key: never a round action's ticket");
    assert.doesNotMatch(code('cancelActions.js'), /\bwhile\s*\(|\bfor\s*\(/, 'no loop: nothing is tried again');
    assert.equal((code('cancelActions.js').match(/deps\.reloadOverview\(\)/g) ?? []).length, 1, 'one place reloads the overview');
    assert.match(code('cancelActions.js'), /if \(store\.get\(\)\.connection !== 'live'\) void deps\.reloadOverview\(\);/, 'only while the stream is not live: else its event reloads');
    assert.match(code('cancelRules.js'), /export const CANCEL_REASON_MAX = 500;/);
    assert.match(code('cancelRules.js'), /if \(value\.includes\('\\u0000'\)\) return \{ ok: false, code: 'invalid' \};\n\s*const reason = value\.trim\(\);/, 'NUL checked before trimming, as the backend does');
    assert.match(code('cancelRules.js'), /if \(Array\.from\(reason\)\.length > CANCEL_REASON_MAX\) return \{ ok: false, code: 'too_long' \};/, 'code points, as the backend counts');
    for (const f of ['cancelRules.js', 'cancelActions.js', 'cancelView.js']) {
      const c = code(f);
      assert.doesNotMatch(c, /\$\{[^}]*(\bpin\b|pinField|(?<!\.)\breason\b|reasonField)/, `${f}: no PIN or typed reason in a message or text`);
      assert.doesNotMatch(c, /(store\.(set|update|commit)|withMessage|say\(|textContent =)[^;]*(\bpin\b|\br\.reason\b|reasonField\.value|[(,]\s*reason\s*[,)])/, `${f}: no PIN or typed reason in the store, a message or the page`);
      assert.doesNotMatch(c, /sessionInfo:|pinSet:|createdBy/, `${f}: sessionInfo is never replaced; no account id`);
      assert.doesNotMatch(c, /from '\.\/api\.js'|from '\.\/session\.js'|from '\.\/tvControl\.js'/, `${f}: the api is handed in, never imported`);
      assert.doesNotMatch(c, /\bTV\b|television/i, `${f}: nothing about the TV screen`);
      assert.doesNotMatch(c, /tenant|organi[sz]ation|venueId/i, `${f}: no tenant code`);
      assert.doesNotMatch(c, /refund\w*\(|payout|settle/i, `${f}: nothing is refunded, paid out or settled`);
    }
    assert.doesNotMatch(code('cancelView.js'), /\bapi\b/, 'the view makes no request');
    assert.equal((code('cancelView.js').match(/h\.onCancel\(/g) ?? []).length, 1, 'one cancel');
    assert.match(code('cancelView.js'), /h\.onCancel\(bound\.roundId, bound\.roundNumber, reason, f\.pin\)/, 'the round the form was opened for');
    assert.equal((code('cancelView.js').match(/type: 'password'/g) ?? []).length, 1, 'one PIN field, a password field');
    assert.match(code('cancelView.js'), /const pin = pinField\.value;\n\s*pinField\.value = '';/, 'the PIN field is emptied at once on submit');
    assert.match(code('cancelView.js'), /attrs: \{ id: 'cancel-reason', name: 'cancel-reason', type: 'text', autocomplete: 'off', 'data-role': 'cancel-reason' \},/, 'no maxlength on the reason: a browser counts it in UTF-16 units');
    assert.match(code('dashboard.js'), /accountPanel\.clear\(\);[^\n]*\n\s*settingsPanel\.clear\(\);[^\n]*\n\s*cancelCard\.clear\(\);[^\n]*\n(\s*patternCard\.clear\(\);[^\n]*\n)?(\s*operatorSection\.clear\(\);[^\n]*\n)?(\s*subscriptionPanel\.clear\(\);[^\n]*\n)?\s*view = 'overview';[^\n]*\n\s*store\.reset\(\);/, 'session change: emptied before the reset');
    assert.match(code('dashboard.js'), /if \(view === 'round'\) cancelCard\.clear\(\);[^\n]*\n(\s*if \(view === 'round'\) patternCard\.clear\(\);[^\n]*\n)?\s*if \(view === 'account'\) accountPanel\.clear\(\);/, 'leaving the tab: emptied');
    assert.match(code('dashboard.js'), /addEventListener\('pagehide', \(\) => \{\n\s*accountPanel\.clear\(\);[^\n]*\n\s*settingsPanel\.clear\(\);[^\n]*\n\s*cancelCard\.clear\(\);/, 'pagehide: emptied');
    assert.equal((code('dashboard.js').match(/cancelCard\.clear\(\)/g) ?? []).length, 3);
    assert.match(code('dashboard.js'), /const panels = \{ round: roundTab, /, 'the Round tab: the round panel and the cancel card');
  });

  test('S3e-4: the operator calls only in operatorActions.js, each once, behind one lock and never sent again; 403 and 409 told apart; a reset never claimed after pin_check_unavailable; no PIN kept, shown or said; emptied every time', () => {
    for (const call of ['operators', 'addOperator', 'removeOperator', 'resetOperatorPin']) {
      for (const f of JS) if (f !== 'api.js' && f !== 'operatorActions.js') assert.doesNotMatch(code(f), new RegExp(`\\.${call}\\(`), `${f}: no ${call} call`);
      assert.equal((code('operatorActions.js').match(new RegExp(`\\bapi\\.${call}\\(`, 'g')) ?? []).length, 1, `one ${call} call`);
    }
    const a = code('operatorActions.js');
    assert.match(a, /api\.addOperator\(c\.id, pin, \{\}\)/, 'the trimmed, checked id; the PIN goes straight to api.js');
    assert.match(a, /api\.removeOperator\(id, pin, \{\}\)/);
    assert.match(a, /api\.resetOperatorPin\(id, pin, \{\}\)/);
    assert.equal((a.match(/\bapi\.session\(/g) ?? []).length, 1, 'one read of the own PIN status, after a reset refused with pin_not_set');
    assert.match(a, /if \(store\.get\(\)\.busy\[OPERATOR_BUSY\] === true\) return outcome\('busy'\);/, 'one change at a time');
    assert.match(a, /const t = store\.begin\(OPERATOR_BUSY\);/);
    assert.match(a, /if \(store\.isLatest\(t\)\) store\.update\(\(s\) => withBusy\(s, OPERATOR_BUSY, false\)\);/, 'the lock is released only by the latest ticket');
    assert.equal((a.match(/withBusy\(s, OPERATOR_BUSY,/g) ?? []).length, 2, 'the lock: set once, released once');
    assert.equal((a.match(/store\.begin\(/g) ?? []).length, 2, 'one ticket for a load, one for a change');
    assert.doesNotMatch(a, /\bwhile\s*\(|\bfor\s*\(/, 'no loop: nothing is tried again');
    assert.match(a, /if \(code === 'not_operator' && statusOf\(err\) === 403\) \{\n\s*deps\.notAllowed\(\);/, '403 not_operator: this account signs out');
    assert.match(a, /if \(\(code === 'already_operator' \|\| code === 'not_operator'\) && statusOf\(err\) === 409\) \{/, '409: the allowlist changed; no sign-out');
    assert.match(a, /if \(what === 'reset' && \(outcomeUnknown\(err\) \|\| code === 'pin_check_unavailable'\)\) \{/, 'a reset is unconfirmed after an answer that may follow its commit');
    assert.match(code('operatorRules.js'), /export const OPERATOR_ID = \/\^\[A-Za-z0-9_-\]\{1,64\}\$\/;/, 'only ids an account signs in with');
    assert.match(code('operatorRules.js'), /const id = value\.trim\(\);\n\s*if \(id === ''\) return \{ ok: false, code: 'empty' \};\n\s*if \(!OPERATOR_ID\.test\(id\)\)/, 'trimmed, then checked');
    for (const f of ['operatorRules.js', 'operatorActions.js', 'operatorView.js']) {
      const c = code(f);
      assert.doesNotMatch(c, /\$\{[^}]*(\bpin\b|PinField)/, `${f}: no PIN in a message or text`);
      assert.doesNotMatch(c, /(store\.(set|update|commit)|withMessage|say\(|textContent =)[^;]*(\bpin\b|PinField\.value)/, `${f}: no PIN in the store, a message or the page`);
      assert.doesNotMatch(c, /sessionInfo:|pinSet:|createdBy/, `${f}: sessionInfo is never replaced`);
      assert.doesNotMatch(c, /from '\.\/api\.js'|from '\.\/session\.js'|from '\.\/tvControl\.js'/, `${f}: the api is handed in, never imported`);
      assert.doesNotMatch(c, /\bTV\b|television/i, `${f}: nothing about the TV screen`);
      assert.doesNotMatch(c, /tenant|organi[sz]ation|venueId/i, `${f}: no tenant code`);
      assert.doesNotMatch(c, /refund\w*\(|payout|settle/i, `${f}: nothing is refunded, paid out or settled`);
    }
    const v = code('operatorView.js');
    assert.doesNotMatch(v, /\bapi\b/, 'the view makes no request');
    for (const hd of ['onAdd', 'onRemove', 'onReset']) assert.equal((v.match(new RegExp(`h\\.${hd}\\(`, 'g')) ?? []).length, 1, `one ${hd}`);
    assert.match(v, /h\.onAdd\(c\.id, f\)/, 'the checked id and PIN');
    assert.match(v, /target\.what === 'remove' \? h\.onRemove\(target\.userId, f\) : h\.onReset\(target\.userId, f\)/, 'the entry the form was opened for');
    assert.equal((v.match(/type: 'password'/g) ?? []).length, 2, 'two PIN fields, both password fields');
    assert.match(v, /const pin = addPinField\.value;\n\s*addPinField\.value = '';/, 'the add PIN is emptied at once on submit');
    assert.match(v, /const pin = confirmPinField\.value;\n\s*confirmPinField\.value = '';/, 'the confirm PIN is emptied at once on submit');
    assert.match(v, /attrs: \{ id: 'operator-add-id', name: 'operator-add-id', type: 'text', autocomplete: 'off', spellcheck: 'false', 'data-role': 'operator-add-id' \},/, 'no maxlength: a pasted id with spaces around it is trimmed, not cut');
    const d = code('dashboard.js');
    assert.match(d, /cancelCard\.clear\(\);[^\n]*\n(\s*patternCard\.clear\(\);[^\n]*\n)?\s*operatorSection\.clear\(\);[^\n]*\n(\s*subscriptionPanel\.clear\(\);[^\n]*\n)?\s*view = 'overview';[^\n]*\n\s*store\.reset\(\);/, 'session change: emptied before the reset');
    assert.match(d, /if \(id === view \|\| !TAB_IDS\.includes\(id\)\) return;\n\s*if \(view === 'settings'\) operatorSection\.clear\(\);/, 'leaving the tab: emptied');
    assert.match(d, /cancelCard\.clear\(\);\n(\s*patternCard\.clear\(\);\n)?\s*operatorSection\.clear\(\);\n(\s*subscriptionPanel\.clear\(\);\n)?(\s*moneyPanel\.clear\(\);[^\n]*\n)?\s*live\?\.stop\(\);/, 'pagehide: emptied');
    assert.equal((d.match(/operatorSection\.clear\(\)/g) ?? []).length, 3);
    assert.match(d, /if \(view === 'settings'\) void operatorActions\.open\(\);/, 'loaded when the Settings tab opens');
    assert.match(d, /settings: settingsTab, subscriptions: subscriptionPanel, account: accountTab \};/, 'the Settings tab: the settings panel and the Operators section');
    // B3d: the Account tab is the account panel (S3e-1, unchanged) with the password card below it
    assert.match(d, /const accountTab = \{\n\s*element: el\(doc, 'div', \{ attrs: \{ class: 'auth-tab-panel', 'data-role': 'account-tab' \} \}, accountPanel\.element, passwordCard\.element\),\n[^\n]*\n\s*update: \(s\) => \{\n\s*accountPanel\.update\(s\);/, 'the Account tab: the account panel first, unchanged');
  });

  test('WIN CHECK (owner approval 2026-12-09): one read, GET /rounds/:id/win-check, only in winCheck.js; sent only when pressed; no player, PIN or secret', () => {
    const a = code('winCheck.js');
    assert.deepEqual([...new Set(a.match(/\bapi\.\w+\(/g))], ['api.winCheck('], 'only the one read');
    assert.equal((a.match(/\bapi\.winCheck\(/g) ?? []).length, 1);
    for (const f of JS) if (!['api.js', 'winCheck.js'].includes(f)) assert.doesNotMatch(code(f), /\bapi\.winCheck\(/, `${f}: no winCheck call`);
    assert.doesNotMatch(a, /\bwhile\s*\(|\bfor\s*\(|setTimeout|setInterval/, 'no loop, no timer: nothing is sent again by itself');
    assert.doesNotMatch(a, /from '\.\/api\.js'|from '\.\/session\.js'|from '\.\/tvControl\.js'/, 'the api is handed in, never imported');
    assert.doesNotMatch(a, /\bpin\b|password|token|secret|playerLabel|playerKey|soldBy|createdBy|declaredBy|paidBy|drawnBy/i, 'no PIN, password, token, secret, player or account');
    assert.doesNotMatch(a, /method: '(POST|PATCH|PUT|DELETE)'/, 'sends no change');
    assert.match(code('api.js'), /winCheck: \(\s*id,\s*o\) => get\(`\/rounds\/\$\{idSegment\(id, 'roundId'\)\}\/win-check`, winCheckView, o\),/, 'a GET');
    const v = code('roundView.js');
    assert.match(v, /button\(doc, WIN_CHECK_LABEL, 'round-win-check', \(\) => void h\.onWinCheck\?\.\(\)\)/, 'the button only calls its handler');
    assert.match(v, /has\('round\.resume'\) \? resume : null, checkable \? winCheckButton : null\]/, 'placed right after Resume');
  });

  test('P5-J: the record of an ended round reads only, in recordActions.js: GET /rounds/:id/win, /payments, /reveal and GET /integrity; no player, PIN or secret; hosted below the history details', () => {
    const FILES = ['recordRules.js', 'recordActions.js', 'recordView.js'];
    const a = code('recordActions.js');
    assert.deepEqual([...new Set(a.match(/\bapi\.\w+\(/g))].sort(), ['api.integrity(', 'api.reveal(', 'api.roundPayments(', 'api.roundWin('], 'only the four reads');
    for (const m of ['roundWin', 'roundPayments', 'reveal', 'integrity']) {
      assert.equal((a.match(new RegExp(`\\bapi\\.${m}\\(`, 'g')) ?? []).length, 1, `one ${m} call`);
      for (const f of JS) if (!['api.js', 'recordActions.js'].includes(f)) assert.doesNotMatch(code(f), new RegExp(`\\bapi\\.${m}\\(`), `${f}: no ${m}`);
    }
    assert.doesNotMatch(a, /\bwhile\s*\(|\bfor\s*\(|setTimeout|setInterval/, 'no loop, no timer: nothing is sent again by itself');
    assert.match(a, /if \(store\.isLatest\(t\)\) store\.update\(\(x\) => withBusy\(x, RECORD_BUSY, false\)\);/, 'the lock released only by the latest ticket');
    assert.match(a, /const current = \(\) => store\.isLatest\(t\) && recordStateOf\(store\.get\(\)\)\.roundId === round\.id;/, 'an answer only for the details still open');
    for (const f of FILES) {
      const c = code(f);
      assert.doesNotMatch(c, /from '\.\/api\.js'|from '\.\/session\.js'|from '\.\/tvControl\.js'/, `${f}: the api is handed in, never imported`);
      assert.doesNotMatch(c, /\bpin\b|password|token|secret|playerLabel|playerKey|soldBy|createdBy|declaredBy|paidBy|drawnBy/i, `${f}: no PIN, password, token, secret, player or account`);
      assert.doesNotMatch(c, /method: '(POST|PATCH|PUT|DELETE)'/, `${f}: sends no change`);
    }
    for (const f of ['recordView.js']) {
      assert.doesNotMatch(code(f), /\bapi\b/, 'the view makes no request');
      assert.doesNotMatch(code(f), /'input'|'form'|'textarea'/, 'no field and no form');
    }
    const d = code('dashboard.js');
    assert.match(d, /const recordActions = makeRecordActions\(\{ api, store, notAllowed \}\);/);
    assert.match(d, /\}, recordSection\.element\);/, 'hosted by the history section');
    assert.match(d, /historySection\.update\(s\);\n\s*recordSection\.update\(s\);/);
  });

  test('S3e-5: the round history reads only, in historyActions.js: GET /rounds?limit=50 and GET /rounds/:id/draws, one list load at a time, never sent again; nothing sensitive kept or shown; on the Round tab below the cancel card', () => {
    const FILES = ['historyRules.js', 'historyActions.js', 'historyView.js'];
    const a = code('historyActions.js');
    assert.deepEqual([...new Set(a.match(/\bapi\.\w+\(/g))].sort(), ['api.draws(', 'api.rounds('], 'only the two reads');
    assert.equal((a.match(/\bapi\.rounds\(/g) ?? []).length, 1);
    assert.equal((a.match(/\bapi\.draws\(/g) ?? []).length, 1);
    assert.match(a, /api\.rounds\(HISTORY_LIMIT, \{\}\)/, 'the owner limit');
    assert.match(code('historyRules.js'), /export const HISTORY_LIMIT = 50;/);
    for (const f of JS) if (!['api.js', 'historyActions.js', 'saleActions.js'].includes(f)) assert.doesNotMatch(code(f), /\bapi\.rounds\(/, `${f}: no round list`);
    for (const f of JS) if (!['api.js', 'historyActions.js', 'roundActions.js', 'dashboard.js'].includes(f)) assert.doesNotMatch(code(f), /\bapi\.draws\(/, `${f}: no drawn balls read`);
    assert.match(a, /if \(store\.get\(\)\.busy\[HISTORY_BUSY\] === true\) return 'busy';/, 'one list load at a time');
    assert.match(a, /if \(store\.isLatest\(t\)\) store\.update\(\(s\) => withBusy\(s, HISTORY_BUSY, false\)\);/, 'the list lock released only by the latest ticket');
    assert.match(a, /if \(store\.isLatest\(t\)\) store\.update\(\(s\) => withBusy\(s, HISTORY_DRAWS_BUSY, false\)\);/);
    assert.match(a, /const current = \(\) => store\.isLatest\(t\) && historyDetailOf\(store\.get\(\)\)\?\.round\.id === roundId;/, 'a drawn-ball answer only for the details still open');
    assert.equal((a.match(/store\.begin\(/g) ?? []).length, 2, 'one ticket for the list, one for the drawn balls');
    assert.doesNotMatch(a, /\bwhile\s*\(|\bfor\s*\(/, 'no loop: nothing is tried again');
    assert.match(a, /if \(code === 'not_operator' && statusOf\(err\) === 403\) \{\n\s*deps\.notAllowed\(\);/, '403 not_operator: this account signs out');
    assert.match(a, /balls: d\.draws\.map\(\(x\) => x\.ball\)/, 'only the ball numbers are kept');
    const kept = code('historyRules.js').match(/export function historyRound\(r\) \{[\s\S]*?\n\}\n/)?.[0] ?? '';
    assert.match(kept, /cancelReason: r\.cancelReason,/, 'the kept fields, listed');
    assert.doesNotMatch(kept, /version|drawnBy|\.\.\.r/, 'never the version, nothing copied wholesale');
    for (const f of FILES) {
      const c = code(f);
      assert.doesNotMatch(c, /from '\.\/api\.js'|from '\.\/session\.js'|from '\.\/tvControl\.js'/, `${f}: the api is handed in, never imported`);
      assert.doesNotMatch(c, /\b(createRound|startRound|pauseRound|resumeRound|cancelRound|drawNext|drawKeyed|registerCartelas|sell|addOperator|removeOperator|resetOperatorPin|updateSetting\w*|setPin|changePin)\(/, `${f}: no change`);
      assert.doesNotMatch(c, /\bpin\b|password|token|secret|drawnBy|version/i, `${f}: no PIN, password, token, drawer or version`);
      assert.doesNotMatch(c, /\bTV\b|television/i, `${f}: nothing about the TV screen`);
      assert.doesNotMatch(c, /tenant|organi[sz]ation|venueId/i, `${f}: no tenant code`);
      assert.doesNotMatch(c, /sessionInfo:|withMessage|say\(/, `${f}: sessionInfo never replaced; nothing said in the message area`);
    }
    const v = code('historyView.js');
    assert.doesNotMatch(v, /\bapi\b/, 'the view makes no request');
    assert.doesNotMatch(v, /'form'|type: 'password'|type: 'submit'/, 'no form, no password field, no submit');
    for (const hd of ['onShow', 'onHide', 'onReload', 'onCloseDetail']) assert.equal((v.match(new RegExp(`h\\.${hd}\\(`, 'g')) ?? []).length, hd === 'onReload' ? 2 : 1, `one ${hd} (UI-3: and Retry, the same reload)`);
    assert.match(v, /h\.onSelect\(r\.id\)/, 'Details: the round of that row');
    const d = code('dashboard.js');
    assert.match(d, /el\(doc, 'div', \{ attrs: \{ 'data-role': 'round-tab' \} \}, roundPanel\.element, (patternCard\.element, )?(claimCard\.element, )?cancelCard\.element, historySection\.element\)/, 'the Round tab: below the cancel card');
    assert.match(d, /cancelCard\.update\(s\);\n\s*historySection\.update\(s\);/);
    assert.match(d, /if \(view === 'round'\) void historyActions\.open\(\);/, 'loaded again when the Round tab opens, only when shown');
    assert.match(d, /const historyActions = makeHistoryActions\(\{ api, store, notAllowed \}\);/, 'no say: nothing in the message area');
    assert.equal((d.match(/historyActions\.\w+\(/g) ?? []).length, 6, 'open, show, hide, load, select, closeDetail');
  });

  test('P5-C: the winning pattern calls only in patternActions.js, each in one place; the save behind one lock, never sent again; the view sends nothing and empties its PIN at once', () => {
    const FILES = ['patternRules.js', 'patternActions.js', 'patternView.js'];
    const CALLS = /\bapi\.(patterns|roundPatterns|savePatterns)\(/g;
    for (const f of JS) if (!['api.js', 'patternActions.js'].includes(f)) assert.doesNotMatch(code(f), CALLS, `${f}: no winning pattern call`);
    const a = code('patternActions.js');
    assert.deepEqual(a.match(CALLS), ['api.patterns(', 'api.roundPatterns(', 'api.savePatterns('], 'each call once');
    assert.equal((a.match(/withBusy\(s, PATTERN_SAVE_BUSY,/g) ?? []).length, 2, 'one save lock: set once, released once');
    assert.match(a, /if \(store\.isLatest\(t\)\) store\.update\(\(s\) => withBusy\(s, PATTERN_SAVE_BUSY, false\)\);/, 'the save lock released only by the latest ticket');
    assert.doesNotMatch(a, /\bwhile\s*\(|\bfor\s*\(/, 'no loop: nothing is sent again by itself');
    assert.doesNotMatch(a, /\bpin\s*:/, 'the PIN is never kept in the store');
    for (const f of FILES) {
      const c = code(f);
      assert.doesNotMatch(c, /from '\.\/api\.js'|from '\.\/session\.js'|from '\.\/tvControl\.js'/, `${f}: the api is handed in, never imported`);
      assert.doesNotMatch(c, /\b(cancelRound|registerCartelas|addOperator|removeOperator|resetOperatorPin|updateSetting\w*|setPin|changePin)\(/, `${f}: no other change`);
      assert.doesNotMatch(c, /\bTV\b|television/i, `${f}: nothing about the TV screen`);
      assert.doesNotMatch(c, /tenant|organi[sz]ation|venueId/i, `${f}: no tenant code`);
      assert.doesNotMatch(c, /sessionInfo:/, `${f}: sessionInfo never replaced`);
    }
    const v = code('patternView.js');
    assert.doesNotMatch(v, /\bapi\b/, 'the view makes no request');
    assert.doesNotMatch(code('patternRules.js'), /\bapi\b/, 'the rules make no request');
    assert.equal((v.match(/type: 'password'/g) ?? []).length, 1, 'one password field');
    assert.match(v, /const pin = pinField\.value;\n\s*pinField\.value = '';/, 'the PIN is emptied at once on submit');
    for (const hd of ['onSave', 'onReload']) assert.equal((v.match(new RegExp(`h\\.${hd}\\(`, 'g')) ?? []).length, 1, `one ${hd}`);
    const d = code('dashboard.js');
    assert.match(d, /el\(doc, 'div', \{ attrs: \{ 'data-role': 'round-tab' \} \}, roundPanel\.element, patternCard\.element, (claimCard\.element, )?cancelCard\.element, historySection\.element\)/, 'the Round tab: right below the round panel');
    assert.match(d, /cancelCard\.clear\(\);[^\n]*\n\s*patternCard\.clear\(\);[^\n]*\n\s*operatorSection\.clear\(\);[^\n]*\n(\s*subscriptionPanel\.clear\(\);[^\n]*\n)?\s*view = 'overview';[^\n]*\n\s*store\.reset\(\);/, 'session change: emptied before the reset');
    assert.match(d, /if \(view === 'round'\) patternCard\.clear\(\);/, 'leaving the tab: emptied');
    assert.match(d, /cancelCard\.clear\(\);\n\s*patternCard\.clear\(\);\n\s*operatorSection\.clear\(\);\n(\s*subscriptionPanel\.clear\(\);\n)?(\s*moneyPanel\.clear\(\);[^\n]*\n)?\s*live\?\.stop\(\);/, 'pagehide: emptied');
    assert.equal((d.match(/patternCard\.clear\(\)/g) ?? []).length, 3);
    assert.match(d, /if \(view === 'round'\) void patternActions\.load\(\);/, 'loaded when the Round tab opens');
    assert.match(d, /patterns: \(\) => \(view === 'round' \? patternActions\.load\(\) : undefined\),/, 'a patterns.changed event reloads it only while shown');
    assert.match(code('events.js'), /'patterns\.changed': Object\.freeze\(\['patterns'\]\),/, 'the event refreshes only the selection');
  });

  test('P5-D: the keyed ball entered twice: no web storage or log in the keyed files; the second field refuses paste and drop; both entries sent in one drawKeyed call; never compared in the page', () => {
    const FILES = ['keyedEntry.js', 'roundActions.js', 'roundView.js'];
    for (const f of FILES) {
      assert.doesNotMatch(code(f), /localStorage|sessionStorage|indexedDB|caches\.|document\.cookie|cookieStore|location\.|history\.(push|replace)State|console\./, `${f}: no storage, URL or log`);
    }
    assert.doesNotMatch(code('keyedEntry.js'), /\bimport\b|\bdocument\b|\bwindow\b|\bfetch\b|\bapi\b/, 'keyedEntry.js: pure, no DOM, no requests');
    const v = code('roundView.js');
    assert.match(v, /const refuse = \(\s*e\) => e\.preventDefault\(\);/, 'refuse cancels the event');
    assert.match(v, /'data-role': 'keyed-confirm' \},\n\s*on: \{ paste: refuse, drop: refuse \},/, 'the second field refuses paste and drop');
    assert.equal((v.match(/'data-role': 'keyed-ball'/g) ?? []).length, 1);
    assert.doesNotMatch(v, /\bstore\b|\bapi\b|\bsay\(/, 'the view keeps the held entry to itself');
    const a = code('roundActions.js');
    assert.deepEqual(a.match(/\bapi\.drawKeyed\([^)]*\)/g), ['api.drawKeyed(ds.roundId, expectedDrawCount, ball, ballConfirm, {})'], 'one call, both entries');
    assert.doesNotMatch(a, /ball\s*[!=]==?\s*ballConfirm|ballConfirm\s*[!=]==?\s*ball/, 'never compared in the page');
    assert.doesNotMatch(code('keyedEntry.js'), /ballConfirm\s*[!=]==?|[!=]==?\s*ballConfirm/, 'never compared in the page');
    const api = code('api.js');
    assert.match(api, /post\(`\/rounds\/\$\{idSegment\(id, 'roundId'\)\}\/draws\/keyed`, \{ expectedDrawCount, ball: ballNumber, ballConfirm \}, drawResult, o\)/, 'api.js names ballConfirm');
    for (const f of JS) if (!['api.js', 'roundActions.js', 'keyedEntry.js'].includes(f)) assert.doesNotMatch(code(f), /ballConfirm/, `${f}: the pair is named only where it is built and sent`);
  });

  test('P5-D fix: the held keyed entry is dropped when the Round tab is left and on pagehide', () => {
    assert.match(code('roundView.js'), /function clear\(\) \{\n\s*forget\(''\);\n\s*again\(\);\n\s*\}\n\n\s*return \{ element, update, clear \};/, 'clear() forgets the entry');
    const d = code('dashboard.js');
    assert.match(d, /if \(view === 'round'\) roundPanel\.clear\(\);[^\n]*\n\s*if \(view === 'round'\) cancelCard\.clear\(\);[^\n]*\n[\s\S]*?\n\s*view = id;/, 'leaving the tab: dropped');
    assert.match(d, /addEventListener\('pagehide', \(\) => \{\n(?:[^\n]*\n)*?\s*roundPanel\.clear\(\);[^\n]*\n\s*\}\);/, 'pagehide: dropped');
    assert.equal((d.match(/roundPanel\.clear\(\)/g) ?? []).length, 2);
  });

  test('P5-E: automatic drawing: one heartbeat worker made only by autoDraw.js, which alone sends the heartbeat; stopped first on a session change, before every sign-out and on pagehide', () => {
    for (const f of JS) {
      const c = code(f);
      if (f !== 'autoDraw.js') assert.doesNotMatch(c, /\.autoHeartbeat\(|\.roundStatus\(|new Worker\(/, `${f}: no heartbeat, status read or worker`);
    }
    // the automatic mode is named in rules.js (P5-E: offered, isAutoMode) and, as before P5-E, in the frozen answer checks and
    // pattern files; never in a P5-E module, the views that draw or dashboard.js
    assert.deepEqual(JS.filter((f) => /'auto'|"auto"|`auto`/.test(code(f))), ['api.js', 'events.js', 'overviewView.js', 'patternActions.js', 'patternRules.js', 'rules.js']);
    const a = code('autoDraw.js');
    assert.equal((a.match(/\.autoHeartbeat\(/g) ?? []).length, 1, 'one heartbeat call');
    assert.equal((a.match(/\.roundStatus\(/g) ?? []).length, 1, 'one status read call');
    assert.deepEqual(a.match(/new Worker\([^)]*\)/g), ['new Worker(HEARTBEAT_WORKER_URL)'], 'one worker, the fixed script');
    assert.match(a, /export const HEARTBEAT_WORKER_URL = 'heartbeatWorker\.js';/);
    assert.doesNotMatch(a, /from '\.\/api\.js'|from '\.\/session\.js'|from '\.\/store\.js'|postMessage|token|Bearer|Authorization|store\./, 'autoDraw.js: the api is handed in; nothing is put in the store; the worker gets nothing');
    const w = code('heartbeatWorker.js');
    assert.doesNotMatch(w, /\bimport\b|\bexport\b|\bfetch\b|importScripts|XMLHttpRequest|token|Bearer|Authorization/, 'the worker imports nothing, sends nothing and never sees the token');
    assert.deepEqual(w.match(/postMessage\([^)]*\)/g), ["postMessage('beat')"], 'it posts only the word beat');
    assert.match(w, /setInterval\(\(\) => scope\.postMessage\('beat'\), EVERY_MS\)/);
    assert.match(w, /const EVERY_MS = 5000;/);
    assert.match(w, /if \(e\.data === 'stop'\) clearInterval\(id\);/, 'only stop is accepted');
    const d = code('dashboard.js');
    assert.equal((d.match(/createAutoDrawControl\(/g) ?? []).length, 1, 'one controller');
    const logouts = (d.match(/session\.logout\(/g) ?? []).length;
    assert.equal(logouts, 4);
    assert.equal((d.match(/autoControl\.stop\(\);[^\n]*\n\s*(await |void )?session\.logout\(/g) ?? []).length, logouts, 'stopped right before every sign-out request');
    assert.match(d, /onSessionChange = \(c\) => \{\n\s*autoControl\.stop\(\);/, 'first on every session change');
    assert.match(d, /autoControl\.stop\(\);[^\n]*\n\s*roundPanel\.clear\(\);[^\n]*\n\s*\}\);/, 'pagehide');
    assert.match(d, /store\.subscribe\(\(s\) => autoControl\.sync\(s\)\);/);
    assert.match(d, /autoView: \(\) => autoControl\.view\(\),/);
    assert.doesNotMatch(code('roundView.js'), /from '\.\/autoDraw\.js'/, 'roundView.js imports only the type of the view');
  });

  test('Subscriptions: the subscription calls only in subscriptionActions.js, each once, behind one lock and never sent again; the version shown sent; no PIN kept, shown or said; emptied every time; no automatic payment check', () => {
    for (const call of ['subscriptions', 'subscriptionHistory', 'changePlan', 'setSubscriptionGate', 'approvePayment', 'rejectPayment', 'suspendSubscription', 'reinstateSubscription']) {
      for (const f of JS) if (f !== 'api.js' && f !== 'subscriptionActions.js') assert.doesNotMatch(code(f), new RegExp(`\\bapi\\.${call}\\(`), `${f}: no ${call} call`);
      assert.equal((code('subscriptionActions.js').match(new RegExp(`\\bapi\\.${call}\\(`, 'g')) ?? []).length, 1, `one ${call} call`);
    }
    const a = code('subscriptionActions.js');
    assert.match(a, /api\.changePlan\(code, \{ priceSantim: p\.santim, active, expectedVersion \}, pin, \{\}\)/, 'santim, the version shown; the PIN straight to api.js');
    assert.match(a, /api\.approvePayment\(id, r\.reason, expectedVersion, pin, \{\}\)/, 'the checked reason');
    assert.match(a, /if \(store\.get\(\)\.busy\[SUBSCRIPTION_BUSY\] === true\) return outcome\('busy'\);/, 'one change at a time');
    assert.match(a, /if \(store\.isLatest\(t\)\) store\.update\(\(s\) => withBusy\(s, SUBSCRIPTION_BUSY, false\)\);/, 'the lock is released only by the latest ticket');
    assert.equal((a.match(/withBusy\(s, SUBSCRIPTION_BUSY,/g) ?? []).length, 2, 'the lock: set once, released once');
    assert.equal((a.match(/store\.begin\(/g) ?? []).length, 2, 'one ticket for a load, one for a change');
    assert.doesNotMatch(a, /\bwhile\s*\(|\bfor\s*\(/, 'no loop: nothing is tried again');
    for (const f of ['subscriptionRules.js', 'subscriptionActions.js', 'subscriptionView.js']) {
      const c = code(f);
      assert.doesNotMatch(c, /\$\{[^}]*(\bpin\b|PinField)/, `${f}: no PIN in a message or text`);
      assert.doesNotMatch(c, /(store\.(set|update|commit)|withMessage|say\(|textContent =)[^;]*(\bpin\b|PinField\.value)/, `${f}: no PIN in the store, a message or the page`);
      assert.doesNotMatch(c, /sessionInfo:|pinSet:/, `${f}: sessionInfo is never replaced`);
      assert.doesNotMatch(c, /from '\.\/api\.js'|from '\.\/session\.js'|from '\.\/tvControl\.js'/, `${f}: the api is handed in, never imported`);
      assert.doesNotMatch(c, /tenant|organi[sz]ation|venueId/i, `${f}: no tenant code`);
      assert.doesNotMatch(c, /sms|parseReceipt|verifyPayment|gate_enabled|changeGate/i, `${f}: no automatic payment check, no gate column`);
    }
    // B2: the gate is changed only through api.setSubscriptionGate, from subscriptionActions.js, and only for 'change'.
    assert.match(a, /if \(gateChoice\(store\.get\(\)\) !== 'change'\) return STALE;\n\s*return change\('gate', 'Subscription enforcement', \(\) => api\.setSubscriptionGate\(enabled, expectedVersion, pin, \{\}\),/, 'only with subscription.gate.change; the version shown; the PIN straight to api.js');
    assert.match(code('subscriptionRules.js'), /subscriptionChoice\(s\) === 'manage' && [^\n]*actions\.includes\('subscription\.gate\.change'\) \? 'change' : 'read'/, 'its own action, never implied by subscription.manage');
    const v = code('subscriptionView.js');
    assert.doesNotMatch(v, /\bapi\b/, 'the view makes no request');
    assert.equal((v.match(/type: 'password'/g) ?? []).length, 3, 'three PIN fields (plan, confirm, gate), all password fields');
    assert.match(v, /const pin = gatePinField\.value;\n\s*gatePinField\.value = '';/, 'the gate PIN is emptied at once on submit');
    assert.match(v, /const pin = planPinField\.value;\n\s*planPinField\.value = '';/, 'the plan PIN is emptied at once on submit');
    assert.match(v, /const pin = confirmPinField\.value;\n\s*confirmPinField\.value = '';/, 'the confirm PIN is emptied at once on submit');
    const d = code('dashboard.js');
    assert.match(d, /operatorSection\.clear\(\);[^\n]*\n\s*subscriptionPanel\.clear\(\);[^\n]*\n\s*view = 'overview';[^\n]*\n\s*store\.reset\(\);/, 'session change: emptied before the reset');
    assert.match(d, /if \(view === 'subscriptions'\) subscriptionPanel\.clear\(\);\n(\s*if \(view === 'money'\) moneyPanel\.clear\(\);[^\n]*\n)?\s*view = id;/, 'leaving the tab: emptied');
    assert.match(d, /operatorSection\.clear\(\);\n\s*subscriptionPanel\.clear\(\);\n(\s*moneyPanel\.clear\(\);[^\n]*\n)?\s*live\?\.stop\(\);/, 'pagehide: emptied');
    assert.equal((d.match(/subscriptionPanel\.clear\(\)/g) ?? []).length, 3);
    assert.match(d, /if \(view === 'subscriptions'\) void subscriptionActions\.open\(\);/, 'loaded when the Subscriptions tab opens');
  });

  test('Operator payments: the calls only in myPaymentActions.js, each once, behind one lock and never sent again; no operator id, no PIN, no password field; the price shown sent; no automatic payment check', () => {
    for (const call of ['mySubscription', 'submitPayment']) {
      for (const f of JS) if (f !== 'api.js' && f !== 'myPaymentActions.js') assert.doesNotMatch(code(f), new RegExp(`\\bapi\\.${call}\\(`), `${f}: no ${call} call`);
      assert.equal((code('myPaymentActions.js').match(new RegExp(`\\bapi\\.${call}\\(`, 'g')) ?? []).length, 1, `one ${call} call`);
    }
    const a = code('myPaymentActions.js');
    assert.match(a, /api\.submitPayment\(\{ plan, provider, transactionId, priceSantim \}, \{\}\)/, 'plan, method, the checked id and the price shown; nothing else');
    assert.match(a, /if \(store\.get\(\)\.busy\[MY_PAYMENT_BUSY\] === true\) return outcome\('busy'\);/, 'one request at a time');
    assert.match(a, /if \(store\.isLatest\(t\)\) store\.update\(\(s\) => withBusy\(s, MY_PAYMENT_BUSY, false\)\);/, 'the lock is released only by the latest ticket');
    assert.doesNotMatch(a, /\bwhile\s*\(|\bfor\s*\(/, 'no loop: nothing is tried again');
    assert.match(code('api.js'), /post\('\/subscriptions\/payments', \{ plan: r\.plan, provider: r\.provider, priceSantim: r\.priceSantim, \.\.\./, 'api.js sends only these fields');
    for (const f of ['myPaymentRules.js', 'myPaymentActions.js', 'myPaymentView.js']) {
      const c = code(f);
      assert.doesNotMatch(c, /userId:|\buserId\b[^:]*\)/, `${f}: no operator id is sent`);
      assert.doesNotMatch(c, /\bpin\b|PinField|type: 'password'/i, `${f}: no PIN`);
      assert.doesNotMatch(c, /sessionInfo:|pinSet:/, `${f}: sessionInfo is never replaced`);
      assert.doesNotMatch(c, /from '\.\/api\.js'|from '\.\/session\.js'|from '\.\/tvControl\.js'/, `${f}: the api is handed in, never imported`);
      assert.doesNotMatch(c, /tenant|organi[sz]ation|venueId/i, `${f}: no tenant code`);
      assert.doesNotMatch(c, /parseReceipt|verifyPayment|gate_enabled|setGate|changeGate/i, `${f}: no automatic payment check and no gate change`);
    }
    assert.doesNotMatch(code('myPaymentView.js'), /\bapi\b/, 'the view makes no request');
    const d = code('dashboard.js');
    assert.match(d, /clear: \(\) => \{\n\s*subscriptionAdminPanel\.clear\(\);\n\s*myPaymentPanel\.clear\(\);\n\s*\},/, 'one subscriptionPanel.clear() empties both panels');
    assert.match(d, /if \(view === 'subscriptions'\) void myPaymentActions\.open\(\);/, 'loaded when the Subscriptions tab opens');
  });

  test('P5-C (C-5): dashboard.css keeps its frozen S4-UI-1 bytes; everything appended styles only .pattern-* classes (B3d: and .auth-* classes)', () => {
    const bytes = readFileSync(new URL('dashboard.css', DIR));
    assert.ok(bytes.length > FROZEN_CSS_BYTES);
    assert.equal(createHash('sha256').update(bytes.subarray(0, FROZEN_CSS_BYTES)).digest('hex'), FROZEN_CSS_SHA, 'Y1: the first 15721 bytes are the frozen file');
    const added = bytes.subarray(FROZEN_CSS_BYTES).toString('utf8');
    assert.equal(patternOnlyCss(added), true, 'Y2: every appended selector is .pattern-* or .auth-* only; @media only around such rules');
    assert.match(added, /\.pattern-list \{/, 'Y3: the appended block is the pattern card');
    assert.match(added, /\.auth-tabs \{[\s\S]*\.auth-secret \{/, 'Y3 (B3d): then the sign-in tabs and the temporary password');
    assert.ok(added.indexOf('.pattern-list {') < added.indexOf('.auth-tabs {'), 'Y3 (B3d): appended after the pattern block');
    for (const bad of [
      'body { color: red; }', '.pattern-a, .card { }', '.card .pattern-a { }', '.pattern-a .card { }', 'div.pattern-a { }', '* { }', ':root { --x: 1; }',
      '#pattern-a { }', '[data-role="x"] { }', '.patterns { }', '.pattern- { }', '.pattern-a > button { }', '.pattern-a::before { content: "x"; }',
      '@supports (display: grid) { .pattern-a { } }', '@media print { .pattern-a { } }', '@media (max-width: 600px) { .card { } }',
      '@media (max-width: 600px) { @media (min-width: 1px) { .pattern-a { } } }', '@import "x.css";', '@font-face { font-family: x; }',
      '.pattern-a { color: red; } }', '.pattern-a { color: red;', '.pattern-a { color: red; } .x { }', '.pattern-a { } /* open', '.pattern-a { .card { } }',
      '.pattern-a { color: red; } @media (max-width: 600px) { .pattern-b { }',
      // B3d: .auth-* is held to the same rules
      '.auth- { }', '.authx { }', '.auths { }', 'div.auth-a { }', '.auth-a > button { }', '.card .auth-a { }', '.auth-a, body { }', '.auth-a::before { content: "x"; }',
      '[hidden].auth-a { }', '@media print { .auth-a { } }', '.auth-a { .card { } }',
    ]) assert.equal(patternOnlyCss(bad), false, `Y4: refused: ${bad}`);
    for (const good of ['.auth-tab.auth-tab-on { color: red; }', '@media (max-width: 767px) { .auth-card { margin: 0; } }', '.auth-form.auth-off { display: none; }', '.pattern-grid .pattern-cell:hover { }', '@media (max-width:600px){ .pattern-grid{} }', '.pattern-item.pattern-picked { border-color: var(--accent); }', '/* a note */ .pattern-a > .pattern-b { }', ''])
      assert.equal(patternOnlyCss(good), true, `Y5: accepted: ${good}`);
  });

  test('redesign UI-1: icons only through dom.js svgIcon (paths, fixed attributes); the current tab by aria-current; the header names the TV window only', () => {
    for (const f of JS) if (f !== 'dom.js') assert.doesNotMatch(code(f), /createElementNS\(/, `${f}: svg elements only in dom.js`);
    const dom = code('dom.js');
    assert.equal((dom.match(/createElementNS\(/g) ?? []).length, 2, 'dom.js: the <svg> and its <path> elements only');
    assert.match(dom, /doc\.createElementNS\(SVG_NS, 'svg'\)/);
    assert.match(dom, /doc\.createElementNS\(SVG_NS, 'path'\)/);
    assert.match(dom, /if \(!PATH_DATA\.test\(d\)\) throw new RangeError/, 'path data is checked before use');
    assert.match(dom, /const PATH_DATA = \/\^\[MmLlHhVvCcSsQqTtAaZz0-9 \.,-\]\{1,600\}\$\/;/, 'path commands and numbers only');
    assert.doesNotMatch(dom, /(svg|path)\.setAttribute\(\s*['"`](href|xlink:href|style|on)/, 'no link, style or handler on an icon');
    assert.match(dom, /svg\.setAttribute\('class', cls\);/, 'the class, checked above it, is the only other svg attribute');
    assert.match(dom, /path\.setAttribute\('d', d\);/, 'a path gets its checked data and nothing else');
    assert.doesNotMatch(code('icons.js'), /setAttribute|createElement|appendChild|import\(|from '\.\/api\.js'/, 'icons.js holds data and calls svgIcon only');
    const nav = code('navView.js');
    assert.doesNotMatch(nav, /current tab/, 'no visible "(current tab)"');
    assert.match(nav, /button\.setAttribute\('aria-current', t\.id === current \? 'page' : 'false'\)/);
    assert.doesNotMatch(nav, /\.disabled\s*=/, 'the current tab stays focusable');
    const shell = code('shellView.js');
    assert.doesNotMatch(shell, /TV connected|connected to the TV|TV: connected/i, 'the header never claims the TV is connected');
    assert.match(shell, /tvStatus\.setAttribute\('title', tvWindowLabel\(s\.tvWindow\)\)/, 'the full window state as the tooltip');
  });

  test('redesign UI-2: one notification system: notify records then shows; say is notify; one key, three fields; no request or import in the history module; toasts and bell named for screen readers', () => {
    const d = code('dashboard.js');
    assert.equal((d.match(/const notify = \(type, message, mask = \[\], extra = \{\}\) => \{/g) ?? []).length, 1, 'one notify (UI-3: extra names the section and a load' + "'" + 's Retry)');
    assert.match(d, /const say = notify;/, 'every existing caller keeps its name');
    assert.match(d, /notices\.record\(type, [^;]*, mask\);\n\s*store\.update\(\(s\) => withMessage\(s, type, message, id, /, 'recorded, then shown');
    assert.match(d, /if \(type === 'success'\) notices\.autoClose\(\(\) => store\.update\(\(s\) => withoutMessage\(s, id\)\)\);/, 'only a success closes by itself');
    assert.equal((d.match(/withMessage\(/g) ?? []).length, 1, 'messages are added only by notify');
    assert.equal((d.match(/createNotificationCenter\(/g) ?? []).length, 1);
    assert.match(d, /if \(c\.kind !== 'signed_in'\) notices\.clear\(\);/, 'a session that ends takes its history');
    const n = code('notifications.js');
    assert.deepEqual(n.match(/\bimport\b[^;]*;/g), ["import { formatTimestamp } from './timeFormat.js';"], 'UI-3: its one import is the shared time format');
    assert.doesNotMatch(n.replace("import { formatTimestamp } from './timeFormat.js';", ''), /\bimport\b|\bfetch\b|\bdocument\b|XMLHttpRequest|sendBeacon|\bapi\b/, 'no other import, no request or DOM');
    assert.match(n, /export const STORAGE_KEY = 'ethioBingoPhysical\.notifications\.v1';/);
    assert.deepEqual([...new Set(n.match(/(getItem|setItem|removeItem)\([^)]*\)/g))].sort(), ['getItem(STORAGE_KEY)', 'removeItem(STORAGE_KEY)', 'setItem(STORAGE_KEY, JSON.stringify(history)'].sort(), 'one key');
    assert.match(n, /Object\.freeze\(\{ type: TYPES\.has\(type\) \? type : 'info', message: historyText\(message, mask\), time: now\(\) \}\)/, 'a record is type, the safe message and time');
    assert.match(n, /const CARTELA_CODE = \/\\bPB-\\d\{3\}-\\d\\b\/gi;/, 'every printed cartela code is masked');
    assert.match(n, /message: historyText\(r\.message\), time: r\.time/, 'a stored copy is masked again when read');
    assert.match(n, /return s\.replace\(CARTELA_CODE, MASKED_CODE\)\.slice\(0, TEXT_LIMIT\);/);
    const o = code('operatorActions.js');
    const inChange = o.slice(o.indexOf('async function change('), o.indexOf('/** The checks every change makes'));
    assert.match(inChange, /const say = \(kind, text\) => deps\.say\(kind, text, \[id\]\);/, 'every message of a change masks the operator id in the history');
    const refusal = o.slice(o.indexOf('export function operatorRefusalMessage('), o.indexOf('\n}\n', o.indexOf('export function operatorRefusalMessage(')));
    assert.equal((o.match(/\$\{id\}/g) ?? []).length, (inChange.match(/\$\{id\}/g) ?? []).length + (refusal.match(/\$\{id\}/g) ?? []).length, 'the operator id is named in change() and its refusal text only');
    assert.equal((o.match(/operatorRefusalMessage\(/g) ?? []).length, 2, 'defined once');
    assert.match(inChange, /say\('error', operatorRefusalMessage\(err, what, id, now\(\), timeZone\(\)\)\);/, 'and said only by change(), masked');
    assert.match(n, /Object\.keys\(o\)\.length === 3/, 'a stored record with any other field is refused');
    assert.match(n, /export const SUCCESS_MS = 5000;/);
    for (const f of ['notificationView.js', 'shellView.js', 'store.js']) assert.doesNotMatch(code(f), /Storage|setTimeout|setInterval/, `${f}: no storage or timer`);
    const v = code('notificationView.js');
    assert.match(v, /'aria-expanded': 'false', 'aria-label': bellLabel\(0\)/, 'the bell says its state and its count');
    assert.match(v, /bell\.setAttribute\('aria-expanded', open \? 'true' : 'false'\);/);
    assert.match(v, /'aria-label': 'Close notifications'/);
    assert.match(v, /'data-role': 'notice-bell', 'aria-controls': PANEL_ID,/, 'the bell names its panel');
    assert.match(v, /attrs: \{ id: PANEL_ID, class: 'notice-panel'/);
    assert.equal((v.match(/doc\.addEventListener\('click', outside\);/g) ?? []).length, 1, 'one outside-click listener');
    assert.equal((v.match(/addEventListener\(/g) ?? []).length, 1);
    assert.match(code('dom.js'), /\n  'aria-controls', \n\]\);/, 'dom.js allows aria-controls, last in the list');
    assert.match(code('shellView.js'), /'aria-label': 'Dismiss notification'/);
    assert.match(code('shellView.js'), /role: 'status', 'aria-live': 'polite', 'data-role': 'messages'/, 'the message area is announced as before');
  });

  test('redesign UI-3 completion: every message names its section; Retry only for failed reads (the drawn balls, the winning patterns); every section empty from components.js', () => {
    const d = code('dashboard.js');
    for (const call of d.match(/(?<![\w.])say\([^\n]*/g) ?? []) assert.match(call, /section: '/, `a section: ${call}`);
    for (const call of d.match(/(?<![\w.])notify\([^;]*/g) ?? []) assert.match(call, /section/, `a section: ${call}`);
    for (const s of ["sayIn('Session')", "sayIn('Live updates')", "section: 'Copy'", "section: 'Overview'"]) assert.ok(d.includes(s), s);
    const r = code('roundActions.js');
    assert.deepEqual(r.match(/report\(err, '[a-z]+', [^\n]*/g), ["report(err, 'draws', () => void loadDraws());"], 'Retry only for the read of the drawn balls');
    assert.match(r, /say\('error', m, \[\], retry === undefined \? \{\} : \{ retry \}\)/);
    const p = code('patternView.js');
    assert.match(p, /sectionError\(doc, 'pattern-load-error', 'Winning patterns', \(\) => void h\.onReload\(\)\)/, 'the winning patterns: Retry is the same read');
    for (const [f, names] of [['cartelaView.js', 'setStatusLine'], ['saleView.js', 'setStatusLine'], ['roundView.js', 'emptyState, setStatusLine'], ['overviewView.js', 'emptyState'], ['notificationView.js', 'emptyState'], ['patternView.js', 'sectionError']]) {
      assert.ok(code(f).includes(`import { ${names} } from './components.js';`), f);
    }
    for (const role of ['round-none', 'last-five-none', 'overview-empty', 'notice-empty']) {
      for (const f of ['overviewView.js', 'roundView.js', 'notificationView.js']) assert.doesNotMatch(code(f), new RegExp(`el\\(doc, 'p', \\{[^}]*'data-role': '${role}'[^}]*\\} \\}, 'No `), `${f}: ${role} is the shared empty state`);
    }
    assert.match(code('components.js'), /export function setStatusLine\(doc, line, text, empty\)/);
  });

  test('redesign UI-3: one timestamp format; ids, badges, empty states and section errors from components.js; the clipboard only there and only on a click; Retry only on a click; operator accounts in their own section (B3d), sent only from their actions', () => {
    const t = code('timeFormat.js');
    assert.doesNotMatch(t, /\bimport\b|\bfetch\b|\bdocument\b|\bwindow\b|Intl\.|toLocale|Storage|setTimeout|setInterval/, 'timeFormat.js: pure, a fixed offset, no locale data');
    assert.match(t, /export const ADDIS_ABABA = 'Africa\/Addis_Ababa';/);
    assert.match(t, /const OFFSET_MS = 3 \* 60 \* 60 \* 1000;/, 'Addis Ababa is UTC+3 all year');
    for (const f of ['notifications.js', 'subscriptionRules.js', 'myPaymentRules.js', 'operatorRules.js', 'patternRules.js', 'historyRules.js', 'settingsView.js', 'subscriptionView.js', 'myPaymentView.js'])
      assert.match(code(f), /import \{ formatTimestamp \} from '\.\/timeFormat\.js';/, `${f}: the one timestamp format`);
    for (const f of ['subscriptionRules.js', 'myPaymentRules.js', 'operatorRules.js', 'patternRules.js', 'settingsView.js', 'subscriptionView.js', 'myPaymentView.js'])
      assert.doesNotMatch(code(f), /changedAt\(/, `${f}: no other date and time form`);
    assert.equal((code('historyRules.js').match(/changedAt\(/g) ?? []).length, 1, 'historyRules.js: the business day of the filters only');
    const c = code('components.js');
    assert.doesNotMatch(c, /\bfetch\(|XMLHttpRequest|Storage|setTimeout|setInterval|\bhref\b|readText|\.read\(/, 'components.js: no request, storage, timer or link; the clipboard is written, never read');
    assert.match(c, /await write\.call\(nav\?\.clipboard, String\(text\)\);/);
    for (const f of JS) if (f !== 'components.js') assert.doesNotMatch(code(f), /navigator|\.clipboard\b|writeText|readText/, `${f}: the clipboard only in components.js`);
    assert.match(c, /on: \{ click: \(\) => onCopy\(full\) \},/, 'a copy runs on a click only, with the full id');
    const d = code('dashboard.js');
    assert.match(d, /const copyId = \(id\) => void copyToClipboard\(env\.win, id\)\.then\(\(ok\) => notify\(ok \? 'success' : 'error', ok\n\s*\? 'ID copied\.'\n/, 'the copy message never holds the id');
    assert.equal((d.match(/retries\.get\(/g) ?? []).length, 1, 'a Retry is run in one place');
    assert.match(d, /onRetry: \(id\) => \{[^}]*const again = retries\.get\(id\);\n\s*retries\.delete\(id\);\n\s*store\.update\(\(s\) => withoutMessage\(s, id\)\);\n\s*again\?\.\(\);/, 'on its click only: the toast closes, the load runs once');
    assert.match(code('shellView.js'), /on: \{ click: \(\) => onRetry\(m\.id\) \},/);
    for (const [f, n] of [['cartelaActions.js', 3], ['saleActions.js', 2], ['pinActions.js', 1], ['settingsActions.js', 1], ['operatorActions.js', 1]])
      assert.equal((code(f).match(/retry/g) ?? []).length >= n, true, `${f}: its loads offer Retry`);
    for (const f of ['cartelaActions.js', 'saleActions.js']) assert.doesNotMatch(code(f), /report\(err, '(Register|Sell|Check)', /, `${f}: a failed change offers no Retry`);
    const o = code('operatorView.js');
    // B3d: the UI-3 pending placeholder is gone from the Operators section; the accounts are their own section below it
    assert.doesNotMatch(o, /const accounts = |Pending implementation|'operator-create'|operator-accounts-pending|operator-create-pending|operator-pending-list/, 'operatorView.js: no pending accounts placeholder');
    const av = code('accountAdminView.js');
    assert.match(av, /import \{ emptyState, idChip, statusBadge \} from '\.\/components\.js';/, 'the accounts section: ids, badges and the empty state from components.js');
    assert.match(av, /idChip\(doc, r\.userId, h\.onCopy, 'account-id'\)/, 'an account id: shortened, copied only on a click');
    assert.match(av, /statusBadge\(doc, r\.status\.tone, r\.status\.text\)/, 'each status a badge');
    assert.match(av, /emptyState\(doc, 'accounts-empty', /, 'no accounts: the shared empty state');
    assert.match(code('accountAdminRules.js'), /formatTimestamp\(/, 'the one timestamp format');
    assert.doesNotMatch(av, /\bapi\b|fetch\(|clipboard/, 'the section makes no request and copies only through components.js');
    for (const f of ['operatorView.js', 'operatorRules.js', 'operatorActions.js', 'components.js', 'timeFormat.js']) assert.doesNotMatch(code(f), /createOperator|resetPassword|\/operators\/accounts|newPassword|initialPassword/, `${f}: no account route or password handling`);
    // the only masked fields of the operators section are its two PIN fields (S3e-4, unchanged): no account password field
    assert.deepEqual([...o.matchAll(/id: '([a-z-]*)', name: '[a-z-]*', type: 'password'/g)].map((m) => m[1]).sort(), ['operator-add-pin', 'operator-confirm-pin']);
    assert.equal((o.match(/type: 'password'/g) ?? []).length, 2);
  });

  test('B3d: operator sign-in, the forced and the normal password change, logout and the main admin\'s operator accounts: each call in one place; no password, temporary password, PIN or token kept or shown; every field emptied', () => {
    const d = code('dashboard.js');
    const s = code('session.js');
    const a = code('api.js');
    // authentication: two separate sign-ins; the operator one only in session.js, to the physicalbackend, without cookies
    for (const f of JS) {
      if (f !== 'api.js') assert.doesNotMatch(code(f), /\/operators\/accounts|password-reset|\/auth\/password/, `${f}: no account or password route`);
      if (f !== 'session.js') assert.doesNotMatch(code(f), /\/auth\/login/, `${f}: no operator sign-in route`);
      if (f !== 'session.js' && f !== 'dashboard.js') assert.doesNotMatch(code(f), /\bloginOperator\(/, `${f}: no operator sign-in`);
      if (f !== 'session.js' && f !== 'passwordActions.js') assert.doesNotMatch(code(f), /\breplaceToken\(/, `${f}: the token replaced only by a password change`);
    }
    assert.match(s, /send\(`\$\{opts\.apiBase\}\/auth\/login`, \{ username: username\.trim\(\), password \}\)/, 'one POST of username and password to the physicalbackend');
    assert.match(s, /credentials: 'omit',/, 'without cookies');
    assert.match(d, /const r = await session\.login\(email, password\);/, 'Main Admin: the admin login, unchanged');
    assert.match(d, /async onOperatorSubmit\(username, password\) \{[^\n]*\n\s*store\.set\(\{ sessionStatus: 'signing_in' \}\);\n\s*const r = await session\.loginOperator\(username, password\);/, 'Operator: its own sign-in');
    const lv = code('loginView.js');
    for (const r of ['login-form', 'login-email', 'login-password', 'login-submit', 'login-error', 'operator-login-form', 'operator-login-username', 'operator-login-password', 'operator-login-submit', 'operator-login-error', 'login-tab-operator', 'login-tab-admin'])
      assert.ok(lv.includes(`'data-role': '${r}'`) || lv.includes(`'data-role': \`login-tab-\${t}\``), `loginView.js: ${r}`);
    assert.match(lv, /const p = secret\.value;\n\s*secret\.value = '';/, 'a sign-in password emptied as soon as it is read');
    assert.equal((lv.match(/type: 'password'/g) ?? []).length, 2, 'two password fields: one per sign-in');
    assert.match(lv, /select\('operator'\);/, 'Operator is the default tab');
    assert.match(d, /import \{ createSignInScreen \} from '\.\/loginView\.js';/, 'dashboard.js shows the two-tab sign-in screen');
    assert.match(d, /const login = createSignInScreen\(doc, \{/);
    assert.doesNotMatch(d, /createLoginView/, 'the Main Admin form alone (createLoginView, its S3b contract) is not the page');
    assert.match(lv, /export function createLoginView\(doc, opts\) \{\n\s*const admin = buildAdminForm\(doc, newShared\(\), opts\.onSubmit, true\);\n\s*return \{\n\s*element: admin\.form,/, 'createLoginView: the Main Admin form itself, as before B3d');
    // a session that ends: disabled, suspended and a password still to change end it; the reason said in words
    assert.match(a, /export const SESSION_ENDING_403 = Object\.freeze\(\['account_disabled', 'account_suspended', 'password_change_required'\]\);/);
    assert.ok(!d.includes("'Session expired': '"), 'Session expired is shown as it came, as before B3d');
    for (const m of ['Duplicate session detected','Not authenticated', 'This account is disabled', 'This account is suspended', 'Change your password before doing anything else'])
      assert.ok(d.includes(`'${m}': '`), `the reason for "${m}" in words`);
    assert.match(d, /sayIn\('Session'\)\('error', endedText\(c\.message\)\);/);
    // the routes and each call in one place, once
    for (const r of ["'POST /auth/password'", "'GET /operators/accounts'", "'POST /operators/accounts'", "'POST /operators/:userId/password-reset'"]) assert.ok(a.includes(r), `api.js routes: ${r}`);
    for (const [call, home] of [['operatorAccounts', 'accountAdminActions.js'], ['createOperatorAccount', 'accountAdminActions.js'], ['resetOperatorPassword', 'accountAdminActions.js'], ['changePassword', 'passwordActions.js']]) {
      for (const f of JS) if (f !== 'api.js' && f !== home) assert.doesNotMatch(code(f), new RegExp(`\\b${call}\\(`), `${f}: no ${call}`);
      assert.equal((code(home).match(new RegExp(`\\bapi\\.${call}\\(`, 'g')) ?? []).length, 1, `${home}: ${call} once`);
    }
    // password changes: only a Physical operator session; local mistakes send nothing; the new token only in the same session
    const pa = code('passwordActions.js');
    assert.match(pa, /if \(store\.get\(\)\.busy\[PASSWORD_BUSY\] === true\) return/, 'one change at a time');
    assert.match(pa, /if \(snap === null \|\| session\.kind\(\) !== 'operator'\)/, 'only a Physical operator session');
    assert.match(pa, /const problem = checkPasswordChange\(current, next, confirm\);\n\s*if \(problem !== null\) return/, 'local mistakes send nothing');
    assert.match(pa, /if \(!session\.replaceToken\(r\.token, snap\.epoch\)\)/, 'the new token only in the session it was asked in');
    assert.equal((pa.match(/\bsay\(/g) ?? []).length, 1, 'one message');
    assert.match(pa, /say\('success', 'Password changed\. Use the new password the next time you sign in\.'\);/, 'the message names no password');
    assert.doesNotMatch(pa, /store\.(set|update)\([^\n]*(token|current|next|confirm)/, 'no password or token in the store');
    const pv = code('passwordView.js');
    assert.match(pv, /const c = current\.value;\n\s*const n = next\.value;\n\s*const r = confirm\.value;\n\s*current\.value = '';\s*\n\s*next\.value = '';\n\s*confirm\.value = '';\n\s*error\.textContent = '';\n\s*setBusy\(true\);\n\s*void opts\.onSubmit\(c, n, r\)/, 'all three read, then emptied at once, before anything is sent');
    assert.equal((pv.match(/type: 'password'/g) ?? []).length, 1, 'one way to make a password field');
    assert.doesNotMatch(pv, /\bapi\b|fetch\(/, 'the form makes no request');
    // the forced change: nothing else until it is done
    const forced = d.slice(d.indexOf("if (c.kind === 'signed_in' && passwordChange !== null) {"), d.indexOf("} else if (c.kind === 'signed_in') {"));
    assert.ok(forced.length > 0);
    assert.doesNotMatch(forced, /afterSignIn|autoControl|live|loadOverview|\bapi\b/, 'a temporary password: no session read, overview, stream or heartbeat');
    assert.match(d, /if \(s\.sessionStatus === 'signed_in' && passwordChange !== null\) \{\n\s*if \(shell\.main\.firstChild !== forcedPassword\.element[^\n]*setChildren\(doc, shell\.main, forcedPassword\.element\);/, 'only the change form is shown');
    assert.match(d, /passwordCard\.setVisible\(session\.kind\(\) === 'operator'\);/, 'the Account tab card: a Physical operator session only');
    // account creation and password resets: the main admin only; one lock; the temporary password back to the view and nowhere else
    const aa = code('accountAdminActions.js');
    assert.match(aa, /operatorChoice\(store\.get\(\)\) === 'manage'/, 'the main admin only');
    assert.match(aa, /if \(store\.get\(\)\.busy\[ACCOUNT_BUSY\] === true\) return \{ kind: 'busy' \};/, 'one change at a time');
    assert.match(aa, /const r = await send\(\);\n\s*if \(!store\.isLatest\(t\)\) return STALE;/, 'a stale answer drops the temporary password');
    assert.match(aa, /return \{ kind: 'issued', what, userId: r\.account\.userId, username: r\.account\.username, temporaryPassword: r\.temporaryPassword \};/);
    assert.doesNotMatch(aa, /store\.(set|update)\([^;]*temporaryPassword/, 'never in the store');
    assert.doesNotMatch(aa, /say\([^;]*temporaryPassword/, 'never in a message');
    assert.doesNotMatch(aa.slice(aa.indexOf('async function change('), aa.indexOf('const refuseFirst')), /retry/, 'a change offers no Retry: nothing is sent again');
    assert.match(aa, /\{ retry: \(\) => void load\(\) \}/, 'a load offers Retry, on a click');
    for (const f of JS) if (!['api.js', 'accountAdminActions.js', 'accountAdminView.js'].includes(f)) assert.doesNotMatch(code(f), /temporaryPassword/, `${f}: no temporary password`);
    const av = code('accountAdminView.js');
    assert.equal((av.match(/\.textContent = temporaryPassword/g) ?? []).length, 1, 'shown in one element');
    assert.match(av, /onceValue\.textContent = temporaryPassword;/);
    assert.doesNotMatch(av, /\.value = [^\n]*temporaryPassword/, 'never put in a field');
    assert.match(av, /const pin = createPin\.value;\n\s*createPin\.value = '';/, 'the creation PIN emptied at once');
    assert.match(av, /const pin = resetPin\.value;\n\s*resetPin\.value = '';/, 'the reset PIN emptied at once');
    assert.equal((av.match(/type: 'password'/g) ?? []).length, 1, 'one way to make a password field: the PIN');
    assert.match(av, /if \(operatorChoice\(s\) !== 'manage'\) \{\n\s*clear\(\);\n\s*setChildren\(doc, element\);\n\s*return;/, 'anyone else: nothing shown, everything emptied');
    assert.match(code('store.js'), /operatorAccounts: null,/, 'the store keeps the list only');
    // emptied on session change, tab exit and pagehide
    assert.match(d, /forcedPassword\.clear\(\);[^\n]*\n\s*passwordCard\.clear\(\);\n\s*accountSection\.clear\(\);[^\n]*\n\s*passwordChange = c\.kind === 'signed_in' \? c\.passwordChange \?\? null : null;/, 'session change: emptied');
    assert.match(d, /if \(view === 'settings'\) accountSection\.clear\(\);[^\n]*\n\s*if \(view === 'account'\) passwordCard\.clear\(\);/, 'leaving the tab: emptied');
    assert.match(d, /if \(live !== null\) store\.set\(\{ connection: 'stopped' \}\);\n\s*forcedPassword\.clear\(\);[^\n]*\n\s*passwordCard\.clear\(\);\n\s*accountSection\.clear\(\);\n\s*autoControl\.stop\(\);/, 'pagehide: emptied, in the one pagehide listener');
    assert.equal((d.match(/addEventListener\('pagehide'/g) ?? []).length, 1, 'one pagehide listener');
    assert.equal((d.match(/forcedPassword\.clear\(\)/g) ?? []).length, 2);
    assert.equal((d.match(/passwordCard\.clear\(\)/g) ?? []).length, 3);
    assert.equal((d.match(/accountSection\.clear\(\)/g) ?? []).length, 3);
    assert.match(d, /if \(view === 'settings'\) void accountAdminActions\.open\(\);/, 'loaded when the Settings tab opens');
  });

  test('P5-H: the money calls only in moneyActions.js, each once, behind one lock and never sent again; the view sends nothing; no PIN, payer or request id kept, shown or said; emptied every time', () => {
    const CALLS = /\bapi\.(money|payPayout|payRefund|closeRound)\(/g;
    for (const f of JS) if (!['api.js', 'moneyActions.js'].includes(f)) assert.doesNotMatch(code(f), CALLS, `${f}: no money call`);
    const a = code('moneyActions.js');
    assert.deepEqual([...a.matchAll(CALLS)].map((m) => m[1]).sort(), ['closeRound', 'money', 'payPayout', 'payRefund'], 'each call in one place');
    assert.equal((a.match(/withBusy\(s, MONEY_WRITE_BUSY,/g) ?? []).length, 2, 'one write lock: set once, released once');
    assert.match(a, /if \(store\.get\(\)\.busy\[MONEY_WRITE_BUSY\] === true\) return \{ kind: 'busy' \};/, 'one write at a time');
    assert.match(a, /if \(store\.isLatest\(t\)\) store\.update\(\(s\) => withBusy\(s, MONEY_WRITE_BUSY, false\)\);/, 'the lock is released only by the latest ticket');
    assert.match(a, /const requestId = unknownRequests\.get\(key\) \?\? newRequestId\(\);/, 'an unknown outcome repeats its own request; anything else is a new one');
    assert.doesNotMatch(a, /setTimeout|setInterval|retry/i, 'nothing is sent again by itself');
    for (const f of ['moneyRules.js', 'moneyActions.js', 'moneyView.js']) {
      const c = code(f);
      assert.doesNotMatch(c, /from '\.\/api\.js'|from '\.\/session\.js'|from '\.\/tvControl\.js'/, `${f}: the api is handed in, never imported`);
      assert.doesNotMatch(c, /paidBy|paidRequestId|playerLabel|soldBy|createdBy/, `${f}: no payer, seller or player`);
      assert.doesNotMatch(c, /\$\{[^}]*\bpin\b[^}]*\}/i, `${f}: no PIN in a message`);
      assert.doesNotMatch(c, /localStorage|sessionStorage|indexedDB/, `${f}: nothing stored`);
    }
    const v = code('moneyView.js');
    assert.doesNotMatch(v, /\bapi\b|fetch\(/, 'the view makes no request');
    assert.doesNotMatch(v, /clientRequestId|requestId/, 'the view never sees a request id');
    assert.match(v, /const pin = pinField\.value;\n\s*pinField\.value = '';/, 'the PIN is read and emptied at once');
    assert.equal((v.match(/pinField\.value = ''/g) ?? []).length, 2, 'emptied on submit and when the form closes');
    const d = code('dashboard.js');
    assert.equal((d.match(/moneyPanel\.clear\(\)/g) ?? []).length, 3, 'session change, tab exit, pagehide');
    assert.match(d, /claimCard\.clear\(\);[^\n]*\n\s*moneyPanel\.clear\(\);[^\n]*\n[\s\S]*?store\.reset\(\);/, 'session change: emptied before the reset');
    assert.match(d, /if \(view === 'money'\) moneyPanel\.clear\(\);[^\n]*\n\s*view = id;/, 'leaving the tab: emptied');
    assert.match(d, /addEventListener\('pagehide', \(\) => \{\n(?:[^\n]*\n)*?\s*moneyPanel\.clear\(\);/, 'pagehide: emptied');
    assert.match(d, /if \(view === 'money'\) void moneyActions\.load\(\);/, 'loaded when the Money tab opens');
    assert.match(code('events.js'), /'round\.closed': Object\.freeze\(\['overview', 'liveRound', 'rounds', 'money'\]\),/, 'a close reloads the Money tab');
  });

  test('frozen files are unchanged: S3a, S3b (except dashboard.js and this test), S3c-1, the S3c-2 / S3d-0 tests, the S3d-1 round files, the S3d-2a cartela files, the S3d-2b sale files, the S3e-1 account files, the S3e-2 settings files, the S3e-3 cancel files, the S3e-4 operator files, S2 and tvStream.js (dashboard.css: its frozen bytes, below)', () => {
    const frozen = {
      'api.js': 'f6bf1a3cc0d45cf5ae8570e14b9cbf54fcb37949225c95f28a7dd037ce78c2c9', // W2: confirmWin, rejectWin, the winner result; P5-H; P5-J: four reads; WIN CHECK
      'config.js': '02b0e243825ec82df00cce7587865769c5cc55986fc56b5bc83a1063cd3f3415',
      'rules.js': 'fc4a857ca7a3491019123cd7671113c818b40d9331037dfb7da066e7f2953d1d', // W1e
      'session.js': '78529397fc7e5e53b2cc3206bf3d8429b7edbf6b5b87aa7a525efb0c893b767a', // B3d
      'store.js': '71fd0f683c8b103aeac21bc898753d345061a33f42f2e543153f066023e47594', // B3d
      'tsconfig.json': 'aabb8810203f1e2688ee6c931b73e48c9db6ff32aedb58a5afe4eba6aecf441d',
      'test/api.test.js': 'a0a664988a3fa4e6c7f1d45b1abf3a6d7e13e35e3763bd038490653927e60f28', // W2; P5-H; P5-J; WIN CHECK
      'test/config.test.js': 'f419b314ffccf260631b1bf3cd9c0528c13f09a230510cf4e39fef74199324ef',
      'test/rules.test.js': '06aa37e04dee847a17ea7970d8263b1207a4bab94025b75c6f35ab7fc7c69c1c', // P5-E
      'test/session.test.js': '8ab94aaabfe316cf973c6c5ace73ff0088df9787a8301b9c03242623018049e8',
      'test/store.test.js': '45d99273588192d6437cf2f600fa02fe5a05fb167a9184c235a72d6c2583e684',
      'index.html': '5193692a019a7bfc486ded4e2be5793fdb83f7d85cf465540d0d50d320d62519',
      'dom.js': 'c258a307b254fa67742f78c6776a7e1f1e2e88cbe20486a0adceacf798272f0a', // redesign UI-2
      'loginView.js': '4d91b7f550d9c2bd4df467272e372b1f2956896ebc742c24e5beec0d2932e3b2', // B3d (createLoginView restored, createSignInScreen)
      'overviewView.js': '3b845bdd67495ccfd2a888c2d86a8ffafb36af77ebf40bf9ce5e5f8a954a5f34', // W1e
      'shellView.js': 'eb4656f53df18636ddf882e32612f3fd10cff9164abe62eb5322f81ec247cc82', // redesign UI-3
      'tvControl.js': '48bc8a177e1114d49000b93019b1bb39fdc33efe1b0d155919f1e83a1ff5411c',
      'test/tvControl.test.js': '17677992a8e8441382b7b0bf917a531a5885fec148dfc3cd19ad9cf9792c8139',
      'test/views.test.js': '00a6606edf427e3905ec53f89dea20fa96e54fc3f0980e8d9a344e94ee430529', // redesign UI-3
      'events.js': '3b9d0b2a5145713ffb1d34f3faac7bb6abb45c1e3c5645f2ddd3cbefc8b27a4b', // W2: win.determined, win.rejected, the winner result; P5-H
      'test/events.test.js': '6009dc31bcb885c5c82b0caf60fb011be00a0295c4fb7a9557d5a46a82335fd4', // W2; P5-H
      'test/live.test.js': 'c4b7359b24b8668519fa638e628013a7b8d9e595d655316a5716c6093ae5a7dc', // redesign UI-1
      'test/fakeDom.js': '7695606391e2b5d99787d557baa00124158bfb13c8164c13a6d623a2956e353e', // redesign UI-2
      '../tv/tvStream.js': '8167f896335c775f344a31d1e0e5511e02d5eb38cf8953cd5bac9f89336036b0',
      '../tv/tvSession.js': '51f69c3abcf5451f27ed8f16a249826db79091405e00707e54f8a2062a9badc2',
      'roundActions.js': '0f17bce39b6cbe3a67c92f6a5fb792c1963612b5d34c9d0792622fd737fc8b6e', // P5-E
      'roundView.js': 'd442a9c369c8e30d821bd79d6f82c59d6972c5a48a4c28f0cbef3cd8c322167e', // P5-E; WIN CHECK
      'test/fakeBackend.js': 'aae71fbe4f385a63f5ffae758cf05212d74105513bd752b48c9b98deb0bbc9b9', // P5-E
      'test/roundActions.test.js': '409a94f47d3631cfe31adb28a89e927414855ba36979b4ac9f3cc0742d1c7424', // P5-E
      'test/roundView.test.js': '333dc638ae78740cec09455a4a44c7ae5775ff827e4a55ddb3f5103a62faad5a', // P5-E
      'test/round.flow.test.js': 'a754cdfdbc74bbd92603900883842d17584ab533ecc5a6d9713adaa04097a08a', // redesign UI-1
      'cartelaRules.js': '0149102eff4abe994f3bfdc37cdd4134b0f664c543cffec49cf90b1b35feadb4',
      'cartelaActions.js': 'fb8b08ebcd3dfbc07bdeb3f1e10e7b2ce6459ce6805f018d632640167e13a745', // redesign UI-3
      'cartelaView.js': '2e7897929514264594600c35e1f909c41c06c935c1c40ac9bf255f808950e9bd', // P5-B1
      'test/fakeCartelaBackend.js': '4f3c2f997a887fbf47b79e14956311444eb96db248e9bc7d5b0451ee0947c6f1', // P5-B1
      'test/cartelaRules.test.js': '84b3b28bde79654cdd7cfe0bc1c9c59076fceadbe083e2f88845855e9df1d6dd',
      'test/cartelaActions.test.js': 'fb5177e970905b3bee05e9d00d27cc2bc03b6f832a1ca55e72ea9fd521b10f92', // P5-B1
      'test/cartelaView.test.js': 'c29d6d025263bb56c39d07aced99a1720324e76c4c1dd0927cc07ee61e787114', // P5-B1
      'test/cartelas.flow.test.js': 'd08f9b5f54dcf023f836fe81de785699404d55195c7c9b96e2c7f4e8df1e73f1', // redesign UI-1
      'saleRules.js': '84203cacf5723702d090cd48f029023e3749972434e5b4af9fec3818db13d535',
      'saleActions.js': '226b9393b2ad2d41207eb65dbd7299c91b90e8a73e48cebec721ed6374117708', // redesign UI-3
      'saleView.js': '89fc668e218606d3ee556c8f19101161c6788a65117a7619caad0426aaf0993e',
      'test/fakeSalesBackend.js': '3a5651304b9695d3a28d534518bb7b388c897b813d5b97dda12118e8ea289c9b',
      'test/saleRules.test.js': 'ea9169fc914044f363d83199b54a745db895bffb74833d58d9783786998544a6',
      'test/saleActions.test.js': 'ed1146b86bb3d30a4b22da8a511c658e82351110cc5cca7837bc31acfbc86c4f',
      'test/saleView.test.js': '5851618654e184f94dae07df2bbbe20af1a80236e0dc421d903cd08f0dc18ee4',
      'test/sales.flow.test.js': 'a6e3d39cc3a3f585b09b8bc6e5e0def971069cf07e8b356920e8c5d319e6de3d', // redesign UI-1
      'pinRules.js': 'aac38f8b8407e22800f4a87dd03e2e94ef7f0e67118557bf2d42ed3489629980',
      'pinActions.js': '67844e8ce60d47eed54c885dfe6b2c29ee426e7520da6cc0f099183190878d40', // redesign UI-3
      'accountView.js': '95c01e019cd0f40cbc3dfabc0a70589a68c179c17b2524f2bd79ffb8a30006a5',
      'test/fakeAccessBackend.js': '43747247ebacc6b3983cd97161a6aba2ba750ab917f4eb6d41d495425233fade',
      'test/pinRules.test.js': '53abfa9c4a22ce7ffd11e38447eca51d2a0ca221840652c6c81038832dc9b45f',
      'test/pinActions.test.js': 'a22a14c3ceaa81f54e72bff6e427e1ee25fd98818cfef5baf3d3d6ed6b20b27e',
      'test/accountView.test.js': '98deb4781bc18734092f6813bbafd1cc95c202e0784d7e01eda6a01478131e70',
      'test/account.flow.test.js': '9f2077899a6b12656e36dea6627c7b6528168a814568e7a9aaffa221d0294d4f', // redesign UI-2
      'settingsRules.js': '2ab72c8e90f1c4d1603d810336021ddfe69a642be41fc34f2c5deed7dccf9b5e', // the interval editor (owner approval 2026-12-09)
      'settingsActions.js': 'e0e4ebb1fe6b06e9906837dc1e4ce33867777060b5902bfc68daffa5b8a62129', // redesign UI-3
      'settingsView.js': '781dc0664b726c15647de1180d93f9fde6fa75e095d253098e2b8e40bf7d5807', // redesign UI-3; the interval editor (2026-12-09)
      'navView.js': '9646d723d047c11e9a0b81d73e692f58046a47699dd8af824bc83d520b5466a7', // redesign UI-1; P5-H
      'test/fakeSettingsBackend.js': '72d5b5e71e55eadc59ca3732034fae4619a08ea388f3dd64f88ac12505ce1c98',
      'test/settingsRules.test.js': 'c0c20995dc67eee6d4af31028a31911f51e83231e20e25a574baeda24d3d9806', // the approved 2,000 ms default
      'test/settingsActions.test.js': '9cc320ad4d8a365ec8f6b7b98bba8e38f5fabee9399ce1b0cf807bc272c3fc22',
      'test/settingsView.test.js': '8994f5c2e2ff1714c5f174bd407bdbb439e8f40d8468ba60bcbaf26f234cb8ed', // redesign UI-3
      'test/settings.flow.test.js': 'e86474ef3486a8b720c69e5224f0250f6c244f6255ae889032d56ff6c80dc67c', // redesign UI-3
      'test/navView.test.js': 'e6e4585ebfd0872d00c5c8141251c1dc0214c10260e3d54fc8b93e719491dbda', // redesign UI-1; P5-H
      'cancelRules.js': '2f5f5cbd28a9f2d7bcd837ead8c2bac57e25d6d55dd89780b6ad2fd445f9f346',
      'cancelActions.js': '7518610ab281769524901b283fa12e0c7782338d0948b90bb839088c24ab6a2a',
      'cancelView.js': '5c9d4382e45e31731fde1545789eed4823b7c09fb725123c07924d9aa6832a9c',
      'test/fakeCancelBackend.js': '7430bf6a60e67bb2aeb76c37c957288ff2d9839a18bea089dbbdec6b6ccc4e9e', // W2: RoundService.cancel refunds every sale; the fake has none
      'test/cancelRules.test.js': 'c1adb895dba5370768fa68ef7e29dbc606f3353fa0267694be6c3f0272841e8a',
      'test/cancelActions.test.js': 'b0cf891d77c82a2b579774fe7741e1d2e070a2f623630be6236c9ac160f60790',
      'test/cancelView.test.js': '1b317296319dded82f852121ef4cad02d00159c6b24c3e31d9da2a86a05b0832',
      'test/cancel.flow.test.js': 'bf827ff01a3130c6486e620275744e5230d9c192bb69ce5c2d97b71e66994eb2',
      'operatorRules.js': '11b13cb63dc68282cf58da7e59a8fc303332571847b64243e8598792221aafda', // redesign UI-3
      'operatorActions.js': '18c64e131210bf2764240cff21be4e763825201400bad2b7ac3d3773a1874ce3', // redesign UI-3
      'operatorView.js': 'd0f4aee9f026d4a96201224e1af0321d46483d32727e627136d6ce4cad4283cb', // B3d
      'test/fakeOperatorBackend.js': 'a0decc755cc644b26808b962a61298727007bad8ba1e1fc6c515b3a307807290',
      'test/operatorRules.test.js': '5d8451dcf29eef6a23722559cc81d0cfb7b61627e0e2800533f6672fe43458ad', // redesign UI-3
      'test/operatorActions.test.js': '09eb58fd5c8c50242b5b5df8ed6875790545db8e2bb57b1ae2754fc174bbc85b',
      'test/operatorView.test.js': '4eb6123eab502c850c4309cf28e6b481e7035a8da41007e14faef60175d6450f', // redesign UI-3
      'test/operators.flow.test.js': '77dfd499ca2bc8a2b8ec5fa797d44e402178023e2a9ea31d4609416d534b9a13', // redesign UI-3
      'autoDraw.js': '126665f2b341b42191717302b0e2793683f8927ee992bdbc37d009c7a3eb3ab1', // P5-E T5.1
      'autoDrawRules.js': '07c4f9c9ca87741aaa8af08f7b7cb8b62c95b5fc25ed7e57caab8b5cb3c15383', // P5-E
      'heartbeatWorker.js': '3d962899f45187288f70fa36eb2944ed9ed98525c0d993677ddefd520908a765', // P5-E
      'test/autoDrawRules.test.js': 'e1a8b79f838dc55d3f87c9048ed7288ea9e62b52c59b59412308c0bd48388242', // P5-E
      'test/autoDraw.test.js': 'df2f298b9e4237890d7f653b14d9c4f94e7533733278a675e577d66cf647fe82', // P5-E T5.1
      'test/heartbeatWorker.test.js': '03396ddc51d8b0aa4f81bef4741cf244ad42d55459e0c2fdb197f5e1d41f682d', // P5-E
      'test/auto.flow.test.js': 'dedf284e36c74020849867bcab77203af806f99e5b6d0cf0c3a321711055e86f', // P5-E
      'test/fakeWorker.js': '438b902b9632a737d8635060be89ef59d63615020794a8a1128fa689fade7cf9', // P5-E
    };
    for (const [f, h] of Object.entries(frozen)) assert.equal(sha(new URL(f, DIR)), h, f);
  });
});

describe('W1e: claims and the detected win', () => {
  test('the claim calls only in claimActions.js; the card sends nothing; W2 Confirm and Reject through onDecide; numbers only', () => {
    for (const f of JS) if (!['api.js', 'claimActions.js'].includes(f)) assert.doesNotMatch(code(f), /\.claimBoard\(|\.checkClaim\(/, `${f}: no claim call`);
    assert.equal((code('claimActions.js').match(/api\.claimBoard\(/g) ?? []).length, 1, 'one board read');
    assert.equal((code('claimActions.js').match(/api\.checkClaim\(/g) ?? []).length, 1, 'one check');
    assert.match(code('claimActions.js'), /api\.checkClaim\(roundId, \{ cartela: op\.cartela, clientRequestId: op\.requestId \}, \{\}\)/, 'the cartela and the request id only');
    assert.match(code('api.js'), /post\(`\/rounds\/\$\{idSegment\(id, 'roundId'\)\}\/claims`, \{ cartela: c\.cartela, clientRequestId: c\.clientRequestId \}/, 'api.js sends only these fields');
    const v = code('claimView.js');
    assert.doesNotMatch(v, /\bapi\b|fetch|setTimeout|setInterval/, 'the view sends nothing and has no timer');
    // W2: the decision calls only in claimActions.js, once each; the view only calls onDecide; enabled only for a pending win offered
    // to win.declare (claimRules.js decisionChoice). The PIN and the fingerprints are emptied at once on submit.
    for (const f of JS) if (!['api.js', 'claimActions.js'].includes(f)) assert.doesNotMatch(code(f), /\.confirmWin\(|\.rejectWin\(/, `${f}: no decision call`);
    assert.equal((code('claimActions.js').match(/api\.confirmWin\(/g) ?? []).length, 1, 'one confirm');
    assert.equal((code('claimActions.js').match(/api\.rejectWin\(/g) ?? []).length, 1, 'one reject');
    assert.match(code('api.js'), /\{ cards: cards\.map\(\(c\) => \(\{ cartela: c\.cartela, fingerprint: c\.fingerprint \}\)\), pin \}/, 'confirm sends only the cards and the PIN');
    assert.match(code('api.js'), /\/win\/reject`, \{ reason, pin \}/, 'reject sends only the reason and the PIN');
    assert.match(v, /confirmBtn\.disabled = offer === null \|\| deciding;\n\s*rejectBtn\.disabled = offer === null \|\| deciding;/);
    assert.match(v, /const pin = decidePin\.value;\n\s*decidePin\.value = '';/, 'the PIN emptied at once');
    assert.match(code('claimRules.js'), /\(s\.sessionInfo\?\.actions \?\? \[\]\)\.includes\('win\.declare'\)/);
    for (const f of ['claimRules.js', 'claimActions.js', 'claimView.js']) {
      assert.doesNotMatch(code(f), /settle|payout|playerLabel|soldBy|checkedBy/i, `${f}: no settlement, no payout, no person (D9)`);
    }
    assert.doesNotMatch(v, /clientRequestId|requestId/, 'the view never sees a request id');
  });

  test('events reload the board; the stream recovery reloads it; the card is placed, loaded and emptied by dashboard.js', () => {
    const e = code('events.js');
    assert.match(e, /'win\.detected': Object\.freeze\(\['overview', 'liveRound', 'rounds', 'claims'\]\),/);
    assert.match(e, /'claim\.checked': Object\.freeze\(\['claims'\]\),/);
    assert.match(e, /'claim\.duplicate': Object\.freeze\(\['claims'\]\),/);
    assert.match(e, /export const REFRESH_KEYS = Object\.freeze\(\[[^\]]*'claims'(, 'money')?\]\);/, 'a reconnect reloads every part, the board too'); // P5-H: and the Money tab
    const d = code('dashboard.js');
    assert.match(d, /claims: \(\) => \(view === 'round' \? claimActions\.load\(\) : undefined\),/, 'only on the Round tab');
    assert.match(d, /if \(view === 'round'\) void claimActions\.load\(\);/, 'loaded when the Round tab opens');
    assert.match(d, /view === 'round' && claimActions\.stale\(\)\) void claimActions\.load\(\);/, 'another live round or state');
    assert.equal((d.match(/claimCard\.clear\(\)/g) ?? []).length, 3, 'session change, tab exit, pagehide');
    assert.match(d, /bellView\.close\(\);\n\s*claimCard\.clear\(\);/, 'session change: emptied before the reset');
    assert.match(d, /if \(view === 'account'\) passwordCard\.clear\(\);\n\s*if \(view === 'round'\) claimCard\.clear\(\);/, 'leaving the tab: emptied');
    assert.match(d, /live\?\.stop\(\);\n\s*claimCard\.clear\(\);[^\n]*\n\s*if \(live !== null\) store\.set/, 'pagehide: emptied with the stream stopped');
    assert.match(d, /addEventListener\('pagehide', \(\) => \{\n(?:[^\n]*\n)*?\s*claimCard\.clear\(\);/, 'pagehide: emptied');
  });

  test('win_pending is a round state everywhere the dashboard checks one; the overview names it', () => {
    for (const f of ['api.js', 'rules.js', 'events.js']) assert.match(code(f), /'paused', 'win_pending', 'won'/, f);
    assert.match(code('overviewView.js'), /win_pending: 'Possible BINGO: waiting for the main admin',/);
  });
});
