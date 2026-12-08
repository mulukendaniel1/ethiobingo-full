-- 0018_physical_refunds.sql
-- W2 (P5-G): refunds on every cancellation (docs/physical-bingo/RULES.md "Refunds" and "Cancelled rounds"). A cancel (selling,
-- drawing or paused) and the rejection of a detected win (reject_win) create, in the same transaction, exactly one refund per sale of
-- the round, for the full sale price, pending, with the cause round_cancelled or win_rejected. Sales never change. Recording a refund
-- as paid is P5-H: until then a refund row never changes.
-- At COMMIT: every new refund has exactly one refund.created audit record { refundId, saleId, cartelaNumber, amountSantim, cause };
-- every cancel or reject_win transition has exactly one refund per sale of its round from the same transaction; and a reject_win
-- has exactly one win.rejected record { command, from, to, version, reason } by its actor.
-- Rounds cancelled before this migration keep no refunds: the check applies to cancellations made from now on.
--
-- Precondition: no live round (as 0015).
-- Rollback: src/db/rollback/0018_physical_refunds.rollback.sql, by hand only.
-- NEVER edit this file after it has been applied. Add a new migration instead.

LOCK TABLE physical_rounds IN SHARE MODE;

DO $pre$
BEGIN
  IF EXISTS (SELECT 1 FROM physical_rounds WHERE state IN ('selling', 'drawing', 'paused', 'win_pending', 'won')) THEN
    RAISE EXCEPTION 'finish or cancel every round before migration 0018' USING ERRCODE = 'object_not_in_prerequisite_state';
  END IF;
END
$pre$;

CREATE TABLE physical_refunds (
  id             text        NOT NULL,
  round_id       text        NOT NULL,
  sale_id        text        NOT NULL,
  cartela_number smallint    NOT NULL,
  amount_santim  bigint      NOT NULL,
  cause          text        NOT NULL,
  status         text        NOT NULL DEFAULT 'pending',
  created_by     text        NOT NULL,
  created_at     timestamptz NOT NULL DEFAULT now(),
  tx_id          xid8        NOT NULL DEFAULT pg_current_xact_id(),
  CONSTRAINT physical_refunds_pk PRIMARY KEY (id),
  CONSTRAINT physical_refunds_round_fk FOREIGN KEY (round_id) REFERENCES physical_rounds (id) ON DELETE RESTRICT,
  CONSTRAINT physical_refunds_sale_fk FOREIGN KEY (sale_id) REFERENCES physical_sales (id) ON DELETE RESTRICT,
  CONSTRAINT physical_refunds_sale_uq UNIQUE (sale_id),
  CONSTRAINT physical_refunds_id_ck CHECK (id ~ '^[A-Za-z0-9_.:-]{1,64}$'),
  CONSTRAINT physical_refunds_number_ck CHECK (cartela_number BETWEEN 1 AND 400),
  CONSTRAINT physical_refunds_amount_ck CHECK (amount_santim > 0),
  CONSTRAINT physical_refunds_cause_ck CHECK (cause IN ('round_cancelled', 'win_rejected')),
  CONSTRAINT physical_refunds_status_ck CHECK (status IN ('pending', 'paid')),
  CONSTRAINT physical_refunds_actor_ck CHECK (created_by ~ '^[A-Za-z0-9_.:-]{1,64}$')
);

CREATE TRIGGER physical_refunds_no_change BEFORE UPDATE OR DELETE ON physical_refunds
  FOR EACH ROW EXECUTE FUNCTION physical_no_change_guard();
CREATE TRIGGER physical_refunds_no_truncate BEFORE TRUNCATE ON physical_refunds
  FOR EACH STATEMENT EXECUTE FUNCTION physical_no_change_guard();

-- Only the transaction and actor that cancelled the round (cancel or reject_win), for a sale of that round, at its full price, with
-- the cause of that move, pending.
CREATE FUNCTION physical_refunds_insert_guard() RETURNS trigger
LANGUAGE plpgsql AS $f$
DECLARE
  t physical_round_transitions%ROWTYPE;
