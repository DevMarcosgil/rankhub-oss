-- resumable
-- SEO lane S5 (2026-10-17): leftover buildable SEO gaps.
--   reports.schedule        widened so the 9-character cadence 'quarterly' fits (was VARCHAR(8)).
--   log_imports / log_hits  Log File Analysis: one row per uploaded access log (plain or .gz) and the per-day counts
--                           of crawler hits by bot, path and HTTP status. Bots are identified by the documented user
--                           agent string only (labelled "user agent only"; nothing is verified by reverse DNS). No IP
--                           address, user agent string, referrer or raw line is stored: only counts.
--   audit_webhook_endpoints Site Audit "send to" a generic outgoing webhook (Zapier, Trello, GoHighLevel catch hooks).
--                           Signed with an HMAC secret like the CRM webhooks. A project has none until an owner adds
--                           one, so the feature is off by default.
--   audit_webhook_deliveries one row per delivery attempt (status code, ms, error).
ALTER TABLE reports MODIFY schedule VARCHAR(12) NOT NULL DEFAULT 'none';

CREATE TABLE IF NOT EXISTS log_imports (
  id INT AUTO_INCREMENT PRIMARY KEY,
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  filename VARCHAR(191) NULL,
  gzip TINYINT(1) NOT NULL DEFAULT 0,
  bytes_in BIGINT NOT NULL DEFAULT 0,
  bytes_raw BIGINT NOT NULL DEFAULT 0,
  lines_total INT NOT NULL DEFAULT 0,
  lines_parsed INT NOT NULL DEFAULT 0,
  lines_bot INT NOT NULL DEFAULT 0,
  lines_unparsed INT NOT NULL DEFAULT 0,
  first_day DATE NULL,
  last_day DATE NULL,
  note VARCHAR(255) NULL,
  created_by INT NULL,
  created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  INDEX idx_log_imports (workspace_id, project_id, id)
);

CREATE TABLE IF NOT EXISTS log_hits (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  import_id INT NOT NULL,
  day DATE NOT NULL,
  bot VARCHAR(40) NOT NULL,
  kind VARCHAR(8) NOT NULL,
  path VARCHAR(255) NOT NULL,
  status SMALLINT NOT NULL,
  hits INT NOT NULL DEFAULT 0,
  UNIQUE KEY uq_log_hits (import_id, day, bot, path, status),
  INDEX idx_log_hits_day (workspace_id, project_id, day),
  INDEX idx_log_hits_import (import_id)
);

CREATE TABLE IF NOT EXISTS audit_webhook_endpoints (
  id INT AUTO_INCREMENT PRIMARY KEY,
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  name VARCHAR(80) NOT NULL DEFAULT '',
  url VARCHAR(500) NOT NULL,
  secret CHAR(64) NOT NULL,
  active TINYINT(1) NOT NULL DEFAULT 1,
  created_by INT NULL,
  created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  INDEX idx_audit_wh_endpoints (workspace_id, project_id, active)
);

CREATE TABLE IF NOT EXISTS audit_webhook_deliveries (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  endpoint_id INT NOT NULL,
  delivery_key VARCHAR(80) NOT NULL,
  event VARCHAR(48) NOT NULL DEFAULT '',
  rule_id VARCHAR(64) NULL,
  attempt TINYINT NOT NULL DEFAULT 1,
  status VARCHAR(12) NOT NULL,
  status_code INT NULL,
  ms INT NULL,
  error VARCHAR(500) NULL,
  created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  UNIQUE KEY uq_audit_wh_delivery (delivery_key, attempt),
  INDEX idx_audit_wh_deliveries (workspace_id, project_id, id)
);
