-- Migration 588: RankHub SEO Connected-Data Layer (M0-M13)
-- Target: MariaDB 11.8+ (idempotent; renumber to next free migration if needed)
-- Multi-tenant rule: every table scopes by workspace_id and project_id.

-- 1. M5 Full-Depth SERP Storage on daily rank_runs
ALTER TABLE rank_runs
  ADD COLUMN IF NOT EXISTS serp_rows JSON NULL COMMENT 'Full fetched organic rows (1..depth) plus pack and AI citation rows',
  ADD COLUMN IF NOT EXISTS serp_depth SMALLINT UNSIGNED NOT NULL DEFAULT 10,
  ADD COLUMN IF NOT EXISTS fetched_cost_usd DECIMAL(10,6) NOT NULL DEFAULT 0.000000;

-- 2. M2 Persistent Site Audit Issue State Ledger
CREATE TABLE IF NOT EXISTS seo_issue_state (
  id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
  workspace_id BIGINT UNSIGNED NOT NULL,
  project_id BIGINT UNSIGNED NOT NULL,
  rule_id VARCHAR(120) NOT NULL,
  url_key VARCHAR(512) NOT NULL,
  severity ENUM('error','warning','notice') NOT NULL DEFAULT 'warning',
  status ENUM('open','fixed','regressed','muted') NOT NULL DEFAULT 'open',
  first_seen_crawl_id BIGINT UNSIGNED NOT NULL,
  last_seen_crawl_id BIGINT UNSIGNED NOT NULL,
  fixed_crawl_id BIGINT UNSIGNED NULL,
  regressed_count INT UNSIGNED NOT NULL DEFAULT 0,
  muted_reason VARCHAR(500) NULL,
  task_id BIGINT UNSIGNED NULL,
  first_seen_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  updated_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3) ON UPDATE CURRENT_TIMESTAMP(3),
  PRIMARY KEY (id),
  UNIQUE KEY uq_issue_state_proj_rule_url (workspace_id, project_id, rule_id, url_key(255)),
  KEY idx_issue_state_status (workspace_id, project_id, status, severity)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- 3. M3 Outcome-Tracked Work Items (extends weekly_tasks / audit_issue_tasks)
CREATE TABLE IF NOT EXISTS seo_work_items (
  id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
  workspace_id BIGINT UNSIGNED NOT NULL,
  project_id BIGINT UNSIGNED NOT NULL,
  weekly_task_id BIGINT UNSIGNED NULL,
  source_type ENUM('issue','fit','gap','link','plan','insight','manual') NOT NULL,
  source_id VARCHAR(191) NULL,
  title VARCHAR(255) NOT NULL,
  target_url VARCHAR(512) NULL,
  target_keyword VARCHAR(255) NULL,
  metric_key VARCHAR(64) NOT NULL DEFAULT 'position',
  baseline_value DECIMAL(14,4) NULL,
  baseline_at DATETIME(3) NULL,
  check_after DATETIME(3) NULL,
  outcome_value DECIMAL(14,4) NULL,
  outcome_at DATETIME(3) NULL,
  verdict ENUM('pending','moved','no_change','worse','unknown') NOT NULL DEFAULT 'pending',
  status ENUM('open','in_progress','done','dismissed') NOT NULL DEFAULT 'open',
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  updated_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3) ON UPDATE CURRENT_TIMESTAMP(3),
  PRIMARY KEY (id),
  KEY idx_work_items_proj_status (workspace_id, project_id, status, verdict),
  KEY idx_work_items_check_after (workspace_id, project_id, check_after)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- 3b. Reconciliation with migration 351: 351 already created seo_work_items with the
-- research-loop columns (source, source_key, baseline_json, check_on, outcome_json, closed_at).
-- CREATE TABLE IF NOT EXISTS above is therefore a no-op on any database that ran 351;
-- add the pack columns additively so the resulting schema satisfies both definitions.
ALTER TABLE seo_work_items
  ADD COLUMN IF NOT EXISTS weekly_task_id BIGINT UNSIGNED NULL,
  ADD COLUMN IF NOT EXISTS source_type ENUM('issue','fit','gap','link','plan','insight','manual') NULL,
  ADD COLUMN IF NOT EXISTS source_id VARCHAR(191) NULL,
  ADD COLUMN IF NOT EXISTS target_url VARCHAR(512) NULL,
  ADD COLUMN IF NOT EXISTS target_keyword VARCHAR(255) NULL,
  ADD COLUMN IF NOT EXISTS metric_key VARCHAR(64) NOT NULL DEFAULT 'position',
  ADD COLUMN IF NOT EXISTS baseline_value DECIMAL(14,4) NULL,
  ADD COLUMN IF NOT EXISTS baseline_at DATETIME(3) NULL,
  ADD COLUMN IF NOT EXISTS check_after DATETIME(3) NULL,
  ADD COLUMN IF NOT EXISTS outcome_value DECIMAL(14,4) NULL,
  ADD COLUMN IF NOT EXISTS outcome_at DATETIME(3) NULL,
  ADD COLUMN IF NOT EXISTS verdict ENUM('pending','moved','no_change','worse','unknown') NOT NULL DEFAULT 'pending',
  ADD COLUMN IF NOT EXISTS updated_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3) ON UPDATE CURRENT_TIMESTAMP(3),
  ADD KEY IF NOT EXISTS idx_work_items_check_after (workspace_id, project_id, check_after);

