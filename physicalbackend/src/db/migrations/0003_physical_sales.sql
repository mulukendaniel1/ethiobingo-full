-- Stage 4E: cartela sales of a round.
--
-- A sale is one cartela sold to one player in one round. Rules (docs/physical-bingo/RULES.md "Sales"):
--   - only while the round is 'selling'; the sale and the round start are serialized on the round row (FOR UPDATE)
--   - a cartela at most once per round, and only a registered one (1 to 400)
--   - a repeated clientRequestId never creates a second sale
--   - at most player_limit distinct players per round; a player already counted may buy more cartelas
--   - the price is the round's price snapshot
--   - every sale has its own 'sale.created' audit record from the same transaction, same actor and same round, whose payload
--     names the sale and holds exactly the approved fields (no player label, no phone number)
-- Voids, refunds and payouts come with the money phase and their own migration. Until then a sale row never changes.
--
-- Player identity. PostgreSQL is the authority:
--   physical_player_label(raw)  NFC, every run of whitespace becomes one space, trimmed. A stored label must already be in this form,
--                               1 to 40 characters, Latin or Ethiopic letters, digits, space and . - ' only.
--   physical_player_key(label)  the identity used to count players: the label lower-cased with the built-in Unicode collation
--                               pg_c_utf8 (independent of the operating system locale; needs PostgreSQL 17 or later), then NFC.
-- player_key is a generated column, so no insert can choose it.
--
-- No message raised here contains a player label.

CREATE FUNCTION physical_player_label(raw text) RETURNS text
LANGUAGE sql IMMUTABLE STRICT PARALLEL SAFE
RETURN btrim(regexp_replace(normalize(raw, NFC), '[\t\n\v\f\r    -     　﻿]+', ' ', 'g'), ' ');

CREATE FUNCTION physical_player_key(label text) RETURNS text
LANGUAGE sql IMMUTABLE STRICT PARALLEL SAFE
RETURN normalize(lower(label COLLATE "pg_c_utf8"), NFC);

-- Letters: Latin (Basic, Latin-1 Supplement, Extended-A and -B) and Ethiopic (syllables, Supplement, Extended, Extended-A).
-- Ethiopic punctuation, numerals and combining marks are not letters and are refused.
CREATE TABLE physical_sales (
  id                text        NOT NULL,
  round_id          text        NOT NULL,
  cartela_number    smallint    NOT NULL,
  player_label      text        NOT NULL,
  player_key        text        GENERATED ALWAYS AS (physical_player_key(player_label)) STORED,
  price_santim      integer     NOT NULL,
  client_request_id text        NOT NULL,
  sold_by           text        NOT NULL,
  sold_at           timestamptz NOT NULL DEFAULT now(),
  tx_id             xid8        NOT NULL DEFAULT pg_current_xact_id(),
  CONSTRAINT physical_sales_pk PRIMARY KEY (id),
  CONSTRAINT physical_sales_round_fk FOREIGN KEY (round_id) REFERENCES physical_rounds (id) ON DELETE RESTRICT,
  CONSTRAINT physical_sales_cartela_fk FOREIGN KEY (cartela_number) REFERENCES physical_cartelas (number) ON DELETE RESTRICT,
  CONSTRAINT physical_sales_request_uq UNIQUE (round_id, client_request_id),
  CONSTRAINT physical_sales_cartela_uq UNIQUE (round_id, cartela_number),
  CONSTRAINT physical_sales_id_ck CHECK (id ~ '^[A-Za-z0-9_.:-]{1,64}$'),
  CONSTRAINT physical_sales_request_ck CHECK (client_request_id ~ '^[A-Za-z0-9_-]{8,64}$'),
  CONSTRAINT physical_sales_actor_ck CHECK (sold_by ~ '^[A-Za-z0-9_.:-]{1,64}$'),
  CONSTRAINT physical_sales_price_ck CHECK (price_santim > 0),
  CONSTRAINT physical_sales_label_1_form_ck CHECK (player_label = physical_player_label(player_label)),
  CONSTRAINT physical_sales_label_2_length_ck CHECK (char_length(player_label) BETWEEN 1 AND 40),
  CONSTRAINT physical_sales_label_3_chars_ck CHECK (
    player_label ~ '^[0-9A-Za-zÀ-ÖØ-öø-ɏሀ-ፚᎀ-ᎏⶀ-ⷞꬁ-ꬮ .''-]+$'
    AND player_label ~ '[0-9A-Za-zÀ-ÖØ-öø-ɏሀ-ፚᎀ-ᎏⶀ-ⷞꬁ-ꬮ]'
  )
);

