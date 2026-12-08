# PostgreSQL foundation (Stage 2)

Scope: connection pool, config checks, SQL migration runner, the `physical_audit` table and `PostgresAuditStore`.
MongoDB files stay in place but are no longer used (see Stage 3 below).

## Variables

| Name | Where | Rule |
| --- | --- | --- |
| `PHYSICAL_DATABASE_URL` | `.env` | Optional for now. `postgres://` or `postgresql://`. Database name starts with `physical`. No `host=`, `port=`, `dbname=`, `user=`, `password=`, `options=` URL parameters. In production a non-private host needs `sslmode=require`, `verify-ca` or `verify-full`. |
| `PHYSICAL_DATABASE_POOL_MAX` | `.env` | Optional. 1 to 20. Default 5. |
| `PHYSICAL_TEST_DATABASE_URL` | your shell, tests only | Host `localhost`, `127.0.0.1` or `::1`. Port **5434**. Database name `physical...` and ending `_test`. Must not equal `PHYSICAL_DATABASE_URL`. The service refuses to start in production if it is set. |

## Server requirements

- **PostgreSQL 17 or newer.** Migration 0003 derives player identity with the built-in collation `pg_c_utf8`, which first exists in 17.
- **Database encoding `UTF8`.** `pg_c_utf8` only works on a UTF-8 database, and labels include Ethiopic.

The service and `bun run db:migrate` check both at start-up (`validateConnection` in `src/db/postgres.ts`), before any migration runs:
`server_version_num` must be at least `170000` and `server_encoding` must be `UTF8`. Otherwise they stop with a clear message.
No setting or option can lower the version floor.

Create a new database so that it is UTF-8 whatever the server's default is:

```sql
CREATE DATABASE physical_bingo ENCODING 'UTF8' TEMPLATE template0;
```

The encoding of an existing database cannot be changed: a non-UTF-8 database has to be recreated and its data moved.
The planned production version is PostgreSQL 17 (`SaaS/02-technology-stack.md`). The test server here runs 18, so nothing may rely on
features that only exist in 18 (for example `casefold()` or the `pg_unicode_fast` collation).

## Player identity (migration 0003)

PostgreSQL decides when two labels are the same player:

1. `physical_player_label(raw)`: NFC, every run of whitespace becomes one space, trimmed. 1 to 40 characters; Latin, Ethiopic, digits, space and `. - '`.
2. `physical_player_key(label)`: `lower()` with `pg_c_utf8`, then NFC. This is Unicode **simple** lowercase mapping (one character
   to one character), **not** full case folding.

What that means for edge cases (pinned by `test/pg.salesSchema.test.ts`):

| Labels | Same player? | Why |
| --- | --- | --- |
| `Abebe`, `ABEBE`, `  abebe ` | yes | case and whitespace |
| `José` composed and decomposed | yes | NFC |
| `İstanbul`, `Istanbul` | yes | İ lowers to plain i |
| `ıman`, `Iman` | **no** | dotless ı has no plain-i mapping; no Turkish rule |
| `ſam` (long s), `sam` | **no** | ſ lowers to itself. Full or simple folding would make it s; we deliberately do not |
| `Straße`, `Strasse` | **no** | ß lowers to itself. Only full folding gives ss |
| `Ǆ…`, `ǅ…`, `ǆ…` | yes | all lower to ǆ |
| Kelvin sign (U+212A), `K` | yes | NFC turns the sign into K first |
| Ethiopic | unchanged | no case |

Changing any of these (for example folding ſ to s) changes who counts as one player, so it needs a new migration and a decision, not a
code change.

## Draws (migration 0004)

`physical_draws` holds one row per drawn ball: round, sequence number (`seq`), ball, source (`server` or `keyed`), actor and time.
The database refuses, whatever the application does (pinned by `test/pg.drawSchema.test.ts`):

