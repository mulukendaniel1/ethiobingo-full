-- Rollback of migration 0014_physical_win_pending.sql. NEVER run automatically: it lives outside src/db/migrations, so the
-- migration runner never loads it. Run by hand, only with the owner's approval, after a verified pg_dump, with the backend STOPPED:
--   1. stop the backend (the runner refuses to start old code while 0014 is recorded, and new code needs 0014)
--   2. pg_dump, verified        3. this script        4. deploy the code without 0014        5. start
-- A failure (lock_timeout, any error) changes nothing: redeploy the new code and start it.
-- No row is ever deleted or changed, so it refuses when the 0014 rules are already in the data:
--   a round is live (as 0014 itself: change the rules between rounds only);
--   any round has ever been win_pending (a detect_win or reject_win transition): 0002's moves would reject that history.
-- Otherwise it restores, verbatim, what 0002 and 0008 wrote: the moves, the audit actions, the state and start checks, the live round
-- index, the round update guard, the round commit check and the active deck guard; it drops the two 0014 indexes; and it deletes
-- the 0014 row of physical_schema_migrations, so a later start with 0014 in the code applies it again.
-- test/pg.winPending.test.ts runs it on throw-away test schemas only.
BEGIN;

SET LOCAL lock_timeout = '10s';

DO $rollback$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM physical_schema_migrations WHERE id = '0014' AND name = 'physical_win_pending') THEN
    RAISE EXCEPTION 'rollback 0014: migration 0014 is not recorded here';
  END IF;
  IF EXISTS (SELECT 1 FROM physical_schema_migrations WHERE id > '0014') THEN
    RAISE EXCEPTION 'rollback 0014 refused: a later migration is recorded; roll that back first';
  END IF;
END
$rollback$;

LOCK TABLE physical_rounds IN ACCESS EXCLUSIVE MODE;
LOCK TABLE physical_round_transitions IN ACCESS EXCLUSIVE MODE;

DO $rollback$
BEGIN
  IF EXISTS (SELECT 1 FROM physical_rounds WHERE state IN ('selling', 'drawing', 'paused', 'win_pending', 'won')) THEN
    RAISE EXCEPTION 'rollback 0014 refused: finish or cancel every round first';
  END IF;
  IF EXISTS (SELECT 1 FROM physical_round_transitions WHERE command IN ('detect_win', 'reject_win')) THEN
    RAISE EXCEPTION 'rollback 0014 refused: a round has been win_pending; its history needs the 0014 moves';
  END IF;
  IF EXISTS (SELECT 1 FROM physical_audit WHERE action IN ('win.detected', 'win.rejected')) THEN
    RAISE EXCEPTION 'rollback 0014 refused: the audit chain holds a win.detected or win.rejected record';
  END IF;
END
$rollback$;

-- The 0002 functions, verbatim.
CREATE OR REPLACE FUNCTION physical_round_command(from_state text, to_state text) RETURNS text
LANGUAGE sql IMMUTABLE AS $f$
  SELECT CASE
    WHEN from_state = 'selling' AND to_state = 'drawing'   THEN 'start'
    WHEN from_state = 'drawing' AND to_state = 'paused'    THEN 'pause'
    WHEN from_state = 'paused'  AND to_state = 'drawing'   THEN 'resume'
    WHEN from_state IN ('selling', 'drawing', 'paused') AND to_state = 'cancelled' THEN 'cancel'
    WHEN from_state = 'drawing' AND to_state = 'won'       THEN 'declare_win'
    WHEN from_state = 'won'     AND to_state = 'settled'   THEN 'settle'
    ELSE NULL
  END
$f$;

