-- resumable
-- GHL parity lane 12 (2026-10-19), Affiliate Manager. Native: no payment provider. Commissions are a ledger; a payout is a row
-- a person records after paying outside RankHub (check, ACH, cash). Additive.
--   crm_aff_campaigns    a program: pays per sale or per lead, percent or flat, optionally on every later payment too (recurring),
--                        with a cookie window and the net terms for payout (days after the commission is earned).
--   crm_affiliates       an affiliate is a CRM contact with a public code and a private portal link (only its hash is stored).
--   crm_aff_enrollments  which campaigns an affiliate is in.
--   crm_aff_links        a tracked link: /a/<code> counts the click, remembers the affiliate in a cookie, then forwards to the stored page.
--   crm_aff_referrals    the lead (a contact) an affiliate sent. A contact has one referring affiliate per project.
--   crm_aff_commissions  the ledger: pending, approved, denied or paid. ref_key makes the same sale or lead credit only once.
--   crm_aff_payouts      a payment recorded by hand against approved commissions.
CREATE TABLE IF NOT EXISTS crm_aff_campaigns (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  name VARCHAR(120) NOT NULL,
  status VARCHAR(8) NOT NULL DEFAULT 'active',
  event VARCHAR(5) NOT NULL DEFAULT 'sale',
  commission_kind VARCHAR(7) NOT NULL DEFAULT 'percent',
  percent_bp INT NULL,
  flat_cents BIGINT NULL,
  recurring TINYINT NOT NULL DEFAULT 0,
  cookie_days INT NOT NULL DEFAULT 30,
  net_days INT NOT NULL DEFAULT 30,
  landing_url VARCHAR(500) NOT NULL DEFAULT '',
  terms VARCHAR(1000) NOT NULL DEFAULT '',
  created_by INT NULL,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  INDEX idx_crm_aff_campaigns (workspace_id, project_id, status)
);
CREATE TABLE IF NOT EXISTS crm_affiliates (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  contact_id BIGINT NOT NULL,
  code VARCHAR(20) NOT NULL,
  status VARCHAR(8) NOT NULL DEFAULT 'active',
  portal_hash CHAR(64) NULL,
  payout_note VARCHAR(200) NOT NULL DEFAULT '',
  created_by INT NULL,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  UNIQUE KEY uq_crm_affiliate_code (project_id, code),
  UNIQUE KEY uq_crm_affiliate_contact (project_id, contact_id),
  UNIQUE KEY uq_crm_affiliate_portal (portal_hash)
);
CREATE TABLE IF NOT EXISTS crm_aff_enrollments (
  campaign_id BIGINT NOT NULL,
  affiliate_id BIGINT NOT NULL,
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  status VARCHAR(8) NOT NULL DEFAULT 'active',
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  PRIMARY KEY (campaign_id, affiliate_id),
  INDEX idx_crm_aff_enroll (workspace_id, project_id, affiliate_id)
);
CREATE TABLE IF NOT EXISTS crm_aff_links (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  affiliate_id BIGINT NOT NULL,
  campaign_id BIGINT NOT NULL,
  code CHAR(12) NOT NULL,
  destination_url VARCHAR(500) NOT NULL,
  clicks INT NOT NULL DEFAULT 0,
  last_click_at DATETIME NULL,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  UNIQUE KEY uq_crm_aff_link_code (code),
  INDEX idx_crm_aff_links (workspace_id, project_id, affiliate_id)
);
CREATE TABLE IF NOT EXISTS crm_aff_referrals (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  affiliate_id BIGINT NOT NULL,
  campaign_id BIGINT NULL,
  contact_id BIGINT NOT NULL,
  source VARCHAR(10) NOT NULL DEFAULT 'manual',
  created_by INT NULL,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  UNIQUE KEY uq_crm_aff_referral (project_id, contact_id),
  INDEX idx_crm_aff_referrals (workspace_id, project_id, affiliate_id)
);
CREATE TABLE IF NOT EXISTS crm_aff_commissions (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  campaign_id BIGINT NOT NULL,
  affiliate_id BIGINT NOT NULL,
  contact_id BIGINT NOT NULL,
  kind VARCHAR(5) NOT NULL,
  ref_key VARCHAR(60) NOT NULL,
  base_cents BIGINT NOT NULL DEFAULT 0,
  amount_cents BIGINT NOT NULL,
  status VARCHAR(8) NOT NULL DEFAULT 'pending',
  due_on DATE NULL,
  payout_id BIGINT NULL,
  note VARCHAR(200) NOT NULL DEFAULT '',
  decided_by INT NULL,
  decided_at DATETIME NULL,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  UNIQUE KEY uq_crm_aff_commission (affiliate_id, campaign_id, ref_key),
  INDEX idx_crm_aff_commissions (workspace_id, project_id, status, affiliate_id)
);
CREATE TABLE IF NOT EXISTS crm_aff_payouts (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  affiliate_id BIGINT NOT NULL,
  amount_cents BIGINT NOT NULL,
  method VARCHAR(10) NOT NULL DEFAULT 'other',
  reference VARCHAR(120) NOT NULL DEFAULT '',
  paid_on DATE NOT NULL,
  note VARCHAR(200) NOT NULL DEFAULT '',
  created_by INT NULL,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  INDEX idx_crm_aff_payouts (workspace_id, project_id, affiliate_id)
);
