-- 0014_physical_win_pending.sql
-- W1b: the win_pending state and its moves (docs/physical-bingo/RULES.md "Finding and declaring winners", owner decisions D2 and D7).
-- The draw that completes a card moves the round drawing -> win_pending (detect_win); the main admin then confirms
-- (declare_win: win_pending -> won) or rejects (reject_win: win_pending -> cancelled, with a reason). drawing -> won is no longer a
-- move. Mirrors TRANSITIONS in src/domain/roundStateMachine.ts and COMMAND_AUDIT_ACTIONS in src/domain/roundHistory.ts.
-- The detection itself (candidates, the draw it belongs to) is checked by 0015 (W1c), not here.
--
-- Preconditions (the migration stops and changes nothing otherwise):
--   no live round: a round already drawing has balls that were never checked for winners (as 0008 and 0009, deploy between rounds);
--   no round declared won straight from drawing: such a history breaks the moves below and the history check at boot.
-- Rollback: src/db/rollback/0014_physical_win_pending.rollback.sql, by hand only.
-- NEVER edit this file after it has been applied. Add a new migration instead.

-- ---------------------------------------------------------------------------------------------------------------------------
-- 1. Keep writers out. Rounds first, then transitions: the order every writer uses.

LOCK TABLE physical_rounds IN ACCESS EXCLUSIVE MODE;
LOCK TABLE physical_round_transitions IN ACCESS EXCLUSIVE MODE;

DO $pre$
BEGIN
  IF EXISTS (SELECT 1 FROM physical_rounds WHERE state IN ('selling', 'drawing', 'paused', 'won')) THEN
    RAISE EXCEPTION 'finish or cancel every round before migration 0014' USING ERRCODE = 'object_not_in_prerequisite_state';
  END IF;
  IF EXISTS (SELECT 1 FROM physical_round_transitions WHERE command = 'declare_win' AND from_state = 'drawing') THEN
    RAISE EXCEPTION '0014: a round was declared won straight from drawing, without winner detection'
      USING ERRCODE = 'object_not_in_prerequisite_state';
  END IF;
END
$pre$;

-- ---------------------------------------------------------------------------------------------------------------------------
-- 2. The moves and the audit actions that go with them.

-- The one command that moves a round from one state to another. NULL means the move is not allowed.
-- Mirrors TRANSITIONS in src/domain/roundStateMachine.ts.
CREATE OR REPLACE FUNCTION physical_round_command(from_state text, to_state text) RETURNS text
LANGUAGE sql IMMUTABLE AS $f$
  SELECT CASE
    WHEN from_state = 'selling'     AND to_state = 'drawing'     THEN 'start'
    WHEN from_state = 'drawing'     AND to_state = 'paused'      THEN 'pause'
    WHEN from_state = 'paused'      AND to_state = 'drawing'     THEN 'resume'
    WHEN from_state IN ('selling', 'drawing', 'paused') AND to_state = 'cancelled' THEN 'cancel'
    WHEN from_state = 'drawing'     AND to_state = 'win_pending' THEN 'detect_win'
    WHEN from_state = 'win_pending' AND to_state = 'won'         THEN 'declare_win'
    WHEN from_state = 'win_pending' AND to_state = 'cancelled'   THEN 'reject_win'
    WHEN from_state = 'won'         AND to_state = 'settled'     THEN 'settle'
    ELSE NULL
  END
$f$;

-- Audit actions that may accompany each command. Mirrors COMMAND_AUDIT_ACTIONS in src/domain/roundHistory.ts.
CREATE OR REPLACE FUNCTION physical_round_audit_actions(command text) RETURNS text[]
LANGUAGE sql IMMUTABLE AS $f$
  SELECT CASE command
    WHEN 'create'      THEN ARRAY['round.created']
    WHEN 'start'       THEN ARRAY['round.started']
    WHEN 'pause'       THEN ARRAY['round.paused', 'round.recovered']
    WHEN 'resume'      THEN ARRAY['round.resumed']
    WHEN 'cancel'      THEN ARRAY['round.cancelled']
    WHEN 'detect_win'  THEN ARRAY['win.detected']
    WHEN 'declare_win' THEN ARRAY['win.determined']
    WHEN 'reject_win'  THEN ARRAY['win.rejected']
    WHEN 'settle'      THEN ARRAY['settlement.computed']
    ELSE ARRAY[]::text[]
  END
$f$;

-- ---------------------------------------------------------------------------------------------------------------------------
-- 3. The state checks. A win_pending round has started and has not ended. physical_rounds_ended_ck and physical_rounds_reason_ck
-- stay as 0002 wrote them: declare_win ends the round (won), reject_win ends it cancelled, with a reason.

ALTER TABLE physical_rounds DROP CONSTRAINT physical_rounds_state_ck,
  ADD CONSTRAINT physical_rounds_state_ck CHECK (state IN ('selling', 'drawing', 'paused', 'win_pending', 'won', 'settled', 'cancelled'));
