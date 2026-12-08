// B3b corrections: the LOCK ORDER of src/services/accountSessionService.ts, checked in the source. The behaviour (no deadlock, the
// races closed) is checked on PostgreSQL by test/pg.sessionSuspension.test.ts.
//   1 session fence locks  2 account row  3 allowlist row  4 gate  5 subscription row  6 domain rows  7 session rows  8 audit lock
import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const read = (rel: string) => readFileSync(fileURLToPath(new URL(`../src/${rel}`, import.meta.url)), 'utf8')
  .replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');

// The body of `async name(` in `text` (to the next line holding only "  }").
function method(text: string, name: string): string {
  const start = text.indexOf(`async ${name}(`);
  assert.ok(start >= 0, `async ${name}( not found`);
  const end = text.indexOf('\n  }\n', start);
  return text.slice(start, end < 0 ? undefined : end);
}

function inOrder(body: string, steps: readonly string[], where: string): void {
  let at = -1;
  for (const s of steps) {
    const i = body.indexOf(s, at + 1);
    assert.ok(i > at, `${where}: "${s}" must come after "${steps[steps.indexOf(s) - 1] ?? '(start)'}"`);
    at = i;
  }
}

describe('B3b lock order (source)', () => {
  const service = read('services/accountSessionService.ts');
  const subs = read('services/subscriptionService.ts');
  const ops = read('services/operatorService.ts');
  const repo = read('db/accountRepository.ts');

  test('the order is written down once, in the account session service', () => {
    const raw = readFileSync(fileURLToPath(new URL('../src/services/accountSessionService.ts', import.meta.url)), 'utf8');
    assert.match(raw, /LOCK ORDER \(B3b corrections/);
    for (const step of ['1. session fence locks', '2. physical_operator_accounts row', '3. physical_operators row', '4. physical_subscription_config',
      '5. physical_operator_subscriptions row', '6. other domain rows', '7. physical_account_sessions rows', '8. the audit lock']) {
      assert.ok(raw.includes(step), step);
    }
  });

  test('sign-in: fence and account, then allowlist and subscription FOR SHARE, then the session rows; retried on a fence change', () => {
    inOrder(method(service, 'login'), ['beginIp(', 'begin(name)', 'retryOnFenceChange(', 'fenceAccountSession(', 'assertMayAct(', 'endFencedSession(', '#openSession('], 'login');
    inOrder(service, ['FROM physical_operators WHERE user_id = $1 AND removed_at IS NULL FOR SHARE', 'FROM physical_operator_subscriptions WHERE user_id = $1 FOR SHARE'], 'assertMayAct');
  });

  test('suspension and reinstatement: fence and account before the subscription row, the session ended before the audit record', () => {
    for (const name of ['suspend', 'reinstate']) {
      inOrder(method(subs, name), ['retryOnFenceChange(', 'fenceAccountSession(', '#subscriptionOf(', `repo.${name}(`, "endFencedAccountSession(tx, fenced, actorId, 'suspended'", 'tx.audit.append('], name);
    }
  });

  test('removal: fence and account before the allowlist row, the session ended before the audit record', () => {
    inOrder(method(ops, 'remove'), ['retryOnFenceChange(', 'fenceAccountSession(', '.remove(userId, actorId)', "endFencedAccountSession(tx, fenced, actorId, 'disabled')", 'tx.audit.append('], 'remove');
  });

  test('the fence helper takes the fence before the account row; nothing takes a fence lock after locking a session row', () => {
    inOrder(service.slice(service.indexOf('export async function fenceAccountSession(')), ['fenceOpenSession(', 'accountById(userId, { lock: true })'], 'fenceAccountSession');
    const fenceUses = [...repo.matchAll(/FENCE_LOCK_EXCLUSIVE, /g)].length;
    assert.equal(fenceUses, 1, 'one exclusive fence call in the account repository');
    const fence = method(repo, 'fenceOpenSession');
    assert.ok(fence.includes('FENCE_LOCK_EXCLUSIVE') && !/FOR UPDATE|FOR SHARE/.test(fence), 'the session is read without a row lock before its fence');
    assert.ok(!/endOpenSessionsFenced|endSessionsOnDisable/.test(service + subs + ops + repo), 'the old row-then-fence helpers are gone');
    assert.ok(!/FENCE_LOCK|pg_advisory/.test(method(repo, 'endFencedSession')), 'ending a session never fences');
  });

  test('logout and password change take only their own fence, exclusively, at the start', () => {
    assert.match(method(service, 'logoutToken'), /this\.#uow\.runExclusive\(/);
    assert.match(method(service, 'changePassword'), /this\.#uow\.runExclusive\(/);
    assert.ok(!/fenceAccountSession|fenceOpenSession/.test(method(service, 'logoutToken') + method(service, 'changePassword')));
  });
});

describe('B3b fence-change retry', () => {
  test('a changed fence runs the transaction again, at most 3 times, then answers 503 database_busy; other errors are not retried', async () => {
    const { retryOnFenceChange, SessionFenceChangedError, SESSION_FENCE_TRIES } = await import('../src/services/accountSessionService.ts');
    const { errorResponse } = await import('../src/http/errors.ts');
    assert.equal(SESSION_FENCE_TRIES, 3);
    let runs = 0;
    assert.equal(await retryOnFenceChange(async () => (++runs < 3 ? Promise.reject(new SessionFenceChangedError()) : 'done')), 'done');
    assert.equal(runs, 3);
    runs = 0;
    const err = await retryOnFenceChange(async () => { runs += 1; throw new SessionFenceChangedError(); }).catch((e: unknown) => e);
    assert.ok(err instanceof SessionFenceChangedError);
    assert.equal(runs, 3);
    const res = errorResponse(err, { error() {} });
    assert.deepEqual([res.status, (await res.json() as { code: string }).code, res.headers.get('retry-after')], [503, 'database_busy', '1']);
    runs = 0;
    await assert.rejects(retryOnFenceChange(async () => { runs += 1; throw new Error('other'); }), /other/);
    assert.equal(runs, 1);
  });
});
