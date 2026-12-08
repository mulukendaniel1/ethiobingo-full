-- 0006_physical_operators_settings.sql
-- Operator dashboard B1: the operator allowlist, the per-operator PIN and the persistent settings a main admin approves.
-- Nothing here replaces application logic: src/domain/permissions.ts, src/domain/pin.ts and src/domain/settings.ts decide, the services
-- in src/services write, and the database refuses whatever slips past them.
--
--   physical_operators      the allowlist. resolveRole() makes an admin id an operator only while it has an active row here. A removal
--                           ends the row (removed_at / removed_by); a later re-add is a new row. Rows are never deleted.
--   physical_operator_pins  one scrypt hash per admin id (src/lib/pinHash.ts). Never the PIN itself. A reset deletes the row, so the
--                           operator sets a new PIN on next use.
--   physical_settings       one row per approved setting. No row means "not approved": round creation refuses without an approved
--                           operator commission (RULES.md has no default split), and the auto-draw interval falls back to its default.
--
-- Rule for every change in this file, as in 0002: the change and its audit record are written by ONE transaction, checked by a
-- deferred trigger at COMMIT through the audit row's xmin and pg_current_xact_id()::xid. The audit payload names the subject
-- (userId or setting); it never holds a PIN, a hash or any other secret.
-- Every CHECK tests IS NOT NULL explicitly: a CHECK that evaluates to NULL passes in PostgreSQL.
-- NEVER edit this file after it has been applied. Add a new migration instead.

-- ---------------------------------------------------------------------------------------------------------------------------
-- Operator allowlist

CREATE TABLE physical_operators (
  id         bigint      GENERATED ALWAYS AS IDENTITY,
  user_id    text        NOT NULL,
  added_by   text        NOT NULL,
  added_at   timestamptz NOT NULL DEFAULT now(),
  removed_by text,
  removed_at timestamptz,
  CONSTRAINT physical_operators_pk PRIMARY KEY (id),
  CONSTRAINT physical_operators_user_ck CHECK (user_id IS NOT NULL AND user_id ~ '^[A-Za-z0-9_.:-]{1,64}$'),
  CONSTRAINT physical_operators_added_by_ck CHECK (added_by IS NOT NULL AND added_by ~ '^[A-Za-z0-9_.:-]{1,64}$'),
  CONSTRAINT physical_operators_removed_ck CHECK (
    (removed_at IS NULL AND removed_by IS NULL)
    OR (removed_at IS NOT NULL AND removed_by IS NOT NULL AND removed_by ~ '^[A-Za-z0-9_.:-]{1,64}$' AND removed_at >= added_at)
  )
);
-- At most one active entry per admin id.
CREATE UNIQUE INDEX physical_operators_active_uq ON physical_operators (user_id) WHERE removed_at IS NULL;

-- The only change a row accepts: ending it once. Everything else is refused.
CREATE FUNCTION physical_operators_update_guard() RETURNS trigger
LANGUAGE plpgsql AS $f$
BEGIN
  IF OLD.removed_at IS NOT NULL THEN
    RAISE EXCEPTION 'physical_operators: entry % has already been removed', OLD.id USING ERRCODE = 'check_violation';
  END IF;
  IF NEW.removed_at IS NULL OR NEW.id <> OLD.id OR NEW.user_id <> OLD.user_id OR NEW.added_by <> OLD.added_by OR NEW.added_at <> OLD.added_at THEN
    RAISE EXCEPTION 'physical_operators: an entry can only be removed, never changed' USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END
$f$;
CREATE TRIGGER physical_operators_update_guard BEFORE UPDATE ON physical_operators
  FOR EACH ROW EXECUTE FUNCTION physical_operators_update_guard();
CREATE TRIGGER physical_operators_no_delete BEFORE DELETE ON physical_operators
  FOR EACH ROW EXECUTE FUNCTION physical_no_change_guard();
CREATE TRIGGER physical_operators_no_truncate BEFORE TRUNCATE ON physical_operators
  FOR EACH STATEMENT EXECUTE FUNCTION physical_no_change_guard();