CREATE OR REPLACE FUNCTION physical_round_audit_actions(command text) RETURNS text[]
LANGUAGE sql IMMUTABLE AS $f$
  SELECT CASE command
    WHEN 'create'      THEN ARRAY['round.created']
    WHEN 'start'       THEN ARRAY['round.started']
    WHEN 'pause'       THEN ARRAY['round.paused', 'round.recovered']
    WHEN 'resume'      THEN ARRAY['round.resumed']
    WHEN 'cancel'      THEN ARRAY['round.cancelled']
    WHEN 'declare_win' THEN ARRAY['win.determined']
    WHEN 'settle'      THEN ARRAY['settlement.computed']
    ELSE ARRAY[]::text[]
  END
$f$;

CREATE OR REPLACE FUNCTION physical_rounds_update_guard() RETURNS trigger
LANGUAGE plpgsql AS $f$
DECLARE
  cmd text;
BEGIN
  IF NEW.id <> OLD.id OR NEW.round_number <> OLD.round_number OR NEW.draw_mode <> OLD.draw_mode
     OR NEW.price_santim <> OLD.price_santim OR NEW.winners_bp <> OLD.winners_bp OR NEW.operator_bp <> OLD.operator_bp
     OR NEW.player_limit <> OLD.player_limit OR NEW.created_at <> OLD.created_at OR NEW.created_by <> OLD.created_by THEN
    RAISE EXCEPTION 'physical_rounds: id, number, mode, price, split, player limit and creation data never change' USING ERRCODE = 'check_violation';
  END IF;
  IF NEW.state = OLD.state THEN
    RAISE EXCEPTION 'physical_rounds: an update must change the state' USING ERRCODE = 'check_violation';
  END IF;
  cmd := physical_round_command(OLD.state, NEW.state);
  IF cmd IS NULL THEN
    RAISE EXCEPTION 'physical_rounds: a round cannot move from % to %', OLD.state, NEW.state USING ERRCODE = 'check_violation';
  END IF;
  IF NEW.version <> OLD.version + 1 THEN
    RAISE EXCEPTION 'physical_rounds: version must grow by exactly 1' USING ERRCODE = 'check_violation';
  END IF;
  IF cmd <> 'start' AND (NEW.started_at IS DISTINCT FROM OLD.started_at
     OR NEW.ball_order IS DISTINCT FROM OLD.ball_order
     OR NEW.order_salt IS DISTINCT FROM OLD.order_salt
     OR NEW.order_commitment IS DISTINCT FROM OLD.order_commitment) THEN
    RAISE EXCEPTION 'physical_rounds: start time and ball order are fixed once the round has started' USING ERRCODE = 'check_violation';
  END IF;
  IF OLD.ended_at IS NOT NULL AND NEW.ended_at IS DISTINCT FROM OLD.ended_at THEN
    RAISE EXCEPTION 'physical_rounds: end time never changes' USING ERRCODE = 'check_violation';
  END IF;
  IF cmd <> 'cancel' AND NEW.cancel_reason IS DISTINCT FROM OLD.cancel_reason THEN
    RAISE EXCEPTION 'physical_rounds: a reason belongs to a cancellation only' USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END
$f$;

CREATE OR REPLACE FUNCTION physical_check_round(rid text) RETURNS void
LANGUAGE plpgsql AS $f$
DECLARE
  r          physical_rounds%ROWTYPE;
  last_state text;
  n          integer;
  mine       integer;
  covered    integer;
  audits     integer;
  cur        xid8 := pg_current_xact_id();
  cancel_why text;
