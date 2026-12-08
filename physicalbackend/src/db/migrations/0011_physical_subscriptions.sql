-- 0011_physical_subscriptions.sql
-- Operator subscriptions, phase P1 (owner decisions D1-D7 of 2026-12-02): each operator pays for a 7, 15 or 30 day plan, by
-- Telebirr (to the separate Physical Bingo account) or in cash; the main admin sets the prices; the gate that makes an inactive
-- subscription refuse round creation and sales is off until the main admin turns it on for this venue.
-- Nothing here replaces application logic: src/domain/subscription.ts decides, the services (phase P2 and later) write, and the
-- database refuses whatever slips past them.
--
--   physical_subscription_plans      the three plans, seeded here without a price and inactive. Only a price or active change
--                                    is accepted afterwards (subscription.plan.changed). No insert, delete or truncate.
--   physical_subscription_config     one row: the gate, off (D7). Only a change of the gate is accepted (subscription.gate.changed).
--   physical_payment_receipts        Telebirr receipts as reported by the phone (phase P3): parsed fields and the SHA-256 of the
--                                    raw SMS only, never the SMS itself (D5). Append-only. One row per transaction id.
--   physical_subscription_payments   one row per payment attempt, with the plan's days and price copied at creation. A transaction
--                                    id belongs to at most one pending, flagged or approved payment, ever.
--   physical_operator_subscriptions  one row per operator who ever paid: the end of the paid time and the suspension. Active
--                                    while not suspended and now < ends_at (grace 0, D6). Suspension never moves ends_at (D6).
--
-- An approval and the extension it pays for are ONE transaction: an approved payment needs its operator's subscription EXTENDED
-- by the same transaction (the row written, and its end at least the paid days after now()), a longer subscription needs approved
-- payments from the same transaction worth exactly the added days, counted from the later of now() and the old end, and a
-- transaction that approves a payment may not also suspend, reinstate or shorten that operator's subscription. A decision is
-- dated now() (decided_at), which marks the payments approved by this transaction even inside a savepoint.
-- Rule for every write, as in 0006: the change and its audit record are written by ONE transaction, checked by a deferred
-- trigger at COMMIT through the audit row's xmin and pg_current_xact_id()::xid. Audit payloads never hold a secret.
-- Every CHECK tests IS NOT NULL explicitly: a CHECK that evaluates to NULL passes in PostgreSQL.
-- The codes, ranges and statuses mirror src/domain/subscription.ts; test/pg.subscriptionSchema.test.ts compares the two.
-- NEVER edit this file after it has been applied. Add a new migration instead.

-- ---------------------------------------------------------------------------------------------------------------------------
-- Plans

CREATE TABLE physical_subscription_plans (
  code         text        NOT NULL,
  days         integer     NOT NULL,
  price_santim integer,
  active       boolean     NOT NULL,
  version      integer     NOT NULL,
  updated_by   text        NOT NULL,
  updated_at   timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT physical_subscription_plans_pk PRIMARY KEY (code),
  CONSTRAINT physical_subscription_plans_code_ck CHECK (
    code IS NOT NULL AND days IS NOT NULL AND ((code = '7d' AND days = 7) OR (code = '15d' AND days = 15) OR (code = '30d' AND days = 30))
  ),
  CONSTRAINT physical_subscription_plans_price_ck CHECK (price_santim IS NULL OR price_santim BETWEEN 100 AND 100000000),
  -- A plan without a price can never be offered.
  CONSTRAINT physical_subscription_plans_active_ck CHECK (active IS NOT NULL AND (NOT active OR price_santim IS NOT NULL)),
  CONSTRAINT physical_subscription_plans_version_ck CHECK (version IS NOT NULL AND version >= 1),
  CONSTRAINT physical_subscription_plans_actor_ck CHECK (updated_by IS NOT NULL AND updated_by ~ '^[A-Za-z0-9_.:-]{1,64}$')
);

-- Seeded before the guards exist: the only rows this table will ever have.
INSERT INTO physical_subscription_plans (code, days, price_santim, active, version, updated_by) VALUES
  ('7d', 7, NULL, false, 1, 'system:migration'),
  ('15d', 15, NULL, false, 1, 'system:migration'),
  ('30d', 30, NULL, false, 1, 'system:migration');

