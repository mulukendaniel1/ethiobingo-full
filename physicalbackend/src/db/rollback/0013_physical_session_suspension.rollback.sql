-- Rollback of migration 0013_physical_session_suspension.sql. NEVER run automatically: it lives outside src/db/migrations, so the
-- migration runner never loads it. Run by hand, only with the owner's approval, after a verified pg_dump, with the backend STOPPED:
--   1. stop the backend (the runner refuses to start old code while 0013 is recorded, and new code needs 0013)
--   2. pg_dump, verified        3. this script        4. deploy the code without 0013        5. start
-- A failure (lock_timeout, any error) changes nothing: redeploy the new code and start it.
-- No row is ever deleted or changed. Two outcomes:
--   no session ended as 'suspended'   end_ck and the commit check are restored exactly as 0012 wrote them
--   such sessions exist               the commit check is restored as 0012 wrote it; the wider end_ck is KEPT, because 0012's
--                                     would reject those rows (ended sessions can never be changed). A NOTICE says so.
-- Either way the 0013 row of physical_schema_migrations is deleted, so a later start with 0013 in the code applies it again
-- (0013 drops end_ck by name before adding it, so it applies on either outcome).
-- test/pg.sessionSuspension.test.ts runs it on throw-away test schemas only.
BEGIN;

SET LOCAL lock_timeout = '10s';

DO $rollback$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM physical_schema_migrations WHERE id = '0013' AND name = 'physical_session_suspension') THEN
    RAISE EXCEPTION 'rollback 0013: migration 0013 is not recorded here';
  END IF;
  IF EXISTS (SELECT 1 FROM physical_schema_migrations WHERE id > '0013') THEN
    RAISE EXCEPTION 'rollback 0013 refused: a later migration is recorded; roll that back first';
  END IF;
END
$rollback$;

LOCK TABLE physical_account_sessions IN ACCESS EXCLUSIVE MODE;

-- The 0012 function, verbatim.
CREATE OR REPLACE FUNCTION physical_account_sessions_commit_check() RETURNS trigger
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

DO $rollback$
DECLARE
  n bigint;
BEGIN
  SELECT count(*) INTO n FROM physical_account_sessions WHERE end_reason = 'suspended';
  IF n = 0 THEN
    ALTER TABLE physical_account_sessions DROP CONSTRAINT physical_account_sessions_end_ck;
    ALTER TABLE physical_account_sessions ADD CONSTRAINT physical_account_sessions_end_ck CHECK (
      (ended_at IS NULL AND end_reason IS NULL)
      OR (ended_at IS NOT NULL AND ended_at >= created_at
          AND end_reason IN ('logout', 'replaced', 'password_changed', 'reset', 'disabled', 'expired'))
    );
  ELSE
    RAISE NOTICE 'rollback 0013: % session(s) ended as suspended; the wider physical_account_sessions_end_ck is kept', n;
  END IF;
END
$rollback$;

DELETE FROM physical_schema_migrations WHERE id = '0013' AND name = 'physical_session_suspension';

COMMIT;
