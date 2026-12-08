-- 0005_physical_transition_version.sql
-- Stage 4G: an explicit, enforced version on every round transition (1, 2, 3, ... per round). The round history validator orders
-- transitions by this column, never by id.
--
-- Existing rows are numbered ONCE here, in id order. That is the only correct order for them: until now the database itself kept the
-- transition chain in id order (physical_transition_insert_guard and physical_check_round in 0002). Nothing after this migration
-- orders transitions by id. Before anything is changed the whole existing chain of every round is checked, and any inconsistent
-- history stops the migration.
--
-- The backfill UPDATE needs the append-only trigger physical_round_transitions_no_change off, and only that one trigger (it is the
-- only trigger on this table that fires on UPDATE). It is switched on again in this same transaction. The runner applies a file in
-- one transaction (src/db/migrate.ts), so other sessions never see it off, and any failure rolls everything back, the trigger
-- state included. The last step proves that the trigger is on again.
--
-- After this migration:
--   an INSERT that leaves version out gets the next version (the application does not send it);
--   an INSERT that sends a version must send exactly the next one;
--   at COMMIT the versions of a round must run exactly 1 .. physical_rounds.version.
-- NEVER edit this file after it has been applied. Add a new migration instead.

-- ---------------------------------------------------------------------------------------------------------------------------
-- 1. Keep writers out while the history is checked and numbered. Rounds first, then transitions: the order every writer uses.

LOCK TABLE physical_rounds IN SHARE MODE;
LOCK TABLE physical_round_transitions IN ACCESS EXCLUSIVE MODE;

-- ---------------------------------------------------------------------------------------------------------------------------
-- 2. The existing history must be a complete, consistent chain before it is numbered. Nothing has been changed yet.

DO $f$
DECLARE
  bad text;
BEGIN
  -- A transition must belong to a round (the foreign key already says so; checked again before any data changes).
  SELECT t.round_id INTO bad FROM physical_round_transitions t
   WHERE NOT EXISTS (SELECT 1 FROM physical_rounds r WHERE r.id = t.round_id) LIMIT 1;
  IF FOUND THEN
    RAISE EXCEPTION '0005: a transition of round % has no round; nothing was changed', bad USING ERRCODE = 'check_violation';
  END IF;

  -- The first transition of every round is create (from nothing to selling).
  SELECT x.round_id INTO bad FROM (
    SELECT round_id, command, from_state, to_state, row_number() OVER (PARTITION BY round_id ORDER BY id) AS pos
      FROM physical_round_transitions) x
   WHERE x.pos = 1 AND (x.command <> 'create' OR x.from_state IS NOT NULL OR x.to_state <> 'selling') LIMIT 1;
  IF FOUND THEN
    RAISE EXCEPTION '0005: the first transition of round % is not create; nothing was changed', bad USING ERRCODE = 'check_violation';
  END IF;

  -- Every later transition starts where the previous one ended, and only the first one is create.
  SELECT x.round_id INTO bad FROM (
    SELECT round_id, command, from_state,
           row_number() OVER (PARTITION BY round_id ORDER BY id) AS pos,
           lag(to_state) OVER (PARTITION BY round_id ORDER BY id) AS prev_to
      FROM physical_round_transitions) x
   WHERE x.pos > 1 AND (x.command = 'create' OR x.from_state IS DISTINCT FROM x.prev_to) LIMIT 1;
  IF FOUND THEN
    RAISE EXCEPTION '0005: the transition chain of round % is broken (from_state differs from the previous to_state); nothing was changed', bad
      USING ERRCODE = 'check_violation';
  END IF;

  -- The number of transitions equals the round version, and the last transition ends in the round's state.
  SELECT r.id INTO bad
    FROM physical_rounds r
    LEFT JOIN LATERAL (SELECT count(*)::int AS n FROM physical_round_transitions t WHERE t.round_id = r.id) c ON true
   WHERE c.n <> r.version LIMIT 1;
  IF FOUND THEN
    RAISE EXCEPTION '0005: the transition count of round % differs from its version; nothing was changed', bad USING ERRCODE = 'check_violation';
  END IF;
  SELECT r.id INTO bad
    FROM physical_rounds r
    LEFT JOIN LATERAL (SELECT t.to_state FROM physical_round_transitions t WHERE t.round_id = r.id ORDER BY t.id DESC LIMIT 1) l ON true
   WHERE l.to_state IS DISTINCT FROM r.state LIMIT 1;
  IF FOUND THEN
    RAISE EXCEPTION '0005: the last transition of round % does not end in its state; nothing was changed', bad USING ERRCODE = 'check_violation';
  END IF;
END
$f$;

-- ---------------------------------------------------------------------------------------------------------------------------
-- 3. The column and the one-time backfill, with only the named append-only UPDATE trigger switched off.

ALTER TABLE physical_round_transitions ADD COLUMN version integer;

ALTER TABLE physical_round_transitions DISABLE TRIGGER physical_round_transitions_no_change;
UPDATE physical_round_transitions t
   SET version = n.v
  FROM (SELECT id, row_number() OVER (PARTITION BY round_id ORDER BY id)::int AS v FROM physical_round_transitions) n
 WHERE t.id = n.id;
ALTER TABLE physical_round_transitions ENABLE TRIGGER physical_round_transitions_no_change;

-- ---------------------------------------------------------------------------------------------------------------------------
-- 4. Constraints. A CHECK that evaluates to NULL passes, so it tests IS NOT NULL explicitly (as everywhere in 0002).

ALTER TABLE physical_round_transitions ALTER COLUMN version SET NOT NULL;
ALTER TABLE physical_round_transitions
  ADD CONSTRAINT physical_round_transitions_version_ck CHECK (version IS NOT NULL AND version >= 1),
  ADD CONSTRAINT physical_round_transitions_version_uq UNIQUE (round_id, version);