BEGIN
  PERFORM 1 FROM physical_rounds WHERE id = NEW.round_id FOR UPDATE;
  SELECT * INTO t FROM physical_round_transitions
   WHERE round_id = NEW.round_id AND command IN ('cancel', 'reject_win') AND tx_id = pg_current_xact_id();
  IF NOT FOUND OR t.actor_id IS DISTINCT FROM NEW.created_by
     OR NEW.cause IS DISTINCT FROM (CASE t.command WHEN 'cancel' THEN 'round_cancelled' ELSE 'win_rejected' END)
     OR NOT EXISTS (SELECT 1 FROM physical_sales s
                     WHERE s.id = NEW.sale_id AND s.round_id = NEW.round_id AND s.cartela_number = NEW.cartela_number AND s.price_santim = NEW.amount_santim)
     OR NEW.status IS DISTINCT FROM 'pending' THEN
    RAISE EXCEPTION 'physical_refunds: a refund is created pending, by the cancellation of its round, for one of its sales at the full price'
      USING ERRCODE = 'check_violation';
  END IF;
  NEW.created_at := now();
  NEW.tx_id := pg_current_xact_id();
  RETURN NEW;
END
$f$;
CREATE TRIGGER physical_refunds_insert_guard BEFORE INSERT ON physical_refunds
  FOR EACH ROW EXECUTE FUNCTION physical_refunds_insert_guard();

-- At COMMIT of a refund: exactly one refund.created record naming it.
CREATE FUNCTION physical_refunds_commit_check() RETURNS trigger
LANGUAGE plpgsql AS $f$
DECLARE
  n integer;
BEGIN
  SELECT count(*) INTO n FROM physical_audit a
   WHERE a.action = 'refund.created' AND a.xmin = pg_current_xact_id()::xid AND a.actor_id = NEW.created_by AND a.round_id = NEW.round_id
     AND (CASE WHEN a.action = 'refund.created' THEN a.payload::jsonb END) = jsonb_build_object(
           'refundId', NEW.id, 'saleId', NEW.sale_id, 'cartelaNumber', NEW.cartela_number, 'amountSantim', NEW.amount_santim, 'cause', NEW.cause);
  IF n <> 1 THEN
    RAISE EXCEPTION 'physical_refunds: refund % needs exactly one matching refund.created audit record from the same transaction (found %)', NEW.id, n
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NULL;
END
$f$;
CREATE CONSTRAINT TRIGGER physical_refunds_commit_check AFTER INSERT ON physical_refunds
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION physical_refunds_commit_check();

-- At COMMIT of a cancellation: one refund per sale of the round, all from this transaction; a rejection also has its exact record.
CREATE FUNCTION physical_cancellation_check() RETURNS trigger
LANGUAGE plpgsql AS $f$
DECLARE
  cur xid8 := pg_current_xact_id();
  n   integer;
BEGIN
  IF NEW.command NOT IN ('cancel', 'reject_win') THEN
    RETURN NULL;
  END IF;
  IF (SELECT count(*) FROM physical_sales s WHERE s.round_id = NEW.round_id)
     <> (SELECT count(*) FROM physical_refunds r JOIN physical_sales s ON s.id = r.sale_id
          WHERE r.round_id = NEW.round_id AND s.round_id = NEW.round_id AND r.tx_id = cur) THEN
    RAISE EXCEPTION 'physical_refunds: the cancellation of round % needs exactly one refund per sale in the same transaction', NEW.round_id
      USING ERRCODE = 'check_violation';
  END IF;
  IF NEW.command = 'reject_win' THEN
    SELECT count(*) INTO n FROM physical_audit a
     WHERE a.action = 'win.rejected' AND a.xmin = cur::xid AND a.round_id = NEW.round_id AND a.actor_id = NEW.actor_id
       AND (CASE WHEN a.action = 'win.rejected' THEN a.payload::jsonb END) = jsonb_build_object(
             'command', 'reject_win', 'from', 'win_pending', 'to', 'cancelled', 'version', NEW.version, 'reason', NEW.reason);
    IF n <> 1 THEN
      RAISE EXCEPTION 'physical_rounds: the rejection of round % needs exactly one matching win.rejected audit record from the same transaction (found %)', NEW.round_id, n
        USING ERRCODE = 'check_violation';
    END IF;
  END IF;
  RETURN NULL;
END
$f$;
CREATE CONSTRAINT TRIGGER physical_cancellation_check AFTER INSERT ON physical_round_transitions
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION physical_cancellation_check();
