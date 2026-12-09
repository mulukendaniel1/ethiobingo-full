// @ts-check
// The operator dashboard bootstrap (Stage S3b). Wires the S3a core (config, session, api, store) to the views and the TV window.
//   start      config.js checks the page values first; an invalid configuration shows a message and nothing else starts.
//   TV         session.exposeToTv(window) once, before anything else, so a TV window opened later finds the getter (S2).
//   sign-in    loginView -> session.login. On success GET /session: 403 means the admin account is not on the operator allowlist,
//              so the dashboard signs out again (POST /logout, token dropped) and says so. Then the overview loads.
//   sign-out   session.logout(api.logout): the token is dropped whatever the server answered; the page resets.
//   expiry     any 401 (api.js -> session.expired) resets the page and shows the server's reason.
//   resets     every sign-in, sign-out and expiry resets the store, so no answer of an earlier session is shown (store tickets
//              and api.js epochs).
//   live       (S3c, only with env.live) GET /events through events.js and the frozen tvStream.js, started once GET /session has
//              succeeded, one stream per session epoch. Events are signals: a valid one reloads its parts through REST (the
//              overview here), merged and bounded; back to live after a break reloads everything once. Nothing from an event
//              is shown. Statuses go to the header (shellView wording: it describes this dashboard's stream, never the TV
//              screen); 401 and 403 on the stream are checked through GET /session (api.js handles a 401 there as expiry; 403
//              signs out with the allowlist message); details go to the message area. The stream stops before every session
//              change (sign-out, expiry, another account) and on pagehide; a page restored from the back/forward cache starts a
//              new one. Stopped and replaced instances cannot reach the page (events.js).
//   tabs       (S3d-1) Overview and Round, in memory only; every session change goes back to Overview. The Round tab is
//              roundView.js, built once and updated in place; its buttons call roundActions.js, the only module that makes
//              round and draw calls (this file makes none). The drawn-ball list loads when the tab opens, on a draws event while
//              it is open, and when the overview shows another live round.
//   cartelas   (S3d-2a) the Cartelas tab is cartelaView.js, built once and updated in place; cartelaActions.js makes its requests
//              (the only module that registers cartelas). The cartela list and the live round's sold numbers load when the tab
//              opens; the sold numbers again on a sales event while it is open and when the overview shows another live round.
//              Registrations have no event: other operators' ones appear after Reload the board.
//   sales      (S3d-2b) the Sales tab is saleView.js, built once and updated in place; saleActions.js makes its requests (the
//              only module that sells a cartela; this file sells nothing). The round list and the shown round's sales load when
//              the tab opens; the sales again on a sales event while it is open and, while it follows the live round, when the
//              overview shows another live round; the round list on a round event while it is open. Every sales event, on every
//              tab, also checks in the background the rounds that hold sales set aside (events.js does not say which round an
//              event is about); that check changes nothing the tab shows.
//   account    (S3e-1) the Account tab is accountView.js, built once and updated in place; pinActions.js makes its requests (the
//              only module that sets or changes a PIN). Its PIN status is the view's own, loaded with GET /pin when the tab opens;
//              sessionInfo is never replaced. Every PIN field is emptied on submit, on every session change (before the reset),
//              when the tab is left and on pagehide. No PIN is kept in the store, and no PIN request is ever sent again by itself.
//   settings   (S3e-2) the Settings tab is settingsView.js, built once and updated in place; settingsActions.js makes its requests
//              (the only module that reads or changes a setting). The settings load when the tab opens and on Reload settings;
//              settings have no event. Only an account whose actions include settings.change (the main admin) gets the change
//              form; the automatic draw interval is read only. The PIN and the typed percentage are emptied on every session
//              change (before the reset), when the tab is left and on pagehide; the PIN also on submit. No save is sent again by
//              itself.
//   cancel     (S3e-3) the Round tab also holds cancelView.js, a card below the round panel, built once and updated in place;
//              cancelActions.js makes its request (the only module that cancels a round) and holds the round lock while it runs,
//              so a cancel and a round action never run together. The card offers the live round when this account may cancel it
//              in its state; the backend decides again. Its PIN and reason are emptied on every session change (before the
//              reset), when the tab is left and on pagehide; the PIN also on submit. No cancel is sent again by itself.
//   operators  (S3e-4) the Settings tab also holds operatorView.js, a section below the settings, built once and updated in
//              place; operatorActions.js makes its requests (the only module that reads or changes the operator allowlist or
//              resets another account's PIN). Only the main admin gets the section, and its list loads when the tab opens and on
//              Reload operators; there is no event for it. Its PINs and the typed user id are emptied on every session change
//              (before the reset), when the tab is left and on pagehide; a PIN also on submit. No change is sent again by itself.
//   history    (S3e-5) the Round tab also holds historyView.js, a read-only section below the cancel card, built once and
//              updated in place; historyActions.js makes its requests (GET /rounds?limit=50 and GET /rounds/:id/draws, nothing
//              else). Nothing loads until Show round history; it loads again on Reload history and when the Round tab opens while
//              it is shown. Its filters apply to the loaded rounds only (the backend takes none) and are forgotten on a session
//              change; the store reset empties the list and the details.
//   patterns   (P5-C) the Round tab also holds patternView.js, a card right below the round panel, built once and updated in
//              place; patternActions.js makes its requests (the only module that reads or saves winning patterns). It loads when
//              the Round tab opens, on a patterns.changed event while it is open (a save by any main admin reaches every
//              dashboard), and when the overview shows another live round or another state. Only the main admin gets the editor,
//              while the round is selling. Its PIN and unsaved choice are emptied on every session change (before the reset), when
//              the tab is left and on pagehide; the PIN also on submit. No save is sent again by itself.
//   claims     (W1e) the Round tab also holds claimView.js, below the winning patterns card: the detected win (candidate cartela
//              numbers, codes, patterns, the completing ball; Confirm and Reject disabled until W2), the check form and the newest
//              checks with their status. claimActions.js makes its requests (the only module that reads the board or checks a
//              claim). It loads when the Round tab opens, on win.detected, claim.checked and claim.duplicate, on a snapshot or a
//              reconnect (the stream reloads every part), and when the overview shows another live round or another state. Its
//              cartela field is emptied on every session change, when the tab is left and on pagehide.
//   keyed      (P5-D) the first keyed entry held by the round panel is dropped, with both fields, when the Round tab is left and on
//              pagehide (roundPanel.clear()); a page restored from the back/forward cache starts at the first entry.
//   auto       (P5-E) one automatic drawing controller (autoDraw.js) follows the store: while a live auto round draws it keeps
//              the heartbeat worker going. It is stopped before every sign-out request (POST /logout), first on every session
//              change, and on pagehide; a new session or a page restored from the back/forward cache allows it again.
//   notices    (redesign UI-2) one notification system: notify (also named say, for every existing caller) records each one in
//              the history (notifications.js, the tab's session storage) and shows it as a toast; the newest three are shown, a
//              success closes after five seconds. The bell (notificationView.js) shows the history. A session that ends clears it.
//   B3d        two sign-ins on one screen (loginView.js): Operator (a Physical Bingo account: session.loginOperator, the
//              physicalbackend's POST /auth/login) and Main Admin (the admin system account: session.login, unchanged). An operator
//              account signed in with a temporary password gets only the forced password change (passwordView.js, forced) and the
//              header's Log out: no GET /session, no overview, no live stream until passwordActions.js has changed the password and
//              the new token replaced the old one (a new session epoch: the page then starts as after any sign-in). A Physical
//              operator also gets Change your password on the Account tab. The main admin gets the Operator accounts section
//              (accountAdminView.js, accountAdminActions.js) below the Operators section of the Settings tab: the accounts and
//              their status, Create account and Reset password, each answered with a temporary password shown there once and
//              never in a message, the store or the notification history. A Physical session whose account was disabled or
//              suspended, or that was ended elsewhere, ends here with a message that says why (api.js: 401 and the guard's 403s).
//              Every password field is emptied on submit, on every session change, when its tab is left and on pagehide.
// Nothing here declares a winner, settles, pays out or voids
// a sale; this version has no route for them. No event starts any action, and no timer draws a ball.