ALTER TABLE physical_rounds DROP CONSTRAINT physical_rounds_started_ck,
  ADD CONSTRAINT physical_rounds_started_ck CHECK (
    (state = 'selling' AND started_at IS NULL)
    OR state = 'cancelled'
    OR (state IN ('drawing', 'paused', 'win_pending', 'won', 'settled') AND started_at IS NOT NULL)
  );

-- ---------------------------------------------------------------------------------------------------------------------------
-- 4. One live round at a time. A round waiting for the win decision is live. Same set as LIVE_STATES in src/db/roundRepository.ts.

DROP INDEX physical_rounds_one_live;
CREATE UNIQUE INDEX physical_rounds_one_live ON physical_rounds ((true)) WHERE state IN ('selling', 'drawing', 'paused', 'win_pending', 'won');

-- ---------------------------------------------------------------------------------------------------------------------------
-- 5. At most one detection and one decision per round (the moves already imply it; this is the backstop).

CREATE UNIQUE INDEX physical_round_transitions_one_detect ON physical_round_transitions (round_id) WHERE command = 'detect_win';
CREATE UNIQUE INDEX physical_round_transitions_one_decision ON physical_round_transitions (round_id) WHERE command IN ('declare_win', 'reject_win');

-- ---------------------------------------------------------------------------------------------------------------------------
-- 6. The 0002 round update guard, verbatim except one line: a reason belongs to a cancellation or a rejected win.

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
  IF cmd NOT IN ('cancel', 'reject_win') AND NEW.cancel_reason IS DISTINCT FROM OLD.cancel_reason THEN
    RAISE EXCEPTION 'physical_rounds: a reason belongs to a cancellation only' USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END
$f$;

-- ---------------------------------------------------------------------------------------------------------------------------
-- 7. The 0002 commit check of a round, verbatim except one line: the cancel reason comes from the cancel or reject_win transition.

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
    SELECT reason INTO cancel_why FROM physical_round_transitions WHERE round_id = rid AND command IN ('cancel', 'reject_win');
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

-- ---------------------------------------------------------------------------------------------------------------------------
-- 8. The 0008 active deck guard, verbatim except the live states: the deck cannot change while a win waits for its decision.

CREATE OR REPLACE FUNCTION physical_active_deck_guard() RETURNS trigger
LANGUAGE plpgsql AS $f$
BEGIN
  IF NEW.singleton IS DISTINCT FROM OLD.singleton OR NEW.deck_id IS NULL OR NEW.deck_id IS NOT DISTINCT FROM OLD.deck_id
     OR NEW.version <> OLD.version + 1 OR NEW.changed_by IS NULL THEN
    RAISE EXCEPTION 'physical_active_deck: a change must name another deck, an actor, and raise the version by 1' USING ERRCODE = 'check_violation';
  END IF;
  IF EXISTS (SELECT 1 FROM physical_rounds WHERE state IN ('selling', 'drawing', 'paused', 'win_pending', 'won')) THEN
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

-- ---------------------------------------------------------------------------------------------------------------------------
-- 9. Prove the result before the migration commits.

DO $f$
DECLARE
  states   text[] := ARRAY['selling', 'drawing', 'paused', 'win_pending', 'won', 'settled', 'cancelled'];
  got      text[];
  expected text[] := ARRAY[
    'drawing>cancelled:cancel', 'drawing>paused:pause', 'drawing>win_pending:detect_win', 'paused>cancelled:cancel',
    'paused>drawing:resume', 'selling>cancelled:cancel', 'selling>drawing:start', 'win_pending>cancelled:reject_win',
    'win_pending>won:declare_win', 'won>settled:settle'];
BEGIN
  SELECT array_agg(f || '>' || t || ':' || physical_round_command(f, t) ORDER BY f, t) INTO got
    FROM unnest(states) f CROSS JOIN unnest(states) t
   WHERE physical_round_command(f, t) IS NOT NULL;
  IF got IS DISTINCT FROM expected THEN
    RAISE EXCEPTION '0014: the moves are %, expected %', got, expected USING ERRCODE = 'check_violation';
  END IF;
  IF EXISTS (SELECT 1 FROM physical_round_transitions
              WHERE NOT ((command = 'create' AND from_state IS NULL AND to_state = 'selling')
                         OR (from_state IS NOT NULL AND physical_round_command(from_state, to_state) = command))) THEN
    RAISE EXCEPTION '0014: an existing transition breaks physical_round_transitions_move_ck under the new moves' USING ERRCODE = 'check_violation';
  END IF;
  -- to_regclass follows the search_path, so only this schema's indexes count.
  IF to_regclass('physical_round_transitions_one_detect') IS NULL OR to_regclass('physical_round_transitions_one_decision') IS NULL
     OR coalesce(pg_get_indexdef(to_regclass('physical_rounds_one_live')), '') NOT LIKE '%win_pending%' THEN
    RAISE EXCEPTION '0014: the live round and the one detection / one decision indexes are missing' USING ERRCODE = 'check_violation';
  END IF;
END
$f$;