-- 4. M4 Keyword Metric History & Page Plan + Gap-to-Page Match
CREATE TABLE IF NOT EXISTS seo_keyword_metric_history (
  id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
  workspace_id BIGINT UNSIGNED NOT NULL,
  project_id BIGINT UNSIGNED NOT NULL,
  keyword VARCHAR(255) NOT NULL,
  location_code INT UNSIGNED NOT NULL DEFAULT 2840,
  volume INT UNSIGNED NULL,
  cpc DECIMAL(10,4) NULL,
  difficulty DECIMAL(6,2) NULL,
  intent VARCHAR(32) NULL,
  source VARCHAR(64) NOT NULL DEFAULT 'dataforseo',
  cost_usd DECIMAL(10,6) NOT NULL DEFAULT 0.000000,
  fetched_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  PRIMARY KEY (id),
  KEY idx_kw_hist_lookup (workspace_id, project_id, keyword(191), location_code, fetched_at)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS seo_page_plan (
  id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
  workspace_id BIGINT UNSIGNED NOT NULL,
  project_id BIGINT UNSIGNED NOT NULL,
  cluster_key VARCHAR(191) NOT NULL,
  primary_keyword VARCHAR(255) NOT NULL,
  keywords JSON NOT NULL,
  target_url VARCHAR(512) NULL COMMENT 'Existing crawled URL or NULL for create',
  action_kind ENUM('improve','create') NOT NULL DEFAULT 'create',
  status ENUM('planned','tracked','briefed','published','archived') NOT NULL DEFAULT 'planned',
  brief_doc_id BIGINT UNSIGNED NULL,
  created_items JSON NULL,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  updated_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3) ON UPDATE CURRENT_TIMESTAMP(3),
  PRIMARY KEY (id),
  UNIQUE KEY uq_page_plan_cluster (workspace_id, project_id, cluster_key),
  KEY idx_page_plan_status (workspace_id, project_id, status)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS seo_gap_page_match (
  id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
  workspace_id BIGINT UNSIGNED NOT NULL,
  project_id BIGINT UNSIGNED NOT NULL,
  gap_run_ref VARCHAR(128) NOT NULL,
  keyword VARCHAR(255) NOT NULL,
  closest_url VARCHAR(512) NULL,
  match_score DECIMAL(5,4) NOT NULL DEFAULT 0.0000,
  action_kind ENUM('improve','create') NOT NULL DEFAULT 'create',
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  PRIMARY KEY (id),
  KEY idx_gap_match_run (workspace_id, project_id, gap_run_ref)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- 5. M8 Versioned Disavow Lists
CREATE TABLE IF NOT EXISTS seo_disavow_versions (
  id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
  workspace_id BIGINT UNSIGNED NOT NULL,
  project_id BIGINT UNSIGNED NOT NULL,
  version_no INT UNSIGNED NOT NULL,
  created_by BIGINT UNSIGNED NULL,
  reviewed_by BIGINT UNSIGNED NULL,
  domains JSON NOT NULL COMMENT 'Array of {domain, reason, toxicity_score}',
  diff_vs_prev JSON NULL,
  submitted_at DATETIME(3) NULL,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  PRIMARY KEY (id),
  UNIQUE KEY uq_disavow_ver (workspace_id, project_id, version_no)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- 6. M13 Cross-Module Timeline Events & Weekly Insight Notes
CREATE TABLE IF NOT EXISTS seo_timeline_events (
  id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
  workspace_id BIGINT UNSIGNED NOT NULL,
  project_id BIGINT UNSIGNED NOT NULL,
  location_id BIGINT UNSIGNED NULL COMMENT 'Non-null for per-location local loop events',
  event_at DATETIME(3) NOT NULL,
  kind ENUM('crawl','issue','rank','link','gbp','review','publish','task','note','disavow','ai') NOT NULL,
  ref_table VARCHAR(64) NULL,
  ref_id VARCHAR(128) NULL,
  magnitude DECIMAL(12,4) NULL,
  summary VARCHAR(500) NOT NULL,
  metadata JSON NULL,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  PRIMARY KEY (id),
  KEY idx_timeline_proj_at (workspace_id, project_id, event_at),
  KEY idx_timeline_loc_at (workspace_id, project_id, location_id, event_at)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS seo_insight_notes (
  id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
  workspace_id BIGINT UNSIGNED NOT NULL,
  project_id BIGINT UNSIGNED NOT NULL,
  week_start DATE NOT NULL,
  facts JSON NOT NULL,
  summary_text TEXT NOT NULL,
  renderer ENUM('rules','model') NOT NULL DEFAULT 'rules',
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  PRIMARY KEY (id),
  UNIQUE KEY uq_insight_week (workspace_id, project_id, week_start)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
