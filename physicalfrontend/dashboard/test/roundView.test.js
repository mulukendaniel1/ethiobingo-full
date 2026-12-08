// Stage S3d-1: the Round tab (roundView.js) on the fake DOM. Buttons follow the account's actions (hidden without the action)
// and the rules.js hints (disabled with a reason); Start asks first; drawing is enabled only from a confirmed draw list; the
// keyed input survives updates; P5-D: the keyed ball is entered twice (step 1 held, step 2 sent), and clear() drops the held entry;
// text only; nothing about the TV screen. P5-E: an auto round shows the automatic drawing panel and no draw control.
import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { initialState } from '../store.js';
import { NOT_AVAILABLE } from '../rules.js';
import { DRAW_HINT, ROUND_BUSY } from '../roundActions.js';
import { buildRoundPanel } from '../roundView.js';
import { all, byRole, fakeDocument, settle, tags, texts } from './fakeDom.js';

const BACKEND = new URL('../../../physicalbackend/src/', import.meta.url);
const { actionsFor } = await import(new URL('domain/permissions.ts', BACKEND).href);
const OPERATOR = [...actionsFor('operator')];
const HOSTILE = '<img src=x onerror=alert(1)><script>alert(2)</script>';

const ROUND = (o = {}) => ({ id: 'r_1', roundNumber: 4, state: 'drawing', drawMode: 'manual-server', priceSantim: 1000, winnersBp: 8000, operatorBp: 1000, playerLimit: 100, orderCommitment: null, createdAt: 'x', createdBy: 'u1', startedAt: '2026-11-20T10:00:00.000Z', endedAt: null, cancelReason: null, version: 1, ...o });
const OV = (round, o = {}) => ({
  overview: {
    generatedAt: 'x', day: { date: 'd', timeZone: 'Africa/Addis_Ababa', from: 'a', to: 'b' }, cartelas: { registered: 1, max: 400 },
    liveRound: round === null ? null : { round, drawCount: 3, remaining: 72, lastDraw: { sequence: 3, ball: 61, source: 'server', drawnBy: 'u1', drawnAt: 'x' }, saleCount: 2, playerCount: 2, poolSantim: 2000, ...o },
    today: { roundsCreated: 1, roundsStarted: 1, roundsCancelled: 0, saleCount: 2, salesSantim: 2000, cancelledSaleCount: 0, cancelledSalesSantim: 0 },
  },
  lastFive: [],
});
const LIST = (balls, o = {}) => ({ roundId: 'r_1', drawCount: balls.length, draws: balls.map((ball, i) => ({ sequence: i + 1, ball, source: 'server', drawnBy: 'u1', drawnAt: 'x' })), confirmed: true, ...o });
const state = (o = {}) => ({ ...initialState(), sessionStatus: 'signed_in', sessionInfo: { userId: 'u1', isMainAdmin: false, role: 'operator', actions: OPERATOR, pinSet: true }, overview: OV(ROUND()), draws: LIST([5, 18, 61]), ...o });

function panel(o = {}) {
  const { doc } = fakeDocument();
  const got = { create: [], command: [], next: 0, keyed: [], reload: 0 };
  let keyedAnswer = true;
  const p = buildRoundPanel(doc, {
    onCreate: (m) => got.create.push(m),
    onCommand: (n) => got.command.push(n),
    onDrawNext: () => { got.next += 1; },
    onDrawKeyed: async (t) => { got.keyed.push(t); return keyedAnswer; },
    onReload: () => { got.reload += 1; },
    ...(o.autoView ? { autoView: o.autoView } : {}),
  });
  doc.body.appendChild(p.element);
  return { doc, p, got, el: p.element, role: (r) => byRole(p.element, r), setKeyedAnswer: (v) => { keyedAnswer = v; } };
}
const shown = (t, r) => t.role(r) !== null;