CREATE FUNCTION physical_subscription_plans_guard() RETURNS trigger
LANGUAGE plpgsql AS $f$
BEGIN
  IF NEW.code <> OLD.code OR NEW.days <> OLD.days OR NEW.version <> OLD.version + 1 THEN
    RAISE EXCEPTION 'physical_subscription_plans: a change keeps the plan and its days and adds 1 to the version'
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END
$f$;
CREATE TRIGGER physical_subscription_plans_guard BEFORE UPDATE ON physical_subscription_plans
  FOR EACH ROW EXECUTE FUNCTION physical_subscription_plans_guard();
CREATE TRIGGER physical_subscription_plans_no_insert BEFORE INSERT ON physical_subscription_plans
  FOR EACH ROW EXECUTE FUNCTION physical_no_change_guard();
CREATE TRIGGER physical_subscription_plans_no_delete BEFORE DELETE ON physical_subscription_plans
  FOR EACH ROW EXECUTE FUNCTION physical_no_change_guard();
CREATE TRIGGER physical_subscription_plans_no_truncate BEFORE TRUNCATE ON physical_subscription_plans
  FOR EACH STATEMENT EXECUTE FUNCTION physical_no_change_guard();

CREATE FUNCTION physical_subscription_plans_commit_check() RETURNS trigger
LANGUAGE plpgsql AS $f$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM physical_audit a
                  WHERE a.action = 'subscription.plan.changed' AND a.actor_id = NEW.updated_by AND a.xmin = pg_current_xact_id()::xid
                    AND a.payload::jsonb ->> 'plan' = NEW.code) THEN
    RAISE EXCEPTION 'physical_subscription_plans: % changed without a subscription.plan.changed audit record from the same transaction', NEW.code
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NULL;
END
$f$;
CREATE CONSTRAINT TRIGGER physical_subscription_plans_commit_check AFTER UPDATE ON physical_subscription_plans
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION physical_subscription_plans_commit_check();

-- ---------------------------------------------------------------------------------------------------------------------------
-- The gate (one row for this venue)

CREATE TABLE physical_subscription_config (
  id           boolean     NOT NULL DEFAULT true,
  gate_enabled boolean     NOT NULL,
  version      integer     NOT NULL,
  updated_by   text        NOT NULL,
  updated_at   timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT physical_subscription_config_pk PRIMARY KEY (id),
  CONSTRAINT physical_subscription_config_one_ck CHECK (id IS NOT NULL AND id),
  CONSTRAINT physical_subscription_config_gate_ck CHECK (gate_enabled IS NOT NULL),
  CONSTRAINT physical_subscription_config_version_ck CHECK (version IS NOT NULL AND version >= 1),
  CONSTRAINT physical_subscription_config_actor_ck CHECK (updated_by IS NOT NULL AND updated_by ~ '^[A-Za-z0-9_.:-]{1,64}$')
);

INSERT INTO physical_subscription_config (gate_enabled, version, updated_by) VALUES (false, 1, 'system:migration');

CREATE FUNCTION physical_subscription_config_guard() RETURNS trigger
LANGUAGE plpgsql AS $f$
BEGIN
  IF NEW.id <> OLD.id OR NEW.version <> OLD.version + 1 THEN
    RAISE EXCEPTION 'physical_subscription_config: a change keeps the row and adds 1 to the version' USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END
$f$;
CREATE TRIGGER physical_subscription_config_guard BEFORE UPDATE ON physical_subscription_config
  FOR EACH ROW EXECUTE FUNCTION physical_subscription_config_guard();
CREATE TRIGGER physical_subscription_config_no_insert BEFORE INSERT ON physical_subscription_config
  FOR EACH ROW EXECUTE FUNCTION physical_no_change_guard();
CREATE TRIGGER physical_subscription_config_no_delete BEFORE DELETE ON physical_subscription_config
  FOR EACH ROW EXECUTE FUNCTION physical_no_change_guard();
CREATE TRIGGER physical_subscription_config_no_truncate BEFORE TRUNCATE ON physical_subscription_config
  FOR EACH STATEMENT EXECUTE FUNCTION physical_no_change_guard();

