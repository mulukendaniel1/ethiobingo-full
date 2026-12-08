-- 0008_physical_card_decks.sql
-- Stage P5-B1: card decks. A deck is 400 generated bingo cards (numbers 1 to 400). Exactly one deck at a time is active: rounds are
-- created on it and cartelas are registered into it. Older decks are retired, never removed.
--
-- Card layout (owner approval P5-B1; RULES.md "Cards"). A card has 25 positions in reading order, position = 5 x row + column, with
-- the columns B I N G O. Position 12 (row 3, column N) is the free centre and holds no number. The 24 numbers are stored as cells
-- c0..c23: c_i is position i for i = 0..11 and position i + 1 for i = 12..23. Column ranges: B 1-15, I 16-30, N 31-45, G 46-60,
-- O 61-75. The 24 numbers of a card are all different.
--
-- Fingerprint: the first 8 lower-case hex characters of SHA-256 over the ASCII text '<deckId>|<number>|<c0>,<c1>,...,<c23>'. It is
-- an identifier printed on the card, not a secret and not an authentication. Deck hash: SHA-256 hex over the 400 lines
-- '<number>|<c0>,...,<c23>' in number order, joined by a line feed. src/domain/cardDeck.ts computes the same values.
--
-- Locking (docs: P5-B final preflight, revision 5). The single row of physical_active_deck is the lock object:
--   round creation and cartela registration   SELECT ... FOR SHARE
--   deck activation                           SELECT ... FOR UPDATE, then the live-round check in the next statement
--   deck creation                             no lock here: physical_card_decks_one_pending, the primary key and create_request_id
-- Every rule is enforced again below for direct SQL. Same transaction is proven with xid8 tx_id columns and the audit row's xmin,
-- exactly as in 0002. Every CHECK tests IS NOT NULL explicitly where NULL could slip through.
-- Legacy data: rounds created before this migration keep deck_id NULL; legacy cartela registrations stay in physical_cartelas and
-- belong to no deck. This migration refuses to run while any round is live, so every legacy round is final.
-- NEVER edit this file after it has been applied. Add a new migration instead.

-- ---------------------------------------------------------------------------------------------------------------------------
-- Precondition: no live round. Round writers are kept out until this transaction ends (as 0005).

LOCK TABLE physical_rounds IN SHARE MODE;

DO $pre$
BEGIN
  IF EXISTS (SELECT 1 FROM physical_rounds WHERE state IN ('selling', 'drawing', 'paused', 'won')) THEN
    RAISE EXCEPTION 'finish or cancel every round before migration 0008' USING ERRCODE = 'object_not_in_prerequisite_state';
  END IF;
END
$pre$;

-- ---------------------------------------------------------------------------------------------------------------------------
-- Helper functions

-- True when the array is a valid card: 24 cells, each in its column range, all different.
CREATE FUNCTION physical_card_cells_valid(cells smallint[]) RETURNS boolean
LANGUAGE sql IMMUTABLE AS $f$
  SELECT cells IS NOT NULL
     AND array_ndims(cells) = 1
     AND cardinality(cells) = 24
     AND array_lower(cells, 1) = 1
     AND (SELECT count(DISTINCT c) = 24
                 AND bool_and(c IS NOT NULL
                              AND c BETWEEN ((CASE WHEN i <= 12 THEN i - 1 ELSE i END) % 5) * 15 + 1
                                        AND ((CASE WHEN i <= 12 THEN i - 1 ELSE i END) % 5) * 15 + 15)
            FROM unnest(cells) WITH ORDINALITY AS t(c, i))
$f$;

-- Fingerprint of one card (see the header).
CREATE FUNCTION physical_card_fingerprint(deck integer, num smallint, cells smallint[]) RETURNS text
LANGUAGE sql IMMUTABLE AS $f$
  SELECT left(encode(sha256(convert_to(deck::text || '|' || num::text || '|' || array_to_string(cells, ','), 'UTF8')), 'hex'), 8)
