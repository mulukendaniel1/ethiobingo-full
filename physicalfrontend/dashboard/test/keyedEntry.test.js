// P5-D: the keyed double entry rules (keyedEntry.js), KD1-KD10 of P5D-TEST-PLAN.md. Pure functions: the first entry is held for
// one round and draw count, the pair is shaped for the request but never compared, and the module has no DOM, requests or storage.
import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { KEYED_TEXT, firstEntry, isHeld, pairRequest, parseBall, stillValid } from '../keyedEntry.js';

const BACKEND = new URL('../../../physicalbackend/src/', import.meta.url);
const { validateKeyedNumber } = await import(new URL('domain/draw.ts', BACKEND).href);
const SOURCE = readFileSync(new URL('../keyedEntry.js', import.meta.url), 'utf8');
const CODE = SOURCE.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/.*$/gm, ''); // the code without its comments
const AT = { roundId: 'r_1', drawCount: 3 };
const held = (text = '7', target = AT) => {
  const r = firstEntry(text, target);
  assert.equal(r.ok, true, `'${text}' is held`);
  return r.held;
};

describe('keyedEntry: the first entry', () => {
  test('KD1: firstEntry accepts 1 to 75 with spaces trimmed; refuses empty, 0, 76, 7a, 007, +7 and a non-ASCII digit', () => {
    for (const [t, ball] of [['1', 1], ['75', 75], [' 7 ', 7], ['07', 7], ['42', 42]]) assert.equal(held(t).ball, ball, t);
    for (const t of ['', '   ', '0', '00', '76', '7a', '007', '+7', '-1', '7.0', '1e1', '\u0667', '\uff17', 'b7']) {
      const r = firstEntry(t, AT);
      assert.equal(r.ok, false, `'${t}'`);
      assert.match(r.message, /1 to 75/);
    }
    for (const v of [7, null, undefined, {}, ['7']]) assert.equal(firstEntry(v, AT).ok, false);
    for (let n = -2; n <= 100; n += 1) {
      assert.equal(parseBall(String(n)).ok, validateKeyedNumber(n, []).ok, `${n}: the same answer as the backend`);
    }
  });

  test('KD2 and KD8: the held entry records the round and draw count; it is frozen and holds nothing else', () => {
    const h = held('9', { roundId: 'r_7', drawCount: 12 });
    assert.deepEqual({ ...h }, { ball: 9, roundId: 'r_7', drawCount: 12 });
    assert.deepEqual(Object.keys(h).sort(), ['ball', 'drawCount', 'roundId']);
    assert.equal(Object.isFrozen(h), true);
    assert.throws(() => { 'use strict'; /** @type {any} */ (h).ball = 10; });
    assert.equal(isHeld(h), true);
    for (const v of [null, undefined, 7, '7', { ball: 7, roundId: 'r_1', drawCount: 3 }, Object.freeze({ ball: 7, roundId: 'r_1', drawCount: 3, x: 1 }),
      Object.freeze({ ball: 76, roundId: 'r_1', drawCount: 3 }), Object.freeze({ ball: '7', roundId: 'r_1', drawCount: 3 }), Object.freeze({ ball: 7, roundId: 1, drawCount: 3 })]) {
      assert.equal(isHeld(v), false, JSON.stringify(v));
    }
  });

  test('KD3: stillValid is false after any change of round or draw count, and when drawing is not possible (no target)', () => {
    const h = held();
    assert.equal(stillValid(h, AT), true);
    assert.equal(stillValid(h, { roundId: 'r_1', drawCount: 3 }), true, 'an equal target');
    for (const t of [{ roundId: 'r_2', drawCount: 3 }, { roundId: 'r_1', drawCount: 4 }, { roundId: 'r_1', drawCount: 2 }, null]) {
      assert.equal(stillValid(h, t), false, JSON.stringify(t));
    }
    assert.equal(stillValid(null, AT), false);
  });
});

describe('keyedEntry: the pair', () => {
  test('KD4: pairRequest gives { ball, ballConfirm } from the held entry and the second text, without comparing them', () => {
    assert.deepEqual(pairRequest(held('7'), '7', AT), { ok: true, ball: 7, ballConfirm: 7 });
    assert.deepEqual(pairRequest(held('7'), '8', AT), { ok: true, ball: 7, ballConfirm: 8 }, 'a mismatch is still sent: the backend decides');
    assert.deepEqual(pairRequest(held('07'), ' 7 ', AT), { ok: true, ball: 7, ballConfirm: 7 });
    assert.doesNotMatch(CODE, /ballConfirm\s*[!=]==?|[!=]==?\s*ballConfirm|\.ball\s*[!=]==?\s*p\.ball/, 'no comparison of the two entries');
  });

  test('KD5: a malformed second entry, a missing or foreign held entry, or a moved target is refused with a hint', () => {
    for (const t of ['', '0', '76', 'x', '007', '\u0667']) {
      const r = pairRequest(held(), t, AT);
      assert.equal(r.ok, false, `'${t}'`);
      assert.match(r.message, /1 to 75/);
    }
    for (const h of [null, undefined, { ball: 7, roundId: 'r_1', drawCount: 3 }]) assert.deepEqual(pairRequest(h, '7', AT), { ok: false, message: KEYED_TEXT.notHeld });
    for (const t of [{ roundId: 'r_1', drawCount: 4 }, { roundId: 'r_2', drawCount: 3 }, null]) assert.deepEqual(pairRequest(held(), '7', t), { ok: false, message: KEYED_TEXT.dropped });
  });

  test('KD6: no text names an entered number; the mismatch text has no number at all', () => {
    assert.doesNotMatch(KEYED_TEXT.mismatch, /[0-9]/);
    for (const text of Object.values(KEYED_TEXT)) assert.doesNotMatch(text, /[0-9]/, text);
    for (const [first, second] of [['42', '43'], ['42', '99'], ['42', 'x'], ['2', '76']]) {
      const r = pairRequest(held(first), second, AT);
      if (!r.ok) assert.doesNotMatch(r.message, new RegExp(`\\b(${first}|${second})\\b`), `${first}/${second}`);
    }
    for (const t of ['42x', '99', '0']) assert.doesNotMatch(/** @type {any} */ (firstEntry(t, AT)).message, new RegExp(`\\b${t}\\b`));
  });

  test('KD9: Clear gives an empty state: nothing is held, and a pair needs a new first entry', () => {
    const cleared = null; // what the Round tab keeps after Clear (roundView.js forget)
    assert.equal(isHeld(cleared), false);
    assert.equal(stillValid(cleared, AT), false);
    assert.deepEqual(pairRequest(cleared, '7', AT), { ok: false, message: KEYED_TEXT.notHeld });
  });
});

describe('keyedEntry: the module', () => {
  test('KD7 and KD10: no web storage, cookie, location, DOM, fetch or timer; only pure exports', async () => {
    for (const word of ['localStorage', 'sessionStorage', 'indexedDB', 'cookie', 'location', 'document', 'window', 'globalThis', 'fetch', 'XMLHttpRequest', 'navigator', 'setTimeout', 'setInterval', 'console', 'import ', 'import(', 'history']) {
      assert.equal(CODE.includes(word), false, word);
    }
    const mod = await import('../keyedEntry.js');
    assert.deepEqual(Object.keys(mod).sort(), ['KEYED_TEXT', 'firstEntry', 'isHeld', 'pairRequest', 'parseBall', 'stillValid']);
    assert.equal(Object.isFrozen(KEYED_TEXT), true);
  });
});
