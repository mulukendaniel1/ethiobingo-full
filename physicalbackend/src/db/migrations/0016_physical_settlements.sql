-- 0016_physical_settlements.sql
-- W2 (P5-G): the confirmed win and its settlement, bound in the database (docs/physical-bingo/RULES.md "Finding and declaring
-- winners", "Settlement" and "Claim check").
--
-- physical_wins: one row per winning cartela, written only by the transaction of the round's declare_win (win_pending -> won), by its
-- actor. Each row repeats its candidate (draw, patterns) and carries the fingerprint the main admin typed from the paper card, which
-- must be the card's stored fingerprint.
-- physical_settlements: one row per round, computed once in that same transaction, never edited. Its formula is checked on the row,
-- and its inputs are recomputed from the round's sales, its operator_bp snapshot and its wins.
-- At COMMIT of every declare_win: the wins are exactly the round's candidates (all together, D: nobody added or left out), the
-- settlement exists, and exactly one win.determined audit record carries the move, the cartelas and the settlement figures.
-- The settlement figures live in win.determined: the action settlement.computed stays the audit action of the later settle move
-- (won -> settled, physical_round_audit_actions in 0002 and 0014), whose history the boot validator already reads.
-- Claim checks (owner decision D6, deferred from W1 to W2): a check is also answered while the round is won, and a confirmed winning
-- cartela answers 'winner'.
--
-- Precondition: no live round (as 0015).
-- Rollback: src/db/rollback/0016_physical_settlements.rollback.sql, by hand only.
-- NEVER edit this file after it has been applied. Add a new migration instead.

-- ---------------------------------------------------------------------------------------------------------------------------
-- 1. Keep writers out; refuse while a round is live.

LOCK TABLE physical_rounds IN SHARE MODE;

DO $pre$
BEGIN
  IF EXISTS (SELECT 1 FROM physical_rounds WHERE state IN ('selling', 'drawing', 'paused', 'win_pending', 'won')) THEN
    RAISE EXCEPTION 'finish or cancel every round before migration 0016' USING ERRCODE = 'object_not_in_prerequisite_state';
  END IF;
END
$pre$;

-- ---------------------------------------------------------------------------------------------------------------------------
-- 2. The settlement formula. Mirrors computeSettlement in src/domain/settlement.ts. Integer santim; pool and operator_bp are >= 0.

CREATE FUNCTION physical_settlement_figures(pool bigint, bp integer, winners integer) RETURNS jsonb
LANGUAGE sql IMMUTABLE AS $f$
  SELECT jsonb_build_object(
           'poolSantim', pool,
           'operatorBp', bp,
           'operatorBaseSantim', b.base,
           'winnersPoolSantim', pool - b.base,
           'winnerCount', winners,
           'perWinnerSantim', (pool - b.base) / winners,
           'leftoverSantim', (pool - b.base) - ((pool - b.base) / winners) * winners,
           'operatorFinalSantim', b.base + (pool - b.base) - ((pool - b.base) / winners) * winners)
    FROM (SELECT (pool * bp) / 10000 AS base) b
$f$;

-- ---------------------------------------------------------------------------------------------------------------------------
-- 3. physical_wins. Append-only.

CREATE TABLE physical_wins (
  round_id       text        NOT NULL,
  cartela_number smallint    NOT NULL,
  sale_id        text        NOT NULL,
  draw_seq       smallint    NOT NULL,
  patterns       text[]      NOT NULL,
  fingerprint    text        NOT NULL,
  declared_by    text        NOT NULL,
  declared_at    timestamptz NOT NULL DEFAULT now(),
  tx_id          xid8        NOT NULL DEFAULT pg_current_xact_id(),
  CONSTRAINT physical_wins_pk PRIMARY KEY (round_id, cartela_number),
  CONSTRAINT physical_wins_candidate_fk FOREIGN KEY (round_id, cartela_number) REFERENCES physical_win_candidates (round_id, cartela_number) ON DELETE RESTRICT,
  CONSTRAINT physical_wins_sale_fk FOREIGN KEY (sale_id) REFERENCES physical_sales (id) ON DELETE RESTRICT,
  CONSTRAINT physical_wins_sale_uq UNIQUE (sale_id),
  CONSTRAINT physical_wins_number_ck CHECK (cartela_number BETWEEN 1 AND 400),
  CONSTRAINT physical_wins_seq_ck CHECK (draw_seq BETWEEN 1 AND 75),
  CONSTRAINT physical_wins_patterns_ck CHECK (physical_patterns_valid(patterns)),
  CONSTRAINT physical_wins_fingerprint_ck CHECK (fingerprint ~ '^[0-9a-f]{8}$'),
  CONSTRAINT physical_wins_actor_ck CHECK (declared_by ~ '^[A-Za-z0-9_.:-]{1,64}$')
);

CREATE TRIGGER physical_wins_no_change BEFORE UPDATE OR DELETE ON physical_wins
  FOR EACH ROW EXECUTE FUNCTION physical_no_change_guard();
CREATE TRIGGER physical_wins_no_truncate BEFORE TRUNCATE ON physical_wins
  FOR EACH STATEMENT EXECUTE FUNCTION physical_no_change_guard();

-- Only the transaction of the round's declare_win, by its actor; the row repeats its candidate, its sale and its card's fingerprint.
CREATE FUNCTION physical_wins_insert_guard() RETURNS trigger
LANGUAGE plpgsql AS $f$
DECLARE
  t physical_round_transitions%ROWTYPE;
BEGIN
  PERFORM 1 FROM physical_rounds WHERE id = NEW.round_id FOR UPDATE;
  SELECT * INTO t FROM physical_round_transitions WHERE round_id = NEW.round_id AND command = 'declare_win' AND tx_id = pg_current_xact_id();
  IF NOT FOUND OR t.actor_id IS DISTINCT FROM NEW.declared_by THEN
    RAISE EXCEPTION 'physical_wins: a win is written only by the transaction that declares the round won, by its actor' USING ERRCODE = 'check_violation';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM physical_win_candidates c
                  WHERE c.round_id = NEW.round_id AND c.cartela_number = NEW.cartela_number AND c.draw_seq = NEW.draw_seq AND c.patterns = NEW.patterns)
     OR NOT EXISTS (SELECT 1 FROM physical_sales s WHERE s.id = NEW.sale_id AND s.round_id = NEW.round_id AND s.cartela_number = NEW.cartela_number)
     OR NOT EXISTS (SELECT 1 FROM physical_rounds r JOIN physical_cards c ON c.deck_id = r.deck_id AND c.number = NEW.cartela_number
                     WHERE r.id = NEW.round_id AND c.fingerprint = NEW.fingerprint) THEN
    RAISE EXCEPTION 'physical_wins: cartela % must be a candidate of its round, with its sale and its card''s fingerprint', NEW.cartela_number
      USING ERRCODE = 'check_violation';
  END IF;
  NEW.declared_at := now();
  NEW.tx_id := pg_current_xact_id();
  RETURN NEW;
