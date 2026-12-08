// P5-C: patternActions.js through the real api.js and the real store, against a fetch the test answers by hand. Refusals are the
// backend's own (its error classes through src/http/errors.ts). Loads: the patterns once, the live round's selection, previous
// for a main admin only, the interval of a started auto round; a failed load stays on the card. Saves: the exact request; a new
// request id per attempt and the same one (with the same expected revision) after an outcome that is not known; a reloaded
// selection that shows the save ends it; a version conflict reloads; the refusals' words; no PIN kept or said; one at a time;
// nothing sent again; a reset drops late answers.
import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { createApi } from '../api.js';
import { createStore } from '../store.js';
import { PATTERNS_BUSY, PATTERN_SAVE_BUSY, makePatternActions, patternRefusalMessage, patternStateOf } from '../patternActions.js';
import { LIMIT_TEXT } from '../pinRules.js';
import { INTERVAL_UNKNOWN } from '../patternRules.js';

const BACKEND = new URL('../../../physicalbackend/src/', import.meta.url);
const { errorResponse, forbidden } = await import(new URL('http/errors.ts', BACKEND).href);
const { PatternServiceError } = await import(new URL('services/patternService.ts', BACKEND).href);
const { PinLockedError, PinServiceError } = await import(new URL('services/pinService.ts', BACKEND).href);
const { PinAttemptsUnavailableError } = await import(new URL('lib/pinAttempts.ts', BACKEND).href);
const { PATTERNS, numbersNeeded } = await import(new URL('domain/patterns.ts', BACKEND).href);

const refuse = (e) => errorResponse(e, { error() {} });
const json = (status, body) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
const settle = async (n = 10) => { for (let i = 0; i < n; i += 1) await new Promise((r) => setImmediate(r)); };

const NOW = Date.UTC(2026, 10, 25, 9, 0, 0); // 12:00 in Addis Ababa
const PIN = '482915';
const DEFS = PATTERNS.map((p) => ({ id: p.id, label: p.label, positions: [...p.positions], numbersNeeded: numbersNeeded(p.id) }));
const ADMIN = { userId: 'u_admin', isMainAdmin: true, role: 'main_admin', actions: ['dashboard.view', 'round.patterns.set'], pinSet: true };
const OPERATOR = { userId: 'u_op', isMainAdmin: false, role: 'operator', actions: ['dashboard.view'], pinSet: true };
const ROUND = { id: 'r_1', roundNumber: 7, state: 'selling', drawMode: 'auto', priceSantim: 1000, winnersBp: 8000, operatorBp: 2000, playerLimit: 100, orderCommitment: null, createdAt: '2026-11-25T08:00:00.000Z', createdBy: 'u_op', startedAt: null, endedAt: null, cancelReason: null, version: 1 };
const overviewOf = (r) => ({ overview: { generatedAt: 'x', day: { date: '2026-11-25', timeZone: 'Africa/Addis_Ababa', from: 'a', to: 'b' }, cartelas: { registered: 0, max: 400 }, liveRound: r === null ? null : { round: r, drawCount: 0, remaining: 75, lastDraw: null, saleCount: 3, playerCount: 3, poolSantim: 3000 }, today: {} }, lastFive: [] });
/** A selection as routes/patterns.ts selectionDto answers it. */
const sel = (o = {}) => ({ roundId: 'r_1', roundNumber: 7, revision: 0, patterns: [], setBy: null, setAt: null, locked: false, ...o });
const SAVED = (o = {}) => sel({ revision: 1, patterns: ['row1', 'corners'], setBy: 'u_admin', setAt: '2026-11-25T09:00:00.000Z', ...o });

function fakeSession() {
  let epoch = 1;
  let ctrl = new AbortController();
  return {
    snapshot: () => ({ token: 'tok', epoch, signal: ctrl.signal }),
    isCurrent: (e) => e === epoch,
    expired() {},
    end() { ctrl.abort(); ctrl = new AbortController(); epoch += 1; },
  };
}