| Rule | Guard |
| --- | --- |
| balls 1 to 75, sequence numbers 1 to 75 | `physical_draws_ball_ck`, `physical_draws_seq_ck` |
| a ball once per round, a sequence number once per round | unique `(round_id, ball)`, unique `(round_id, seq)` |
| only while the round is `drawing` | insert trigger, after locking the round row `FOR UPDATE` |
| sequence numbers without gaps | insert trigger: `seq` must be the current count + 1 |
| source follows the draw mode | insert trigger: `keyed` for `manual-keyed`, `server` for `auto` and `manual-server` |
| a server drawn round draws its committed order | insert trigger: draw n must be element n of `ball_order`, counted from the array's own lower bound (the same as `order[n - 1]` in `src/domain/draw.ts`) |
| one audit record per draw | at COMMIT: exactly one `draw.number` record from the same transaction, actor and round, payload exactly `{drawId, seq, ball, source}` |
| append-only | no update, delete or truncate |

The payload key is `seq`, not `sequence`: the audit chain redacts every key containing the word `sequence` (`src/lib/redact.ts`).

The ball order and salt never leave the database through ordinary reads. `PostgresDrawRepository` does not name them.
`PostgresCommittedOrderReader` (draw service only, inside the draw transaction) returns a sealed `CommittedOrder` that can be
checked against the published commitment and asked for the next ball, but cannot be serialized, inspected or logged.
No message raised by 0004 contains the order, the salt or the ball the order expects.

## Transition versions (migration 0005)

Every row of `physical_round_transitions` has a `version` (`integer NOT NULL`): 1 for `create`, then 2, 3, ... per round. It is the
order of a round's history. Code that reads the history orders by `version`, never by `id` (pinned by `test/pg.transitionVersion.test.ts`):

| Rule | Guard |
| --- | --- |
| at least 1 | `physical_round_transitions_version_ck` |
| once per round | unique `(round_id, version)` (`physical_round_transitions_version_uq`) |
| the next one, no gaps | insert trigger `physical_transition_version_guard`, under the round row lock: left out, the database assigns `max + 1`; sent, it must be exactly `max + 1` |
| matches the round | at COMMIT (`physical_transition_version_check`): the versions run exactly 1 .. `physical_rounds.version` |
| append-only | unchanged: no update (of `version` either), delete or truncate |

The application does not send `version`. Existing statement orders and error messages are kept: the new triggers fire after the
0002 triggers (PostgreSQL fires triggers of one kind in name order), so 0002's messages come first.

Existing rows were numbered once, by the migration, in `id` order (the order 0002 itself enforced). Before numbering, the migration
checks the whole chain of every round: the first transition is `create`, each `from_state` equals the previous `to_state`, the count
equals the round version, and the last `to_state` equals the round state. Any inconsistency stops it with nothing changed.
For the one backfill `UPDATE` it switches off only `physical_round_transitions_no_change` and switches it on again in the same
transaction, then proves that every trigger is on. A failure anywhere rolls the whole file back, trigger state included.

Before deploying 0005 to a real database, take a backup (`pg_dump`). The runner only moves forward: the way back is the backup.
A build without the 0005 file refuses to start against a database where 0005 is recorded, so a rollback of the application must keep
the file. 0005 holds an exclusive lock on the transition table while it runs and gives up (nothing changed) if another writer holds
the rounds table for longer than `lock_timeout` (5 s).

## Create the isolated test database (port 5434)

Docker (does not touch any other database):

```powershell
docker run -d --name physical-pg-test -e POSTGRES_PASSWORD=<choose-a-password> -e POSTGRES_DB=physical_bingo_test -p 127.0.0.1:5434:5432 postgres:17
```

The official image creates its databases as UTF-8.

Then in the same PowerShell window, before running tests:

```powershell
$env:PHYSICAL_TEST_DATABASE_URL = "postgres://postgres:<choose-a-password>@127.0.0.1:5434/physical_bingo_test"
```

Each test creates its own throw-away schema (`pt_<random>`), works only inside it and drops it at the end. Existing tables are never touched.
Tests refuse to run on any other port, any non-loopback host or any database name that does not end in `_test`.

## Install the driver (owner step)

Apply the patch first, then:

```powershell
cd physicalbackend
bun add --exact pg
bun add --exact --dev @types/pg
bun pm ls | findstr /R "^.*pg@"
```

Bun writes the exact resolved versions to `package.json` and `bun.lock`. Commit those two files with the patch.
Use a `pg` release that ships the ESM wrapper (recent 8.x). If the first run says `does not provide an export named 'Pool'`, report it.