$f$;

-- ---------------------------------------------------------------------------------------------------------------------------
-- physical_card_decks: one row per deck.

CREATE TABLE physical_card_decks (
  id                  integer     NOT NULL,
  label               text        NOT NULL,
  card_count          integer     NOT NULL,
  deck_hash           text        NOT NULL,
  created_by          text        NOT NULL,
  created_at          timestamptz NOT NULL DEFAULT now(),
  create_request_id   text        NOT NULL,
  activated_at        timestamptz,
  activate_request_id text,
  retired_at          timestamptz,
  tx_id               xid8        NOT NULL DEFAULT pg_current_xact_id(),
  CONSTRAINT physical_card_decks_pk PRIMARY KEY (id),
  CONSTRAINT physical_card_decks_label_uq UNIQUE (label),
  CONSTRAINT physical_card_decks_create_request_uq UNIQUE (create_request_id),
  CONSTRAINT physical_card_decks_activate_request_uq UNIQUE (activate_request_id),
  CONSTRAINT physical_card_decks_id_ck CHECK (id >= 1),
  CONSTRAINT physical_card_decks_label_ck CHECK (label = 'D' || id::text),
  CONSTRAINT physical_card_decks_count_ck CHECK (card_count = 400),
  CONSTRAINT physical_card_decks_hash_ck CHECK (deck_hash ~ '^[0-9a-f]{64}$'),
  CONSTRAINT physical_card_decks_actor_ck CHECK (created_by ~ '^[A-Za-z0-9_.:-]{1,64}$'),
  CONSTRAINT physical_card_decks_create_request_ck CHECK (create_request_id ~ '^[A-Za-z0-9_-]{8,64}$'),
  CONSTRAINT physical_card_decks_activate_request_ck CHECK (activate_request_id IS NULL OR activate_request_id ~ '^[A-Za-z0-9_-]{8,64}$'),
  CONSTRAINT physical_card_decks_activation_ck CHECK ((activated_at IS NULL) = (activate_request_id IS NULL)),
  CONSTRAINT physical_card_decks_retired_ck CHECK (retired_at IS NULL OR (activated_at IS NOT NULL AND retired_at >= activated_at))
);

-- At most one active deck, and at most one deck that was never activated. The second index also serializes two deck creations:
-- the later one waits for the earlier one's index entry and fails with 23505 if it commits.
CREATE UNIQUE INDEX physical_card_decks_one_active ON physical_card_decks ((true)) WHERE activated_at IS NOT NULL AND retired_at IS NULL;
CREATE UNIQUE INDEX physical_card_decks_one_pending ON physical_card_decks ((true)) WHERE activated_at IS NULL;

CREATE TRIGGER physical_card_decks_no_delete BEFORE DELETE ON physical_card_decks
  FOR EACH ROW EXECUTE FUNCTION physical_no_change_guard();
CREATE TRIGGER physical_card_decks_no_truncate BEFORE TRUNCATE ON physical_card_decks
  FOR EACH STATEMENT EXECUTE FUNCTION physical_no_change_guard();

-- A new deck is never active or retired yet, and is stamped with the real transaction id.
CREATE FUNCTION physical_card_decks_insert_guard() RETURNS trigger
LANGUAGE plpgsql AS $f$
BEGIN
  IF NEW.activated_at IS NOT NULL OR NEW.activate_request_id IS NOT NULL OR NEW.retired_at IS NOT NULL THEN
    RAISE EXCEPTION 'physical_card_decks: a new deck is neither active nor retired' USING ERRCODE = 'check_violation';
  END IF;
  NEW.created_at := now();
  NEW.tx_id := pg_current_xact_id();
  RETURN NEW;
END
$f$;
CREATE TRIGGER physical_card_decks_insert_guard BEFORE INSERT ON physical_card_decks
  FOR EACH ROW EXECUTE FUNCTION physical_card_decks_insert_guard();

