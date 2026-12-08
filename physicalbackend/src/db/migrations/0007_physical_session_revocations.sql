-- 0007_physical_session_revocations.sql
-- B3: server-side logout. The online admin logout revokes nothing (docs/physical-bingo/AUTH_AND_SECURITY.md), so physicalbackend
-- keeps its own list of revoked sessions. Every authenticated request looks its token up here before any cached identity is used,
-- and every HTTP write checks it again inside its own transaction, so no write authorized by a revoked token commits after the
-- revocation commits.
--
--   physical_session_revocations  one row per revoked token. token_fp is the SHA-256 of the token (src/auth/bearer.ts
--                                 tokenFingerprint), never the token. expires_at is the token's own exp: a row may be deleted only
--                                 one hour after it, when the token is refused locally anyway (src/auth/jwtClaims.ts). A token
--                                 without exp is never pruned.
--
-- Rule, as in 0002 and 0006: the revocation and its session.revoked audit record are written by ONE transaction, checked by a
-- deferred trigger at COMMIT through the audit row's xmin and pg_current_xact_id()::xid. The audit payload is empty: it never holds
-- the token or its fingerprint.
-- A revocation is never changed and never removed early: an UPDATE, a TRUNCATE or a DELETE before the pruning margin is refused.
-- Every CHECK tests IS NOT NULL explicitly: a CHECK that evaluates to NULL passes in PostgreSQL.
-- NEVER edit this file after it has been applied. Add a new migration instead.

CREATE TABLE physical_session_revocations (
  token_fp   text        NOT NULL,
  user_id    text        NOT NULL,
  revoked_at timestamptz NOT NULL DEFAULT now(),
  expires_at timestamptz,
  CONSTRAINT physical_session_revocations_pk PRIMARY KEY (token_fp),
  CONSTRAINT physical_session_revocations_fp_ck CHECK (token_fp IS NOT NULL AND token_fp ~ '^[0-9a-f]{64}$'),
  CONSTRAINT physical_session_revocations_user_ck CHECK (user_id IS NOT NULL AND user_id ~ '^[A-Za-z0-9_.:-]{1,64}$'),
  CONSTRAINT physical_session_revocations_revoked_ck CHECK (revoked_at IS NOT NULL),
  CONSTRAINT physical_session_revocations_exp_ck CHECK (expires_at IS NULL OR expires_at > revoked_at - interval '1 day')
);
-- The lookup and the write fence use the primary key. Pruning:
CREATE INDEX physical_session_revocations_expires_idx ON physical_session_revocations (expires_at) WHERE expires_at IS NOT NULL;
REVOKE ALL ON physical_session_revocations FROM PUBLIC;

-- A revocation is never changed.
CREATE TRIGGER physical_session_revocations_no_update BEFORE UPDATE ON physical_session_revocations
  FOR EACH ROW EXECUTE FUNCTION physical_no_change_guard();
CREATE TRIGGER physical_session_revocations_no_truncate BEFORE TRUNCATE ON physical_session_revocations
  FOR EACH STATEMENT EXECUTE FUNCTION physical_no_change_guard();

-- A revocation is removed only one hour after its token expired. Until then the token could still pass the local exp check.
CREATE FUNCTION physical_session_revocations_delete_guard() RETURNS trigger
LANGUAGE plpgsql AS $f$
BEGIN
  IF OLD.expires_at IS NULL OR NOT (OLD.expires_at < now() - interval '1 hour') THEN
    RAISE EXCEPTION 'physical_session_revocations: a revocation is removed only one hour after its token expired'
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN OLD;
END
$f$;
CREATE TRIGGER physical_session_revocations_delete_guard BEFORE DELETE ON physical_session_revocations
  FOR EACH ROW EXECUTE FUNCTION physical_session_revocations_delete_guard();

-- A revocation needs a session.revoked record from the same transaction, by the same user, with an empty payload.
CREATE FUNCTION physical_session_revocations_commit_check() RETURNS trigger
LANGUAGE plpgsql AS $f$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM physical_audit a
                  WHERE a.action = 'session.revoked' AND a.actor_id = NEW.user_id AND a.xmin = pg_current_xact_id()::xid
                    AND a.payload::jsonb = '{}'::jsonb) THEN
    RAISE EXCEPTION 'physical_session_revocations: insert without a matching session.revoked audit record from the same transaction'
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NULL;
END
$f$;
CREATE CONSTRAINT TRIGGER physical_session_revocations_commit_check AFTER INSERT ON physical_session_revocations
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION physical_session_revocations_commit_check();