END
$f$;
CREATE TRIGGER physical_wins_insert_guard BEFORE INSERT ON physical_wins
  FOR EACH ROW EXECUTE FUNCTION physical_wins_insert_guard();

-- ---------------------------------------------------------------------------------------------------------------------------
-- 4. physical_settlements. Append-only, one per round.

CREATE TABLE physical_settlements (
  round_id              text        NOT NULL,
  pool_santim           bigint      NOT NULL,
  operator_bp           integer     NOT NULL,
  operator_base_santim  bigint      NOT NULL,
  winners_pool_santim   bigint      NOT NULL,
  winner_count          integer     NOT NULL,
  per_winner_santim     bigint      NOT NULL,
  leftover_santim       bigint      NOT NULL,
  operator_final_santim bigint      NOT NULL,
  computed_by           text        NOT NULL,
  computed_at           timestamptz NOT NULL DEFAULT now(),
  tx_id                 xid8        NOT NULL DEFAULT pg_current_xact_id(),
  CONSTRAINT physical_settlements_pk PRIMARY KEY (round_id),
  CONSTRAINT physical_settlements_round_fk FOREIGN KEY (round_id) REFERENCES physical_rounds (id) ON DELETE RESTRICT,
  CONSTRAINT physical_settlements_bp_ck CHECK (operator_bp BETWEEN 0 AND 5000),
  CONSTRAINT physical_settlements_count_ck CHECK (winner_count BETWEEN 1 AND 400),
  CONSTRAINT physical_settlements_nonneg_ck CHECK (pool_santim >= 0 AND operator_base_santim >= 0 AND winners_pool_santim >= 0
    AND per_winner_santim >= 0 AND leftover_santim >= 0 AND operator_final_santim >= 0),
  CONSTRAINT physical_settlements_formula_ck CHECK (
    operator_base_santim = (pool_santim * operator_bp) / 10000
    AND winners_pool_santim = pool_santim - operator_base_santim
    AND per_winner_santim = winners_pool_santim / winner_count
    AND leftover_santim = winners_pool_santim - per_winner_santim * winner_count
    AND leftover_santim < winner_count
    AND operator_final_santim = operator_base_santim + leftover_santim
    AND per_winner_santim * winner_count + operator_final_santim = pool_santim),
  CONSTRAINT physical_settlements_actor_ck CHECK (computed_by ~ '^[A-Za-z0-9_.:-]{1,64}$')
);

