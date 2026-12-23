
import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { createApi } from '../api.js';
import { createStore } from '../store.js';
import {
  CLAIMS_BUSY,
  CLAIM_CHECK_BUSY,
  WIN_DECISION_BUSY,
  claimStateOf,
  makeClaimActions,
} from '../claimActions.js';

const BACKEND = new URL('../../../physicalbackend/src/', import.meta.url);
const { errorResponse } = await import(new URL('http/errors.ts', BACKEND).href);
const { ClaimServiceError } = await import(new URL('services/claimService.ts', BACKEND).href);

const refuse = (e) => errorResponse(e, { error() {} });

const json = (status, body) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });

const settle = async (n = 10) => {
  for (let i = 0; i < n; i += 1) {
    await new Promise((r) => setImmediate(r));
  }
};

const OPERATOR = {
  userId: 'u_op',
  isMainAdmin: false,
  role: 'operator',
  actions: ['dashboard.view', 'claim.check'],
  pinSet: true,
};

const VIEWER = {
  userId: 'u_v',
  isMainAdmin: false,
  role: 'operator',
  actions: ['dashboard.view'],
  pinSet: true,
};

const ADMIN = {
  userId: 'u_a',
  isMainAdmin: true,
  role: 'main_admin',
  actions: ['dashboard.view', 'claim.check', 'win.declare'],
  pinSet: true,
};

const ROUND = {
  id: 'r_1',
  roundNumber: 7,
  state: 'win_pending',
  drawMode: 'manual-keyed',
  priceSantim: 1000,
  winnersBp: 8000,
  operatorBp: 2000,
  playerLimit: 100,
  orderCommitment: null,
  createdAt: '2026-12-07T08:00:00.000Z',
  createdBy: 'u_op',
  startedAt: '2026-12-07T08:05:00.000Z',
  endedAt: null,
  cancelReason: null,
  version: 3,
};

const overviewOf = (r) => ({
  overview: {
    generatedAt: 'x',
    day: {
      date: '2026-12-07',
      timeZone: 'Africa/Addis_Ababa',
      from: 'a',
      to: 'b',
    },
    cartelas: { registered: 20, max: 400 },
    liveRound:
      r === null
        ? null
        : {
            round: r,
            drawCount: 12,
            remaining: 63,
            lastDraw: null,
            saleCount: 2,
            playerCount: 2,
            poolSantim: 2000,
          },
    today: {},
  },
  lastFive: [],
});

const CHECK = (o = {}) => ({
  id: 'chk_1',
  cartelaNumber: 1,
  cartelaCode: 'PB-001-5',
  drawCount: 12,
  state: 'win_pending',
  result: 'candidate',
  patterns: ['row1'],
  pendingConfirmation: true,
  checkedBy: 'u_op',
  checkedAt: '2026-12-07T09:00:00.000Z',
  ...o,
});

const BOARD = (o = {}) => ({
  round: {
    id: 'r_1',
    roundNumber: 7,
    state: 'win_pending',
    drawMode: 'manual-keyed',
    drawCount: 12,
  },
  detection: {
    status: 'pending',
    drawSeq: 12,
    ball: 42,
    detectedAt: '2026-12-07T08:59:00.000Z',
    cartelas: [
      {
        cartelaNumber: 1,
        cartelaCode: 'PB-001-5',
        patterns: ['row1'],
      },
    ],
  },
  claims: [{ ...CHECK(), status: 'pending', duplicates: 0 }],
  total: 1,
  ...o,
});

function fakeSession() {
  let epoch = 1;
  let ctrl = new AbortController();

  return {
    snapshot: () => ({
      token: 'tok',
      epoch,
      signal: ctrl.signal,
    }),
    isCurrent: (e) => e === epoch,
    expired() {},
    end() {
      ctrl.abort();
      ctrl = new AbortController();
      epoch += 1;
    },
  };
}

