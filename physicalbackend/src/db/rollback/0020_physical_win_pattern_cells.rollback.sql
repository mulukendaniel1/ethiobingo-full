-- Rollback of migration 0020_physical_win_pattern_cells.sql. NEVER run automatically: it lives outside src/db/migrations, so the
-- migration runner never loads it. Run by hand, only with the owner's approval, after a verified pg_dump, with the backend STOPPED:
--   1. stop the backend    2. pg_dump, verified    3. this script    4. deploy the code without 0020    5. start
-- A failure (lock_timeout, any error) changes nothing: redeploy the new code and start it.
-- No row is ever deleted or changed. It refuses while a round is win_pending. It restores 0016's physical_check_declare (a
-- confirmation's win.determined without patternCells) and deletes the 0020 row of physical_schema_migrations, so a later start
-- with 0020 in the code applies it again. Records written under 0020 keep their patternCells; the history validator accepts both.
-- Tests run it on throw-away test schemas only.
BEGIN;

SET LOCAL lock_timeout = '10s';

DO $rollback$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM physical_schema_migrations WHERE id = '0020' AND name = 'physical_win_pattern_cells') THEN
    RAISE EXCEPTION 'rollback 0020: migration 0020 is not recorded here';
  END IF;
  IF EXISTS (SELECT 1 FROM physical_schema_migrations WHERE id > '0020') THEN
    RAISE EXCEPTION 'rollback 0020 refused: a later migration is recorded; roll that back first';
  END IF;
END
$rollback$;

LOCK TABLE physical_rounds IN SHARE MODE;

DO $pre$
BEGIN
  IF EXISTS (SELECT 1 FROM physical_rounds WHERE state = 'win_pending') THEN
    RAISE EXCEPTION 'rollback 0020 refused: confirm or reject every detected win first';
  END IF;
END
$pre$;

CREATE OR REPLACE FUNCTION physical_check_declare(rid text) RETURNS void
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

DELETE FROM physical_schema_migrations WHERE id = '0020' AND name = 'physical_win_pattern_cells';

COMMIT;
