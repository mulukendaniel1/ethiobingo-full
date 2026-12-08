// Stage S3e-3: cancelRules.js against the backend's own code, imported read-only: the reason check (services/roundService.ts
// validateCancelReason and CANCEL_REASON_MAX: code points, NUL before trimming) and who may cancel in which state
// (domain/permissions.ts authorize, through rules.js roundButtons).
import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { CANCEL_REASON_MAX, ONLY_MAIN_ADMIN, REASON_PROBLEM, cancelChoice, cancelQuestion, checkCancelReason, reasonLength } from '../cancelRules.js';
import { initialState } from '../store.js';

const BACKEND = new URL('../../../physicalbackend/src/', import.meta.url);
const load = (p) => import(new URL(p, BACKEND).href);
const backend = await load('services/roundService.ts');
const { authorize, actionsFor } = await load('domain/permissions.ts');

const SMILE = '\u{1F600}'; // one code point, two UTF-16 units
const SALAM = '\u1230\u120B\u121D'; // Ethiopic: three code points, three units
const FAMILY = '\u{1F468}\u200D\u{1F469}\u200D\u{1F467}'; // five code points (three emoji, two joiners), eight units
const FLAG = '\u{1F1EA}\u{1F1F9}'; // two code points, four units

/** The backend's verdict and the dashboard's must be the same. @param {unknown} v */
const same = (v) => {
  const b = backend.validateCancelReason(v);
  const f = checkCancelReason(v);
  assert.deepEqual(f, b, JSON.stringify(v)?.slice(0, 60));
  return f;
};

describe('the cancel reason: the backend check, step for step', () => {
  test('the limit is the backend constant: 500 code points', () => {
    assert.equal(CANCEL_REASON_MAX, backend.CANCEL_REASON_MAX);
    assert.equal(CANCEL_REASON_MAX, 500);
  });

  test('ASCII: 500 accepted, 501 refused, at the limit after trimming', () => {
    assert.equal(same('a'.repeat(500)).ok, true);
    assert.deepEqual(same('a'.repeat(501)), { ok: false, code: 'too_long' });
    assert.deepEqual(same(`   ${'a'.repeat(500)}   `), { ok: true, reason: 'a'.repeat(500) });
    for (const n of [1, 499, 500, 501]) same('b'.repeat(n));
  });

  test('Ethiopic: one code point a syllable; 500 accepted, 501 refused', () => {
    assert.deepEqual(same(` ${SALAM} `), { ok: true, reason: SALAM });
    assert.equal(reasonLength(SALAM), 3);
    assert.equal(same('\u1230'.repeat(500)).ok, true);
    assert.deepEqual(same('\u1230'.repeat(501)), { ok: false, code: 'too_long' });
  });

  test('emoji: code points, not UTF-16 units: 500 smileys (1000 units) accepted, 501 refused', () => {
    assert.equal(SMILE.length, 2);
    assert.equal(reasonLength(SMILE), 1);
    assert.equal(same(SMILE.repeat(500)).ok, true);
    assert.deepEqual(same(SMILE.repeat(501)), { ok: false, code: 'too_long' });
    assert.equal(reasonLength(FAMILY), 5);
    assert.equal(reasonLength(FLAG), 2);
    assert.equal(same(FAMILY.repeat(100)).ok, true); // 500 code points
    assert.deepEqual(same(`${FAMILY.repeat(100)}x`), { ok: false, code: 'too_long' });
    assert.equal(same(`${'a'.repeat(499)}${SMILE}`).ok, true);
    assert.deepEqual(same(`${'a'.repeat(500)}${SMILE}`), { ok: false, code: 'too_long' });
  });

  test('empty, only spaces and every whitespace trim removes: empty', () => {
    for (const v of ['', ' ', '\t\n\r', '\u00A0\u2028\u2029\uFEFF\u3000', '\u000B\u000C']) assert.deepEqual(same(v), { ok: false, code: 'empty' });
    assert.equal(reasonLength('   '), 0);
  });

  test('a NUL anywhere is refused, also where trimming would not reach it', () => {
    for (const v of ['\u0000', 'abc\u0000', '\u0000abc', 'a\u0000b', '  \u0000  ']) assert.deepEqual(same(v), { ok: false, code: 'invalid' });
  });

  test('not a string: empty, as the backend says', () => {
    for (const v of [undefined, null, 0, 12, true, {}, [], ['x']]) assert.deepEqual(same(v), { ok: false, code: 'empty' });
    assert.equal(reasonLength(undefined), 0);
    assert.equal(reasonLength(42), 0);
  });

  test('lone surrogates and combining marks count as the backend counts them', () => {
    for (const v of ['\uD800', `${'a'.repeat(499)}\uD800`, `${'a'.repeat(500)}\uDC00`, `e\u0301`.repeat(250), `e\u0301`.repeat(251)]) same(v);
    assert.equal(reasonLength('e\u0301'), 2);
  });

  test('many generated texts: the same verdict and the same trimmed reason', () => {
    const parts = ['a', ' ', '\u1230', SMILE, FAMILY, '\t', '\u00A0', 'Z', '\u0000', '\u0301'];
    let seed = 7;
    const next = () => { seed = (seed * 1103515245 + 12345) % 2147483648; return seed; };
    for (let i = 0; i < 400; i += 1) {
      const len = next() % 520;
      let v = '';
      for (let j = 0; j < len; j += 1) v += parts[next() % (i % 3 === 0 ? parts.length : parts.length - 2)];
      same(v);
    }
  });

  test('the problems are said in words, with the limit', () => {
    assert.deepEqual(Object.keys(REASON_PROBLEM).sort(), ['empty', 'invalid', 'too_long']);
    assert.match(REASON_PROBLEM.too_long, /500 characters/);
  });
});