function setup(o = {}) {
  const pending = [];
  const sent = [];
  const fetchImpl = (url, init) => new Promise((resolve, reject) => {
    const u = new URL(url);
    const call = { method: init.method, path: u.pathname, raw: init.body, body: init.body === undefined ? undefined : JSON.parse(init.body), resolve, reject };
    sent.push(call);
    pending.push(call);
    init.signal.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError')), { once: true });
  });
  const session = fakeSession();
  const api = createApi({ baseUrl: 'http://localhost:4100', session, fetchImpl });
  const store = createStore();
  store.set({ sessionStatus: 'signed_in', sessionInfo: o.info ?? ADMIN, overview: overviewOf(o.round === undefined ? ROUND : o.round), connection: o.connection ?? 'reconnecting' });
  const said = [];
  let reloads = 0;
  let n = 0;
  const actions = makePatternActions({
    api, store, say: (kind, text) => said.push({ kind, text }), notAllowed: o.notAllowed ?? (() => {}), reloadOverview: () => { reloads += 1; return Promise.resolve(); },
    newRequestId: () => `pat-req-${String(++n).padStart(4, '0')}`, now: () => NOW,
  });
  const take = async (method, path) => {
    for (let i = 0; i < 50 && !pending.some((p) => p.method === method && p.path === path); i += 1) await settle(1);
    const i = pending.findIndex((p) => p.method === method && p.path === path);
    assert.ok(i >= 0, `a pending ${method} ${path}`);
    return pending.splice(i, 1)[0];
  };
  /** The two loads of a fresh card. */
  const answerLoad = async (selection = sel(), extra = {}) => {
    if (patternStateOf(store.get()).defs === null) (await take('GET', '/patterns')).resolve(json(200, { patterns: DEFS }));
    (await take('GET', '/rounds/r_1/patterns')).resolve(json(200, { ...selection, ...extra }));
  };
  const loaded = async (selection, extra) => {
    const p = actions.load();
    await answerLoad(selection, extra);
    assert.equal(await p, true);
  };
  const noPin = () => {
    const seen = JSON.stringify(store.get()) + JSON.stringify(said) + JSON.stringify(sent.filter((c) => c.method !== 'POST').map((c) => c.body)) + sent.map((c) => c.path).join();
    assert.equal(seen.includes(PIN), false, 'the PIN is kept or shown');
  };
  return { api, session, store, actions, said, sent, pending, take, answerLoad, loaded, noPin, reloads: () => reloads, cur: () => patternStateOf(store.get()).current, st: () => patternStateOf(store.get()) };
}

