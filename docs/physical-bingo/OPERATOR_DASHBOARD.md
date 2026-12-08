# Operator dashboard: staged plan and contracts

Status (by the stages table below). Nothing here changes the online game.
- **Built and tested:**
  - stage 1, the rule engines;
  - stage 2, the PostgreSQL foundation;
  - stage 3, the operator allowlist, PINs, settings, the session and me endpoints, and B3 logout with server-side session revocation;
  - stage 4, rounds, registered cartelas, sales, draws and crash recovery;
  - stage 5, the operator event stream and the TV display stream and page;
  - stage 6, the dashboard overview.
- **Not built:**
  - `POST /login` forwarding (decision 1);
  - the game "session" of stage 4 (`session.created` is reserved, not emitted);
  - stage 7, the React dashboard (`physicalfrontend/` holds only the TV page);
  - the run commands of stage 8.
- **Not done:** everything is tested against an isolated PostgreSQL test database (port 5434) with a mocked admin API only. Nothing has been run against a live admin API or in a browser, and nothing has been deployed.

Scope: the original 15-day single-venue pilot. One venue, no tenants. The audit store keeps its approved `chain_id` column with the single value `platform`.

## What exists today (Stage 1)

Pure TypeScript with no database, no framework and no network. Every later stage calls these modules and must not duplicate their rules.

| Module | Holds |
|---|---|
| `src/domain/roundStateMachine.ts` | round states, the 8 legal moves, the sales rule for start, `canSell`, `canDraw`, which buttons are allowed |
| `src/domain/cartela.ts` | range 1 to 400, printed code `PB-ddd-c` with a Damm check digit, bulk list parsing, available / sold / used status, sale and registration checks |
| `src/domain/draw.ts` | balls 1 to 75, secure shuffle, commit and reveal hash, keyed-number validation, expected-draw-count guard, ball names (B I N G O), draw history check |
| `src/domain/permissions.ts` | the two roles, 17 actions, which need a fresh check or a PIN, cancel rules by round state, all refusals are 403 |
| `src/realtime/events.ts` | event types, TV-safe projection, replay log for `Last-Event-ID`, SSE wire format |

## Round states and the dashboard buttons

Today's build: `selling -> drawing <-> paused -> won -> settled`, and `selling | drawing | paused -> cancelled`. `settled` and `cancelled` are final.
Phase 5 (approved 2026-11-24, not built) puts `win_pending` between `drawing` and `won` and adds `win_pending -> cancelled` for a rejected win (RULES.md "Round states"). See "Phase 5 (approved, not built)" below.

| Dashboard button | Command | Moves | Rule |
|---|---|---|---|
| Start round | `start` | selling to drawing | needs at least one sale. It closes selling. |
| Pause | `pause` | drawing to paused | draws are refused while paused |
| Resume | `resume` | paused to drawing | |
| End round (before a win) | `cancel` | selling, drawing or paused to cancelled | operator: only while selling. Main admin: also while drawing or paused. Needs a fresh check and the PIN. |

`declare_win` and `settle` are never offered as operator commands. In Phase 5 they are reached only through the main admin's win confirmation and round close.

## Permissions

Two roles. A main admin is whoever the online system says is one. An operator is an admin id on the physical allowlist, checked on every request and never cached. Anyone else is refused.

| Action | Operator | Main admin |
|---|---|---|
| view dashboard, cartelas, sessions, draw history | yes | yes |
| register cartelas, sell, create session, create round, start, pause, resume, draw | yes | yes |
| cancel a round | only while selling | selling, drawing or paused |
| read audit | no | yes (fresh check) |
| manage operators, change settings | no | yes (fresh check and PIN) |
| log out (`POST /logout`, B3: own session only) | yes, and also after removal from the allowlist | yes |

Every refusal is HTTP 403. A 401 would log the operator out of the whole adminportal.

## Round and draw routes (Stage 4H)

`src/routes/rounds.ts`, mounted by `src/http/roundRoutes.ts` in `src/server.ts`. Every route needs a session (401 otherwise) and an allowlisted account (403 `not_operator`). The role comes from the verified identity and the allowlist only: a body field such as `role` or `actorId` is refused with 400 `unknown_field`. Writes go through the gated UnitOfWork, so after a lost instance lock every change answers 503 `writes_stopped` and writes nothing.