describe('who sees the cancel card: the backend permission for every role and state', () => {
  const STATES = ['selling', 'drawing', 'paused', 'won', 'settled', 'cancelled'];
  /** @param {string} role @param {string} state @param {readonly string[]} [actions] */
  const at = (role, state, actions = actionsFor(role)) => ({
    ...initialState(),
    sessionStatus: /** @type {'signed_in'} */ ('signed_in'),
    sessionInfo: { userId: 'u1', isMainAdmin: role === 'main_admin', role, actions: [...actions], pinSet: true },
    overview: { overview: { liveRound: { round: { id: 'r_1', roundNumber: 7, state, drawMode: 'manual-server' }, saleCount: 3 } } },
  });

  test('offered exactly when authorize allows round.cancel in that state', () => {
    for (const role of ['operator', 'main_admin']) {
      for (const state of STATES) {
        const c = cancelChoice(at(role, state));
        assert.equal(c.kind === 'offer', authorize(role, 'round.cancel', { roundState: state }).allowed, `${role} ${state}`);
        if (c.kind === 'offer') assert.deepEqual(c, { kind: 'offer', roundId: 'r_1', roundNumber: 7, state });
      }
    }
  });

  test('an operator on a round that has started gets the hint; no card after a win or once final', () => {
    assert.deepEqual(cancelChoice(at('operator', 'drawing')), { kind: 'hint', text: ONLY_MAIN_ADMIN });
    assert.deepEqual(cancelChoice(at('operator', 'paused')), { kind: 'hint', text: ONLY_MAIN_ADMIN });
    for (const state of ['won', 'settled', 'cancelled']) for (const role of ['operator', 'main_admin']) assert.deepEqual(cancelChoice(at(role, state)), { kind: 'none' });
  });

  test('nothing without a live round, a session, the action or a known role', () => {
    assert.deepEqual(cancelChoice({ ...at('operator', 'selling'), overview: null }), { kind: 'none' });
    assert.deepEqual(cancelChoice({ ...at('operator', 'selling'), overview: { overview: { liveRound: null } } }), { kind: 'none' });
    assert.deepEqual(cancelChoice({ ...at('main_admin', 'selling'), sessionStatus: 'signed_out' }), { kind: 'none' });
    assert.deepEqual(cancelChoice(at('operator', 'selling', ['dashboard.view'])), { kind: 'none' });
    assert.deepEqual(cancelChoice(at('operator', 'drawing', ['dashboard.view'])), { kind: 'none' });
    assert.deepEqual(cancelChoice(at('someone', 'selling', ['round.cancel'])), { kind: 'none' });
  });

  test('the question names the round and what stops; nothing is refunded or paid out', () => {
    assert.equal(cancelQuestion(7, 'selling'), 'Cancel round 7? This cannot be undone. Selling stops; the cartelas sold stay recorded. Nothing is refunded or paid out by this page.');
    assert.match(cancelQuestion(8, 'paused'), /^Cancel round 8\? This cannot be undone\. Drawing stops;/);
  });
});
