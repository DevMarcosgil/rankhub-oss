-- Migration 913: Harness Stage 8 — Market Transactability (flag
-- HARNESS_MARKET_TXN, src/agents/market-txn.js + src/agents/exclusivity-ledger.js).
-- Additive only.
-- Migration number: 913. Basis (repo rule 11, stated at build time, Dec 20
-- 2026): the base branch (main 085ca073, the ip-protection-kit merge) tops
-- the ledger at 912 (ip_protection_and_canary_audit) and its docs/MAP.md
-- states "Next free migration number: 913". 913 is that next free number on
-- this lane's base.
-- Stage 3 (migration 891) recorded paid sales as payment_status
-- 'pending_collection' because no platform Stripe Connect existed. This
-- migration adds the three things transactability needs:
--   1. va_market_connect_accounts — one Stripe Connect (Express) account
--      per seller workspace, with Stripe's own readiness flags mirrored
--      (never assumed: charges/payouts enabled are read back from Stripe).
--   2. Collection state on va_market_sales — the Stage 3 row gains the
--      txn layer's columns (collection_status, the Stripe object ids,
--      collected_at). payment_status itself keeps its Stage 3 meaning and
--      is moved off 'pending_collection' only by a verified webhook.
--   3. va_market_exclusivity — the exclusivity ledger (Marcos, Dec 16
--      2026: at most 3 businesses per trade per area). One active row per
--      (trade, area, workspace); releases are status flips, never deletes.
-- Ship dark: nothing reads or writes these tables while HARNESS_MARKET_TXN
-- is off, and the flag stays out of production secrets until the owner's
-- live Stripe keys land.
-- MariaDB contract per migration 725: bare ENGINE=InnoDB, no CHARSET/COLLATE,
-- workspace_id INT NOT NULL, BIGINT satellite keys, INT user keys.
CREATE TABLE IF NOT EXISTS va_market_connect_accounts (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  workspace_id INT NOT NULL,
  user_id INT NULL,
  stripe_account_id VARCHAR(80) NULL,
  status VARCHAR(24) NOT NULL DEFAULT 'not_started',
  charges_enabled TINYINT NOT NULL DEFAULT 0,
  payouts_enabled TINYINT NOT NULL DEFAULT 0,
  details_submitted TINYINT NOT NULL DEFAULT 0,
  created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  UNIQUE KEY uq_vmca_workspace (workspace_id),
  KEY idx_vmca_account (stripe_account_id)
) ENGINE=InnoDB;

ALTER TABLE va_market_sales ADD COLUMN IF NOT EXISTS collection_status VARCHAR(24) NULL;
ALTER TABLE va_market_sales ADD COLUMN IF NOT EXISTS stripe_checkout_session_id VARCHAR(120) NULL;
ALTER TABLE va_market_sales ADD COLUMN IF NOT EXISTS stripe_payment_intent_id VARCHAR(120) NULL;
ALTER TABLE va_market_sales ADD COLUMN IF NOT EXISTS stripe_charge_id VARCHAR(120) NULL;
ALTER TABLE va_market_sales ADD COLUMN IF NOT EXISTS collected_at TIMESTAMP NULL;

CREATE TABLE IF NOT EXISTS va_market_exclusivity (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  trade VARCHAR(120) NOT NULL,
  area VARCHAR(500) NOT NULL,
  trade_key VARCHAR(120) NOT NULL,
  area_key VARCHAR(500) NOT NULL,
  workspace_id INT NOT NULL,
  kind VARCHAR(24) NOT NULL DEFAULT 'market_sale',
  ref_id BIGINT NOT NULL DEFAULT 0,
  status VARCHAR(16) NOT NULL DEFAULT 'active',
  granted_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
  released_at TIMESTAMP NULL,
  KEY idx_vme_pair (trade_key, area_key, status),
  KEY idx_vme_workspace (workspace_id)
) ENGINE=InnoDB;