-- Adding needs an operator.added record, removing an operator.removed record: same transaction, same actor, same userId.
CREATE FUNCTION physical_operators_commit_check() RETURNS trigger
LANGUAGE plpgsql AS $f$
DECLARE
  want_action text := CASE WHEN TG_OP = 'INSERT' THEN 'operator.added' ELSE 'operator.removed' END;
  want_actor  text := CASE WHEN TG_OP = 'INSERT' THEN NEW.added_by ELSE NEW.removed_by END;
BEGIN
  IF NOT EXISTS (SELECT 1 FROM physical_audit a
                  WHERE a.action = want_action AND a.actor_id = want_actor AND a.xmin = pg_current_xact_id()::xid
                    AND a.payload::jsonb ->> 'userId' = NEW.user_id) THEN
    RAISE EXCEPTION 'physical_operators: % without a matching % audit record from the same transaction', lower(TG_OP), want_action
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NULL;
END
$f$;
CREATE CONSTRAINT TRIGGER physical_operators_commit_check AFTER INSERT OR UPDATE ON physical_operators
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION physical_operators_commit_check();

-- ---------------------------------------------------------------------------------------------------------------------------
-- Operator PINs

-- Hash format written by src/lib/pinHash.ts: scrypt$<N>$<r>$<p>$<salt, base64url>$<hash, base64url>.
CREATE TABLE physical_operator_pins (
  user_id  text        NOT NULL,
  pin_hash text        NOT NULL,
  set_by   text        NOT NULL,
  set_at   timestamptz NOT NULL DEFAULT now(),
  version  integer     NOT NULL,
  CONSTRAINT physical_operator_pins_pk PRIMARY KEY (user_id),
  CONSTRAINT physical_operator_pins_user_ck CHECK (user_id IS NOT NULL AND user_id ~ '^[A-Za-z0-9_.:-]{1,64}$'),
  CONSTRAINT physical_operator_pins_set_by_ck CHECK (set_by IS NOT NULL AND set_by ~ '^[A-Za-z0-9_.:-]{1,64}$'),
  CONSTRAINT physical_operator_pins_hash_ck CHECK (
    pin_hash IS NOT NULL AND pin_hash ~ '^scrypt\$[0-9]{1,8}\$[0-9]{1,3}\$[0-9]{1,3}\$[A-Za-z0-9_-]{22,88}\$[A-Za-z0-9_-]{43,88}$'
  ),
  CONSTRAINT physical_operator_pins_version_ck CHECK (version IS NOT NULL AND version >= 1)
);

-- A first PIN has version 1. A change keeps the user and adds 1 to the version.
CREATE FUNCTION physical_operator_pins_guard() RETURNS trigger
LANGUAGE plpgsql AS $f$
BEGIN
  IF TG_OP = 'INSERT' THEN
    IF NEW.version <> 1 THEN
      RAISE EXCEPTION 'physical_operator_pins: a new PIN starts at version 1' USING ERRCODE = 'check_violation';
    END IF;
  ELSIF NEW.user_id <> OLD.user_id OR NEW.version <> OLD.version + 1 THEN
    RAISE EXCEPTION 'physical_operator_pins: a PIN change keeps the user and adds 1 to the version' USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END
$f$;
CREATE TRIGGER physical_operator_pins_guard BEFORE INSERT OR UPDATE ON physical_operator_pins
  FOR EACH ROW EXECUTE FUNCTION physical_operator_pins_guard();
CREATE TRIGGER physical_operator_pins_no_truncate BEFORE TRUNCATE ON physical_operator_pins
  FOR EACH STATEMENT EXECUTE FUNCTION physical_no_change_guard();

-- Setting needs pin.set, changing pin.changed (same actor as set_by), resetting (DELETE) pin.reset: same transaction, same userId.
CREATE FUNCTION physical_operator_pins_commit_check() RETURNS trigger
LANGUAGE plpgsql AS $f$
DECLARE
  subject     text := CASE WHEN TG_OP = 'DELETE' THEN OLD.user_id ELSE NEW.user_id END;
  want_action text := CASE TG_OP WHEN 'INSERT' THEN 'pin.set' WHEN 'UPDATE' THEN 'pin.changed' ELSE 'pin.reset' END;