-- Permitted UPDATE of a deck: activation (activated_at and activate_request_id from NULL, once) or retirement (retired_at from NULL,
-- once, after activation). Everything else is fixed.
CREATE FUNCTION physical_card_decks_update_guard() RETURNS trigger
LANGUAGE plpgsql AS $f$
BEGIN
  IF NEW.id <> OLD.id OR NEW.label <> OLD.label OR NEW.card_count <> OLD.card_count OR NEW.deck_hash <> OLD.deck_hash
     OR NEW.created_by <> OLD.created_by OR NEW.created_at <> OLD.created_at OR NEW.create_request_id <> OLD.create_request_id
     OR NEW.tx_id <> OLD.tx_id THEN
    RAISE EXCEPTION 'physical_card_decks: id, label, cards, hash and creation data never change' USING ERRCODE = 'check_violation';
  END IF;
  IF OLD.activated_at IS NOT NULL AND (NEW.activated_at IS DISTINCT FROM OLD.activated_at OR NEW.activate_request_id IS DISTINCT FROM OLD.activate_request_id) THEN
    RAISE EXCEPTION 'physical_card_decks: a deck is activated once' USING ERRCODE = 'check_violation';
  END IF;
  IF OLD.retired_at IS NOT NULL AND NEW.retired_at IS DISTINCT FROM OLD.retired_at THEN
    RAISE EXCEPTION 'physical_card_decks: a deck is retired once' USING ERRCODE = 'check_violation';
  END IF;
  IF OLD.activated_at IS NULL AND NEW.retired_at IS NOT NULL THEN
    RAISE EXCEPTION 'physical_card_decks: a deck that was never active cannot be retired' USING ERRCODE = 'check_violation';
  END IF;
  IF NEW.activated_at IS NOT DISTINCT FROM OLD.activated_at AND NEW.retired_at IS NOT DISTINCT FROM OLD.retired_at THEN
    RAISE EXCEPTION 'physical_card_decks: an update must activate or retire the deck' USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END
$f$;
CREATE TRIGGER physical_card_decks_update_guard BEFORE UPDATE ON physical_card_decks
  FOR EACH ROW EXECUTE FUNCTION physical_card_decks_update_guard();

-- ---------------------------------------------------------------------------------------------------------------------------
-- physical_cards: the 400 cards of each deck. Inserted only with their deck, never changed.

CREATE TABLE physical_cards (
  deck_id     integer  NOT NULL,
  number      smallint NOT NULL,
  cells       smallint[] NOT NULL,
  fingerprint text     NOT NULL,
  CONSTRAINT physical_cards_pk PRIMARY KEY (deck_id, number),
  CONSTRAINT physical_cards_deck_fk FOREIGN KEY (deck_id) REFERENCES physical_card_decks (id) ON DELETE RESTRICT,
  CONSTRAINT physical_cards_cells_uq UNIQUE (deck_id, cells),
  CONSTRAINT physical_cards_fingerprint_uq UNIQUE (deck_id, fingerprint),
  CONSTRAINT physical_cards_number_ck CHECK (number BETWEEN 1 AND 400),
  CONSTRAINT physical_cards_cells_ck CHECK (physical_card_cells_valid(cells)),
  CONSTRAINT physical_cards_fingerprint_ck CHECK (fingerprint IS NOT NULL AND fingerprint = physical_card_fingerprint(deck_id, number, cells))
);

-- Deck hash recomputed from the stored cards (see the header). NULL when the deck has no card.
CREATE FUNCTION physical_deck_hash(deck integer) RETURNS text
LANGUAGE sql STABLE AS $f$
  SELECT encode(sha256(convert_to(string_agg(number::text || '|' || array_to_string(cells, ','), E'\n' ORDER BY number), 'UTF8')), 'hex')
    FROM physical_cards WHERE deck_id = deck
$f$;

CREATE TRIGGER physical_cards_no_change BEFORE UPDATE OR DELETE ON physical_cards
  FOR EACH ROW EXECUTE FUNCTION physical_no_change_guard();