BEGIN
  SELECT * INTO r FROM physical_rounds WHERE id = rid;
  IF NOT FOUND THEN
    RETURN;
  END IF;
  SELECT to_state INTO last_state FROM physical_round_transitions WHERE round_id = rid ORDER BY id DESC LIMIT 1;
  SELECT count(*) INTO n FROM physical_round_transitions WHERE round_id = rid;
  IF last_state IS DISTINCT FROM r.state OR n <> r.version THEN
    RAISE EXCEPTION 'physical_rounds: round % (state %, version %) does not match its transition history (% rows, last %)',
      rid, r.state, r.version, n, last_state USING ERRCODE = 'check_violation';
  END IF;
  IF r.state = 'cancelled' THEN
    SELECT reason INTO cancel_why FROM physical_round_transitions WHERE round_id = rid AND command = 'cancel';
    IF cancel_why IS DISTINCT FROM r.cancel_reason THEN
      RAISE EXCEPTION 'physical_rounds: the cancel reason must match the cancel transition' USING ERRCODE = 'check_violation';
    END IF;
  END IF;

  SELECT count(*) INTO mine FROM physical_round_transitions WHERE round_id = rid AND tx_id = cur;
  IF mine > 0 THEN
    SELECT count(*) INTO covered FROM physical_round_transitions t
     WHERE t.round_id = rid AND t.tx_id = cur
       AND EXISTS (SELECT 1 FROM physical_audit a
                    WHERE a.round_id = rid AND a.xmin = cur::xid AND a.actor_id = t.actor_id
                      AND a.action = ANY (physical_round_audit_actions(t.command)));
    SELECT count(*) INTO audits FROM physical_audit a
     WHERE a.round_id = rid AND a.xmin = cur::xid
       AND a.action = ANY (SELECT unnest(physical_round_audit_actions(t.command)) FROM physical_round_transitions t WHERE t.round_id = rid AND t.tx_id = cur);
    IF covered <> mine OR audits < mine THEN
      RAISE EXCEPTION 'physical_rounds: round % changed without a matching audit record from the same transaction', rid USING ERRCODE = 'check_violation';
    END IF;
  END IF;
END
$f$;

-- The 0008 function, verbatim.
CREATE OR REPLACE FUNCTION physical_active_deck_guard() RETURNS trigger
LANGUAGE plpgsql AS $f$
BEGIN
  IF NEW.singleton IS DISTINCT FROM OLD.singleton OR NEW.deck_id IS NULL OR NEW.deck_id IS NOT DISTINCT FROM OLD.deck_id
     OR NEW.version <> OLD.version + 1 OR NEW.changed_by IS NULL THEN
    RAISE EXCEPTION 'physical_active_deck: a change must name another deck, an actor, and raise the version by 1' USING ERRCODE = 'check_violation';
  END IF;
  IF EXISTS (SELECT 1 FROM physical_rounds WHERE state IN ('selling', 'drawing', 'paused', 'won')) THEN
    RAISE EXCEPTION 'physical_active_deck: the active deck cannot change while a round is live' USING ERRCODE = 'check_violation',
      CONSTRAINT = 'physical_active_deck_no_live_round';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM physical_card_decks WHERE id = NEW.deck_id AND retired_at IS NULL) THEN
    RAISE EXCEPTION 'physical_active_deck: deck % does not exist or is retired', NEW.deck_id USING ERRCODE = 'check_violation';
  END IF;
  NEW.changed_at := now();
  NEW.tx_id := pg_current_xact_id();
  RETURN NEW;
END
$f$;

-- The 0002 checks and index, verbatim.
ALTER TABLE physical_rounds DROP CONSTRAINT physical_rounds_state_ck,
  ADD CONSTRAINT physical_rounds_state_ck CHECK (state IN ('selling', 'drawing', 'paused', 'won', 'settled', 'cancelled'));
ALTER TABLE physical_rounds DROP CONSTRAINT physical_rounds_started_ck,
  ADD CONSTRAINT physical_rounds_started_ck CHECK (
    (state = 'selling' AND started_at IS NULL)
    OR state = 'cancelled'
    OR (state IN ('drawing', 'paused', 'won', 'settled') AND started_at IS NOT NULL)
  );
DROP INDEX physical_rounds_one_live;
CREATE UNIQUE INDEX physical_rounds_one_live ON physical_rounds ((true)) WHERE state IN ('selling', 'drawing', 'paused', 'won');

DROP INDEX physical_round_transitions_one_detect;
DROP INDEX physical_round_transitions_one_decision;

DELETE FROM physical_schema_migrations WHERE id = '0014' AND name = 'physical_win_pending';

COMMIT;