CREATE INDEX physical_sales_player_idx ON physical_sales (round_id, player_key);

-- A sale row never changes or disappears (until the money phase defines voids in its own migration).
CREATE TRIGGER physical_sales_no_change BEFORE UPDATE OR DELETE ON physical_sales
  FOR EACH ROW EXECUTE FUNCTION physical_no_change_guard();
CREATE TRIGGER physical_sales_no_truncate BEFORE TRUNCATE ON physical_sales
  FOR EACH STATEMENT EXECUTE FUNCTION physical_no_change_guard();

-- Every insert locks its round row (FOR UPDATE), so sales of one round are serialized with each other and with start and cancel,
-- whatever the caller did before. Then: the round must be selling, the price must be its snapshot, and a new player must fit
-- under the limit. The generated player_key is not computed yet in a BEFORE trigger, so the key is derived here the same way.
CREATE FUNCTION physical_sales_insert_guard() RETURNS trigger
LANGUAGE plpgsql AS $f$
DECLARE
  r       record;
  k       text := physical_player_key(NEW.player_label);
  players integer;
BEGIN
  SELECT state, price_santim, player_limit INTO r FROM physical_rounds WHERE id = NEW.round_id FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'physical_sales: round % does not exist', NEW.round_id USING ERRCODE = 'foreign_key_violation';
  END IF;
  IF r.state <> 'selling' THEN
    RAISE EXCEPTION 'physical_sales: round % is %, sales are allowed only while selling', NEW.round_id, r.state USING ERRCODE = 'check_violation';
  END IF;
  IF NEW.price_santim IS DISTINCT FROM r.price_santim THEN
    RAISE EXCEPTION 'physical_sales: the price must be the round price snapshot' USING ERRCODE = 'check_violation';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM physical_sales WHERE round_id = NEW.round_id AND player_key = k) THEN
    SELECT count(DISTINCT player_key) INTO players FROM physical_sales WHERE round_id = NEW.round_id;
    IF players >= r.player_limit THEN
      RAISE EXCEPTION 'physical_sales: round % already has % players, the limit', NEW.round_id, players USING ERRCODE = 'check_violation';
    END IF;
  END IF;
  NEW.sold_at := now();
  NEW.tx_id := pg_current_xact_id();
  RETURN NEW;
END
$f$;
CREATE TRIGGER physical_sales_insert_guard BEFORE INSERT ON physical_sales
  FOR EACH ROW EXECUTE FUNCTION physical_sales_insert_guard();

-- At COMMIT: the sale needs exactly one 'sale.created' audit record from this transaction, by the seller, for this round, naming
-- this sale, with the approved payload fields and nothing else (a label can never be stored in the audit trail).
CREATE FUNCTION physical_sales_commit_check() RETURNS trigger
LANGUAGE plpgsql AS $f$
DECLARE
  n integer;
BEGIN
  SELECT count(*) INTO n
    FROM physical_audit a
   WHERE a.action = 'sale.created' AND a.xmin = pg_current_xact_id()::xid
     AND a.actor_id = NEW.sold_by AND a.round_id = NEW.round_id
     AND (CASE WHEN a.action = 'sale.created' THEN a.payload::jsonb END) ->> 'saleId' = NEW.id
     AND (CASE WHEN a.action = 'sale.created' THEN a.payload::jsonb END) ->> 'cartelaNumber' = NEW.cartela_number::text
     AND (CASE WHEN a.action = 'sale.created' THEN a.payload::jsonb END) ->> 'priceSantim' = NEW.price_santim::text
     AND (SELECT array_agg(key ORDER BY key) FROM jsonb_object_keys(CASE WHEN a.action = 'sale.created' THEN a.payload::jsonb END) AS key)
         = ARRAY['cartelaNumber', 'newPlayer', 'playerCount', 'priceSantim', 'saleId'];
  IF n <> 1 THEN
    RAISE EXCEPTION 'physical_sales: sale % needs exactly one matching sale.created audit record from the same transaction (found %)', NEW.id, n
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NULL;
END
$f$;
CREATE CONSTRAINT TRIGGER physical_sales_commit_check AFTER INSERT ON physical_sales
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION physical_sales_commit_check();
