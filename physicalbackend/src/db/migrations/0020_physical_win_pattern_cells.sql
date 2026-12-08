-- 0020_physical_win_pattern_cells.sql
-- Plan v4 (owner approval 2026-12-09): the win.determined audit record of a confirmation also carries patternCells: for each
-- winning cartela, in the order of cartelas (ascending), the card positions (0 to 24, reading order) covered by its winning
-- patterns, ascending, each once (physical_pattern_positions, 0009; src/domain/patterns.ts patternCells builds the same list).
-- Player labels are NOT added: the audit trail keeps no name (0003; owner decision 2026-12-09). They reach the signed-in operator
-- stream only, read from the sales (src/db/eventReader.ts); the TV never gets them.
--
-- The one change: physical_check_declare (0016), the COMMIT check of a declare_win, is replaced so that the one matching
-- win.determined record must hold exactly { command, from, to, version, cartelas, settlement, patternCells }. Every other check of
-- the function is unchanged. Records written before this migration (no patternCells) are not checked again: the check runs only at
-- the COMMIT of a new confirmation, and the history validator (src/domain/roundHistory.ts) accepts both forms.
--
-- Precondition: no round waiting for the main admin (win_pending), so no confirmation runs across the change.
-- Rollback: src/db/rollback/0020_physical_win_pattern_cells.rollback.sql, by hand only.
-- NEVER edit this file after it has been applied. Add a new migration instead.

LOCK TABLE physical_rounds IN SHARE MODE;

DO $pre$
BEGIN
  IF EXISTS (SELECT 1 FROM physical_rounds WHERE state = 'win_pending') THEN
    RAISE EXCEPTION 'confirm or reject every detected win before migration 0020' USING ERRCODE = 'object_not_in_prerequisite_state';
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
  cells jsonb;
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
  -- 0020: per win, in the order of the cartelas, the positions its patterns cover.
  SELECT coalesce(jsonb_agg(
           (SELECT coalesce(jsonb_agg(DISTINCT pp.pos ORDER BY pp.pos), '[]'::jsonb)
              FROM unnest(w.patterns) AS pc(code), unnest(physical_pattern_positions(pc.code)) AS pp(pos))
           ORDER BY w.cartela_number), '[]'::jsonb)
    INTO cells FROM physical_wins w WHERE w.round_id = rid AND w.tx_id = cur;
  SELECT * INTO s FROM physical_settlements WHERE round_id = rid AND tx_id = cur;
  IF NOT FOUND OR s.winner_count <> jsonb_array_length(nums) THEN
    RAISE EXCEPTION 'physical_settlements: round % is declared won without its settlement', rid USING ERRCODE = 'check_violation';
  END IF;
  SELECT count(*) INTO n FROM physical_audit a
   WHERE a.action = 'win.determined' AND a.xmin = cur::xid AND a.round_id = rid AND a.actor_id = t.actor_id
     AND (CASE WHEN a.action = 'win.determined' THEN a.payload::jsonb END) = jsonb_build_object(
           'command', 'declare_win', 'from', 'win_pending', 'to', 'won', 'version', t.version, 'cartelas', nums,
           'settlement', physical_settlement_figures(s.pool_santim, s.operator_bp, s.winner_count), 'patternCells', cells);
  IF n <> 1 THEN
    RAISE EXCEPTION 'physical_rounds: the confirmation of round % needs exactly one matching win.determined audit record from the same transaction (found %)', rid, n
      USING ERRCODE = 'check_violation';
  END IF;
END
$f$;
