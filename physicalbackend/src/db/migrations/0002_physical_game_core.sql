-- 0002_physical_game_core.sql
-- Stage 4A: cartela inventory, game rounds and the round transition history.
-- Sales and draws come in 0003. Nothing here replaces application logic: the domain code (src/domain) decides, the database refuses
-- whatever slips past it. The move table below mirrors src/domain/roundStateMachine.ts and test/pg.gameCore.test.ts compares the two.
--
-- Rule for every state change in this file:
--   the change, its transition row and its audit record must be written by ONE transaction. A deferred check runs at COMMIT.
--   "Same transaction" is proven with pg_current_xact_id() (xid8, 64 bit) for our own rows and with the audit row's xmin (xid, 32 bit)
--   through the cast pg_current_xact_id()::xid. The two types are never compared directly (test/pg.txid.test.ts).
--   Savepoints around these writes change xmin and make the check fail closed. The application must not use them.
-- Every CHECK below tests IS NOT NULL explicitly: a CHECK that evaluates to NULL passes in PostgreSQL.
-- Money is integer santim. Percentages are integer basis points.
-- NEVER edit this file after it has been applied. Add a new migration instead.

-- ---------------------------------------------------------------------------------------------------------------------------
-- Helper functions (pure, no table access)

-- Damm check digit, same table as src/domain/cartela.ts.
CREATE FUNCTION physical_damm_digit(digits text) RETURNS integer
LANGUAGE plpgsql IMMUTABLE AS $f$
DECLARE
  q integer[] := ARRAY[
    [0,3,1,7,5,9,8,6,4,2],
    [7,0,9,2,1,5,4,8,6,3],
    [4,2,0,6,8,7,1,3,5,9],
    [1,7,5,0,9,8,3,4,2,6],
    [6,1,2,3,0,4,5,9,7,8],
    [3,6,7,4,2,0,9,5,8,1],
    [5,8,6,9,7,2,0,1,3,4],
    [8,9,4,5,3,6,2,0,1,7],
    [9,4,3,8,6,1,7,2,0,5],
    [2,5,8,1,4,3,6,7,9,0]];
  interim integer := 0;
  i integer;
BEGIN
  IF digits !~ '^[0-9]+$' THEN
    RAISE EXCEPTION 'physical_damm_digit: digits only' USING ERRCODE = 'invalid_parameter_value';
  END IF;
  FOR i IN 1..length(digits) LOOP
    interim := q[interim + 1][substr(digits, i, 1)::integer + 1];
  END LOOP;
  RETURN interim;
END
$f$;

-- Printed code of a cartela: PB-<3 digits>-<check digit>. Same as formatCartelaCode().
CREATE FUNCTION physical_cartela_code(n integer) RETURNS text
LANGUAGE sql IMMUTABLE AS $f$
  SELECT 'PB-' || lpad(n::text, 3, '0') || '-' || physical_damm_digit(lpad(n::text, 3, '0'))::text
$f$;

-- True when the array holds the balls 1 to 75, each exactly once.
CREATE FUNCTION physical_is_ball_order(a smallint[]) RETURNS boolean
LANGUAGE sql IMMUTABLE AS $f$
  SELECT array_ndims(a) = 1
     AND cardinality(a) = 75
     AND (SELECT count(DISTINCT x) = 75 AND bool_and(x IS NOT NULL AND x BETWEEN 1 AND 75) FROM unnest(a) AS x)
$f$;

-- SHA-256 commitment of a ball order and salt. Same text as commitBallOrder() in src/domain/draw.ts.
CREATE FUNCTION physical_commit_ball_order(a smallint[], salt text) RETURNS text
LANGUAGE sql IMMUTABLE AS $f$
  SELECT encode(sha256(convert_to('physical-bingo-draw-v1|' || salt || '|' || array_to_string(a, ','), 'UTF8')), 'hex')
$f$;

-- The one command that moves a round from one state to another. NULL means the move is not allowed.
-- Mirrors TRANSITIONS in src/domain/roundStateMachine.ts.
CREATE FUNCTION physical_round_command(from_state text, to_state text) RETURNS text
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

-- Audit actions that may accompany each command. Names come from docs/physical-bingo/RULES.md and the Stage 4 approval.
CREATE FUNCTION physical_round_audit_actions(command text) RETURNS text[]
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