import { buildAccountPanel } from './accountView.js';
import { makeAccountAdminActions } from './accountAdminActions.js';
import { buildAccountAdminSection } from './accountAdminView.js';
import { makePasswordActions } from './passwordActions.js';
import { buildPasswordForm } from './passwordView.js';
import { createApi } from './api.js';
import { createAutoDrawControl } from './autoDraw.js';
import { makeCancelActions } from './cancelActions.js';
import { buildCancelCard } from './cancelView.js';
import { makeOperatorActions } from './operatorActions.js';
import { buildOperatorSection } from './operatorView.js';
import { makeSubscriptionActions } from './subscriptionActions.js';
import { buildSubscriptionPanel } from './subscriptionView.js';
import { makeMoneyActions } from './moneyActions.js';
import { buildMoneyPanel } from './moneyView.js';
import { makeMyPaymentActions } from './myPaymentActions.js';
import { buildMyPaymentPanel } from './myPaymentView.js';
import { makePatternActions } from './patternActions.js';
import { buildPatternCard } from './patternView.js';
import { makeClaimActions } from './claimActions.js';
import { buildClaimCard } from './claimView.js';
import { cartelaStateOf, makeCartelaActions } from './cartelaActions.js';
import { buildCartelaPanel } from './cartelaView.js';
import { readConfig } from './config.js';
import { el, setChildren } from './dom.js';
import { historyDetailOf, makeHistoryActions } from './historyActions.js';
import { makeRecordActions } from './recordActions.js';
import { makeWinCheckActions } from './winCheck.js';
import { buildRecordSection } from './recordView.js';
import { buildHistorySection } from './historyView.js';
import { createLiveUpdates } from './events.js';
import { createSignInScreen } from './loginView.js';
import { makeSaleActions, saleStateOf } from './saleActions.js';
import { buildSalePanel } from './saleView.js';
import { TAB_IDS, buildNav } from './navView.js';
import { renderOverview } from './overviewView.js';
import { makePinActions } from './pinActions.js';
import { drawsOf, liveRoundOf, makeRoundActions } from './roundActions.js';
import { buildRoundPanel } from './roundView.js';
import { createSession } from './session.js';
import { makeSettingsActions } from './settingsActions.js';
import { buildSettingsPanel } from './settingsView.js';
import { createShell } from './shellView.js';
import { createStore, withBusy, withMessage, withoutMessage } from './store.js';
import { createNotificationCenter } from './notifications.js';
import { copyToClipboard } from './components.js';
import { buildNotificationBell } from './notificationView.js';
import { createTvControl } from './tvControl.js';

