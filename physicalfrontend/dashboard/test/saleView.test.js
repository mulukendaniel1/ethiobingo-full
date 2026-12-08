// Stage S3d-2b: the Sales tab (saleView.js) on the fake DOM. Shown only with cartela.view, the form only with cartela.sell for the
// live selling round; older rounds read-only, with "Back to the live round"; the summary and the list (code, number, label as
// text, price, seller in words, time); search and seller filters; the inputs survive updates; selling asks first, and the inputs
// clear only when the sale is recorded and they still hold what was sold; an unsettled sale offers check, send again and (after a
// check) set aside; text only; no void, refund or delete; no account id shown.
import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { initialState } from '../store.js';
import { LIST_BUSY, SALE_BUSY } from '../saleActions.js';
import { ROUND_BUSY } from '../roundActions.js';
import { buildSalePanel } from '../saleView.js';
import { all, byRole, fakeDocument, settle, tags, texts } from './fakeDom.js';

const BACKEND = new URL('../../../physicalbackend/src/', import.meta.url);
const { actionsFor } = await import(new URL('domain/permissions.ts', BACKEND).href);
const { formatCartelaCode } = await import(new URL('domain/cartela.ts', BACKEND).href);
const OPERATOR = [...actionsFor('operator')];
const HOSTILE = '<img src=x onerror=alert(1)><script>alert(2)</script>';

const ROUND = (o = {}) => ({ id: 'r_4', roundNumber: 4, state: 'selling', drawMode: 'manual-server', priceSantim: 1000, winnersBp: 8000, operatorBp: 1000, playerLimit: 100, orderCommitment: null, createdAt: 'x', createdBy: 'u1', startedAt: null, endedAt: null, cancelReason: null, version: 1, ...o });
const OV = (round) => ({
  overview: {
    generatedAt: 'x', day: { date: 'd', timeZone: 'Africa/Addis_Ababa', from: 'a', to: 'b' }, cartelas: { registered: 3, max: 400 },
    liveRound: round === null ? null : { round, drawCount: 0, remaining: 75, lastDraw: null, saleCount: 2, playerCount: 2, poolSantim: 2000 },
    today: { roundsCreated: 1, roundsStarted: 0, roundsCancelled: 0, saleCount: 2, salesSantim: 2000, cancelledSaleCount: 0, cancelledSalesSantim: 0 },
  },
  lastFive: [],
});
const ROW = (n, o = {}) => ({ id: `s_${n}`, cartelaNumber: n, cartelaCode: formatCartelaCode(n), playerLabel: `Player ${n}`, priceSantim: 1000, byMe: true, soldAt: '2026-11-20T10:05:09.000Z', ...o });
const LIST = (roundId, rows) => ({ roundId, saleCount: rows.length, playerCount: rows.length, sales: rows });
const INFO = (actions = OPERATOR) => ({ userId: 'u1', isMainAdmin: false, role: 'operator', actions, pinSet: true });
const SESSION = INFO();
const SALES = (o = {}) => ({ selection: { followLiveRound: true, roundId: null }, rounds: [{ id: 'r_4', roundNumber: 4, state: 'selling', priceSantim: 1000, playerLimit: 100 }, { id: 'r_3', roundNumber: 3, state: 'settled', priceSantim: 500, playerLimit: 50 }], list: LIST('r_4', [ROW(7), ROW(9, { byMe: false, playerLabel: 'Almaz' })]), attempt: null, discarded: [], ...o });
const state = (o = {}) => ({ ...initialState(), sessionStatus: 'signed_in', sessionInfo: SESSION, overview: OV(ROUND()), sales: SALES(o.sales ?? {}), ...Object.fromEntries(Object.entries(o).filter(([k]) => k !== 'sales')) });
const ATTEMPT = (o = {}) => ({ id: 'req_1', roundId: 'r_4', roundNumber: 4, body: { cartela: 12, playerLabel: HOSTILE, clientRequestId: 'req_1' }, cartelaNumber: 12, cartelaCode: formatCartelaCode(12), state: 'uncertain', ...o });