## Run the migrations

```powershell
$env:PHYSICAL_DATABASE_URL = "postgres://<user>:<password>@<host>:5432/physical_bingo"
bun run db:migrate
```

- Files are `src/db/migrations/NNNN_name.sql`. Each file runs in one transaction with its bookkeeping row.
- The SHA-256 of every applied file is stored in `physical_schema_migrations`. Line endings are normalised first, so Windows and Linux checkouts agree.
- If an applied file is edited, is missing, or a new file is numbered below an applied one, the runner stops and changes nothing.
- A session advisory lock makes several runners safe. A second runner waits up to 30 seconds, then fails with a clear message.
- Never edit an applied migration. Add a new one.
- Migrations run with `statement_timeout` 15 seconds and `lock_timeout` 5 seconds. A long migration needs those raised inside the file with `SET LOCAL`.

## Audit table

`physical_audit` holds the HMAC hash chain. `chain_id` is always `platform` (single venue). The database refuses on its own:
UPDATE, DELETE, TRUNCATE, a first record that is not seq 1, a gap in seq, a `prev_hash` that is not the last hash, bad ids, bad timestamps, payloads over 16 KiB.
The application still computes the hashes, so a database owner who disables the triggers and edits rows is caught by `AuditLog.verify()`.
Removing the newest records is detectable only with a stored anchor (`AuditLog.anchor()`), as before.

Recommended for production: run the service with a role that can only `INSERT` and `SELECT` on `physical_audit`, and run migrations with a different owner role.

```sql
REVOKE ALL ON physical_audit FROM PUBLIC;
GRANT SELECT, INSERT ON physical_audit TO <service_role>;
```

## Tests

```powershell
bun run test        # everything. PostgreSQL files are reported as SKIPPED when the test URL is not set
bun run test:pg     # only the PostgreSQL files. FAILS when the test URL is not set
```

A skipped test is not a pass. Read the `skipped` line of the summary.

## Stage 3: PostgreSQL is the primary database

`src/index.ts` now starts PostgreSQL first and does not connect to MongoDB at all. There is no fallback and no dual write.

Start-up order (`src/db/bootPostgres.ts`). Any failure stops the start with exit code 1 and closes what was already opened:

1. `PHYSICAL_DATABASE_URL` must be set and valid. Without it the service refuses to start.
2. Connect and ask the server which database, version and port it is. The database name must match the URL and start with `physical`. PostgreSQL 17 or newer, encoding `UTF8` (see Server requirements).
3. Run the SQL migrations (checksums, advisory lock). A changed, missing or out-of-order migration stops the start.
4. Confirm `physical_audit` exists.
5. Verify the **whole** audit chain with `AuditLog.verify()`. A broken chain stops the start and names the seq. This is on purpose: fix it with a person, not with a restart.
6. Write `service.started` (actor `system`) with `{ nodeEnv, migrationsApplied, chainRecordsBefore }`.
7. Connect Redis, then listen on HTTP.

Shutdown (SIGINT, SIGTERM or a start-up failure) stops in reverse order: HTTP, Redis, then PostgreSQL. The PostgreSQL step writes `service.stopped` and closes the pool.
A start without a matching stop in the chain means the process was killed or crashed.
A shutdown that takes longer than 10 seconds forces exit code 1.

### Stage 4G: one instance, recovery before start, the write gate

From Stage 4G, `src/index.ts` only loads the config, creates the lifecycle, handles signals and calls `startServer()` (`src/server.ts`). The start-up order is now:

1. `PHYSICAL_DATABASE_URL` must be set and valid, and the connection is checked (database, version, port).
2. **The instance lock** (`src/db/instanceLock.ts`): `pg_try_advisory_lock` on its own one-connection pool, which never waits. If another server holds it, the start is refused with `another physical bingo server instance is running (instance lock held)`. Nothing is migrated or written, and both pools are closed. A 5-second heartbeat then checks that the lock is still held.
3. Migrations, the `physical_audit` check and verification of the whole chain, as before.
4. **History validation and recovery** (`src/services/recoveryService.ts`):
   - every round's history is validated in one read snapshot;
   - a damaged history stops the start (`... The service will not start until a person has looked at this.`), and nothing is written;
   - every round still `drawing` is paused, one transaction per round, recorded as `round.recovered` (actor `system`, cause `restart`, `drawCount`).
