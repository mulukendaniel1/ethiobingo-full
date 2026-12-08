-- 0012_physical_operator_accounts.sql
-- Physical-owned operator accounts (B3a, owner-approved plan): operators who sign in to Physical Bingo with a username and password
-- issued by the main admin, instead of an Online Bingo account. The main admin keeps signing in through Online Bingo and never has a
-- row here. Additive only: no existing table, row or constraint is changed.
-- Nothing here replaces application logic: src/domain/account.ts and src/domain/passwordPolicy.ts decide, the services (B3b and
-- later) write, and the database refuses whatever slips past them.
--
--   physical_operator_accounts  one row per account. The password is stored only as an Argon2id hash (src/lib/passwordHash.ts). The id,
--                               username, phone, name, location and creator never change; a password change or reset adds 1 to the
--                               version. A password set at creation is temporary (must_change_password). Rows are never deleted.
--   physical_account_sessions   one row per login: a random public id for the audit trail and the SHA-256 of the token, never the token.
--                               12 hours from login, never extended. A row can only be ended, once, with a reason. At most one open
--                               session per account. Rows are never deleted.
--
-- Rule for every write, as in 0006 and 0011: the change and its audit record are written by ONE transaction, checked by a deferred
-- trigger at COMMIT through the audit row's xmin and pg_current_xact_id()::xid. Audit payloads never hold a password, a hash or a token.
-- Every CHECK tests IS NOT NULL explicitly: a CHECK that evaluates to NULL passes in PostgreSQL.
-- The formats and reasons mirror src/domain/account.ts; test/pg.accountSchema.test.ts compares the two.
-- Rollback (never automatic): src/db/rollback/0012_physical_operator_accounts.rollback.sql, refused while any account exists.
-- NEVER edit this file after it has been applied. Add a new migration instead.

-- ---------------------------------------------------------------------------------------------------------------------------
-- Accounts

CREATE TABLE physical_operator_accounts (
  user_id              text        NOT NULL,
  username             text        NOT NULL,
  phone_e164           text        NOT NULL,
  full_name            text        NOT NULL,
  location             text        NOT NULL,
  password_hash        text        NOT NULL,
  must_change_password boolean     NOT NULL,
  password_changed_at  timestamptz NOT NULL DEFAULT now(),
  created_by           text        NOT NULL,
  created_at           timestamptz NOT NULL DEFAULT now(),
  version              integer     NOT NULL,
  CONSTRAINT physical_operator_accounts_pk PRIMARY KEY (user_id),
  CONSTRAINT physical_operator_accounts_id_ck CHECK (user_id IS NOT NULL AND user_id ~ '^pa_[a-z2-7]{26}$'),
  CONSTRAINT physical_operator_accounts_username_ck CHECK (
    username IS NOT NULL AND username ~ '^[a-z][a-z0-9._-]{2,31}$'
    AND username NOT IN ('admin', 'main_admin', 'mainadmin', 'root', 'system', 'operator', 'support')
  ),
  CONSTRAINT physical_operator_accounts_phone_ck CHECK (phone_e164 IS NOT NULL AND phone_e164 ~ '^\+251[79][0-9]{8}$'),
  CONSTRAINT physical_operator_accounts_name_ck CHECK (
    full_name IS NOT NULL AND char_length(full_name) BETWEEN 2 AND 80 AND full_name !~ '[[:cntrl:]]' AND full_name = btrim(full_name)
  ),
  CONSTRAINT physical_operator_accounts_location_ck CHECK (
    location IS NOT NULL AND char_length(location) BETWEEN 2 AND 80 AND location !~ '[[:cntrl:]]' AND location = btrim(location)
  ),
  -- An Argon2id PHC string (src/lib/passwordHash.ts PASSWORD_HASH_RE): version 19, at least the approved m=19456 KiB and t=2,
  -- a salt of 16 to 64 bytes and a 32-byte hash, both in unpadded standard base64. A plain password can never be stored here.
  CONSTRAINT physical_operator_accounts_hash_ck CHECK (
    password_hash IS NOT NULL
    AND password_hash ~ '^\$argon2id\$v=19\$m=[0-9]{1,7},t=[0-9]{1,3},p=[0-9]{1,3}\$[A-Za-z0-9+/]{22,86}\$[A-Za-z0-9+/]{43}$'
    AND substring(password_hash FROM '^\$argon2id\$v=19\$m=([0-9]+),')::numeric >= 19456
    AND substring(password_hash FROM ',t=([0-9]+),')::numeric >= 2
    AND substring(password_hash FROM ',p=([0-9]+)\$')::numeric >= 1
  ),
  CONSTRAINT physical_operator_accounts_flag_ck CHECK (must_change_password IS NOT NULL),
  CONSTRAINT physical_operator_accounts_created_by_ck CHECK (created_by IS NOT NULL AND created_by ~ '^[A-Za-z0-9_.:-]{1,64}$'),
  CONSTRAINT physical_operator_accounts_version_ck CHECK (version IS NOT NULL AND version >= 1),
  CONSTRAINT physical_operator_accounts_changed_ck CHECK (password_changed_at IS NOT NULL AND password_changed_at >= created_at)
);
CREATE UNIQUE INDEX physical_operator_accounts_username_uq ON physical_operator_accounts (username);
CREATE UNIQUE INDEX physical_operator_accounts_phone_uq ON physical_operator_accounts (phone_e164);

