-- Pack A (653): Semrush (DataForSEO honest-limit reports), CompanyCam (dark social/GBP/partner), Roofr (dark WO/photos/settings)
-- Additive, idempotent MariaDB DDL.

CREATE TABLE IF NOT EXISTS pack_a_seo_reports (
  id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
  workspace_id BIGINT UNSIGNED NOT NULL,
  project_id BIGINT UNSIGNED NOT NULL,
  report_kind VARCHAR(48) NOT NULL,
  target_scope VARCHAR(32) NOT NULL DEFAULT 'domain',
  target_value VARCHAR(255) NOT NULL,
  source_provider VARCHAR(48) NOT NULL DEFAULT 'dataforseo',
  provider_limit_note VARCHAR(255) NULL,
  payload_json LONGTEXT NOT NULL,
  captured_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
  INDEX idx_paseo_scope (workspace_id, project_id, report_kind)
) ENGINE=InnoDB;

CREATE TABLE IF NOT EXISTS pack_a_social_post_drafts (
  id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
  workspace_id BIGINT UNSIGNED NOT NULL,
  project_id BIGINT UNSIGNED NOT NULL,
  job_id BIGINT UNSIGNED NULL,
  networks_json TEXT NOT NULL,
  caption_text TEXT NOT NULL,
  media_refs_json TEXT NULL,
  scheduled_for DATETIME NULL,
  status VARCHAR(24) NOT NULL DEFAULT 'draft',
  analytics_json TEXT NULL,
  created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
  INDEX idx_pasoc_scope (workspace_id, project_id, status)
) ENGINE=InnoDB;

CREATE TABLE IF NOT EXISTS pack_a_gbp_sync_records (
  id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
  workspace_id BIGINT UNSIGNED NOT NULL,
  project_id BIGINT UNSIGNED NOT NULL,
  record_kind VARCHAR(32) NOT NULL,
  local_state_json LONGTEXT NULL,
  remote_state_json LONGTEXT NULL,
  conflict_fields_json TEXT NULL,
  resolution_status VARCHAR(24) NOT NULL DEFAULT 'draft',
  updated_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  INDEX idx_pagbp_scope (workspace_id, project_id, record_kind)
) ENGINE=InnoDB;

CREATE TABLE IF NOT EXISTS pack_a_roofr_assets (
  id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
  workspace_id BIGINT UNSIGNED NOT NULL,
  project_id BIGINT UNSIGNED NOT NULL,
  job_id BIGINT UNSIGNED NULL,
  asset_kind VARCHAR(32) NOT NULL,
  title VARCHAR(180) NOT NULL,
  payload_json LONGTEXT NOT NULL,
  status VARCHAR(24) NOT NULL DEFAULT 'draft',
  updated_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  INDEX idx_paroofr_scope (workspace_id, project_id, asset_kind)
) ENGINE=InnoDB;
