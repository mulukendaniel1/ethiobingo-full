-- Rollback of migration 0017_physical_payouts.sql. NEVER run automatically: it lives outside src/db/migrations, so the
-- migration runner never loads it. Run by hand, only with the owner's approval, after a verified pg_dump, with the backend STOPPED:
--   1. stop the backend    2. pg_dump, verified    3. this script    4. deploy the code without 0017    5. start
-- A failure (lock_timeout, any error) changes nothing: redeploy the new code and start it.
-- No row is ever deleted, so it refuses while a round is live or once any row of its tables exists. Otherwise it removes what 0017
-- created and deletes the 0017 row of physical_schema_migrations, so a later start with 0017 in the code applies it again.
-- Tests run it on throw-away test schemas only.
BEGIN;

SET LOCAL lock_timeout = '10s';

DO $rollback$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM physical_schema_migrations WHERE id = '0017' AND name = 'physical_payouts') THEN
    RAISE EXCEPTION 'rollback 0017: migration 0017 is not recorded here';
  END IF;
  IF EXISTS (SELECT 1 FROM physical_schema_migrations WHERE id > '0017') THEN
    RAISE EXCEPTION 'rollback 0017 refused: a later migration is recorded; roll that back first';
  END IF;
END
$rollback$;

LOCK TABLE physical_rounds IN SHARE MODE;
LOCK TABLE physical_payouts IN ACCESS EXCLUSIVE MODE;
DO $rollback$
BEGIN
  IF EXISTS (SELECT 1 FROM physical_rounds WHERE state IN ('selling', 'drawing', 'paused', 'win_pending', 'won')) THEN
    RAISE EXCEPTION 'rollback 0017 refused: finish or cancel every round first';
  END IF;
  IF EXISTS (SELECT 1 FROM physical_payouts) THEN
    RAISE EXCEPTION 'rollback 0017 refused: payouts exist';
  END IF;
END
$rollback$;

DROP TRIGGER physical_wins_payout_check ON physical_wins;
DROP TABLE physical_payouts;
DROP FUNCTION physical_wins_payout_check();
DROP FUNCTION physical_payouts_commit_check();
DROP FUNCTION physical_payouts_insert_guard();

DELETE FROM physical_schema_migrations WHERE id = '0017' AND name = 'physical_payouts';

COMMIT;