function setup(o = {}) {
  const pending = [];
  const sent = [];

  const fetchImpl = (url, init) =>
    new Promise((resolve, reject) => {
      const u = new URL(url);

      const call = {
        method: init.method,
        path: u.pathname,
        body: init.body === undefined ? undefined : JSON.parse(init.body),
        resolve,
        reject,
      };

      sent.push(call);
      pending.push(call);

      init.signal.addEventListener(
        'abort',
        () => reject(new DOMException('aborted', 'AbortError')),
        { once: true },
      );
    });

  const session = fakeSession();

  const api = createApi({
    baseUrl: 'http://localhost:4100',
    session,
    fetchImpl,
  });

  const store = createStore();

  store.set({
    sessionStatus: 'signed_in',
    sessionInfo: o.info ?? OPERATOR,
    overview: overviewOf(o.round === undefined ? ROUND : o.round),
  });

  const said = [];
  let n = 0;
  let notAllowed = 0;

  const actions = makeClaimActions({
    api,
    store,
    say: (kind, text) => said.push({ kind, text }),
    notAllowed: () => {
      notAllowed += 1;
    },
    newRequestId: () => `claim-req-${String(++n).padStart(4, '0')}`,
  });

  const take = async (method, path) => {
    for (
      let i = 0;
      i < 50 && !pending.some((p) => p.method === method && p.path === path);
      i += 1
    ) {
      await settle(1);
    }

    const i = pending.findIndex(
      (p) => p.method === method && p.path === path,
    );

    assert.ok(i >= 0, `a pending ${method} ${path}`);

    return pending.splice(i, 1)[0];
  };

  return {
    store,
    actions,
    sent,
    pending,
    said,
    take,
    session,
    notAllowedCount: () => notAllowed,
  };
}