5. `service.started` (payload unchanged).
6. Redis, then the online admin authenticator, then the services. PIN attempts always use `RedisPinAttemptLimiter`; the in-memory limiter is for tests only.
7. HTTP last: `createApp()` plus the dashboard access routes. There are no TV display routes yet (B6), and no route reaches recovery.

**The instance lock is lost while running** (the lock is missing, or a check fails or gets no answer for 3 heartbeats):
- the write gate closes first, so every `UnitOfWork.run` refuses to start (`WritesStoppedError`, HTTP 503 `writes_stopped`) and a transaction already running is rolled back instead of committed;
- the server then runs `lifecycle.shutdown('instance lock lost', 1)`;
- `service.stopped` is not written after a loss.

**Shutdown** order is HTTP (at most 1 s), then Redis (at most 1 s), then PostgreSQL:
- `service.stopped` and closing the main pool share 1.5 s;
- releasing the instance lock comes last, with up to 6 s reserved for it;
- in total 9.5 s, inside the 10-second forced exit.

`loadConfig` still validates `PHYSICAL_MONGODB_URI` and `PHYSICAL_DB_NAME`, so keep them in `.env` for now. They are not used. They go away when the Mongo files are removed.

Check persistence by hand (PowerShell, in `physicalbackend`, with `.env` filled in):

```powershell
bun run db:migrate
bun src/index.ts          # stop it with Ctrl+C
bun src/index.ts          # stop it with Ctrl+C
psql $env:PHYSICAL_DATABASE_URL -c "select seq, action, payload from physical_audit order by seq"
```

You should see `service.started`, `service.stopped`, `service.started`, `service.stopped` with seq 1 to 4.

## Phase 5 migrations (approved plan, not written)

Approved on 2026-11-24. None of these files exists yet; each is written in its stage, in number order. Migrations 0001 to 0007 are never edited.

Rules for every Phase 5 migration:
- Each database object has exactly one owning migration. A later file may use an object but never redefines it.
- The 0002 objects the new round state needs are replaced in 0014 only.
- New tables are append-only (no update, delete or truncate). The one exception is the single `pending -> paid` change of payouts and refunds.
- Every new row type is checked at COMMIT against its audit record, with an exact payload, as 0003 and 0004 do.
- Money is integer santim with `>= 0` checks; sums are `bigint`.

| Migration | Purpose | Stage |
| --- | --- | --- |
| `0008_physical_card_decks` | decks, cards with their 5x5 grids and fingerprints, registration per deck, the round's deck, the sale-in-deck guard | P5-B |
| `0009_physical_round_rules` | `physical_pattern_codes()` (the 13 patterns), `physical_round_patterns` (immutable revisions), the round's automatic draw interval | P5-C |
| `0010_physical_auto_draw_interval_default` | the approved automatic draw interval default (applied) | B3 |
| `0011_physical_subscriptions` | operator subscriptions (applied elsewhere in B3; not in `physical_bingo_local`, P5-K inventory 2026-12-08) | B3 |
| `0012_physical_operator_accounts` | operator accounts and sessions (applied elsewhere in B3; not in `physical_bingo_local`, P5-K inventory 2026-12-08) | B3 |
| `0013_physical_session_suspension` | a suspension ends the session for good (applied elsewhere in B3; not in `physical_bingo_local`, P5-K inventory 2026-12-08) | B3 |
| `0014_physical_win_pending` | the round state machine: state `win_pending` and the commands `detect_win`, `declare_win`, `reject_win`, with their audit actions (rollback script in `src/db/rollback/`) | P5-F (W1b) |
| `0015_physical_win_verification` | win candidates, the one decision per round, wins, claim checks | P5-F (W1c) |
| `0016_physical_settlements` | wins and the settlement record with its formula checks; a `declare_win` must carry the winning cartelas and the settlement (rollback script in `src/db/rollback/`) | P5-G (W2) |
| `0017_physical_payouts` | payout records, one `pending` payout per win at confirmation (rollback script) | P5-G (W2) |
| `0018_physical_refunds` | refund records, and exactly one full refund per sale on every cancellation, checked at COMMIT (rollback script) | P5-G (W2) |
| `0019_physical_round_close` | payouts and refunds recorded `pending -> paid` once (payer, time, request, transaction; each with its audit record at COMMIT; no delete), one `settle` per round, refused at COMMIT while a payout is pending or without its matching `round.closed` audit record (rollback script in `src/db/rollback/`) | P5-H |
| `0020_physical_win_pattern_cells` | plan v4 (owner approval 2026-12-09): the `win.determined` record of a confirmation also holds `patternCells`, per cartela the card positions (0 to 24) its winning patterns cover, read from `physical_wins` and `physical_pattern_positions` and checked at COMMIT. Replaces only `physical_check_declare`; refused while a round is `win_pending`; never a player label (rollback script) | P5-I |