CREATE TRIGGER physical_cards_no_truncate BEFORE TRUNCATE ON physical_cards
  FOR EACH STATEMENT EXECUTE FUNCTION physical_no_change_guard();

-- A card is inserted by the transaction that created its deck, never later.
CREATE FUNCTION physical_cards_insert_guard() RETURNS trigger
LANGUAGE plpgsql AS $f$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM physical_card_decks WHERE id = NEW.deck_id AND tx_id = pg_current_xact_id()) THEN
    RAISE EXCEPTION 'physical_cards: cards are inserted only with their deck, in the same transaction' USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END
$f$;
CREATE TRIGGER physical_cards_insert_guard BEFORE INSERT ON physical_cards
  FOR EACH ROW EXECUTE FUNCTION physical_cards_insert_guard();

-- At COMMIT of a new deck: exactly 400 cards, the stored hash matches them, and exactly one card.deck.created audit record from this
-- transaction by the creator with exactly the approved payload.
CREATE FUNCTION physical_card_decks_commit_check() RETURNS trigger
LANGUAGE plpgsql AS $f$
DECLARE
  cards integer;
  n     integer;
BEGIN
  SELECT count(*) INTO cards FROM physical_cards WHERE deck_id = NEW.id;
  IF cards <> 400 OR physical_deck_hash(NEW.id) IS DISTINCT FROM NEW.deck_hash THEN
    RAISE EXCEPTION 'physical_card_decks: deck % needs exactly 400 cards matching its deck hash (found % cards)', NEW.id, cards
      USING ERRCODE = 'check_violation';
  END IF;
  SELECT count(*) INTO n
    FROM physical_audit a
   WHERE a.action = 'card.deck.created' AND a.xmin = pg_current_xact_id()::xid AND a.actor_id = NEW.created_by
     AND (CASE WHEN a.action = 'card.deck.created' THEN a.payload::jsonb END) ->> 'deckId' = NEW.id::text
     AND (CASE WHEN a.action = 'card.deck.created' THEN a.payload::jsonb END) ->> 'label' = NEW.label
     AND (CASE WHEN a.action = 'card.deck.created' THEN a.payload::jsonb END) ->> 'cardCount' = NEW.card_count::text
     AND (CASE WHEN a.action = 'card.deck.created' THEN a.payload::jsonb END) ->> 'deckHash' = NEW.deck_hash
     AND (SELECT array_agg(key ORDER BY key) FROM jsonb_object_keys(CASE WHEN a.action = 'card.deck.created' THEN a.payload::jsonb END) AS key)
         = ARRAY['cardCount', 'deckHash', 'deckId', 'label'];
  IF n <> 1 THEN
    RAISE EXCEPTION 'physical_card_decks: deck % needs exactly one matching card.deck.created audit record from the same transaction (found %)', NEW.id, n
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NULL;
END
$f$;
CREATE CONSTRAINT TRIGGER physical_card_decks_commit_check AFTER INSERT ON physical_card_decks
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION physical_card_decks_commit_check();

-- ---------------------------------------------------------------------------------------------------------------------------
-- physical_active_deck: the active deck pointer and the lock object. Exactly one row, inserted here, never removed.

CREATE TABLE physical_active_deck (
  singleton  boolean     NOT NULL DEFAULT true,
  deck_id    integer,
  version    integer     NOT NULL,
  changed_by text,
  changed_at timestamptz NOT NULL DEFAULT now(),
  tx_id      xid8        NOT NULL DEFAULT pg_current_xact_id(),
  CONSTRAINT physical_active_deck_pk PRIMARY KEY (singleton),
  CONSTRAINT physical_active_deck_deck_fk FOREIGN KEY (deck_id) REFERENCES physical_card_decks (id) ON DELETE RESTRICT,
  CONSTRAINT physical_active_deck_singleton_ck CHECK (singleton IS NOT NULL AND singleton),
  CONSTRAINT physical_active_deck_version_ck CHECK (version >= 1),
  CONSTRAINT physical_active_deck_actor_ck CHECK (changed_by IS NULL OR changed_by ~ '^[A-Za-z0-9_.:-]{1,64}$'),
  CONSTRAINT physical_active_deck_set_ck CHECK ((deck_id IS NULL) = (changed_by IS NULL))
);

