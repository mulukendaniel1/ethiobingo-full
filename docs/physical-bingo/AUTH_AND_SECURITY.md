# Authentication verification and security notes

Source: the uploaded `ethio-bingo-full.zip`, read directly. No values of secrets are reproduced here.

## What /api/admin/me and adminAuth really do
Mount: `app.use('/api/admin', adminRouter)` in botbackend/src/index.ts.

adminAuth (botbackend/src/middleware/adminAuth.ts):
1. Token source: `Authorization: Bearer <jwt>`, or the `?token=` query string.
2. `jwt.verify(token, JWT_SECRET)`, payload `{ id, sessionId }`.
3. Loads the user from the production Mongo `User` collection by `id`.
4. No user, or `isAdmin` false: 403 `{ error: 'Forbidden' }`.
5. `user.sessionId` missing or different from the token: 401 `{ error: 'Duplicate session detected' }`.
6. No token: 401 `{ error: 'Not authenticated' }`.
7. ANY exception (bad signature, expired token, database failure): 401 `{ error: 'Invalid token' }`.

GET /api/admin/me (getCurrentUser) returns:
`{ user: { id, email, username, firstName, isMainAdmin, telegramId } }`
`isMainAdmin` is true when the email is in a hardcoded list. There is no role system. `isAdmin` is a boolean.

Consequences for physicalbackend (Phase 3):
- Verifying the JWT locally is not enough, because revocation lives in `User.sessionId` in the production database. Introspection through /me is the only method that respects it without touching that database.
- A botbackend outage and an invalid token both look like 401 in some cases. physicalbackend must treat network errors and 5xx as "service unavailable" (fail closed), and treat 401 and 403 as "not authenticated".
- Send the token only in the Authorization header. Never in a URL.
- /me returns an email and a Telegram id. physicalbackend stores only the user id and the isMainAdmin flag, never the email or Telegram id.
- Each admin login rotates `sessionId`. Logging in on a second device ends the first session. This is existing behavior. The TV never uses an admin token (it uses a read-only display token), so it is unaffected.
- No rate limit exists on /me. Cache introspection results for 30 seconds under a `physical:` key. Money and settings actions bypass the cache.

## POST /api/admin/settings/verify-password (password verification)
- Runs behind adminAuth. Body `{ password }`.
- Compares it with ONE shared bcrypt hash stored in SystemSettings under `settings_access_password`.
- Responses: 400 `Password required`, 500 `Settings access password not configured`, 403 `Invalid password`, 200 `{ success: true }`.
- It is NOT the logged-in operator's own password. Every admin shares the same value, so it proves nothing about who is acting.
- It has no rate limit. Only /login is rate limited (5 per 15 minutes).
- /login cannot serve as re-authentication either: a successful login rotates `sessionId` and ends the operator's current session.

Decision for review (D12), recommended:
Do not call verify-password from physicalbackend. Use a per-operator PIN stored in physical_settings as a scrypt hash, set by the operator on first use and resettable by a main admin. Check it with a Redis attempt counter (`physical:reauth:<userId>`: 5 attempts, then a 15 minute lock). Required for voids, refunds, cancellations, payout confirmation and settings changes. Every check, success or failure, is audited. This keeps passwords out of cross-service calls, gives per-person attribution, adds the missing rate limit, and creates no new dependency on the online database.
Fallback if you prefer the shared password: forward it server-to-server, never log it, and add our own attempt limit in front.

## Credential scan of the uploaded source
Files read: 294 source files (audio omitted). Method: pattern search for credentials in code, config and JSON, then classification without printing values.

| Finding | Location | Assessment |
|---|---|---|
| test-tokens.json | bingogame/apps/bingo-game-engine/ | 0 bytes in this ZIP. Not listed in .gitignore or .dockerignore, and the engine Dockerfile copies the whole folder. A future non-empty file would be committed and shipped in the production image. |
| generate-test-tokens.js, line 7 | same folder | assigns a short placeholder string to the signing secret variable. Not a real secret. Risky habit: a developer may paste the real secret there. |
| test/setup.ts, lines 10 and 11 | engine | short test-only values for two environment variables. Not production values. |
| Documentation.tsx, lines 335, 336, 367, 368 | adminportal/src/pages | MongoDB and Redis URLs containing credential-shaped text (9-character userinfo with placeholder words). Probably documentation examples. Open these lines yourself to confirm. Rotate the credentials if they are real. |
| JWT-shaped strings | whole repo | none |
| .env files | whole repo | none in the ZIP. botbackend, bingogame and adminportal .gitignore files exist. |

