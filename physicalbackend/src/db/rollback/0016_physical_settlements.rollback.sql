-- Rollback of migration 0016_physical_settlements.sql. NEVER run automatically: it lives outside src/db/migrations, so the
-- migration runner never loads it. Run by hand, only with the owner's approval, after a verified pg_dump, with the backend STOPPED:
--   1. stop the backend    2. pg_dump, verified    3. this script    4. deploy the code without 0016    5. start
-- A failure (lock_timeout, any error) changes nothing: redeploy the new code and start it.
-- No row is ever deleted, so it refuses while a round is live or once any row of its tables exists. Otherwise it removes what 0016
-- created and deletes the 0016 row of physical_schema_migrations, so a later start with 0016 in the code applies it again.
-- Tests run it on throw-away test schemas only.
BEGIN;

SET LOCAL lock_timeout = '10s';

DO $rollback$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM physical_schema_migrations WHERE id = '0016' AND name = 'physical_settlements') THEN
    RAISE EXCEPTION 'rollback 0016: migration 0016 is not recorded here';
  END IF;
  IF EXISTS (SELECT 1 FROM physical_schema_migrations WHERE id > '0016') THEN
    RAISE EXCEPTION 'rollback 0016 refused: a later migration is recorded; roll that back first';
  END IF;
END
$rollback$;

LOCK TABLE physical_rounds IN SHARE MODE;
LOCK TABLE physical_wins IN ACCESS EXCLUSIVE MODE;
LOCK TABLE physical_settlements IN ACCESS EXCLUSIVE MODE;
LOCK TABLE physical_claim_checks IN ACCESS EXCLUSIVE MODE;
DO $rollback$
BEGIN
  IF EXISTS (SELECT 1 FROM physical_rounds WHERE state IN ('selling', 'drawing', 'paused', 'win_pending', 'won')) THEN
    RAISE EXCEPTION 'rollback 0016 refused: finish or cancel every round first';
  END IF;
  IF EXISTS (SELECT 1 FROM physical_wins) OR EXISTS (SELECT 1 FROM physical_settlements) THEN
    RAISE EXCEPTION 'rollback 0016 refused: wins or settlements exist';
  END IF;
  IF EXISTS (SELECT 1 FROM physical_claim_checks WHERE round_state = 'won' OR result = 'winner') THEN
    RAISE EXCEPTION 'rollback 0016 refused: claim checks of a won round exist';
  END IF;
END
$rollback$;

DROP TRIGGER physical_declare_win_check ON physical_round_transitions;
DROP TABLE physical_settlements;
DROP TABLE physical_wins;
DROP FUNCTION physical_declare_commit_check();
DROP FUNCTION physical_check_declare(text);
DROP FUNCTION physical_settlements_insert_guard();
DROP FUNCTION physical_wins_insert_guard();
DROP FUNCTION physical_settlement_figures(bigint, integer, integer);
-- 0015's claim check rules, as 0015 wrote them.
ALTER TABLE physical_claim_checks DROP CONSTRAINT physical_claim_checks_patterns_ck;
ALTER TABLE physical_claim_checks ADD CONSTRAINT physical_claim_checks_patterns_ck CHECK (
  (result = 'candidate' AND physical_patterns_valid(patterns)) OR (result <> 'candidate' AND cardinality(patterns) = 0));
ALTER TABLE physical_claim_checks DROP CONSTRAINT physical_claim_checks_result_ck;
ALTER TABLE physical_claim_checks ADD CONSTRAINT physical_claim_checks_result_ck CHECK (result IN ('not_registered', 'not_sold', 'not_won', 'candidate'));
ALTER TABLE physical_claim_checks DROP CONSTRAINT physical_claim_checks_state_ck;
ALTER TABLE physical_claim_checks ADD CONSTRAINT physical_claim_checks_state_ck CHECK (round_state IN ('drawing', 'paused', 'win_pending'));
CREATE OR REPLACE FUNCTION physical_claim_result(rid text, num integer) RETURNS text
LANGUAGE sql STABLE AS $f$
  SELECT CASE
    WHEN NOT EXISTS (SELECT 1 FROM physical_rounds r JOIN physical_deck_cartelas dc ON dc.deck_id = r.deck_id AND dc.number = num WHERE r.id = rid) THEN 'not_registered'
    WHEN NOT EXISTS (SELECT 1 FROM physical_sales s WHERE s.round_id = rid AND s.cartela_number = num) THEN 'not_sold'
    WHEN EXISTS (SELECT 1 FROM physical_win_candidates w WHERE w.round_id = rid AND w.cartela_number = num) THEN 'candidate'
    ELSE 'not_won'
  END
$f$;

DELETE FROM physical_schema_migrations WHERE id = '0016' AND name = 'physical_settlements';

COMMIT;