INSERT INTO physical_active_deck (singleton, deck_id, version, changed_by) VALUES (true, NULL, 1, NULL);

CREATE TRIGGER physical_active_deck_no_insert BEFORE INSERT OR DELETE ON physical_active_deck
  FOR EACH ROW EXECUTE FUNCTION physical_no_change_guard();
CREATE TRIGGER physical_active_deck_no_truncate BEFORE TRUNCATE ON physical_active_deck
  FOR EACH STATEMENT EXECUTE FUNCTION physical_no_change_guard();

-- Permitted UPDATE of the pointer: to another deck that is not retired, version + 1, by a named actor, and never while a round is
-- live (backstop of the service check made after the FOR UPDATE lock).
CREATE FUNCTION physical_active_deck_guard() RETURNS trigger
LANGUAGE plpgsql AS $f$
BEGIN
  IF NEW.singleton IS DISTINCT FROM OLD.singleton OR NEW.deck_id IS NULL OR NEW.deck_id IS NOT DISTINCT FROM OLD.deck_id
     OR NEW.version <> OLD.version + 1 OR NEW.changed_by IS NULL THEN
    RAISE EXCEPTION 'physical_active_deck: a change must name another deck, an actor, and raise the version by 1' USING ERRCODE = 'check_violation';
  END IF;
  IF EXISTS (SELECT 1 FROM physical_rounds WHERE state IN ('selling', 'drawing', 'paused', 'won')) THEN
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
CREATE TRIGGER physical_active_deck_guard BEFORE UPDATE ON physical_active_deck
  FOR EACH ROW EXECUTE FUNCTION physical_active_deck_guard();

-- At COMMIT of a pointer change: the new deck was activated and the previous one retired by this same transaction, and exactly one
-- card.deck.activated audit record from this transaction by the same actor names both.
CREATE FUNCTION physical_check_deck_activation() RETURNS void
LANGUAGE plpgsql AS $f$
DECLARE
  p    physical_active_deck%ROWTYPE;
  prev integer;
  n    integer;
  cur  xid8 := pg_current_xact_id();
BEGIN
  SELECT * INTO p FROM physical_active_deck WHERE singleton;
  IF p.tx_id IS DISTINCT FROM cur THEN
    RAISE EXCEPTION 'physical_card_decks: a deck was activated or retired without the matching active deck change in the same transaction'
      USING ERRCODE = 'check_violation';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM physical_card_decks d
                  WHERE d.id = p.deck_id AND d.activated_at IS NOT NULL AND d.retired_at IS NULL AND d.xmin = cur::xid) THEN
    RAISE EXCEPTION 'physical_active_deck: deck % must be activated by the same transaction', p.deck_id USING ERRCODE = 'check_violation';
  END IF;
  SELECT id INTO prev FROM physical_card_decks d WHERE d.id <> p.deck_id AND d.retired_at IS NOT NULL AND d.xmin = cur::xid;
  IF EXISTS (SELECT 1 FROM physical_card_decks d WHERE d.id <> p.deck_id AND d.activated_at IS NOT NULL AND d.retired_at IS NULL) THEN
    RAISE EXCEPTION 'physical_active_deck: the previous deck must be retired by the same transaction' USING ERRCODE = 'check_violation';
  END IF;
  SELECT count(*) INTO n
    FROM physical_audit a
   WHERE a.action = 'card.deck.activated' AND a.xmin = cur::xid AND a.actor_id = p.changed_by
     AND (CASE WHEN a.action = 'card.deck.activated' THEN a.payload::jsonb END) ->> 'deckId' = p.deck_id::text
     AND (CASE WHEN a.action = 'card.deck.activated' THEN a.payload::jsonb END) -> 'previousDeckId' = COALESCE(to_jsonb(prev), 'null'::jsonb)
     AND (SELECT array_agg(key ORDER BY key) FROM jsonb_object_keys(CASE WHEN a.action = 'card.deck.activated' THEN a.payload::jsonb END) AS key)
         = ARRAY['deckId', 'previousDeckId'];
  IF n <> 1 THEN
    RAISE EXCEPTION 'physical_active_deck: the change needs exactly one matching card.deck.activated audit record from the same transaction (found %)', n
      USING ERRCODE = 'check_violation';
  END IF;