describe('the live round', () => {
  test('loading, no live round, and the round as the backend reported it', () => {
    const t = panel();
    t.p.update(state({ overview: null, draws: null }));
    assert.equal(t.role('round-loading').textContent, 'Loading the round…');
    t.p.update(state({ overview: OV(null), draws: null }));
    assert.equal(t.role('round-none').textContent, 'No live round.');
    t.p.update(state());
    assert.equal(t.role('rc-number').textContent, '4');
    assert.equal(t.role('rc-state').textContent, 'Drawing');
    assert.equal(t.role('rc-mode').textContent, 'Manual (server draws)');
    assert.equal(t.role('rc-drawn').textContent, '3 of 75');
    assert.equal(t.role('rc-remaining').textContent, '72');
    assert.equal(t.role('rc-last').textContent, 'O 61');
    assert.equal(t.role('rc-sold').textContent, '2');
    assert.equal(t.role('rc-players').textContent, '2 of 100');
    assert.equal(t.role('rc-price').textContent, '10.00 ETB');
    assert.equal(t.role('rc-started').textContent, '20 Nov 2026, 13:00'); // redesign UI-3: the shared Addis Ababa format
    for (const n of [NOT_AVAILABLE.ending, NOT_AVAILABLE.winner, NOT_AVAILABLE.settlement]) assert.ok(texts(t.el).includes(n), n);
    assert.equal(texts(t.el).includes(NOT_AVAILABLE.autoDraw), false, 'P5-E: automatic drawing is no longer listed as missing');
  });

  test('the drawn balls in order with their letters; another round\'s list is not shown; an unconfirmed list says it is reloading', () => {
    const t = panel();
    t.p.update(state({ draws: LIST([5, 18, 61], { draws: [{ sequence: 1, ball: 5, source: 'server', drawnBy: 'u1', drawnAt: 'x' }, { sequence: 2, ball: 18, source: 'keyed', drawnBy: 'u1', drawnAt: 'x' }, { sequence: 3, ball: 61, source: 'server', drawnBy: 'u1', drawnAt: 'x' }] }) }));
    assert.deepEqual(t.role('draw-list').childNodes.map((li) => li.textContent), ['1. B 5', '2. I 18 (keyed)', '3. O 61']);
    assert.equal(t.role('draw-list-info').textContent, '3 drawn');
    t.p.update(state({ draws: LIST([5, 18, 61], { confirmed: false }) }));
    assert.equal(t.role('draw-list-info').textContent, '3 drawn (reloading…)');
    t.p.update(state({ draws: LIST([5], { roundId: 'r_0' }) }));
    assert.equal(t.role('draw-list').childNodes.length, 0);
    assert.equal(t.role('draw-list-info').textContent, 'Loading the drawn balls…');
  });

  test('server text is shown as text only; nothing on the tab speaks about the TV screen', () => {
    const t = panel();
    for (const s of [state({ overview: OV(ROUND({ startedAt: HOSTILE })) }), state({ overview: OV(null) }), state({ overview: OV(ROUND({ state: 'selling', startedAt: null }), { saleCount: 0 }) })]) {
      t.p.update(s);
      assert.equal(tags(t.el).has('IMG') || tags(t.el).has('SCRIPT'), false);
      for (const x of texts(t.el)) assert.doesNotMatch(x, /\bTV\b|television|screen shows|display/i, x);
    }
    t.p.update(state({ overview: OV(ROUND({ startedAt: HOSTILE })) }));
    assert.equal(t.role('rc-started').textContent, '—'); // redesign UI-3: not a time: the dash, never the string
  });
});

