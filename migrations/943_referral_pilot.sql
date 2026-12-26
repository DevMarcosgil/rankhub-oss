-- Referral pilot (Dec 26, 2026): Phase A activation events + Phase B two-sided
-- free-month referral for the hosted $37 tier. Additive and idempotent only.
--
--   workspace_activation_events  first-occurrence stamps of the hosted funnel
--     per workspace: signup -> first_file -> first_run -> paid. The PRIMARY KEY
--     (workspace_id, event_key) IS the first-occurrence rule: instrumentation
--     INSERT IGNOREs, so the earliest stamp stands and later events are no-ops.
--   referral_codes    one stable referral code per workspace (Phase B). Codes
--     are minted lazily by src/referrals.js the first time a workspace's panel
--     or summary is read with REFERRALS on.
--   referral_conversions  one row per referred workspace (UNIQUE on
--     referred_workspace_id: a workspace can be referred exactly once). Status:
--     pending -> converted | blocked_self | failed. The Stripe balance
--     transaction ids are stored so a conversion is auditable and a retry never
--     double-credits (the Stripe calls also carry idempotency keys).
--   signup_intents.ref_code  the referral code presented at checkout, stored
--     verbatim (sanitised) on the intent so provisioning can attribute the
--     conversion. NULL for the overwhelming majority of signups.
CREATE TABLE IF NOT EXISTS workspace_activation_events (
  workspace_id INT NOT NULL,
  event_key VARCHAR(32) NOT NULL,
  occurred_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  PRIMARY KEY (workspace_id, event_key)
) ENGINE=InnoDB;

CREATE TABLE IF NOT EXISTS referral_codes (
  workspace_id INT NOT NULL,
  code VARCHAR(32) CHARACTER SET utf8mb4 COLLATE utf8mb4_bin NOT NULL,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  PRIMARY KEY (workspace_id),
  UNIQUE KEY uq_referral_code (code)
) ENGINE=InnoDB;

CREATE TABLE IF NOT EXISTS referral_conversions (
  id BIGINT NOT NULL AUTO_INCREMENT,
  referrer_workspace_id INT NOT NULL,
  referred_workspace_id INT NOT NULL,
  signup_intent_id BIGINT NULL,
  code VARCHAR(32) CHARACTER SET utf8mb4 COLLATE utf8mb4_bin NOT NULL,
  status VARCHAR(16) NOT NULL DEFAULT 'pending',
  credit_cents INT NOT NULL DEFAULT 3700,
  referrer_balance_txn_id VARCHAR(191) CHARACTER SET utf8mb4 COLLATE utf8mb4_bin NULL,
  referred_balance_txn_id VARCHAR(191) CHARACTER SET utf8mb4 COLLATE utf8mb4_bin NULL,
  error VARCHAR(500) NULL,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  converted_at DATETIME(3) NULL,
  PRIMARY KEY (id),
  UNIQUE KEY uq_referral_referred (referred_workspace_id),
  INDEX idx_referral_referrer (referrer_workspace_id, status)
) ENGINE=InnoDB;

ALTER TABLE signup_intents ADD COLUMN IF NOT EXISTS ref_code VARCHAR(32) CHARACTER SET utf8mb4 COLLATE utf8mb4_bin NULL;