END
$f$;

CREATE FUNCTION physical_deck_activation_commit_check() RETURNS trigger
LANGUAGE plpgsql AS $f$
BEGIN
  PERFORM physical_check_deck_activation();
  RETURN NULL;
END
$f$;
CREATE CONSTRAINT TRIGGER physical_active_deck_commit_check AFTER UPDATE ON physical_active_deck
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION physical_deck_activation_commit_check();
CREATE CONSTRAINT TRIGGER physical_card_decks_change_check AFTER UPDATE ON physical_card_decks
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION physical_deck_activation_commit_check();

-- ---------------------------------------------------------------------------------------------------------------------------
-- physical_deck_cartelas: which cartelas the venue registered in which deck. Permanent.

CREATE TABLE physical_deck_cartelas (
  deck_id       integer     NOT NULL,
  number        smallint    NOT NULL,
  registered_by text        NOT NULL,
  registered_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT physical_deck_cartelas_pk PRIMARY KEY (deck_id, number),
  CONSTRAINT physical_deck_cartelas_card_fk FOREIGN KEY (deck_id, number) REFERENCES physical_cards (deck_id, number) ON DELETE RESTRICT,
  CONSTRAINT physical_deck_cartelas_cartela_fk FOREIGN KEY (number) REFERENCES physical_cartelas (number) ON DELETE RESTRICT,
  CONSTRAINT physical_deck_cartelas_actor_ck CHECK (registered_by ~ '^[A-Za-z0-9_.:-]{1,64}$')
);

CREATE TRIGGER physical_deck_cartelas_no_change BEFORE UPDATE OR DELETE ON physical_deck_cartelas
  FOR EACH ROW EXECUTE FUNCTION physical_no_change_guard();
CREATE TRIGGER physical_deck_cartelas_no_truncate BEFORE TRUNCATE ON physical_deck_cartelas
  FOR EACH STATEMENT EXECUTE FUNCTION physical_no_change_guard();

-- A cartela is registered only into the active deck. Takes the active deck row FOR SHARE (the registration already holds it).
CREATE FUNCTION physical_deck_cartelas_active_check() RETURNS trigger
LANGUAGE plpgsql AS $f$
DECLARE
  active integer;
BEGIN
  SELECT deck_id INTO active FROM physical_active_deck WHERE singleton FOR SHARE;
  IF active IS NULL OR NEW.deck_id <> active THEN
    RAISE EXCEPTION 'physical_deck_cartelas: cartelas are registered only into the active deck' USING ERRCODE = 'check_violation',
      CONSTRAINT = 'physical_deck_cartelas_active';
  END IF;
  RETURN NULL;
END
$f$;
CREATE TRIGGER physical_deck_cartelas_active_check AFTER INSERT ON physical_deck_cartelas
  FOR EACH ROW EXECUTE FUNCTION physical_deck_cartelas_active_check();

