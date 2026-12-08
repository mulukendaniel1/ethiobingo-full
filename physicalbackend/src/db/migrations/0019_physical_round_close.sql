-- 0019_physical_round_close.sql
-- P5-H: recording payouts and refunds as paid, and closing a won round (docs/physical-bingo/RULES.md "Payouts" and "Refunds").
--
-- Payouts (0017) and refunds (0018) get the one change their migrations kept for this stage: pending -> paid. Recording names the
-- main admin who paid (paid_by), the request that did it (paid_request_id, a clientRequestId, unique per table: a repeat returns the
-- original record, a different request on a paid record is refused by the service) and the transaction (paid_tx_id). A paid record
-- never changes again; delete and truncate stay refused. A payout is recorded paid only while its round is won (before the close);
-- a refund belongs to a cancelled round, which is final.
-- At COMMIT of every recording: exactly one payout.paid { payoutId, cartelaNumber, amountSantim, clientRequestId } (or refund.paid
-- { refundId, cartelaNumber, amountSantim, clientRequestId }) audit record by the same actor in the same transaction.
-- Closing: the round's settle move (won -> settled, physical_round_command in 0014), audited settlement.computed as 0002 and 0014
-- already require, plus its own round.closed audit record { roundId, from, to, version } (owner decision, 2026-12-08). At COMMIT of
-- a settle: the round has its settlement and payouts, every payout is paid, and exactly one matching round.closed record by the
-- settle's actor comes from the same transaction. One settle per round.
--
-- Precondition: no live round (as 0015 to 0018).
-- Rollback: src/db/rollback/0019_physical_round_close.rollback.sql, by hand only.
-- NEVER edit this file after it has been applied. Add a new migration instead.

-- ---------------------------------------------------------------------------------------------------------------------------
-- 1. Keep writers out; refuse while a round is live.

LOCK TABLE physical_rounds IN SHARE MODE;
LOCK TABLE physical_payouts IN ACCESS EXCLUSIVE MODE;
LOCK TABLE physical_refunds IN ACCESS EXCLUSIVE MODE;

DO $pre$
BEGIN
  IF EXISTS (SELECT 1 FROM physical_rounds WHERE state IN ('selling', 'drawing', 'paused', 'win_pending', 'won')) THEN
    RAISE EXCEPTION 'finish or cancel every round before migration 0019' USING ERRCODE = 'object_not_in_prerequisite_state';
  END IF;
END
$pre$;

-- ---------------------------------------------------------------------------------------------------------------------------
-- 2. The paid columns. Pending: all empty. Paid: all set.

ALTER TABLE physical_payouts
  ADD COLUMN paid_by         text,
  ADD COLUMN paid_at         timestamptz,
  ADD COLUMN paid_request_id text,
  ADD COLUMN paid_tx_id      xid8,
  ADD CONSTRAINT physical_payouts_paid_ck CHECK (
    (status = 'pending' AND paid_by IS NULL AND paid_at IS NULL AND paid_request_id IS NULL AND paid_tx_id IS NULL)
    OR (status = 'paid' AND paid_by IS NOT NULL AND paid_at IS NOT NULL AND paid_request_id IS NOT NULL AND paid_tx_id IS NOT NULL)),
  ADD CONSTRAINT physical_payouts_paid_by_ck CHECK (paid_by IS NULL OR paid_by ~ '^[A-Za-z0-9_.:-]{1,64}$'),
  ADD CONSTRAINT physical_payouts_request_ck CHECK (paid_request_id IS NULL OR paid_request_id ~ '^[A-Za-z0-9_-]{8,64}$');
CREATE UNIQUE INDEX physical_payouts_request_uq ON physical_payouts (paid_request_id) WHERE paid_request_id IS NOT NULL;

ALTER TABLE physical_refunds
  ADD COLUMN paid_by         text,
  ADD COLUMN paid_at         timestamptz,
  ADD COLUMN paid_request_id text,
  ADD COLUMN paid_tx_id      xid8,
  ADD CONSTRAINT physical_refunds_paid_ck CHECK (
    (status = 'pending' AND paid_by IS NULL AND paid_at IS NULL AND paid_request_id IS NULL AND paid_tx_id IS NULL)
    OR (status = 'paid' AND paid_by IS NOT NULL AND paid_at IS NOT NULL AND paid_request_id IS NOT NULL AND paid_tx_id IS NOT NULL)),
  ADD CONSTRAINT physical_refunds_paid_by_ck CHECK (paid_by IS NULL OR paid_by ~ '^[A-Za-z0-9_.:-]{1,64}$'),
  ADD CONSTRAINT physical_refunds_request_ck CHECK (paid_request_id IS NULL OR paid_request_id ~ '^[A-Za-z0-9_-]{8,64}$');
CREATE UNIQUE INDEX physical_refunds_request_uq ON physical_refunds (paid_request_id) WHERE paid_request_id IS NOT NULL;

-- ---------------------------------------------------------------------------------------------------------------------------
-- 3. The one change: pending -> paid. Delete and truncate stay refused (the truncate triggers of 0017 and 0018 stay).

DROP TRIGGER physical_payouts_no_change ON physical_payouts;
CREATE TRIGGER physical_payouts_no_delete BEFORE DELETE ON physical_payouts
  FOR EACH ROW EXECUTE FUNCTION physical_no_change_guard();
DROP TRIGGER physical_refunds_no_change ON physical_refunds;
CREATE TRIGGER physical_refunds_no_delete BEFORE DELETE ON physical_refunds
  FOR EACH ROW EXECUTE FUNCTION physical_no_change_guard();

