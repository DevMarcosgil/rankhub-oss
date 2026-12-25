-- resumable
-- 250 (lane S2, 2026-10-17): rank tracking ownership + location list + second engine. Additive and idempotent.
--   rank_runs: whether OUR domain is cited in the Google AI Overview of the SERP (aio_cited), our slot in the local
--     pack (pack_position, 1-3), and the parsed detail (own_serp JSON). Filled only when the check used the advanced
--     SERP endpoint; older rows keep NULL ("not measured"), which is different from 0 ("measured, not there").
--   rank_feature_alerts: in-app rows when our AI Overview citation or local-pack slot appears, disappears or moves
--     between two stored runs. In-app only; nothing here is emailed.
--   rank_engine_runs: one row per tracked keyword, run date and extra engine (Bing). Google stays in rank_runs so no
--     existing chart, alert or report changes.
--   dfs_locations: cache of DataForSEO's free locations list (serp/google/locations, serp/bing/locations), loaded by an
--     explicit refresh; searched by the location picker. Reference data, shared by every workspace.
-- One ADD COLUMN per statement and CREATE TABLE IF NOT EXISTS, so a replay after a crash is safe.
ALTER TABLE rank_runs ADD COLUMN aio_cited TINYINT NULL;

ALTER TABLE rank_runs ADD COLUMN pack_position TINYINT NULL;

ALTER TABLE rank_runs ADD COLUMN own_serp JSON NULL;

CREATE TABLE IF NOT EXISTS rank_feature_alerts (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  keyword_id INT NOT NULL,
  keyword VARCHAR(255) NOT NULL,
  location VARCHAR(160) NULL,
  device VARCHAR(8) NOT NULL DEFAULT 'desktop',
  kind VARCHAR(16) NOT NULL,
  from_val INT NULL,
  to_val INT NULL,
  run_date DATE NOT NULL,
  base_date DATE NOT NULL,
  created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  UNIQUE KEY uq_rank_feature_alerts (project_id, keyword_id, run_date, kind),
  INDEX idx_rank_feature_alerts_ws (workspace_id, project_id, run_date)
) ENGINE=InnoDB;

CREATE TABLE IF NOT EXISTS rank_engine_runs (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  keyword_id INT NOT NULL,
  run_date DATE NOT NULL,
  engine VARCHAR(12) NOT NULL,
  keyword VARCHAR(255) NOT NULL,
  location_code INT NOT NULL DEFAULT 2840,
  loc_name VARCHAR(160) NULL,
  device VARCHAR(8) NOT NULL DEFAULT 'desktop',
  position INT NULL,
  rank_absolute INT NULL,
  url VARCHAR(1024) NULL,
  aio_cited TINYINT NULL,
  pack_position TINYINT NULL,
  serp_features JSON NULL,
  top10 JSON NULL,
  cost_usd DECIMAL(10,5) NOT NULL DEFAULT 0,
  checked_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  UNIQUE KEY uq_rank_engine_run (keyword_id, run_date, engine),
  INDEX idx_rank_engine_runs_project (workspace_id, project_id, run_date)
) ENGINE=InnoDB;

CREATE TABLE IF NOT EXISTS dfs_locations (
  engine VARCHAR(12) NOT NULL,
  location_code INT NOT NULL,
  location_name VARCHAR(255) NOT NULL,
  location_code_parent INT NULL,
  country_iso_code VARCHAR(4) NULL,
  location_type VARCHAR(32) NULL,
  fetched_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (engine, location_code),
  INDEX idx_dfs_locations_find (engine, country_iso_code, location_type, location_name(60))
) ENGINE=InnoDB;
