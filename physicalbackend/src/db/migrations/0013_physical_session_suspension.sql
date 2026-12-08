-- Migration 0013 (B3b corrections): a suspension ends the operator's open session, so reinstating never revives it.
--   physical_account_sessions_end_ck            adds the end reason 'suspended'; every existing row satisfies it
--   physical_account_sessions_commit_check()    'suspended' needs subscription.suspended or subscription.reinstated for the same
--                                               userId in the same transaction, AND that subscription row changed in this transaction;
--                                               'disabled' becomes explicit; any other reason is refused
-- Nothing else changes: 0012 is never edited (its checksum is recorded), no rows are written, the guard and no-delete triggers stay.
-- The application side: src/services/subscriptionService.ts (suspend ends the session, reinstate ends any that is still open).
-- Rollback: src/db/rollback/0013_physical_session_suspension.rollback.sql (by hand only, backend stopped).
ALTER TABLE physical_account_sessions DROP CONSTRAINT physical_account_sessions_end_ck;
ALTER TABLE physical_account_sessions ADD CONSTRAINT physical_account_sessions_end_ck CHECK (
  (ended_at IS NULL AND end_reason IS NULL)
  OR (ended_at IS NOT NULL AND ended_at >= created_at
      AND end_reason IN ('logout', 'replaced', 'password_changed', 'reset', 'disabled', 'expired', 'suspended'))
);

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
    WHEN 'disabled' THEN ARRAY['operator.removed']
    WHEN 'suspended' THEN ARRAY['subscription.suspended', 'subscription.reinstated']
  END;
  IF want_actions IS NULL THEN
    RAISE EXCEPTION 'physical_account_sessions: unknown end reason %', NEW.end_reason USING ERRCODE = 'check_violation';
  END IF;
  by_self := NEW.end_reason IN ('logout', 'replaced', 'expired', 'password_changed');
  IF NOT EXISTS (SELECT 1 FROM physical_audit a
                  WHERE a.action = ANY (want_actions) AND a.xmin = pg_current_xact_id()::xid
                    AND a.payload::jsonb ->> 'userId' = NEW.user_id
                    AND (NOT by_self OR a.actor_id = NEW.user_id)) THEN
    RAISE EXCEPTION 'physical_account_sessions: a session ended (%) without a matching % audit record from the same transaction',
      NEW.end_reason, want_actions[1] USING ERRCODE = 'check_violation';
  END IF;
  -- A suspension ending is tied to a real suspension or reinstatement: the operator's subscription row changed in this transaction
  -- (savepoints are refused by UnitOfWork, so xmin is exact). An audit record alone is not enough.
  IF NEW.end_reason = 'suspended' AND NOT EXISTS (
       SELECT 1 FROM physical_operator_subscriptions s WHERE s.user_id = NEW.user_id AND s.xmin = pg_current_xact_id()::xid) THEN
    RAISE EXCEPTION 'physical_account_sessions: a session ended (suspended) without a suspension or reinstatement in the same transaction'
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NULL;
END
$f$;
