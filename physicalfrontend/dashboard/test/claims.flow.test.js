// W1e: claims and the detected win end to end: startDashboard on the fake DOM against test/fakeBackend.js (frozen, unchanged),
// with the two claim routes added here through its `over` table. Every event is written by the backend's own mapAuditRow and
// formatSseEvent (as fakePatternBackend.js does), so the dashboard reads what the backend would send. The overview counts
// win_pending as live (physicalbackend/src/db/roundRepository.ts LIVE_STATES); the frozen fake predates it, so GET /dashboard
// is answered here with that set. Covered: the check form sends the cartela and a request id only and the board reloads; a
// claim.checked event from another dashboard reloads the board; win.detected shows the win panel (cartela numbers, codes,
// patterns, the completing ball) with Confirm and Reject disabled and the overview state "Possible BINGO"; a break in the
// stream loses no winner or claim (the board is reloaded when it is live again); the cartela field is emptied when the tab is
// left and on pagehide; nothing is sent again by itself.
import { afterEach, describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { createTvStream } from '../../tv/tvStream.js';
import { startDashboard } from '../dashboard.js';
import { validateConfig } from '../config.js';
import { CLAIM_CHECK_BUSY } from '../claimActions.js';
import { all, byRole, fakeDocument, fakeWindow, settle, texts } from './fakeDom.js';
import { AT, json, fakeBackend, sessionInfo } from './fakeBackend.js';

const BACKEND = new URL('../../../physicalbackend/src/', import.meta.url);
const { mapAuditRow } = await import(new URL('realtime/auditEvents.ts', BACKEND).href);
const { formatSseEvent } = await import(new URL('realtime/events.ts', BACKEND).href);
const { formatCartelaCode } = await import(new URL('domain/cartela.ts', BACKEND).href);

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
const LIVE_STATES = ['selling', 'drawing', 'paused', 'win_pending', 'won'];
const BOARD_GET = 'GET /rounds/:id/claims';
const CHECK_POST = 'POST /rounds/:id/claims';

/** The claim routes and the win, over fakeBackend: the board as routes/claims.ts claimBoardDto answers it. */
function withClaims(be) {
  const checks = []; // newest last: { id, cartelaNumber, drawCount, result, patterns, checkedAt, duplicates }
  let detection = null;
  const emit = (action, payload, r) => {
    be.state.seq += 1;
    const m = mapAuditRow({ seq: be.state.seq, at: AT, action, roundId: r.id, payload: JSON.stringify(payload), drawMode: r.drawMode, drawnCount: be.drawsOf(r.id).length, soldCount: be.state.soldCount });
    if (!m.ok) throw new Error(`claims flow: event not mapped: ${m.why}`);
    for (const s of be.streams) s.push(formatSseEvent(m.event));
  };
  const live = () => (be.state.live !== null && LIVE_STATES.includes(be.state.rounds.get(be.state.live).state) ? be.state.rounds.get(be.state.live) : null);
  const status = (c, state) => (c.result !== 'candidate' ? c.result : state === 'win_pending' ? 'pending' : state === 'cancelled' ? 'rejected' : 'verified');
  const dto = (c, r) => ({
    id: c.id, cartelaNumber: c.cartelaNumber, cartelaCode: formatCartelaCode(c.cartelaNumber), drawCount: c.drawCount, state: r.state, result: c.result,
    patterns: c.patterns, pendingConfirmation: c.result === 'candidate' && r.state === 'win_pending', checkedBy: 'u1', checkedAt: c.checkedAt,
  });
  be.over['GET /dashboard'] = async () => {
    const r = live();
    const d = r === null ? [] : be.drawsOf(r.id);
    return json(200, {
      generatedAt: AT,
      day: { date: '2026-11-20', timeZone: 'Africa/Addis_Ababa', from: '2026-11-19T21:00:00.000Z', to: '2026-11-20T21:00:00.000Z' },
      cartelas: { registered: 40, max: 400 },
      liveRound: r === null ? null : { round: { ...r }, drawCount: d.length, remaining: 75 - d.length, lastDraw: d.at(-1) ?? null, saleCount: be.state.soldCount, playerCount: be.state.soldCount, poolSantim: be.state.soldCount * r.priceSantim },
      today: { roundsCreated: be.state.n, roundsStarted: 0, roundsCancelled: 0, saleCount: be.state.soldCount, salesSantim: 0, cancelledSaleCount: 0, cancelledSalesSantim: 0 },
    });
  };
  be.over[BOARD_GET] = async (c) => {
    const r = be.state.rounds.get(c.id);
    if (!r) return json(404, { error: 'Round not found.', code: 'round_not_found' });
    return json(200, {
      round: { id: r.id, roundNumber: r.roundNumber, state: r.state, drawMode: r.drawMode, drawCount: be.drawsOf(r.id).length },
      detection: detection === null ? null : { status: r.state === 'win_pending' ? 'pending' : 'verified', ...detection },
      claims: [...checks].reverse().map((x) => ({ ...dto(x, r), status: status(x, r.state), duplicates: x.duplicates })),
      total: checks.length,
    });
  };
  /** One check as the service would answer it: the same cartela at the same draw count is a duplicate of the first. */
  const check = (r, cartelaNumber) => {
    const drawCount = be.drawsOf(r.id).length;
    const first = checks.find((x) => x.cartelaNumber === cartelaNumber && x.drawCount === drawCount);
    if (first) {
      first.duplicates += 1;
      emit('claim.duplicate', { claimId: first.id, cartelaNumber, drawCount }, r);
      return { status: 200, body: { replayed: false, duplicate: true, claim: dto(first, r) } };
    }
    const candidate = detection?.cartelas.find((x) => x.cartelaNumber === cartelaNumber) ?? null;
    const c = { id: `chk_${checks.length + 1}`, cartelaNumber, drawCount, result: candidate ? 'candidate' : cartelaNumber > 40 ? 'not_registered' : cartelaNumber > 3 ? 'not_sold' : 'not_won', patterns: candidate ? candidate.patterns : [], checkedAt: AT, duplicates: 0 };
    checks.push(c);
    emit('claim.checked', { claimId: c.id, cartelaNumber, drawCount, result: c.result, checkedBy: 'u1' }, r);
    return { status: 201, body: { replayed: false, duplicate: false, claim: dto(c, r) } };
  };
  be.over[CHECK_POST] = async (c) => {
    const r = be.state.rounds.get(c.id);
    if (!['drawing', 'paused', 'win_pending'].includes(r.state)) return json(409, { error: 'The round cannot be checked now.', code: 'round_not_claimable' });
    const n = typeof c.body.cartela === 'number' ? c.body.cartela : Number(String(c.body.cartela).slice(3, 6));
    const a = check(r, n);
    return json(a.status, a.body);
  };
  return {
    checks,
    /** Another dashboard checks a cartela (its event goes to the open streams). */
    checkElsewhere: (n) => check(be.state.rounds.get(be.state.live), n),
    /** The draw that completes cartela 1 and 2's row1: the round waits for the main admin (win.detected). */
    detect() {
      const r = be.state.rounds.get(be.state.live);
      const drawn = be.drawsOf(r.id);
      const ball = 42;
      be.state.draws.set(r.id, [...drawn, { sequence: drawn.length + 1, ball, source: 'server', drawnBy: 'u1', drawnAt: AT }]);
      const next = { ...r, state: 'win_pending', version: r.version + 1 };
      be.state.rounds.set(r.id, next);
      detection = { drawSeq: drawn.length + 1, ball, detectedAt: AT, cartelas: [{ cartelaNumber: 1, cartelaCode: formatCartelaCode(1), patterns: ['row1'] }, { cartelaNumber: 2, cartelaCode: formatCartelaCode(2), patterns: ['row1'] }] };
      emit('win.detected', { from: 'drawing', to: 'win_pending', seq: drawn.length + 1, ball, cartelas: [1, 2] }, next);
    },
  };
}

async function boot(o = {}) {
  const { doc, app } = fakeDocument();
  const be = fakeBackend({ session: o.session ?? sessionInfo() });
  const cb = withClaims(be);
  await be.fetchImpl('http://localhost:4100/rounds', { method: 'POST', headers: {}, body: JSON.stringify({ drawMode: 'manual-server' }) });
  be.sell(3);
  be.state.rounds.set('r_1', { ...be.state.rounds.get('r_1'), state: 'drawing' });
  be.calls.length = 0;
  const win = fakeWindow();
  const live = { streamOptions: { watchdogMs: 5000, baseBackoffMs: 5, maxBackoffMs: 20, tokenPollMs: 20, random: () => 0 }, createStream: (opts) => { const s = createTvStream(opts); STREAMS.add(s); return s; } };
  const handle = startDashboard({ doc, win, config: LOCAL, fetchImpl: be.fetchImpl, setTimer: () => 1, clearTimer: () => undefined, live });
  HANDLES.add(handle);
  const role = (r) => byRole(app, r);
  const text = (r) => (role(r) === null ? null : texts(role(r)).join(''));
  const items = () => all(app).filter((e) => e.getAttribute('data-role') === 'claim-item');
  const submit = (value) => {
    role('claim-cartela').value = value;
    role('claim-form').dispatch('submit');
  };
  const idle = () => waitFor(() => handle.store.get().busy[CLAIM_CHECK_BUSY] !== true, 'the check to end');
  const count = (key) => be.calls.filter((c) => c.key === key).length;
  const messages = () => text('messages') ?? '';
  byRole(app, 'login-email').value = 'admin@physical-local.invalid';
  byRole(app, 'login-password').value = 'pw-123';
  byRole(app, 'login-form').dispatch('submit');
  await settle();
  await waitFor(() => handle.store.get().overview !== null, 'the overview');
  role('tab-round').dispatch('click');
  await waitFor(() => role('claim-form') !== null && handle.store.get().claims?.board?.round.id === 'r_1', 'the claims card');
  await waitFor(() => handle.store.get().connection === 'live', 'the live stream');
  return { app, be, cb, win, handle, role, text, items, submit, idle, count, messages, s: () => handle.store.get() };
}

describe('claims and the detected win (W1e)', () => {
  test('an operator checks a cartela: the cartela and a request id only; the answer said; the board reloaded with the status', async () => {
    const b = await boot();
    assert.ok(b.role('claim-empty'), 'nothing checked yet');
    const reads = b.count(BOARD_GET);
    b.submit('5');
    await b.idle();
    const sent = b.be.calls.filter((c) => c.key === CHECK_POST).map((c) => c.body);
    assert.equal(sent.length, 1);
    assert.deepEqual(Object.keys(sent[0]), ['cartela', 'clientRequestId']);
    assert.equal(sent[0].cartela, 5);
    await waitFor(() => /Cartela 5 \(PB-005-\d\) was not sold in this round\./.test(b.messages()), 'the answer');
    await waitFor(() => b.items().length === 1, 'the board');
    assert.equal(b.items()[0].getAttribute('data-kind'), 'not_sold');
    assert.ok(b.count(BOARD_GET) > reads);
    assert.equal(b.role('claim-cartela').value, '', 'emptied after the answer');
  });

  test('a check from another dashboard (claim.checked) and a duplicate (claim.duplicate) reload the board without a click', async () => {
    const b = await boot();
    b.cb.checkElsewhere(2);
    await waitFor(() => b.items().length === 1, 'claim.checked reloads');
    assert.equal(b.items()[0].getAttribute('data-kind'), 'not_won');
    b.cb.checkElsewhere(2);
    await waitFor(() => /Duplicate: checked 1 more time/.test(b.text('claim-list') ?? ''), 'claim.duplicate reloads');
    assert.equal(b.count(CHECK_POST), 0, 'the page itself sent no check');
  });

  test('win.detected: the win panel with the cartela numbers, codes, patterns and completing ball; Confirm and Reject disabled; the overview says Possible BINGO', async () => {
    const b = await boot();
    b.cb.detect();
    await waitFor(() => b.role('win-panel') !== null, 'the win panel');
    assert.equal(b.text('win-badge'), 'Pending: waiting for the main admin');
    assert.equal(b.text('win-ball'), 'Completed by ball 1: N-42');
    const cards = all(b.app).filter((e) => e.getAttribute('data-role') === 'win-cartela').map((e) => texts(e).join(''));
    assert.deepEqual(cards, [`Cartela 1 ${formatCartelaCode(1)}: row1`, `Cartela 2 ${formatCartelaCode(2)}: row1`]);
    for (const r of ['win-confirm', 'win-reject']) assert.equal(b.role(r).disabled, true, r);
    assert.match(texts(b.app).join(' '), /Possible BINGO: waiting for the main admin/);
    assert.ok(b.role('claim-form'), 'claims are still checked while win_pending');
    b.submit('1');
    await b.idle();
    await waitFor(() => /has a possible BINGO after 1 ball \(row1\)\. Waiting for the main admin\./.test(b.messages()), 'the candidate answer');
    await waitFor(() => b.items()[0]?.getAttribute('data-kind') === 'pending', 'the pending check');
  });

  test('a break in the stream loses nothing: a win and a duplicate made meanwhile are on the board once it is live again', async () => {
    const b = await boot();
    b.cb.checkElsewhere(1);
    await waitFor(() => b.items().length === 1, 'the first check');
    b.be.network(false);
    await waitFor(() => b.s().connection !== 'live', 'the break');
    b.cb.detect(); // no stream is open: nobody hears these events
    b.cb.checkElsewhere(1);
    b.cb.checkElsewhere(1);
    b.be.network(true);
    await waitFor(() => b.s().connection === 'live', 'live again');
    await waitFor(() => b.role('win-panel') !== null, 'the win, reloaded after the break');
    await waitFor(() => /Duplicate: checked 1 more time/.test(b.text('claim-list') ?? '') && b.items().length === 2, 'the checks made during the break');
    assert.equal(b.count(CHECK_POST), 0);
  });

  test('the cartela field is emptied when the Round tab is left and on pagehide (claimView.test.js: no card without claim.check)', async () => {
    const b = await boot();
    b.role('claim-cartela').value = '17';
    b.role('tab-overview').dispatch('click');
    b.role('tab-round').dispatch('click');
    await waitFor(() => b.role('claim-cartela') !== null, 'back on the tab');
    assert.equal(b.role('claim-cartela').value, '');
    b.role('claim-cartela').value = '18';
    b.win.fire('pagehide', { persisted: true });
    assert.equal(b.role('claim-cartela').value, '');
  });
});