Not in the ZIP, so unreviewed: docker-compose files, real .env files, the host-level reverse proxy configuration, CI.

## Existing online-game risks (reported only, nothing was changed)
1. Engine `POST /admin/game/pause-broadcast` has no authentication in its code. Confirm port 4000 and that path are not reachable from the internet.
2. adminAuth accepts the token from the query string, so tokens appear in access logs.
3. The engine verifies player JWTs with the same environment variable name as botbackend's admin JWTs. The payload shapes differ (`uid` against `id`), and the engine then needs a Redis session, but the two token types share a signing secret if the values match.
4. BackupService dumps every collection of botbackend's default database to files. Physical data lives in a separate database and is not covered. See BACKUP.md.
5. The online engine contains sequence-override and bot features. The physical service includes none of that, and a test blocks imports from online code.
6. botbackend/bunfig.test.toml preloads `./tests/setup.ts`, which is missing, and there are no test files. The existing `bun test` cannot run.

## Controls built in Phase 2 (all covered by tests)
- Startup refuses to run when any online-game environment variable is present.
- The database name must start with `physical`. The URI path database name must too.
- Every Redis key must start with `physical:`. Only one wrapper reaches Redis. Every key has a TTL.
- No imports from online packages, apps or wallet code (source scan test).
- `process.env` is read in one file. `console` is used in one file. Everything logged passes through redaction.
- Audit records are hash-chained with a secret, redacted before storage, and tamper-checked.

## Phase 3 and 3.1: admin authentication (implemented)

Status: code and tests exist. It has NOT been tested against a live admin API, and nothing has been deployed. The tests use mocked responses and a local HTTP server that imitates the contract read from the botbackend source.

### What botbackend really does (read from its source, not run)
These facts shape every decision below.
1. **Logout does nothing.** `router.post('/logout')` is registered before `router.use(adminAuth)`. The handler clears the session only when `req.user` exists, and only adminAuth sets it, so `req.user` is always undefined there. A logged-out token stays valid until it expires (1 day) or the same admin logs in again. The adminportal logout calls it, ignores the result and deletes the token from the browser only.
2. **Banning an admin does not revoke access.** adminAuth never checks `isBanned`.
3. **401 "Invalid token" is a catch-all.** adminAuth returns it for a bad signature, an expired token, a malformed id AND any exception thrown by the database lookup. By itself it does not prove the token is bad.
4. `GET /me` has no rate limit (only `/login` does) and costs one production database read per call.
5. The adminportal treats ANY 401 as a lost session: a message containing "duplicate" opens its duplicate-session popup, one containing "expired" opens its expired popup, and anything else logs the operator out of the whole portal.

### How each session event looks from here
| Event in botbackend | Admin API answer | Normal request | Fresh request |
|---|---|---|---|
| Same admin logs in elsewhere | 401 "Duplicate session detected" | still allowed for up to 30 s | refused at once |
| Password changed or credentials reset | session cleared, same 401 | same | same |
| Admin revoked, or user deleted | 403 "Forbidden" | up to 30 s | refused at once |
| Logout in the adminportal | nothing happens | stays valid up to 24 h | stays valid |
| `POST /logout` on physicalbackend (B3) | not asked again | 401 at once, no admin API call | 401 at once |
| Admin banned | nothing happens | stays valid | stays valid |
| Token expires (1 day) | 401 "Invalid token" | refused locally by the token's own exp | refused locally |
| Database failure at botbackend | 401 "Invalid token" if fast, timeout if slow | cached yes up to 30 s | 503 |

### Flow
1. Read `Authorization: Bearer <jwt>`. Nothing else is read: not the URL, not the query string, not cookies. A source-scan test enforces it.
2. Decode the token locally WITHOUT checking its signature (`jwtClaims.ts`). This can only make the service stricter: a token that is not an HS256/384/512 JWT, or whose `exp` has passed, is refused with 401 and no network call. The claims never grant anything.
   - B3: next, look the token's fingerprint up in `physical_session_revocations`, before the cache, the shared lookup and the admin API. Revoked: 401. The lookup failing: 503. See "B3: server-side logout and session revocation".
3. Unless the caller asked for a fresh check, read the cache (see below).
4. On a miss, call `GET <PHYSICAL_ADMIN_API_URL>/me` with the token only in the Authorization header. The URL is fixed from configuration. Redirects are never followed. The default timeout is 3 s and covers reading the body.
5. Keep only `id` and `isMainAdmin`. Email, Telegram id and names are dropped on receipt.