CREATE FUNCTION physical_subscription_config_commit_check() RETURNS trigger
LANGUAGE plpgsql AS $f$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM physical_audit a
                  WHERE a.action = 'subscription.gate.changed' AND a.actor_id = NEW.updated_by AND a.xmin = pg_current_xact_id()::xid
                    AND (a.payload::jsonb -> 'enabled') = to_jsonb(NEW.gate_enabled)) THEN
    RAISE EXCEPTION 'physical_subscription_config: the gate changed without a subscription.gate.changed audit record from the same transaction'
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NULL;
END
$f$;
CREATE CONSTRAINT TRIGGER physical_subscription_config_commit_check AFTER UPDATE ON physical_subscription_config
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION physical_subscription_config_commit_check();

-- ---------------------------------------------------------------------------------------------------------------------------
-- Receipts (written by the Telebirr webhook, phase P3)

CREATE TABLE physical_payment_receipts (
  id             bigint      GENERATED ALWAYS AS IDENTITY,
  provider       text        NOT NULL,
  transaction_id text        NOT NULL,
  amount_santim  integer     NOT NULL,
  receiver_name  text        NOT NULL,
  payer_name     text,
  paid_at        timestamptz NOT NULL,
  sms_sender     text        NOT NULL,
  raw_sha256     text        NOT NULL,
  recorded_by    text        NOT NULL,
  recorded_at    timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT physical_payment_receipts_pk PRIMARY KEY (id),
  CONSTRAINT physical_payment_receipts_tx_uq UNIQUE (provider, transaction_id),
  CONSTRAINT physical_payment_receipts_provider_ck CHECK (provider IS NOT NULL AND provider = 'telebirr'),
  CONSTRAINT physical_payment_receipts_tx_ck CHECK (transaction_id IS NOT NULL AND transaction_id ~ '^[A-Z0-9]{6,32}$'),
  CONSTRAINT physical_payment_receipts_amount_ck CHECK (amount_santim IS NOT NULL AND amount_santim BETWEEN 1 AND 100000000),
  CONSTRAINT physical_payment_receipts_receiver_ck CHECK (
    receiver_name IS NOT NULL AND char_length(receiver_name) BETWEEN 1 AND 128 AND receiver_name !~ '[[:cntrl:]]'
  ),
  CONSTRAINT physical_payment_receipts_payer_ck CHECK (
    payer_name IS NULL OR (char_length(payer_name) BETWEEN 1 AND 128 AND payer_name !~ '[[:cntrl:]]')
  ),
  CONSTRAINT physical_payment_receipts_paid_ck CHECK (paid_at IS NOT NULL),
  CONSTRAINT physical_payment_receipts_sender_ck CHECK (sms_sender IS NOT NULL AND sms_sender ~ '^[A-Za-z0-9 ._-]{1,32}$'),
  CONSTRAINT physical_payment_receipts_hash_ck CHECK (raw_sha256 IS NOT NULL AND raw_sha256 ~ '^[0-9a-f]{64}$'),
  CONSTRAINT physical_payment_receipts_actor_ck CHECK (recorded_by IS NOT NULL AND recorded_by ~ '^[A-Za-z0-9_.:-]{1,64}$')
);

CREATE TRIGGER physical_payment_receipts_no_update BEFORE UPDATE ON physical_payment_receipts
  FOR EACH ROW EXECUTE FUNCTION physical_no_change_guard();
CREATE TRIGGER physical_payment_receipts_no_delete BEFORE DELETE ON physical_payment_receipts
  FOR EACH ROW EXECUTE FUNCTION physical_no_change_guard();
CREATE TRIGGER physical_payment_receipts_no_truncate BEFORE TRUNCATE ON physical_payment_receipts
  FOR EACH STATEMENT EXECUTE FUNCTION physical_no_change_guard();

CREATE FUNCTION physical_payment_receipts_commit_check() RETURNS trigger
LANGUAGE plpgsql AS $f$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM physical_audit a
                  WHERE a.action = 'payment.receipt.recorded' AND a.actor_id = NEW.recorded_by AND a.xmin = pg_current_xact_id()::xid
                    AND a.payload::jsonb ->> 'transactionId' = NEW.transaction_id) THEN
    RAISE EXCEPTION 'physical_payment_receipts: a receipt without a payment.receipt.recorded audit record from the same transaction'
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NULL;
END
$f$;
CREATE CONSTRAINT TRIGGER physical_payment_receipts_commit_check AFTER INSERT ON physical_payment_receipts
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION physical_payment_receipts_commit_check();

