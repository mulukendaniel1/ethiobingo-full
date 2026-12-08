-- Rollback of migration 0018_physical_refunds.sql. NEVER run automatically: it lives outside src/db/migrations, so the
-- migration runner never loads it. Run by hand, only with the owner's approval, after a verified pg_dump, with the backend STOPPED:
--   1. stop the backend    2. pg_dump, verified    3. this script    4. deploy the code without 0018    5. start
-- A failure (lock_timeout, any error) changes nothing: redeploy the new code and start it.
-- No row is ever deleted, so it refuses while a round is live or once any row of its tables exists. Otherwise it removes what 0018
-- created and deletes the 0018 row of physical_schema_migrations, so a later start with 0018 in the code applies it again.
-- Tests run it on throw-away test schemas only.
BEGIN;

SET LOCAL lock_timeout = '10s';

DO $rollback$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM physical_schema_migrations WHERE id = '0018' AND name = 'physical_refunds') THEN
    RAISE EXCEPTION 'rollback 0018: migration 0018 is not recorded here';
  END IF;
  IF EXISTS (SELECT 1 FROM physical_schema_migrations WHERE id > '0018') THEN
    RAISE EXCEPTION 'rollback 0018 refused: a later migration is recorded; roll that back first';
  END IF;
END
$rollback$;

LOCK TABLE physical_rounds IN SHARE MODE;
LOCK TABLE physical_refunds IN ACCESS EXCLUSIVE MODE;
DO $rollback$
BEGIN
  IF EXISTS (SELECT 1 FROM physical_rounds WHERE state IN ('selling', 'drawing', 'paused', 'win_pending', 'won')) THEN
    RAISE EXCEPTION 'rollback 0018 refused: finish or cancel every round first';
  END IF;
  IF EXISTS (SELECT 1 FROM physical_refunds) THEN
    RAISE EXCEPTION 'rollback 0018 refused: refunds exist';
  END IF;
END
$rollback$;

DROP TRIGGER physical_cancellation_check ON physical_round_transitions;
DROP TABLE physical_refunds;
DROP FUNCTION physical_cancellation_check();
DROP FUNCTION physical_refunds_commit_check();
DROP FUNCTION physical_refunds_insert_guard();

DELETE FROM physical_schema_migrations WHERE id = '0018' AND name = 'physical_refunds';

COMMIT;