### Decisions table (fail closed)
| Situation | Result | HTTP |
|---|---|---|
| no header, malformed header, not a JWT we accept | unauthenticated | 401 "Not authenticated" |
| the token's own `exp` has passed | unauthenticated (expired) | 401 "Session expired" |
| admin API: 401 with exactly "Duplicate session detected" | confirmed rejection | 401 "Duplicate session detected" |
| admin API: 403 with exactly "Forbidden" | confirmed rejection | 401 "Not authenticated" |
| admin API: 401 "Invalid token" on an UNEXPIRED token | ambiguous | 503 |
| any other 401 or 403 (proxy page, reworded text, "Not authenticated") | ambiguous | 503 |
| timeout, network error, redirect, 5xx, other status, malformed or oversized body | unavailable | 503 |
| more than 20 simultaneous admin API checks | unavailable | 503 |
| 200 with a valid `user.id` and boolean `isMainAdmin` | authenticated | handler runs |
| B3: the token's fingerprint is in `physical_session_revocations` (checked before the cache) | unauthenticated (revoked) | 401 "Not authenticated" |
| B3: the revocation lookup fails | unavailable | 503 |
The messages are constants written in `guard.ts`. Text from the admin API is never returned. If the admin API rewords one of its messages, replies become "ambiguous" and fail closed.

### Cache (three kinds of entry per token fingerprint)
- Positive `physical:auth:<sha256>`: `{"v":1,"id":...,"m":...}`. TTL is the smaller of 30 s and the token's remaining life. A token with less than 1 s left, or with no `exp` claim, is never cached. A token that has expired is refused before the cache is read, so an expired token is never served from cache.
- Negative `physical:authneg:<sha256>`: `{"v":1,"c":"duplicate_session"|"forbidden"}`, 5 s by default (0 disables, 10 s maximum). Only CONFIRMED rejections are stored. Ambiguous replies, including "Invalid token", are never cached. It stops a flood of one superseded token from reaching botbackend.
- Tombstone `physical:authtomb:<sha256>`: never served. It lets a late success notice a rejection (next section). Its TTL is at least the admin API timeout plus 2 s.
- The raw token is never stored. Fresh checks never read any entry.
- A rejection wins if a positive and a negative entry both exist.

### The race fix
A slow normal check could finish after a fresh check had seen the rejection and write a valid cache entry again. Now a rejection (a) deletes the positive entry, (b) writes the tombstone and negative entry, and (c) records an in-process sequence number. A success is cached only if no rejection was recorded after it started. After writing, it also reads the tombstone and removes its own entry if one exists, which covers a rejection recorded by another process. Every interleaving ends without a positive entry (tested, including two processes sharing one Redis).

### Redis never hangs a request
Every Redis command made by the auth code has a timeout (default 250 ms). A timeout or error counts as a cache miss. When the first read fails, no further Redis work is added to that request. A write that times out is followed by a delete. Redis runs commands in order on one connection, so that delete runs after the stalled write and removes it.

### Sensitive actions
`guardRequest(auth, request, { fresh: true })` skips every cache read. `{ mainAdminOnly: true }` implies fresh and returns 403 to a normal admin. Voids, refunds, cancellations, payouts, settings changes, PIN resets and allowlist edits must use one of them. No route lets a client request a fresh check.

### Rule for every later phase: 401 versus 403
A 401 from this service makes the adminportal log the operator out of the WHOLE portal. Therefore 401 is reserved for real session failures. Authorization failures (not on the allowlist, PIN locked, not a main admin) must be 403, never 401.

### Settings
| Variable | Default | Range |
|---|---|---|
| PHYSICAL_AUTH_TIMEOUT_MS | 3000 | 500 to 10000 |
| PHYSICAL_AUTH_CACHE_TTL_MS | 30000 | 0 to 30000 |
| PHYSICAL_AUTH_NEGATIVE_CACHE_TTL_MS | 5000 | 0 to 10000 |
| PHYSICAL_AUTH_REDIS_TIMEOUT_MS | 250 | 50 to 2000 |