function panel() {
  const { doc } = fakeDocument();
  const got = { reload: 0, select: [], follow: 0, submit: [], check: 0, retry: 0, aside: 0 };
  let answer = true;
  const p = buildSalePanel(doc, {
    onReload: () => { got.reload += 1; },
    onSelectRound: (id) => { got.select.push(id); },
    onFollowLive: () => { got.follow += 1; },
    onSubmitSale: async (c, l) => { got.submit.push([c, l]); return answer; },
    onCheck: () => { got.check += 1; },
    onRetry: () => { got.retry += 1; },
    onSetAside: () => { got.aside += 1; },
  });
  doc.body.appendChild(p.element);
  return { doc, p, got, el: p.element, role: (r) => byRole(p.element, r), setAnswer: (v) => { answer = v; } };
}
const shown = (t, r) => t.role(r) !== null;
const rows = (t) => t.role('sale-list').childNodes.map((li) => li.textContent);
const type = (input, v) => { input.value = v; input.dispatch('input'); };

describe('what the tab shows', () => {
  test('without cartela.view only a notice; with it the round, the summary and the list', () => {
    const t = panel();
    t.p.update(state({ sessionInfo: INFO(OPERATOR.filter((a) => a !== 'cartela.view')) }));
    assert.equal(t.role('sales-denied').textContent, 'This account cannot view sales.');
    for (const r of ['sale-list', 'sell-form', 'sales-rounds']) assert.equal(shown(t, r), false, r);
    t.p.update(state());
    assert.equal(t.role('sales-round').textContent, 'Round 4 (Selling cartelas), 10.00 ETB a cartela, the live round.');
    assert.equal(t.role('sales-summary').textContent, '2 sales, 2 players of 100, 20.00 ETB in all.');
    assert.deepEqual(rows(t), [
      `${formatCartelaCode(7)} (number 7): Player 7, 10.00 ETB, sold by You at 13:05:09`,
      `${formatCartelaCode(9)} (number 9): Almaz, 10.00 ETB, sold by Another operator at 13:05:09`,
    ]);
  });

  test('player labels are text, never markup; no account id is shown', () => {
    const t = panel();
    t.p.update(state({ sales: { list: LIST('r_4', [ROW(7, { playerLabel: HOSTILE })]), attempt: ATTEMPT() } }));
    assert.equal(tags(t.el).has('IMG') || tags(t.el).has('SCRIPT'), false);
    assert.ok(texts(t.el).includes(HOSTILE));
    assert.equal(t.el.textContent.includes('u1'), false);
  });

  test('a session that names no account: "Operator", and no seller filters', () => {
    const t = panel();
    t.p.update(state({ sales: { list: LIST('r_4', [ROW(7, { byMe: null })]) } }));
    assert.match(rows(t)[0], /sold by Operator at/);
    assert.equal(shown(t, 'sale-sellers'), false);
  });

  test('loading, empty, no live round', () => {
    const t = panel();
    t.p.update(state({ sales: { list: null } }));
    assert.equal(t.role('sales-summary').textContent, 'Loading the sales…');
    t.p.update(state({ sales: { list: LIST('r_4', []) } }));
    assert.equal(t.role('sale-list-info').textContent, 'No sales in this round yet.');
    t.p.update(state({ overview: OV(null), sales: { list: null } }));
    assert.equal(t.role('sales-round').textContent, 'No live round: nothing is being sold.');
    t.p.update(state({ busy: { [LIST_BUSY]: true } }));
    assert.equal(t.role('sales-reload').disabled, true);
    assert.equal(t.el.getAttribute('aria-busy'), 'true');
  });

  test('nothing voids, refunds or deletes a sale', () => {
    const t = panel();
    t.p.update(state({ sales: { attempt: ATTEMPT({ state: 'not_found' }) } }));
    for (const b of all(t.el).filter((e) => e.tagName === 'BUTTON')) assert.equal(/void|refund|delete|cancel/i.test(b.textContent), false, b.textContent);
  });
});

