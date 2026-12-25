-- Pack C (670): AI SEO Baseline-Before-Build Enforcement & AISEO-001 Query Fan-Out Mapping
-- Additive, idempotent MariaDB DDL.

CREATE TABLE IF NOT EXISTS pack_c_aiseo_baselines (
  id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
  workspace_id BIGINT UNSIGNED NOT NULL,
  project_id BIGINT UNSIGNED NOT NULL,
  category_slug VARCHAR(64) NOT NULL,
  idea_code VARCHAR(32) NULL,
  metric_name VARCHAR(120) NOT NULL,
  metric_value DECIMAL(18,4) NULL,
  source_label VARCHAR(48) NOT NULL,
  captured_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
  INDEX idx_pc_base_scope (workspace_id, project_id, category_slug, idea_code)
) ENGINE=InnoDB;

CREATE TABLE IF NOT EXISTS pack_c_query_fanout_maps (
  id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
  workspace_id BIGINT UNSIGNED NOT NULL,
  project_id BIGINT UNSIGNED NOT NULL,
  baseline_id BIGINT UNSIGNED NOT NULL,
  seed_query VARCHAR(255) NOT NULL,
  ai_engine VARCHAR(48) NOT NULL,
  sub_queries_json LONGTEXT NOT NULL,
  covered_urls_json LONGTEXT NULL,
  gap_queries_json LONGTEXT NULL,
  source_label VARCHAR(48) NOT NULL,
  created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
  INDEX idx_pc_fanout_scope (workspace_id, project_id, ai_engine)
) ENGINE=InnoDB;