### Remaining security limitations
1. A cached "yes" survives up to 30 seconds after a session is replaced or an admin is revoked. Fresh checks and main-admin routes see it at once.
2. **Online logout and bans do not revoke anything** (see above). Physical access control must not rely on either. Physicalbackend has its own controls: the operator allowlist (checked on every request, never cached) and, since B3, a server-side revocation list (`POST /logout`, see the B3 section). Until the dashboard calls `POST /logout` (separate approval), a token logged out only in the adminportal keeps working here for up to 24 hours.
3. Authentication is not authorization. This service proves "this is an admin of the online system", not "this person may run physical bingo". No Phase 4 route may rely on authentication alone.
4. A fast database failure at botbackend is answered "Invalid token" for every operator. On an unexpired token that is now a 503, so operators are not logged out, but nobody can authenticate until it recovers, except from cache for up to 30 s.
5. Rejected-but-unconfirmed tokens (unknown 401 text, "Invalid token" on an unexpired token) are not cached, so a flood of well-formed junk that decodes as a valid-looking HS256 JWT with a future `exp` still reaches botbackend, one database read per request. The cap of 20 concurrent checks protects botbackend and turns an overload into 503 for real operators. Rate limit per IP in front of this service.
6. The local claim checks need clocks that are in sync (NTP). A fast clock here refuses tokens slightly early. A slow clock serves a cached yes slightly late, by at most the skew.
7. Anyone able to write `physical:auth*` keys in Redis can forge a cached identity (including `isMainAdmin`) for 30 seconds, or plant rejections. Use a Redis ACL user limited to `physical:*`.
8. Plain http to the admin API is allowed on private hosts, and the token crosses that link unencrypted.
9. The admin API contract was read from source. If `/me` changes shape or wording, authentication stops with 503 rather than guessing.
10. Counters and the shared-lookup table are per process. The tombstone covers the cache race across processes, but the concurrency cap is per process.
11. `src/app.ts` and `src/index.ts` need Elysia, ioredis and mongoose and have not been compiled or run. Not yet verified: that Elysia merges its CORS headers into the raw `Response` that `/auth/me` returns (test before the adminportal calls this service), and that `listen(port)` should be bound to 127.0.0.1 behind the proxy.
12. The adminportal keeps its token in localStorage and physical pages share it. Cross-site scripting in any portal page exposes it. Fresh checks plus the PIN limit the damage to money actions.

### Manual review still required
Use a CONTROLLED copy of botbackend with a test database, never production.
1. A valid token returns 200 from `/auth/me`. Redis then holds one `physical:auth:` key with a TTL of at most 30 s and a value containing only `v`, `id` and `m`.
2. Log in again as the same admin in another browser. The OLD token still returns 200 on a normal request for up to 30 s. A fresh or main-admin request returns 401 "Duplicate session detected", after which a normal request also returns 401 within 5 s.
3. Revoke the admin with the main-admin function. The old token gets 401 "Not authenticated" on a fresh request.
4. Call botbackend logout, then use the same token. It still works. This documents the existing behavior.
5. Use a test token with `exp` 60 s ahead. After it passes, requests get 401 "Session expired" and botbackend's access log shows no call for them.
6. Stop botbackend: 503. Stop only its MongoDB: 503, not 401.
7. Set a wrong `PHYSICAL_ADMIN_API_URL`: 503.
8. On a TEST Redis only, run `DEBUG SLEEP 3`. Requests must still answer within about the Redis timeout plus the admin API time.
9. Confirm the proxy rate limit, the Redis ACL, and https or a private network for the admin API link.

## B3: server-side logout and session revocation (implemented)

Status: code and tests exist (B3 steps 2 to 7). It has NOT been run against a live admin API, a browser or a deployed database, and nothing has been deployed. The online logout still revokes nothing (see "What botbackend really does"), so physicalbackend keeps its own list of revoked sessions and checks it itself.

### Logout: `POST /logout`
The caller ends its own session on this server. The token is read from the `Authorization` header only, and the request body is never read. Authentication is required, and only authentication: no allowlist role, no permission and no PIN. So an operator who was removed from the allowlist can still end their own session.

| Situation | Response | Written |
|---|---|---|
| Authenticated (the normal check: revocation lookup, then the cache or the admin API) | 204, no body | One transaction: the exclusive session fence, a re-check, one row in `physical_session_revocations`, a bounded prune, one `session.revoked` audit record. Then the cached identity of that token is dropped (best effort). |
| Already revoked (seen by the lookup, by the fence, or by the re-check inside the transaction) | 204 | Nothing. A second transaction rolls back with no audit record. |
| No header, malformed header, not an accepted JWT, expired | 401 | Nothing. No admin API call, no database write. |
| The admin API confirms a rejection (duplicate session, forbidden) | 401 | Nothing |
| An ambiguous admin API answer, for example a forged JWT-shaped token with a future `exp` | 503 | Nothing |
| The revocation lookup or the database is unavailable | 503 | Nothing. The client should retry. |
| The fence is still held by a write of the same token after the 5 s `lock_timeout` | 503 `database_busy` | Nothing is revoked. A retry after that write ends returns 204. |