describe('loading', () => {
  test('the patterns once, then the live round selection; previous only for a main admin', async () => {
    const t = setup();
    await t.loaded(sel(), { previous: { roundNumber: 6, patterns: ['colB'] } });
    assert.deepEqual(t.st().defs, DEFS);
    assert.deepEqual(t.cur(), { roundId: 'r_1', roundState: 'selling', selection: sel(), previous: { roundNumber: 6, patterns: ['colB'] }, intervalMs: undefined });
    assert.equal(t.st().loadError, null);
    const p = t.actions.load();
    (await t.take('GET', '/rounds/r_1/patterns')).resolve(json(200, SAVED()));
    assert.equal(await p, true);
    assert.equal(t.sent.filter((c) => c.path === '/patterns').length, 1, 'the patterns are read once per session');
    assert.equal(t.cur().selection.revision, 1);
    assert.equal(t.store.get().busy[PATTERNS_BUSY], undefined);
  });

  test('X5: an operator never gets previous, even if an answer held it', async () => {
    const t = setup({ info: OPERATOR });
    await t.loaded(sel(), { previous: { roundNumber: 6, patterns: ['colB'] } });
    assert.equal(t.cur().previous, null);
    assert.equal(JSON.stringify(t.store.get().patterns.current).includes('colB'), false, 'no earlier round in the store');
    assert.equal(JSON.stringify(t.store.get()).includes('"roundNumber":6'), false);
  });

  test('a started auto round: its fixed interval from GET /rounds/:id; a manual round or a selling one: no extra read', async () => {
    const t = setup({ round: { ...ROUND, state: 'drawing', startedAt: '2026-11-25T09:00:00.000Z', version: 2 } });
    const p = t.actions.load();
    await t.answerLoad(SAVED({ locked: true }));
    (await t.take('GET', '/rounds/r_1')).resolve(json(200, { round: { ...ROUND, state: 'drawing', startedAt: '2026-11-25T09:00:00.000Z', version: 2, drawIntervalMs: 4000 } }));
    assert.equal(await p, true);
    assert.equal(t.cur().intervalMs, 4000);
    const m = setup({ round: { ...ROUND, state: 'drawing', drawMode: 'manual-server' } });
    await m.loaded(SAVED({ locked: true }));
    assert.equal(m.sent.some((c) => c.path === '/rounds/r_1'), false);
  });

  test('a failed interval read (500, then the network): the selection is still shown, the interval unknown; no load error, nothing said; the next read replaces it', async () => {
    const DRAWING = { ...ROUND, state: 'drawing', startedAt: '2026-11-25T09:00:00.000Z', version: 2 };
    const t = setup({ round: DRAWING });
    const p = t.actions.load();
    await t.answerLoad(SAVED({ locked: true }));
    (await t.take('GET', '/rounds/r_1')).resolve(json(500, { error: 'Server problem', code: 'internal' }));
    assert.equal(await p, true, 'the selection is on the page');
    assert.deepEqual(t.cur(), { roundId: 'r_1', roundState: 'drawing', selection: SAVED({ locked: true }), previous: null, intervalMs: INTERVAL_UNKNOWN });
    assert.equal(t.st().loadError, null, 'not a load error: the card is not replaced by one');
    assert.deepEqual(t.said, []);
    assert.equal(t.store.get().busy[PATTERNS_BUSY], undefined);
    const q = t.actions.load();
    (await t.take('GET', '/rounds/r_1/patterns')).resolve(json(200, SAVED({ locked: true })));
    (await t.take('GET', '/rounds/r_1')).reject(new TypeError('network down'));
    assert.equal(await q, true);
    assert.equal(t.cur().intervalMs, INTERVAL_UNKNOWN);
    assert.equal(t.st().loadError, null);
    const r = t.actions.load();
    (await t.take('GET', '/rounds/r_1/patterns')).resolve(json(200, SAVED({ locked: true })));
    (await t.take('GET', '/rounds/r_1')).resolve(json(200, { round: { ...DRAWING, drawIntervalMs: 4000 } }));
    assert.equal(await r, true);
    assert.equal(t.cur().intervalMs, 4000, 'a later read that works replaces it');
  });

  test('the interval read refused with not_operator: the account signs out and nothing is kept; a stale failure is dropped', async () => {
    let signOuts = 0;
    const DRAWING = { ...ROUND, state: 'drawing', startedAt: '2026-11-25T09:00:00.000Z', version: 2 };
    const t = setup({ round: DRAWING, notAllowed: () => { signOuts += 1; } });
    const p = t.actions.load();
    await t.answerLoad(SAVED({ locked: true }));
    (await t.take('GET', '/rounds/r_1')).resolve(forbidden('not_operator', 'This account is not a physical bingo operator'));
    assert.equal(await p, false);
    assert.equal(signOuts, 1);
    assert.equal(t.cur(), null, 'nothing of this load is kept');
    assert.equal(t.st().loadError, null);
    const s = setup({ round: DRAWING });
    const old = s.actions.load();
    await s.answerLoad(SAVED({ locked: true }));
    const oldInterval = await s.take('GET', '/rounds/r_1');
    const fresh = s.actions.load(); // a newer load starts while the older one waits for the interval
    oldInterval.resolve(json(500, { error: 'Server problem', code: 'internal' }));
    assert.equal(await old, false, 'the older load is stale: its failure is dropped');
    assert.equal(s.cur(), null);
    await s.answerLoad(SAVED({ locked: true })); // the older load stored nothing: the newer one reads the patterns too
    (await s.take('GET', '/rounds/r_1')).resolve(json(200, { round: { ...DRAWING, drawIntervalMs: 5000 } }));
    assert.equal(await fresh, true);
    assert.equal(s.cur().intervalMs, 5000);
  });

  test('no live round: nothing is read and the card is emptied; stale() follows the live round and its state', async () => {
    const t = setup();
    await t.loaded(sel());
    assert.equal(t.actions.stale(), false);
    t.store.set({ overview: overviewOf({ ...ROUND, state: 'drawing' }) });
    assert.equal(t.actions.stale(), true, 'a start locks the patterns');
    t.store.set({ overview: overviewOf(null) });
    assert.equal(t.actions.stale(), true);
    const before = t.sent.length;
    assert.equal(await t.actions.load(), true);
    assert.equal(t.sent.length, before);
    assert.equal(t.cur(), null);
    assert.equal(t.actions.stale(), false);
  });

  test('a failed load is kept for the card, not said in the page messages', async () => {
    const t = setup();
    const p = t.actions.load();
    (await t.take('GET', '/patterns')).resolve(json(500, { error: 'Server problem', code: 'internal' }));
    assert.equal(await p, false);
    assert.equal(t.st().loadError, 'Server problem');
    assert.deepEqual(t.said, []);
    await t.loaded(sel());
    assert.equal(t.st().loadError, null);
  });
});