-- ---------------------------------------------------------------------------------------------------------------------------
-- physical_cartelas: the registered inventory. A row means "registered". Sold and used are derived, never stored.

CREATE TABLE physical_cartelas (
  number        smallint    NOT NULL,
  printed_code  text        NOT NULL,
  registered_at timestamptz NOT NULL DEFAULT now(),
  registered_by text        NOT NULL,
  CONSTRAINT physical_cartelas_pk PRIMARY KEY (number),
  CONSTRAINT physical_cartelas_code_uq UNIQUE (printed_code),
  CONSTRAINT physical_cartelas_number_ck CHECK (number BETWEEN 1 AND 400),
  CONSTRAINT physical_cartelas_code_ck CHECK (printed_code = physical_cartela_code(number)),
  CONSTRAINT physical_cartelas_actor_ck CHECK (registered_by ~ '^[A-Za-z0-9_.:-]{1,64}$')
);

-- ---------------------------------------------------------------------------------------------------------------------------
-- physical_rounds: one row per round. The state changes only through the transition rules below.

CREATE TABLE physical_rounds (
  id               text        NOT NULL,
  round_number     bigint      GENERATED ALWAYS AS IDENTITY,
  state            text        NOT NULL,
  draw_mode        text        NOT NULL,
  price_santim     integer     NOT NULL,
  winners_bp       integer     NOT NULL,
  operator_bp      integer     NOT NULL,
  player_limit     integer     NOT NULL,
  ball_order       smallint[],
  order_salt       text,
  order_commitment text,
  created_at       timestamptz NOT NULL DEFAULT now(),
  created_by       text        NOT NULL,
  started_at       timestamptz,
  ended_at         timestamptz,
  cancel_reason    text,
  version          integer     NOT NULL DEFAULT 1,
  CONSTRAINT physical_rounds_pk PRIMARY KEY (id),
  CONSTRAINT physical_rounds_number_uq UNIQUE (round_number),
  CONSTRAINT physical_rounds_id_ck CHECK (id ~ '^[A-Za-z0-9_.:-]{1,64}$'),
  CONSTRAINT physical_rounds_state_ck CHECK (state IN ('selling', 'drawing', 'paused', 'won', 'settled', 'cancelled')),
  CONSTRAINT physical_rounds_mode_ck CHECK (draw_mode IN ('auto', 'manual-server', 'manual-keyed')),
  CONSTRAINT physical_rounds_price_ck CHECK (price_santim = 1000), -- approved rule: a cartela costs exactly 1000 santim (10 ETB)
  CONSTRAINT physical_rounds_winners_ck CHECK (winners_bp BETWEEN 0 AND 10000),
  CONSTRAINT physical_rounds_operator_ck CHECK (operator_bp BETWEEN 0 AND 5000),
  CONSTRAINT physical_rounds_split_ck CHECK (winners_bp + operator_bp = 10000),
  CONSTRAINT physical_rounds_limit_ck CHECK (player_limit = 20), -- approved rule: exactly 20 players per round
  CONSTRAINT physical_rounds_version_ck CHECK (version >= 1),
  CONSTRAINT physical_rounds_actor_ck CHECK (created_by ~ '^[A-Za-z0-9_.:-]{1,64}$'),
  -- The ball order exists only for server drawn rounds, only after the round has started, and only as a whole.
  CONSTRAINT physical_rounds_order_ck CHECK (
    (draw_mode = 'manual-keyed' AND ball_order IS NULL AND order_salt IS NULL AND order_commitment IS NULL)
    OR (draw_mode <> 'manual-keyed' AND started_at IS NULL AND ball_order IS NULL AND order_salt IS NULL AND order_commitment IS NULL)
    OR (draw_mode <> 'manual-keyed' AND started_at IS NOT NULL
        AND ball_order IS NOT NULL AND order_salt IS NOT NULL AND order_commitment IS NOT NULL
        AND physical_is_ball_order(ball_order)
        AND order_salt ~ '^[0-9a-f]{64}$' AND order_commitment ~ '^[0-9a-f]{64}$'
        AND order_commitment = physical_commit_ball_order(ball_order, order_salt))
  ),
  CONSTRAINT physical_rounds_started_ck CHECK (
    (state = 'selling' AND started_at IS NULL)
    OR state = 'cancelled'
    OR (state IN ('drawing', 'paused', 'won', 'settled') AND started_at IS NOT NULL)
  ),
  CONSTRAINT physical_rounds_ended_ck CHECK ((state IN ('won', 'settled', 'cancelled')) = (ended_at IS NOT NULL)),
  CONSTRAINT physical_rounds_reason_ck CHECK (
    (state = 'cancelled' AND cancel_reason IS NOT NULL AND char_length(btrim(cancel_reason)) >= 1 AND char_length(cancel_reason) <= 500)
    OR (state <> 'cancelled' AND cancel_reason IS NULL)
  )
);