- **What is stored.** `token_fp` is the SHA-256 of the token (`tokenFingerprint` in `src/auth/bearer.ts`), never the token. `user_id` comes from the authenticated identity, never from a token claim. `expires_at` is the token's own `exp`.
- **The audit record.** `session.revoked`, with the user as actor and an empty payload. It never holds the token or its fingerprint. Migration 0007 refuses at COMMIT a row without its audit record from the same transaction.
- **Scope.** Only the token that was sent is revoked. The same person's other sessions keep working. The online session is not ended: the token still works against the online system until it expires or is replaced. Logout here protects physical bingo only.
- **The row can never be undone early.** An UPDATE, a TRUNCATE, or a DELETE before `expires_at` plus one hour is refused by the database.

### Where the revocation is checked
1. **Every authenticated request.** The lookup runs after the header, decode and `exp` checks and before the identity cache, the shared in-flight lookup and the admin API. That covers ordinary, fresh, main-admin and merged requests, `/session`, `/auth/me`, every write, stream connects and every stream re-check. It is one primary-key lookup on the full fingerprint.
   - Only an exact "no row" counts as "not revoked".
   - A revoked token gets 401 "Not authenticated", the existing generic message. The reason is internal.
   - Any lookup failure gets 503, and the cache is not consulted afterwards, so a cached "yes" can never bypass the lookup.
   - Nothing caches "not revoked". A revocation committed during an outage is honoured on the first request after recovery.
2. **Every HTTP write, again, inside its own transaction: the session fence** (next section).

### Write fences
- **Shared fence on every HTTP write.**
  - Every non-GET route runs its handler inside `withSession` (`src/http/logoutRoutes.ts`), which binds the request's token fingerprint to the request (AsyncLocalStorage, `src/lib/sessionContext.ts`).
  - The HTTP unit of work (`requireSession: true`) refuses a write without that context.
  - Right after `BEGIN`, before any business statement, a write takes `pg_advisory_xact_lock_shared` on the session key. Then, as a separate statement, it looks the full fingerprint up.
  - Revoked: rollback, nothing written, 401.
  - The lock is held until COMMIT or ROLLBACK.
- **Exclusive fence on logout.**
  - Logout takes `pg_advisory_xact_lock` on the same key, and only that one: never shared first, so two logouts of one token cannot deadlock on an upgrade.
  - It is granted only when every in-flight write holding that key has committed or rolled back.
  - Writes that arrive while it waits queue behind it.
- **The key.** The first 16 hexadecimal characters of the fingerprint, read as a signed 64-bit integer in SQL. It is a single-bigint key, a key space separate from the int4-pair audit, migration and instance locks.
  - Two tokens that share a key only wait for each other.
  - The decision is always taken on the full fingerprint, so neither is ever refused because of the other's revocation.
- **Lock order.** Fence, then business rows, then the audit lock last. A logout takes no business row lock, and its prune skips locked rows.
- **Fail closed.**
  - A fence that cannot be taken in 5 s (`lock_timeout`), a lost connection or a query error rolls back with nothing written: 503 for a busy or unreachable database, 500 for other errors.
  - A write unit of work without a session context is refused (500, nothing written).
  - Boot and recovery keep their own unit of work, which writes under no token and refuses to run inside a request's context.

### The guarantee for writes
**No write authorized by a revoked token commits after the revocation commits.**
- A write holds the shared fence from right after `BEGIN` until its COMMIT.
- Logout's exclusive lock is granted only after that COMMIT, and the logout's audit record takes its `seq` after it. So every committed write of a token has an audit `seq` below the revocation's.
- A write that takes the shared fence after the revocation committed runs its lookup as a new statement. Under READ COMMITTED that statement takes a new snapshot after the lock was granted, so it sees the row and the write rolls back with no audit record.

In practice:
- A write already inside its transaction when logout starts finishes first, and the logout waits for it.
- A write that reaches its fence after logout has the lock waits behind it and is refused.