-- At COMMIT: a deck.cartelas.registered audit record from this transaction, by the same actor, for this deck, listing this number.
CREATE FUNCTION physical_deck_cartelas_commit_check() RETURNS trigger
LANGUAGE plpgsql AS $f$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM physical_audit a
                  WHERE a.action = 'deck.cartelas.registered' AND a.actor_id = NEW.registered_by AND a.xmin = pg_current_xact_id()::xid
                    AND (CASE WHEN a.action = 'deck.cartelas.registered' THEN a.payload::jsonb END) ->> 'deckId' = NEW.deck_id::text
                    AND (CASE WHEN a.action = 'deck.cartelas.registered' THEN a.payload::jsonb END) -> 'numbers' @> jsonb_build_array(NEW.number)) THEN
    RAISE EXCEPTION 'physical_deck_cartelas: cartela % registered in deck % without a matching deck.cartelas.registered audit record from the same transaction',
      NEW.number, NEW.deck_id USING ERRCODE = 'check_violation';
  END IF;
  RETURN NULL;
END
$f$;
CREATE CONSTRAINT TRIGGER physical_deck_cartelas_commit_check AFTER INSERT ON physical_deck_cartelas
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION physical_deck_cartelas_commit_check();

-- ---------------------------------------------------------------------------------------------------------------------------
-- physical_rounds.deck_id: the deck a round is played with. NULL only for rounds created before this migration.

ALTER TABLE physical_rounds ADD COLUMN deck_id integer;
ALTER TABLE physical_rounds ADD CONSTRAINT physical_rounds_deck_fk FOREIGN KEY (deck_id) REFERENCES physical_card_decks (id) ON DELETE RESTRICT;

-- A new round carries the active deck. An AFTER trigger, so every older refusal (0002 insert guard, CHECKs, the one-live index)
-- keeps its own error. The constraint name lets the service answer no_active_deck.
CREATE FUNCTION physical_rounds_deck_check() RETURNS trigger
LANGUAGE plpgsql AS $f$
DECLARE
  active integer;
BEGIN
  SELECT deck_id INTO active FROM physical_active_deck WHERE singleton FOR SHARE;
  IF NEW.deck_id IS NULL OR active IS NULL OR NEW.deck_id <> active THEN
    RAISE EXCEPTION 'physical_rounds: a new round must be created on the active deck' USING ERRCODE = 'check_violation',
      CONSTRAINT = 'physical_rounds_deck_active';
  END IF;
  RETURN NULL;
END
$f$;
CREATE TRIGGER physical_rounds_deck_check AFTER INSERT ON physical_rounds
  FOR EACH ROW EXECUTE FUNCTION physical_rounds_deck_check();

-- The deck of a round never changes. Named after physical_rounds_update_guard so the 0002 guard runs first.
CREATE FUNCTION physical_rounds_update_guard_deck() RETURNS trigger
LANGUAGE plpgsql AS $f$
BEGIN
  IF NEW.deck_id IS DISTINCT FROM OLD.deck_id THEN
    RAISE EXCEPTION 'physical_rounds: the deck of a round never changes' USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END
$f$;
CREATE TRIGGER physical_rounds_update_guard_deck BEFORE UPDATE ON physical_rounds
  FOR EACH ROW EXECUTE FUNCTION physical_rounds_update_guard_deck();

-- ---------------------------------------------------------------------------------------------------------------------------
-- physical_sales: the sold cartela must be registered in the round's deck. An AFTER trigger named after the foreign keys
-- (RI_ConstraintTrigger_* sorts before physical_*), so the 0003 guard, the CHECKs, the unique indexes and the foreign keys keep
-- their own errors. A round without a deck cannot sell.

CREATE FUNCTION physical_sales_deck_check() RETURNS trigger
LANGUAGE plpgsql AS $f$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM physical_rounds r JOIN physical_deck_cartelas c ON c.deck_id = r.deck_id
                  WHERE r.id = NEW.round_id AND c.number = NEW.cartela_number) THEN
    RAISE EXCEPTION 'physical_sales: cartela % is not registered in the deck of round %', NEW.cartela_number, NEW.round_id
      USING ERRCODE = 'check_violation', CONSTRAINT = 'physical_sales_deck_registered';
  END IF;
  RETURN NULL;
END
$f$;
CREATE TRIGGER physical_sales_deck_check AFTER INSERT ON physical_sales
  FOR EACH ROW EXECUTE FUNCTION physical_sales_deck_check();
