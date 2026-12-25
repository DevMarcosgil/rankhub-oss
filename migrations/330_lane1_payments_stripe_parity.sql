-- GHL parity build plan, Lane 1 (2026-10-30), Payments and store on Stripe. Additive only. Money is integer cents.
--   crm_pay_prefs               one row per project: receipts on/off and footer, how tax is worded (shown separately or included),
--                               which team members hear about payment events and which events.
--   crm_pay_notify_templates    per-event customer notification: on/off and an optional subject and body that replace the built-in text.
--   crm_tax_zones               tax by country and region group (a multi-state group or a country), checked after the per-state rates.
--   crm_ship_zones.country      a shipping zone is for one country (default US); the states column holds that country's region codes or *.
--   crm_orders.ship_country     the country an order ships to (default US), kept so the invoice is taxed with the rate the quote used.
--   crm_pay_import_orders       historical orders brought in from a CSV. Reporting history only: never an invoice, never posted to Books.
--   crm_pay_import_txns         historical transactions brought in from a CSV. Same rules.
-- resumable
CREATE TABLE IF NOT EXISTS crm_pay_prefs (
  project_id INT NOT NULL PRIMARY KEY,
  workspace_id INT NOT NULL,
  receipts_enabled TINYINT NOT NULL DEFAULT 1,
  receipt_footer VARCHAR(500) NOT NULL DEFAULT '',
  tax_display VARCHAR(10) NOT NULL DEFAULT 'separate',
  team_user_ids VARCHAR(400) NOT NULL DEFAULT '',
  team_events VARCHAR(200) NOT NULL DEFAULT 'order_paid,refund,abandoned',
  updated_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  INDEX idx_crm_pay_prefs_ws (workspace_id)
);
CREATE TABLE IF NOT EXISTS crm_pay_notify_templates (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  event VARCHAR(24) NOT NULL,
  enabled TINYINT NOT NULL DEFAULT 1,
  subject VARCHAR(200) NOT NULL DEFAULT '',
  body VARCHAR(4000) NOT NULL DEFAULT '',
  updated_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  UNIQUE KEY uq_crm_pay_notify (project_id, event),
  INDEX idx_crm_pay_notify_ws (workspace_id, project_id)
);
CREATE TABLE IF NOT EXISTS crm_tax_zones (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  name VARCHAR(80) NOT NULL,
  country CHAR(2) NOT NULL DEFAULT 'US',
  regions VARCHAR(300) NOT NULL DEFAULT '*',
  rate_bp INT NOT NULL DEFAULT 0,
  active TINYINT NOT NULL DEFAULT 1,
  position INT NOT NULL DEFAULT 0,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  INDEX idx_crm_tax_zones (workspace_id, project_id, active, position)
);
ALTER TABLE crm_ship_zones ADD COLUMN country CHAR(2) NOT NULL DEFAULT 'US';
ALTER TABLE crm_orders ADD COLUMN ship_country CHAR(2) NOT NULL DEFAULT 'US';
CREATE TABLE IF NOT EXISTS crm_pay_import_orders (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  ref VARCHAR(60) NOT NULL,
  customer_name VARCHAR(160) NOT NULL DEFAULT '',
  customer_email VARCHAR(254) NOT NULL DEFAULT '',
  status VARCHAR(12) NOT NULL DEFAULT 'paid',
  total_cents BIGINT NOT NULL DEFAULT 0,
  placed_on DATE NULL,
  note VARCHAR(300) NOT NULL DEFAULT '',
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  UNIQUE KEY uq_crm_pay_import_orders (project_id, ref),
  INDEX idx_crm_pay_import_orders_ws (workspace_id, project_id, placed_on)
);
CREATE TABLE IF NOT EXISTS crm_pay_import_txns (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  ref VARCHAR(60) NOT NULL,
  customer_name VARCHAR(160) NOT NULL DEFAULT '',
  customer_email VARCHAR(254) NOT NULL DEFAULT '',
  status VARCHAR(12) NOT NULL DEFAULT 'succeeded',
  amount_cents BIGINT NOT NULL DEFAULT 0,
  method VARCHAR(30) NOT NULL DEFAULT '',
  paid_on DATE NULL,
  note VARCHAR(300) NOT NULL DEFAULT '',
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  UNIQUE KEY uq_crm_pay_import_txns (project_id, ref),
  INDEX idx_crm_pay_import_txns_ws (workspace_id, project_id, paid_on)
);