describe('claim actions (W1e)', () => {
  test('load: GET the live round board; the answer in the slot; stale for another round or state', async () => {
    const t = setup();

    assert.equal(t.actions.stale(), true, 'nothing loaded yet');

    const p = t.actions.load();

    assert.equal(t.store.get().busy[CLAIMS_BUSY], true);

    (await t.take('GET', '/rounds/r_1/claims')).resolve(
      json(200, BOARD()),
    );

    assert.equal(await p, true);
    assert.deepEqual(claimStateOf(t.store.get()).board, BOARD());
    assert.notEqual(t.store.get().busy[CLAIMS_BUSY], true);
    assert.equal(t.actions.stale(), false);

    t.store.set({
      overview: overviewOf({ ...ROUND, state: 'won' }),
    });

    assert.equal(t.actions.stale(), true, 'another state');

    t.store.set({
      overview: overviewOf({ ...ROUND, id: 'r_2' }),
    });

    assert.equal(t.actions.stale(), true, 'another round');
    assert.equal(t.sent.length, 1);
  });

  test('no live round, or no claim.check: nothing is read and the board is empty', async () => {
    for (const o of [{ round: null }, { info: VIEWER }]) {
      const t = setup(o);

      assert.equal(await t.actions.load(), true);
      assert.equal(claimStateOf(t.store.get()).board, null);
      assert.equal(t.sent.length, 0, JSON.stringify(o));
    }
  });

  test('a failed load stays on the card; a malformed board is refused; nothing is sent again', async () => {
    const t = setup();

    let p = t.actions.load();

    (await t.take('GET', '/rounds/r_1/claims')).resolve(
      json(503, {
        error: 'Database unavailable.',
        code: 'unavailable',
      }),
    );

    assert.equal(await p, false);
    assert.equal(
      claimStateOf(t.store.get()).loadError,
      'Database unavailable.',
    );

    p = t.actions.load();

    (await t.take('GET', '/rounds/r_1/claims')).resolve(
      json(200, {
        ...BOARD(),
        detection: {
          ...BOARD().detection,
          status: 'winner',
        },
      }),
    );

    assert.equal(await p, false);
    assert.match(
      claimStateOf(t.store.get()).loadError ?? '',
      /cannot read/,
    );

    await settle();

    assert.equal(t.sent.length, 2);
  });

  test('check: the cartela and a request id only; the answer in words; the board reloaded', async () => {
    const t = setup();

    const p = t.actions.check('r_1', 7, 1);

    assert.equal(t.store.get().busy[CLAIM_CHECK_BUSY], true);

    assert.deepEqual(
      await t.actions.check('r_1', 7, 2),
      { kind: 'busy' },
      'one at a time',
    );

    const post = await t.take('POST', '/rounds/r_1/claims');

    assert.deepEqual(post.body, {
      cartela: 1,
      clientRequestId: 'claim-req-0001',
    });

    post.resolve(
      json(201, {
        replayed: false,
        duplicate: false,
        claim: CHECK(),
      }),
    );

    assert.deepEqual(await p, {
      kind: 'checked',
      duplicate: false,
    });

    assert.deepEqual(t.said, [
      {
        kind: 'success',
        text: 'Cartela 1 (PB-001-5) has a possible BINGO after 12 balls (row1). Waiting for the main admin.',
      },
    ]);

    (await t.take('GET', '/rounds/r_1/claims')).resolve(
      json(200, BOARD()),
    );

    await settle();

    assert.equal(claimStateOf(t.store.get()).op, null);
    assert.notEqual(t.store.get().busy[CLAIM_CHECK_BUSY], true);
  });

  test('a duplicate is said as one; a not_won answer is information, not success', async () => {
    const t = setup();

    let p = t.actions.check('r_1', 7, 'PB-001-5');

    (await t.take('POST', '/rounds/r_1/claims')).resolve(
      json(200, {
        replayed: false,
        duplicate: true,
        claim: CHECK(),
      }),
    );

    assert.deepEqual(await p, {
      kind: 'checked',
      duplicate: true,
    });

    assert.match(t.said[0].text, /nothing new was recorded/);

    (await t.take('GET', '/rounds/r_1/claims')).resolve(
      json(200, BOARD()),
    );

    p = t.actions.check('r_1', 7, 2);

    (await t.take('POST', '/rounds/r_1/claims')).resolve(
      json(201, {
        replayed: false,
        duplicate: false,
        claim: CHECK({
          id: 'chk_2',
          cartelaNumber: 2,
          cartelaCode: 'PB-002-1',
          result: 'not_won',
          patterns: [],
          pendingConfirmation: false,
        }),
      }),
    );

    await p;

    assert.equal(t.said[1].kind, 'info');
  });

  test('an outcome that is not known keeps the request id; the next check of the same cartela repeats it; another cartela gets a new one', async () => {
    const t = setup();

    let p = t.actions.check('r_1', 7, 1);

    (await t.take('POST', '/rounds/r_1/claims')).reject(
      new TypeError('network down'),
    );

    assert.deepEqual(await p, { kind: 'unknown' });

    assert.deepEqual(claimStateOf(t.store.get()).op, {
      roundId: 'r_1',
      cartela: 1,
      requestId: 'claim-req-0001',
      state: 'unknown',
    });

    assert.match(
      t.said[0].text,
      /outcome is not known.*cannot be recorded twice/,
    );

    (await t.take('GET', '/rounds/r_1/claims')).resolve(
      json(200, BOARD()),
    );

    p = t.actions.check('r_1', 7, 1);

    let post = await t.take('POST', '/rounds/r_1/claims');

    assert.equal(
      post.body.clientRequestId,
      'claim-req-0001',
      'the same request',
    );

    post.reject(new TypeError('network down'));

    await p;

    (await t.take('GET', '/rounds/r_1/claims')).resolve(
      json(200, BOARD()),
    );

    p = t.actions.check('r_1', 7, 2);

    post = await t.take('POST', '/rounds/r_1/claims');

    assert.equal(
      post.body.clientRequestId,
      'claim-req-0002',
      'another cartela, another request',
    );

    post.resolve(
      json(201, {
        replayed: false,
        duplicate: false,
        claim: CHECK({ cartelaNumber: 2 }),
      }),
    );

    await p;
  });

  test('refusals: the backend codes in words, nothing recorded, the board reloaded; not_operator signs out', async () => {
    const t = setup();

    for (const [code, words] of [
      [
        'round_not_claimable',
        /not drawing, paused, waiting for a decision or won/,
      ],
      ['round_not_found', /no longer exists/],
      ['idempotency_conflict', /already used/],
    ]) {
      const p = t.actions.check('r_1', 7, 1);

      (await t.take('POST', '/rounds/r_1/claims')).resolve(
        refuse(new ClaimServiceError(code, 'x')),
      );

      assert.deepEqual(await p, { kind: 'refused' }, code);
      assert.match(t.said.at(-1).text, words, code);

      (await t.take('GET', '/rounds/r_1/claims')).resolve(
        json(200, BOARD()),
      );
    }

    const p = t.actions.check('r_1', 7, 1);

    (await t.take('POST', '/rounds/r_1/claims')).resolve(
      json(403, {
        error: 'Not a Physical operator.',
        code: 'not_operator',
      }),
    );

    assert.deepEqual(await p, { kind: 'stale' });
    assert.equal(t.notAllowedCount(), 1);
  });

  test('another live round: nothing is sent; a late answer after a reset is dropped', async () => {
    const t = setup();

    assert.deepEqual(
      await t.actions.check('r_9', 9, 1),
      { kind: 'gone' },
    );

    assert.equal(t.sent.length, 0);

    const p = t.actions.load();

    t.session.end();
    t.store.reset();

    assert.equal(await p, false);
    assert.equal(claimStateOf(t.store.get()).board, null);
  });

  test('W2 confirm: cartela numbers and PIN only; reject body unchanged; answer in words; board reloaded', async () => {
    const t = setup({ info: ADMIN });

    const p = t.actions.decide(
      'r_1',
      7,
      {
        kind: 'confirm',
        cartelas: [1],
      },
      '271828',
    );

    assert.equal(t.store.get().busy[WIN_DECISION_BUSY], true);

    assert.deepEqual(
      await t.actions.decide(
        'r_1',
        7,
        {
          kind: 'reject',
          reason: 'torn card',
        },
        '271828',
      ),
      { kind: 'busy' },
      'one at a time',
    );

    const c = await t.take(
      'POST',
      '/rounds/r_1/win/confirm',
    );

    assert.deepEqual(c.body, {
      cartelas: [1],
      pin: '271828',
    });

    assert.equal(
      Object.hasOwn(c.body, 'cards'),
      false,
      'no old cards field',
    );

    assert.equal(
      Object.hasOwn(c.body, 'fingerprint'),
      false,
      'no fingerprint field',
    );

    c.resolve(
      json(201, {
        decision: 'confirmed',
        replay: false,
        round: {
          round: undefined,
          ...ROUND,
          state: 'won',
          version: 4,
        },
        wins: [],
        settlement: {},
        payouts: [],
      }),
    );

    assert.deepEqual(await p, { kind: 'decided' });

    assert.match(
      t.said.at(-1).text,
      /Round 7: the BINGO is confirmed/,
    );

    (await t.take('GET', '/rounds/r_1/claims')).resolve(
      json(200, BOARD()),
    );

    const q = t.actions.decide(
      'r_1',
      7,
      {
        kind: 'reject',
        reason: 'torn card',
      },
      '271828',
    );

    const r = await t.take(
      'POST',
      '/rounds/r_1/win/reject',
    );

    assert.deepEqual(r.body, {
      reason: 'torn card',
      pin: '271828',
    });

    r.resolve(
      json(422, {
        error: 'The detected cartela numbers do not match the candidates.',
        code: 'win_cards_mismatch',
      }),
    );

    assert.deepEqual(await q, { kind: 'refused' });

    assert.doesNotMatch(
      JSON.stringify(t.said),
      /271828|0a1b2c3d/,
      'never the PIN or a fingerprint in a message',
    );
  });
});
