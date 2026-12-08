// B3 step 4: src/lib/sessionContext.ts. No database.
//   - run(fp, fn) gives fn (and everything it starts) the context; current() is undefined outside it;
//   - L2: nested with the same fingerprint reuses the context; with a different one it is refused and fn never runs (G5);
//   - L3: concurrent runs over several tokens with random awaits each see only their own fingerprint;
//   - L4: after fn returns, throws or rejects, the caller, later timers and the next run see no context;
//   - only a well-formed fingerprint is accepted, and the context holds nothing else.
import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash, randomBytes } from 'node:crypto';
import { SessionContextConflictError, SessionContextError, current, run } from '../src/lib/sessionContext.ts';

const fp = () => createHash('sha256').update(randomBytes(16)).digest('hex');
const tick = (ms = Math.floor(Math.random() * 4)) => new Promise((r) => setTimeout(r, ms));

describe('session context', () => {
  test('current() is undefined outside run; inside, it holds exactly the fingerprint, frozen', async () => {
    assert.equal(current(), undefined);
    const t = fp();
    const seen = await run(t, async () => {
      await tick(2);
      return current();
    });
    assert.deepEqual(seen, { fp: t });
    assert.deepEqual(Object.keys(seen ?? {}), ['fp']);
    assert.ok(Object.isFrozen(seen));
    assert.equal(current(), undefined);
  });

  test('a value that is not a fingerprint is refused and fn never runs', () => {
    let ran = false;
    for (const bad of ['', 'abc', fp().toUpperCase(), fp() + '0', `Bearer ${fp()}`, null, undefined, 7]) {
      assert.throws(() => run(bad as string, () => (ran = true)), SessionContextError);
    }
    assert.equal(ran, false);
    assert.equal(current(), undefined);
  });

  test('L2: nested with the same fingerprint reuses the context; with another it is refused and fn never runs', async () => {
    const a = fp();
    const b = fp();
    await run(a, async () => {
      const outer = current();
      await run(a, async () => {
        assert.equal(current(), outer, 'the same context object');
      });
      let ran = false;
      assert.throws(() => run(b, () => (ran = true)), SessionContextConflictError);
      assert.equal(ran, false);
      assert.equal(current(), outer, 'the outer context is untouched by the refused nested run');
    });
    assert.equal(current(), undefined);
  });

  test('L3: 50 interleaved runs over 5 tokens with random awaits each see only their own fingerprint', async () => {
    const tokens = Array.from({ length: 5 }, fp);
    const wrong: string[] = [];
    await Promise.all(Array.from({ length: 50 }, (_, i) => {
      const t = tokens[i % 5]!;
      return run(t, async () => {
        for (let k = 0; k < 5; k++) {
          await tick();
          if (current()?.fp !== t) wrong.push(`${i}:${k}`);
          await Promise.resolve();
          await new Promise<void>((r) => setImmediate(r));
          if (current()?.fp !== t) wrong.push(`${i}:${k}b`);
        }
      });
    }));
    assert.deepEqual(wrong, []);
    assert.equal(current(), undefined);
  });

  test('L4: after fn returns, throws or rejects, nothing outside keeps the context: caller, later timers, the next run', async () => {
    const t = fp();
    const later: Array<Promise<unknown>> = [];
    const runs: Array<() => unknown> = [
      () => run(t, () => 'ok'),
      () => run(t, async () => 'ok'),
      () => { try { run(t, () => { throw new Error('sync throw'); }); } catch { /* expected */ } },
      () => run(t, async () => { await tick(1); throw new Error('async reject'); }).catch(() => undefined),
    ];
    for (const r of runs) {
      await r();
      assert.equal(current(), undefined, 'the caller');
      later.push(new Promise((res) => setTimeout(() => res(current()), 5)));
      later.push(new Promise((res) => setImmediate(() => res(current()))));
    }
    for (const v of await Promise.all(later)) assert.equal(v, undefined, 'a timer started by the caller after the run');
    const other = fp();
    assert.equal(await run(other, async () => current()?.fp), other, 'the next run sees only its own token');
  });

  test('work started inside a run keeps that run\'s context; work started before it never gets one', async () => {
    const t = fp();
    let resolveBefore!: (v: unknown) => void;
    const before = new Promise((r) => (resolveBefore = r)).then(() => current());
    let inner: Promise<unknown> = Promise.resolve();
    await run(t, async () => {
      inner = new Promise((r) => setTimeout(() => r(current()?.fp), 10));
      resolveBefore(null); // resolved inside the run, but the continuation was attached outside it
    });
    assert.equal(await inner, t, 'a timer the handler itself started still belongs to that request');
    assert.equal(await before, undefined);
  });
});
