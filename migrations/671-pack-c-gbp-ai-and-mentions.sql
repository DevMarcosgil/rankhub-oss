-- Pack C (671): AISEO-053 GBP as AI Source Material, AISEO-037/038 Mention Graph & Tracker, AISEO-042 Entity Home Base & sameAs
-- Additive, idempotent MariaDB DDL.

CREATE TABLE IF NOT EXISTS pack_c_gbp_ai_audits (
  id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
  workspace_id BIGINT UNSIGNED NOT NULL,
  project_id BIGINT UNSIGNED NOT NULL,
  baseline_id BIGINT UNSIGNED NOT NULL,
  completeness_score DECIMAL(5,2) NULL,
  missing_fields_json TEXT NOT NULL,
  draft_fixes_json LONGTEXT NOT NULL,
  source_label VARCHAR(48) NOT NULL,
  publish_status VARCHAR(24) NOT NULL DEFAULT 'draft_only',
  created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
  INDEX idx_pc_gbp_scope (workspace_id, project_id, publish_status)
) ENGINE=InnoDB;

CREATE TABLE IF NOT EXISTS pack_c_mention_graph (
  id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
  workspace_id BIGINT UNSIGNED NOT NULL,
  project_id BIGINT UNSIGNED NOT NULL,
  baseline_id BIGINT UNSIGNED NOT NULL,
  source_domain VARCHAR(255) NOT NULL,
  source_url VARCHAR(512) NULL,
  mention_type VARCHAR(32) NOT NULL DEFAULT 'brand_mention',
  citation_tier VARCHAR(16) NOT NULL DEFAULT 'tier_2',
  context_snippet TEXT NULL,
  source_label VARCHAR(48) NOT NULL,
  first_seen_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
  last_checked_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
  INDEX idx_pc_mention_scope (workspace_id, project_id, citation_tier)
) ENGINE=InnoDB;

CREATE TABLE IF NOT EXISTS pack_c_entity_home_base (
  id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
  workspace_id BIGINT UNSIGNED NOT NULL,
  project_id BIGINT UNSIGNED NOT NULL,
  baseline_id BIGINT UNSIGNED NOT NULL,
  canonical_url VARCHAR(512) NOT NULL,
  entity_name VARCHAR(200) NOT NULL,
  entity_type VARCHAR(64) NOT NULL DEFAULT 'LocalBusiness',
  same_as_urls_json LONGTEXT NOT NULL,
  schema_jsonld LONGTEXT NOT NULL,
  source_label VARCHAR(48) NOT NULL,
  updated_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  UNIQUE KEY uq_pc_entity_scope (workspace_id, project_id)
) ENGINE=InnoDB;