describe('buttons follow the account and the round', () => {
  test('no live round: the three create buttons (P5-E: automatic too) for an account with round.create; none without it', () => {
    const t = panel();
    t.p.update(state({ overview: OV(null), draws: null }));
    const creates = all(t.role('round-create')).filter((e) => e.tagName === 'BUTTON');
    assert.deepEqual(creates.map((b) => b.textContent), ['Create round: Manual (server draws)', 'Create round: Manual (ball machine, keyed)', 'Create round: Automatic: the server draws while an operator dashboard is connected']);
    t.role('create-auto').dispatch('click');
    assert.deepEqual(t.got.create, ['auto']);
    t.got.create.length = 0;
    t.role('create-manual-keyed').dispatch('click');
    assert.deepEqual(t.got.create, ['manual-keyed']);
    t.p.update(state({ overview: OV(null), draws: null, busy: { [ROUND_BUSY]: true } }));
    assert.equal(t.role('create-manual-server').disabled, true);
    t.role('create-manual-server').dispatch('click');
    assert.deepEqual(t.got.create, ['manual-keyed'], 'a disabled button does nothing');
    t.p.update(state({ overview: OV(null), draws: null, sessionInfo: { userId: 'u1', isMainAdmin: false, role: 'operator', actions: OPERATOR.filter((a) => a !== 'round.create'), pinSet: true } }));
    assert.equal(t.role('round-create').childNodes.length, 0);
    t.p.update(state());
    assert.equal(t.role('round-create').childNodes.length, 0, 'a live round: no create');
  });

  test('every state: which command buttons are enabled, and why not', () => {
    const t = panel();
    const cases = [
      ['selling', 0, { start: false, pause: false, resume: false }, 'Start needs at least 1 sold cartela.'],
      ['selling', 2, { start: true, pause: false, resume: false }, 'Start closes selling: no more cartelas can be sold in this round.'],
      ['drawing', 2, { start: false, pause: true, resume: false }, ''],
      ['paused', 2, { start: false, pause: false, resume: true }, ''],
    ];
    for (const [st, sold, want, hint] of cases) {
      t.p.update(state({ overview: OV(ROUND({ state: st }), { saleCount: sold }) }));
      for (const [name, on] of Object.entries(want)) assert.equal(t.role(`round-${name}`).disabled, !on, `${st} ${sold}: ${name}`);
      assert.equal(t.role('round-hint').textContent, hint, st);
      t.p.update(state({ overview: OV(ROUND({ state: st }), { saleCount: sold }), busy: { [ROUND_BUSY]: true } }));
      for (const name of ['start', 'pause', 'resume']) assert.equal(t.role(`round-${name}`).disabled, true, `busy: ${name}`);
    }
  });

  test('a button is hidden when the account lacks its action', () => {
    const t = panel();
    for (const [action, role] of [['round.start', 'round-start'], ['round.pause', 'round-pause'], ['round.resume', 'round-resume'], ['draw.manual', 'draw-next']]) {
      t.p.update(state({ sessionInfo: { userId: 'u1', isMainAdmin: false, role: 'operator', actions: OPERATOR.filter((a) => a !== action), pinSet: true } }));
      assert.equal(shown(t, role), false, `${role} without ${action}`);
      t.p.update(state());
      assert.equal(shown(t, role), true, `${role} with ${action}`);
    }
    t.p.update(state({ sessionInfo: null }));
    for (const r of ['round-start', 'round-pause', 'round-resume', 'draw-next', 'draw-keyed-form', 'keyed-first-form']) assert.equal(shown(t, r), false, r);
  });

  test('Start asks first; Keep selling goes back; the question is forgotten when the round changes', () => {
    const t = panel();
    const selling = state({ overview: OV(ROUND({ state: 'selling', startedAt: null }), { saleCount: 2 }) });
    t.p.update(selling);
    t.role('round-start').dispatch('click');
    assert.deepEqual(t.got.command, [], 'the first click only asks');
    assert.equal(shown(t, 'round-start'), false);
    assert.equal(t.role('round-start-question').textContent, 'Start round 4? Selling closes: no more cartelas can be sold in this round.');
    t.role('round-start-cancel').dispatch('click');
    assert.equal(shown(t, 'round-start-question'), false);
    assert.equal(shown(t, 'round-start'), true);
    assert.deepEqual(t.got.command, []);
    t.role('round-start').dispatch('click');
    t.p.update(state({ overview: OV(ROUND({ state: 'drawing' })) })); // another operator started it
    assert.equal(shown(t, 'round-start-question'), false, 'forgotten when the state changed');
    t.p.update(selling);
    assert.equal(shown(t, 'round-start-question'), false);
    t.role('round-start').dispatch('click');
    t.role('round-start-confirm').dispatch('click');
    assert.deepEqual(t.got.command, ['start']);
    assert.equal(shown(t, 'round-start-question'), false);
    t.p.update(state({ overview: OV(ROUND({ state: 'selling', startedAt: null }), { saleCount: 0 }) }));
    t.role('round-start').dispatch('click');
    assert.equal(shown(t, 'round-start-question'), false, 'a disabled Start does not ask');
  });

  test('pause and resume call their command', () => {
    const t = panel();
    t.p.update(state());
    t.role('round-pause').dispatch('click');
    t.p.update(state({ overview: OV(ROUND({ state: 'paused' })) }));
    t.role('round-resume').dispatch('click');
    t.role('round-pause').dispatch('click');
    assert.deepEqual(t.got.command, ['pause', 'resume']);
  });
});