This holds for cached identities, for requests merged on one admin API answer, and for requests authenticated before the commit. Tests: C1 to C11, A1 to A4 and K5 in `test/pg.revocation.concurrency.test.ts`, `test/http.logout.test.ts` and `test/pg.revocation*.test.ts`.

### Reads
Reads have no fence. The revocation lookup runs once, at the start of the request.
- **A read already past authentication when the revocation commits can still finish with 200**, for example one waiting on the same admin API answer as the logout's request. Reads change nothing. The window is one request's own duration, bounded by the admin API timeout (3 s by default).
- **A read whose lookup runs after the revocation committed gets 401**, cached identity or not, with no admin API call.

### Event streams (`GET /events`, `GET /tv/events`)
- **Connect.** The lookup runs first. Revoked: 401. Lookup failing: 503.
- **Open streams.** Every re-check (at least every 20 s, spread between 15 and 20 s, with a 5 s deadline) runs the lookup first. A revoked session ends the stream, and the reconnect gets 401.
- **Maximum delay.** An open stream of a revoked session ends **within 25 s** of the revocation commit: at most 20 s until its next re-check, plus at most the 5 s deadline. Events delivered before then are not taken back.
- **Lookup unavailable.** Streams end at their next re-check (fail closed) and reconnects get 503.
- **Nothing is pushed.** A logout pushes nothing to any stream. Open streams of other sessions are unaffected.

### What is never exposed
- `session.revoked` is not an event action. It never reaches `/events` or `/tv/events`, a snapshot or a replay.
- The TV projection is unchanged: only the listed types and fields, copied one by one. The TV stream never carries an operator id, a user id, a session, a fingerprint, a token or a revocation.
- No response, log line or stream byte holds a token, a fingerprint, a revocation row or record, or a private user identifier. The admin API's email, Telegram id and names are dropped on receipt.
- Logout returns no body.
- `physical_session_revocations` has `REVOKE ALL ... FROM PUBLIC`.
- Tests: E2 and A1 check the operator and TV stream bytes, and the logout tests check every response.

### Deployment and migration
- **Migration 0007** (`src/db/migrations/0007_physical_session_revocations.sql`):
  - creates `physical_session_revocations`, its `expires_at` index and its guard triggers (no UPDATE, no TRUNCATE, no early DELETE, an audit record required at COMMIT);
  - is applied at boot, as step 3 of `bootPostgres` with checksums, before the server serves, or by `bun run db:migrate`;
  - needs no extension, and the same privileges as migrations 0001 to 0006 (create table, function and trigger in the app's schema);
  - uses `pg_current_xact_id()`, so PostgreSQL 13 or later.
  - Never edit it after it is applied.
- **Manifests.** `physicalbackend-stage7-migrations.sha256` covers 0001 to 0007. The accepted `physicalbackend-stage4g-migrations.sha256` still covers 0001 to 0006, unedited. Verify both from the project folder: `grep -v '^#' <manifest> | sha256sum -c`.
- **Order.** Back up the database. Stop the old server (the instance lock allows one server). Deploy. Start: the boot migrates, verifies the audit chain, runs recovery, then serves.
- **Never run an older build against a migrated database.** It would not check revocations and would serve revoked tokens. There is no down migration, and rolling the code back leaves the table in place and ignored.
- **Unchanged.** No new environment variable. No pool, timeout, cache, Redis or package change.
- **Added cost.** One primary-key query per authenticated request on the main pool, plus one advisory lock and one lookup per write.
- **Growth.** One row per logout. Rows are pruned only inside a logout: at most 100 rows whose `exp` passed more than one hour ago. There is no background job. Rows of tokens without `exp` are kept.
- **Not integrated yet.** The dashboard and the TV page do not call `POST /logout` yet. `POST /login` forwarding, the TV session integration, the dashboard bridge and a browser smoke test each need their own approval. Until then, an operator who only logs out in the adminportal keeps a token that works here until it expires.

### Manual review still required (the live gate, not run)
1. On a test database, start the server and confirm the boot applied 0007 and both manifests pass.
2. Sign in, then `POST /logout` with the token: 204. The same token then gets 401 on `/session`, on a write and on a stream connect, and an open `/events` or `/tv/events` stream ends within 25 s.
3. Log out twice, then with an expired token: 204, then 401. One row and one `session.revoked` record.
4. Stop PostgreSQL: requests and logout get 503, never 200 from cache. Start it: a revocation is honoured on the first request.
5. Confirm with `psql` that no row or audit record holds a token, and that the TV stream bytes hold no session data.
