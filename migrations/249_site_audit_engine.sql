-- Lane S1 (2026-10-17): Site Audit engine. Additive and idempotent; nothing here changes an existing row.
--   crawl_pages.extra            per-page JSON for the 87 extra rules (src/engines/page-extras.js)
--   crawls.trigger_kind/new_*    how a crawl started ('manual' | 'scheduled') and the new-issue counts the alert used
--   crawl_external_checks        HEAD probe of outside links and image files after the page crawl
--   audit_share_links            public read-only Site Audit link; only the SHA-256 of the token is stored, revocable
--   audit_issue_tasks            which audit issue became which CRM task (one open task per project + rule + url)
--   audit_psi_pages              PageSpeed Insights result per page and device (Core Web Vitals beyond the home page)
ALTER TABLE crawl_pages ADD COLUMN extra JSON NULL;

ALTER TABLE crawls ADD COLUMN trigger_kind VARCHAR(12) NOT NULL DEFAULT 'manual';

ALTER TABLE crawls ADD COLUMN new_errors INT NULL;

ALTER TABLE crawls ADD COLUMN new_warnings INT NULL;

CREATE TABLE IF NOT EXISTS crawl_external_checks (
  id INT AUTO_INCREMENT PRIMARY KEY,
  crawl_id INT NOT NULL,
  kind VARCHAR(8) NOT NULL,
  url VARCHAR(1024) NOT NULL,
  url_hash CHAR(64) NOT NULL,
  state VARCHAR(8) NOT NULL DEFAULT 'queued',
  status INT NULL,
  bytes BIGINT NULL,
  error VARCHAR(160) NULL,
  checked_at DATETIME NULL,
  UNIQUE KEY uq_ext_url (crawl_id, url_hash),
  INDEX idx_ext_state (crawl_id, state, id)
);

CREATE TABLE IF NOT EXISTS audit_share_links (
  id INT AUTO_INCREMENT PRIMARY KEY,
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  token_hash CHAR(64) NOT NULL,
  token_hint CHAR(6) NOT NULL,
  created_by INT NULL,
  created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  revoked_at DATETIME NULL,
  views INT NOT NULL DEFAULT 0,
  last_viewed_at DATETIME NULL,
  UNIQUE KEY uq_audit_share_hash (token_hash),
  INDEX idx_audit_share_project (workspace_id, project_id, revoked_at)
);

CREATE TABLE IF NOT EXISTS audit_issue_tasks (
  id INT AUTO_INCREMENT PRIMARY KEY,
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  crawl_id INT NOT NULL,
  rule_id VARCHAR(48) NOT NULL,
  url_hash CHAR(64) NOT NULL,
  url VARCHAR(1024) NULL,
  task_id BIGINT NOT NULL,
  created_by INT NULL,
  created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  INDEX idx_audit_task_lookup (workspace_id, project_id, rule_id, url_hash),
  INDEX idx_audit_task_task (task_id)
);

CREATE TABLE IF NOT EXISTS audit_psi_pages (
  id INT AUTO_INCREMENT PRIMARY KEY,
  crawl_id INT NOT NULL,
  url VARCHAR(1024) NOT NULL,
  strategy VARCHAR(8) NOT NULL,
  result JSON NULL,
  error VARCHAR(255) NULL,
  fetched_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  INDEX idx_psi_crawl (crawl_id, strategy)
);