-- Shared by both tables: only status, paid_by and paid_request_id may be set, once, from pending to paid; the round row is locked
-- first (the order every writer uses) and must be in the state the record belongs to.
CREATE FUNCTION physical_money_paid_guard() RETURNS trigger
LANGUAGE plpgsql AS $f$
DECLARE
  st   text;
  want text := CASE TG_TABLE_NAME WHEN 'physical_payouts' THEN 'won' ELSE 'cancelled' END;
BEGIN
  SELECT state INTO st FROM physical_rounds WHERE id = OLD.round_id FOR UPDATE;
  IF OLD.status IS DISTINCT FROM 'pending' OR NEW.status IS DISTINCT FROM 'paid'
     OR (to_jsonb(NEW) - ARRAY['status', 'paid_by', 'paid_at', 'paid_request_id', 'paid_tx_id'])
        IS DISTINCT FROM (to_jsonb(OLD) - ARRAY['status', 'paid_by', 'paid_at', 'paid_request_id', 'paid_tx_id'])
     OR NEW.paid_by IS NULL OR NEW.paid_request_id IS NULL THEN
    RAISE EXCEPTION '%: the only change is pending -> paid, with who paid and the request; a paid record never changes', TG_TABLE_NAME
      USING ERRCODE = 'check_violation';
  END IF;
  IF st IS DISTINCT FROM want THEN
    RAISE EXCEPTION '%: a record of round % is paid only while the round is % (it is %)', TG_TABLE_NAME, OLD.round_id, want, st
      USING ERRCODE = 'check_violation';
  END IF;
  NEW.paid_at := now();
  NEW.paid_tx_id := pg_current_xact_id();
  RETURN NEW;
END
$f$;
CREATE TRIGGER physical_payouts_paid_guard BEFORE UPDATE ON physical_payouts
  FOR EACH ROW EXECUTE FUNCTION physical_money_paid_guard();
CREATE TRIGGER physical_refunds_paid_guard BEFORE UPDATE ON physical_refunds
  FOR EACH ROW EXECUTE FUNCTION physical_money_paid_guard();

-- At COMMIT of a recording: exactly one matching payout.paid / refund.paid record by the payer, from the same transaction.
CREATE FUNCTION physical_money_paid_commit_check() RETURNS trigger
LANGUAGE plpgsql AS $f$
DECLARE
  act  text := CASE TG_TABLE_NAME WHEN 'physical_payouts' THEN 'payout.paid' ELSE 'refund.paid' END;
  body jsonb := CASE TG_TABLE_NAME
                  WHEN 'physical_payouts' THEN jsonb_build_object('payoutId', NEW.id, 'cartelaNumber', NEW.cartela_number,
                                                                  'amountSantim', NEW.amount_santim, 'clientRequestId', NEW.paid_request_id)
                  ELSE jsonb_build_object('refundId', NEW.id, 'cartelaNumber', NEW.cartela_number,
                                          'amountSantim', NEW.amount_santim, 'clientRequestId', NEW.paid_request_id)
                END;
  n    integer;
BEGIN
  SELECT count(*) INTO n FROM physical_audit a
   WHERE a.action = act AND a.xmin = pg_current_xact_id()::xid AND a.actor_id = NEW.paid_by AND a.round_id = NEW.round_id
     AND (CASE WHEN a.action = act THEN a.payload::jsonb END) = body;
  IF n <> 1 THEN
    RAISE EXCEPTION '%: record % needs exactly one matching % audit record from the same transaction (found %)', TG_TABLE_NAME, NEW.id, act, n
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NULL;
END
$f$;
CREATE CONSTRAINT TRIGGER physical_payouts_paid_commit_check AFTER UPDATE ON physical_payouts
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION physical_money_paid_commit_check();
CREATE CONSTRAINT TRIGGER physical_refunds_paid_commit_check AFTER UPDATE ON physical_refunds
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION physical_money_paid_commit_check();

-- ---------------------------------------------------------------------------------------------------------------------------
-- 4. Closing: one settle per round, only when every payout is paid, and always with its round.closed audit record.

CREATE UNIQUE INDEX physical_round_transitions_one_settle ON physical_round_transitions (round_id) WHERE command = 'settle';

CREATE FUNCTION physical_settle_commit_check() RETURNS trigger
LANGUAGE plpgsql AS $f$
DECLARE
  n integer;
BEGIN
  IF NEW.command <> 'settle' THEN
    RETURN NULL;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM physical_settlements s WHERE s.round_id = NEW.round_id)
     OR NOT EXISTS (SELECT 1 FROM physical_payouts p WHERE p.round_id = NEW.round_id)
     OR EXISTS (SELECT 1 FROM physical_payouts p WHERE p.round_id = NEW.round_id AND p.status <> 'paid') THEN
    RAISE EXCEPTION 'physical_rounds: round % is closed only with its settlement and every payout paid', NEW.round_id
      USING ERRCODE = 'check_violation';
  END IF;
  SELECT count(*) INTO n FROM physical_audit a
   WHERE a.action = 'round.closed' AND a.xmin = pg_current_xact_id()::xid AND a.actor_id = NEW.actor_id AND a.round_id = NEW.round_id
     AND (CASE WHEN a.action = 'round.closed' THEN a.payload::jsonb END)
         = jsonb_build_object('roundId', NEW.round_id, 'from', NEW.from_state, 'to', NEW.to_state, 'version', NEW.version);
  IF n <> 1 THEN
    RAISE EXCEPTION 'physical_rounds: the close of round % needs exactly one matching round.closed audit record from the same transaction (found %)', NEW.round_id, n
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NULL;
END
$f$;
CREATE CONSTRAINT TRIGGER physical_settle_check AFTER INSERT ON physical_round_transitions
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION physical_settle_commit_check();
