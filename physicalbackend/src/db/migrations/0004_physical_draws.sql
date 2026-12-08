-- 0004_physical_draws.sql
-- Stage 4F: the balls drawn in a round.
--
-- A draw is one ball of one round. Rules (docs/physical-bingo/RULES.md "Draw modes", "Concurrency and duplicates"):
--   - only while the round is 'drawing'; every insert locks the round row (FOR UPDATE), so draws of one round are serialized with
--     each other and with pause, resume and cancel
--   - balls 1 to 75; a ball at most once per round, a sequence number at most once per round: unique (round, seq), unique (round, ball)
--   - sequence numbers run 1, 2, 3 ... without gaps
--   - the source follows the draw mode: 'keyed' for manual-keyed, 'server' for auto and manual-server
--   - a server drawn round draws its committed order (migration 0002) and nothing else: draw n is element n of ball_order.
--     The order is checked here, inside the database, so it never has to leave the database to be enforced.
--   - every draw has its own 'draw.number' audit record from the same transaction, same actor and same round, whose payload is
--     exactly {drawId, seq, ball, source}. The key is 'seq', not 'sequence': the audit chain redacts every key containing the word
--     'sequence' (src/lib/redact.ts), so a 'sequence' value would be stored as "[redacted]" and never match.
--   - a draw row never changes or disappears
-- Winner detection, the auto draw timer and revealing the order come later and are not part of this migration.
--
-- No message raised here contains the ball order, the salt or the ball the order expects.
-- NEVER edit this file after it has been applied. Add a new migration instead.

CREATE TABLE physical_draws (
  id        text        NOT NULL,
  round_id  text        NOT NULL,
  seq       smallint    NOT NULL,
  ball      smallint    NOT NULL,
  source    text        NOT NULL,
  drawn_by  text        NOT NULL,
  drawn_at  timestamptz NOT NULL DEFAULT now(),
  tx_id     xid8        NOT NULL DEFAULT pg_current_xact_id(),
  CONSTRAINT physical_draws_pk PRIMARY KEY (id),
  CONSTRAINT physical_draws_round_fk FOREIGN KEY (round_id) REFERENCES physical_rounds (id) ON DELETE RESTRICT,
  CONSTRAINT physical_draws_seq_uq UNIQUE (round_id, seq),
  CONSTRAINT physical_draws_ball_uq UNIQUE (round_id, ball),
  CONSTRAINT physical_draws_id_ck CHECK (id ~ '^[A-Za-z0-9_.:-]{1,64}$'),
  CONSTRAINT physical_draws_seq_ck CHECK (seq BETWEEN 1 AND 75),
  CONSTRAINT physical_draws_ball_ck CHECK (ball BETWEEN 1 AND 75),
  CONSTRAINT physical_draws_source_ck CHECK (source IN ('server', 'keyed')),
  CONSTRAINT physical_draws_actor_ck CHECK (drawn_by ~ '^[A-Za-z0-9_.:-]{1,64}$')
);

-- A draw row never changes or disappears.
CREATE TRIGGER physical_draws_no_change BEFORE UPDATE OR DELETE ON physical_draws
  FOR EACH ROW EXECUTE FUNCTION physical_no_change_guard();
CREATE TRIGGER physical_draws_no_truncate BEFORE TRUNCATE ON physical_draws
  FOR EACH STATEMENT EXECUTE FUNCTION physical_no_change_guard();

-- Every insert locks its round row (FOR UPDATE) first, then: the round must be drawing, the source must follow the mode, the
-- sequence number must be the next one, and a server drawn round must draw the next ball of its committed order.
-- The order is indexed from its own lower bound, so element n is the n-th ball whatever bounds the array was stored with,
-- exactly like order[n - 1] in src/domain/draw.ts. The count below runs after the lock, with a fresh snapshot (READ COMMITTED),
-- so it sees every draw that committed before this one; the unique constraints stay the final guard.
CREATE FUNCTION physical_draws_insert_guard() RETURNS trigger
LANGUAGE plpgsql AS $f$
DECLARE
  st    text;
  mode  text;
  ord   smallint[];
  n     integer;
BEGIN
  SELECT state, draw_mode, ball_order INTO st, mode, ord FROM physical_rounds WHERE id = NEW.round_id FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'physical_draws: round % does not exist', NEW.round_id USING ERRCODE = 'foreign_key_violation';
  END IF;
  IF st <> 'drawing' THEN
    RAISE EXCEPTION 'physical_draws: round % is %, draws are allowed only while drawing', NEW.round_id, st USING ERRCODE = 'check_violation';
  END IF;
  IF NEW.source IS DISTINCT FROM (CASE WHEN mode = 'manual-keyed' THEN 'keyed' ELSE 'server' END) THEN
    RAISE EXCEPTION 'physical_draws: the source of a draw must follow the draw mode of round %', NEW.round_id USING ERRCODE = 'check_violation';
  END IF;
  SELECT count(*) INTO n FROM physical_draws WHERE round_id = NEW.round_id;
  IF NEW.seq IS DISTINCT FROM n + 1 THEN
    RAISE EXCEPTION 'physical_draws: the next draw of round % has sequence number %', NEW.round_id, n + 1 USING ERRCODE = 'check_violation';
  END IF;
  IF mode <> 'manual-keyed' THEN
    IF ord IS NULL OR NEW.ball IS DISTINCT FROM ord[array_lower(ord, 1) + NEW.seq - 1] THEN
      RAISE EXCEPTION 'physical_draws: the ball does not follow the committed order of round %', NEW.round_id USING ERRCODE = 'check_violation';
    END IF;
  END IF;
  NEW.drawn_at := now();
  NEW.tx_id := pg_current_xact_id();
  RETURN NEW;
END
$f$;
CREATE TRIGGER physical_draws_insert_guard BEFORE INSERT ON physical_draws
  FOR EACH ROW EXECUTE FUNCTION physical_draws_insert_guard();

-- At COMMIT: the draw needs exactly one 'draw.number' audit record from this transaction, by the same actor, for this round, whose
-- payload is exactly {drawId, seq, ball, source} with these values and types (jsonb equality: no other key, numbers as numbers).
CREATE FUNCTION physical_draws_commit_check() RETURNS trigger
LANGUAGE plpgsql AS $f$
DECLARE
  n integer;
BEGIN
  SELECT count(*) INTO n
    FROM physical_audit a
   WHERE a.action = 'draw.number' AND a.xmin = pg_current_xact_id()::xid
     AND a.actor_id = NEW.drawn_by AND a.round_id = NEW.round_id
     AND (CASE WHEN a.action = 'draw.number' THEN a.payload::jsonb END)
         = jsonb_build_object('drawId', NEW.id, 'seq', NEW.seq, 'ball', NEW.ball, 'source', NEW.source);
  IF n <> 1 THEN
    RAISE EXCEPTION 'physical_draws: draw % needs exactly one matching draw.number audit record from the same transaction (found %)', NEW.id, n
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NULL;
END
$f$;
CREATE CONSTRAINT TRIGGER physical_draws_commit_check AFTER INSERT ON physical_draws
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION physical_draws_commit_check();
