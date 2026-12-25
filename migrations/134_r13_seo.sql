-- resumable
-- 134_r13_seo.sql (round 13 track 1, SEO / Semrush parity, 2026-10-06). One file for the track:
--   ZIP / service-area Position Tracking: keywords.loc_name holds the DataForSEO location_name a keyword is checked
--     from ("40475,Kentucky,United States", "Berea,Kentucky,United States"); '' = the location_code alone, as before.
--     The unique key gains it, so one keyword can be tracked in several ZIPs of the same market. rank_runs.loc_name
--     records the location each stored check was asked from.
--   Paid positions: rank_runs.paid_position = rank of the project's first paid (ad) item in the SERP already bought.
--   Rank-move notifications: rank_alert_rules (per-project drop / gain thresholds) and rank_alerts (in-app rows a
--     finished rank check writes; /pr/alerts lists them under Rankings). Nothing is emailed from these rows.
--   Content publishing: content_wp_drafts claims one WordPress draft per document text (never a publish).
-- CREATE TABLE IF NOT EXISTS and one ADD COLUMN per statement, so a replay after a crash is safe (the runner skips a
-- column that already exists). The keywords statement is one atomic ALTER (column + key swap): on replay the column
-- exists, the whole statement is skipped, and the key swap it carried is already in place. MySQL 8 and MariaDB 10.11.
ALTER TABLE keywords ADD COLUMN loc_name VARCHAR(160) NOT NULL DEFAULT '', DROP INDEX uq_kw, ADD UNIQUE KEY uq_kw_loc (project_id, keyword(150), location_code, device, loc_name(80));

ALTER TABLE rank_runs ADD COLUMN loc_name VARCHAR(160) NULL;

ALTER TABLE rank_runs ADD COLUMN paid_position INT NULL;

CREATE TABLE IF NOT EXISTS rank_alert_rules (
  project_id INT NOT NULL PRIMARY KEY,
  workspace_id INT NOT NULL,
  enabled TINYINT NOT NULL DEFAULT 1,
  drop_threshold INT NOT NULL DEFAULT 3,
  gain_threshold INT NOT NULL DEFAULT 3,
  updated_by INT NULL,
  updated_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  INDEX idx_rank_alert_rules_ws (workspace_id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

CREATE TABLE IF NOT EXISTS rank_alerts (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  keyword_id INT NOT NULL,
  keyword VARCHAR(255) NOT NULL,
  location VARCHAR(160) NULL,
  device VARCHAR(8) NOT NULL DEFAULT 'desktop',
  kind VARCHAR(8) NOT NULL,
  from_pos INT NULL,
  to_pos INT NULL,
  delta INT NULL,
  run_date DATE NOT NULL,
  base_date DATE NOT NULL,
  created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  UNIQUE KEY uq_rank_alerts (project_id, keyword_id, run_date),
  INDEX idx_rank_alerts_ws (workspace_id, project_id, run_date)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

CREATE TABLE IF NOT EXISTS content_wp_drafts (
  id INT AUTO_INCREMENT PRIMARY KEY,
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  doc_id INT NOT NULL,
  body_sha CHAR(64) NOT NULL,
  state VARCHAR(12) NOT NULL DEFAULT 'pending',
  external_id VARCHAR(64) NULL,
  site VARCHAR(255) NULL,
  detail VARCHAR(255) NULL,
  created_by INT NULL,
  created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  UNIQUE KEY uq_content_wp_drafts (workspace_id, doc_id, body_sha),
  INDEX idx_content_wp_drafts_project (workspace_id, project_id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;
