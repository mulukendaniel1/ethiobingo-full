-- Rollback of migration 0015_physical_win_verification.sql. NEVER run automatically: it lives outside src/db/migrations, so the
-- migration runner never loads it. Run by hand, only with the owner's approval, after a verified pg_dump, with the backend STOPPED:
--   1. stop the backend    2. pg_dump, verified    3. this script    4. deploy the code without 0015    5. start
-- A failure (lock_timeout, any error) changes nothing: redeploy the new code and start it.
-- No row is ever deleted, so it refuses while a round is live or once any candidate or claim check exists. Otherwise it removes what
-- 0015 created (the two tables, their triggers, the commit checks on draws and transitions, the helper functions) and deletes the
-- 0015 row of physical_schema_migrations, so a later start with 0015 in the code applies it again.
-- test/pg.winVerification.test.ts runs it on throw-away test schemas only.
BEGIN;

SET LOCAL lock_timeout = '10s';

DO $rollback$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM physical_schema_migrations WHERE id = '0015' AND name = 'physical_win_verification') THEN
    RAISE EXCEPTION 'rollback 0015: migration 0015 is not recorded here';
  END IF;
  IF EXISTS (SELECT 1 FROM physical_schema_migrations WHERE id > '0015') THEN
    RAISE EXCEPTION 'rollback 0015 refused: a later migration is recorded; roll that back first';
  END IF;
END
$rollback$;

LOCK TABLE physical_rounds IN SHARE MODE;
LOCK TABLE physical_win_candidates IN ACCESS EXCLUSIVE MODE;
LOCK TABLE physical_claim_checks IN ACCESS EXCLUSIVE MODE;

DO $rollback$
BEGIN
  IF EXISTS (SELECT 1 FROM physical_rounds WHERE state IN ('selling', 'drawing', 'paused', 'win_pending', 'won')) THEN
    RAISE EXCEPTION 'rollback 0015 refused: finish or cancel every round first';
  END IF;
  IF EXISTS (SELECT 1 FROM physical_win_candidates) OR EXISTS (SELECT 1 FROM physical_claim_checks) THEN
    RAISE EXCEPTION 'rollback 0015 refused: win candidates or claim checks exist';
  END IF;
END
$rollback$;

DROP TRIGGER physical_draws_win_check ON physical_draws;
DROP TRIGGER physical_detect_win_check ON physical_round_transitions;
DROP TABLE physical_claim_checks;
DROP TABLE physical_win_candidates;
DROP FUNCTION physical_claim_checks_commit_check();
DROP FUNCTION physical_claim_checks_insert_guard();
DROP FUNCTION physical_detect_win_check();
DROP FUNCTION physical_win_candidates_commit_check();
DROP FUNCTION physical_draws_win_check();
DROP FUNCTION physical_check_win(text, integer);
DROP FUNCTION physical_win_candidates_insert_guard();
DROP FUNCTION physical_claim_result(text, integer);
DROP FUNCTION physical_round_completions(text, integer);
DROP FUNCTION physical_card_completed(smallint[], smallint[], text[]);

DELETE FROM physical_schema_migrations WHERE id = '0015' AND name = 'physical_win_verification';

COMMIT;
