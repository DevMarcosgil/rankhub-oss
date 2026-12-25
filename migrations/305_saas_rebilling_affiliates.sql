-- resumable
-- 305_saas_rebilling_affiliates.sql (GHL parity wave 2, lane 15). The SaaS configurator (plans -> entitlements), the
-- recorded subscription of each sub-account, the rebilling / usage-markup ledger, wallet entries and the two-tier affiliate
-- program. Additive only; no ENGINE / CHARSET / COLLATE; CREATE TABLE IF NOT EXISTS only.
--
-- Money is integer cents everywhere. Nothing here charges anyone: ledgers hold what WAS recorded. A charge goes through the
-- provider interface in src/agency/rebilling.js (registerChargeProvider); with none registered the rows stay 'recorded'
-- (built-needs-key, lane 17 owns the payment provider).
-- saas_plans: apps (comma list of the six app keys), base_plan (free | pro; never agency/internal, so a plan cannot grant
--   agency power), max_users / max_projects (NULL = no limit beyond the base plan), snapshot_id (loaded into new sub-accounts).
--   price_cents is whatever the agency types; RankHub ships no prices. provider_ref = id of a product imported from a provider.
-- saas_subscriptions: one row per sub-account (unique). special_price_cents overrides the plan price for that account only.
-- saas_events: append-only plan history (start / change / cancel) used by the MRR and churn numbers.
-- rebill_rules: sub_workspace_id NULL = the agency default for a category. markup_pct is a percent on cost; fixed_unit_cents,
--   when set, replaces cost+markup with a flat price per unit (the AI Employee fixed-rate case).
-- rebill_ledger: unique (agency, source_ref) so a sync run twice records once. cost_cents = what the usage cost the agency,
--   charge_cents = what the sub-account is billed. status: recorded | invoiced | charged | void.
-- wallet_entries: running money the agency holds for a sub-account. kind: topup | usage | adjust | refund. A 'topup' entered
--   by hand is 'recorded'; a topup that needs a provider stays 'pending_provider' until one confirms it.
-- affiliate_programs: tier1_pct / tier2_pct / upgrade_split_pct are set by the agency; NULL or 0 means no commission.
-- affiliates: portal_hash = SHA-256 of the affiliate's read-only portal token. parent_affiliate_id = who referred this affiliate
--   (tier 2).
-- affiliate_referrals: referrer_id brought the sub-account; upgrade_referrer_id (optional) brought a later upgrade.
-- affiliate_commissions: unique (referral, affiliate, tier, role, period) so accrual is idempotent.
CREATE TABLE IF NOT EXISTS saas_plans (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  workspace_id INT NOT NULL,
  name VARCHAR(80) NOT NULL,
  description VARCHAR(300) NOT NULL DEFAULT '',
  price_cents INT NULL,
  interval_months TINYINT NOT NULL DEFAULT 1,
  base_plan VARCHAR(12) NOT NULL DEFAULT 'pro',
  apps VARCHAR(120) NOT NULL DEFAULT 'seo,crm,field',
  max_users INT NULL,
  max_projects INT NULL,
  snapshot_id BIGINT NULL,
  provider_ref VARCHAR(120) NULL,
  active TINYINT(1) NOT NULL DEFAULT 1,
  created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  UNIQUE KEY uq_saas_plans_name (workspace_id, name),
  INDEX idx_saas_plans_ws (workspace_id)
);
CREATE TABLE IF NOT EXISTS saas_subscriptions (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  workspace_id INT NOT NULL,
  sub_workspace_id INT NOT NULL,
  plan_id BIGINT NOT NULL,
  status VARCHAR(10) NOT NULL DEFAULT 'active',
  special_price_cents INT NULL,
  special_note VARCHAR(200) NOT NULL DEFAULT '',
  started_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  canceled_at DATETIME NULL,
  updated_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  UNIQUE KEY uq_saas_subscriptions_sub (sub_workspace_id),
  INDEX idx_saas_subscriptions_agency (workspace_id, status)
);
CREATE TABLE IF NOT EXISTS saas_events (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  workspace_id INT NOT NULL,
  sub_workspace_id INT NOT NULL,
  kind VARCHAR(10) NOT NULL,
  plan_id BIGINT NULL,
  monthly_cents INT NOT NULL DEFAULT 0,
  created_by INT NULL,
  created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  INDEX idx_saas_events_agency (workspace_id, created_at)
);
CREATE TABLE IF NOT EXISTS rebill_rules (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  workspace_id INT NOT NULL,
  sub_workspace_id INT NULL,
  category VARCHAR(12) NOT NULL,
  markup_pct DECIMAL(7,2) NOT NULL DEFAULT 0,
  fixed_unit_cents INT NULL,
  enabled TINYINT(1) NOT NULL DEFAULT 1,
  updated_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  INDEX idx_rebill_rules_agency (workspace_id, category)
);
CREATE TABLE IF NOT EXISTS rebill_ledger (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  workspace_id INT NOT NULL,
  sub_workspace_id INT NOT NULL,
  category VARCHAR(12) NOT NULL,
  period CHAR(7) NOT NULL,
  units DECIMAL(14,3) NOT NULL DEFAULT 0,
  cost_cents INT NOT NULL DEFAULT 0,
  markup_pct DECIMAL(7,2) NOT NULL DEFAULT 0,
  charge_cents INT NOT NULL DEFAULT 0,
  source_ref VARCHAR(120) NOT NULL,
  status VARCHAR(10) NOT NULL DEFAULT 'recorded',
  provider_ref VARCHAR(120) NULL,
  note VARCHAR(200) NOT NULL DEFAULT '',
  created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  UNIQUE KEY uq_rebill_ledger_ref (workspace_id, source_ref),
  INDEX idx_rebill_ledger_period (workspace_id, period, sub_workspace_id)
);
CREATE TABLE IF NOT EXISTS wallet_entries (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  workspace_id INT NOT NULL,
  sub_workspace_id INT NOT NULL,
  kind VARCHAR(8) NOT NULL,
  amount_cents INT NOT NULL,
  status VARCHAR(16) NOT NULL DEFAULT 'recorded',
  ref VARCHAR(120) NULL,
  note VARCHAR(200) NOT NULL DEFAULT '',
  created_by INT NULL,
  created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  INDEX idx_wallet_entries_sub (workspace_id, sub_workspace_id)
);
CREATE TABLE IF NOT EXISTS affiliate_programs (
  workspace_id INT NOT NULL PRIMARY KEY,
  enabled TINYINT(1) NOT NULL DEFAULT 0,
  tier1_pct DECIMAL(5,2) NULL,
  tier2_pct DECIMAL(5,2) NULL,
  upgrade_split_pct DECIMAL(5,2) NULL,
  updated_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP
);
CREATE TABLE IF NOT EXISTS affiliates (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  workspace_id INT NOT NULL,
  name VARCHAR(120) NOT NULL,
  email VARCHAR(191) NOT NULL DEFAULT '',
  code VARCHAR(24) NOT NULL,
  parent_affiliate_id BIGINT NULL,
  portal_hash CHAR(64) NULL,
  status VARCHAR(8) NOT NULL DEFAULT 'active',
  created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  UNIQUE KEY uq_affiliates_code (workspace_id, code),
  UNIQUE KEY uq_affiliates_portal (portal_hash),
  INDEX idx_affiliates_ws (workspace_id)
);
CREATE TABLE IF NOT EXISTS affiliate_referrals (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  workspace_id INT NOT NULL,
  sub_workspace_id INT NOT NULL,
  referrer_id BIGINT NOT NULL,
  upgrade_referrer_id BIGINT NULL,
  created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  UNIQUE KEY uq_affiliate_referrals_sub (sub_workspace_id),
  INDEX idx_affiliate_referrals_ws (workspace_id)
);
CREATE TABLE IF NOT EXISTS affiliate_commissions (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  workspace_id INT NOT NULL,
  referral_id BIGINT NOT NULL,
  affiliate_id BIGINT NOT NULL,
  tier TINYINT NOT NULL,
  role VARCHAR(8) NOT NULL DEFAULT 'referrer',
  period CHAR(7) NOT NULL,
  base_cents INT NOT NULL,
  pct DECIMAL(5,2) NOT NULL,
  amount_cents INT NOT NULL,
  status VARCHAR(8) NOT NULL DEFAULT 'accrued',
  created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  UNIQUE KEY uq_affiliate_commissions (referral_id, affiliate_id, tier, role, period),
  INDEX idx_affiliate_commissions_ws (workspace_id, period)
);
