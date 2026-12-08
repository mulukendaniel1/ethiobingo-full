-- Rollback of migration 0019_physical_round_close.sql. NEVER run automatically: it lives outside src/db/migrations, so the
-- migration runner never loads it. Run by hand, only with the owner's approval, after a verified pg_dump, with the backend STOPPED:
--   1. stop the backend    2. pg_dump, verified    3. this script    4. deploy the code without 0019    5. start
-- A failure (lock_timeout, any error) changes nothing: redeploy the new code and start it.
-- No row is ever deleted or changed, so it refuses while a round is live, once any payout or refund is recorded paid, or once any
-- round is closed (settled). Otherwise it removes what 0019 created, restores the 0017 and 0018 no-change triggers, and deletes the
-- 0019 row of physical_schema_migrations, so a later start with 0019 in the code applies it again.
-- Tests run it on throw-away test schemas only.
BEGIN;

SET LOCAL lock_timeout = '10s';

DO $rollback$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM physical_schema_migrations WHERE id = '0019' AND name = 'physical_round_close') THEN
    RAISE EXCEPTION 'rollback 0019: migration 0019 is not recorded here';
  END IF;
  IF EXISTS (SELECT 1 FROM physical_schema_migrations WHERE id > '0019') THEN
    RAISE EXCEPTION 'rollback 0019 refused: a later migration is recorded; roll that back first';
  END IF;
END
$rollback$;

LOCK TABLE physical_rounds IN SHARE MODE;
LOCK TABLE physical_round_transitions IN SHARE MODE;
LOCK TABLE physical_payouts IN ACCESS EXCLUSIVE MODE;
LOCK TABLE physical_refunds IN ACCESS EXCLUSIVE MODE;
DO $rollback$
BEGIN
  IF EXISTS (SELECT 1 FROM physical_rounds WHERE state IN ('selling', 'drawing', 'paused', 'win_pending', 'won')) THEN
    RAISE EXCEPTION 'rollback 0019 refused: finish or cancel every round first';
  END IF;
  IF EXISTS (SELECT 1 FROM physical_payouts WHERE status <> 'pending') OR EXISTS (SELECT 1 FROM physical_refunds WHERE status <> 'pending') THEN
    RAISE EXCEPTION 'rollback 0019 refused: payouts or refunds are recorded paid';
  END IF;
  IF EXISTS (SELECT 1 FROM physical_round_transitions WHERE command = 'settle') THEN
    RAISE EXCEPTION 'rollback 0019 refused: a round is closed';
  END IF;
END
$rollback$;

DROP TRIGGER physical_settle_check ON physical_round_transitions;
DROP INDEX physical_round_transitions_one_settle;
DROP FUNCTION physical_settle_commit_check();

DROP TRIGGER physical_payouts_paid_commit_check ON physical_payouts;
DROP TRIGGER physical_refunds_paid_commit_check ON physical_refunds;
DROP TRIGGER physical_payouts_paid_guard ON physical_payouts;
DROP TRIGGER physical_refunds_paid_guard ON physical_refunds;
DROP FUNCTION physical_money_paid_commit_check();
DROP FUNCTION physical_money_paid_guard();
DROP TRIGGER physical_payouts_no_delete ON physical_payouts;
DROP TRIGGER physical_refunds_no_delete ON physical_refunds;
CREATE TRIGGER physical_payouts_no_change BEFORE UPDATE OR DELETE ON physical_payouts
  FOR EACH ROW EXECUTE FUNCTION physical_no_change_guard();
CREATE TRIGGER physical_refunds_no_change BEFORE UPDATE OR DELETE ON physical_refunds
  FOR EACH ROW EXECUTE FUNCTION physical_no_change_guard();

DROP INDEX physical_payouts_request_uq;
DROP INDEX physical_refunds_request_uq;
ALTER TABLE physical_payouts
  DROP CONSTRAINT physical_payouts_paid_ck, DROP CONSTRAINT physical_payouts_paid_by_ck, DROP CONSTRAINT physical_payouts_request_ck,
  DROP COLUMN paid_by, DROP COLUMN paid_at, DROP COLUMN paid_request_id, DROP COLUMN paid_tx_id;
ALTER TABLE physical_refunds
  DROP CONSTRAINT physical_refunds_paid_ck, DROP CONSTRAINT physical_refunds_paid_by_ck, DROP CONSTRAINT physical_refunds_request_ck,
  DROP COLUMN paid_by, DROP COLUMN paid_at, DROP COLUMN paid_request_id, DROP COLUMN paid_tx_id;

DELETE FROM physical_schema_migrations WHERE id = '0019' AND name = 'physical_round_close';

COMMIT;
