-- resumable
-- SEO research loop (2026-11-04). Additive and replay-safe: new tables only.
--   rank_serp_rows       every organic row kept from a rank check (the rank_runs.top10 column stays the first 10)
--   audit_issue_states   one row per rule + URL across crawls: open, fixed, regressed, muted
--   seo_work_items       work with a source, a baseline, a check date and a measured outcome
--   project_timeline     one line per project change (issues, ranks, a started keyword plan)
CREATE TABLE IF NOT EXISTS rank_serp_rows (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  keyword_id INT NOT NULL,
  run_date DATE NOT NULL,
  rank_group INT NOT NULL,
  domain VARCHAR(255) NOT NULL,
  url VARCHAR(1024) NULL,
  title VARCHAR(300) NULL,
  is_own TINYINT NOT NULL DEFAULT 0,
  UNIQUE KEY uq_serp_row (keyword_id, run_date, rank_group),
  INDEX idx_serp_project (project_id, run_date)
);

CREATE TABLE IF NOT EXISTS audit_issue_states (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  rule_id VARCHAR(48) NOT NULL,
  url_hash CHAR(64) NOT NULL,
  url VARCHAR(1024) NOT NULL,
  severity VARCHAR(8) NOT NULL,
  status VARCHAR(12) NOT NULL DEFAULT 'open',
  first_crawl_id INT NULL,
  last_crawl_id INT NULL,
  updated_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  UNIQUE KEY uq_issue_state (project_id, rule_id, url_hash),
  INDEX idx_issue_status (project_id, status)
);

CREATE TABLE IF NOT EXISTS seo_work_items (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  source VARCHAR(24) NOT NULL,
  source_key VARCHAR(190) NOT NULL,
  title VARCHAR(200) NOT NULL,
  baseline_json JSON NULL,
  check_on DATE NULL,
  outcome_json JSON NULL,
  status VARCHAR(12) NOT NULL DEFAULT 'open',
  created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  closed_at DATETIME NULL,
  UNIQUE KEY uq_work (project_id, source, source_key),
  INDEX idx_work_status (project_id, status)
);

CREATE TABLE IF NOT EXISTS project_timeline (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  happened_on DATE NOT NULL,
  kind VARCHAR(32) NOT NULL,
  summary VARCHAR(300) NOT NULL,
  detail_json JSON NULL,
  dedupe_key VARCHAR(190) NOT NULL,
  created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  UNIQUE KEY uq_timeline (project_id, dedupe_key),
  INDEX idx_timeline_day (project_id, happened_on)
);