-- ---------------------------------------------------------------------------------------------------------------------------
-- Payments

CREATE TABLE physical_subscription_payments (
  id              text        NOT NULL,
  user_id         text        NOT NULL,
  plan_code       text        NOT NULL,
  days            integer     NOT NULL,
  price_santim    integer     NOT NULL,
  provider        text        NOT NULL,
  transaction_id  text,
  receipt_id      bigint,
  status          text        NOT NULL,
  flag_codes      text[]      NOT NULL DEFAULT '{}',
  review          text,
  decision_reason text,
  created_by      text        NOT NULL,
  created_at      timestamptz NOT NULL DEFAULT now(),
  expires_at      timestamptz NOT NULL,
  decided_by      text,
  decided_at      timestamptz,
  version         integer     NOT NULL,
  updated_by      text        NOT NULL,
  updated_at      timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT physical_subscription_payments_pk PRIMARY KEY (id),
  CONSTRAINT physical_subscription_payments_plan_fk FOREIGN KEY (plan_code) REFERENCES physical_subscription_plans (code),
  CONSTRAINT physical_subscription_payments_receipt_fk FOREIGN KEY (receipt_id) REFERENCES physical_payment_receipts (id),
  CONSTRAINT physical_subscription_payments_id_ck CHECK (id IS NOT NULL AND id ~ '^[A-Za-z0-9_.:-]{1,64}$'),
  CONSTRAINT physical_subscription_payments_user_ck CHECK (user_id IS NOT NULL AND user_id ~ '^[A-Za-z0-9_.:-]{1,64}$'),
  CONSTRAINT physical_subscription_payments_days_ck CHECK (days IS NOT NULL AND days IN (7, 15, 30)),
  CONSTRAINT physical_subscription_payments_price_ck CHECK (price_santim IS NOT NULL AND price_santim BETWEEN 100 AND 100000000),
  CONSTRAINT physical_subscription_payments_provider_ck CHECK (provider IS NOT NULL AND provider IN ('telebirr', 'cash')),
  CONSTRAINT physical_subscription_payments_tx_ck CHECK (transaction_id IS NULL OR transaction_id ~ '^[A-Z0-9]{6,32}$'),
  CONSTRAINT physical_subscription_payments_status_ck CHECK (
    status IS NOT NULL AND status IN ('pending', 'flagged', 'approved', 'rejected', 'expired')
  ),
  CONSTRAINT physical_subscription_payments_flags_ck CHECK (
    flag_codes IS NOT NULL
    AND flag_codes <@ ARRAY['amount_mismatch', 'transaction_mismatch', 'receiver_mismatch', 'sender_mismatch', 'outside_window']::text[]
    AND (status <> 'flagged' OR cardinality(flag_codes) > 0)
  ),
  -- Cash has no Telebirr transaction or receipt. A receipt is only ever linked to a Telebirr payment.
  CONSTRAINT physical_subscription_payments_cash_ck CHECK (provider <> 'cash' OR (transaction_id IS NULL AND receipt_id IS NULL)),
  CONSTRAINT physical_subscription_payments_receipt_ck CHECK (receipt_id IS NULL OR transaction_id IS NOT NULL),
  -- A final status has a decision; an open one has none.
  CONSTRAINT physical_subscription_payments_decided_ck CHECK (
    (status IN ('pending', 'flagged') AND decided_by IS NULL AND decided_at IS NULL)
    OR (status IN ('approved', 'rejected', 'expired') AND decided_by IS NOT NULL AND decided_by ~ '^[A-Za-z0-9_.:-]{1,64}$'
        AND decided_at IS NOT NULL AND decided_at >= created_at)
  ),
  -- Approved: by the matcher (auto) or the main admin (manual). Rejected: the main admin only. Otherwise no review.
  CONSTRAINT physical_subscription_payments_review_ck CHECK (
    (status = 'approved' AND review IS NOT NULL AND review IN ('auto', 'manual'))
    OR (status = 'rejected' AND review IS NOT NULL AND review = 'manual')
    OR (status IN ('pending', 'flagged', 'expired') AND review IS NULL)
  ),
  -- Automatic approval only for a clean Telebirr payment with its receipt. An approved Telebirr payment always names its transaction.
  CONSTRAINT physical_subscription_payments_auto_ck CHECK (
    review IS DISTINCT FROM 'auto' OR (provider = 'telebirr' AND receipt_id IS NOT NULL AND cardinality(flag_codes) = 0)
  ),
  CONSTRAINT physical_subscription_payments_approved_tx_ck CHECK (
    status <> 'approved' OR provider <> 'telebirr' OR transaction_id IS NOT NULL
  ),
  -- Every human decision states why.
  CONSTRAINT physical_subscription_payments_reason_ck CHECK (
    (review IS DISTINCT FROM 'manual' OR (decision_reason IS NOT NULL AND char_length(decision_reason) BETWEEN 1 AND 500))
    AND (decision_reason IS NULL OR char_length(decision_reason) BETWEEN 1 AND 500)
  ),
  CONSTRAINT physical_subscription_payments_window_ck CHECK (
    created_at IS NOT NULL AND expires_at IS NOT NULL AND expires_at > created_at AND expires_at <= created_at + interval '7 days'
  ),
  CONSTRAINT physical_subscription_payments_version_ck CHECK (version IS NOT NULL AND version >= 1),
  CONSTRAINT physical_subscription_payments_actor_ck CHECK (
    created_by IS NOT NULL AND created_by ~ '^[A-Za-z0-9_.:-]{1,64}$' AND updated_by IS NOT NULL AND updated_by ~ '^[A-Za-z0-9_.:-]{1,64}$'
  )
);
-- A transaction id, and a receipt, back at most one payment that is open or approved. Rejected and expired attempts release them.
CREATE UNIQUE INDEX physical_subscription_payments_tx_uq ON physical_subscription_payments (provider, transaction_id)
  WHERE transaction_id IS NOT NULL AND status IN ('pending', 'flagged', 'approved');
