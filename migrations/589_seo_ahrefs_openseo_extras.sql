-- Migration 589: RankHub Ahrefs / open-seo Parity Extras
-- Target: MariaDB 11.8+ (idempotent; renumber to next free migration if needed)

-- 1. IndexNow Per-Site Ledger
CREATE TABLE IF NOT EXISTS seo_indexnow_ledger (
  id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
  workspace_id BIGINT UNSIGNED NOT NULL,
  project_id BIGINT UNSIGNED NOT NULL,
  url VARCHAR(512) NOT NULL,
  content_hash CHAR(64) NOT NULL,
  engine VARCHAR(32) NOT NULL DEFAULT 'bing',
  http_status SMALLINT UNSIGNED NULL,
  submitted_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  PRIMARY KEY (id),
  UNIQUE KEY uq_indexnow_proj_url (workspace_id, project_id, url(255)),
  KEY idx_indexnow_submitted (workspace_id, project_id, submitted_at)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- 2. GSC URL Inspection Cache
CREATE TABLE IF NOT EXISTS seo_url_inspections (
  id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
  workspace_id BIGINT UNSIGNED NOT NULL,
  project_id BIGINT UNSIGNED NOT NULL,
  url VARCHAR(512) NOT NULL,
  verdict VARCHAR(64) NOT NULL,
  coverage_state VARCHAR(128) NULL,
  indexing_state VARCHAR(64) NULL,
  robots_txt_state VARCHAR(64) NULL,
  last_crawl_time DATETIME(3) NULL,
  google_canonical VARCHAR(512) NULL,
  user_canonical VARCHAR(512) NULL,
  raw_payload JSON NULL,
  fetched_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  PRIMARY KEY (id),
  UNIQUE KEY uq_gsc_inspect_url (workspace_id, project_id, url(255))
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- 3. Shared Project Context for MCP Agents
CREATE TABLE IF NOT EXISTS seo_project_context (
  id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
  workspace_id BIGINT UNSIGNED NOT NULL,
  project_id BIGINT UNSIGNED NOT NULL,
  version INT UNSIGNED NOT NULL DEFAULT 1,
  context_json JSON NOT NULL COMMENT '{scope, goals, positioning, competitors, key_pages, brand_rules, preferences}',
  updated_by BIGINT UNSIGNED NULL,
  updated_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3) ON UPDATE CURRENT_TIMESTAMP(3),
  PRIMARY KEY (id),
  UNIQUE KEY uq_project_context (workspace_id, project_id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- 4. GA4 Measurement Health Snapshots
CREATE TABLE IF NOT EXISTS seo_ga4_health_checks (
  id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
  workspace_id BIGINT UNSIGNED NOT NULL,
  project_id BIGINT UNSIGNED NOT NULL,
  status ENUM('healthy','warning','broken') NOT NULL,
  score TINYINT UNSIGNED NOT NULL DEFAULT 0,
  findings JSON NOT NULL,
  source VARCHAR(64) NOT NULL DEFAULT 'ga4_data_api',
  fetched_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  PRIMARY KEY (id),
  KEY idx_ga4_health_proj (workspace_id, project_id, fetched_at)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- 5. Cross-Brand AI Share of Voice Snapshots
CREATE TABLE IF NOT EXISTS seo_ai_sov_snapshots (
  id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
  workspace_id BIGINT UNSIGNED NOT NULL,
  project_id BIGINT UNSIGNED NOT NULL,
  engine VARCHAR(32) NOT NULL DEFAULT 'all',
  prompt_count INT UNSIGNED NOT NULL DEFAULT 0,
  leaderboard JSON NOT NULL COMMENT '[{brand, domain, mentions, share_pct, cited_pages}]',
  source VARCHAR(64) NOT NULL DEFAULT 'dataforseo_llm_mentions',
  cost_usd DECIMAL(10,6) NOT NULL DEFAULT 0.000000,
  fetched_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  PRIMARY KEY (id),
  KEY idx_ai_sov_proj (workspace_id, project_id, fetched_at)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