CREATE TRIGGER physical_settlements_no_change BEFORE UPDATE OR DELETE ON physical_settlements
  FOR EACH ROW EXECUTE FUNCTION physical_no_change_guard();
CREATE TRIGGER physical_settlements_no_truncate BEFORE TRUNCATE ON physical_settlements
  FOR EACH STATEMENT EXECUTE FUNCTION physical_no_change_guard();

-- Only the declare_win transaction, by its actor, after its wins; the inputs are the round's own facts.
CREATE FUNCTION physical_settlements_insert_guard() RETURNS trigger
LANGUAGE plpgsql AS $f$
DECLARE
  t     physical_round_transitions%ROWTYPE;
  bp    integer;
  pool  bigint;
  wins  integer;
BEGIN
  SELECT operator_bp INTO bp FROM physical_rounds WHERE id = NEW.round_id FOR UPDATE;
  SELECT * INTO t FROM physical_round_transitions WHERE round_id = NEW.round_id AND command = 'declare_win' AND tx_id = pg_current_xact_id();
  IF NOT FOUND OR t.actor_id IS DISTINCT FROM NEW.computed_by THEN
    RAISE EXCEPTION 'physical_settlements: a settlement is written only by the transaction that declares the round won, by its actor' USING ERRCODE = 'check_violation';
  END IF;
  SELECT coalesce(sum(price_santim), 0) INTO pool FROM physical_sales WHERE round_id = NEW.round_id;
  SELECT count(*) INTO wins FROM physical_wins WHERE round_id = NEW.round_id;
  IF NEW.pool_santim IS DISTINCT FROM pool OR NEW.operator_bp IS DISTINCT FROM bp OR NEW.winner_count IS DISTINCT FROM wins THEN
    RAISE EXCEPTION 'physical_settlements: the settlement of round % must use its sales, its operator share and its wins', NEW.round_id
      USING ERRCODE = 'check_violation';
  END IF;
  NEW.computed_at := now();
  NEW.tx_id := pg_current_xact_id();
  RETURN NEW;
END
$f$;
CREATE TRIGGER physical_settlements_insert_guard BEFORE INSERT ON physical_settlements
  FOR EACH ROW EXECUTE FUNCTION physical_settlements_insert_guard();

-- ---------------------------------------------------------------------------------------------------------------------------
-- 5. At COMMIT of a declare_win: all candidates won together, the settlement, and exactly one matching win.determined record.

CREATE FUNCTION physical_check_declare(rid text) RETURNS void
LANGUAGE plpgsql AS $f$
DECLARE
  cur   xid8 := pg_current_xact_id();
  t     physical_round_transitions%ROWTYPE;
  s     physical_settlements%ROWTYPE;
  cands jsonb;
  won   jsonb;
  nums  jsonb;
  n     integer;