-- A new account starts at version 1 with a temporary password. Afterwards only the password changes: the hash, the flag and the time,
-- with the version up by exactly 1. Everything else is fixed.
CREATE FUNCTION physical_operator_accounts_guard() RETURNS trigger
LANGUAGE plpgsql AS $f$
BEGIN
  IF TG_OP = 'INSERT' THEN
    IF NEW.version <> 1 OR NOT NEW.must_change_password THEN
      RAISE EXCEPTION 'physical_operator_accounts: a new account starts at version 1 with a temporary password' USING ERRCODE = 'check_violation';
    END IF;
  ELSIF NEW.user_id <> OLD.user_id OR NEW.username <> OLD.username OR NEW.phone_e164 <> OLD.phone_e164 OR NEW.full_name <> OLD.full_name
     OR NEW.location <> OLD.location OR NEW.created_by <> OLD.created_by OR NEW.created_at <> OLD.created_at
     OR NEW.version <> OLD.version + 1 OR NEW.password_hash = OLD.password_hash OR NEW.password_changed_at < OLD.password_changed_at THEN
    RAISE EXCEPTION 'physical_operator_accounts: only the password changes, with a new hash, and the version goes up by 1'
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END
$f$;
CREATE TRIGGER physical_operator_accounts_guard BEFORE INSERT OR UPDATE ON physical_operator_accounts
  FOR EACH ROW EXECUTE FUNCTION physical_operator_accounts_guard();
CREATE TRIGGER physical_operator_accounts_no_delete BEFORE DELETE ON physical_operator_accounts
  FOR EACH ROW EXECUTE FUNCTION physical_no_change_guard();
CREATE TRIGGER physical_operator_accounts_no_truncate BEFORE TRUNCATE ON physical_operator_accounts
  FOR EACH STATEMENT EXECUTE FUNCTION physical_no_change_guard();

-- Creating needs account.created by the creator; a password the operator sets (flag cleared) needs account.password.changed by the
-- operator; a temporary password (flag set again) needs account.password.reset. Same transaction, same userId, same version.
CREATE FUNCTION physical_operator_accounts_commit_check() RETURNS trigger
LANGUAGE plpgsql AS $f$
DECLARE
  want_action text := CASE WHEN TG_OP = 'INSERT' THEN 'account.created'
                           WHEN NEW.must_change_password THEN 'account.password.reset'
                           ELSE 'account.password.changed' END;
BEGIN
  IF NOT EXISTS (SELECT 1 FROM physical_audit a
                  WHERE a.action = want_action AND a.xmin = pg_current_xact_id()::xid
                    AND a.payload::jsonb ->> 'userId' = NEW.user_id
                    AND (a.payload::jsonb -> 'version') = to_jsonb(NEW.version)
                    AND (want_action <> 'account.created' OR a.actor_id = NEW.created_by)
                    AND (want_action <> 'account.password.changed' OR a.actor_id = NEW.user_id)) THEN
    RAISE EXCEPTION 'physical_operator_accounts: % without a matching % audit record from the same transaction', lower(TG_OP), want_action
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NULL;
END
$f$;
CREATE CONSTRAINT TRIGGER physical_operator_accounts_commit_check AFTER INSERT OR UPDATE ON physical_operator_accounts
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION physical_operator_accounts_commit_check();

-- ---------------------------------------------------------------------------------------------------------------------------
-- Sessions

CREATE TABLE physical_account_sessions (
  session_id   text        NOT NULL,
  token_sha256 text        NOT NULL,
  user_id      text        NOT NULL,
  created_at   timestamptz NOT NULL DEFAULT now(),
  expires_at   timestamptz NOT NULL,
  ended_at     timestamptz,
  end_reason   text,
  CONSTRAINT physical_account_sessions_pk PRIMARY KEY (session_id),
  CONSTRAINT physical_account_sessions_token_uq UNIQUE (token_sha256),
  CONSTRAINT physical_account_sessions_user_fk FOREIGN KEY (user_id) REFERENCES physical_operator_accounts (user_id),
  CONSTRAINT physical_account_sessions_id_ck CHECK (session_id IS NOT NULL AND session_id ~ '^ps_[a-z2-7]{26}$'),
  CONSTRAINT physical_account_sessions_token_ck CHECK (token_sha256 IS NOT NULL AND token_sha256 ~ '^[0-9a-f]{64}$'),
  CONSTRAINT physical_account_sessions_life_ck CHECK (created_at IS NOT NULL AND expires_at IS NOT NULL AND expires_at = created_at + interval '12 hours'),
  CONSTRAINT physical_account_sessions_end_ck CHECK (
    (ended_at IS NULL AND end_reason IS NULL)
    OR (ended_at IS NOT NULL AND ended_at >= created_at
        AND end_reason IN ('logout', 'replaced', 'password_changed', 'reset', 'disabled', 'expired'))
  )
);
-- At most one open session per account: a new login ends the previous one in its own transaction.
CREATE UNIQUE INDEX physical_account_sessions_open_uq ON physical_account_sessions (user_id) WHERE ended_at IS NULL;
CREATE INDEX physical_account_sessions_user_ix ON physical_account_sessions (user_id, created_at);

