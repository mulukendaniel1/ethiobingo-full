-- 0009_physical_round_rules.sql
-- Stage P5-C: the round rules fixed before the first draw.
--   1. The winning patterns. A main admin selects 1 to 13 of the 13 patterns for each round, PIN-protected, while it is selling.
--      Every save is a new revision; the current selection is the highest revision. A round cannot start without one, and after
--      the start no revision can be added.
--   2. The automatic draw interval. When an auto round starts, the database copies the approved auto_draw_interval_ms setting (4000
--      ms when none was approved) into the round. It never changes afterwards. No client sends it.
--
-- Patterns (same ids, order and positions as src/domain/patterns.ts; test/pg.pattern.test.ts compares them). Positions follow the
-- card layout of 0008: position = 5 x row + column, columns B I N G O, position 12 is the free centre.
--
-- Interval snapshot (plan P5-C v2, section 1). The start trigger reads the setting row FOR SHARE, after the start already holds the
-- round row. A setting change locks the same row FOR UPDATE and never takes a round row, so the two are serialized without a deadlock:
-- a start that waited for a change gets the committed new value; a change that waited for a start applies from the next round. With
-- no row yet (never approved) nothing can be locked: a first approval committed while a start runs applies from the next round
-- (owner decision C-1a). The triggers are SECURITY INVOKER: the role that starts a round needs SELECT and UPDATE on physical_settings.
--
-- Same transaction is proven with the xid8 tx_id column and the audit row's xmin, exactly as in 0002 and 0008. Every CHECK tests
-- IS NOT NULL explicitly where NULL could slip through.
-- Legacy data: rounds created before this migration keep draw_interval_ms NULL and have no pattern selection. This migration refuses
-- to run while any round is live, so every legacy round is final and never starts again.
-- NEVER edit this file after it has been applied. Add a new migration instead.

-- ---------------------------------------------------------------------------------------------------------------------------
-- Precondition: no live round. Round writers are kept out until this transaction ends (as 0005 and 0008).

LOCK TABLE physical_rounds IN SHARE MODE;

DO $pre$
BEGIN
  IF EXISTS (SELECT 1 FROM physical_rounds WHERE state IN ('selling', 'drawing', 'paused', 'won')) THEN
    RAISE EXCEPTION 'finish or cancel every round before migration 0009' USING ERRCODE = 'object_not_in_prerequisite_state';
  END IF;
END
$pre$;

-- ---------------------------------------------------------------------------------------------------------------------------
-- Helper functions

-- The 13 pattern ids in canonical order.
CREATE FUNCTION physical_pattern_codes() RETURNS text[]
LANGUAGE sql IMMUTABLE AS $f$
  SELECT ARRAY['row1', 'row2', 'row3', 'row4', 'row5', 'colB', 'colI', 'colN', 'colG', 'colO', 'diag1', 'diag2', 'corners']::text[]
$f$;

-- The positions of one pattern, ascending; NULL for an unknown id. For later stages that check a card in SQL (P5-F).
CREATE FUNCTION physical_pattern_positions(code text) RETURNS smallint[]
LANGUAGE sql IMMUTABLE AS $f$
  SELECT (CASE code
    WHEN 'row1' THEN '{0,1,2,3,4}'
    WHEN 'row2' THEN '{5,6,7,8,9}'
    WHEN 'row3' THEN '{10,11,12,13,14}'
    WHEN 'row4' THEN '{15,16,17,18,19}'
    WHEN 'row5' THEN '{20,21,22,23,24}'
    WHEN 'colB' THEN '{0,5,10,15,20}'
    WHEN 'colI' THEN '{1,6,11,16,21}'
    WHEN 'colN' THEN '{2,7,12,17,22}'
    WHEN 'colG' THEN '{3,8,13,18,23}'
    WHEN 'colO' THEN '{4,9,14,19,24}'
    WHEN 'diag1' THEN '{0,6,12,18,24}'
    WHEN 'diag2' THEN '{4,8,12,16,20}'
    WHEN 'corners' THEN '{0,4,20,24}'
  END)::smallint[]
$f$;

-- The automatic draw interval used when no value was approved. The only SQL copy of the default: test/pg.interval.test.ts compares it
-- with SETTING_RULES.auto_draw_interval_ms.fallback and AUTO_DRAW_INTERVAL_DEFAULT_MS (src/domain/settings.ts).
CREATE FUNCTION physical_auto_draw_interval_default() RETURNS integer
LANGUAGE sql IMMUTABLE AS $f$
  SELECT 4000