CREATE UNIQUE INDEX physical_subscription_payments_receipt_uq ON physical_subscription_payments (receipt_id)
  WHERE receipt_id IS NOT NULL AND status IN ('pending', 'flagged', 'approved');
-- At most one open payment per operator.
CREATE UNIQUE INDEX physical_subscription_payments_open_uq ON physical_subscription_payments (user_id)
  WHERE status IN ('pending', 'flagged');
CREATE INDEX physical_subscription_payments_user_idx ON physical_subscription_payments (user_id, created_at);

CREATE FUNCTION physical_subscription_payments_guard() RETURNS trigger
LANGUAGE plpgsql AS $f$
DECLARE
  plan physical_subscription_plans%ROWTYPE;
  r    physical_payment_receipts%ROWTYPE;
BEGIN
  IF TG_OP = 'INSERT' THEN
    IF NEW.version <> 1 OR NEW.status <> 'pending' OR NEW.updated_by <> NEW.created_by THEN
      RAISE EXCEPTION 'physical_subscription_payments: a new payment is pending, at version 1, written by its creator'
        USING ERRCODE = 'check_violation';
    END IF;
    -- The plan's days and price are copied from the plan as it is now, and only an offered plan can be paid for.
    SELECT * INTO plan FROM physical_subscription_plans WHERE code = NEW.plan_code FOR SHARE;
    IF NOT FOUND OR NOT plan.active OR plan.days <> NEW.days OR plan.price_santim IS DISTINCT FROM NEW.price_santim THEN
      RAISE EXCEPTION 'physical_subscription_payments: the plan is not offered, or its days or price differ from the plan'
        USING ERRCODE = 'check_violation';
    END IF;
  ELSE
    IF OLD.status IN ('approved', 'rejected', 'expired') THEN
      RAISE EXCEPTION 'physical_subscription_payments: payment % is final (%)', OLD.id, OLD.status USING ERRCODE = 'check_violation';
    END IF;
    IF NEW.version <> OLD.version + 1 OR NEW.id <> OLD.id OR NEW.user_id <> OLD.user_id OR NEW.plan_code <> OLD.plan_code
       OR NEW.days <> OLD.days OR NEW.price_santim <> OLD.price_santim OR NEW.provider <> OLD.provider
       OR NEW.created_by <> OLD.created_by OR NEW.created_at <> OLD.created_at OR NEW.expires_at <> OLD.expires_at THEN
      RAISE EXCEPTION 'physical_subscription_payments: a change keeps the payment, its plan, price and window, and adds 1 to the version'
        USING ERRCODE = 'check_violation';
    END IF;
    IF NEW.status IN ('approved', 'rejected', 'expired') AND NEW.decided_at IS DISTINCT FROM now() THEN
      RAISE EXCEPTION 'physical_subscription_payments: a decision is dated now() of its transaction' USING ERRCODE = 'check_violation';
    END IF;
    IF NEW.status = 'expired' AND now() < OLD.expires_at THEN
      RAISE EXCEPTION 'physical_subscription_payments: payment % expires only after %', OLD.id, OLD.expires_at
        USING ERRCODE = 'check_violation';
    END IF;
  END IF;
  -- A linked receipt is the payment's own transaction.
  IF NEW.receipt_id IS NOT NULL THEN
    SELECT * INTO r FROM physical_payment_receipts WHERE id = NEW.receipt_id;
    IF r.provider IS DISTINCT FROM NEW.provider OR r.transaction_id IS DISTINCT FROM NEW.transaction_id THEN
      RAISE EXCEPTION 'physical_subscription_payments: the linked receipt is for another transaction' USING ERRCODE = 'check_violation';
    END IF;
  END IF;
  RETURN NEW;