describe('POST /rounds/:id/patterns: the exact request', () => {
  test('{ patterns, expectedRevision, clientRequestId, pin } in canonical order; 201 saved; the PIN in the body only', async () => {
    const t = setup();
    await t.loaded(sel());
    const p = t.actions.save('r_1', 7, ['corners', 'row1'], 0, PIN);
    assert.equal(t.store.get().busy[PATTERN_SAVE_BUSY], true);
    const c = await t.take('POST', '/rounds/r_1/patterns');
    assert.equal(c.raw, JSON.stringify({ patterns: ['row1', 'corners'], expectedRevision: 0, clientRequestId: 'pat-req-0001', pin: PIN }));
    c.resolve(json(201, { replayed: false, ...SAVED() }));
    assert.deepEqual(await p, { kind: 'saved' });
    assert.deepEqual(t.said, [{ kind: 'success', text: 'Winning patterns saved for round 7 (revision 1).' }]);
    assert.deepEqual(t.cur().selection, SAVED());
    assert.equal(t.st().op, null);
    assert.equal(t.store.get().busy[PATTERN_SAVE_BUSY], undefined);
    await settle(20);
    assert.equal(t.sent.filter((x) => x.method === 'POST').length, 1, 'nothing sent again');
    t.noPin();
  });

  test('200 replayed: said as a repeat that changed nothing', async () => {
    const t = setup();
    await t.loaded(sel());
    const p = t.actions.save('r_1', 7, ['row1', 'corners'], 0, PIN);
    (await t.take('POST', '/rounds/r_1/patterns')).resolve(json(200, { replayed: true, ...SAVED() }));
    assert.deepEqual(await p, { kind: 'replayed' });
    assert.match(t.said[0].text, /already saved \(revision 1\); this repeat changed nothing/);
  });

  test('a local mistake, another live round or no PIN sends nothing', async () => {
    const t = setup();
    await t.loaded(sel());
    const before = t.sent.length;
    assert.deepEqual(await t.actions.save('r_1', 7, [], 0, PIN), { kind: 'invalid' });
    assert.deepEqual(await t.actions.save('r_1', 7, ['row9'], 0, PIN), { kind: 'invalid' });
    assert.deepEqual(await t.actions.save('r_1', 7, ['row1'], 0, ''), { kind: 'invalid' });
    assert.deepEqual(await t.actions.save('r_2', 8, ['row1'], 0, PIN), { kind: 'gone' });
    assert.equal(t.sent.length, before);
    assert.deepEqual(t.said.map((x) => x.text), ['Select at least one winning pattern.', 'One of the selected patterns is not offered. Reload the board.', 'Not saved: enter your PIN.', 'Not saved: round 8 is no longer the live round.']);
  });

  test('one save at a time', async () => {
    const t = setup();
    await t.loaded(sel());
    const p = t.actions.save('r_1', 7, ['row1'], 0, PIN);
    assert.deepEqual(await t.actions.save('r_1', 7, ['row1'], 0, PIN), { kind: 'busy' });
    (await t.take('POST', '/rounds/r_1/patterns')).resolve(json(201, { replayed: false, ...SAVED({ patterns: ['row1'] }) }));
    await p;
    assert.equal(t.sent.filter((x) => x.method === 'POST').length, 1);
  });
});

