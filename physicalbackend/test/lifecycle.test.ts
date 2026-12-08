import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { createLifecycle, type Logger } from '../src/lifecycle.ts';

function setup(timeoutMs = 5000) {
  const events: string[] = [];
  const exits: number[] = [];
  const logs: string[] = [];
  const logger: Logger = {
    info: (m, f) => logs.push(`info ${m} ${JSON.stringify(f ?? {})}`),
    error: (m, f) => logs.push(`error ${m} ${JSON.stringify(f ?? {})}`),
  };
  const lc = createLifecycle({ exit: (c) => exits.push(c), timeoutMs, logger });
  return { lc, events, exits, logs };
}

describe('lifecycle: shutdown', () => {
  test('stops in reverse order of start (last started, first stopped) and exits 0', async () => {
    const { lc, events, exits } = setup();
    lc.add('postgres', async () => void events.push('postgres'));
    lc.add('redis', async () => void events.push('redis'));
    lc.add('http', async () => void events.push('http'));
    await lc.shutdown('SIGTERM');
    assert.deepEqual(events, ['http', 'redis', 'postgres']);
    assert.deepEqual(exits, [0]);
  });
  test('a failing step is logged, the remaining steps still run, and the exit code is 1', async () => {
    const { lc, events, exits, logs } = setup();
    lc.add('postgres', async () => void events.push('postgres'));
    lc.add('redis', async () => {
      throw new Error('quit failed');
    });
    lc.add('http', async () => void events.push('http'));
    await lc.shutdown('SIGTERM');
    assert.deepEqual(events, ['http', 'postgres']);
    assert.deepEqual(exits, [1]);
    assert.ok(logs.some((l) => l.includes('stop step failed') && l.includes('redis')));
  });
  test('repeated signals run the steps only once', async () => {
    const { lc, events, exits } = setup();
    lc.add('a', async () => void events.push('a'));
    await Promise.all([lc.shutdown('SIGINT'), lc.shutdown('SIGTERM'), lc.shutdown('SIGTERM')]);
    await lc.shutdown('again');
    assert.deepEqual(events, ['a']);
    assert.deepEqual(exits, [0]);
  });
  test('a start-up failure with nothing started exits with the requested code', async () => {
    const { lc, exits } = setup();
    await lc.shutdown('startup failed', 1);
    assert.deepEqual(exits, [1]);
  });
  test('a requested failure code is kept even when every step succeeds', async () => {
    const { lc, exits } = setup();
    lc.add('a', async () => undefined);
    await lc.shutdown('startup failed', 1);
    assert.deepEqual(exits, [1]);
  });
  test('a step that never finishes cannot hold the process: exit(1) is forced after the timeout', async () => {
    const { lc, exits, logs } = setup(30);
    lc.add('stuck', () => new Promise<void>(() => undefined));
    void lc.shutdown('SIGTERM');
    await new Promise((r) => setTimeout(r, 120));
    assert.deepEqual(exits, [1]);
    assert.ok(logs.some((l) => l.includes('timed out')));
  });
  test('registering a step after shutdown has begun is refused', async () => {
    const { lc } = setup();
    lc.add('a', async () => undefined);
    const p = lc.shutdown('SIGTERM');
    assert.throws(() => lc.add('late', async () => undefined), /during shutdown/);
    await p;
  });
  test('error text from a step is logged by message only', async () => {
    const { lc, logs } = setup();
    lc.add('db', async () => {
      throw new Error('connect failed');
    });
    await lc.shutdown('x');
    assert.ok(logs.some((l) => l.includes('connect failed')));
  });
});