describe('the round picker', () => {
  test('following: no Back button; picking another round calls the handler; the shown one is disabled', () => {
    const t = panel();
    t.p.update(state());
    assert.equal(shown(t, 'sales-back-to-live'), false);
    assert.equal(t.role('round-pick-r_4').disabled, true);
    t.role('round-pick-r_3').dispatch('click');
    assert.deepEqual(t.got.select, ['r_3']);
  });

  test('an older round: read-only, the live hint, Back to the live round; no sell form', () => {
    const t = panel();
    t.p.update(state({ sales: { selection: { followLiveRound: false, roundId: 'r_3' }, list: LIST('r_3', [ROW(2, { priceSantim: 500 })]) } }));
    assert.equal(t.role('sales-round').textContent, 'Round 3 (Settled), 5.00 ETB a cartela.');
    assert.equal(t.role('sales-live-hint').textContent, 'Round 4 is live.');
    assert.equal(t.role('sales-read-only').textContent, 'An older round is shown: it is read-only.');
    assert.equal(shown(t, 'sell-form'), false);
    t.role('sales-back-to-live').dispatch('click');
    assert.equal(t.got.follow, 1);
  });

  test('a list of another round is never shown for the shown round', () => {
    const t = panel();
    t.p.update(state({ sales: { selection: { followLiveRound: false, roundId: 'r_3' } } }));
    assert.equal(rows(t).length, 0);
    assert.equal(t.role('sales-summary').textContent, 'Loading the sales…');
  });
});

describe('search and filters', () => {
  test('search by number, code or label; seller filters; the input survives updates', () => {
    const t = panel();
    t.p.update(state());
    const search = t.role('sale-search');
    type(search, '9');
    assert.equal(rows(t).length, 1);
    type(search, 'almaz');
    assert.match(rows(t)[0], /Almaz/);
    t.p.update(state());
    assert.equal(t.role('sale-search'), search);
    assert.equal(search.value, 'almaz');
    type(search, '');
    t.role('seller-mine').dispatch('click');
    assert.deepEqual(rows(t).map((r) => r.slice(0, 8)), [formatCartelaCode(7)]);
    t.role('seller-others').dispatch('click');
    assert.equal(rows(t).length, 1);
    assert.equal(t.role('sale-list-info').textContent, 'Showing 1 of 2.');
  });

  test('another session forgets the search, the filter and what was typed', () => {
    const t = panel();
    t.p.update(state());
    type(t.role('sale-search'), 'almaz');
    type(t.role('sell-cartela'), '7');
    type(t.role('sell-label'), 'Abebe');
    t.p.update(state({ sessionInfo: INFO() }));
    assert.equal(t.role('sale-search').value, '');
    assert.equal(t.role('sell-cartela').value, '');
    assert.equal(t.role('sell-label').value, '');
  });
});

