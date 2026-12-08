-- 0015_physical_win_verification.sql
-- W1c/W1d: winner detection made binding in the database, and the informational claim check (docs/physical-bingo/RULES.md "Finding
-- and declaring winners" and "Claim check (informational)", owner decisions D1 to D5 and D9).
--
-- physical_win_candidates: the sold cards a draw completed, one row per card, written by the draw's own transaction. At COMMIT of every
-- draw the database recomputes, from the round's sold cards, its deck and its pattern selection, which cards that ball completed
-- (complete now, not complete one ball earlier) and requires:
--   none: no candidate row and no detect_win for that draw;
--   some: exactly those candidate rows (cartela numbers and patterns), the round moved drawing -> win_pending in the same transaction
--         by the draw's actor, and exactly one win.detected record whose payload names this draw and exactly these cartelas.
-- So a draw that completes a card cannot commit without stopping the round, and no detection can be invented or left out.
-- physical_claim_checks: one row per answered claim check, at most one per cartela per draw count. The result is recomputed by the
-- database from the same facts at insert, so a client cannot record a result the facts do not give.
--
-- Precondition: no live round (as 0014). Rounds started before 0015 had draws that were never checked.
-- Rollback: src/db/rollback/0015_physical_win_verification.rollback.sql, by hand only.
-- NEVER edit this file after it has been applied. Add a new migration instead.

-- ---------------------------------------------------------------------------------------------------------------------------
-- 1. Keep writers out; refuse while a round is live.

LOCK TABLE physical_rounds IN SHARE MODE;

DO $pre$
BEGIN
  IF EXISTS (SELECT 1 FROM physical_rounds WHERE state IN ('selling', 'drawing', 'paused', 'win_pending', 'won')) THEN
    RAISE EXCEPTION 'finish or cancel every round before migration 0015' USING ERRCODE = 'object_not_in_prerequisite_state';
  END IF;
END
$pre$;

-- ---------------------------------------------------------------------------------------------------------------------------
-- 2. Helpers. Mirrors completedPatterns in src/domain/patterns.ts and decideClaim in src/domain/claim.ts.

-- The selected patterns (canonical order kept) that a card completes with the drawn balls. Position 12 is the free centre; position
-- p of the 5x5 grid is cell p (p < 12) or p - 1 (p > 12) of the 24 stored cells, counted from the array's own lower bound.
CREATE FUNCTION physical_card_completed(cells smallint[], drawn smallint[], patterns text[]) RETURNS text[]
LANGUAGE sql IMMUTABLE AS $f$
  SELECT coalesce(array_agg(t.c ORDER BY t.i), ARRAY[]::text[])
    FROM unnest(patterns) WITH ORDINALITY AS t(c, i)
   WHERE physical_pattern_positions(t.c) IS NOT NULL
     AND NOT EXISTS (SELECT 1 FROM unnest(physical_pattern_positions(t.c)) AS p(pos)
                      WHERE p.pos <> 12
                        AND NOT (cells[array_lower(cells, 1) + (CASE WHEN p.pos < 12 THEN p.pos ELSE p.pos - 1 END)] = ANY (coalesce(drawn, ARRAY[]::smallint[]))))
$f$;

-- The sold cards of a round that the draw with sequence number `upto` completed: complete with draws 1..upto, not with 1..upto-1.
-- The selection is the round's latest revision (locked once the round started).
CREATE FUNCTION physical_round_completions(rid text, upto integer) RETURNS TABLE (cartela_number smallint, patterns text[])
LANGUAGE sql STABLE AS $f$
  WITH sel AS (SELECT p.patterns FROM physical_round_patterns p WHERE p.round_id = rid ORDER BY p.revision DESC LIMIT 1),
       cur AS (SELECT coalesce(array_agg(d.ball), ARRAY[]::smallint[]) AS b FROM physical_draws d WHERE d.round_id = rid AND d.seq <= upto),
       prev AS (SELECT coalesce(array_agg(d.ball), ARRAY[]::smallint[]) AS b FROM physical_draws d WHERE d.round_id = rid AND d.seq <= upto - 1)
  SELECT s.cartela_number, physical_card_completed(c.cells, cur.b, sel.patterns)
    FROM physical_sales s
    JOIN physical_rounds r ON r.id = s.round_id
    JOIN physical_cards c ON c.deck_id = r.deck_id AND c.number = s.cartela_number
    CROSS JOIN sel CROSS JOIN cur CROSS JOIN prev
   WHERE s.round_id = rid
     AND cardinality(physical_card_completed(c.cells, cur.b, sel.patterns)) > 0
     AND cardinality(physical_card_completed(c.cells, prev.b, sel.patterns)) = 0
$f$;

-- ---------------------------------------------------------------------------------------------------------------------------
-- 3. physical_win_candidates. Append-only.

CREATE TABLE physical_win_candidates (
  round_id       text        NOT NULL,
  cartela_number smallint    NOT NULL,
  draw_seq       smallint    NOT NULL,
  patterns       text[]      NOT NULL,
  detected_at    timestamptz NOT NULL DEFAULT now(),
  tx_id          xid8        NOT NULL DEFAULT pg_current_xact_id(),
  CONSTRAINT physical_win_candidates_pk PRIMARY KEY (round_id, cartela_number),
  CONSTRAINT physical_win_candidates_sale_fk FOREIGN KEY (round_id, cartela_number) REFERENCES physical_sales (round_id, cartela_number) ON DELETE RESTRICT,
  CONSTRAINT physical_win_candidates_draw_fk FOREIGN KEY (round_id, draw_seq) REFERENCES physical_draws (round_id, seq) ON DELETE RESTRICT,
  CONSTRAINT physical_win_candidates_number_ck CHECK (cartela_number BETWEEN 1 AND 400),
  CONSTRAINT physical_win_candidates_seq_ck CHECK (draw_seq BETWEEN 1 AND 75),
  CONSTRAINT physical_win_candidates_patterns_ck CHECK (physical_patterns_valid(patterns))
);
CREATE INDEX physical_win_candidates_draw_idx ON physical_win_candidates (round_id, draw_seq);

CREATE TRIGGER physical_win_candidates_no_change BEFORE UPDATE OR DELETE ON physical_win_candidates
  FOR EACH ROW EXECUTE FUNCTION physical_no_change_guard();
CREATE TRIGGER physical_win_candidates_no_truncate BEFORE TRUNCATE ON physical_win_candidates
  FOR EACH STATEMENT EXECUTE FUNCTION physical_no_change_guard();

-- Stamped by the database; only by the transaction that inserted the draw it names.
CREATE FUNCTION physical_win_candidates_insert_guard() RETURNS trigger
LANGUAGE plpgsql AS $f$
BEGIN
  PERFORM 1 FROM physical_rounds WHERE id = NEW.round_id FOR UPDATE;
  IF NOT EXISTS (SELECT 1 FROM physical_draws d WHERE d.round_id = NEW.round_id AND d.seq = NEW.draw_seq AND d.tx_id = pg_current_xact_id()) THEN
    RAISE EXCEPTION 'physical_win_candidates: a candidate is written only by the transaction of the draw that completed it' USING ERRCODE = 'check_violation';
  END IF;
  NEW.detected_at := now();
  NEW.tx_id := pg_current_xact_id();
  RETURN NEW;
END
$f$;
CREATE TRIGGER physical_win_candidates_insert_guard BEFORE INSERT ON physical_win_candidates
  FOR EACH ROW EXECUTE FUNCTION physical_win_candidates_insert_guard();

-- ---------------------------------------------------------------------------------------------------------------------------
-- 4. The win check of one draw, at COMMIT. Called for every new draw, every new candidate and every new detect_win transition.

CREATE FUNCTION physical_check_win(rid text, s integer) RETURNS void
LANGUAGE plpgsql AS $f$
DECLARE
  cur   xid8 := pg_current_xact_id();
  want  jsonb;
  nums  jsonb;
  have  jsonb;
  d     physical_draws%ROWTYPE;
  t     physical_round_transitions%ROWTYPE;
  n     integer;
BEGIN
  SELECT * INTO d FROM physical_draws WHERE round_id = rid AND seq = s;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'physical_win_candidates: draw % of round % does not exist', s, rid USING ERRCODE = 'check_violation';
  END IF;
  SELECT coalesce(jsonb_agg(jsonb_build_array(c.cartela_number, c.patterns) ORDER BY c.cartela_number), '[]'::jsonb),
         coalesce(jsonb_agg(c.cartela_number ORDER BY c.cartela_number), '[]'::jsonb)
    INTO want, nums FROM physical_round_completions(rid, s) c;
  SELECT coalesce(jsonb_agg(jsonb_build_array(w.cartela_number, w.patterns) ORDER BY w.cartela_number), '[]'::jsonb)
    INTO have FROM physical_win_candidates w WHERE w.round_id = rid AND w.draw_seq = s;
  SELECT * INTO t FROM physical_round_transitions WHERE round_id = rid AND command = 'detect_win' AND tx_id = cur;
  IF want <> '[]'::jsonb AND NOT FOUND THEN
    RAISE EXCEPTION 'physical_rounds: draw % of round % completed a sold card; the round must move to win_pending in the same transaction', s, rid
      USING ERRCODE = 'check_violation';
  END IF;
  IF have IS DISTINCT FROM want THEN
    RAISE EXCEPTION 'physical_win_candidates: the candidates of draw % of round % must be exactly the sold cards that ball completed', s, rid
      USING ERRCODE = 'check_violation';
  END IF;
  IF want = '[]'::jsonb THEN
    IF t.round_id IS NOT NULL AND d.tx_id = cur THEN
      RAISE EXCEPTION 'physical_rounds: round % moved to win_pending, but draw % completed no sold card', rid, s USING ERRCODE = 'check_violation';
    END IF;
    RETURN;
  END IF;
  IF d.tx_id IS DISTINCT FROM cur OR t.actor_id IS DISTINCT FROM d.drawn_by OR s <> (SELECT max(seq) FROM physical_draws WHERE round_id = rid) THEN
    RAISE EXCEPTION 'physical_rounds: the detection of round % belongs to its last draw, in the same transaction and by the same actor', rid
      USING ERRCODE = 'check_violation';
  END IF;
  SELECT count(*) INTO n FROM physical_audit a
   WHERE a.action = 'win.detected' AND a.xmin = cur::xid AND a.round_id = rid AND a.actor_id = t.actor_id
     AND (CASE WHEN a.action = 'win.detected' THEN a.payload::jsonb END) = jsonb_build_object(
           'command', 'detect_win', 'from', 'drawing', 'to', 'win_pending', 'version', t.version,
           'drawId', d.id, 'seq', d.seq, 'ball', d.ball, 'cartelas', nums);
  IF n <> 1 THEN
    RAISE EXCEPTION 'physical_rounds: the detection of round % needs exactly one matching win.detected audit record from the same transaction (found %)', rid, n
      USING ERRCODE = 'check_violation';
  END IF;
END
$f$;

CREATE FUNCTION physical_draws_win_check() RETURNS trigger
LANGUAGE plpgsql AS $f$
BEGIN
  PERFORM physical_check_win(NEW.round_id, NEW.seq);
  RETURN NULL;
END
$f$;
CREATE CONSTRAINT TRIGGER physical_draws_win_check AFTER INSERT ON physical_draws
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION physical_draws_win_check();

CREATE FUNCTION physical_win_candidates_commit_check() RETURNS trigger
LANGUAGE plpgsql AS $f$
BEGIN
  PERFORM physical_check_win(NEW.round_id, NEW.draw_seq);
  RETURN NULL;
END
$f$;
CREATE CONSTRAINT TRIGGER physical_win_candidates_commit_check AFTER INSERT ON physical_win_candidates
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION physical_win_candidates_commit_check();

-- A detect_win transition: the round's last draw must have been made by this same transaction, and that draw is checked.
CREATE FUNCTION physical_detect_win_check() RETURNS trigger
LANGUAGE plpgsql AS $f$
DECLARE
  s integer;
BEGIN
  IF NEW.command <> 'detect_win' THEN
    RETURN NULL;
  END IF;
  SELECT max(seq) INTO s FROM physical_draws WHERE round_id = NEW.round_id AND tx_id = pg_current_xact_id();
  IF s IS NULL THEN
    RAISE EXCEPTION 'physical_rounds: a detection of round % needs the draw that completed the cards, in the same transaction', NEW.round_id
      USING ERRCODE = 'check_violation';
  END IF;
  PERFORM physical_check_win(NEW.round_id, s);
  RETURN NULL;
END
$f$;
CREATE CONSTRAINT TRIGGER physical_detect_win_check AFTER INSERT ON physical_round_transitions
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION physical_detect_win_check();

-- After physical_win_candidates, which it reads. The informational answer for a cartela of a round, from the facts now: registered
-- in the round's deck, sold in the round, a candidate. 'winner' comes with W2.
CREATE FUNCTION physical_claim_result(rid text, num integer) RETURNS text
LANGUAGE sql STABLE AS $f$
  SELECT CASE
    WHEN NOT EXISTS (SELECT 1 FROM physical_rounds r JOIN physical_deck_cartelas dc ON dc.deck_id = r.deck_id AND dc.number = num WHERE r.id = rid) THEN 'not_registered'
    WHEN NOT EXISTS (SELECT 1 FROM physical_sales s WHERE s.round_id = rid AND s.cartela_number = num) THEN 'not_sold'
    WHEN EXISTS (SELECT 1 FROM physical_win_candidates w WHERE w.round_id = rid AND w.cartela_number = num) THEN 'candidate'
    ELSE 'not_won'
  END
$f$;

-- ---------------------------------------------------------------------------------------------------------------------------
-- 5. physical_claim_checks. Append-only. One answered check per cartela per draw count (D3); a retry with the same request id is
-- answered from its row by the service and writes nothing.

CREATE TABLE physical_claim_checks (
  id                text        NOT NULL,
  round_id          text        NOT NULL,
  cartela_number    smallint    NOT NULL,
  draw_count        smallint    NOT NULL,
  round_state       text        NOT NULL,
  result            text        NOT NULL,
  patterns          text[]      NOT NULL,
  client_request_id text        NOT NULL,
  checked_by        text        NOT NULL,
  checked_at        timestamptz NOT NULL DEFAULT now(),
  tx_id             xid8        NOT NULL DEFAULT pg_current_xact_id(),
  CONSTRAINT physical_claim_checks_pk PRIMARY KEY (id),
  CONSTRAINT physical_claim_checks_round_fk FOREIGN KEY (round_id) REFERENCES physical_rounds (id) ON DELETE RESTRICT,
  CONSTRAINT physical_claim_checks_request_uq UNIQUE (round_id, client_request_id),
  CONSTRAINT physical_claim_checks_once_uq UNIQUE (round_id, cartela_number, draw_count),
  CONSTRAINT physical_claim_checks_id_ck CHECK (id ~ '^[A-Za-z0-9_.:-]{1,64}$'),
  CONSTRAINT physical_claim_checks_number_ck CHECK (cartela_number BETWEEN 1 AND 400),
  CONSTRAINT physical_claim_checks_count_ck CHECK (draw_count BETWEEN 0 AND 75),
  CONSTRAINT physical_claim_checks_state_ck CHECK (round_state IN ('drawing', 'paused', 'win_pending')),
  CONSTRAINT physical_claim_checks_result_ck CHECK (result IN ('not_registered', 'not_sold', 'not_won', 'candidate')),
  CONSTRAINT physical_claim_checks_patterns_ck CHECK (
    (result = 'candidate' AND physical_patterns_valid(patterns)) OR (result <> 'candidate' AND cardinality(patterns) = 0)),
  CONSTRAINT physical_claim_checks_request_ck CHECK (client_request_id ~ '^[A-Za-z0-9_-]{8,64}$'),
  CONSTRAINT physical_claim_checks_actor_ck CHECK (checked_by ~ '^[A-Za-z0-9_.:-]{1,64}$')
);

CREATE TRIGGER physical_claim_checks_no_change BEFORE UPDATE OR DELETE ON physical_claim_checks
  FOR EACH ROW EXECUTE FUNCTION physical_no_change_guard();
CREATE TRIGGER physical_claim_checks_no_truncate BEFORE TRUNCATE ON physical_claim_checks
  FOR EACH STATEMENT EXECUTE FUNCTION physical_no_change_guard();

-- The round row is locked first (the order every round writer uses), so a check and a draw of the same round never interleave; the
-- state, the draw count, the result and the patterns must be the facts at that moment.
CREATE FUNCTION physical_claim_checks_insert_guard() RETURNS trigger
LANGUAGE plpgsql AS $f$
DECLARE
  st text;
  n  integer;
  want_result text;
  want_patterns text[];
BEGIN
  SELECT state INTO st FROM physical_rounds WHERE id = NEW.round_id FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'physical_claim_checks: round % does not exist', NEW.round_id USING ERRCODE = 'foreign_key_violation';
  END IF;
  SELECT count(*) INTO n FROM physical_draws WHERE round_id = NEW.round_id;
  want_result := physical_claim_result(NEW.round_id, NEW.cartela_number);
  SELECT coalesce((SELECT w.patterns FROM physical_win_candidates w WHERE w.round_id = NEW.round_id AND w.cartela_number = NEW.cartela_number), ARRAY[]::text[])
    INTO want_patterns;
  IF NEW.round_state IS DISTINCT FROM st OR NEW.draw_count IS DISTINCT FROM n
     OR NEW.result IS DISTINCT FROM want_result OR NEW.patterns IS DISTINCT FROM want_patterns THEN
    RAISE EXCEPTION 'physical_claim_checks: the check of cartela % must record the round state, the draw count and the result as they are now', NEW.cartela_number
      USING ERRCODE = 'check_violation';
  END IF;
  NEW.checked_at := now();
  NEW.tx_id := pg_current_xact_id();
  RETURN NEW;
END
$f$;
CREATE TRIGGER physical_claim_checks_insert_guard BEFORE INSERT ON physical_claim_checks
  FOR EACH ROW EXECUTE FUNCTION physical_claim_checks_insert_guard();

-- At COMMIT: exactly one claim.checked record from this transaction, by the same actor, for this round, with exactly this payload.
CREATE FUNCTION physical_claim_checks_commit_check() RETURNS trigger
LANGUAGE plpgsql AS $f$
DECLARE
  n integer;
BEGIN
  SELECT count(*) INTO n FROM physical_audit a
   WHERE a.action = 'claim.checked' AND a.xmin = pg_current_xact_id()::xid AND a.actor_id = NEW.checked_by AND a.round_id = NEW.round_id
     AND (CASE WHEN a.action = 'claim.checked' THEN a.payload::jsonb END) = jsonb_build_object(
           'claimId', NEW.id, 'cartelaNumber', NEW.cartela_number, 'drawCount', NEW.draw_count, 'state', NEW.round_state,
           'result', NEW.result, 'patterns', to_jsonb(NEW.patterns));
  IF n <> 1 THEN
    RAISE EXCEPTION 'physical_claim_checks: check % needs exactly one matching claim.checked audit record from the same transaction (found %)', NEW.id, n
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NULL;
END
$f$;
CREATE CONSTRAINT TRIGGER physical_claim_checks_commit_check AFTER INSERT ON physical_claim_checks
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION physical_claim_checks_commit_check();