BEGIN
  IF NOT EXISTS (SELECT 1 FROM physical_audit a
                  WHERE a.action = want_action AND a.xmin = pg_current_xact_id()::xid AND a.payload::jsonb ->> 'userId' = subject
                    AND (TG_OP = 'DELETE' OR a.actor_id = NEW.set_by)) THEN
    RAISE EXCEPTION 'physical_operator_pins: % without a matching % audit record from the same transaction', lower(TG_OP), want_action
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NULL;
END
$f$;
CREATE CONSTRAINT TRIGGER physical_operator_pins_commit_check AFTER INSERT OR UPDATE OR DELETE ON physical_operator_pins
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION physical_operator_pins_commit_check();

-- ---------------------------------------------------------------------------------------------------------------------------
-- Settings

-- The keys and ranges mirror src/domain/settings.ts; test/pg.settings.test.ts compares the two.
--   operator_commission_bp  0 to 5000 basis points (RULES.md). No default.
--   auto_draw_interval_ms   1000 to 60000 ms. Default 4000 when no row exists (RULES.md).
CREATE TABLE physical_settings (
  key        text        NOT NULL,
  value      integer     NOT NULL,
  version    integer     NOT NULL,
  updated_by text        NOT NULL,
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT physical_settings_pk PRIMARY KEY (key),
  CONSTRAINT physical_settings_value_ck CHECK (
    key IS NOT NULL AND value IS NOT NULL AND (
      (key = 'operator_commission_bp' AND value BETWEEN 0 AND 5000)
      OR (key = 'auto_draw_interval_ms' AND value BETWEEN 1000 AND 60000)
    )
  ),
  CONSTRAINT physical_settings_version_ck CHECK (version IS NOT NULL AND version >= 1),
  CONSTRAINT physical_settings_actor_ck CHECK (updated_by IS NOT NULL AND updated_by ~ '^[A-Za-z0-9_.:-]{1,64}$')
);

CREATE FUNCTION physical_settings_guard() RETURNS trigger
LANGUAGE plpgsql AS $f$
BEGIN
  IF TG_OP = 'INSERT' THEN
    IF NEW.version <> 1 THEN
      RAISE EXCEPTION 'physical_settings: a new setting starts at version 1' USING ERRCODE = 'check_violation';
    END IF;
  ELSIF NEW.key <> OLD.key OR NEW.version <> OLD.version + 1 THEN
    RAISE EXCEPTION 'physical_settings: a change keeps the key and adds 1 to the version' USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END
$f$;
CREATE TRIGGER physical_settings_guard BEFORE INSERT OR UPDATE ON physical_settings
  FOR EACH ROW EXECUTE FUNCTION physical_settings_guard();
CREATE TRIGGER physical_settings_no_delete BEFORE DELETE ON physical_settings
  FOR EACH ROW EXECUTE FUNCTION physical_no_change_guard();
CREATE TRIGGER physical_settings_no_truncate BEFORE TRUNCATE ON physical_settings
  FOR EACH STATEMENT EXECUTE FUNCTION physical_no_change_guard();

-- Every value written needs a settings.changed record from the same transaction and the same actor naming the setting.
CREATE FUNCTION physical_settings_commit_check() RETURNS trigger
LANGUAGE plpgsql AS $f$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM physical_audit a
                  WHERE a.action = 'settings.changed' AND a.actor_id = NEW.updated_by AND a.xmin = pg_current_xact_id()::xid
                    AND a.payload::jsonb ->> 'setting' = NEW.key) THEN
    RAISE EXCEPTION 'physical_settings: % changed without a settings.changed audit record from the same transaction', NEW.key
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NULL;
END
$f$;
CREATE CONSTRAINT TRIGGER physical_settings_commit_check AFTER INSERT OR UPDATE ON physical_settings
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION physical_settings_commit_check();
