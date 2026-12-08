# Physical Bingo: submission report (2026-12-09)

Branch `feature/physical-bingo`. Checkpoint commit `530cf9b`, then the submission commit that parks migration 0020.

## 1. Completed features (built, with passing automated tests)
- **Sign-in and roles.**
  - Main admin sign-in through the admin API.
  - Operator accounts and sessions (0012); session suspension and revocation (0013).
  - Permissions checked on every route. Payments, the close and the audit check are main admin only, and the writes need a PIN.
- **Card decks and cartela registration** (0008), per active deck.
- **Winning pattern selection** per round, and the automatic draw interval (0009, 0010).
- **Drawing.**
  - Manual server draw.
  - Keyed entry from the ball machine, with double-entry protection.
  - Automatic drawing with a heartbeat.
  - Pause and resume.
- **Winner detection** (0014, 0015): the round stops at `win_pending`.
- **Main admin confirmation or rejection** (0016): the settlement and commission are computed and the `win.determined` audit record is written in the same transaction.
- **Payouts and refunds** (0017, 0018, 0019).
  - Recorded paid once, with PIN and audit record.
  - A full refund per sale on cancellation.
- **Round close:** refused while a payout is pending.
- **TV display.**
  - Live balls with sounds.
  - "Bingo!" with the winning cartela numbers and winning patterns, after confirmation only.
  - `bingowin.mp3` once.
  - No player names on the TV.
- **History, recovery and integrity.**
  - Round history with filters, for every draw mode.
  - The ball-order reveal after a server-drawn round ends.
  - Winners and payments per round.
  - An audit-integrity check, main admin only.
  - Boot recovery: drawing rounds are paused at restart; the audit chain is verified at every start.
- **Privacy (0003).**
  - No player name is ever written to the audit trail.
  - Player labels appear only in the signed-in operator stream's `win.determined` event, read from the sales.

## 2. Test results (actual, this session; logs in `C:\Users\Aman\Documents\EthioBingo-B3b-verification\`)

| Check | Result | Log |
|---|---|---|
| Type-check: backend (main and core), dashboard, TV | exit 0 | `p5jb-tsc-*.log`; backend re-checked after parking 0020: exit 0 |
| Backend unit tests (no database) | 1508 pass, 0 fail, 25 skipped, of 1533 | `sub-unit.log` |
| Dashboard | 1204/1204 | `sub-dashboard.log` |
| TV | 75/75 | `sub-tv.log` |
| PostgreSQL tests, earlier trusted runs | pg.payments 5/5, pg.history 2/2, pg.tvWinners 2/2 | `p5j-pg1-*`, `p5d1-pg1-*` |

- **No PostgreSQL test ran today after the latest changes.** Free memory (4.4 to 4.7 GB) is below the frozen runner's gate (12 readings at or above 4,500 MB), and the gate was not lowered.
- The pg test files now list 0020 as applied, so several of them will fail until 0020 is approved and restored (section 5).

## 3. Working demonstration status (updated 2026-12-09)
**Not verified live yet.** None of the 9 demo tests has been run, because the backend has not been started.

Done:
- **Isolation check.** On 127.0.0.1:5434 the physical databases were `physical_bingo_dev`, `physical_bingo_local`, `physical_bingo_p5k_rehearsal`, `physical_bingo_t7` and `physical_bingo_test`. `physical_bingo_demo` did not exist.
- **`physical_bingo_demo` created** (owner approved). It is empty (0 tables), with the same encoding and collation as `physical_bingo_local` (UTF8, English_United Kingdom.1252). No other database was changed.
- **The migrations folder ends at 0019.** 0020 is parked in `physicalbackend/parked/0020/`. The backend's first start therefore applies 0001 to 0019, to the database named in `PHYSICAL_DATABASE_URL` only.
- **Frontend served** at http://127.0.0.1:5173/dashboard/ and http://127.0.0.1:5173/tv/ (both answer 200).

Blockers:
1. **`physicalbackend/.env` still points `PHYSICAL_DATABASE_URL` at `physical_bingo_local`.** Starting the backend now would migrate the local database, so it was NOT started. Changing a secrets file was refused by the session's permission check, so the owner must make this one edit (section 4, step 1).
2. **The botbackend admin API is not running.** The main admin's sign-in is checked through it. It belongs to Online Bingo and was not started, by the rule "do not touch Online Bingo". The owner starts it as usual.
3. **Redis** is listening on 6380 and 6381 and was not touched.
4. **Free memory was 3.7 GB** during this step. The PostgreSQL server was slow: creating the database took about 3 minutes. Close other programs before the demo.