-- A session starts open. The only change it accepts is ending it, once; nothing else ever changes.
CREATE FUNCTION physical_account_sessions_guard() RETURNS trigger
LANGUAGE plpgsql AS $f$
BEGIN
  IF TG_OP = 'INSERT' THEN
    IF NEW.ended_at IS NOT NULL THEN
      RAISE EXCEPTION 'physical_account_sessions: a session starts open' USING ERRCODE = 'check_violation';
    END IF;
  ELSIF OLD.ended_at IS NOT NULL THEN
    RAISE EXCEPTION 'physical_account_sessions: session % has already ended', OLD.session_id USING ERRCODE = 'check_violation';
  ELSIF NEW.ended_at IS NULL OR NEW.session_id <> OLD.session_id OR NEW.token_sha256 <> OLD.token_sha256 OR NEW.user_id <> OLD.user_id
     OR NEW.created_at <> OLD.created_at OR NEW.expires_at <> OLD.expires_at THEN
    RAISE EXCEPTION 'physical_account_sessions: a session can only be ended, never changed' USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END
$f$;
CREATE TRIGGER physical_account_sessions_guard BEFORE INSERT OR UPDATE ON physical_account_sessions
  FOR EACH ROW EXECUTE FUNCTION physical_account_sessions_guard();
CREATE TRIGGER physical_account_sessions_no_delete BEFORE DELETE ON physical_account_sessions
  FOR EACH ROW EXECUTE FUNCTION physical_no_change_guard();
CREATE TRIGGER physical_account_sessions_no_truncate BEFORE TRUNCATE ON physical_account_sessions
  FOR EACH STATEMENT EXECUTE FUNCTION physical_no_change_guard();

-- Opening needs account.login (or account.password.changed, which issues a new session) naming the session, by the account itself.
-- Ending needs the record of its reason (src/domain/account.ts SESSION_END_ACTION) for the same userId: logout, replaced and expired
-- by the account itself (expired and replaced are closed by the next login), password_changed by the account, reset and disabled by
-- whoever made that change. Same transaction.
CREATE FUNCTION physical_account_sessions_commit_check() RETURNS trigger
LANGUAGE plpgsql AS $f$
DECLARE
  want_actions text[];
  by_self      boolean;
BEGIN
  IF TG_OP = 'INSERT' THEN
    IF NOT EXISTS (SELECT 1 FROM physical_audit a
                    WHERE a.action IN ('account.login', 'account.password.changed') AND a.xmin = pg_current_xact_id()::xid
                      AND a.actor_id = NEW.user_id AND a.payload::jsonb ->> 'userId' = NEW.user_id
                      AND a.payload::jsonb ->> 'sessionId' = NEW.session_id) THEN
      RAISE EXCEPTION 'physical_account_sessions: a session opened without a matching account.login audit record from the same transaction'
        USING ERRCODE = 'check_violation';
    END IF;
    RETURN NULL;
  END IF;
  want_actions := CASE NEW.end_reason
    WHEN 'logout' THEN ARRAY['account.logout']
    WHEN 'replaced' THEN ARRAY['account.login']
    WHEN 'expired' THEN ARRAY['account.login']
    WHEN 'password_changed' THEN ARRAY['account.password.changed']
    WHEN 'reset' THEN ARRAY['account.password.reset']
    ELSE ARRAY['operator.removed'] END;
  by_self := NEW.end_reason IN ('logout', 'replaced', 'expired', 'password_changed');
  IF NOT EXISTS (SELECT 1 FROM physical_audit a
                  WHERE a.action = ANY (want_actions) AND a.xmin = pg_current_xact_id()::xid
                    AND a.payload::jsonb ->> 'userId' = NEW.user_id
                    AND (NOT by_self OR a.actor_id = NEW.user_id)) THEN
    RAISE EXCEPTION 'physical_account_sessions: a session ended (%) without a matching % audit record from the same transaction',
      NEW.end_reason, want_actions[1] USING ERRCODE = 'check_violation';
  END IF;
  RETURN NULL;
END
$f$;
CREATE CONSTRAINT TRIGGER physical_account_sessions_commit_check AFTER INSERT OR UPDATE ON physical_account_sessions
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION physical_account_sessions_commit_check();