The B3 work used the numbers 0010 to 0013 first, so the Phase 5 migrations planned as 0010 to 0015 are 0014 to 0019.
0020 is a new forward migration: 0016 is not rewritten. A `win.determined` record written under 0016 to 0019 has no `patternCells` and stays valid.
0020 status (2026-12-09): PARKED at physicalbackend/parked/0020/, outside the migrations folder, so the runner never applies it. The confirmation writes the 0016 form of win.determined (no patternCells). Bringing 0020 back needs its rehearsal in a separate scratch database and the owner's approval; the pg test files already list 0020 and must be run only after that.

W2 status (2026-12-08). 0016 to 0018 are built and tested in throw-away `pt_` schemas only; they are not applied to any persistent database. Their tables refuse update, delete and truncate (the `pending -> paid` change arrives with P5-H), each row type is checked at COMMIT against its audit record, and each rollback script refuses to run while a later migration is recorded or while rows it would remove exist (for example a refund). Refunds apply only to cancellations made after 0018.

P5-H status (2026-12-08). 0019 is built and type-checked, with unit tests passing. Its PostgreSQL tests pass in throw-away `pt_` schemas: `pg.payments` 5/5 (trusted, including the `round.closed` refusal), and every pg file that settles a round passed after its payouts are paid first (some runs untrusted only for monitoring gaps; `pg.gameCore` and `pg.http.events` not rerun). 0019 is not applied to any persistent database; a rehearsal on a restored copy of `physical_bingo_local` (`physical_bingo_p5k_rehearsal`) is the only other place it runs. It refuses to run while a round is live. Its rollback refuses while a later migration is recorded, while a round is live, once any payout or refund is recorded paid, or once a round has been settled.

What 0014 replaces, and why. A rejected win ends in `cancelled` through `reject_win`, but 0002 allows a cancel reason only for the command `cancel`. So 0014 replaces `physical_rounds_update_guard` and `physical_check_round` (the reason may come from `cancel` or `reject_win`), and it replaces the state lists in `physical_rounds_state_ck`, `physical_rounds_started_ck`, `physical_rounds_one_live`, `physical_round_command` and `physical_round_audit_actions`, and the live states of the 0008 deck guard `physical_active_deck_guard`. `physical_rounds_ended_ck` and `physical_rounds_reason_ck` need no change: a `win_pending` round has not ended, and `reject_win` ends it `cancelled`, which already requires a reason. 0014 also adds one `detect_win` and one decision (`declare_win` or `reject_win`) per round as unique indexes. It refuses to run while a round is live or when a round was declared won straight from `drawing`. Because 0002 refuses every round update that does not change the state, the interval of 0009 is written by the start update itself.

Where they run:
- Stages P5-B to P5-H run their migrations only in throw-away schemas of the test database (port 5434, `physical_bingo_test`), each run approved.
- From 0008 on, every test that creates a round first creates and activates a test deck, and from 0009 on selects patterns before starting. Both are done by new test helpers.
- Only stage P5-K applies 0008 to 0019 to `physical_bingo_local`, after a fresh `pg_dump` backup made and verified at that stage with the owner's approval. The runner only moves forward: the way back is the backup.
