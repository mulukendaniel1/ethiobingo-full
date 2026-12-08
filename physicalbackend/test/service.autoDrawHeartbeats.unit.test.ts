// P5-E unit tests: the in-memory heartbeat store and rate limiter (src/services/autoDrawHeartbeats.ts), AH1-AH16.
// Times are the monotonic times the caller passes in; the store reads no clock. No PostgreSQL, no Redis, no timer.
import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { inspect } from 'node:util';
import { AutoDrawHeartbeats, HEARTBEAT_EVERY_MS, HEARTBEAT_GRACE_MS, HEARTBEAT_MIN_GAP_MS } from '../src/services/autoDrawHeartbeats.ts';

const fp = (n: number) => n.toString(16).padStart(64, '0'); // a token fingerprint (64 hex), never a token
const A = fp(0xa);
const B = fp(0xb);
const expiryOf = (s: AutoDrawHeartbeats, roundId: string) => {
  const n = s.newest(roundId);
  return n === undefined ? undefined : n + HEARTBEAT_GRACE_MS;
};
const armed = (...rounds: string[]) => {
  const s = new AutoDrawHeartbeats();
  for (const r of rounds) s.open(r);
  return s;
};

describe('heartbeat store: constants', () => {
  test('5 s tick, 30 s grace, 1 s per session (pinned)', () => {
    assert.deepEqual([HEARTBEAT_EVERY_MS, HEARTBEAT_GRACE_MS, HEARTBEAT_MIN_GAP_MS], [5000, 30000, 1000]);
  });
});