## 4. How to start the application (demo database)
1. **Owner, by hand.** In `physicalbackend/.env`, change only the database name at the end of `PHYSICAL_DATABASE_URL` from `physical_bingo_local` to `physical_bingo_demo`. Leave everything else as it is. Keep `PHYSICAL_AUDIT_SECRET` and `PHYSICAL_DISPLAY_SECRET` set. A copy of the file before the edit can be kept as `.env.before-demo`, which git ignores.
2. Check the target before starting. This prints the host, port and database name only:
   ```
   cd physicalbackend
   node -e "const l=require('fs').readFileSync('.env','utf8').split(/?
/).find(x=>x.startsWith('PHYSICAL_DATABASE_URL='));const u=new URL(l.slice(22).replace(/^[\"']|[\"']$/g,''));console.log(u.hostname,u.port,u.pathname)"
   ```
   It must print `127.0.0.1 5434 /physical_bingo_demo`. Do not start the backend otherwise.
3. Start the admin API (botbackend) and the physical Redis with their existing configuration.
4. Start the backend:
   ```
   cd physicalbackend
   bun src/index.ts
   ```
   It listens on port 4100. The first start applies 0001 to 0019 to `physical_bingo_demo` and verifies its new, empty audit chain.
5. Serve the pages (already running in this session):
   ```
   cd physicalfrontend
   python -m http.server 5173 --bind 127.0.0.1
   ```
   Then open:
   - dashboard: http://localhost:5173/dashboard/
   - TV: http://localhost:5173/tv/
6. Demo order:
   1. main admin signs in;
   2. create and activate a deck; register cartelas;
   3. an operator signs in;
   4. create a round; select patterns; sell cartelas;
   5. start; draw (manual or auto); pause and resume;
   6. the win is detected; the main admin confirms;
   7. the TV shows "Bingo!";
   8. record the payouts; close the round;
   9. cancel another round and record its refunds;
   10. open History, Record and Integrity.
7. After the demo, change the database name in `.env` back to `physical_bingo_local` only when the owner approves migrating it. Until then, keep the backend pointed at the demo database or stopped.

## 5. Database and migration status
- `physical_bingo_demo`: created empty on 2026-12-09 for the demo; it receives 0001 to 0019 at the backend's first start.
- `physical_bingo_local`:
  - migrations 0001 to 0007;
  - backed up and verified on 2026-12-08;
  - **not migrated**: needs approval.
- 0008 to 0019:
  - rehearsed on a restored copy (2026-12-08): all applied; data identical; app reads OK;
  - tested in throw-away test schemas.
- **0020 (plan v4 `patternCells`): PARKED** in `physicalbackend/parked/0020/`, outside the migrations folder, so it is never applied. The confirmation writes the 0016 form of `win.determined`.
  - Restoring it needs: its rehearsal in a separate scratch database, the owner's approval, and moving it back to `src/db/migrations/` plus restoring the `patternCells` line in `winDecisionService.ts`.
  - Its rollback script remains in `src/db/rollback/` (run by hand only).
- Audit signature verification of `physical_bingo_local`: not run; waiting for approval.

## 6. Known limitations
- The live demonstration is not verified (section 3).
- PostgreSQL tests were not rerun on the final code (memory gate).
- P5-E manual retests M3 to M10 are not done, and the M7 venue gate is open.
- The close has no request id: a repeat close answers as a replay, and the database allows one settle per round.
- The selected patterns are not shown on the TV during play (C-6).

## 7. Remaining development tasks
1. Approve and run the demo database, or the `physical_bingo_local` migration (0008 to 0019), after audit verification.
2. Trusted PostgreSQL reruns of all pg files when memory meets the gate.
3. Rehearse and approve 0020, or keep it parked and remove 0020 from the pg test lists.
4. P5-B2 card printing (blocked on K7 to K14); K2 to K6 against a printed cartela.
5. P5-K end-to-end scenarios; P5-E manual retests.
6. Owner decisions: close request id (0021); C-6.

## 8. Completion
About 74% overall (estimate, mean of 12 stage figures). P5-I drops from 75 to 65 now that 0020 is parked. No stage other than P5-A is complete.