-- ---------------------------------------------------------------------------------------------------------------------------
-- 5. Insert rule: the next contiguous version. Left out, the database assigns it; sent, it must be exactly the next one.
-- It runs after physical_transition_insert_guard (BEFORE triggers fire in name order), which has already locked the round row and
-- checked the chain, so 0002's error messages come first. The round row is locked again here so this rule does not depend on that
-- order: two writers of the same round cannot read the same highest version.

CREATE FUNCTION physical_transition_version_guard() RETURNS trigger
LANGUAGE plpgsql AS $f$
DECLARE
  expected integer;
BEGIN
  PERFORM 1 FROM physical_rounds WHERE id = NEW.round_id FOR UPDATE;
  SELECT coalesce(max(version), 0) + 1 INTO expected FROM physical_round_transitions WHERE round_id = NEW.round_id;
  IF NEW.version IS NULL THEN
    NEW.version := expected;
  ELSIF NEW.version <> expected THEN
    RAISE EXCEPTION 'physical_round_transitions: the next version of round % is %', NEW.round_id, expected USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END
$f$;
CREATE TRIGGER physical_transition_version_guard BEFORE INSERT ON physical_round_transitions
  FOR EACH ROW EXECUTE FUNCTION physical_transition_version_guard();

-- ---------------------------------------------------------------------------------------------------------------------------
-- 6. Commit rule: the versions of a round run exactly 1 .. physical_rounds.version. Only the state at COMMIT is checked, so several
-- moves in one transaction and any statement order that 0002 accepts still work. Named so it fires after
-- physical_transition_commit_check (deferred triggers on one event fire in name order): 0002's messages come first.

CREATE FUNCTION physical_transition_version_check() RETURNS trigger
LANGUAGE plpgsql AS $f$
DECLARE
  rv  integer;
  n   integer;
  top integer;
  low integer;
BEGIN
  SELECT version INTO rv FROM physical_rounds WHERE id = NEW.round_id;
  IF NOT FOUND THEN
    RETURN NULL; -- the foreign key refuses it
  END IF;
  SELECT count(*)::int, max(version), min(version) INTO n, top, low FROM physical_round_transitions WHERE round_id = NEW.round_id;
  IF n <> rv OR top IS DISTINCT FROM rv OR low IS DISTINCT FROM 1 THEN
    RAISE EXCEPTION 'physical_round_transitions: the versions of round % must run 1 to % (found % rows, highest %)', NEW.round_id, rv, n, top
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NULL;
END
$f$;
CREATE CONSTRAINT TRIGGER physical_transition_version_check AFTER INSERT ON physical_round_transitions
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION physical_transition_version_check();

-- ---------------------------------------------------------------------------------------------------------------------------
-- 7. Prove the result before the migration commits.

DO $f$
DECLARE
  bad text;
  n   integer;
BEGIN
  -- The append-only triggers are on ('O' = fires in normal sessions); the new triggers and constraints are there.
  SELECT count(*)::int INTO n FROM pg_trigger
   WHERE tgrelid = 'physical_round_transitions'::regclass AND tgenabled = 'O'
     AND tgname IN ('physical_round_transitions_no_change', 'physical_round_transitions_no_truncate', 'physical_transition_insert_guard',
                    'physical_transition_commit_check', 'physical_transition_version_guard', 'physical_transition_version_check');
  IF n <> 6 THEN
    RAISE EXCEPTION '0005: expected 6 enabled triggers on physical_round_transitions, found %', n USING ERRCODE = 'check_violation';
  END IF;
  SELECT count(*)::int INTO n FROM pg_constraint
   WHERE conrelid = 'physical_round_transitions'::regclass
     AND conname IN ('physical_round_transitions_version_ck', 'physical_round_transitions_version_uq');
  IF n <> 2 THEN
    RAISE EXCEPTION '0005: the version constraints are missing' USING ERRCODE = 'check_violation';
  END IF;

  -- Every round: versions 1 .. version, no duplicates, version 1 is create, the highest version ends in the round's state.
  SELECT r.id INTO bad
    FROM physical_rounds r
    LEFT JOIN LATERAL (SELECT count(*)::int AS n, count(DISTINCT version)::int AS d, min(version) AS lo, max(version) AS hi
                         FROM physical_round_transitions t WHERE t.round_id = r.id) c ON true
    LEFT JOIN LATERAL (SELECT t.to_state FROM physical_round_transitions t WHERE t.round_id = r.id ORDER BY t.version DESC LIMIT 1) l ON true
    LEFT JOIN LATERAL (SELECT t.command FROM physical_round_transitions t WHERE t.round_id = r.id AND t.version = 1) f ON true
   WHERE c.n <> r.version OR c.d <> c.n OR c.lo IS DISTINCT FROM 1 OR c.hi IS DISTINCT FROM r.version
      OR l.to_state IS DISTINCT FROM r.state OR f.command IS DISTINCT FROM 'create'
   LIMIT 1;
  IF FOUND THEN
    RAISE EXCEPTION '0005: the versions of round % are not 1 .. version after numbering', bad USING ERRCODE = 'check_violation';
  END IF;

  -- The versions follow the historical id order exactly.
  IF EXISTS (SELECT 1 FROM (SELECT version, row_number() OVER (PARTITION BY round_id ORDER BY id) AS v FROM physical_round_transitions) x
              WHERE x.version <> x.v) THEN
    RAISE EXCEPTION '0005: the version order differs from the historical order' USING ERRCODE = 'check_violation';
  END IF;
END
$f$;