-- One live round at a time. A won round is still live until it is settled.
CREATE UNIQUE INDEX physical_rounds_one_live ON physical_rounds ((true)) WHERE state IN ('selling', 'drawing', 'paused', 'won');

-- ---------------------------------------------------------------------------------------------------------------------------
-- physical_round_transitions: operational history of every state change. Append-only.

CREATE TABLE physical_round_transitions (
  id         bigint      GENERATED ALWAYS AS IDENTITY,
  round_id   text        NOT NULL,
  from_state text,
  to_state   text        NOT NULL,
  command    text        NOT NULL,
  actor_id   text        NOT NULL,
  at         timestamptz NOT NULL DEFAULT now(),
  reason     text,
  tx_id      xid8        NOT NULL DEFAULT pg_current_xact_id(),
  CONSTRAINT physical_round_transitions_pk PRIMARY KEY (id),
  CONSTRAINT physical_round_transitions_round_fk FOREIGN KEY (round_id) REFERENCES physical_rounds (id) ON DELETE RESTRICT,
  CONSTRAINT physical_round_transitions_actor_ck CHECK (actor_id ~ '^[A-Za-z0-9_.:-]{1,64}$'),
  CONSTRAINT physical_round_transitions_reason_ck CHECK (reason IS NULL OR (char_length(btrim(reason)) >= 1 AND char_length(reason) <= 500)),
  CONSTRAINT physical_round_transitions_move_ck CHECK (
    (command = 'create' AND from_state IS NULL AND to_state = 'selling')
    OR (from_state IS NOT NULL AND physical_round_command(from_state, to_state) = command)
  )
);
CREATE INDEX physical_round_transitions_round_idx ON physical_round_transitions (round_id, id);

-- ---------------------------------------------------------------------------------------------------------------------------
-- Guards

-- Append-only tables and tables that never change after insert.
CREATE FUNCTION physical_no_change_guard() RETURNS trigger
LANGUAGE plpgsql AS $f$
BEGIN
  RAISE EXCEPTION '% is append-only (% refused)', TG_TABLE_NAME, TG_OP;
END
$f$;

CREATE TRIGGER physical_cartelas_no_change BEFORE UPDATE OR DELETE ON physical_cartelas
  FOR EACH ROW EXECUTE FUNCTION physical_no_change_guard();
CREATE TRIGGER physical_cartelas_no_truncate BEFORE TRUNCATE ON physical_cartelas
  FOR EACH STATEMENT EXECUTE FUNCTION physical_no_change_guard();
CREATE TRIGGER physical_round_transitions_no_change BEFORE UPDATE OR DELETE ON physical_round_transitions
  FOR EACH ROW EXECUTE FUNCTION physical_no_change_guard();
CREATE TRIGGER physical_round_transitions_no_truncate BEFORE TRUNCATE ON physical_round_transitions
  FOR EACH STATEMENT EXECUTE FUNCTION physical_no_change_guard();
CREATE TRIGGER physical_rounds_no_delete BEFORE DELETE ON physical_rounds
  FOR EACH ROW EXECUTE FUNCTION physical_no_change_guard();
CREATE TRIGGER physical_rounds_no_truncate BEFORE TRUNCATE ON physical_rounds
  FOR EACH STATEMENT EXECUTE FUNCTION physical_no_change_guard();

-- A round starts as "selling" with version 1.
CREATE FUNCTION physical_rounds_insert_guard() RETURNS trigger
LANGUAGE plpgsql AS $f$
BEGIN
  IF NEW.state <> 'selling' OR NEW.version <> 1 THEN
    RAISE EXCEPTION 'physical_rounds: a new round must be selling with version 1' USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END