END
$f$;
CREATE TRIGGER physical_subscription_payments_guard BEFORE INSERT OR UPDATE ON physical_subscription_payments
  FOR EACH ROW EXECUTE FUNCTION physical_subscription_payments_guard();
CREATE TRIGGER physical_subscription_payments_no_delete BEFORE DELETE ON physical_subscription_payments
  FOR EACH ROW EXECUTE FUNCTION physical_no_change_guard();
CREATE TRIGGER physical_subscription_payments_no_truncate BEFORE TRUNCATE ON physical_subscription_payments
  FOR EACH STATEMENT EXECUTE FUNCTION physical_no_change_guard();

-- Every write needs its audit record (same transaction, same actor, same paymentId). An approval also needs the operator's
-- subscription extended by the same transaction: the row written by it, ending at least the paid days after now() (a row only
-- written, by a suspension, reinstatement or correction, is not enough: D-1 of the P1 review). An automatic approval also needs
-- a receipt with exactly the price, paid inside the window.
CREATE FUNCTION physical_subscription_payments_commit_check() RETURNS trigger
LANGUAGE plpgsql AS $f$
DECLARE
  want_action text := CASE
    WHEN TG_OP = 'INSERT' THEN 'payment.created'
    WHEN NEW.status = 'approved' THEN 'payment.approved'
    WHEN NEW.status = 'rejected' THEN 'payment.rejected'
    WHEN NEW.status = 'expired' THEN 'payment.expired'
    WHEN NEW.status = 'flagged' THEN 'payment.flagged'
    ELSE 'payment.updated' END;
  r physical_payment_receipts%ROWTYPE;
BEGIN
  IF NOT EXISTS (SELECT 1 FROM physical_audit a
                  WHERE a.action = want_action AND a.actor_id = NEW.updated_by AND a.xmin = pg_current_xact_id()::xid
                    AND a.payload::jsonb ->> 'paymentId' = NEW.id) THEN
    RAISE EXCEPTION 'physical_subscription_payments: % without a matching % audit record from the same transaction', lower(TG_OP), want_action
      USING ERRCODE = 'check_violation';
  END IF;
  IF TG_OP = 'UPDATE' AND NEW.status IN ('approved', 'rejected', 'expired') AND NEW.decided_by <> NEW.updated_by THEN
    RAISE EXCEPTION 'physical_subscription_payments: the decision is written by the one who decided' USING ERRCODE = 'check_violation';
  END IF;
  IF NEW.status = 'approved' THEN
    IF NOT EXISTS (SELECT 1 FROM physical_operator_subscriptions s
                    WHERE s.user_id = NEW.user_id AND s.xmin = pg_current_xact_id()::xid
                      AND s.ends_at >= now() + make_interval(days => NEW.days)) THEN
      RAISE EXCEPTION 'physical_subscription_payments: payment % approved without extending its subscription by its days in the same transaction', NEW.id
        USING ERRCODE = 'check_violation';
    END IF;
    IF NEW.review = 'auto' THEN
      SELECT * INTO r FROM physical_payment_receipts WHERE id = NEW.receipt_id;
      IF r.amount_santim IS DISTINCT FROM NEW.price_santim
         OR r.paid_at < NEW.created_at - interval '10 minutes' OR r.paid_at > NEW.expires_at THEN
        RAISE EXCEPTION 'physical_subscription_payments: automatic approval needs a receipt of exactly the price, paid inside the window'
          USING ERRCODE = 'check_violation';
      END IF;
    END IF;
  END IF;
  RETURN NULL;
