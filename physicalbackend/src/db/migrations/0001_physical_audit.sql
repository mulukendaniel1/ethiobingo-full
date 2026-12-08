-- 0001_physical_audit.sql
-- Physical bingo audit log. One HMAC hash chain, stored append-only.
-- chain_id is always 'platform': this project is a single venue, not a multi-tenant service.
-- The application computes every hash. The database refuses edits, gaps and broken links on its own.
-- NEVER edit this file after it has been applied. Add a new migration instead.

CREATE TABLE physical_audit (
  chain_id   text   NOT NULL DEFAULT 'platform',
  seq        bigint NOT NULL,
  at         text   NOT NULL,  -- ISO-8601 UTC string, stored exactly as hashed
  actor_id   text   NOT NULL,
  action     text   NOT NULL,
  session_id text,
  round_id   text,
  payload    text   NOT NULL,  -- canonical JSON, stored exactly as hashed
  prev_hash  text   NOT NULL,
  hash       text   NOT NULL,
  CONSTRAINT physical_audit_pk PRIMARY KEY (chain_id, seq),
  CONSTRAINT physical_audit_chain_ck CHECK (chain_id = 'platform'),
  CONSTRAINT physical_audit_seq_ck CHECK (seq >= 1),
  CONSTRAINT physical_audit_at_ck CHECK (at ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}\.[0-9]{3}Z$'),
  CONSTRAINT physical_audit_actor_ck CHECK (actor_id ~ '^[A-Za-z0-9_.:-]{1,64}$'),
  CONSTRAINT physical_audit_action_ck CHECK (action ~ '^[a-z][a-z0-9_.]{2,63}$'),
  CONSTRAINT physical_audit_session_ck CHECK (session_id IS NULL OR session_id ~ '^[A-Za-z0-9_.:-]{1,64}$'),
  CONSTRAINT physical_audit_round_ck CHECK (round_id IS NULL OR round_id ~ '^[A-Za-z0-9_.:-]{1,64}$'),
  CONSTRAINT physical_audit_payload_ck CHECK (octet_length(payload) <= 16384 AND jsonb_typeof(payload::jsonb) = 'object'),
  CONSTRAINT physical_audit_hash_ck CHECK (prev_hash ~ '^[0-9a-f]{64}$' AND hash ~ '^[0-9a-f]{64}$')
);

CREATE FUNCTION physical_audit_guard() RETURNS trigger
LANGUAGE plpgsql AS $guard$
DECLARE
  last_seq  bigint;
  last_hash text;
BEGIN
  IF TG_OP <> 'INSERT' THEN
    RAISE EXCEPTION 'physical_audit is append-only (% refused)', TG_OP;
  END IF;

  SELECT seq, hash INTO last_seq, last_hash
    FROM physical_audit
   WHERE chain_id = NEW.chain_id
   ORDER BY seq DESC
   LIMIT 1;

  IF NOT FOUND THEN
    IF NEW.seq <> 1 THEN
      RAISE EXCEPTION 'physical_audit: the first record must have seq 1' USING ERRCODE = 'check_violation';
    END IF;
  ELSIF NEW.seq <= last_seq THEN
    -- Another writer already took this number. The application re-reads and retries on this code.
    RAISE EXCEPTION 'physical_audit: seq % is already taken', NEW.seq USING ERRCODE = 'unique_violation';
  ELSIF NEW.seq <> last_seq + 1 THEN
    RAISE EXCEPTION 'physical_audit: seq must be exactly one more than the last record' USING ERRCODE = 'check_violation';
  ELSIF NEW.prev_hash <> last_hash THEN
    RAISE EXCEPTION 'physical_audit: prev_hash does not match the last record' USING ERRCODE = 'check_violation';
  END IF;

  RETURN NEW;
END
$guard$;

CREATE TRIGGER physical_audit_insert_guard
  BEFORE INSERT ON physical_audit
  FOR EACH ROW EXECUTE FUNCTION physical_audit_guard();

CREATE TRIGGER physical_audit_no_change
  BEFORE UPDATE OR DELETE ON physical_audit
  FOR EACH ROW EXECUTE FUNCTION physical_audit_guard();

CREATE TRIGGER physical_audit_no_truncate
  BEFORE TRUNCATE ON physical_audit
  FOR EACH STATEMENT EXECUTE FUNCTION physical_audit_guard();
