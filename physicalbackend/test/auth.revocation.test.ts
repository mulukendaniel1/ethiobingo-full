// Every way an admin session can end, as the real admin API reports it (read from its source),
// and what physicalbackend answers. Messages are constants. Upstream text never comes through.
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { createIdentityHandler } from '../src/routes/identity.ts';
import { assertNoneOf, jsonResp, makeToken, makeUser, makeUserId } from './helpers/authFixtures.ts';
import { req, setup } from './helpers/authSetup.ts';

const ALLOWED_MESSAGES = new Set(['Duplicate session detected', 'Session expired', 'Not authenticated', 'Authentication service unavailable']);

describe('what each admin API answer becomes', () => {
  const events: Array<[string, () => Response, number, string]> = [
    ['same admin logs in elsewhere (session replaced)', () => jsonResp(401, { error: 'Duplicate session detected' }), 401, 'Duplicate session detected'],
    ['password changed or credentials reset (session cleared)', () => jsonResp(401, { error: 'Duplicate session detected' }), 401, 'Duplicate session detected'],
    ['admin revoked by a main admin, or user deleted', () => jsonResp(403, { error: 'Forbidden' }), 401, 'Not authenticated'],
    ['unexpired token + "Invalid token" (a database failure looks like this)', () => jsonResp(401, { error: 'Invalid token' }), 503, 'Authentication service unavailable'],
    ['"Not authenticated" although a header was sent (a proxy stripped it?)', () => jsonResp(401, { error: 'Not authenticated' }), 503, 'Authentication service unavailable'],
    ['a firewall page in place of the admin API', () => new Response('<html>403</html>', { status: 403 }), 503, 'Authentication service unavailable'],
    ['the admin API itself fails', () => jsonResp(500, { error: 'Internal server error' }), 503, 'Authentication service unavailable'],
    ['the admin API is unreachable', () => { throw new TypeError('fetch failed'); }, 503, 'Authentication service unavailable'],
  ];
  for (const [name, reply, status, message] of events) {
    test(`${name} -> ${status} "${message}"`, async () => {
      const { auth } = setup(reply);
      const res = await createIdentityHandler(auth)(req(makeToken()));
      assert.equal(res.status, status);
      assert.deepEqual(await res.json(), { error: message });
    });
  }
  test('a token that has expired by its own exp -> 401 "Session expired" without asking the admin API', async () => {
    const { auth, calls, clock } = setup(() => jsonResp(200, { user: makeUser() }));
    const res = await createIdentityHandler(auth)(req(makeToken({ expMs: clock.t - 1 })));
    assert.equal(res.status, 401);
    assert.deepEqual(await res.json(), { error: 'Session expired' });
    assert.equal(calls.length, 0);
  });
  test('a token that is not a JWT we accept -> 401 "Not authenticated" without asking the admin API', async () => {
    const { auth, calls } = setup(() => jsonResp(200, { user: makeUser() }));
    const res = await createIdentityHandler(auth)(req(makeToken({ alg: 'none' })));
    assert.equal(res.status, 401);
    assert.deepEqual(await res.json(), { error: 'Not authenticated' });
    assert.equal(calls.length, 0);
  });
});

describe('upstream text never reaches the client', () => {
  test('whatever the admin API says, the response message is one of four constants', async () => {
    const marker = `M${makeUserId()}`;
    const replies: Array<() => Response> = [];
    for (const status of [400, 401, 403, 404, 429, 500, 502, 503]) {
      replies.push(() => jsonResp(status, { error: `Duplicate session detected ${marker}` }));
      replies.push(() => jsonResp(status, { error: marker, message: marker, detail: marker }));
      replies.push(() => new Response(marker, { status }));
    }
    replies.push(() => jsonResp(401, { error: 'Duplicate session detected', extra: marker }));
    replies.push(() => jsonResp(403, { error: 'Forbidden', extra: marker }));
    for (const reply of replies) {
      const { auth } = setup(reply);
      const res = await createIdentityHandler(auth)(req(makeToken()));
      const text = await res.text();
      assertNoneOf(text, [marker], 'response body');
      assert.ok(ALLOWED_MESSAGES.has((JSON.parse(text) as { error: string }).error), text);
      assertNoneOf(JSON.stringify([...res.headers.entries()]), [marker], 'response headers');
    }
  });
  test('on success the body has exactly two fields and no extra upstream data', async () => {
    const marker = `M${makeUserId()}`;
    const u = makeUser({ isMainAdmin: true });
    const { auth } = setup(() => jsonResp(200, { user: { ...u, email: `${marker}@example.invalid`, note: marker, token: marker }, debug: marker }));
    const res = await createIdentityHandler(auth)(req(makeToken()));
    assert.equal(res.status, 200);
    const text = await res.text();
    assert.deepEqual(JSON.parse(text), { userId: u.id, isMainAdmin: true });
    assertNoneOf(text, [marker], 'response body');
  });
  test('the duplicate-session message is exactly what the adminportal looks for', async () => {
    const { auth } = setup(() => jsonResp(401, { error: 'Duplicate session detected' }));
    const body = (await (await createIdentityHandler(auth)(req(makeToken()))).json()) as { error: string };
    assert.ok(body.error.toLowerCase().includes('duplicate'), 'client.ts opens its popup when the message contains "duplicate"');
  });
  test('the expired message contains "expired", which the adminportal also looks for', async () => {
    const { auth, clock } = setup(() => jsonResp(200, { user: makeUser() }));
    const body = (await (await createIdentityHandler(auth)(req(makeToken({ expMs: clock.t - 1 })))).json()) as { error: string };
    assert.ok(body.error.toLowerCase().includes('expired'));
  });
  test('"Not authenticated" and the 503 message contain neither word, so they never trigger a popup', () => {
    for (const m of ['Not authenticated', 'Authentication service unavailable']) assert.ok(!/duplicate|expired|another session/i.test(m));
  });
});