describe('an answer that never arrived', () => {
  test('the selection is reloaded; the next Save of the same patterns repeats the same request id and expected revision; other patterns get a new id', async () => {
    const t = setup();
    await t.loaded(sel());
    const p = t.actions.save('r_1', 7, ['row1', 'corners'], 0, PIN);
    (await t.take('POST', '/rounds/r_1/patterns')).resolve(json(502, { error: 'Bad gateway', code: 'bad_gateway' }));
    (await t.take('GET', '/rounds/r_1/patterns')).resolve(json(200, sel())); // not recorded (or not yet visible)
    assert.deepEqual(await p, { kind: 'unknown' });
    assert.match(t.said.at(-1).text, /the outcome is not known .* the same request is sent, so it cannot be saved twice/);
    assert.deepEqual([t.st().op?.requestId, t.st().op?.state], ['pat-req-0001', 'unknown']);
    t.noPin();

    const again = t.actions.save('r_1', 7, ['corners', 'row1'], 5, PIN); // the editor's revision does not change the repeat
    const c = await t.take('POST', '/rounds/r_1/patterns');
    assert.deepEqual(c.body, { patterns: ['row1', 'corners'], expectedRevision: 0, clientRequestId: 'pat-req-0001', pin: PIN });
    c.resolve(json(200, { replayed: true, ...SAVED() }));
    assert.deepEqual(await again, { kind: 'replayed' });
    assert.equal(t.st().op, null);

    const other = t.actions.save('r_1', 7, ['row2'], 1, PIN);
    const d = await t.take('POST', '/rounds/r_1/patterns');
    assert.equal(d.body.clientRequestId, 'pat-req-0002', 'a definite answer ended the attempt: a new id');
    d.resolve(json(201, { replayed: false, ...SAVED({ revision: 2, patterns: ['row2'] }) }));
    await other;
  });

  test('a reloaded selection that shows these patterns at the next revision, saved by this account, ends it as saved', async () => {
    const t = setup();
    await t.loaded(sel());
    const p = t.actions.save('r_1', 7, ['row1', 'corners'], 0, PIN);
    (await t.take('POST', '/rounds/r_1/patterns')).reject(new TypeError('network down'));
    (await t.take('GET', '/rounds/r_1/patterns')).resolve(json(200, SAVED()));
    assert.deepEqual(await p, { kind: 'saved' });
    assert.equal(t.st().op, null);
    assert.match(t.said.at(-1).text, /are saved \(revision 1\), as the reloaded selection shows/);
  });

  test('another admin\'s save at that revision does not count as this one', async () => {
    const t = setup();
    await t.loaded(sel());
    const p = t.actions.save('r_1', 7, ['row1', 'corners'], 0, PIN);
    (await t.take('POST', '/rounds/r_1/patterns')).reject(new TypeError('network down'));
    (await t.take('GET', '/rounds/r_1/patterns')).resolve(json(200, SAVED({ setBy: 'u_admin_2' })));
    assert.deepEqual(await p, { kind: 'unknown' });
  });
});