| Route | Action (permissions.ts) | Body | Success |
|---|---|---|---|
| `GET /rounds?limit=N` | `dashboard.view` | none | 200 `{ rounds }`, newest first, `limit` 1 to 200 |
| `GET /rounds/live` | `dashboard.view` | none | 200 `{ round }` or `{ round: null }` |
| `GET /rounds/:roundId` | `dashboard.view` | none | 200 `{ round }` |
| `POST /rounds` | `round.create` | `drawMode` | 201 `{ round }`. Price, player limit and the approved commission are snapshots taken by the server. |
| `POST /rounds/:roundId/start` | `round.start` | none | 200 `{ round }`. Needs at least one sold cartela. |
| `POST /rounds/:roundId/pause` | `round.pause` | none | 200 `{ round }` |
| `POST /rounds/:roundId/resume` | `round.resume` | none | 200 `{ round }` |
| `POST /rounds/:roundId/cancel` | `round.cancel` on the round's state | `reason`, `pin` | 200 `{ round }`. Selling: any operator. Drawing or paused: main admin only. Fresh check and PIN. The service checks the permission again on the locked row. |
| `GET /rounds/:roundId/draws` | `draw.history.view` | none | 200 `{ roundId, drawCount, draws }`, oldest first |
| `POST /rounds/:roundId/draws` | `draw.manual` | `expectedDrawCount` | 201 `{ draw, drawCount, remaining }`. Auto and manual-server rounds: the next ball of the committed order. |
| `POST /rounds/:roundId/draws/keyed` | `draw.manual` | `expectedDrawCount`, `ball` | 201 `{ draw, drawCount, remaining }`. Manual-keyed rounds: the number read from the ball machine. |

Response objects are copied field by field. A round has `id`, `roundNumber`, `state`, `drawMode`, `priceSantim`, `winnersBp`, `operatorBp`, `playerLimit`, `orderCommitment`, `createdAt`, `createdBy`, `startedAt`, `endedAt`, `cancelReason` and `version`. A draw has `sequence`, `ball`, `source`, `drawnBy` and `drawnAt`. `orderCommitment` is the public commitment, null until a server drawn round starts. The ball order, the salt, undrawn balls, row ids and database objects are never returned.

`expectedDrawCount` is the number of draws the caller has seen. The draw service compares it with the stored draws inside the draw transaction, under the round row lock. Concurrent draws with the same count therefore give one 201, and every other request gets 409 `stale` with nothing drawn. Each committed draw writes exactly one `draw.number` audit record, and each round move writes one round audit record.

Errors use the shared contract in `src/http/errors.ts`:
- 400 for input (`invalid_input`, `invalid_parameter` or `unknown_field`, with `field`);
- 403 for refusals (`not_authorized`, `main_admin_required`, `pin_required` or `pin_rejected`);
- 404 `round_not_found`;
- 409 for state conflicts (`round_already_live`, `transition_refused` with `reason`, `commission_not_approved`, `round_not_drawing`, `wrong_draw_mode`, `stale`, `already_drawn` or `all_balls_drawn`);
- 503 when the database or the write gate cannot accept the request.

No route reaches `RoundService.recoverPause` (crash recovery at boot), `declareWin` or `settle`; `test/server.routes.test.ts` checks this. The main admin's win decision (W2) goes through `WinDecisionService` and the win routes below, never through `RoundService.declareWin`. A start needs at least one sale (Stage 4I routes below); without one it is refused with `transition_refused`, reason `no_sales`.

## Cartela and sale routes (Stage 4I)

`src/routes/cartelas.ts`, mounted by `src/http/cartelaRoutes.ts` in `src/server.ts`. The same rules as the round routes apply:
- a session is required (401) and the account must be allowlisted (403 `not_operator`);
- the role comes from the verified identity and the allowlist only;
- an unknown body field is refused with 400 `unknown_field`, so the seller, the price and the player key can never be sent;
- writes go through the gated UnitOfWork (503 `writes_stopped` after a lost instance lock).

No route here needs a fresh check or a PIN (`permissions.ts`). Registration cannot be undone: there is no unregister route.

| Route | Action | Body | Success |
|---|---|---|---|
| `GET /cartelas` | `cartela.view` | none | 200 `{ count, cartelas }`, ascending |
| `GET /cartelas/:cartela` | `cartela.view` | none | 200 `{ cartela }`. The parameter is a number or a printed code `PB-ddd-c`. Unknown: 404 `not_registered`. |
| `POST /cartelas` | `cartela.register` | exactly one of `cartelas` (an array of numbers or codes) or `list` (text such as `1-20, 35`) | 201 `{ numbers, codes }`, ascending. All or nothing. |
| `GET /rounds/:roundId/sales` | `cartela.view` | none | 200 `{ roundId, saleCount, playerCount, sales }`, in sale order |
| `POST /rounds/:roundId/sales` | `cartela.sell` | `cartela`, `playerLabel`, `clientRequestId` | 201 `{ replayed: false, sale, newPlayer, playerCount }` for a new sale, 200 `{ replayed: true, sale }` for a repeat |

