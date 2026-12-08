// P5-C: winning patterns end to end: startDashboard on the fake DOM, the fake backend with the pattern routes of
// test/fakePatternBackend.js (the real route handlers, access checks with the fresh online check, PinService, PatternService and
// errors.ts). A main admin's start is refused without a selection with the backend's words; the admin selects, saves with the
// PIN (the exact body; the audit record holds the patterns and never the PIN) and then starts, and the card is locked; an
// operator reads the selection and gets no editor; a lost answer is not saved twice; another admin's save, pushed on the live
// stream, refreshes an operator's card and a main admin's card without a reload, keeps that admin's draft and marks it, and
// its save is then refused as a version conflict; the PIN is emptied on submit, tab exit, pagehide and logout; nothing is ever
// sent again.
import { afterEach, describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { createTvStream } from '../../tv/tvStream.js';
import { startDashboard } from '../dashboard.js';
import { validateConfig } from '../config.js';
import { PATTERN_SAVE_BUSY } from '../patternActions.js';
import { all, byRole, fakeDocument, fakeWindow, settle, texts } from './fakeDom.js';
import { MAIN_ADMIN_ACTIONS, fakeBackend, sessionInfo } from './fakeBackend.js';
import { withPatterns } from './fakePatternBackend.js';

const HANDLES = new Set();
const STREAMS = new Set();
afterEach(() => {
  for (const h of HANDLES) h.live?.stop();
  for (const s of STREAMS) s.stop();
  HANDLES.clear();
  STREAMS.clear();
});

const LOCAL = validateConfig({ apiBase: 'http://localhost:4100', adminLogin: 'http://127.0.0.1:4599/api/admin/login', csp: 'connect-src http://localhost:4100 http://127.0.0.1:4599', pageOrigin: 'http://localhost:5173' });
const pause = (ms) => new Promise((r) => setTimeout(r, ms));
async function waitFor(cond, what = 'condition', ms = 4000) {
  const end = Date.now() + ms;
  while (!cond()) {
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await pause(5);
  }
}
const PIN = '271828'; // fakeAccessBackend's seeded PIN
const WRONG = '482915';
const SAVE = 'POST /rounds/:id/patterns';
const ADMIN = (o = {}) => sessionInfo({ userId: 'u_admin', role: 'main_admin', isMainAdmin: true, actions: [...MAIN_ADMIN_ACTIONS], ...o });

async function boot(o = {}) {
  const { doc, app } = fakeDocument();
  const made = [];
  const create = doc.createElement.bind(doc);
  doc.createElement = (tag) => { const e = create(tag); made.push(e); return e; };
  const be = fakeBackend({ session: o.session ?? ADMIN() });
  const pb = await withPatterns(be, { pinSetFor: ['u1', 'u_admin'] });
  await be.fetchImpl('http://localhost:4100/rounds', { method: 'POST', headers: {}, body: JSON.stringify({ drawMode: 'manual-server' }) });
  be.sell(3);
  if (o.saved) await pb.saveElsewhere('r_1', o.saved, 0);
  be.calls.length = 0;
  const win = fakeWindow();
  const live = o.live
    ? { streamOptions: { watchdogMs: 5000, baseBackoffMs: 5, maxBackoffMs: 20, tokenPollMs: 20, random: () => 0 }, createStream: (opts) => { const s = createTvStream(opts); STREAMS.add(s); return s; } }
    : undefined;
  const handle = startDashboard({ doc, win, config: LOCAL, fetchImpl: be.fetchImpl, setTimer: () => 1, clearTimer: () => undefined, ...(live ? { live } : {}) });
  HANDLES.add(handle);
  const role = (r) => byRole(app, r);
  const field = (r) => made.find((e) => e.getAttribute('data-role') === r);
  const text = (r) => role(r)?.textContent ?? null;
  const click = (r) => {
    const e = role(r);
    assert.ok(e, `${r} is shown`);
    e.dispatch('click');
  };
  const messages = () => text('messages') ?? '';
  const items = () => all(app).filter((e) => e.getAttribute('data-role') === 'pattern-item');
  const picked = () => items().filter((i) => i.getAttribute('data-state') === 'picked').map((i) => i.getAttribute('data-kind'));
  const boxes = () => all(app).filter((e) => e.getAttribute('data-role') === 'pattern-check');
  const pick = (id) => {
    const b = items().find((i) => i.getAttribute('data-kind') === id)?.childNodes[0];
    assert.ok(b && b.getAttribute('data-role') === 'pattern-check', `a checkbox for ${id}`);
    b.checked = !b.checked;
    b.dispatch('change');
  };
  const save = (pin = PIN) => {
    field('pattern-pin').value = pin;
    role('pattern-form').dispatch('submit');
  };
  const idle = () => waitFor(() => handle.store.get().busy[PATTERN_SAVE_BUSY] !== true, 'the save to end');
  const count = (key) => be.calls.filter((c) => c.key === key).length;
  /** No PIN anywhere but the save bodies: not in the store, the page, a URL, another request or an audit record. */
  const noPin = () => {
    const seen = JSON.stringify(handle.store.get()) + texts(app).join(' ') + be.calls.map((c) => c.url).join()
      + JSON.stringify(be.calls.filter((c) => c.key !== SAVE && c.key !== 'POST /api/admin/login').map((c) => c.body)) + JSON.stringify(pb.audit) + JSON.stringify(pb.patternAudit) + JSON.stringify(pb.revisions);
    for (const p of [PIN, WRONG]) assert.equal(seen.includes(p), false, `${p} is kept or shown`);
  };
  return { doc, app, be, pb, win, handle, role, field, text, click, messages, items, picked, boxes, pick, save, idle, count, noPin, s: () => handle.store.get() };
}
async function signIn(b) {
  byRole(b.app, 'login-email').value = 'admin@physical-local.invalid';
  byRole(b.app, 'login-password').value = 'pw-123';
  byRole(b.app, 'login-form').dispatch('submit');
  await settle();
  await waitFor(() => b.s().overview !== null, 'the overview');
}
async function onRound(o = {}) {
  const b = await boot(o);
  await signIn(b);
  b.click('tab-round');
  await waitFor(() => b.items().length > 0 || /must select/.test(b.text('pattern-status') ?? ''), 'the pattern card');
  if (o.live) await waitFor(() => b.s().connection === 'live', 'the live stream');
  return b;
}
const start = async (b) => {
  b.click('round-start');
  b.click('round-start-confirm');
  await settle(20);
};

describe('the main admin selects the winning patterns, then starts', () => {
  test('start refused without a selection (the backend words); Save with the PIN (exact body, audited, no PIN); then the start works and the card is locked', async () => {
    const b = await onRound();
    assert.equal(b.boxes().length, 13);
    assert.equal(b.text('pattern-status'), 'The main admin must select the winning patterns before the round can start.');
    await start(b);
    await waitFor(() => /winning patterns are not selected/.test(b.messages()), 'the refused start');
    assert.equal(b.be.state.rounds.get('r_1').state, 'selling');

    b.pick('corners');
    b.pick('row1');
    b.save();
    assert.equal(b.field('pattern-pin').value, '', 'the PIN is emptied at once');
    await b.idle();
    await waitFor(() => /Winning patterns saved for round 1 \(revision 1\)\./.test(b.messages()), 'the save');
    const sent = b.be.calls.filter((c) => c.key === SAVE).map((c) => c.body);
    assert.equal(sent.length, 1);
    assert.deepEqual(Object.keys(sent[0]), ['patterns', 'expectedRevision', 'clientRequestId', 'pin']);
    assert.deepEqual([sent[0].patterns, sent[0].expectedRevision, sent[0].pin], [['row1', 'corners'], 0, PIN]);
    assert.match(sent[0].clientRequestId, /^[A-Za-z0-9_-]{8,64}$/);
    assert.deepEqual(b.pb.revisions.map((r) => [r.roundId, r.revision, r.patterns, r.setBy]), [['r_1', 1, ['row1', 'corners'], 'u_admin']]);
    assert.deepEqual(b.pb.patternAudit.map((a) => [a.action, a.actorId, a.payload]), [['round.patterns.set', 'u_admin', { roundId: 'r_1', revision: 1, patterns: ['row1', 'corners'] }]]);
    assert.match(b.text('pattern-status'), /^Revision 1, saved .+ by you\.$/);

    await start(b);
    await waitFor(() => b.be.state.rounds.get('r_1').state === 'drawing', 'the start');
    await waitFor(() => b.text('pattern-locked') !== null, 'the locked card');
    assert.equal(b.boxes().length, 0, 'no editor after the start');
    assert.deepEqual(b.picked(), ['row1', 'corners']);
    await settle(30);
    assert.equal(b.count(SAVE), 1, 'never sent again');
    b.noPin();
  });

  test('a wrong PIN saves nothing and keeps the choice; the next Save sends a new request', async () => {
    const b = await onRound();
    b.pick('row2');
    b.save(WRONG);
    await b.idle();
    await waitFor(() => /Not saved: the PIN is wrong/.test(b.messages()), 'the refusal');
    assert.equal(b.pb.revisions.length, 0);
    assert.deepEqual(b.picked(), ['row2'], 'the choice stays');
    b.save();
    await b.idle();
    await waitFor(() => b.pb.revisions.length === 1, 'the save');
    const ids = b.be.calls.filter((c) => c.key === SAVE).map((c) => c.body.clientRequestId);
    assert.equal(ids.length, 2);
    assert.notEqual(ids[0], ids[1], 'a definite answer ended the first attempt');
    b.noPin();
  });

  test('a lost answer: the selection is reloaded first and shows the save; one revision only, nothing sent again', async () => {
    const b = await onRound();
    b.be.loseAnswer(SAVE);
    b.pick('colN');
    b.save();
    await b.idle();
    await waitFor(() => /as the reloaded selection shows/.test(b.messages()), 'the outcome');
    assert.equal(b.pb.revisions.length, 1);
    assert.equal(b.count(SAVE), 1);
    assert.match(b.text('pattern-status'), /^Revision 1/);
    b.noPin();
  });
});

describe('every dashboard sees the selection', () => {
  test('an operator reads the saved selection: no checkbox, no PIN field, nothing sent', async () => {
    const b = await onRound({ session: sessionInfo(), saved: ['diag1', 'row5'] });
    assert.deepEqual(b.picked(), ['row5', 'diag1']);
    assert.equal(b.boxes().length, 0);
    assert.equal(b.role('pattern-pin'), null, 'no PIN field is shown');
    assert.match(b.text('pattern-status'), /^Revision 1, saved .+ by u_admin_2\.$/);
    assert.equal(b.count(SAVE), 0);
  });

  test('E6: another admin saves while the stream is live: an operator\'s card refreshes without a reload', async () => {
    const b = await onRound({ session: sessionInfo(), live: true });
    assert.equal(b.items().length, 0);
    const reloads = b.count('GET /dashboard');
    await b.pb.saveElsewhere('r_1', ['colO'], 0);
    await waitFor(() => b.picked().join() === 'colO', 'the refreshed card');
    assert.equal(b.count('GET /dashboard'), reloads, 'no overview reload: only the selection');
  });

  test('E6: a main admin\'s draft is kept and marked when another admin saves; its save is a version conflict; the saved selection is shown again', async () => {
    const b = await onRound({ live: true });
    b.pick('row3');
    await b.pb.saveElsewhere('r_1', ['colO'], 0);
    await waitFor(() => /changed to revision 1 after you started/.test(b.text('pattern-changed') ?? ''), 'the marked draft');
    assert.deepEqual(b.picked(), ['row3'], 'the draft is kept');
    b.save();
    await b.idle();
    await waitFor(() => /Not saved: the winning patterns were changed meanwhile/.test(b.messages()), 'the conflict');
    await waitFor(() => b.picked().join() === 'colO', 'the saved selection again');
    assert.equal(b.pb.revisions.length, 1);
    b.noPin();
  });
});

describe('the PIN is emptied', () => {
  test('on tab exit, pagehide and logout; the choice is dropped with it', async () => {
    const b = await onRound();
    b.pick('row1');
    b.field('pattern-pin').value = PIN;
    b.click('tab-overview');
    assert.equal(b.field('pattern-pin').value, '');
    b.click('tab-round');
    await waitFor(() => b.boxes().length === 13, 'the editor');
    assert.deepEqual(b.picked(), []);
    b.pick('row1');
    b.field('pattern-pin').value = PIN;
    b.win.fire('pagehide', { persisted: true });
    assert.equal(b.field('pattern-pin').value, '');
    b.field('pattern-pin').value = PIN;
    b.click('logout');
    await settle(20);
    assert.equal(b.field('pattern-pin').value, '');
    assert.equal(b.count(SAVE), 0);
  });
});
