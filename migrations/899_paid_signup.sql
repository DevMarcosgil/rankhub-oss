-- Paid public signup (owner order, Dec 19, 2026): RankHub opens to the public ONLY through a
-- paid Stripe subscription. First month is collected BEFORE provisioning; the workspace is
-- created by the signed Stripe webhook, never by the browser success page.
--   signup_intents   one row per public signup attempt. Holds the declared trade + area, the
--                    chosen rental tier, the Stripe customer/session ids and the state machine
--                    (started -> checkout_open -> paid_pending -> provisioned, plus waitlist /
--                    territory_full_after_payment / failed / expired). No password is ever
--                    stored here: the owner sets theirs from the emailed account token after
--                    provisioning.
--   territory_ledger the exclusivity ledger (locked term, Dec 16, 2026): max 3 businesses per
--                    trade per area. Matching is on the DECLARED area string, normalised
--                    (trim/lower/collapse-space) -- the geographic definition of "area" is
--                    still the owner's open call, so this is the interim rule, not a geofence.
--                    A row is 'active' while the workspace's rental is live and 'released'
--                    when its subscription is canceled, freeing the seat.
--   rental_terms     the locked rental terms per provisioned workspace: tier, rate in cents,
--                    first payment, 24-month rate lock, Founding standing, and the refund
--                    clock -- first_review_session_at is recorded when the session actually
--                    happens (owner action on /billing), refund_deadline_at is that + 30 days.
-- Number: 899, renumbered at the Day 1 gate (Dec 20, 2026): 896 was taken by harness_routines_inbox, 897 by harness_takeover and 898 by platform_admin on the production lineage; originally 896 next free after 894_call_log_job_link (895 was reserved by the
-- Shelf v2 lane; renumber at the gate if that lane lands first).
CREATE TABLE IF NOT EXISTS signup_intents (
  id BIGINT NOT NULL AUTO_INCREMENT,
  email VARCHAR(191) NOT NULL,
  name VARCHAR(191) NULL,
  workspace_name VARCHAR(191) NULL,
  tier VARCHAR(32) NOT NULL,
  trade VARCHAR(191) NOT NULL,
  area VARCHAR(191) NOT NULL,
  trade_norm VARCHAR(191) NOT NULL,
  area_norm VARCHAR(191) NOT NULL,
  stripe_customer_id VARCHAR(191) CHARACTER SET utf8mb4 COLLATE utf8mb4_bin NULL,
  stripe_session_id VARCHAR(191) CHARACTER SET utf8mb4 COLLATE utf8mb4_bin NULL,
  stripe_subscription_id VARCHAR(191) CHARACTER SET utf8mb4 COLLATE utf8mb4_bin NULL,
  nonce CHAR(32) CHARACTER SET utf8mb4 COLLATE utf8mb4_bin NOT NULL,
  state VARCHAR(32) NOT NULL DEFAULT 'started',
  workspace_id INT NULL,
  founding TINYINT(1) NOT NULL DEFAULT 0,
  paid_at DATETIME(3) NULL,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  updated_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3) ON UPDATE CURRENT_TIMESTAMP(3),
  PRIMARY KEY (id),
  UNIQUE KEY uq_signup_intent_nonce (nonce),
  UNIQUE KEY uq_signup_intent_session (stripe_session_id),
  INDEX idx_signup_intent_email (email, state),
  INDEX idx_signup_intent_cell (trade_norm, area_norm, state)
) ENGINE=InnoDB;

CREATE TABLE IF NOT EXISTS territory_ledger (
  id BIGINT NOT NULL AUTO_INCREMENT,
  workspace_id INT NOT NULL,
  trade VARCHAR(191) NOT NULL,
  area VARCHAR(191) NOT NULL,
  trade_norm VARCHAR(191) NOT NULL,
  area_norm VARCHAR(191) NOT NULL,
  status VARCHAR(16) NOT NULL DEFAULT 'active',
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  released_at DATETIME(3) NULL,
  PRIMARY KEY (id),
  UNIQUE KEY uq_territory_workspace (workspace_id),
  INDEX idx_territory_cell (trade_norm, area_norm, status)
) ENGINE=InnoDB;

CREATE TABLE IF NOT EXISTS rental_terms (
  workspace_id INT NOT NULL,
  tier VARCHAR(32) NOT NULL,
  rate_cents INT NOT NULL,
  first_payment_at DATETIME(3) NOT NULL,
  rate_lock_until DATETIME(3) NOT NULL,
  founding TINYINT(1) NOT NULL DEFAULT 0,
  first_review_session_at DATETIME(3) NULL,
  refund_deadline_at DATETIME(3) NULL,
  refund_requested_at DATETIME(3) NULL,
  refund_completed_at DATETIME(3) NULL,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  PRIMARY KEY (workspace_id)
) ENGINE=InnoDB;