Response objects are copied field by field:
- a cartela has `number`, `code`, `registeredAt` and `registeredBy`;
- a sale has `id`, `cartelaNumber`, `cartelaCode`, `playerLabel` (as the database normalized it), `priceSantim` (the round's snapshot), `clientRequestId`, `soldBy` and `soldAt`.

The player key and audit sequence numbers are never returned.

Registration errors carry detail, but never the refused input itself:
- 400 `invalid_input` with `invalid: [{ index, reason }]`, where `index` is the position in `cartelas`, or null for the request as a whole or a list piece;
- 409 `already_registered` with `numbers`.

Nothing is registered when either is returned.

Duplicates and concurrency are decided inside each service transaction:
- a sale locks its round row, so sales queue behind each other and behind start and cancel;
- the same `clientRequestId` in the same round, from the same seller, for the same cartela and player, returns the original sale (`replayed: true`) and writes nothing; any other reuse is 409 `idempotency_conflict`;
- a cartela is sold at most once per round (409 `already_sold`);
- a new player is refused once the round has its player limit (409 `player_limit_reached`), while a player already in the round may buy more;
- a cartela that is not registered is 404 `not_registered`, and a round that is not selling is 409 `round_not_selling`;
- a repeat sent after selling closed still returns the original sale.

The unique indexes of migrations 0002 and 0003 are the final guard. Each registration command writes one `cartela.registered` audit record and each new sale one `sale.created` record, holding `{ saleId, cartelaNumber, priceSantim, newPlayer, playerCount }` only.

Privacy: a player label (a name or phone number) appears only in sale responses to allowlisted operators. It is never logged or written to an audit payload.

## Dashboard overview (Stage 4J)

`GET /dashboard` is in `src/routes/dashboard.ts`, mounted by `src/http/dashboardRoutes.ts`, and built by `src/services/dashboardService.ts`.
- **Access:** action `dashboard.view` (operators and main admins, no fresh check, no PIN). A session is required (401) and the account must be allowlisted (403 `not_operator`).
- **Today only:** any query parameter (400 `invalid_parameter`) or body (400 `invalid_body`) is refused.
- **Read only:** the whole overview is read in one read snapshot (`src/db/readSnapshot.ts`, REPEATABLE READ READ ONLY). Every number comes from the same moment, even while sales or draws commit, and PostgreSQL itself refuses any write. No audit record is written, and the overview still answers after a lost instance lock, while every write answers 503 `writes_stopped`.

The business day is Africa/Addis_Ababa (UTC+3, no daylight saving time; decision 5): local midnight to the next local midnight (`src/domain/businessDay.ts`). The response states the window it counted.

```
{
  generatedAt,
  day: { date: "YYYY-MM-DD", timeZone: "Africa/Addis_Ababa", from, to },   // from inclusive, to exclusive, ISO-8601 UTC
  cartelas: { registered, max: 400 },
  liveRound: null | {
    round,                       // the Stage 4H round object (orderCommitment is the public commitment)
    drawCount, remaining,        // remaining = 75 - drawCount
    lastDraw,                    // the Stage 4H draw object, or null
    saleCount, playerCount,      // playerCount = distinct players, as PostgreSQL identifies them
    poolSantim                   // RULES.md pool: the sum of the price snapshots of the round's sales
  },
  today: {
    roundsCreated, roundsStarted, roundsCancelled,
    saleCount, salesSantim,                      // sales sold today in rounds that are not cancelled
    cancelledSaleCount, cancelledSalesSantim     // sales sold today in rounds that are cancelled (refunded in the money phase)
  }
}
```

The live round is the one round in `selling`, `drawing`, `paused` or `won` (Phase 5 adds `win_pending`). A round counts as cancelled today when it was cancelled within the window. Players appear only as counts. No player label, player key, ball order, salt or database detail is ever returned. There is no history of earlier days yet.

## Logout and session revocation (B3)

`POST /logout` ends the caller's own session on this server: 204 and no body. Authentication only, so a removed operator can still log out. The full rules, fences and deployment steps are in AUTH_AND_SECURITY.md, "B3: server-side logout and session revocation".

- **Afterwards.** That token gets 401 "Not authenticated" on every route, cached or not, with no admin API call. The same person's other sessions and other people's sessions keep working.
- **Writes.** No write of a logged-out token commits after the logout commits. A draw, sale or settings change already inside its transaction finishes first, and the logout waits for it. One that arrives later is refused with 401 and writes nothing.
- **Reads.** A read already past authentication when the logout commits can still finish with 200. Every read that starts after it gets 401.
- **Streams.** An open `/events` or `/tv/events` stream of that session ends within 25 s (its next re-check), and the reconnect gets 401. Nothing about the logout is sent on any stream: no `session.revoked` event, no fingerprint, no user id.
- **Failures.** When the revocation list cannot be read, every authenticated request gets 503, never a cached "yes". A logout that cannot be confirmed (503) has revoked nothing and can be retried.
- **Not wired yet.** The dashboard and the TV page do not call it yet. The login forwarding, the TV session integration and the dashboard bridge each need their own approval.

## Real-time events

One shared event log. The operator stream sees every type. The TV stream sees only the types and fields below, copied one by one, so a field added later cannot reach the TV by accident. The TV is read-only and never receives a ball that was not drawn.

| Type | Operator | TV | Data |
|---|---|---|---|
| `game.snapshot` | yes | yes | `round` (id, state, drawMode, drawnCount) or null, `drawnNumbers` in draw order, `lastNumber` |
| `round.created`, `round.started`, `round.paused`, `round.resumed`, `round.cancelled` | yes | yes | round (id, state, drawMode, drawnCount) |
| `draw.number` | yes | yes | roundId, number, order, drawnCount, label (for example `B-7`). The operator copy also has `source` (`server` or `keyed`). The TV copy does not. |
| `session.created` | yes | no | sessionId |
| `sales.changed` | yes | no | roundId, soldCount |

SSE format: `id: <n>`, `event: <type>`, `data: <one JSON line>` and a blank line. A new client gets a snapshot, then live events. A reconnecting client sends `Last-Event-ID` and gets the events it missed, or a new snapshot when its id is too old or newer than the log.

### Operator event stream (Stage 4K-a)

`GET /events`: `dashboard.view` (operators and main admins, no PIN). No query and no body (400 `invalid_parameter` / `invalid_body`, after authentication). The resume point is the standard `Last-Event-ID` header only. Credentials go in the `Authorization` header, never in the URL or a cookie, so the browser reads the stream with `fetch()`, not `EventSource` (which cannot send headers).

- **Source of truth.** PostgreSQL. Every state change already writes one record to the append-only `physical_audit`; the event id is that record's `seq`. `seq` is not a PostgreSQL sequence: it is head + 1, taken under the audit advisory lock held until COMMIT, so a rolled back write leaves no hole, records become visible in seq order, and the ids survive a restart. The hub never moves past a missing seq. Ids an operator sees have gaps (PIN, operator, settings and cartela records are never events); they only grow.
- **Mapping.** Only `round.created`, `round.started`, `round.paused`, `round.resumed`, `round.cancelled`, `round.recovered` (shown as `round.paused`), `draw.number` and `sale.created` (shown as `sales.changed`, a count) are read, and only the named payload fields. Never the cancel reason, the order commitment, the actor, prices or player labels. `drawMode`, `drawnCount` and `soldCount` come from the same read snapshot. `session.created` is not emitted yet.
- **Snapshot.** The live round (id, state, drawMode, drawnCount), its drawn balls in draw order, the last ball. Its id is the audit high-water mark of the same snapshot, so live events continue from it with no gap or repeat. An empty audit log gives a snapshot without an id.
- **One hub per process.** One reader for every stream: it tails `physical_audit` in REPEATABLE READ READ ONLY snapshots, woken in-process after every successful write response and polled every second as the fallback (D2: no Redis pub/sub; the instance lock guarantees one writer). It keeps the last 500 events; a resume point below them is read from PostgreSQL (up to 5000 records back), anything older or newer than the log gets a snapshot. With no stream open it does not read.
- **Stream access.** A stream never trusts the identity cache. At connect and at every recheck the session is first looked up in the B3 revocation list, then confirmed by the admin API (a fresh check), then the usual role and `dashboard.view` check runs. A session logged out with `POST /logout` ends the stream at its next recheck, within 25 s. Rechecks come at least every 20 s (spread between 15 and 20 s so streams opened together do not check together), and a check not answered within 5 s counts as refused. So a replaced or revoked session, an expired token, or an operator taken off the allowlist ends the stream within 25 s; the reconnect gets 401 / 403. When the admin API cannot answer, streams end too (fail closed) and reconnects get 503. A confirmed rejection also clears the cached success, so ordinary requests see it at once. Ordinary requests keep the cached authentication, unchanged. Cost: one admin API call per stream every 15 to 20 s (at most 20 streams).
- **Per stream.** `retry: 3000` first. Heartbeat comment every 8 s (Bun closes a request idle for 10 s by default). A client 200 live messages behind is disconnected and resumes with `Last-Event-ID`. At most 20 streams: then 503 `stream_limit`, `Retry-After: 5`.
- **Write gate and shutdown.** A closed write gate (lost instance lock) does not stop reading. Shutdown ends every stream first (before the HTTP server stops) and refuses new ones (503 `stopping`).
- **Cross-origin.** `.env.example` puts the backend on port 4100 and allows the origin `http://localhost:5173`: a different origin. `src/app.ts` allows the request headers `Content-Type`, `Authorization` and `Last-Event-ID` (the last one added in Stage 4K-a, approved; no other CORS setting changed). Only the origins in `PHYSICAL_ALLOWED_ORIGINS` get `Access-Control-Allow-Origin`; any other origin gets none, so no browser page there can read the stream.

### TV display (Stage 4K-b)

The TV is an extended screen of the operator's laptop, connected by HDMI or VGA. It is not a device on the network. The operator dashboard opens the TV page in a second window of the same browser, the operator drags that window to the TV and presses **Full screen**. The laptop controls the game; the TV window only shows it. There is no TV pairing, no device or user code, no TV token, no TV state in Redis and no TV authentication of its own.

- **`GET /tv/events`.** The same stream machinery as `GET /events`, the same shared hub, the same ids (the audit `seq`), the same `Last-Event-ID` resume, heartbeat and limits. Every event, the snapshot and every replayed event included, goes through `projectForTv` on the server, so the TV stream carries only `game.snapshot` (the round and the drawn balls), `round.*` and `draw.number` without `source`. It never carries `sales.changed` or `session.created`. No query and no body (400).
- **The same operator session.** Access is `streamAccess`, unchanged: a fresh admin API check and `dashboard.view`, at connect and again at least every 20 s with a 5 s deadline. A replaced, revoked or expired session, or allowlist removal, ends the TV stream within 25 s. No permission was added.
- **Limits.** At most 4 TV streams. They count toward the total of 20. Over either limit: 503 `stream_limit` with `Retry-After: 5`.
- **Hub change.** `src/realtime/hub.ts` takes an optional `audience` (`operator` or `tv`) and filter (`project`) per connection. Without them a connection behaves exactly as in Stage 4K-a.
- **The page.** `physicalfrontend/tv/` is plain HTML, CSS and ES modules with no build step and no packages: `index.html`, `tv.css`, `tv.js`, `tvModel.js` (the board state, pure), `tvStream.js` (the connection) and `tvSession.js`. It shows the round status, the current ball, the five balls before it (most recent first), the 1 to 75 board in B, I, N, G and O rows, and a connection banner when there is a problem.
- **Reconnects.** The page reads the stream with `fetch` and the `Authorization` header, keeps the last id in memory and sends it as `Last-Event-ID`. A stream silent for 20 s is reconnected. A 503 or a network error is retried with backoff (1 s doubling to 30 s, never sooner than `Retry-After`), with the last board dimmed. A 401 shows "Session ended: sign in again on the operator screen" and a 403 shows "This account cannot show the TV screen"; the board is cleared and that token is not sent again. The page never logs anyone out and never writes storage. A ball missing in the sequence makes the page reconnect without a resume point, for a fresh snapshot.
- **Fullscreen.** The **Full screen** button or the `F` key (browsers require a click or key press). The button hides in full screen, the cursor hides after 3 s, and a screen wake lock is asked for where the browser allows it.
- **Read only and safe.** The page's only request is `GET /tv/events`. It has no forms, no inputs and one button. Everything is written with `textContent`. Its Content-Security-Policy allows only its own files and `connect-src` to the API origin (`http://localhost:4100`, in the `physical-api-base` meta tag too); no external resource is loaded.
- **The session.** `tvSession.js` is the one place that reads the operator token. B3's server side (logout and revocation) is built, but the TV session integration needs its own approval, so `readOperatorToken()` still returns null: the page shows "Not connected to an operator session" and sends no request. A TV stream of a logged-out session ends within 25 s and carries no session data.
- **Not shown without a live test.** Real fullscreen, the extended-display layout and real streaming through Bun need a browser smoke test, not run in Stage 4K-b.

## Phase 5 W2: win confirmation and rejection (built)

Built in stage P5-G (W2). Routes in `src/routes/wins.ts`, mounted by `src/http/winRoutes.ts`:

| Route | Action | Fresh check | PIN | Answer |
|---|---|---|---|---|
| `GET /rounds/:roundId/win` | `dashboard.view` | no | no | the decision, wins, settlement, payouts, refunds and reason (no fingerprint, no player data) |
| `POST /rounds/:roundId/win/confirm` | `win.declare` (main admin) | yes | yes | 201, or 200 for a repeat |
| `POST /rounds/:roundId/win/reject` | `win.declare` (main admin) | yes | yes | 201, or 200 for a repeat |

- The planned `GET /rounds/:roundId/settlement` is part of `GET /rounds/:roundId/win`.
- Order of checks: access, round id, body fields, validation, PIN, then the decision. Refusals and errors are listed in RULES.md "Finding and declaring winners".
- A confirmation stops automatic drawing for the round. A cancel and a rejection refund every sale in full (RULES.md "Refunds").
- Events: `win.determined` and `win.rejected` on the operator stream. In W2 the TV stream got only the round (id, state, draw mode, drawn count). From P5-I the TV copy of `win.determined` also carries the confirmed cartela numbers as `winners` (below).
- Dashboard claim card: for the main admin, while the round is `win_pending` and the detection is `pending`, Confirm opens one fingerprint field per candidate plus the PIN, and Reject opens a reason (5 to 500 characters) plus the PIN. The PIN and the fingerprints are cleared as soon as the form is sent. Operators see that only the main admin decides. After the decision the board shows `verified` or `rejected`, and a checked card of a won round answers `winner`. The board of a rejected (cancelled) round stays visible while no other round is live.
- Not built in W2: recording payouts and refunds as paid, closing the round and the Money tab (built in P5-H, below); the TV winner display (built in P5-I, below).

## Phase 5 P5-H: payments and round close (built)

Routes in `src/routes/payments.ts`, mounted by `src/http/paymentRoutes.ts`; the service is `src/services/paymentService.ts`; migration 0019.

| Route | Action | Fresh check | PIN | Answer |
|---|---|---|---|---|
| `GET /money` | `payment.record` (main admin) | yes | no | settlement totals, payouts and refunds pending and paid, what is still owed, every pending record, the newest 100 paid, the newest 50 won or settled rounds |
| `GET /rounds/:roundId/payments` | `payment.record` (main admin) | yes | no | the round's payouts and refunds |
| `POST /payouts/:payoutId/paid` | `payment.record` (main admin) | yes | yes | 201, or 200 for a repeat |
| `POST /refunds/:refundId/paid` | `payment.record` (main admin) | yes | yes | 201, or 200 for a repeat |
| `POST /rounds/:roundId/close` | `round.close` (main admin) | yes | yes | 201, or 200 for a round already closed |

- Order of checks as everywhere: access, id, body fields, validation, PIN, then the service. Refusals are listed in RULES.md "Payouts".
- Answers never include who paid or the request id: only ids, round and cartela numbers, amounts, status, cause and times.
- Events: the close is `round.closed` (from its own `round.closed` audit record) on the operator stream and on the TV stream (round only). Recording a payout or refund sends no event; the Money tab reloads after each recording.
- **Money tab** (`moneyRules.js`, `moneyActions.js`, `moneyView.js`): for the main admin, the totals (still owed, payouts and refunds waiting and paid, sales, winners' share and operator share of won rounds), every payout and refund waiting with "Record paid", the won rounds with "Close round N" (enabled once every payout of the round is paid), and the newest paid records. Each action opens one form that names the record or round and asks for the PIN. The PIN is cleared on submit, on leaving the tab, on a session change and on pagehide. One write at a time. When an outcome is unknown, the same record is sent again only when the admin presses the button, with the same `clientRequestId`, so the backend answers with the original record. Operators see only that the main admin records payments. The tab reloads on `win.determined`, `win.rejected`, `round.cancelled`, `round.closed`, a snapshot and a reconnect.

## Phase 5 P5-I: TV winner display (built)

- **Backend** (`src/realtime/events.ts`, `src/db/eventReader.ts`). The TV copy of `win.determined` is the round plus `winners`: the confirmed cartela numbers, ascending, checked (1 to 400, each once). A list that is missing or not valid is left out. The `game.snapshot` of a live `won` round carries `winners` read from `physical_wins`, which only the main admin's confirmation writes. No other state and no other event carries winners: `win.detected` and `win.rejected` stay round-only, and the operator copy of `win.determined` is unchanged.
- **TV page** (`tvModel.js`, `tvAudio.js`, `tv.js`, `#winners` in `index.html`). The model keeps the winners only for a `won` round. Every other round event, `win.rejected` and `round.closed` clear them. A confirmation with a missing or broken list, or for a round the TV never saw, asks for a fresh snapshot. The header shows "Winning cartela 7" or "Winning cartelas 3, 17 and 220" as text.
- **Sound.** `bingowin.mp3` plays at once, and stops any ball waiting to be announced, only when a live `win.determined` moves the round on screen from another state to `won` with its winners. It never plays for a snapshot (a reload, or a reconnect older than the replay buffer), a replayed id, a detection or a rejection, and at most once per round, even after a session reset.
- Tests: `test/realtime.events.test.ts` (projection and snapshot), `test/pg.tvWinners.test.ts` (pending, confirmed, closed and rejected against PostgreSQL), and `physicalfrontend/tv/test/tvWinners.test.js` (model, words, reconnects, duplicates, sound).

- **Winning patterns (owner decision D1, 2026-12-08).** The TV shows each confirmed cartela number with its winning patterns by name (for example "Winning cartelas 7 (Row 1) and 31 (Column B, Four corners)"); never a player name. The patterns come from `physical_wins.patterns`: `liveSnapshot()` selects them with the winners, and `after()` reads them for a `win.determined` record in the same read snapshot (the confirmation writes the wins and the record in one transaction). They travel as `winnerPatterns`, one list per winner in the order of the winners, each 1 to 13 known pattern ids; a list that is not valid is dropped and the winners are still shown. The `win.determined` audit payload is not changed. Tests: `test/realtime.events.test.ts`, `test/realtime.auditEvents.test.ts`, `test/pg.tvWinners.test.ts`, `physicalfrontend/tv/test/tvWinners.test.js` and `tvModel.test.js`.

## Phase 5 P5-J: ended-round history, reveal and integrity (built; owner decision D4, 2026-12-08)

Routes in `src/routes/history.ts`, mounted by `src/http/historyRoutes.ts`; the service is `src/services/historyService.ts`; the one new reader of the hidden order is `src/db/revealReader.ts`. No migration (owner decision D2: reconciliation stays in the application).

| Route | Action | Fresh check | PIN | Answer |
|---|---|---|---|---|
| `GET /rounds/:roundId/reveal` | `draw.history.view` (operator and main admin) | as `GET /rounds/:id/draws` | no | the ball order, salt and published commitment of an ended (won, settled or cancelled) server-drawn round, whether the order and salt give the commitment, the drawn balls and whether they are the first balls of the order. 409 `round_not_ended` while the round is live; 409 `no_ball_order` for a manual-keyed round or one cancelled before its start; 404 for an unknown round |
| `GET /integrity` | `audit.view` (main admin) | yes | no | the audit chain checked now with the application's own `AuditLog.verify` (records and last sequence, or where it breaks), every round's history checked now (`validateAllRounds`), and what boot found and recovered at this start. 503 `integrity_unavailable` without an AuditLog |

- The reveal reader decides in its own SQL `WHERE` clause that the round has ended and was drawn by the server, so a live round's order never leaves the database through it. Answers never include a player, a seller, an actor, an audit hash or the audit secret.
- **Dashboard** (`recordRules.js`, `recordActions.js`, `recordView.js`, hosted below the round history's details): for an ended round, keyed rounds included, the decision and each confirmed cartela with its winning patterns (no player names, owner decision D1); the reconciliation checked in the page (split, winners pool, operator final share, one payout per winner at the per-winner share, payouts plus operator final share equal the pool, each refund equal to the ticket price, what is still to pay), a failed check marked FAILED; every payout and refund with its status, and for the main admin when it was paid; the reveal with the server's two checks. For the main admin, Check integrity. Reads `GET /rounds/:id/win`, `GET /rounds/:id/payments` (main admin), `GET /rounds/:id/reveal` and `GET /integrity`; nothing else, nothing sent again by itself.
- History still lists the newest 50 rounds only (`GET /rounds?limit=50`); older rounds are not reachable from the page.
- Tests: `test/pg.history.test.ts` (reveal refused while live, given once won and once settled, none for keyed and never-started rounds, access; integrity for the main admin only, a wrong secret reported broken), `test/server.routes.test.ts`, and the dashboard's `recordRules`, `recordActions`, `recordView`, `api` and static tests.

## Phase 5 (approved, not built)

Approved by the owner on 2026-11-24. Nothing in this section exists yet. The rules are in RULES.md; the stages below build them one after another, each with its own plan, approval, review and freeze.

### Dashboard changes
- **Round tab:** the deck label; the 13 patterns as pictures, with the selector for the main admin while selling; creation of automatic rounds with the interval shown; a notice with the reason when automatic drawing paused itself; keyed entry in two separate fields (the second starts empty and refuses paste); the claim check box; the `win_pending` panel (candidates with grid and highlighted pattern, player name and seller, fingerprint inputs, Confirm and Reject for the main admin, the time waited; operators see that the main admin must decide); the settlement and payouts of a won round; Close round.
- **Cartelas tab:** the active deck, a card view and printing.
- **Cancel card:** states that every sale will be refunded.
- **Money tab (new):** payouts, operator commission and refunds, pending and paid. Pending refunds of cancelled rounds stay listed clearly until paid; they do not block the next round.
- **History:** winners, settlement, payments and the revealed ball order.

### Planned routes
Same pattern as today: handlers in `src/routes/`, an Elysia plugin in `src/http/`, mounted in `src/server.ts`; every write runs inside the session fence; validation comes before the PIN check; refusals are 403.

| Route | Action | Fresh check | PIN | Stage |
|---|---|---|---|---|
| `GET /decks`, `GET /decks/:deckId/cards`, `POST /decks/:deckId/prints` | `cartela.view` | no | no | P5-B |
| `GET /patterns` | `dashboard.view` | no | no | P5-C |
| `POST /rounds/:roundId/patterns` | `round.patterns.set` (main admin) | yes | yes | P5-C |
| `POST /rounds/:roundId/draws/keyed` with `ballConfirm` | `draw.manual` | no | no | P5-D |
| `POST /rounds/:roundId/auto/heartbeat` | `draw.auto` | no | no | P5-E |
| `POST /rounds/:roundId/claims`, `GET /rounds/:roundId/claims` | `claim.check` | no | no | P5-F |
| `POST /rounds/:roundId/win/confirm`, `POST /rounds/:roundId/win/reject` | `win.declare` (main admin) | yes | yes | P5-G |
| `GET /rounds/:roundId/win`, `GET /rounds/:roundId/settlement` | `dashboard.view` | no | no | P5-G |
| `POST /payouts/:payoutId/paid`, `POST /refunds/:refundId/paid`, `GET /rounds/:roundId/payments` | `payment.record` (main admin only in the first release) | yes | yes | P5-H |
| `POST /rounds/:roundId/close` | `round.close` (main admin) | yes | yes | P5-H |

Decks are generated and activated by a command-line tool on the server, not by a route. The automatic timer is not a route: it writes through its own system write path (actor `system:autodraw`).

### Events
- Operator stream: `win.detected`, `win.determined`, `win.rejected`, `round.closed` and the payment events, with the same field-by-field copying as today.
- TV stream: while `win_pending` the TV shows "Checking a possible BINGO" with no name, no card and no sound. After confirmation it shows each winner's name and card number with the winning pattern and plays `bingowin.mp3` once. A rejected win shows the round as cancelled. No amounts on the TV. Until stage P5-I the TV stream shows `win_pending` as paused.

### Stages
| Stage | Work | Migration |
|---|---|---|
| P5-A | RULES.md, this file and POSTGRES.md | none |
| P5-B | card decks, printing, registration per deck | 0008 |
| P5-C | patterns and the automatic draw interval | 0009 |
| P5-D | keyed double entry | none |
| P5-E | automatic drawing and the heartbeat | none |
| P5-F | `win_pending`, winner detection, claim check | 0014, 0015 |
| P5-G | win confirmation and rejection, settlement, refunds on every cancellation | 0016, 0017, 0018 |
| P5-H | recording payouts and refunds, closing the round, Money tab | 0019 |
| P5-I | TV winner display and sound | none |
| P5-J | ball-order reveal and history (built, see above) | none |
| P5-K | backup, then migrating the local database and end-to-end tests | applies 0008 to 0019 |

## Stages

| Stage | Work | Needs | Who can verify |
|---|---|---|---|
| 1 | rule engines (this file's tables) | nothing | done, tested without a database |
| 2 | PostgreSQL foundation: pool, SQL migration runner with checksums, audit table and store (`chain_id`, canonical JSON as text) | `pg` and `@types/pg` installed by the owner, isolated test database on port 5434 | owner's machine |
| 3 | operator allowlist, physical-side revocation list (logout: done in B3, `POST /logout`, migration 0007), session and me endpoints | stage 2, decision on login | owner's machine |
| 4 | game tables and services: session, round, registered cartelas, sales, draws, all in transactions | stage 2 | owner's machine |
| 5 | SSE endpoint (operator stream done in Stage 4K-a: `GET /events`; in-process wake-up instead of a Redis channel, D2), read-only TV display stream (Stage 4K-b: `GET /tv/events`, the operator's own session, no TV token) | stages 3 and 4 | owner's machine |
| 6 | dashboard overview endpoint with real counts (done in Stage 4J: `GET /dashboard`) | stage 4 | owner's machine |
| 7 | `physicalfrontend/` (React, Vite, Tailwind): login, dashboard, cartelas, game, drawing | stages 3 to 6, packages installed | owner's machine |
| 8 | regression, documentation, run commands | all | owner's machine |

## Decisions the owner must confirm before the stages that need them

1. Login (stage 3). Recommended: the physical backend calls the online `POST /login` on the operator's behalf and returns the token. No CORS change in `botbackend`, one place to rate-limit and audit, and the credentials are forwarded and never stored or logged. Consequence that already exists online: a login ends the same admin's other session, including in the adminportal.
2. Start and end (stage 4). Start closes selling. End before a win is cancel. RULES.md says the first draw closes selling, and this table closes it at Start, which is the same moment in practice.
3. Cartela identity (stage 4). The card number 1 to 400 from RULES.md is the identity. The generated identifier is the printed code `PB-ddd-c`, whose check digit catches every mistyped digit and every swapped pair. Registration marks which of the 400 cards this venue owns. Card grids, decks and winner scanning are Phase 5 (RULES.md "Cards and decks").
4. Sales in this scope (stage 4). "Sold cartelas", "today's sales" and "player count" need sales to exist. A sale carries a `clientRequestId` and a player label, and snapshots the price (default 1000 santim from RULES.md). Voids, refunds, payouts and PINs stay in the money phase. The pilot handles no real money.
5. "Today" (stage 6). Africa/Addis_Ababa, UTC+3. Recommended default.
6. Player count (stage 6). Distinct player labels in the active round, as in RULES.md.