/** @typedef {import('./api.js').ApiError} ApiError */
/** @typedef {import('./config.js').ConfigResult} ConfigResult */

const QUIET = new Set(['stale_session', 'cancelled', 'session_ended', 'no_session']); // already handled, or no longer relevant
const NOT_ON_ALLOWLIST = 'This account is not on the operator allowlist. Ask the main admin to add it.';
// S3d-0. api.js keeps the code the server names: an account that is not on the allowlist gets 403 not_operator
// (physicalbackend/src/http/access.ts). A 403 without a code arrives as 'forbidden'.
const NOT_ALLOWED = new Set(['forbidden', 'permission_denied', 'not_operator']);

// B3d: why a session ended, from the backend's 401 and 403 messages (physicalbackend/src/auth/guard.ts): its own words first, as
// before, then what they mean. Any other message is shown as it came.
/** @type {Readonly<Record<string, string>>} */
const ENDED_TEXT = Object.freeze({
  'Duplicate session detected': 'This account signed in somewhere else, which ended this session.',
  'Not authenticated': 'This session was ended: signed out elsewhere, its password was reset, or its account was changed. Sign in again.',
  'This account is disabled': 'Ask the main admin to enable it.',
  'This account is suspended': 'Its subscription is suspended. Contact the main admin.',
  'Change your password before doing anything else': 'Sign in again to change the password.',
});
/** @param {string} message */
const endedText = (message) => (ENDED_TEXT[message] === undefined ? `Signed out: ${message}` : `Signed out: ${message}. ${ENDED_TEXT[message]}`);

/** @param {unknown} err */
const errorCode = (err) => (typeof err === 'object' && err !== null && typeof /** @type {{ code?: unknown }} */ (err).code === 'string' ? /** @type {{ code: string }} */ (err).code : 'unknown');
/** @param {unknown} err */
const errorText = (err) => (err instanceof Error ? err.message : 'Something went wrong.');

/**
 * @param {{
 *   doc: Document,
 *   win: Window,
 *   config: ConfigResult,
 *   fetchImpl?: typeof fetch,
 *   setTimer?: (fn: () => void, ms: number) => unknown,
 *   clearTimer?: (id: unknown) => void,
 *   createWorker?: import('./autoDraw.js').WorkerFactory,
 *   setNoticeTimer?: (fn: () => void, ms: number) => unknown,
 *   clearNoticeTimer?: (id: unknown) => void,
 *   now?: () => number,
 *   live?: {
 *     createStream?: typeof import('../tv/tvStream.js').createTvStream,
 *     streamOptions?: import('./events.js').StreamOptions,
 *     maxReplacements?: number,
 *   },
 * }} env
 */