$f$;
CREATE TRIGGER physical_rounds_insert_guard BEFORE INSERT ON physical_rounds
  FOR EACH ROW EXECUTE FUNCTION physical_rounds_insert_guard();

-- Permitted UPDATE of a round: it MUST change the state by an allowed move and raise the version by exactly 1.
-- Alongside the move, only these columns may change, and only as shown:
--   start   started_at (null to a time) and the three ball order columns (null to a set), together with the CHECKs above
--   cancel  cancel_reason (null to a reason)
--   declare_win and cancel set ended_at (the new state is won or cancelled)
-- Everything else is fixed for the life of the round. The transition row and audit record are checked at COMMIT.
CREATE FUNCTION physical_rounds_update_guard() RETURNS trigger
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
CREATE TRIGGER physical_rounds_update_guard BEFORE UPDATE ON physical_rounds
  FOR EACH ROW EXECUTE FUNCTION physical_rounds_update_guard();

-- A transition row: stamped with the real transaction id, and it must follow the previous transition of the same round.
-- The round row is locked first so two writers cannot extend the same history at the same moment.
CREATE FUNCTION physical_transition_insert_guard() RETURNS trigger
LANGUAGE plpgsql AS $f$
DECLARE
  prev_state text;
  found_prev boolean;
BEGIN
  NEW.tx_id := pg_current_xact_id();
  PERFORM 1 FROM physical_rounds WHERE id = NEW.round_id FOR UPDATE;
  SELECT to_state INTO prev_state FROM physical_round_transitions WHERE round_id = NEW.round_id ORDER BY id DESC LIMIT 1;
  found_prev := FOUND;
  IF NOT found_prev THEN
    IF NEW.command <> 'create' THEN
      RAISE EXCEPTION 'physical_round_transitions: the first transition of a round must be create' USING ERRCODE = 'check_violation';
    END IF;
  ELSIF NEW.command = 'create' OR NEW.from_state IS DISTINCT FROM prev_state THEN
    RAISE EXCEPTION 'physical_round_transitions: from_state must equal the previous to_state (%)', prev_state USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END
$f$;
CREATE TRIGGER physical_transition_insert_guard BEFORE INSERT ON physical_round_transitions
  FOR EACH ROW EXECUTE FUNCTION physical_transition_insert_guard();

-- ---------------------------------------------------------------------------------------------------------------------------
-- Commit time checks (deferred constraint triggers). They run once per changed row when the transaction commits.

-- A round must agree with its history, and every transition made in this transaction needs a matching audit record
-- written by this same transaction for the same round and the same actor.
CREATE FUNCTION physical_check_round(rid text) RETURNS void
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

CREATE FUNCTION physical_rounds_commit_check() RETURNS trigger
LANGUAGE plpgsql AS $f$
BEGIN
  PERFORM physical_check_round(NEW.id);
  RETURN NULL;
END
$f$;
CREATE CONSTRAINT TRIGGER physical_rounds_commit_check AFTER INSERT OR UPDATE ON physical_rounds
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION physical_rounds_commit_check();

-- A transition without the matching round change (or without the round at all) is refused too.
CREATE FUNCTION physical_transition_commit_check() RETURNS trigger
LANGUAGE plpgsql AS $f$
BEGIN
  PERFORM physical_check_round(NEW.round_id);
  RETURN NULL;
END
$f$;
CREATE CONSTRAINT TRIGGER physical_transition_commit_check AFTER INSERT ON physical_round_transitions
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION physical_transition_commit_check();

-- Registering a cartela needs a "cartela.registered" audit record from the same transaction and the same actor.
-- One audit record may cover a whole bulk registration.
CREATE FUNCTION physical_cartela_commit_check() RETURNS trigger
LANGUAGE plpgsql AS $f$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM physical_audit a
                  WHERE a.action = 'cartela.registered' AND a.actor_id = NEW.registered_by AND a.xmin = pg_current_xact_id()::xid) THEN
    RAISE EXCEPTION 'physical_cartelas: cartela % registered without a cartela.registered audit record from the same transaction', NEW.number
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NULL;
END
$f$;
CREATE CONSTRAINT TRIGGER physical_cartela_commit_check AFTER INSERT ON physical_cartelas
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION physical_cartela_commit_check();