describe('selling', () => {
  test('asks first; the label in the question is text; Sell sends the typed values; recorded clears the inputs', async () => {
    const t = panel();
    t.p.update(state());
    type(t.role('sell-cartela'), '12');
    type(t.role('sell-label'), 'Abebe Kebede');
    t.role('sell-form').dispatch('submit');
    assert.equal(t.role('sell-question').textContent, `Sell cartela ${formatCartelaCode(12)} (number 12) for 10.00 ETB to this player: Abebe Kebede?`);
    assert.equal(t.got.submit.length, 0, 'nothing sent before the second click');
    t.role('sell-confirm').dispatch('click');
    assert.deepEqual(t.got.submit, [['12', 'Abebe Kebede']]);
    await settle();
    assert.equal(t.role('sell-cartela').value, '');
    assert.equal(t.role('sell-label').value, '');
  });

  test('a bad entry is said and nothing is asked', () => {
    const t = panel();
    t.p.update(state());
    type(t.role('sell-cartela'), '401');
    type(t.role('sell-label'), 'Abebe');
    t.role('sell-form').dispatch('submit');
    assert.match(t.role('sell-error').textContent, /from 1 to 400/);
    assert.equal(shown(t, 'sell-confirm'), false);
    type(t.role('sell-cartela'), '7');
    type(t.role('sell-label'), '<b>x</b>');
    t.role('sell-form').dispatch('submit');
    assert.match(t.role('sell-error').textContent, /Latin or Ethiopic/);
    assert.equal(shown(t, 'sell-confirm'), false);
  });

  test('refused or not recorded: the inputs keep the entry; a newer entry is kept too', async () => {
    const t = panel();
    t.p.update(state());
    t.setAnswer(false);
    type(t.role('sell-cartela'), '12');
    type(t.role('sell-label'), 'Abebe');
    t.role('sell-form').dispatch('submit');
    t.role('sell-confirm').dispatch('click');
    await settle();
    assert.equal(t.role('sell-cartela').value, '12');
    t.setAnswer(true);
    t.role('sell-form').dispatch('submit');
    t.role('sell-confirm').dispatch('click');
    t.role('sell-cartela').value = '13'; // typed while the sale was on its way
    await settle();
    assert.equal(t.role('sell-cartela').value, '13');
    assert.equal(t.role('sell-label').value, 'Abebe');
  });

  test('changing an input drops the question; Change the sale drops it too', () => {
    const t = panel();
    t.p.update(state());
    type(t.role('sell-cartela'), '12');
    type(t.role('sell-label'), 'Abebe');
    t.role('sell-form').dispatch('submit');
    type(t.role('sell-cartela'), '13');
    assert.equal(shown(t, 'sell-confirm'), false);
    t.role('sell-form').dispatch('submit');
    t.role('sell-cancel').dispatch('click');
    assert.equal(shown(t, 'sell-confirm'), false);
    assert.equal(t.got.submit.length, 0);
  });

  test('disabled with the reason: no cartela.sell, a round action, a sale being checked, not selling, loading', () => {
    const cases = [
      [state({ sessionInfo: INFO(OPERATOR.filter((a) => a !== 'cartela.sell')) }), null],
      [state({ busy: { [ROUND_BUSY]: true } }), 'A round action is running.'],
      [state({ busy: { [SALE_BUSY]: true } }), 'A sale is being checked.'],
      [state({ overview: OV(ROUND({ state: 'drawing' })) }), 'Round 4 is not selling cartelas.'],
      [state({ sales: { list: null } }), "Loading this round's sales…"],
    ];
    for (const [s, reason] of cases) {
      const t = panel();
      t.p.update(s);
      if (reason === null) {
        assert.equal(shown(t, 'sell-form'), false);
        continue;
      }
      assert.equal(t.role('sell-check').disabled, true, reason);
      assert.equal(t.role('sell-blocked').textContent, reason);
      t.role('sell-form').dispatch('submit');
      assert.equal(shown(t, 'sell-confirm'), false);
    }
  });

  test('a question already asked is dropped when selling stops', () => {
    const t = panel();
    t.p.update(state());
    type(t.role('sell-cartela'), '12');
    type(t.role('sell-label'), 'Abebe');
    t.role('sell-form').dispatch('submit');
    t.p.update(state({ busy: { [ROUND_BUSY]: true } }));
    assert.equal(shown(t, 'sell-confirm'), false);
    t.p.update(state());
    assert.equal(shown(t, 'sell-confirm'), false);
  });
});

describe('a sale not settled', () => {
  test('uncertain: check and send again, no set aside; the label as text; the form inputs locked', () => {
    const t = panel();
    t.p.update(state({ sales: { attempt: ATTEMPT() } }));
    assert.match(t.role('sale-pending-text').textContent, /Not known whether cartela .* was sold in round 4\. Nothing is sent again by itself\./);
    assert.equal(t.role('sale-pending-label').textContent, `Player label of this sale: ${HOSTILE}`);
    assert.equal(shown(t, 'sale-set-aside'), false);
    assert.equal(t.role('sell-cartela').disabled, true);
    t.role('sale-check').dispatch('click');
    t.role('sale-retry').dispatch('click');
    assert.deepEqual([t.got.check, t.got.retry], [1, 1]);
  });

  test('not found: set aside offered; sending or checking: no buttons; busy: disabled', () => {
    const t = panel();
    t.p.update(state({ sales: { attempt: ATTEMPT({ state: 'not_found' }) } }));
    t.role('sale-set-aside').dispatch('click');
    assert.equal(t.got.aside, 1);
    t.p.update(state({ sales: { attempt: ATTEMPT({ state: 'sending' }) } }));
    for (const r of ['sale-check', 'sale-retry', 'sale-set-aside']) assert.equal(shown(t, r), false, r);
    t.p.update(state({ sales: { attempt: ATTEMPT({ state: 'not_found' }) }, busy: { [SALE_BUSY]: true } }));
    assert.equal(t.role('sale-retry').disabled, true);
    t.role('sale-retry').dispatch('click');
    assert.equal(t.got.retry, 0);
  });
});