export function startDashboard(env) {
  const { doc } = env;
  const mount = doc.getElementById('app');
  if (mount === null) return null;
  if (!env.config.ok) {
    setChildren(doc, mount, el(doc, 'section', { attrs: { class: 'config-error', role: 'alert', 'data-role': 'config-error' } },
      el(doc, 'h1', {}, 'The dashboard cannot start'),
      el(doc, 'p', {}, `Configuration problem: ${env.config.problem}`)));
    return null;
  }
  const cfg = env.config.config;
  const store = createStore();

  /** @type {(change: import('./session.js').SessionChange) => void} */
  let onSessionChange = () => undefined;
  const session = createSession({ adminLoginUrl: cfg.adminLoginUrl, apiBase: cfg.apiBase, ...(env.fetchImpl ? { fetchImpl: env.fetchImpl } : {}), onChange: (c) => onSessionChange(c) });
  session.exposeToTv(env.win); // the one read-only getter of S2, defined before any TV window can exist
  const api = createApi({ baseUrl: cfg.apiBase, session, ...(env.fetchImpl ? { fetchImpl: env.fetchImpl } : {}) });
  const tv = createTvControl({
    win: env.win,
    onChange: (tvWindow) => store.set({ tvWindow }),
    ...(env.setTimer ? { setTimer: env.setTimer } : {}),
    ...(env.clearTimer ? { clearTimer: env.clearTimer } : {}),
  });

  // Redesign UI-2: one notification system. notify records the notification in the history (notifications.js), then shows it as a
  // toast (store messages, the newest three); a success closes itself after five seconds. say is the same function under the name
  // every existing caller uses.
  const notices = createNotificationCenter({
    win: env.win,
    ...(env.setNoticeTimer ? { setTimer: env.setNoticeTimer } : {}),
    ...(env.clearNoticeTimer ? { clearTimer: env.clearNoticeTimer } : {}),
    ...(env.now ? { now: env.now } : {}),
  });
  let noticeSeq = 0; // never restarted, so a timer can only ever close its own message
  /** @type {Map<number, () => void>} the Retry of each shown failed load, by message id (redesign UI-3) */
  const retries = new Map();
  /**
   * The toast shows message as it is; the history keeps its safe version (notifications.js historyText).
   * Redesign UI-3: extra.section names the dashboard section on the toast, and before an error's history message when the message
   * does not already start with it; extra.retry, for a failed load, is offered as Retry on the toast. A Retry runs only on a click.
   * @param {import('./store.js').MessageKind} type @param {string} message @param {readonly string[]} [mask] values the history hides
   * @param {{ section?: string, retry?: () => void }} [extra]
   */
  const notify = (type, message, mask = [], extra = {}) => {
    noticeSeq += 1;
    const id = noticeSeq;
    const section = extra.section;
    notices.record(type, type !== 'error' || section === undefined || message.startsWith(`${section}:`) ? message : `${section}: ${message}`, mask);
    store.update((s) => withMessage(s, type, message, id, { ...(section === undefined ? {} : { section }), retry: extra.retry !== undefined }));
    if (extra.retry !== undefined) retries.set(id, extra.retry);
    const shown = new Set(store.get().messages.map((m) => m.id));
    for (const k of [...retries.keys()]) if (!shown.has(k)) retries.delete(k); // a closed or pushed-out toast: its Retry is gone
    if (type === 'success') notices.autoClose(() => store.update((s) => withoutMessage(s, id)));
  };
  const say = notify;
  /** The same notify, naming its section. @param {string} section @returns {typeof notify} */
  const sayIn = (section) => (type, message, mask = [], extra = {}) => notify(type, message, mask, { ...extra, section });
  /** A copy button of an id (redesign UI-3); the message never holds the id. @param {string} id */
  const copyId = (id) => void copyToClipboard(env.win, id).then((ok) => notify(ok ? 'success' : 'error', ok
    ? 'ID copied.'
    : 'Copy: the browser did not allow copying. Select the ID and copy it by hand.', [], { section: 'Copy' }));
  // S3d-0: an account that is no longer on the allowlist is signed out with the allowlist message (live updates, round actions)
  const notAllowed = () => {
    autoControl.stop(); // P5-E: no heartbeat after the sign-out request
    void session.logout(() => api.logout()).then(() => sayIn('Session')('error', NOT_ON_ALLOWLIST));
  };

  /** @type {string} */ let view = 'overview';
  // redesign UI-3: each module's notifications name its section
  const actions = makeRoundActions({ api, store, say: sayIn('Round'), notAllowed, reloadOverview: () => loadOverview() });
  const cartelaActions = makeCartelaActions({ api, store, say: sayIn('Cartelas'), notAllowed, reloadOverview: () => loadOverview() });
  const saleActions = makeSaleActions({ api, store, say: sayIn('Sales'), notAllowed, reloadOverview: () => loadOverview() });
  const pinActions = makePinActions({ api, store, say: sayIn('Account'), notAllowed });
  const settingsActions = makeSettingsActions({ api, store, say: sayIn('Settings'), notAllowed });
  const cancelActions = makeCancelActions({ api, store, say: sayIn('Round'), notAllowed, reloadOverview: () => loadOverview() });
  const operatorActions = makeOperatorActions({ api, store, say: sayIn('Operators'), notAllowed });
  const accountAdminActions = makeAccountAdminActions({ api, store, say: sayIn('Operator accounts'), notAllowed }); // B3d
  const passwordActions = makePasswordActions({ api, session, store, say: sayIn('Account') }); // B3d
  /** @type {import('./session.js').PasswordChange | null} B3d: the operator account that must change its password first */
  let passwordChange = null;
  const subscriptionActions = makeSubscriptionActions({ api, store, say: sayIn('Subscriptions'), notAllowed });
  const myPaymentActions = makeMyPaymentActions({ api, store, say: sayIn('Subscription'), notAllowed });
  const historyActions = makeHistoryActions({ api, store, notAllowed });
  const recordActions = makeRecordActions({ api, store, notAllowed }); // P5-J: the record of an ended round, read only
  const winCheckActions = makeWinCheckActions({ api, store, notAllowed }); // WIN CHECK: the server checks every sold cartela, read only
  const patternActions = makePatternActions({ api, store, say: sayIn('Round'), notAllowed, reloadOverview: () => loadOverview() });
  const claimActions = makeClaimActions({ api, store, say: sayIn('Claims'), notAllowed, reloadOverview: () => loadOverview() }); // W1e; W2: the decision
  const moneyActions = makeMoneyActions({ api, store, say: sayIn('Money'), notAllowed, reloadOverview: () => loadOverview() }); // P5-H
  // P5-E: render is defined below; the controller calls onChange only after a store change or an answer
  const autoControl = createAutoDrawControl({ api, onChange: () => render(store.get()), reloadOverview: () => loadOverview(), ...(env.createWorker ? { createWorker: env.createWorker } : {}) });

  async function loadOverview() {
    const t = store.begin('overview');
    store.update((s) => withBusy(s, 'overview', true));
    try {
      const overview = await api.overview({});
      /** @type {number[]} */ let lastFive = [];
      if (overview.liveRound !== null && overview.liveRound.drawCount > 0) {
        const d = await api.draws(overview.liveRound.round.id, {});
        lastFive = d.draws.slice(-5).reverse().map((x) => x.ball);
      }
      // On the Round tab, another live round (or none) means another draw list; on the Cartelas tab, other sold cartelas.
      if (store.commit(t, { overview: { overview, lastFive } }) && view === 'round' && (overview.liveRound?.round.id ?? null) !== (drawsOf(store.get())?.roundId ?? null)) void actions.loadDraws();
      if (store.isLatest(t) && view === 'cartelas' && (overview.liveRound?.round.id ?? null) !== (cartelaStateOf(store.get()).sold?.roundId ?? null)) void cartelaActions.loadSold();
      // On the Sales tab, while it follows the live round: another live round (or none) means other sales. A picked round stays.
      // On the Round tab: another live round, or another state (a start locks the patterns), means another pattern card.
      if (store.isLatest(t) && view === 'round' && patternActions.stale()) void patternActions.load();
      // W1e: on the Round tab, another live round or another state (a detected win) means another claim board.
      if (store.isLatest(t) && view === 'round' && claimActions.stale()) void claimActions.load();
      if (store.isLatest(t) && view === 'sales' && saleStateOf(store.get()).selection.followLiveRound && (overview.liveRound?.round.id ?? null) !== (saleStateOf(store.get()).list?.roundId ?? null)) void saleActions.loadSales();
    } catch (err) {
      if (store.isLatest(t) && !QUIET.has(errorCode(err))) say('error', `Overview: ${errorText(err)}`, [], { section: 'Overview', retry: () => void loadOverview() });
    } finally {
      if (store.isLatest(t)) store.update((s) => withBusy(s, 'overview', false));
    }
  }

  async function afterSignIn() {
    const t = store.begin('session');
    try {
      const info = await api.session({});
      if (!store.commit(t, { sessionInfo: { ...info, actions: [...info.actions] } })) return;
    } catch (err) {
      if (!store.isLatest(t)) return;
      const code = errorCode(err);
      if (NOT_ALLOWED.has(code)) {
        autoControl.stop();
        await session.logout(() => api.logout());
        sayIn('Session')('error', NOT_ON_ALLOWLIST);
        return;
      }
      if (QUIET.has(code)) return;
      autoControl.stop();
      await session.logout(() => api.logout());
      sayIn('Session')('error', `Could not load the operator session: ${errorText(err)}`);
      return;
    }
    live?.start(); // only now: the session is valid and still current (the commit above checked it)
    await loadOverview();
  }

  const live = env.live
    ? createLiveUpdates({
        url: `${cfg.apiBase}/events`,
        session,
        // events.js (frozen) reads only 'forbidden' as "no longer allowed"; not_operator means the same, so it is passed on as that
        checkSession: () => api.session({}).catch((err) => {
          throw errorCode(err) === 'not_operator' ? { status: 403, code: 'forbidden' } : err;
        }),
        // liveRound is not wired: the overview holds the live round, so a round event would load it twice
        refresh: {
          overview: () => loadOverview(),
          draws: () => (view === 'round' ? actions.loadDraws() : undefined),
          sales: () => Promise.all([
            view === 'cartelas' ? cartelaActions.loadSold() : undefined, // the sold numbers only, never the sales themselves
            view === 'sales' ? saleActions.loadSales() : undefined,
            saleActions.checkDiscarded(view === 'sales'), // every tab: the rounds holding sales set aside, in the background
          ]),
          rounds: () => (view === 'sales' ? saleActions.loadRounds() : undefined),
          patterns: () => (view === 'round' ? patternActions.load() : undefined), // P5-C (C-4)
          claims: () => (view === 'round' ? claimActions.load() : undefined), // W1e: win.detected, claim.*, a snapshot, a reconnect
          money: () => (view === 'money' ? moneyActions.load() : undefined), // P5-H: decisions, cancels, closes, a snapshot, a reconnect
        },
        onStatus: (connection) => store.set({ connection }),
        onNotice: (kind, text) => sayIn('Live updates')(kind, text),
        onNotAllowed: notAllowed,
        streamOptions: { ...(env.fetchImpl ? { fetchImpl: env.fetchImpl } : {}), ...(env.live.streamOptions ?? {}) },
        ...(env.live.createStream ? { createStream: env.live.createStream } : {}),
        ...(env.live.maxReplacements !== undefined ? { maxReplacements: env.live.maxReplacements } : {}),
      })
    : null;

  onSessionChange = (c) => {
    autoControl.stop(); // P5-E: first of all, no heartbeat of the old session
    notices.cancelTimers(); // UI-2: the messages they would close go with the reset
    bellView.close();
    claimCard.clear(); // W1e: no cartela typed in the last session stays in the field
    moneyPanel.clear(); // P5-H: nor a payment PIN
    if (c.kind !== 'signed_in') notices.clear(); // UI-2: a session that ends takes its history with it (the next person sees none)
    forcedPassword.clear(); // B3d: no password typed in the last session stays in a field
    passwordCard.clear();
    accountSection.clear(); // nor an account PIN, typed fields or a temporary password
    passwordChange = c.kind === 'signed_in' ? c.passwordChange ?? null : null;
    live?.stop(); // first: no status or reload of the old session can reach the page after the reset
    accountPanel.clear(); // no PIN typed in the last session stays in a field, shown or not
    settingsPanel.clear(); // nor a settings PIN or percentage
    cancelCard.clear(); // nor a cancel PIN or reason
    patternCard.clear(); // nor a pattern PIN or unsaved choice
    operatorSection.clear(); // nor an operator PIN or user id
    subscriptionPanel.clear(); // nor a subscription PIN, price or reason
    view = 'overview'; // every session starts on the overview
    store.reset(); // nothing of the previous session (or account) stays on the page
    store.set({ tvWindow: tv.status() });
    if (c.kind === 'signed_in' && passwordChange !== null) {
      // B3d: only the password change until it is done: no session read, no overview, no stream
      forcedPassword.setAccount(passwordChange.fullName, passwordChange.username);
      store.set({ sessionStatus: 'signed_in' });
    } else if (c.kind === 'signed_in') {
      autoControl.allow();
      store.set({ sessionStatus: 'signed_in' });
      void afterSignIn();
    } else if (c.kind === 'expired') {
      login.clear();
      sayIn('Session')('error', endedText(c.message));
    } else {
      login.clear();
      sayIn('Session')(c.serverConfirmed ? 'info' : 'error', c.serverConfirmed ? 'Signed out.' : 'Signed out on this computer. The server could not be reached to confirm it; the session will expire on its own.');
    }
  };

  const login = createSignInScreen(doc, { // B3d: Operator and Main Admin tabs
    async onSubmit(email, password) {
      store.set({ sessionStatus: 'signing_in' });
      const r = await session.login(email, password);
      if (!r.ok && session.token() === null) store.set({ sessionStatus: 'signed_out' });
      if (!r.ok && session.token() !== null) store.set({ sessionStatus: 'signed_in' }); // an earlier session is still in place
      return r.ok ? { ok: true } : { ok: false, message: r.message };
    },
    async onOperatorSubmit(username, password) { // B3d: a Physical Bingo operator account
      store.set({ sessionStatus: 'signing_in' });
      const r = await session.loginOperator(username, password);
      if (!r.ok && session.token() === null) store.set({ sessionStatus: 'signed_out' });
      if (!r.ok && session.token() !== null) store.set({ sessionStatus: 'signed_in' }); // an earlier session is still in place
      return r.ok ? { ok: true } : { ok: false, message: r.message };
    },
  });

  const bellView = buildNotificationBell(doc, { center: notices });
  const shell = createShell(doc, {
    activity: bellView,
    onDismiss: (id) => store.update((s) => withoutMessage(s, id)),
    onRetry: (id) => { // redesign UI-3: the toast closes and the same load runs again
      const again = retries.get(id);
      retries.delete(id);
      store.update((s) => withoutMessage(s, id));
      again?.();
    },
    onOpenTv: () => {
      tv.open();
    },
    onLogout: () => {
      if (store.get().busy['logout']) return;
      store.update((s) => withBusy(s, 'logout', true));
      autoControl.stop(); // P5-E: the heartbeat worker ends before the sign-out request
      void session.logout(() => api.logout()).finally(() => store.update((s) => withBusy(s, 'logout', false)));
    },
  });
  setChildren(doc, mount, shell.element);

  const nav = buildNav(doc, (id) => {
    if (id === view || !TAB_IDS.includes(id)) return;
    if (view === 'settings') operatorSection.clear();
    if (view === 'settings') accountSection.clear(); // B3d: its PIN, typed fields and any temporary password
    if (view === 'account') passwordCard.clear();
    if (view === 'round') claimCard.clear(); // W1e: the cartela typed but not checked
    if (view === 'round') roundPanel.clear(); // P5-D: a held keyed entry does not outlive the tab
    if (view === 'round') cancelCard.clear();
    if (view === 'round') patternCard.clear();
    if (view === 'account') accountPanel.clear(); // leaving: a PIN typed but not sent does not stay in a hidden field
    if (view === 'settings') settingsPanel.clear();
    if (view === 'subscriptions') subscriptionPanel.clear();
    if (view === 'money') moneyPanel.clear(); // P5-H
    view = id;
    render(store.get());
    if (view === 'round') void actions.loadDraws();
    if (view === 'round') void historyActions.open();
    if (view === 'round') void patternActions.load();
    if (view === 'round') void claimActions.load(); // W1e
    if (view === 'cartelas') cartelaActions.open();
    if (view === 'sales') saleActions.open();
    if (view === 'settings') void settingsActions.open();
    if (view === 'settings') void operatorActions.open();
    if (view === 'settings') void accountAdminActions.open(); // B3d
    if (view === 'account') accountPanel.open();
    if (view === 'subscriptions') void subscriptionActions.open();
    if (view === 'subscriptions') void myPaymentActions.open();
    if (view === 'money') void moneyActions.load(); // P5-H
  });
  const roundPanel = buildRoundPanel(doc, {
    onCreate: (mode) => actions.create(mode),
    onCommand: (name) => actions.command(name),
    onDrawNext: () => actions.nextBall(),
    onDrawKeyed: (text) => actions.keyedBall(text),
    onReload: () => actions.reload(),
    autoView: () => autoControl.view(),
    onWinCheck: () => { const live = liveRoundOf(store.get()); return winCheckActions.check(live === null ? null : live.round); },
  });
  const patternCard = buildPatternCard(doc, {
    onSave: (roundId, roundNumber, picked, expectedRevision, pin) => patternActions.save(roundId, roundNumber, picked, expectedRevision, pin),
    onReload: () => patternActions.load(),
  });
  const claimCard = buildClaimCard(doc, { // W1e
    onCheck: (roundId, roundNumber, cartela) => claimActions.check(roundId, roundNumber, cartela),
    onReload: () => claimActions.load(),
    onDecide: (roundId, roundNumber, what, pin) => claimActions.decide(roundId, roundNumber, what, pin), // W2
  });
  const cancelCard = buildCancelCard(doc, {
    onCancel: (roundId, roundNumber, reason, pin) => cancelActions.cancel(roundId, roundNumber, reason, pin),
  });
  const recordSection = buildRecordSection(doc, { onCheckIntegrity: () => recordActions.checkIntegrity() });
  const historySection = buildHistorySection(doc, {
    onShow: () => historyActions.show(),
    onHide: () => {
      recordActions.clear();
      return historyActions.hide();
    },
    onReload: () => historyActions.load(),
    onSelect: (roundId) => {
      const selected = historyActions.select(roundId); // sets the details at once, before any request answers
      const open = historyDetailOf(store.get());
      if (open !== null && open.round.id === roundId) void recordActions.load(open.round); // P5-J
      return selected;
    },
    onCloseDetail: () => {
      recordActions.clear();
      return historyActions.closeDetail();
    },
    onCopy: copyId,
  }, recordSection.element);
  // The Round tab: the round panel and, below it, the winning patterns card, the claims card (W1e), the cancel card and the round
  // history.
  const roundTab = {
    element: el(doc, 'div', { attrs: { 'data-role': 'round-tab' } }, roundPanel.element, patternCard.element, claimCard.element, cancelCard.element, historySection.element),
    /** @param {import('./store.js').DashboardState} s */
    update: (s) => {
      roundPanel.update(s);
      patternCard.update(s);
      claimCard.update(s);
      cancelCard.update(s);
      historySection.update(s);
      recordSection.update(s);
    },
  };
  const cartelaPanel = buildCartelaPanel(doc, {
    onReload: () => cartelaActions.reload(),
    onRegister: (list) => cartelaActions.register(list),
    onCheckAgain: () => cartelaActions.checkAgain(),
    onSendAgain: () => cartelaActions.sendAgain(),
    onSetAside: () => cartelaActions.setAside(),
    onCreateDeck: (pin) => cartelaActions.createDeck(pin), // P5-B1: the deck panel (card.deck.manage, the backend decides)
    onActivateDeck: (deckId, pin) => cartelaActions.activateDeck(deckId, pin),
  });
  const salePanel = buildSalePanel(doc, {
    onReload: () => saleActions.reload(),
    onSelectRound: (roundId) => saleActions.selectRound(roundId),
    onFollowLive: () => saleActions.followLive(),
    onSubmitSale: (cartela, playerLabel) => saleActions.submit(cartela, playerLabel),
    onCheck: () => saleActions.check(),
    onRetry: () => saleActions.retry(),
    onSetAside: () => saleActions.setAside(),
  });
  const accountPanel = buildAccountPanel(doc, {
    onLoadStatus: () => pinActions.loadStatus(),
    onSetPin: (newPin) => pinActions.setPin(newPin),
    onChangePin: (currentPin, newPin) => pinActions.changePin(currentPin, newPin),
  });
  const settingsPanel = buildSettingsPanel(doc, {
    onReload: () => settingsActions.load(),
    onSave: (key, value, expectedVersion, pin) => settingsActions.save(key, value, expectedVersion, pin),
  });
  const operatorSection = buildOperatorSection(doc, {
    onReload: () => operatorActions.load(),
    onAdd: (typed, pin) => operatorActions.add(typed, pin),
    onRemove: (userId, pin) => operatorActions.remove(userId, pin),
    onReset: (userId, pin) => operatorActions.resetPin(userId, pin),
    onCopy: copyId,
  });
  // B3d: the main admin's Physical operator accounts, below the Operators section
  const accountSection = buildAccountAdminSection(doc, {
    onReload: () => accountAdminActions.load(),
    onCreate: (raw, pin) => accountAdminActions.create(raw, pin),
    onReset: (userId, username, pin) => accountAdminActions.resetPassword(userId, username, pin),
    onCopy: copyId,
  });
  // The Settings tab: the settings panel and, below it, the Operators section and (B3d) the Operator accounts section.
  const settingsTab = {
    element: el(doc, 'div', { attrs: { 'data-role': 'settings-tab' } }, settingsPanel.element, operatorSection.element, accountSection.element),
    /** @param {import('./store.js').DashboardState} s */
    update: (s) => {
      settingsPanel.update(s);
      operatorSection.update(s);
      accountSection.update(s);
    },
  };
  // B3d: a Physical operator's own password: the forced change after a temporary password, and the Account tab's card
  const forcedPassword = buildPasswordForm(doc, { mode: 'forced', onSubmit: (current, next, confirm) => passwordActions.change(current, next, confirm) });
  const passwordCard = buildPasswordForm(doc, { mode: 'account', onSubmit: (current, next, confirm) => passwordActions.change(current, next, confirm) });
  // The Account tab: the account panel (S3e-1) and, for a Physical operator session only, Change your password.
  const accountTab = {
    element: el(doc, 'div', { attrs: { class: 'auth-tab-panel', 'data-role': 'account-tab' } }, accountPanel.element, passwordCard.element),
    /** @param {import('./store.js').DashboardState} s */
    update: (s) => {
      accountPanel.update(s);
      passwordCard.setVisible(session.kind() === 'operator');
    },
  };
  // The Subscriptions tab: for the main admin, plans, operator subscriptions, payment requests and their history; for an operator,
  // their own subscription and payment requests. Each panel shows only its own role's page; one clear() empties both.
  const subscriptionAdminPanel = buildSubscriptionPanel(doc, {
    onReload: () => subscriptionActions.load(),
    onPlan: (code, priceText, active, expectedVersion, pin) => subscriptionActions.changePlan(code, priceText, active, expectedVersion, pin),
    onDecide: (verb, id, reason, expectedVersion, pin) => subscriptionActions.decide(verb, id, reason, expectedVersion, pin),
    onSuspension: (verb, userId, reason, expectedVersion, pin) => subscriptionActions.suspension(verb, userId, reason, expectedVersion, pin),
    onGate: (enabled, expectedVersion, pin) => subscriptionActions.setGate(enabled, expectedVersion, pin), // B2: the backend decides (subscription.gate.change)
    onCopy: copyId,
  });
  const myPaymentPanel = buildMyPaymentPanel(doc, {
    onReload: () => myPaymentActions.load(),
    onSubmit: (plan, provider, transactionText, priceSantim) => myPaymentActions.submit(plan, provider, transactionText, priceSantim),
  });
  const subscriptionPanel = {
    element: el(doc, 'div', { attrs: { 'data-role': 'subscriptions-tab' } }, subscriptionAdminPanel.element, myPaymentPanel.element),
    /** @param {import('./store.js').DashboardState} s */
    update: (s) => {
      subscriptionAdminPanel.update(s);
      myPaymentPanel.update(s);
    },
    clear: () => {
      subscriptionAdminPanel.clear();
      myPaymentPanel.clear();
    },
  };
  // P5-H: the Money tab: payouts and refunds waiting and paid, the settlement totals, and closing a won round (main admin only).
  const moneyPanel = buildMoneyPanel(doc, {
    onReload: () => moneyActions.load(),
    onPay: (record, pin) => moneyActions.pay(record, pin),
    onClose: (roundId, roundNumber, pin) => moneyActions.close(roundId, roundNumber, pin),
  });
  /** @type {Readonly<Record<string, { element: HTMLElement, update: (s: import('./store.js').DashboardState) => void }>>} */
  const panels = { round: roundTab, cartelas: cartelaPanel, sales: salePanel, money: moneyPanel, settings: settingsTab, subscriptions: subscriptionPanel, account: accountTab };

  /** @param {import('./store.js').DashboardState} s */
  const render = (s) => {
    shell.update(s);
    if (s.sessionStatus === 'signed_in' && passwordChange !== null) {
      if (shell.main.firstChild !== forcedPassword.element || shell.main.childNodes.length !== 1) setChildren(doc, shell.main, forcedPassword.element); // B3d
    } else if (s.sessionStatus === 'signed_in') {
      nav.update(view);
      const panel = panels[view];
      if (panel !== undefined) {
        panel.update(s);
        const now = shell.main.childNodes;
        if (now.length !== 2 || now[0] !== nav.element || now[1] !== panel.element) setChildren(doc, shell.main, nav.element, panel.element); // kept in place: its inputs keep their focus
      } else {
        setChildren(doc, shell.main, nav.element, renderOverview(doc, {
          data: /** @type {import('./overviewView.js').OverviewData | null} */ (s.overview),
          loading: s.busy['overview'] === true,
          onRefresh: () => void loadOverview(),
        }));
      }
    } else if (shell.main.firstChild !== login.element) {
      setChildren(doc, shell.main, login.element);
    }
  };
  store.subscribe((s) => autoControl.sync(s)); // P5-E: before the render, so the panel shows the controller's view
  store.subscribe(render);
  notices.subscribe(() => bellView.update()); // a new record, read or cleared: only the bell and its panel change
  render(store.get());

  const recheckTv = () => tv.check();
  env.win.addEventListener('focus', recheckTv);
  doc.addEventListener('visibilitychange', recheckTv);

  // Leaving the page: the stream stops (an open stream would keep the page out of the back/forward cache). The TV window watch is
  // left running, as in S3b: a cached page runs no timers and its watch carries on when it is restored; a page that is not
  // restored loses it anyway. A restored page re-reads the TV window at once and starts a new stream for the session it holds.
  env.win.addEventListener('pagehide', () => {
    accountPanel.clear(); // a page kept in the back/forward cache keeps no PIN in a field
    settingsPanel.clear();
    cancelCard.clear();
    patternCard.clear();
    operatorSection.clear();
    subscriptionPanel.clear();
    moneyPanel.clear(); // P5-H
    live?.stop();
    claimCard.clear(); // W1e: a page kept in the back/forward cache keeps no typed cartela
    if (live !== null) store.set({ connection: 'stopped' });
    forcedPassword.clear(); // B3d: no password, PIN or temporary password stays in a cached page
    passwordCard.clear();
    accountSection.clear();
    autoControl.stop(); // P5-E: a cached page keeps no heartbeat worker
    roundPanel.clear(); // P5-D: a page kept in the back/forward cache holds no keyed entry
  });
  env.win.addEventListener('pageshow', (/** @type {{ persisted?: boolean }} */ e) => {
    if (e?.persisted === true && store.get().sessionStatus === 'signed_in') {
      autoControl.allow(); // P5-E: a restored page starts the heartbeat again for the round it shows
      autoControl.sync(store.get());
    }
    if (e?.persisted !== true || live === null || store.get().sessionStatus !== 'signed_in') return;
    tv.check();
    live.start();
  });

  return { store, session, api, tv, loadOverview, live, autoControl, notices, notify, login };
}

if (typeof document !== 'undefined' && typeof window !== 'undefined') {
  startDashboard({ doc: document, win: window, config: readConfig(document, location.origin), live: {} });
}
