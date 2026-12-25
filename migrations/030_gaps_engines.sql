-- Gap lane 2 (2026-10-01): read-only share links (Strategy Builder lists, Map Rank), On-Page SEO Checker
-- campaigns (G43/G44), Map Rank recurring schedules (G104).
CREATE TABLE IF NOT EXISTS engine_share_links (
  id INT AUTO_INCREMENT PRIMARY KEY,
  workspace_id INT NOT NULL,
  kind VARCHAR(24) NOT NULL,
  ref_id INT NOT NULL,
  token CHAR(48) NOT NULL UNIQUE,
  created_by INT NULL,
  created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  revoked_at DATETIME NULL,
  INDEX idx_share_ref (workspace_id, kind, ref_id)
);
CREATE TABLE IF NOT EXISTS onpage_campaigns (
  id INT AUTO_INCREMENT PRIMARY KEY,
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  name VARCHAR(190) NOT NULL,
  location_code INT NOT NULL DEFAULT 2840,
  device VARCHAR(10) NOT NULL DEFAULT 'desktop',
  last_run_at DATETIME NULL,
  created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  INDEX idx_onpage_campaign_project (project_id)
);
CREATE TABLE IF NOT EXISTS onpage_campaign_pages (
  id INT AUTO_INCREMENT PRIMARY KEY,
  campaign_id INT NOT NULL,
  url VARCHAR(1024) NOT NULL,
  keyword VARCHAR(255) NOT NULL,
  source VARCHAR(24) NOT NULL DEFAULT 'manual',
  volume INT NULL,
  position INT NULL,
  ideas_count INT NULL,
  ideas JSON NULL,
  my_words INT NULL,
  median_words INT NULL,
  checked_at DATETIME NULL,
  cost_usd DECIMAL(10,5) NOT NULL DEFAULT 0,
  error VARCHAR(500) NULL,
  INDEX idx_onpage_pages_campaign (campaign_id)
);
CREATE TABLE IF NOT EXISTS map_rank_schedules (
  id INT AUTO_INCREMENT PRIMARY KEY,
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  keyword VARCHAR(255) NOT NULL,
  tags VARCHAR(255) NULL,
  grid_n INT NOT NULL DEFAULT 3,
  radius_km DECIMAL(6,2) NOT NULL DEFAULT 2,
  lat DECIMAL(10,6) NULL,
  lon DECIMAL(10,6) NULL,
  frequency VARCHAR(10) NOT NULL DEFAULT 'weekly',
  est_cost DECIMAL(10,5) NOT NULL DEFAULT 0,
  active TINYINT NOT NULL DEFAULT 1,
  next_run_at DATETIME NULL,
  last_run_id INT NULL,
  created_by INT NULL,
  created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  INDEX idx_maprank_sched_project (project_id)
);
