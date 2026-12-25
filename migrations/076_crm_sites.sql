-- GHL lane batch B6 (2026-10-02): forms and surveys (conditional questions, steps, scoring, optional opportunity,
-- redirect after submit), trigger links with click tracking, URL redirect lists for our websites, and QR codes.
-- Every new row carries workspace_id + project_id. MariaDB 10.11 compatible: no generated columns, no CASE/IN in DDL,
-- no functional indexes.
ALTER TABLE crm_forms ADD COLUMN form_type VARCHAR(8) NOT NULL DEFAULT 'form';
ALTER TABLE crm_forms ADD COLUMN create_opportunity TINYINT NOT NULL DEFAULT 1;
ALTER TABLE crm_forms ADD COLUMN redirect_url VARCHAR(500) NOT NULL DEFAULT '';
ALTER TABLE crm_submissions ADD COLUMN score INT NULL;
ALTER TABLE crm_submissions MODIFY COLUMN opportunity_id BIGINT NULL;

CREATE TABLE IF NOT EXISTS crm_trigger_links (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  code CHAR(10) NOT NULL,
  name VARCHAR(120) NOT NULL,
  target_url VARCHAR(1000) NOT NULL,
  add_tag VARCHAR(50) NOT NULL DEFAULT '',
  clicks INT NOT NULL DEFAULT 0,
  archived_at DATETIME NULL,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  UNIQUE KEY uq_crm_link_code (code),
  INDEX idx_crm_links (workspace_id, project_id)
);

CREATE TABLE IF NOT EXISTS crm_link_clicks (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  link_id BIGINT NOT NULL,
  contact_id BIGINT NULL,
  visitor_hash CHAR(64) NOT NULL,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  INDEX idx_crm_link_clicks (workspace_id, link_id, created_at)
);

-- One redirect list per project (a website we run). Exported as server rules and checked live with GET requests.
CREATE TABLE IF NOT EXISTS crm_redirects (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  source_path VARCHAR(300) NOT NULL,
  target_url VARCHAR(1000) NOT NULL,
  status_code SMALLINT NOT NULL DEFAULT 301,
  last_check_status VARCHAR(20) NOT NULL DEFAULT '',
  last_check_detail VARCHAR(300) NOT NULL DEFAULT '',
  last_checked_at DATETIME NULL,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  UNIQUE KEY uq_crm_redirect_source (project_id, source_path),
  INDEX idx_crm_redirects (workspace_id, project_id)
);

CREATE TABLE IF NOT EXISTS crm_qr_codes (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  name VARCHAR(120) NOT NULL,
  target_url VARCHAR(1000) NOT NULL,
  link_id BIGINT NULL,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  INDEX idx_crm_qr (workspace_id, project_id)
);
