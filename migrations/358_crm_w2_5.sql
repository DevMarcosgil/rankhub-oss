-- resumable
-- GoHighLevel parity W2.5 (channels: domains, phone numbers, number intelligence, porting, A2P filing).
-- Additive and replay-safe: new tables only (CREATE TABLE IF NOT EXISTS); no existing table or row is touched.
--   crm_channel_settings    per workspace: check a phone/email on the first send, block landlines, look up inbound callers, daily lookup cap (D-A1-103, D-A1-109)
--   crm_send_checks         the answer of a first-send check for one phone or email, so a destination is checked once (D-A1-103)
--   crm_number_lookups      what the carrier lookup said about one number: line type, carrier, caller name, risk (D-A1-103, D-A1-109)
--   crm_phone_defaults      the workspace's default phone preferences, applied to every number added in any of its projects (D-A1-112)
--   crm_port_requests       a guided port-in: the number, the losing carrier, the account details (sealed) and where it stands (D-A1-110)
--   site_domain_transfers   a domain transfer-in: the registrar's progress (the authorization code is passed through and never stored) (S-372)
--   site_domain_purchases   every domain bought from inside RankHub: exact price confirmed, order id (S-371)
CREATE TABLE IF NOT EXISTS crm_channel_settings (
  workspace_id INT NOT NULL PRIMARY KEY,
  phone_check TINYINT NOT NULL DEFAULT 0,
  block_landline TINYINT NOT NULL DEFAULT 0,
  email_check TINYINT NOT NULL DEFAULT 0,
  inbound_lookup TINYINT NOT NULL DEFAULT 0,
  lookup_daily_cap INT NOT NULL DEFAULT 200,
  updated_by INT NULL,
  updated_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3)
);

CREATE TABLE IF NOT EXISTS crm_send_checks (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  workspace_id INT NOT NULL,
  channel VARCHAR(5) NOT NULL,
  target VARCHAR(254) NOT NULL,
  result VARCHAR(10) NOT NULL,
  reason VARCHAR(200) NOT NULL DEFAULT '',
  checked_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  UNIQUE KEY uq_crm_send_check (workspace_id, channel, target)
);

CREATE TABLE IF NOT EXISTS crm_number_lookups (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  workspace_id INT NOT NULL,
  e164 VARCHAR(20) NOT NULL,
  valid TINYINT NOT NULL DEFAULT 1,
  line_type VARCHAR(20) NOT NULL DEFAULT 'unknown',
  carrier VARCHAR(80) NOT NULL DEFAULT '',
  caller_name VARCHAR(80) NOT NULL DEFAULT '',
  caller_type VARCHAR(20) NOT NULL DEFAULT '',
  spam_risk VARCHAR(8) NOT NULL DEFAULT 'unknown',
  risk_score INT NULL,
  looked_up_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  UNIQUE KEY uq_crm_number_lookup (workspace_id, e164),
  INDEX idx_crm_number_lookup_day (workspace_id, looked_up_at)
);

CREATE TABLE IF NOT EXISTS crm_phone_defaults (
  workspace_id INT NOT NULL PRIMARY KEY,
  prefs TEXT NOT NULL,
  updated_by INT NULL,
  updated_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3)
);

CREATE TABLE IF NOT EXISTS crm_port_requests (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  e164 VARCHAR(20) NOT NULL,
  status VARCHAR(12) NOT NULL DEFAULT 'draft',
  current_carrier VARCHAR(80) NOT NULL DEFAULT '',
  account_name VARCHAR(120) NOT NULL DEFAULT '',
  service_address VARCHAR(240) NOT NULL DEFAULT '',
  target_date DATE NULL,
  secret TEXT NULL,
  loa_name VARCHAR(120) NOT NULL DEFAULT '',
  loa_signed_at DATETIME NULL,
  provider_sid VARCHAR(64) NULL,
  provider_status VARCHAR(60) NOT NULL DEFAULT '',
  last_error VARCHAR(255) NOT NULL DEFAULT '',
  number_id BIGINT NULL,
  created_by INT NULL,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  updated_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  INDEX idx_crm_port_requests (workspace_id, project_id, status),
  INDEX idx_crm_port_number (workspace_id, e164)
);

CREATE TABLE IF NOT EXISTS site_domain_transfers (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  domain VARCHAR(190) NOT NULL,
  status VARCHAR(12) NOT NULL DEFAULT 'draft',
  adapter VARCHAR(20) NOT NULL DEFAULT '',
  order_id VARCHAR(64) NOT NULL DEFAULT '',
  transfer_id VARCHAR(64) NOT NULL DEFAULT '',
  registrar_status VARCHAR(80) NOT NULL DEFAULT '',
  last_error VARCHAR(255) NOT NULL DEFAULT '',
  site_domain_id BIGINT NULL,
  created_by INT NULL,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  updated_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  UNIQUE KEY uq_site_domain_transfer (workspace_id, project_id, domain),
  INDEX idx_site_domain_transfer_status (workspace_id, status)
);

CREATE TABLE IF NOT EXISTS site_domain_purchases (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  domain VARCHAR(190) NOT NULL,
  price_cents INT NOT NULL,
  currency VARCHAR(3) NOT NULL DEFAULT 'USD',
  adapter VARCHAR(20) NOT NULL DEFAULT '',
  order_id VARCHAR(64) NOT NULL DEFAULT '',
  site_domain_id BIGINT NULL,
  created_by INT NULL,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  UNIQUE KEY uq_site_domain_purchase (workspace_id, project_id, domain),
  INDEX idx_site_domain_purchase_day (workspace_id, created_at)
);
