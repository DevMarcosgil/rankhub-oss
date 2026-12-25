-- resumable
-- Bulk SMS batches and ad reporting (GHL parity wave 2, lane 18, 2026-10-19). Additive and replay-safe: CREATE TABLE IF NOT
-- EXISTS only, no data statements, no CHARACTER SET / COLLATE (test/schema.collation.test.js).
--   crm_bulk_sms_runs / _items   a text to many contacts, optionally scheduled and released in batches; each item goes through
--                                the normal SMS draft + send gate (consent, sending switch), so nothing is sent while SMS is off
--   crm_ad_settings              the ad accounts and the UTM tracking template a project uses
--   crm_ad_stats                 daily campaign numbers read from Google Ads or Meta (a cache; widgets and reports read it)
CREATE TABLE IF NOT EXISTS crm_bulk_sms_runs (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  name VARCHAR(120) NOT NULL,
  body TEXT NOT NULL,
  batch_size INT NOT NULL DEFAULT 50,
  interval_minutes INT NOT NULL DEFAULT 15,
  start_at DATETIME NOT NULL,
  status VARCHAR(10) NOT NULL DEFAULT 'scheduled',
  total INT NOT NULL DEFAULT 0,
  created_by INT NULL,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  INDEX idx_crm_bulk_sms_runs (workspace_id, project_id, status)
);

CREATE TABLE IF NOT EXISTS crm_bulk_sms_items (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  run_id BIGINT NOT NULL,
  contact_id BIGINT NOT NULL,
  due_at DATETIME NOT NULL,
  status VARCHAR(10) NOT NULL DEFAULT 'pending',
  reason VARCHAR(200) NOT NULL DEFAULT '',
  message_id BIGINT NULL,
  processed_at DATETIME NULL,
  UNIQUE KEY uq_crm_bulk_sms_item (run_id, contact_id),
  INDEX idx_crm_bulk_sms_due (workspace_id, status, due_at)
);

CREATE TABLE IF NOT EXISTS crm_ad_settings (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  google_customer_id VARCHAR(20) NOT NULL DEFAULT '',
  meta_account_id VARCHAR(40) NOT NULL DEFAULT '',
  utm_template VARCHAR(500) NOT NULL DEFAULT '',
  last_sync_at DATETIME NULL,
  last_error VARCHAR(300) NOT NULL DEFAULT '',
  updated_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3) ON UPDATE CURRENT_TIMESTAMP(3),
  UNIQUE KEY uq_crm_ad_settings (project_id),
  INDEX idx_crm_ad_settings (workspace_id, project_id)
);

CREATE TABLE IF NOT EXISTS crm_ad_stats (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  provider VARCHAR(8) NOT NULL,
  campaign_id VARCHAR(40) NOT NULL,
  campaign VARCHAR(190) NOT NULL DEFAULT '',
  day DATE NOT NULL,
  spend_cents BIGINT NOT NULL DEFAULT 0,
  impressions BIGINT NOT NULL DEFAULT 0,
  clicks BIGINT NOT NULL DEFAULT 0,
  conversions DECIMAL(12,2) NOT NULL DEFAULT 0,
  synced_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  UNIQUE KEY uq_crm_ad_stats (project_id, provider, campaign_id, day),
  INDEX idx_crm_ad_stats (workspace_id, project_id, provider, day)
);
