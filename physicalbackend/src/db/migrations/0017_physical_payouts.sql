-- 0017_physical_payouts.sql
-- W2 (P5-G): one payout per win, created pending in the transaction that confirms the win (docs/physical-bingo/RULES.md "Payouts").
-- The amount is the settlement's per-winner share; a request can never set it. Recording a payout as paid (pending -> paid, the
-- one allowed change) and closing the round are P5-H: until then a payout row never changes.
-- At COMMIT: every win has exactly one payout from the same transaction, and every payout has exactly one payout.created audit
-- record { payoutId, cartelaNumber, amountSantim } by the same actor.
--
-- Precondition: no live round (as 0015).
-- Rollback: src/db/rollback/0017_physical_payouts.rollback.sql, by hand only.
-- NEVER edit this file after it has been applied. Add a new migration instead.

LOCK TABLE physical_rounds IN SHARE MODE;

DO $pre$
BEGIN
  IF EXISTS (SELECT 1 FROM physical_rounds WHERE state IN ('selling', 'drawing', 'paused', 'win_pending', 'won')) THEN
    RAISE EXCEPTION 'finish or cancel every round before migration 0017' USING ERRCODE = 'object_not_in_prerequisite_state';
  END IF;
END
$pre$;

CREATE TABLE physical_payouts (
  id             text        NOT NULL,
  round_id       text        NOT NULL,
  cartela_number smallint    NOT NULL,
  amount_santim  bigint      NOT NULL,
  status         text        NOT NULL DEFAULT 'pending',
  created_by     text        NOT NULL,
  created_at     timestamptz NOT NULL DEFAULT now(),
  tx_id          xid8        NOT NULL DEFAULT pg_current_xact_id(),
  CONSTRAINT physical_payouts_pk PRIMARY KEY (id),
  CONSTRAINT physical_payouts_win_fk FOREIGN KEY (round_id, cartela_number) REFERENCES physical_wins (round_id, cartela_number) ON DELETE RESTRICT,
  CONSTRAINT physical_payouts_win_uq UNIQUE (round_id, cartela_number),
  CONSTRAINT physical_payouts_id_ck CHECK (id ~ '^[A-Za-z0-9_.:-]{1,64}$'),
  CONSTRAINT physical_payouts_amount_ck CHECK (amount_santim >= 0),
  CONSTRAINT physical_payouts_status_ck CHECK (status IN ('pending', 'paid')),
  CONSTRAINT physical_payouts_actor_ck CHECK (created_by ~ '^[A-Za-z0-9_.:-]{1,64}$')
);

-- No change at all until P5-H adds the single pending -> paid change.
CREATE TRIGGER physical_payouts_no_change BEFORE UPDATE OR DELETE ON physical_payouts
  FOR EACH ROW EXECUTE FUNCTION physical_no_change_guard();
CREATE TRIGGER physical_payouts_no_truncate BEFORE TRUNCATE ON physical_payouts
  FOR EACH STATEMENT EXECUTE FUNCTION physical_no_change_guard();

-- Created pending, by the transaction and actor of its win, for the settlement's per-winner share.
CREATE FUNCTION physical_payouts_insert_guard() RETURNS trigger
LANGUAGE plpgsql AS $f$
BEGIN
  PERFORM 1 FROM physical_rounds WHERE id = NEW.round_id FOR UPDATE;
  IF NOT EXISTS (SELECT 1 FROM physical_wins w
                  WHERE w.round_id = NEW.round_id AND w.cartela_number = NEW.cartela_number
                    AND w.tx_id = pg_current_xact_id() AND w.declared_by = NEW.created_by)
     OR NOT EXISTS (SELECT 1 FROM physical_settlements s
                     WHERE s.round_id = NEW.round_id AND s.tx_id = pg_current_xact_id() AND s.per_winner_santim = NEW.amount_santim)
     OR NEW.status IS DISTINCT FROM 'pending' THEN
    RAISE EXCEPTION 'physical_payouts: a payout is created pending, with its win and for the settlement''s per-winner share' USING ERRCODE = 'check_violation';
  END IF;
  NEW.created_at := now();
  NEW.tx_id := pg_current_xact_id();
  RETURN NEW;
END
$f$;
CREATE TRIGGER physical_payouts_insert_guard BEFORE INSERT ON physical_payouts
  FOR EACH ROW EXECUTE FUNCTION physical_payouts_insert_guard();

-- At COMMIT of a payout: exactly one payout.created record naming it.
CREATE FUNCTION physical_payouts_commit_check() RETURNS trigger
LANGUAGE plpgsql AS $f$
DECLARE
  n integer;
BEGIN
  SELECT count(*) INTO n FROM physical_audit a
   WHERE a.action = 'payout.created' AND a.xmin = pg_current_xact_id()::xid AND a.actor_id = NEW.created_by AND a.round_id = NEW.round_id
     AND (CASE WHEN a.action = 'payout.created' THEN a.payload::jsonb END) = jsonb_build_object(
           'payoutId', NEW.id, 'cartelaNumber', NEW.cartela_number, 'amountSantim', NEW.amount_santim);
  IF n <> 1 THEN
    RAISE EXCEPTION 'physical_payouts: payout % needs exactly one matching payout.created audit record from the same transaction (found %)', NEW.id, n
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NULL;
END
$f$;
CREATE CONSTRAINT TRIGGER physical_payouts_commit_check AFTER INSERT ON physical_payouts
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION physical_payouts_commit_check();

-- At COMMIT of a win: its one payout exists, from the same transaction.
CREATE FUNCTION physical_wins_payout_check() RETURNS trigger
LANGUAGE plpgsql AS $f$
BEGIN
  IF (SELECT count(*) FROM physical_payouts p
       WHERE p.round_id = NEW.round_id AND p.cartela_number = NEW.cartela_number AND p.tx_id = pg_current_xact_id()) <> 1 THEN
    RAISE EXCEPTION 'physical_payouts: win of cartela % in round % needs its pending payout in the same transaction', NEW.cartela_number, NEW.round_id
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NULL;
END
$f$;
CREATE CONSTRAINT TRIGGER physical_wins_payout_check AFTER INSERT ON physical_wins
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION physical_wins_payout_check();