END
$f$;
CREATE CONSTRAINT TRIGGER physical_subscription_payments_commit_check AFTER INSERT OR UPDATE ON physical_subscription_payments
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION physical_subscription_payments_commit_check();

-- ---------------------------------------------------------------------------------------------------------------------------
-- Subscriptions

CREATE TABLE physical_operator_subscriptions (
  user_id        text        NOT NULL,
  ends_at        timestamptz NOT NULL,
  suspended_at   timestamptz,
  suspended_by   text,
  suspend_reason text,
  version        integer     NOT NULL,
  updated_by     text        NOT NULL,
  updated_at     timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT physical_operator_subscriptions_pk PRIMARY KEY (user_id),
  CONSTRAINT physical_operator_subscriptions_user_ck CHECK (user_id IS NOT NULL AND user_id ~ '^[A-Za-z0-9_.:-]{1,64}$'),
  CONSTRAINT physical_operator_subscriptions_ends_ck CHECK (ends_at IS NOT NULL),
  CONSTRAINT physical_operator_subscriptions_suspended_ck CHECK (
    (suspended_at IS NULL AND suspended_by IS NULL AND suspend_reason IS NULL)
    OR (suspended_at IS NOT NULL AND suspended_by IS NOT NULL AND suspended_by ~ '^[A-Za-z0-9_.:-]{1,64}$'
        AND suspend_reason IS NOT NULL AND char_length(suspend_reason) BETWEEN 1 AND 500)
  ),
  CONSTRAINT physical_operator_subscriptions_version_ck CHECK (version IS NOT NULL AND version >= 1),
  CONSTRAINT physical_operator_subscriptions_actor_ck CHECK (updated_by IS NOT NULL AND updated_by ~ '^[A-Za-z0-9_.:-]{1,64}$')
);

-- A row starts unsuspended at version 1. A change keeps the operator, adds 1 to the version, and does ONE thing: moves the end
-- date, or suspends, or reinstates. Suspension never moves the end date (D6: it does not pause expiry).
CREATE FUNCTION physical_operator_subscriptions_guard() RETURNS trigger
LANGUAGE plpgsql AS $f$
BEGIN
  IF TG_OP = 'INSERT' THEN
    IF NEW.version <> 1 OR NEW.suspended_at IS NOT NULL THEN
      RAISE EXCEPTION 'physical_operator_subscriptions: a new subscription starts unsuspended at version 1' USING ERRCODE = 'check_violation';
    END IF;
  ELSE
    IF NEW.user_id <> OLD.user_id OR NEW.version <> OLD.version + 1 THEN
      RAISE EXCEPTION 'physical_operator_subscriptions: a change keeps the operator and adds 1 to the version' USING ERRCODE = 'check_violation';
    END IF;
    IF (NEW.suspended_at IS NULL) <> (OLD.suspended_at IS NULL) THEN
      IF NEW.ends_at <> OLD.ends_at THEN
        RAISE EXCEPTION 'physical_operator_subscriptions: suspending or reinstating never moves the end date' USING ERRCODE = 'check_violation';
      END IF;
    ELSIF NEW.suspended_at IS DISTINCT FROM OLD.suspended_at OR NEW.suspended_by IS DISTINCT FROM OLD.suspended_by
          OR NEW.suspend_reason IS DISTINCT FROM OLD.suspend_reason THEN
      RAISE EXCEPTION 'physical_operator_subscriptions: a suspension is only started or ended, never changed' USING ERRCODE = 'check_violation';
    ELSIF NEW.ends_at = OLD.ends_at THEN
      RAISE EXCEPTION 'physical_operator_subscriptions: a change must move the end date, suspend or reinstate' USING ERRCODE = 'check_violation';
    END IF;
  END IF;
  RETURN NEW;