describe('heartbeat store (P5-E)', () => {
  test('AH1: an accepted heartbeat is stored at the monotonic time given; its age is measured on that clock', () => {
    const s = armed('r-1');
    assert.equal(s.record('r-1', A, 1234.5), 'accepted');
    assert.equal(s.newest('r-1'), 1234.5);
    const now = 1234.5 + 29_999;
    assert.equal(now - s.newest('r-1')!, 29_999, 'the age is now minus the accepted monotonic time');
  });

  test('AH2: per round: a heartbeat for round A never keeps round B healthy', () => {
    const s = armed('r-a', 'r-b');
    assert.equal(s.record('r-a', A, 100), 'accepted');
    assert.equal(s.newest('r-a'), 100);
    assert.equal(s.newest('r-b'), undefined, 'round B has no heartbeat, so it counts as expired');
  });

  test('AH3: the newest of several sessions is the maximum', () => {
    const s = armed('r-1');
    s.record('r-1', A, 5_000);
    s.record('r-1', B, 7_000);
    s.record('r-1', fp(0xc), 6_000);
    assert.equal(s.newest('r-1'), 7_000);
  });

  test('AH4: session A stops, B continues: the expiry follows B; then B stops: expiry = B\'s last + 30 000', () => {
    const s = armed('r-1');
    s.record('r-1', A, 0);
    s.record('r-1', B, 0);
    for (let t = 5_000; t <= 40_000; t += 5_000) {
      s.record('r-1', B, t); // A stopped after 0
      assert.equal(expiryOf(s, 'r-1'), t + HEARTBEAT_GRACE_MS, `B's heartbeat at ${t}`);
    }
    assert.equal(expiryOf(s, 'r-1'), 70_000, 'B stopped at 40 000: expires at 70 000, not at A\'s 30 000');
  });

  test('AH5: the same session again after 999 ms is limited and changes nothing (newest, limiter)', () => {
    const s = armed('r-1');
    assert.equal(s.record('r-1', A, 1_000), 'accepted');
    assert.equal(s.record('r-1', A, 1_999), 'limited');
    assert.equal(s.newest('r-1'), 1_000);
    assert.equal(s.record('r-1', A, 2_000), 'accepted', 'the window still runs from the accepted 1 000, not from the limited 1 999');
  });

  test('AH6: the same session after exactly 1 000 ms is accepted', () => {
    const s = armed('r-1');
    s.record('r-1', A, 0);
    assert.equal(s.record('r-1', A, 1_000), 'accepted');
    assert.equal(s.newest('r-1'), 1_000);
  });

  test('AH7: a refused heartbeat never moves the window: every 100 ms for 5 s is accepted exactly at 0, 1000, 2000, 3000, 4000', () => {
    const s = armed('r-1');
    const accepted: number[] = [];
    for (let t = 0; t < 5_000; t += 100) if (s.record('r-1', A, t) === 'accepted') accepted.push(t);
    assert.deepEqual(accepted, [0, 1_000, 2_000, 3_000, 4_000]);
  });

  test('AH8: session A flooding never limits session B; B\'s accepted times are unaffected', () => {
    const s = armed('r-1');
    const accepted: number[] = [];
    for (let t = 0; t < 5_000; t += 50) {
      s.record('r-1', A, t);
      if (t % 1_000 === 500 && s.record('r-1', B, t) === 'accepted') accepted.push(t);
    }
    assert.deepEqual(accepted, [500, 1_500, 2_500, 3_500, 4_500]);
  });

  test('AH9: two record calls from one session in one synchronous turn: exactly one is accepted', () => {
    const s = armed('r-1');
    const results = [s.record('r-1', A, 10_000), s.record('r-1', A, 10_000)];
    assert.deepEqual(results, ['accepted', 'limited']);
    assert.equal(AutoDrawHeartbeats.prototype.record.constructor.name, 'Function', 'record is a plain synchronous function, not async');
  });

  test('AH10: touch (start or resume) records even within 1 000 ms of an accepted heartbeat and sets newest', () => {
    const s = armed('r-1');
    s.record('r-1', A, 1_000);
    assert.equal(s.touch('r-1', A, 1_200), true);
    assert.equal(s.newest('r-1'), 1_200);
    assert.equal(s.touch('r-1', B, 1_250), true);
    assert.equal(s.newest('r-1'), 1_250);
  });

  test('AH11: record for a round that is not armed is refused and stores nothing', () => {
    const s = armed('r-1');
    assert.equal(s.record('r-9', A, 100), 'not_armed');
    assert.equal(s.newest('r-9'), undefined);
    assert.deepEqual(s.size(), { rounds: 1, sessions: 0, limiter: 0 });
    assert.equal(s.record('r-1', A, 100), 'accepted', 'the refusal did not use up A\'s limit');
    assert.equal(s.touch('r-9', A, 200), false, 'touch does not arm a round either');
    assert.equal(s.isArmed('r-9'), false);
  });

  test('AH12: prune removes only round entries aged >= 30 000 ms and limiter entries aged >= 1 000 ms; a healthy round is unchanged', () => {
    const s = armed('r-1');
    s.record('r-1', A, 0);
    s.record('r-1', B, 10_000);
    const before = expiryOf(s, 'r-1');
    s.prune(29_999);
    assert.equal(s.size().sessions, 2, 'A aged 29 999 ms stays');
    s.prune(30_000);
    assert.equal(s.size().sessions, 1, 'A aged 30 000 ms is removed');
    assert.equal(s.newest('r-1'), 10_000);
    assert.equal(expiryOf(s, 'r-1'), before, 'the healthy round\'s expiry did not move');
    const l = armed('r-2');
    l.record('r-2', A, 5_000);
    l.prune(5_999);
    assert.equal(l.size().limiter, 1);
    l.prune(6_000);
    assert.equal(l.size().limiter, 0);
    assert.equal(l.size().sessions, 1, 'the round entry stays');
    assert.equal(l.isArmed('r-2'), true, 'pruning never disarms');
  });

  test('AH13: clear on disarm: nothing stored, not armed, newest undefined (expired)', () => {
    const s = armed('r-1');
    s.record('r-1', A, 100);
    s.clear('r-1');
    assert.equal(s.newest('r-1'), undefined);
    assert.equal(s.isArmed('r-1'), false);
    assert.equal(s.record('r-1', B, 5_000), 'not_armed', 'a heartbeat after the disarm is not recorded');
  });

  test('AH14: wall-clock jumps of +1 h and -1 h, monotonic clock stable: ages, newest, expiry and the window are unchanged', () => {
    const realNow = Date.now;
    let wall = realNow();
    Date.now = () => wall;
    try {
      const s = armed('r-1');
      s.record('r-1', A, 1_000);
      wall += 3_600_000;
      assert.equal(s.record('r-1', A, 1_500), 'limited', 'the window is monotonic: +1 h of wall time does not open it');
      wall -= 7_200_000;
      assert.equal(s.newest('r-1'), 1_000);
      assert.equal(expiryOf(s, 'r-1'), 31_000);
      assert.equal(s.record('r-1', A, 2_000), 'accepted', 'and -1 h does not close it');
      assert.equal(expiryOf(s, 'r-1'), 32_000);
    } finally {
      Date.now = realNow;
    }
    assert.ok(!/Date\.now|new Date|performance/.test(readFileSync(new URL('../src/services/autoDrawHeartbeats.ts', import.meta.url), 'utf8').replace(/\/\/.*$/gm, '')), 'the store reads no clock');
  });

  test('AH15: memory bounded: entries = sessions accepted within the grace', () => {
    const s = armed('r-1');
    for (let i = 0; i < 50; i += 1) s.record('r-1', fp(i + 1), i * 1_000); // 50 sessions, one per second
    s.prune(49_000);
    assert.deepEqual(s.size(), { rounds: 1, sessions: 30, limiter: 1 }, 'the 30 sessions of the last 30 s; one limiter entry within the last second');
  });

  test('AH16: only the fingerprint is stored, never a token; no database access', () => {
    const s = armed('r-1');
    assert.throws(() => s.record('r-1', 'Bearer eyJhbGciOiJIUzI1NiJ9.payload.sig', 1), TypeError);
    assert.throws(() => s.record('r-1', A.toUpperCase(), 1), TypeError);
    s.record('r-1', A, 1);
    assert.ok(!inspect(s, { showHidden: true, depth: 5 }).includes('eyJ'));
    const src = readFileSync(new URL('../src/services/autoDrawHeartbeats.ts', import.meta.url), 'utf8');
    assert.deepEqual([...src.matchAll(/^import .*$/gm)], [], 'no import at all: no database, Redis or audit');
  });
});
