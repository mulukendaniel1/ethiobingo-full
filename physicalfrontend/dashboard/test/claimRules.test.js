
import { describe, test } from 'node:test';
import assert from 'node:assert/strict';

import {
  CARTELA_PROBLEM,
  CLAIMABLE_STATES,
  CLAIM_STATUS_IDS,
  DECISION_TEXT,
  TV_TEXT,
  ballText,
  checkCartelaInput,
  claimChoice,
  claimRefusalMessage,
  duplicateText,
  resultText,
  statusOf,
  checkRejectReason,
  decisionChoice,
  decisionRefusalMessage,
} from '../claimRules.js';

const BACKEND = new URL('../../../physicalbackend/src/', import.meta.url);
const claim = await import(new URL('domain/claim.ts', BACKEND).href);
const { ROUND_STATES } = await import(new URL('domain/roundStateMachine.ts', BACKEND).href);
const { ClaimServiceError } = await import(new URL('services/claimService.ts', BACKEND).href);

const live = (state) => ({ round: { id: 'r_1', state } });

const signedIn = (actions) => ({
  sessionStatus: 'signed_in',
  sessionInfo: { actions },
});

describe('claim rules (W1e)', () => {
  test('the claimable states and every status are the backend lists', () => {
    assert.deepEqual([...CLAIMABLE_STATES], [...claim.CLAIMABLE_STATES]);
    assert.deepEqual([...CLAIM_STATUS_IDS].sort(), [...claim.CLAIM_STATUSES].sort());
  });

  test('every status has words and a tone; pending waits for the main admin; an unknown status is never a win', () => {
    assert.deepEqual(statusOf('pending'), {
      tone: 'warn',
      text: 'Pending: waiting for the main admin',
    });

    assert.deepEqual(statusOf('verified'), {
      tone: 'ok',
      text: 'Verified',
    });

    assert.deepEqual(statusOf('rejected'), {
      tone: 'bad',
      text: 'Rejected',
    });

    for (const s of ['not_won', 'not_sold', 'not_registered']) {
      assert.equal(statusOf(s).tone, 'muted', s);
    }

    for (const bad of [
      'winner',
      '',
      null,
      undefined,
      7,
      '__proto__',
      'toString',
    ]) {
      assert.deepEqual(
        statusOf(bad),
        { tone: 'muted', text: 'Unknown status' },
        String(bad),
      );
    }
  });

  test('duplicates in words; balls with their letter', () => {
    assert.deepEqual(
      [0, 1, 2, -1, 1.5].map(duplicateText),
      [
        '',
        'Duplicate: checked 1 more time',
        'Duplicate: checked 2 more times',
        '',
        '',
      ],
    );

    assert.deepEqual(
      [1, 15, 16, 30, 31, 45, 46, 60, 61, 75].map(ballText),
      [
        'B-1',
        'B-15',
        'I-16',
        'I-30',
        'N-31',
        'N-45',
        'G-46',
        'G-60',
        'O-61',
        'O-75',
      ],
    );
  });

  test('a typed cartela: a number 1 to 400 or a printed code (any case, spaces ignored); anything else is refused here', () => {
    assert.deepEqual(checkCartelaInput(' 7 '), {
      ok: true,
      cartela: 7,
    });

    assert.deepEqual(checkCartelaInput('400'), {
      ok: true,
      cartela: 400,
    });

    assert.deepEqual(checkCartelaInput('pb-007-3'), {
      ok: true,
      cartela: 'PB-007-3',
    });

    for (const empty of ['', '   ', undefined, null, 7]) {
      assert.deepEqual(
        checkCartelaInput(empty),
        { ok: false, code: 'empty' },
        String(empty),
      );
    }

    for (const bad of [
      '0',
      '401',
      '1000',
      '-1',
      '1.5',
      '7a',
      'PB-7-3',
      'XX-007-3',
      '<b>7</b>',
    ]) {
      assert.deepEqual(
        checkCartelaInput(bad),
        { ok: false, code: 'format' },
        bad,
      );
    }

    assert.match(CARTELA_PROBLEM.format, /1 to 400/);
  });

  test('the card: nothing without a session, a live round or claim.check; the form while drawing, paused or win_pending', () => {
    assert.deepEqual(
      claimChoice(
        { sessionStatus: 'signed_out', sessionInfo: null },
        live('drawing'),
      ),
      { kind: 'none' },
    );

    assert.deepEqual(
      claimChoice(signedIn(['claim.check']), null),
      { kind: 'none' },
    );

    assert.deepEqual(
      claimChoice(signedIn(['dashboard.view']), live('drawing')),
      { kind: 'none' },
    );

    for (const state of ROUND_STATES) {
      const want = ['drawing', 'paused', 'win_pending', 'won'].includes(state)
        ? 'check'
        : 'view';

      assert.deepEqual(
        claimChoice(
          signedIn(['dashboard.view', 'claim.check']),
          live(state),
        ),
        { kind: want, roundId: 'r_1' },
        state,
      );
    }
  });

  test('answers in words: a candidate waits for the main admin; a duplicate says nothing new was recorded', () => {
    const c = {
      result: 'candidate',
      cartelaNumber: 7,
      cartelaCode: 'PB-007-3',
      drawCount: 12,
      patterns: ['row1', 'corners'],
    };

    assert.equal(
      resultText(c, false),
      'Cartela 7 (PB-007-3) has a possible BINGO after 12 balls (row1, corners). Waiting for the main admin.',
    );

    assert.match(
      resultText(c, true),
      /Already checked at this draw count: the first answer is shown, nothing new was recorded\.$/,
    );

    assert.equal(
      resultText(
        { ...c, result: 'not_won', drawCount: 1, patterns: [] },
        false,
      ),
      'Cartela 7 (PB-007-3) has not won after 1 ball.',
    );

    assert.match(
      resultText({ ...c, result: 'not_sold' }, false),
      /was not sold/,
    );

    assert.match(
      resultText({ ...c, result: 'not_registered' }, false),
      /not registered/,
    );

    assert.equal(
      resultText({ ...c, result: 'winner' }, false),
      'Cartela 7 (PB-007-3) is a confirmed winner (row1, corners).',
    );
  });

  test('refusals in the backend codes; W2 and the TV in words; no "declare" anywhere', () => {
    for (const code of [
      'round_not_claimable',
      'round_not_found',
      'idempotency_conflict',
      'invalid_input',
    ]) {
      assert.match(
        claimRefusalMessage(new ClaimServiceError(code, 'x')),
        /^Not checked: /,
        code,
      );
    }

    assert.match(
      claimRefusalMessage({ code: 'permission_denied' }),
      /may not check claims/,
    );

    assert.equal(
      claimRefusalMessage(new Error('boom')),
      'Not checked: boom',
    );

    assert.match(
      DECISION_TEXT,
      /^Only the main admin confirms or rejects this BINGO, with the PIN\./,
    );

    assert.match(TV_TEXT, /Checking a possible BINGO/);
    assert.doesNotMatch(DECISION_TEXT + TV_TEXT, /declare/i);
  });

  test('W2: rejection reason validation; 5 to 500 characters, no NUL', () => {
    assert.deepEqual(checkRejectReason('  torn card  '), {
      ok: true,
      reason: 'torn card',
    });

    for (const bad of [
      '',
      'abcd',
      '    abcd   ',
      'x'.repeat(501),
      'abc\u0000def',
      7,
    ]) {
      assert.equal(
        checkRejectReason(bad).ok,
        false,
        String(bad).slice(0, 20),
      );
    }

    assert.equal(checkRejectReason('x'.repeat(500)).ok, true);

    assert.equal(
      checkRejectReason('\u{1F600}'.repeat(5)).ok,
      true,
      'counted in code points',
    );
  });

  test('W2: only win.declare decides, and only a pending win; cartela numbers are offered without fingerprints', () => {
    const board = (state, status) => ({
      round: {
        id: 'r_1',
        roundNumber: 7,
        state,
      },
      detection: {
        status,
        cartelas: [
          { cartelaNumber: 1 },
          { cartelaNumber: 9 },
        ],
      },
    });

    const admin = signedIn([
      'dashboard.view',
      'claim.check',
      'win.declare',
    ]);

    assert.deepEqual(
      decisionChoice(admin, board('win_pending', 'pending')),
      {
        kind: 'offer',
        roundId: 'r_1',
        roundNumber: 7,
        cartelas: [1, 9],
      },
    );

    assert.deepEqual(
      decisionChoice(
        signedIn(['dashboard.view', 'claim.check']),
        board('win_pending', 'pending'),
      ),
      { kind: 'none' },
    );

    assert.deepEqual(
      decisionChoice(admin, board('won', 'verified')),
      { kind: 'none' },
    );

    assert.deepEqual(
      decisionChoice(admin, board('cancelled', 'rejected')),
      { kind: 'none' },
    );

    assert.deepEqual(
      decisionChoice(
        admin,
        {
          round: {
            id: 'r_1',
            roundNumber: 7,
            state: 'drawing',
          },
          detection: null,
        },
      ),
      { kind: 'none' },
    );

    assert.deepEqual(
      decisionChoice(
        { sessionStatus: 'signed_out', sessionInfo: null },
        board('win_pending', 'pending'),
      ),
      { kind: 'none' },
    );

    for (const [code, words] of [
      ['win_cards_mismatch', /detected cartela numbers/],
      ['win_already_decided', /already decided/],
      ['win_not_pending', /no longer waiting/],
      ['pin_rejected', /PIN is wrong/],
      ['main_admin_required', /only the main admin/],
    ]) {
      assert.match(decisionRefusalMessage({ code }), words, code);

      assert.match(
        decisionRefusalMessage({ code }),
        /^Not recorded: /,
        code,
      );
    }

    assert.equal(
      decisionRefusalMessage(new Error('boom')),
      'Not recorded: boom',
    );
  });
});
