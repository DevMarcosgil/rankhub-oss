-- 641_aiseo_fanout_drift_and_bots.sql
-- Additive, idempotent schema for AI-SEO Parity #4 closeout & 2026 GEO lead (from PR #746):
-- 1. Persisted real Query Fan-Out sub-queries per ai_run (closes Pack 5 #664 gap)
-- 2. AI-SEO Deploy Drift snapshots (catches deploys that break schema/citability)
-- 3. Daily AI Crawler Bot-Hit rollups (search/citation vs training vs user-browse)

CREATE TABLE IF NOT EXISTS ai_run_fanout_queries (
  id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
  workspace_id BIGINT UNSIGNED NOT NULL,
  project_id BIGINT UNSIGNED NOT NULL,
  ai_run_id BIGINT UNSIGNED NOT NULL,
  engine VARCHAR(40) NOT NULL DEFAULT '',
  parent_prompt VARCHAR(500) NOT NULL DEFAULT '',
  sub_query VARCHAR(500) NOT NULL,
  sub_query_hash CHAR(64) NOT NULL,
  family ENUM('reformulation', 'related', 'implicit', 'comparative', 'entity_expansion', 'local_personalized') NOT NULL DEFAULT 'related',
  matched_url VARCHAR(500) NOT NULL DEFAULT '',
  covered TINYINT(1) NOT NULL DEFAULT 0,
  created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  UNIQUE KEY uq_arfq_run_hash (workspace_id, project_id, ai_run_id, sub_query_hash),
  KEY idx_arfq_scope_covered (workspace_id, project_id, covered, family)
) ENGINE=InnoDB;

CREATE TABLE IF NOT EXISTS aiseo_drift_snapshots (
  id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
  workspace_id BIGINT UNSIGNED NOT NULL,
  project_id BIGINT UNSIGNED NOT NULL,
  url VARCHAR(500) NOT NULL,
  url_hash CHAR(64) NOT NULL,
  snapshot_json LONGTEXT NOT NULL,
  is_baseline TINYINT(1) NOT NULL DEFAULT 0,
  captured_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  KEY idx_ads_scope_url (workspace_id, project_id, url_hash, captured_at)
) ENGINE=InnoDB;

CREATE TABLE IF NOT EXISTS aiseo_bot_daily_rollups (
  id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
  workspace_id BIGINT UNSIGNED NOT NULL,
  project_id BIGINT UNSIGNED NOT NULL,
  day DATE NOT NULL,
  bot_name VARCHAR(64) NOT NULL,
  bot_class ENUM('search_citation', 'user_browse', 'training', 'other') NOT NULL DEFAULT 'other',
  path VARCHAR(500) NOT NULL,
  path_hash CHAR(64) NOT NULL,
  hits INT UNSIGNED NOT NULL DEFAULT 0,
  cited_in_runs INT UNSIGNED NOT NULL DEFAULT 0,
  updated_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  UNIQUE KEY uq_abdr_scope_day_bot_path (workspace_id, project_id, day, bot_name, path_hash),
  KEY idx_abdr_scope_day_class (workspace_id, project_id, day, bot_class)
) ENGINE=InnoDB;
