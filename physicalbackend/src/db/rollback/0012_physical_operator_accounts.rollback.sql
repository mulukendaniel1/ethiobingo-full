-- Rollback of migration 0012_physical_operator_accounts.sql. NEVER run automatically: it lives outside src/db/migrations, so the
-- migration runner never loads it. Run by hand, only with the owner's approval, and only after a verified pg_dump backup of the target.
-- One transaction: it removes the two account tables and their functions, and the 0012 row of physical_schema_migrations, so the
-- runner applies 0012 again on its next start. Nothing else is touched; audit records stay (the audit log is append-only).
-- It refuses while any account exists: accounts and sessions cannot be recovered after a drop. With accounts present, restore the
-- backup taken before 0012 instead. test/pg.accountSchema.test.ts runs it on throw-away test schemas only (apply, roll back, apply,
-- and a creation that commits while the rollback waits).
--
-- Locking: both tables are locked ACCESS EXCLUSIVE before the account check, always in the same order (accounts, then sessions; the
-- order the application touches them), so no account can be created or committed between the check and the drop. A creation still in
-- progress makes the rollback wait; when it commits, the check sees the account and refuses. lock_timeout bounds the wait: the
-- rollback then fails with nothing changed instead of queueing in front of every request. A deadlock with a running request is
-- resolved by PostgreSQL aborting one of the two; either way nothing is lost.
BEGIN;

SET LOCAL lock_timeout = '10s';

DO $rollback$
BEGIN
  IF to_regclass('physical_operator_accounts') IS NULL OR to_regclass('physical_account_sessions') IS NULL THEN
    RAISE EXCEPTION 'rollback 0012: the account tables do not exist here (is 0012 applied?)';
  END IF;
  IF EXISTS (SELECT 1 FROM physical_schema_migrations WHERE id > '0012') THEN
    RAISE EXCEPTION 'rollback 0012 refused: a later migration is recorded; roll that back first (0013: its own rollback script)';
  END IF;
END
$rollback$;

LOCK TABLE physical_operator_accounts, physical_account_sessions IN ACCESS EXCLUSIVE MODE;

DO $rollback$
BEGIN
  IF EXISTS (SELECT 1 FROM physical_operator_accounts) OR EXISTS (SELECT 1 FROM physical_account_sessions) THEN
    RAISE EXCEPTION 'rollback 0012 refused: operator accounts exist; restore the backup taken before 0012 instead';
  END IF;
END
$rollback$;

DROP TABLE physical_account_sessions;
DROP TABLE physical_operator_accounts;
DROP FUNCTION physical_account_sessions_commit_check();
DROP FUNCTION physical_account_sessions_guard();
DROP FUNCTION physical_operator_accounts_commit_check();
DROP FUNCTION physical_operator_accounts_guard();
DELETE FROM physical_schema_migrations WHERE id = '0012' AND name = 'physical_operator_accounts';

COMMIT;