describe('definite refusals: nothing saved; the words', () => {
  const CASES = [
    ['pin_rejected', () => refuse(new PinServiceError('pin_rejected', 'wrong PIN')), `Not saved: the PIN is wrong. ${LIMIT_TEXT}`, 'refused'],
    ['pin_locked', () => refuse(new PinLockedError(14 * 60000 + 1000)), 'Not saved: too many wrong PINs. PIN use is locked for about 15 minutes (until 12:14).', 'refused'],
    ['pin_not_set', () => refuse(new PinServiceError('pin_not_set', 'no PIN is set: set one first')), 'Not saved: this account has no PIN. Set one on the Account tab first.', 'refused'],
    ['pin_required', () => forbidden('pin_required', 'Enter your PIN to do this'), 'Not saved: enter your PIN.', 'refused'],
    ['pin_check_unavailable', () => refuse(new PinAttemptsUnavailableError()), 'Not saved: PIN checks are unavailable right now. Try again shortly.', 'refused'],
    ['idempotency_conflict', () => refuse(new PatternServiceError('idempotency_conflict', 'that request id was used for another request')), 'Not saved: this request was already used for another selection. Save again.', 'refused'],
    ['main_admin_required', () => forbidden('main_admin_required', 'Only a main admin may do this'), 'Not saved: only a main admin may select the winning patterns.', 'changed'],
    ['patterns_locked', () => refuse(new PatternServiceError('patterns_locked', 'round r_1 is drawing: its patterns are fixed')), 'Not saved: the round is no longer selling, so its winning patterns are fixed.', 'changed'],
    ['round_not_found', () => refuse(new PatternServiceError('round_not_found', 'round r_1 not found')), 'Not saved: the round no longer exists.', 'changed'],
  ];
  for (const [name, answer, words, kind] of CASES) {
    test(`${name}: ${kind}`, async () => {
      const t = setup();
      await t.loaded(sel());
      const p = t.actions.save('r_1', 7, ['row1'], 0, PIN);
      (await t.take('POST', '/rounds/r_1/patterns')).resolve(await answer());
      if (kind === 'changed') (await t.take('GET', '/rounds/r_1/patterns')).resolve(json(200, sel()));
      assert.deepEqual(await p, { kind });
      assert.deepEqual(t.said, [{ kind: 'error', text: words }]);
      assert.equal(t.reloads(), kind === 'changed' ? 1 : 0, 'the overview again only when the round may have changed');
      assert.equal(t.st().op, null);
      await settle(20);
      assert.equal(t.sent.filter((x) => x.method === 'POST').length, 1);
      t.noPin();
    });
  }

  test('version_conflict: the selection is reloaded and said', async () => {
    const t = setup();
    await t.loaded(sel());
    const p = t.actions.save('r_1', 7, ['row1'], 0, PIN);
    (await t.take('POST', '/rounds/r_1/patterns')).resolve(refuse(new PatternServiceError('version_conflict', 'the patterns were changed meanwhile')));
    (await t.take('GET', '/rounds/r_1/patterns')).resolve(json(200, SAVED({ setBy: 'u_admin_2' })));
    assert.deepEqual(await p, { kind: 'conflict' });
    assert.equal(t.cur().selection.setBy, 'u_admin_2');
    assert.match(t.said[0].text, /changed meanwhile/);
    assert.equal(patternRefusalMessage({ code: 'version_conflict' }, NOW, 'UTC'), t.said[0].text);
  });

  test('while the stream is live a changed round is left to its event: no overview reload here', async () => {
    const t = setup({ connection: 'live' });
    await t.loaded(sel());
    const p = t.actions.save('r_1', 7, ['row1'], 0, PIN);
    (await t.take('POST', '/rounds/r_1/patterns')).resolve(refuse(new PatternServiceError('patterns_locked', 'fixed')));
    (await t.take('GET', '/rounds/r_1/patterns')).resolve(json(200, sel({ locked: true })));
    await p;
    assert.equal(t.reloads(), 0);
  });
});

describe('sessions', () => {
  test('a reset while a save runs: its answer says nothing and changes nothing', async () => {
    const t = setup();
    await t.loaded(sel());
    const p = t.actions.save('r_1', 7, ['row1'], 0, PIN);
    const c = await t.take('POST', '/rounds/r_1/patterns');
    t.store.reset();
    t.store.set({ sessionStatus: 'signed_in', sessionInfo: ADMIN, overview: overviewOf(ROUND) });
    c.resolve(json(201, { replayed: false, ...SAVED() }));
    assert.deepEqual(await p, { kind: 'stale' });
    assert.deepEqual(t.said, []);
    assert.equal(t.cur(), null, 'nothing of the old session reaches the new one');
  });

  test('signed out: nothing is read or sent', async () => {
    const t = setup();
    t.store.set({ sessionStatus: 'signed_out' });
    assert.equal(await t.actions.load(), false);
    assert.deepEqual(await t.actions.save('r_1', 7, ['row1'], 0, PIN), { kind: 'stale' });
    assert.equal(t.sent.length, 0);
  });
});