$f$;

-- True when the array is a valid stored selection: 1 to 13 known ids, distinct, in canonical order. It equals the canonical list
-- filtered by itself, which leaves out unknown ids, NULLs and repeats.
CREATE FUNCTION physical_patterns_valid(p text[]) RETURNS boolean
LANGUAGE sql IMMUTABLE AS $f$
  SELECT COALESCE(
    p IS NOT NULL
    AND array_ndims(p) = 1
    AND array_lower(p, 1) = 1
    AND cardinality(p) BETWEEN 1 AND 13
    AND p = ARRAY(SELECT c FROM unnest(physical_pattern_codes()) WITH ORDINALITY AS t(c, i) WHERE c = ANY (p) ORDER BY i),
    false)
$f$;

-- ---------------------------------------------------------------------------------------------------------------------------
-- physical_round_patterns: the pattern selection of a round, one row per saved revision. Never changed or removed.

CREATE TABLE physical_round_patterns (
  round_id          text        NOT NULL,
  revision          integer     NOT NULL,
  patterns          text[]      NOT NULL,
  set_by            text        NOT NULL,
  set_at            timestamptz NOT NULL DEFAULT now(),
  client_request_id text        NOT NULL,
  tx_id             xid8        NOT NULL DEFAULT pg_current_xact_id(),
  CONSTRAINT physical_round_patterns_pk PRIMARY KEY (round_id, revision),
  CONSTRAINT physical_round_patterns_round_fk FOREIGN KEY (round_id) REFERENCES physical_rounds (id) ON DELETE RESTRICT,
  CONSTRAINT physical_round_patterns_request_uq UNIQUE (client_request_id),
  CONSTRAINT physical_round_patterns_revision_ck CHECK (revision >= 1),
  CONSTRAINT physical_round_patterns_patterns_ck CHECK (physical_patterns_valid(patterns)),
  CONSTRAINT physical_round_patterns_actor_ck CHECK (set_by ~ '^[A-Za-z0-9_.:-]{1,64}$'),
  CONSTRAINT physical_round_patterns_request_ck CHECK (client_request_id ~ '^[A-Za-z0-9_-]{8,64}$')
);

CREATE TRIGGER physical_round_patterns_no_change BEFORE UPDATE OR DELETE ON physical_round_patterns
  FOR EACH ROW EXECUTE FUNCTION physical_no_change_guard();
CREATE TRIGGER physical_round_patterns_no_truncate BEFORE TRUNCATE ON physical_round_patterns
  FOR EACH STATEMENT EXECUTE FUNCTION physical_no_change_guard();

-- A revision: the round row is locked first (FOR UPDATE), which serializes it with the start, the cancel and every other revision of
-- the round. The round must still be selling, and the revision must be the next one. Stamped with the real time and transaction id.
-- An unknown round is left to the foreign key.
CREATE FUNCTION physical_round_patterns_insert_guard() RETURNS trigger
LANGUAGE plpgsql AS $f$
DECLARE
  st  text;
  top integer;
BEGIN
  SELECT state INTO st FROM physical_rounds WHERE id = NEW.round_id FOR UPDATE;
  IF NOT FOUND THEN
    RETURN NEW;
  END IF;
  IF st <> 'selling' THEN
    RAISE EXCEPTION 'physical_round_patterns: the patterns of a round are fixed once it is no longer selling' USING ERRCODE = 'check_violation',
      CONSTRAINT = 'physical_round_patterns_locked';
  END IF;
  SELECT COALESCE(max(revision), 0) INTO top FROM physical_round_patterns WHERE round_id = NEW.round_id;
  IF NEW.revision IS DISTINCT FROM top + 1 THEN
    RAISE EXCEPTION 'physical_round_patterns: the next revision of round % is %', NEW.round_id, top + 1 USING ERRCODE = 'check_violation',
      CONSTRAINT = 'physical_round_patterns_next_revision';
  END IF;
  NEW.set_at := now();
  NEW.tx_id := pg_current_xact_id();
  RETURN NEW;
END
$f$;
CREATE TRIGGER physical_round_patterns_insert_guard BEFORE INSERT ON physical_round_patterns
  FOR EACH ROW EXECUTE FUNCTION physical_round_patterns_insert_guard();