describe('drawing by hand', () => {
  test('a server round: Draw next ball, enabled only from a confirmed list of the live round while drawing', () => {
    const t = panel();
    t.p.update(state());
    assert.equal(shown(t, 'draw-keyed-form'), false);
    assert.equal(t.role('draw-next').disabled, false);
    t.role('draw-next').dispatch('click');
    assert.equal(t.got.next, 1);
    const off = [
      [state({ draws: LIST([5], { confirmed: false }) }), DRAW_HINT.unconfirmed],
      [state({ draws: null }), DRAW_HINT.loading],
      [state({ draws: LIST([5], { roundId: 'r_0' }) }), DRAW_HINT.loading],
      [state({ overview: OV(ROUND({ state: 'paused' })) }), DRAW_HINT.paused],
      [state({ overview: OV(ROUND({ state: 'selling' })) }), DRAW_HINT.not_drawing],
      [state({ busy: { [ROUND_BUSY]: true } }), 'Working…'],
    ];
    for (const [s, hint] of off) {
      t.p.update(s);
      assert.equal(t.role('draw-next').disabled, true, hint);
      assert.equal(t.role('draw-hint').textContent, hint);
      t.role('draw-next').dispatch('click');
    }
    assert.equal(t.got.next, 1, 'disabled: no draw');
  });

  // P5-D: the keyed double entry. Step 1 holds the first entry (Next), step 2 sends both (Record ball); see keyedEntry.js.
  const keyedState = (o = {}) => state({ overview: OV(ROUND({ drawMode: 'manual-keyed' })), ...o });
  const holdFirst = (t, text = '7') => {
    t.role('keyed-ball').value = text;
    t.role('keyed-first-form').dispatch('submit');
  };

  test('a keyed round, step 1: the number field and Next; the typed text survives updates; Next holds it, empties and hides the field, sends nothing', async () => {
    const t = panel();
    t.p.update(keyedState());
    assert.equal(shown(t, 'draw-next'), false);
    assert.equal(shown(t, 'draw-keyed-form'), false, 'no second field before Next');
    const input = t.role('keyed-ball');
    const form = t.role('keyed-first-form');
    for (const [k, v] of [['inputmode', 'numeric'], ['maxlength', '2'], ['autocomplete', 'off']]) assert.equal(input.getAttribute(k), v, k);
    let removed = 0;
    const box = form.parentNode;
    const original = box.removeChild.bind(box);
    box.removeChild = (n) => { if (n === form) removed += 1; return original(n); };
    input.value = '4';
    input.focus();
    for (const s of [keyedState({ busy: { [ROUND_BUSY]: true } }), keyedState({ draws: LIST([5, 18, 61], { confirmed: false }) }), keyedState(), keyedState({ messages: [{ kind: 'info', text: 'x' }] })]) t.p.update(s);
    assert.equal(removed, 0, 'the form was never taken out');
    assert.equal(t.role('keyed-ball') === input, true, 'the same input');
    assert.equal(input.value, '4');
    assert.equal(t.doc.activeElement === input, true, 'still focused');
    assert.equal(t.role('draw-hint').textContent, 'Type the number shown by the ball machine, then Next.');
    form.dispatch('submit');
    await settle();
    assert.deepEqual(t.got.keyed, [], 'Next sends nothing');
    assert.equal(input.value, '', 'the first field is emptied');
    assert.equal(shown(t, 'keyed-ball'), false, 'and hidden');
    const confirm = t.role('keyed-confirm');
    assert.equal(confirm.value, '', 'the second field starts empty');
    assert.equal(t.doc.activeElement === confirm, true, 'and has the focus');
    for (const [k, v] of [['inputmode', 'numeric'], ['maxlength', '2'], ['autocomplete', 'off']]) assert.equal(confirm.getAttribute(k), v, k);
    assert.equal(t.role('keyed-held').textContent, 'First entry held (hidden). Enter the same number again:');
    assert.doesNotMatch(t.role('round-draw').textContent, /4/, 'the first number is not shown');
    assert.equal(t.role('draw-hint').textContent, 'Read the ball again and type the same number, then Record ball.');
  });

  test('a malformed first entry is not held (the text stays for correcting); a malformed second entry is refused, the first stays held; nothing sent', async () => {
    const t = panel();
    t.p.update(keyedState());
    for (const bad of ['', '0', '76', '7a', '007', '+7']) {
      holdFirst(t, bad);
      assert.equal(shown(t, 'keyed-confirm'), false, `'${bad}' is not held`);
      assert.equal(t.role('keyed-ball').value, bad);
      assert.match(t.role('keyed-note').textContent, /1 to 75/);
    }
    holdFirst(t, '7');
    for (const bad of ['', '76', 'x']) {
      t.role('keyed-confirm').value = bad;
      t.role('draw-keyed-form').dispatch('submit');
      assert.equal(t.role('keyed-confirm').value, '', 'the second field is emptied');
      assert.equal(shown(t, 'keyed-confirm'), true, 'the first entry is still held');
    }
    await settle();
    assert.deepEqual(t.got.keyed, []);
  });

  test('the second field refuses paste and drop; typing is not affected', () => {
    const t = panel();
    t.p.update(keyedState());
    holdFirst(t);
    const confirm = t.role('keyed-confirm');
    assert.equal(confirm.dispatch('paste').defaultPrevented, true, 'paste refused');
    assert.equal(confirm.dispatch('drop').defaultPrevented, true, 'drop refused');
    assert.equal(confirm.dispatch('input').defaultPrevented, false, 'typing is not affected');
  });

  test('Record ball sends both entries once, held and second; both fields and the held entry are cleared before the answer, whatever it is', async () => {
    for (const answer of [true, false]) {
      const t = panel();
      t.setKeyedAnswer(answer);
      t.p.update(keyedState());
      holdFirst(t, '7');
      t.role('keyed-confirm').value = '8';
      t.role('draw-keyed-form').dispatch('submit');
      assert.equal(t.got.keyed.length, 1);
      const [entry] = t.got.keyed;
      assert.deepEqual(Object.keys(entry).sort(), ['held', 'second']);
      assert.deepEqual({ ...entry.held }, { ball: 7, roundId: 'r_1', drawCount: 3 }, 'bound to the round and its draw count');
      assert.equal(entry.second, '8', 'not compared here: the backend decides');
      assert.equal(shown(t, 'keyed-confirm'), false, 'back to step 1 at once');
      assert.equal(t.role('keyed-ball').value, '');
      await settle();
      assert.equal(t.role('draw-keyed-form'), null, `answer ${answer}: the second step is gone; a fresh pair is needed`);
      assert.equal(t.got.keyed.length, 1);
    }
  });

  test('Clear empties both fields and goes back to step 1; nothing is sent', () => {
    const t = panel();
    t.p.update(keyedState());
    holdFirst(t, '7');
    t.role('keyed-confirm').value = '7';
    t.role('keyed-clear').dispatch('click');
    assert.equal(shown(t, 'keyed-confirm'), false);
    assert.equal(t.role('keyed-ball').value, '');
    assert.deepEqual(t.got.keyed, []);
  });

  test('the held entry is dropped, with a note, when the draw count, the round or its state changes, or drawing stops being possible', () => {
    const changes = [
      ['another ball was recorded', keyedState({ overview: OV(ROUND({ drawMode: 'manual-keyed' }), { drawCount: 4 }), draws: LIST([5, 18, 61, 9]) })],
      ['the round was paused', keyedState({ overview: OV(ROUND({ drawMode: 'manual-keyed', state: 'paused' })) })],
      ['another round', keyedState({ overview: OV(ROUND({ drawMode: 'manual-keyed', id: 'r_2' })), draws: { ...LIST([5, 18, 61]), roundId: 'r_2' } })],
      ['the list is reloading', keyedState({ draws: LIST([5, 18, 61], { confirmed: false }) })],
      ['no live round', state({ overview: OV(null), draws: null })],
      ['signed out', state({ sessionInfo: null })],
    ];
    for (const [why, next] of changes) {
      const t = panel();
      t.p.update(keyedState());
      holdFirst(t, '7');
      assert.equal(shown(t, 'keyed-confirm'), true);
      t.p.update(next);
      assert.equal(shown(t, 'keyed-confirm'), false, `${why}: dropped`);
      t.p.update(keyedState());
      assert.equal(shown(t, 'keyed-confirm'), false, `${why}: not back after the change is undone`);
      assert.equal(t.role('keyed-note').textContent, 'Another ball was recorded or the round changed, so the first entry was cleared. Enter the ball again.', why);
      assert.equal(t.role('keyed-ball').value, '');
    }
    const t = panel();
    t.p.update(keyedState());
    holdFirst(t, '7');
    for (const s of [keyedState({ messages: [{ kind: 'info', text: 'x' }] }), keyedState({ busy: { overview: true } })]) t.p.update(s);
    assert.equal(shown(t, 'keyed-confirm'), true, 'unrelated updates keep it');
  });

  test('clear() (tab exit, pagehide) drops the held entry and empties both fields and the note; nothing is sent; a new pair works', async () => {
    const t = panel();
    t.p.update(keyedState());
    holdFirst(t, '7');
    t.role('keyed-confirm').value = '7';
    t.p.clear();
    assert.equal(shown(t, 'keyed-confirm'), false, 'back at step 1');
    assert.equal(t.role('keyed-ball').value, '');
    assert.equal(t.role('keyed-note').textContent, '');
    t.p.update(keyedState());
    assert.equal(shown(t, 'keyed-confirm'), false, 'not back on the next update');
    t.role('keyed-ball').value = '4';
    t.p.clear();
    assert.equal(t.role('keyed-ball').value, '', 'a first entry typed but not held is emptied too');
    t.p.clear();
    assert.equal(shown(t, 'keyed-confirm'), false, 'clear() twice is harmless');
    assert.deepEqual(t.got.keyed, []);
    holdFirst(t, '9');
    t.role('keyed-confirm').value = '9';
    t.role('draw-keyed-form').dispatch('submit');
    await settle();
    assert.equal(t.got.keyed.length, 1, 'a fresh pair is sent as usual');
  });

  test('disabled while a round action runs: neither Next nor Record ball does anything', async () => {
    const t = panel();
    t.p.update(keyedState({ busy: { [ROUND_BUSY]: true } }));
    holdFirst(t, '7');
    assert.equal(shown(t, 'keyed-confirm'), false, 'Next disabled');
    t.p.update(keyedState());
    holdFirst(t, '7');
    t.p.update(keyedState({ busy: { [ROUND_BUSY]: true } }));
    t.role('keyed-confirm').value = '7';
    t.role('draw-keyed-form').dispatch('submit');
    await settle();
    assert.deepEqual(t.got.keyed, [], 'Record ball disabled');
  });

  test('Reload the board calls reload; it is disabled while a load runs', () => {
    const t = panel();
    t.p.update(state());
    t.role('round-reload').dispatch('click');
    assert.equal(t.got.reload, 1);
    t.p.update(state({ busy: { draws: true } }));
    assert.equal(t.role('round-reload').disabled, true);
  });
});

