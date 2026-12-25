-- Migration 719: SEO Fix Engine Wave 2 (Site Adapters, Job-to-SEO Flywheel, Live Verifier)
-- Extends 715_seo_fix_engine.sql on the single SEO spine.
-- MariaDB 10.6+ DDL: bare ENGINE=InnoDB only, strict workspace_id + project_id scoping, Ship Dark defaults.

CREATE TABLE IF NOT EXISTS seo_site_connections (
  id BIGINT NOT NULL AUTO_INCREMENT PRIMARY KEY,
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  adapter_type VARCHAR(32) NOT NULL DEFAULT 'wordpress_rest',
  site_url VARCHAR(512) NOT NULL,
  auth_ref VARCHAR(255) NULL,
  push_enabled TINYINT(1) NOT NULL DEFAULT 0,
  rollback_enabled TINYINT(1) NOT NULL DEFAULT 1,
  config_json LONGTEXT NULL,
  last_tested_at DATETIME NULL,
  last_status VARCHAR(32) NOT NULL DEFAULT 'untested',
  last_error VARCHAR(512) NULL,
  created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  UNIQUE KEY uq_seo_site_conn_proj_adapter (workspace_id, project_id, adapter_type),
  KEY idx_seo_site_conn_scope (workspace_id, project_id)
) ENGINE=InnoDB;

CREATE TABLE IF NOT EXISTS seo_job_flywheel_drafts (
  id BIGINT NOT NULL AUTO_INCREMENT PRIMARY KEY,
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  job_id BIGINT NOT NULL,
  draft_type VARCHAR(32) NOT NULL,
  city VARCHAR(120) NOT NULL DEFAULT '',
  service_slug VARCHAR(120) NOT NULL DEFAULT '',
  title VARCHAR(255) NOT NULL DEFAULT '',
  needs_real_photos TINYINT(1) NOT NULL DEFAULT 0,
  photo_ids_json LONGTEXT NULL,
  draft_payload_json LONGTEXT NOT NULL,
  status VARCHAR(24) NOT NULL DEFAULT 'draft',
  external_id VARCHAR(128) NULL,
  external_url VARCHAR(512) NULL,
  approved_by INT NULL,
  approved_at DATETIME NULL,
  pushed_at DATETIME NULL,
  created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  UNIQUE KEY uq_seo_flywheel_job_type (workspace_id, project_id, job_id, draft_type),
  KEY idx_seo_flywheel_scope_status (workspace_id, project_id, status),
  KEY idx_seo_flywheel_job (job_id)
) ENGINE=InnoDB;

CREATE TABLE IF NOT EXISTS seo_verification_runs (
  id BIGINT NOT NULL AUTO_INCREMENT PRIMARY KEY,
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  plan_id BIGINT NULL,
  target_url VARCHAR(512) NOT NULL,
  overall_status VARCHAR(16) NOT NULL DEFAULT 'warn',
  passed_count INT NOT NULL DEFAULT 0,
  failed_count INT NOT NULL DEFAULT 0,
  checks_json LONGTEXT NOT NULL,
  triggered_by VARCHAR(32) NOT NULL DEFAULT 'human',
  checked_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  KEY idx_seo_verify_scope_plan (workspace_id, project_id, plan_id),
  KEY idx_seo_verify_checked (workspace_id, project_id, checked_at)
) ENGINE=InnoDB;
