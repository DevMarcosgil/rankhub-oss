-- RankHub phase G lane C: link-index cache + disavow / whitelist lists.
-- link_rows: one row per (target domain, linking root domain, source). Used to merge providers
-- and to diff "new toxic since last run" (source 'audit').
CREATE TABLE IF NOT EXISTS link_rows (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  workspace_id INT NOT NULL,
  domain VARCHAR(191) NOT NULL,
  root_domain VARCHAR(191) NOT NULL,
  source VARCHAR(24) NOT NULL,
  authority INT NULL,
  spam_score INT NULL,
  first_seen DATETIME NULL,
  last_seen DATETIME NULL,
  anchor_sample VARCHAR(255) NULL,
  country VARCHAR(8) NULL,
  tld VARCHAR(24) NULL,
  fetched_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  UNIQUE KEY uq_link_rows (domain, root_domain, source),
  INDEX idx_link_rows_ws (workspace_id, domain)
);

-- disavow_lists: per project, a linking domain is either on the disavow list or whitelisted (kept).
CREATE TABLE IF NOT EXISTS disavow_lists (
  id INT AUTO_INCREMENT PRIMARY KEY,
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  domain VARCHAR(191) NOT NULL,
  mode VARCHAR(12) NOT NULL,
  reason VARCHAR(255) NULL,
  created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  UNIQUE KEY uq_disavow (project_id, domain, mode),
  INDEX idx_disavow_ws (workspace_id)
);