describe('P5-E: an automatic round', () => {
  const AUTO = (o = {}) => ROUND({ drawMode: 'auto', version: 2, ...o });
  const BLOCK = (o = {}) => ({ state: 'running', reason: null, pauseCause: null, intervalMs: 4000, graceMs: 30000, ...o });
  const VIEW = (o = {}) => ({ roundId: 'r_1', connection: 'connected', block: BLOCK(), blockVersion: 2, ...o });

  test('no Draw next and no keyed entry: the automatic drawing panel instead, with the interval, the state and the connection', () => {
    let view = VIEW();
    const t = panel({ autoView: () => view });
    t.p.update(state({ overview: OV(AUTO()) }));
    assert.equal(shown(t, 'draw-next'), false);
    assert.equal(shown(t, 'keyed-first-form'), false);
    assert.equal(shown(t, 'draw-keyed-form'), false);
    assert.ok(shown(t, 'auto-panel'));
    assert.equal(t.role('rc-mode').textContent, 'Automatic: the server draws every 4 s while an operator dashboard is connected');
    assert.equal(t.role('auto-interval').textContent, 'The server draws a ball every 4 s.');
    assert.equal(t.role('auto-status').textContent, 'The server is drawing the balls.');
    assert.equal(t.role('auto-connection').textContent, 'Connected');
    assert.equal(t.role('draw-hint').textContent, '');
    view = VIEW({ connection: 'lost' });
    t.p.update(state({ overview: OV(AUTO()) }));
    assert.equal(t.role('auto-connection').textContent, 'Connection lost: the round pauses 30 s after the last heartbeat');
    view = VIEW({ block: BLOCK({ state: 'stopped', reason: 'pause_failed' }) });
    t.p.update(state({ overview: OV(AUTO()) }));
    assert.equal(t.role('auto-status').textContent, 'Automatic drawing stopped: pause and resume.');
  });

  test('Pause and Resume are the usual buttons; paused: the cause read for this version, never an older one', () => {
    let view = VIEW();
    const t = panel({ autoView: () => view });
    t.p.update(state({ overview: OV(AUTO()) }));
    t.role('round-pause').dispatch('click');
    assert.deepEqual(t.got.command, ['pause']);
    view = VIEW({ connection: null, block: BLOCK({ state: 'idle', pauseCause: 'auto_heartbeat_lost' }), blockVersion: 3 });
    t.p.update(state({ overview: OV(AUTO({ state: 'paused', version: 3 })) }));
    assert.equal(t.role('auto-status').textContent, 'Paused automatically: no operator dashboard was connected for 30 seconds.');
    assert.equal(t.role('auto-connection').textContent, '');
    assert.equal(t.role('round-resume').disabled, false);
    t.role('round-resume').dispatch('click');
    assert.deepEqual(t.got.command, ['pause', 'resume']);
    t.p.update(state({ overview: OV(AUTO({ state: 'paused', version: 4 })) }));
    assert.equal(t.role('auto-status').textContent, 'Paused. Reading the reason…', 'a cause of another version is not shown');
  });

  test('without a view of this round (another round, none yet, no handler): the label has no interval and the panel says it is reading', () => {
    const t = panel({ autoView: () => VIEW({ roundId: 'r_0' }) });
    t.p.update(state({ overview: OV(AUTO()) }));
    assert.equal(t.role('rc-mode').textContent, 'Automatic: the server draws while an operator dashboard is connected');
    assert.equal(t.role('auto-interval').textContent, 'Reading the interval…');
    assert.equal(t.role('auto-connection').textContent, '');
    const bare = panel();
    bare.p.update(state({ overview: OV(AUTO({ state: 'selling', startedAt: null }), { saleCount: 1 }) }));
    assert.equal(bare.role('auto-interval').textContent, 'The interval is fixed when the round starts.');
    assert.equal(bare.role('auto-status').textContent, 'The server starts drawing when the round is started.');
    assert.equal(shown(bare, 'round-start'), true, 'start works as for any round');
  });

  test('the panel is text only: hostile server words are shown as text', () => {
    const t = panel({ autoView: () => VIEW({ block: BLOCK({ pauseCause: HOSTILE }) }) });
    t.p.update(state({ overview: OV(AUTO({ state: 'paused', version: 2 })) }));
    assert.equal(t.role('auto-status').textContent, 'Paused. The reason is not known.');
    assert.equal(tags(t.el).has('IMG') || tags(t.el).has('SCRIPT'), false);
  });
});