END
$f$;
CREATE TRIGGER physical_operator_subscriptions_guard BEFORE INSERT OR UPDATE ON physical_operator_subscriptions
  FOR EACH ROW EXECUTE FUNCTION physical_operator_subscriptions_guard();
CREATE TRIGGER physical_operator_subscriptions_no_delete BEFORE DELETE ON physical_operator_subscriptions
  FOR EACH ROW EXECUTE FUNCTION physical_no_change_guard();
CREATE TRIGGER physical_operator_subscriptions_no_truncate BEFORE TRUNCATE ON physical_operator_subscriptions
  FOR EACH STATEMENT EXECUTE FUNCTION physical_no_change_guard();

-- Each change needs its audit record (same transaction, same actor, same userId):
--   new row or later end   subscription.extended, and approved payments of this operator from the same transaction whose days add
--                          up to exactly the extension, counted from the later of now() and the old end (from now() for a new row)
--   earlier end            subscription.corrected (no payment)
--   suspend / reinstate    subscription.suspended / subscription.reinstated
-- A correction, suspension or reinstatement is refused in a transaction that approves a payment of the same operator (D-1): an
-- approval only ever extends. Approved by this transaction: written by it (xmin) or decided at its now() (savepoints).
CREATE FUNCTION physical_operator_subscriptions_commit_check() RETURNS trigger
LANGUAGE plpgsql AS $f$
DECLARE
  want_action text;
  paid_days   integer;
  base        timestamptz;
BEGIN
  IF TG_OP = 'UPDATE' AND OLD.suspended_at IS NULL AND NEW.suspended_at IS NOT NULL THEN
    want_action := 'subscription.suspended';
  ELSIF TG_OP = 'UPDATE' AND OLD.suspended_at IS NOT NULL AND NEW.suspended_at IS NULL THEN
    want_action := 'subscription.reinstated';
  ELSIF TG_OP = 'UPDATE' AND NEW.ends_at < OLD.ends_at THEN
    want_action := 'subscription.corrected';
  ELSE
    want_action := 'subscription.extended';
    SELECT coalesce(sum(p.days), 0) INTO paid_days FROM physical_subscription_payments p
     WHERE p.user_id = NEW.user_id AND p.status = 'approved' AND p.xmin = pg_current_xact_id()::xid;
    base := CASE WHEN TG_OP = 'INSERT' THEN now() ELSE greatest(OLD.ends_at, now()) END;
    IF paid_days = 0 OR NEW.ends_at <> base + make_interval(days => paid_days) THEN
      RAISE EXCEPTION 'physical_operator_subscriptions: an extension must equal the days of the payments approved in the same transaction'
        USING ERRCODE = 'check_violation';
    END IF;
  END IF;
  IF want_action <> 'subscription.extended' AND EXISTS (
       SELECT 1 FROM physical_subscription_payments p
        WHERE p.user_id = NEW.user_id AND p.status = 'approved' AND (p.xmin = pg_current_xact_id()::xid OR p.decided_at = now())) THEN
    RAISE EXCEPTION 'physical_operator_subscriptions: % in the same transaction as a payment approval: an approval only extends', want_action
      USING ERRCODE = 'check_violation';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM physical_audit a
                  WHERE a.action = want_action AND a.actor_id = NEW.updated_by AND a.xmin = pg_current_xact_id()::xid
                    AND a.payload::jsonb ->> 'userId' = NEW.user_id) THEN
    RAISE EXCEPTION 'physical_operator_subscriptions: % without a matching % audit record from the same transaction', lower(TG_OP), want_action
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NULL;
END
$f$;
CREATE CONSTRAINT TRIGGER physical_operator_subscriptions_commit_check AFTER INSERT OR UPDATE ON physical_operator_subscriptions
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION physical_operator_subscriptions_commit_check();