-- At COMMIT of a revision: exactly one round.patterns.set audit record from this transaction, by the same admin, for the same round,
-- with exactly the payload { roundId, revision, patterns }.
CREATE FUNCTION physical_round_patterns_commit_check() RETURNS trigger
LANGUAGE plpgsql AS $f$
DECLARE
  n integer;
BEGIN
  SELECT count(*) INTO n
    FROM physical_audit a
   WHERE a.action = 'round.patterns.set' AND a.xmin = pg_current_xact_id()::xid AND a.actor_id = NEW.set_by AND a.round_id = NEW.round_id
     AND (CASE WHEN a.action = 'round.patterns.set' THEN a.payload::jsonb END)
         = jsonb_build_object('roundId', NEW.round_id, 'revision', NEW.revision, 'patterns', to_jsonb(NEW.patterns));
  IF n <> 1 THEN
    RAISE EXCEPTION 'physical_round_patterns: revision % of round % needs exactly one matching round.patterns.set audit record from the same transaction (found %)',
      NEW.revision, NEW.round_id, n USING ERRCODE = 'check_violation';
  END IF;
  RETURN NULL;
END
$f$;
CREATE CONSTRAINT TRIGGER physical_round_patterns_commit_check AFTER INSERT ON physical_round_patterns
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION physical_round_patterns_commit_check();

-- ---------------------------------------------------------------------------------------------------------------------------
-- physical_rounds.draw_interval_ms: the pause between two automatic draws of an auto round, copied at its start. NULL for the other
-- modes, for rounds not started yet, and for rounds started before this migration.

ALTER TABLE physical_rounds ADD COLUMN draw_interval_ms integer;
ALTER TABLE physical_rounds ADD CONSTRAINT physical_rounds_interval_ck CHECK (draw_interval_ms IS NULL OR draw_interval_ms BETWEEN 1000 AND 60000);

-- A new round has no interval yet. Named after physical_rounds_insert_guard, so the 0002 guard keeps its own error first.
CREATE FUNCTION physical_rounds_rules_insert_guard() RETURNS trigger
LANGUAGE plpgsql AS $f$
BEGIN
  IF NEW.draw_interval_ms IS NOT NULL THEN
    RAISE EXCEPTION 'physical_rounds: the draw interval is set by the database when the round starts' USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END
$f$;
CREATE TRIGGER physical_rounds_rules_insert_guard BEFORE INSERT ON physical_rounds
  FOR EACH ROW EXECUTE FUNCTION physical_rounds_rules_insert_guard();

-- Every UPDATE of a round: the interval is never written by a client. On the start (selling -> drawing) the round needs a pattern
-- selection, and an auto round gets the approved interval (the setting row FOR SHARE, the default without a row). Other modes keep
-- NULL and lock no setting. BEFORE UPDATE triggers fire in name order: this one, then physical_rounds_update_guard (0002), then
-- physical_rounds_update_guard_deck (0008). None of them reads a column another one sets.
CREATE FUNCTION physical_rounds_rules_guard() RETURNS trigger
LANGUAGE plpgsql AS $f$
DECLARE
  v integer;
BEGIN
  IF NEW.draw_interval_ms IS DISTINCT FROM OLD.draw_interval_ms THEN
    RAISE EXCEPTION 'physical_rounds: the draw interval is set by the database only' USING ERRCODE = 'check_violation';
  END IF;
  IF OLD.state = 'selling' AND NEW.state = 'drawing' THEN
    IF NOT EXISTS (SELECT 1 FROM physical_round_patterns WHERE round_id = NEW.id) THEN
      RAISE EXCEPTION 'physical_rounds: a round cannot start before its winning patterns are selected' USING ERRCODE = 'check_violation',
        CONSTRAINT = 'physical_rounds_patterns_required';
    END IF;
    IF OLD.draw_mode = 'auto' THEN
      SELECT value INTO v FROM physical_settings WHERE key = 'auto_draw_interval_ms' FOR SHARE;
      IF NOT FOUND THEN
        v := physical_auto_draw_interval_default();
      END IF;
      NEW.draw_interval_ms := v;
    END IF;
  END IF;
  RETURN NEW;
END
$f$;
CREATE TRIGGER physical_rounds_rules_guard BEFORE UPDATE ON physical_rounds
  FOR EACH ROW EXECUTE FUNCTION physical_rounds_rules_guard();