BEGIN
  SELECT * INTO t FROM physical_round_transitions WHERE round_id = rid AND command = 'declare_win';
  IF NOT FOUND OR t.tx_id <> cur THEN
    RAISE EXCEPTION 'physical_wins: round % has wins or a settlement without its declare_win in the same transaction', rid USING ERRCODE = 'check_violation';
  END IF;
  SELECT coalesce(jsonb_agg(jsonb_build_array(c.cartela_number, c.draw_seq, c.patterns) ORDER BY c.cartela_number), '[]'::jsonb),
         coalesce(jsonb_agg(c.cartela_number ORDER BY c.cartela_number), '[]'::jsonb)
    INTO cands, nums FROM physical_win_candidates c WHERE c.round_id = rid;
  SELECT coalesce(jsonb_agg(jsonb_build_array(w.cartela_number, w.draw_seq, w.patterns) ORDER BY w.cartela_number), '[]'::jsonb)
    INTO won FROM physical_wins w WHERE w.round_id = rid AND w.tx_id = cur;
  IF cands = '[]'::jsonb OR won IS DISTINCT FROM cands THEN
    RAISE EXCEPTION 'physical_wins: every candidate of round % wins together, and nothing else', rid USING ERRCODE = 'check_violation';
  END IF;
  SELECT * INTO s FROM physical_settlements WHERE round_id = rid AND tx_id = cur;
  IF NOT FOUND OR s.winner_count <> jsonb_array_length(nums) THEN
    RAISE EXCEPTION 'physical_settlements: round % is declared won without its settlement', rid USING ERRCODE = 'check_violation';
  END IF;
  SELECT count(*) INTO n FROM physical_audit a
   WHERE a.action = 'win.determined' AND a.xmin = cur::xid AND a.round_id = rid AND a.actor_id = t.actor_id
     AND (CASE WHEN a.action = 'win.determined' THEN a.payload::jsonb END) = jsonb_build_object(
           'command', 'declare_win', 'from', 'win_pending', 'to', 'won', 'version', t.version, 'cartelas', nums,
           'settlement', physical_settlement_figures(s.pool_santim, s.operator_bp, s.winner_count));
  IF n <> 1 THEN
    RAISE EXCEPTION 'physical_rounds: the confirmation of round % needs exactly one matching win.determined audit record from the same transaction (found %)', rid, n
      USING ERRCODE = 'check_violation';
  END IF;
END
$f$;

CREATE FUNCTION physical_declare_commit_check() RETURNS trigger
LANGUAGE plpgsql AS $f$
BEGIN
  IF TG_TABLE_NAME = 'physical_round_transitions' THEN -- nested: NEW of the other two tables has no command field
    IF NEW.command <> 'declare_win' THEN
      RETURN NULL;
    END IF;
  END IF;
  PERFORM physical_check_declare(NEW.round_id);
  RETURN NULL;
END
$f$;
CREATE CONSTRAINT TRIGGER physical_declare_win_check AFTER INSERT ON physical_round_transitions
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION physical_declare_commit_check();
CREATE CONSTRAINT TRIGGER physical_wins_commit_check AFTER INSERT ON physical_wins
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION physical_declare_commit_check();
CREATE CONSTRAINT TRIGGER physical_settlements_commit_check AFTER INSERT ON physical_settlements
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION physical_declare_commit_check();

-- ---------------------------------------------------------------------------------------------------------------------------
-- 6. Claim checks in a won round (D6): 'winner' for a confirmed winning cartela. Replaces 0015's function and two checks.

CREATE OR REPLACE FUNCTION physical_claim_result(rid text, num integer) RETURNS text
LANGUAGE sql STABLE AS $f$
  SELECT CASE
    WHEN NOT EXISTS (SELECT 1 FROM physical_rounds r JOIN physical_deck_cartelas dc ON dc.deck_id = r.deck_id AND dc.number = num WHERE r.id = rid) THEN 'not_registered'
    WHEN NOT EXISTS (SELECT 1 FROM physical_sales s WHERE s.round_id = rid AND s.cartela_number = num) THEN 'not_sold'
    WHEN EXISTS (SELECT 1 FROM physical_wins w WHERE w.round_id = rid AND w.cartela_number = num) THEN 'winner'
    WHEN EXISTS (SELECT 1 FROM physical_win_candidates w WHERE w.round_id = rid AND w.cartela_number = num) THEN 'candidate'
    ELSE 'not_won'
  END
$f$;

ALTER TABLE physical_claim_checks DROP CONSTRAINT physical_claim_checks_state_ck;
ALTER TABLE physical_claim_checks ADD CONSTRAINT physical_claim_checks_state_ck CHECK (round_state IN ('drawing', 'paused', 'win_pending', 'won'));
ALTER TABLE physical_claim_checks DROP CONSTRAINT physical_claim_checks_result_ck;
ALTER TABLE physical_claim_checks ADD CONSTRAINT physical_claim_checks_result_ck CHECK (result IN ('not_registered', 'not_sold', 'not_won', 'candidate', 'winner'));
ALTER TABLE physical_claim_checks DROP CONSTRAINT physical_claim_checks_patterns_ck;
ALTER TABLE physical_claim_checks ADD CONSTRAINT physical_claim_checks_patterns_ck CHECK (
  (result IN ('candidate', 'winner') AND physical_patterns_valid(patterns)) OR (result NOT IN ('candidate', 'winner') AND cardinality(patterns) = 0));
