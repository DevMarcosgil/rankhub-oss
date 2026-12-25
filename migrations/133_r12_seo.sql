-- resumable
-- 133_r12_seo.sql (r12 track 6, SEO + AI, 2026-10-06). One file for the track:
--   BQ-16  ai_runs.location keeps the web-search location each stored answer was asked from; ai_locations holds the
--          project's chosen AI answer location (ISO country + optional city), default US with no city.
--   BQ-36  serp_snapshots: one row per priced SERP Checker check (top results kept, so history and position diffs
--          read from the table at $0).
--   BQ-11  outreach_prospects (link-building pipeline stage per prospect domain), outreach_drafts (email drafts only;
--          RankHub never sends), backlink_snapshots + link_alerts (lost-link monitor feeding /pr/alerts).
--   BQ-40  bot_log_imports + bot_hits: AI-crawler hits from an uploaded access log, aggregated per day, bot and path.
--          No IP address, user agent string or raw line is stored, by design.
-- CREATE TABLE IF NOT EXISTS and one ADD COLUMN per statement, so a replay after a crash is safe (the runner skips a
-- column that already exists). Works on MySQL 8 and MariaDB 10.11.
ALTER TABLE ai_runs ADD COLUMN location VARCHAR(120) NULL;

CREATE TABLE IF NOT EXISTS ai_locations (
  project_id INT NOT NULL PRIMARY KEY,
  workspace_id INT NOT NULL,
  country_iso CHAR(2) NOT NULL DEFAULT 'US',
  city VARCHAR(120) NULL,
  updated_by INT NULL,
  updated_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  INDEX idx_ai_locations_ws (workspace_id)
);

CREATE TABLE IF NOT EXISTS serp_snapshots (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  workspace_id INT NOT NULL,
  project_id INT NULL,
  keyword VARCHAR(255) NOT NULL,
  location_code INT NOT NULL,
  device VARCHAR(10) NOT NULL DEFAULT 'desktop',
  depth INT NOT NULL DEFAULT 100,
  cost_usd DECIMAL(10,4) NOT NULL DEFAULT 0,
  results JSON NULL,
  features JSON NULL,
  checked_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  INDEX idx_serp_snapshots_kw (workspace_id, location_code, device, keyword(120), checked_at)
);

CREATE TABLE IF NOT EXISTS outreach_prospects (
  id INT AUTO_INCREMENT PRIMARY KEY,
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  domain VARCHAR(191) NOT NULL,
  stage VARCHAR(12) NOT NULL DEFAULT 'new',
  note VARCHAR(500) NULL,
  source VARCHAR(40) NULL,
  updated_by INT NULL,
  stage_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  UNIQUE KEY uq_outreach_prospects (workspace_id, project_id, domain),
  INDEX idx_outreach_stage (workspace_id, project_id, stage)
);

CREATE TABLE IF NOT EXISTS outreach_drafts (
  id INT AUTO_INCREMENT PRIMARY KEY,
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  prospect_id INT NOT NULL,
  subject VARCHAR(255) NOT NULL,
  body TEXT NOT NULL,
  created_by INT NULL,
  created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  INDEX idx_outreach_drafts (workspace_id, prospect_id)
);

CREATE TABLE IF NOT EXISTS backlink_snapshots (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  domain VARCHAR(191) NOT NULL,
  domains_count INT NOT NULL DEFAULT 0,
  domains JSON NULL,
  taken_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  INDEX idx_backlink_snapshots (workspace_id, project_id, taken_at)
);

CREATE TABLE IF NOT EXISTS link_alerts (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  kind VARCHAR(12) NOT NULL DEFAULT 'lost',
  linking_domain VARCHAR(191) NOT NULL,
  sources VARCHAR(120) NULL,
  snapshot_before BIGINT NULL,
  snapshot_after BIGINT NULL,
  detected_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  UNIQUE KEY uq_link_alerts (workspace_id, project_id, kind, linking_domain, snapshot_after),
  INDEX idx_link_alerts (workspace_id, project_id, detected_at)
);

CREATE TABLE IF NOT EXISTS bot_log_imports (
  id INT AUTO_INCREMENT PRIMARY KEY,
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  filename VARCHAR(191) NULL,
  bytes INT NOT NULL DEFAULT 0,
  lines_total INT NOT NULL DEFAULT 0,
  lines_bot INT NOT NULL DEFAULT 0,
  lines_unparsed INT NOT NULL DEFAULT 0,
  first_day DATE NULL,
  last_day DATE NULL,
  created_by INT NULL,
  created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  INDEX idx_bot_log_imports (workspace_id, project_id, created_at)
);

CREATE TABLE IF NOT EXISTS bot_hits (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  import_id INT NOT NULL,
  day DATE NOT NULL,
  bot VARCHAR(40) NOT NULL,
  path VARCHAR(255) NOT NULL,
  hits INT NOT NULL DEFAULT 0,
  UNIQUE KEY uq_bot_hits (import_id, day, bot, path),
  INDEX idx_bot_hits (workspace_id, project_id, day)
);
