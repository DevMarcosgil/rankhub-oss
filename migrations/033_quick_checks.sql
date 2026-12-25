-- Quick checks lane (2026-10-01): one row per SEO Checker / AI Agent Readiness run, so a page can show
-- the previous score for the same URL after a round of fixes.
CREATE TABLE IF NOT EXISTS quick_check_runs (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  workspace_id INT NOT NULL,
  project_id INT NULL,
  tool VARCHAR(40) NOT NULL,
  url VARCHAR(2048) NOT NULL,
  url_hash CHAR(64) NOT NULL,
  score DECIMAL(5,1) NULL,
  result_json JSON NULL,
  created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  INDEX idx_quick_check_runs (workspace_id, tool, url_hash, id)
);
